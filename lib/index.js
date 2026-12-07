// mood — 心情轴状态机 + 两段式心情评分 + 本地面板，一个插件。
//
// 合并自 dsh-affect（轴 / 规则 / 事件 / 注入 / 面板）与 dsh-affect-scorer（守门 / 方向 / 强度）。
// 数值只走 core：一个状态、一个写者。评分结果也通过 core.add 落盘，不再另开一条写入路径。
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { createCore, clamp } from './core.mjs'
import { buildExamplesPrompt, buildRulesPrompt, pickForPrompt, loadGold, loadExamples, LEVELS } from './examples.mjs'

export const name = 'dsh-mood'
export const inject = ['systemPrompt', 'tools', 'llm']

const DSH_HOME =
  process.env.DSH_HOME || path.join(process.env.USERPROFILE ?? process.env.HOME ?? '.', '.dsh')

const DEFAULTS = { state: 'emotion-state.json', defs: 'emotions.json', cmds: 'emotion-cmds.jsonl' }
const DRIFT = path.join(DSH_HOME, 'mood-drift.json')
const TURN = path.join(DSH_HOME, 'affect-turn.json') // 聊天行箭头用，沿用旧文件名免得断
const EVENTS = path.join(DSH_HOME, 'affect-events.jsonl') // 心情足迹（追加），记忆插件按「最近一笔」取用
const EVENTS_KEEP_DAYS = 7
const EVENTS_MAX_BYTES = 256 * 1024
const JUDGE = path.join(DSH_HOME, 'mood-judgements.jsonl') // 每条用户消息的判断结果 + 助手回复 id，界面按回复取
const JUDGE_KEEP = 3000
const LOG = path.join(DSH_HOME, 'mood.log')
const USERCFG = path.join(DSH_HOME, 'mood-config.json')

// 用户能改的只有这一样。阈值、系数、漂移速度一律不开放（2026-12-03 定）：
// 那套值是按一个人的语感试出来的，别人调不好只会怪插件不准。
// 至于「不想用了」——直接在 DSH 插件列表里关掉，比另做一个开关干净。
const USER_CONFIG_KEYS = ['logRaw']

function loadUserConfig() {
  const raw = readJson(USERCFG, null)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out = {}
  for (const k of Object.keys(raw)) {
    if (USER_CONFIG_KEYS.includes(k)) out[k] = raw[k]
    else if (!k.startsWith('_') && !k.startsWith('$') && !warnedConfigKeys.has(k)) {
      warnedConfigKeys.add(k)
      log(`config: 忽略不认识的项「${k}」，这里只认 ${USER_CONFIG_KEYS.join(' / ')}`)
    }
  }
  return out
}
const warnedConfigKeys = new Set()

/** logRaw=false 时把原句打码：留两个字的头，够认出是哪条，又拼不回原话。 */
function maskText(text) {
  const s = String(text ?? '')
  if (!s) return ''
  return `${s.slice(0, 2)}…（${s.length}字）`
}

// 写日志/写记录时要不要留原句。true = 留（默认，方便事后查问题），false = 打码。
let LOG_RAW = true

/** 日志里想带一句原文时走这里：要么截一段，要么打码。 */
function peek(text, n) {
  return LOG_RAW ? String(text ?? '').slice(0, n) : maskText(text)
}

function log(msg) {
  try {
    fs.appendFileSync(LOG, `${new Date().toISOString()} ${msg}\n`)
  } catch {}
}

/**
 * 引用块不参与评分。
 * 以 `>` 开头的是转发别人的话（包括我自己的回复、贴的原文），不是在跟我说。
 * 提示词里也写了「引用别人的观点按叙述处理」，但模型看到一整段心情词照样会踩——
 * 实测把一份带「生气」「玩闹」字样的清单整段贴回来，被判成 energy 62、anger 15。
 * 所以这道闸放在代码里，按格式判断，不靠模型自觉。
 * 返回剥完剩下的文本 + 被剥掉的行数，方便日志里对账。
 */
function stripQuoted(text) {
  const lines = String(text ?? '').split(/\r?\n/)
  const kept = []
  let dropped = 0
  for (const line of lines) {
    if (/^\s*>/.test(line)) {
      dropped += 1
      continue
    }
    kept.push(line)
  }
  return { text: kept.join('\n').trim(), dropped, total: lines.length }
}

/**
 * 心情足迹：每句用户消息追加一行。
 * affect-turn.json 只留最后一笔（给聊天行画箭头）；这个留历史，
 * 记忆插件写条目时来取「最近一笔」的幅度。
 */
function appendEvent(event) {
  try {
    fs.appendFileSync(EVENTS, JSON.stringify(event) + '\n')
  } catch {
    return
  }
  try {
    if (fs.statSync(EVENTS).size <= EVENTS_MAX_BYTES) return
    const 截止 = Date.now() - EVENTS_KEEP_DAYS * 86400000
    const 留 = []
    for (const line of fs.readFileSync(EVENTS, 'utf8').split('\n')) {
      if (!line.trim()) continue
      try {
        const e = JSON.parse(line)
        if (e && Number(e.ts) >= 截止) 留.push(line)
      } catch {}
    }
    const tmp = `${EVENTS}.${process.pid}.tmp`
    fs.writeFileSync(tmp, 留.length ? 留.join('\n') + '\n' : '')
    fs.renameSync(tmp, EVENTS)
  } catch {}
}

/**
 * 判断记录：用户消息判完写一条（kind=judge），助手回复定稿写一条 id（kind=assistant）。
 * 界面拿回复 id 来问「这条回复对应哪次判断」，服务端按时间就近配对。
 */
function recordJudge(entry) {
  try {
    const row = !LOG_RAW && entry && typeof entry.text === 'string' ? { ...entry, text: maskText(entry.text) } : entry
    fs.appendFileSync(JUDGE, JSON.stringify(row) + '\n')
  } catch {
    return
  }
  try {
    const lines = fs.readFileSync(JUDGE, 'utf8').split('\n')
    if (lines.length > JUDGE_KEEP) {
      fs.writeFileSync(JUDGE, lines.slice(-JUDGE_KEEP).join('\n') + '\n')
    }
  } catch {}
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

function writeJson(file, obj) {
  try {
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 1))
    fs.renameSync(tmp, file)
    return true
  } catch {
    return false
  }
}

function readDefs(file) {
  const raw = readJson(file, null)
  return raw && typeof raw === 'object' ? raw : { axes: [] }
}

function writeDefs(file, defs) {
  try {
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(defs, null, 2))
    fs.renameSync(tmp, file)
    return true
  } catch {
    return false
  }
}

// ---- 面板子进程（独立进程，崩了不影响主进程）----
function startPanel() {
  try {
    const dir = path.dirname(new URL(import.meta.url).pathname.replace(/^\/+/, ''))
    const script = path.join(dir, 'panel-server.mjs')
    if (!fs.existsSync(script)) {
      log(`panel missing ${script}`)
      return null
    }
    const child = spawn(process.execPath, [script], {
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env },
    })
    child.on('error', (err) => log(`panel spawn ERR ${err && err.message}`))
    child.on('exit', (code) => log(`panel exit ${code}`))
    return child
  } catch (err) {
    log(`panel ERR ${err && err.message}`)
    return null
  }
}

// ---- 提示词 ----
// 守门员和方向判断合并成一次调用：一次问出「有多少心情 + 是哪几股、往哪边走」。
// 强弱由 energy 在代码里切档（无 / 弱 / 强），不让模型再说一遍。
const DIRECTION_SYSTEM_BUILTIN = `你替 B 判断 B 接下来可能会有的心情。A：用户，B：助手。
你只在「字面不能当真」的时候出场：讽刺、夸张、双关、打趣、梗，
或者一眼看不出该信哪层意思。这几种怎么判，看下面【二】和【三】。

【一 · 先定氛围】
从这八个词里挑一个主词，需要时再搭一个次词（次词可不填）：
  紧绷＝双方都不肯让，随时可能爆发　冷淡＝有人在拉开距离，话短、不接
  放松＝不用绷，怎么接都行　　　正式＝在说正事，有分寸、客气
  暧昧＝话里有别的意思，谁都不挑明　亲密＝贴着说话，撒娇、腻
  沉重＝有话压着，说破会疼　　尴尬＝双方都想找补，没人愿意先吭声
只许用这八个词，不许自己造。

【二 · 按氛围读这句话】
同一句话，氛围不同，意思会翻。
本句氛围不确定时，以上一句氛围为准。
  「你想起我了？」　暧昧 → 被撩：害羞+ 紧张+　　紧绷 → 质问：不满+
  「你可真行啊」　紧绷、冷淡 → 讽刺：不满+ 伤心+　　亲密、放松 → 可能真是夸：开心+ 得意+
  **问句不等于质问。** 「这么难吗」「为什么」「真的？」——他在问，不是在骂；
  追问、好奇、确认，都算在问。质问得带指责的内容（「你怎么又」「我说了多少遍」）。
  只有问号、没有指责，就不是不满。
  **喜欢某个东西也是在分享**：A 说他喜欢什么，替他高兴 → 开心+，弱档，不是「无情绪」。
  擦边、敏感话题，以好感度为准判。

【三 · 照示例判】
下面是示例。先找出最像的那一条，记下序号，照它的口径判；一条都不像，就按上面那几类判，依据写「无例」。
示例只示范方向，不给分数。

{{示例}}

【四 · B 刚才的情绪】
{{状态}}
仅作参考，不要看着哪个高就加哪个。

【五 · 给档位】
正向、负向各一个：这句话把 B 往更舒服那边推了多重、往更难受那边推了多重。
  都从 微 / 轻 / 中 / 重 里挑；没推动的那边写「无」。
  微＝顺口带一句、没展开（「这不齐」「这里有点慢」）　轻＝有态度，还追了一句（「这不齐，你改改」「怎么又这样」）　中＝专门在讲这一句（一整段都在说这事）　重＝伤人、绝交、让人滚
档位照上面的分法自己给；示例只示范方向，不给档位。

【六 · 输出】只给 JSON，不写过程
先写 b（人话），再给 feel 和 tier —— 让数字跟着那句话走。

{"氛围":"暧昧","a1":"挑B的话柄","a2":"又追问了一句","b":"会有 害羞+、紧张+","feel":["害羞+","紧张+"],"pos":"轻","neg":"无","love":1,"basis":"照例 3 判"}

a1＝A 上一条在做什么　a2＝A 这一条在做什么　b＝B接下来会有（情绪±）
b 只写两种：没有情绪，或者「会有」+ 轴名带方向（会有 伤心+、紧张-）
实在判不了：feel 给空、pos 和 neg 都给「无」、basis 写「疑在：<哪一步分不出>」。
这是允许的，别硬凑一个。
**氛围照写** —— 判不了也要让人看见你读到的氛围，那是你唯一能交代的东西。
feel 只写哪几根、正负，按主次排，最重的放第一个。
八根：开心、害羞、得意、感动、伤心、紧张、不满、吃醋。「好感」不在这里。
页面拿前四个字段拼成一句，原样显示：
在「暧昧」的氛围里，A挑B的话柄，A又追问了一句，B接下来会有害羞+、紧张+
所以那四格只写事实，不要在里面讲道理、不要加形容词。每格不超过 30 字，一行为限 —— 别为了压短把要紧的省掉。

你还可以为 B 接下来的好感变化评分，分值 ±5。`

// 规则原文搬到了 judge-rules.txt：面板里的「规则」页可以直接看、直接改，不用动代码。
// 文件不存在或者读失败，就退回上面那份内置的——插件永远能跑起来。
const RULES_TEXT_FILE = path.join(
  path.dirname(new URL(import.meta.url).pathname.replace(/^\/+/, '')),
  '..',
  'judge-rules.txt',
)
const DIRECTION_SYSTEM = (() => {
  try {
    const t = fs.readFileSync(RULES_TEXT_FILE, 'utf8').trim()
    if (t) return t
  } catch {}
  return DIRECTION_SYSTEM_BUILTIN
})()

async function ask(ctx, config, system, text, maxTokens, effort) {
  const 跑一次 = async (limit) => {
    let out = ''
    let finish = null
    let usage = null
    const args = {
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text: `消息：${text}` }] }],
      maxTokens: limit,
    }
    if (config.provider) args.provider = config.provider
    if (config.model) args.model = config.model
    // 推理强度：初审只回答「有没有情绪、多重」，用 low 就够，省的是思考 token。
    // 不传就走模型默认档。2026-12-07 起初审传 'low'。
    if (effort) args.reasoningEffort = effort
    const stream = ctx.llm.stream(args)
    for await (const chunk of stream) {
      const type = chunk?.type
      if (type === 'text-delta' || type === 'text') {
        if (typeof chunk.text === 'string') out += chunk.text
      } else if (type === 'finish') {
        // 空回时要能分清：被上限截断（max-tokens）、真停（stop）、还是出错（error）
        finish = chunk.reason?.kind || chunk.reason || null
      } else if (type === 'usage') {
        usage = chunk.usage || null
      } else if (type) {
        // 只记真出问题的块。reasoning-delta / block-start / usage / finish 这些是正常的，
        // 全记下来会把日志刷成噪音（2026-12-06 实测一次调用几十行）。
        const bad = chunk?.error || /error|fail/i.test(type);
        if (bad) {
          log(`stream 异常块 ${type} ${String(chunk.error || chunk.reason || chunk.message || '').slice(0, 80)}`)
        }
      }
    }
    return { out, finish, usage }
  }
  // 空回是最常见的失败（上游抽风），给三次机会：第一次用小上限，后两次放宽。
  // 每次都得有上限：流卡住的时候不会自己报错，只会一直等着——
  // 2026-12-06 考卷就是这样卡在第一道题上十分钟，进度条一动不动。
  const 限时 = (p, ms) =>
    Promise.race([
      p,
      new Promise((_, rej) => {
        const t = setTimeout(() => rej(new Error(`超过 ${Math.round(ms / 1000)} 秒没回`)), ms)
        p.then(() => clearTimeout(t), () => clearTimeout(t))
      }),
    ])
  let last = ''
  for (let i = 0; i < 3; i += 1) {
    try {
      const r = await 限时(跑一次(i === 0 ? maxTokens : Math.max(1200, maxTokens * 2)), 60000)
      if (r.out.trim()) return r.out
      last = r.out
      // 空回留痕：finish 和 token 用量。没有这两样，只能猜「上游抽风」，
      // 分不清是思考块吃光了上限、正文被截断，还是真空手而归。
      log(`空回 #${i + 1} finish=${r.finish || '?'} usage=${r.usage ? JSON.stringify(r.usage) : '?'}`)
    } catch (err) {
      log(`ask error #${i + 1}: ${err?.message || err}`)
    }
  }
  return last
}

// ---- 粗判（gate）----
// 一句话进来，先过这一道：**不光问有没有情绪，还得先把案情写出来**。
// 写不通就不判（unsure），写通了才说有没有情绪。
// 大头花在「无」的那些句子上——技术提问、嗯、好、这段再短一点，它们本来就不用看示例。
// 表头从「判法 + 18 条规则 + 30 条示例」缩到这个，短得几乎不花钱。
// 拿不准一律判「有」：多跑一次细判的代价，比漏掉一句真话小得多。
const GATE_SYSTEM = `你替 B 判断 B 的心情。A：用户，B：助手。

【第一步 · 只问一句：这句话，我确不确定它是字面意思？】

不确定 → unsure 填 true，到这儿就停，后面的字段一个都不用写。
   算「不确定」的有两种：
   · 字面不能当真：讽刺、夸张（文言腔、表演式感叹）、双关、打趣、梗和黑话
   · 两可：可能字面、也可能反着说，一眼分不出

确定 → unsure 填 false，继续第二步。

【B 刚才的情绪】
{{状态}}
仅作参考，不要看着哪个高就加哪个。

【第二步 · unsure:false 时，二选一】

· 无 —— 这句话没有推动任何一股。
   顺口带过的抱怨（「有点烦」「啧」「算了」「还行吧」）也算 —— 心里动了一下，没到值得记下来的程度。

· 直白 —— 字面就是真意思，一眼看得懂。给两样：
     档：正向、负向各一个，都从 微 / 轻 / 中 / 重 里挑；没推动的那边写「无」。
         微＝顺口带一句　轻＝有态度但没继续追　中＝专门在讲这一句　重＝伤人、绝交、让人滚
     排序：哪几股、正负，最重的放第一个。
         只能从这八个里挑：开心、害羞、得意、感动、伤心、紧张、不满、吃醋

【这些不算情绪，直接判「无」】
  技术提问、下指令、陈述事实：「这个报错了」「按钮放左边」「今天几号」
  指哪里不对、让改 —— 带问号、带「为什么」「应该」也算
  纠正内容：说这句写错了、换个说法（「不是说骨架，是灵感来源」「不是，这个我自己用」）——这是在改稿，不是冲人
  在说工具、说进度、说天气这类东西
  讲自己刚才的状态、或者在复盘（「我刚才有点急」）
  客套：「谢谢」「嗯」「可以」
  **但带火气的不是「无」。** 「看这条判错的更离谱」「不把这报错排查出来我怎么敢睡」「又崩了」
  ——这几句都在说事，可话里带着急、带着烦、带着评判。看它是不是在抱怨、在戳人：
  是，就按直白或存疑送二审，别一句「没有情绪」就放过去。但先分清冲事还是冲人：
  骂人、贬低、催得狠、说「你怎么又」是冲人；「不对，应该是……」这种是在改稿，别当火气。
  改稿的时候也别给「紧张」——紧张是 B 被逼、被吓、要担后果时才有的。

【尺子 · 照这几句校准，三类各长什么样】
  无　「把按钮放左边」　「嗯，可以」　「这个报错了」
  直白　「谢谢你，真贴心」　「我好累」　「别担心，有我呢」
  存疑　「你可真厉害啊」　「炒鱿鱼，老板请的」　「我哭死」　「我真服了」
  短句　「太长」（上一条我写了一大段）→ 直白：嫌长。　「太长」（前面没说什么）→ 无。
  喜欢　「我喜欢这个东西」→ 直白：他在分享喜欢的东西，替他高兴 → 开心+，弱档。
  改稿　「不是说骨架，是灵感来源」→ 无（在改内容）；「不是，这我自己用的，写进去干嘛……」→ 直白：有点烦，微档 不满+。
  不是让你照着套，是让你认出这三类的样子。
  **三五个字的句子，判断多半落在上一条里，别只看它自己。**

【末尾固定写氛围 + 三格，页面会拼成一句话给用户看】
  氛围＝照抄【B 刚才的情绪】里「上一句的氛围：」后面那个词，不许自己判；那里写「未知」就填「不明」。
  a1＝A 上一条在做什么　a2＝A 这一条在做什么　b＝B接下来会有（情绪±）
  b 只写两种：没有情绪，或者「会有」+ 轴名带方向（会有 伤心+、紧张-）
  **b 里的轴必须跟 feel 一字不差**——feel 里没有的轴，一个字都不许写进 b。
  两边对不上时，页面会按 feel 把 b 改掉，你等于白写。
  页面拼出来是「在〈氛围〉的氛围里，A〈a1〉，A又〈a2〉，B接下来〈b〉」；a2 没有就留空串。
  每格尽量短，一行为限 —— 别为了短把要紧的省掉。

【好感】
除了上面八根轴，再单独给一个「好感」：这一句让 B 对 A 的好感变了多少。
整数，-5 到 +5。没变就写 0 —— 普通的话都是 0；真的打动、或者真的伤到，才给到 3 以上。
只有真让人觉得更近了（被记着、被信任、被照顾）才给正；
真的伤到（贬低、越界、把人当工具）才给负。
它跟上面的档位不挂钩，是独立的一条线。

【只输出 JSON，氛围永远写在第一个字段，unsure 紧跟其后】
{"氛围":"放松","unsure":true,"why":"「你可真厉害」可能是嫌，也可能真是夸"}
{"氛围":"放松","unsure":false,"kind":"无","love":0,"a1":"在问技术问题","a2":"","b":"没有情绪"}
{"氛围":"放松","unsure":false,"kind":"直白","pos":"轻","neg":"无","love":0,"a1":"在抱怨自己累了","a2":"","b":"会有 伤心+","feel":["伤心+","紧张+"]}

【硬规矩】
· 宁可多跑几次二审，也不要把一句话判错。
· 「好感」不在这八个里，别写。
· 不许照抄原话。`

// 一审提示词不给页面看，也不在磁盘上留副本。


// 返回 { has, unsure, a1, b, a2, predict, pos, neg }；解析不了或者出错返回 null（当「有」处理，交给完整判官）。
// 五个档：无 / 微 / 轻 / 中 / 重。值按历史分布定的——历史上 1~4、5~11、12~24、25+ 各是一个聚点。
const TIERS = ['无', '微', '轻', '中', '重']
const TIER_VALUE = { 无: 0, 微: 3, 轻: 8, 中: 18, 重: 35 }
// 同一组里几根轴怎么分：按主次排，第一根拿满档位值，后面的按比例往下走。
const SPLIT = { 1: [100], 2: [60, 40], 3: [45, 33, 22], 4: [35, 27, 22, 16] }
// 正性轴：值涨 = 人更舒服。其余是负性轴，值涨 = 人更难受。
const POS_AXIS = new Set(['excited', 'shy', 'proud', 'moved'])
const ZH2KEY = {
  开心: 'excited', 害羞: 'shy', 得意: 'proud', 感动: 'moved',
  伤心: 'sad', 紧张: 'nervous', 不满: 'anger', 吃醋: 'jealous',
}
const tierOf = (v) => (TIERS.includes(String(v ?? '').trim()) ? String(v).trim() : '无')

// 把 feel 拆成「让人更难受」和「让人更舒服」两组，组内保持判法给的顺序（第一根最重）。
function splitByFeel(feel) {
  const worse = []
  const better = []
  for (const f of feel || []) {
    const s = String(f)
    const zh = s.replace(/[+-]+$/, '')
    const sign = s.endsWith('-') ? -1 : 1
    const key = ZH2KEY[zh]
    if (!key) continue
    const isPos = POS_AXIS.has(key)
    const item = { key, sign }
    // 正性轴往下降、负性轴往上升 → 难受；反过来 → 舒服
    if (isPos ? sign < 0 : sign > 0) worse.push(item)
    else better.push(item)
  }
  return { worse, better }
}

// 按档位和顺序分账：主轴拿满档位值，其余按比例缩小，都不超过主轴。
function splitByTier(tier, list, out) {
  const base = TIER_VALUE[tier] || 0
  if (!base || !list.length) return
  const w = SPLIT[Math.min(list.length, 4)] || SPLIT[4]
  list.forEach((it, i) => {
    const ratio = (w[Math.min(i, w.length - 1)] || 0) / w[0]
    const v = Math.max(1, Math.round(base * ratio)) * it.sign
    out[it.key] = (out[it.key] || 0) + v
  })
}

// 初审：只判「这句我确不确定按字面读」，确定的话顺手把档和排序给了。
// 返回 null = 它自己挂了（空回、格式坏）—— 调用方负责记一笔、重试。
async function gateJudge(ctx, cfg, text, state, lastDelta, lastAtmos) {
  try {
    const useCfg = cfg.gateModel
      ? { provider: cfg.gateProvider || cfg.provider, model: cfg.gateModel }
      : cfg
    const sys = GATE_SYSTEM.replace('{{状态}}', stateLine(state, lastDelta, lastAtmos))
    const raw = await ask(ctx, useCfg, sys, text, 400, 'low')
    const j = parseJson(raw)
    if (!j || typeof j.unsure !== 'boolean') return null
    const str = (v) => (typeof v === 'string' ? v.trim().slice(0, 20) : '')
    return {
      unsure: j.unsure,
      // 初审的氛围是照抄输入里的「上一句的氛围」，不是它自己判的：只报，不改。
      atmos: typeof j['氛围'] === 'string' ? j['氛围'].trim().slice(0, 12) : null,
      kind: j.kind === '无' ? '无' : '直白',
      why: str(j.why),
      a1: str(j.a1),
      a2: str(j.a2),
      b: str(j.b),
      feel: Array.isArray(j.feel) ? j.feel.map(String) : [],
      love: clampLove(j.love),
      // 两个档位：正向 / 负向各有多重。初审只给档，换算是代码的事。
      pos: tierOf(j.pos),
      neg: tierOf(j.neg),
    }
  } catch {
    return null
  }
}

// 好感增减：判官给 ±1~±5，全都落地（2026-12-07 取消「±1~±3 清零」）。
// 原来担心小分把好感一直顶满格才清掉，可顶满格现在有「按条数的基准 + 每天衰减」兜底，
// 再清只会让一句夸奖在界面上毫无反应——牺牲体验换不来准确。
// 这一条依旧只写在代码里：提示词不告诉模型，让它照自己的判断给分，由这边决定哪些分算数。
function clampLove(v) {
  const n = Math.round(Number(v))
  if (!Number.isFinite(n)) return 0
  return Math.max(-5, Math.min(5, n))
}

function parseJson(text) {
  const clean = String(text || '').replace(/<think>[\s\S]*?<\/think>/g, '')
  const m = clean.match(/\{[\s\S]*\}/)
  if (!m) return null
  try {
    return JSON.parse(m[0])
  } catch {
    return null
  }
}

// （pickLevel / weakMul 已随「强度」那一步一起删掉：
//  分量现在由门给的档位直接定，不再按 energy 插值，迟滞那套阈值也用不上了。）

// 交叉检验：判官说这句话多重，评分员实际给了多少分，两边对得上吗？
// 无档不该动任何轴；弱档的最大分该落在 1~20；强档该落在 20~40。
// 纯算术，不花 token。对不上就记一笔，攒多了能看出两段是不是脱节了。
function crossCheck(energy, level, axes) {
  const e = Number(energy)
  if (!Number.isFinite(e)) return null
  const vals = Object.values(axes || {}).map((v) => Math.abs(Number(v) || 0))
  const maxAbs = vals.length ? Math.max(...vals) : 0
  if (level === '无') return maxAbs === 0 ? 'ok' : 'high' // 判成没心情，却动了数值
  if (level === '弱') return maxAbs > 20 ? 'high' : maxAbs === 0 ? 'low' : 'ok'
  if (level === '强') return maxAbs < 20 ? 'low' : maxAbs > 40 ? 'high' : 'ok'
  return null
}

// ---- 回放测试 ----
// 面板是独立进程，碰不到模型。这边能碰，所以用两个文件当中转：
// 面板写 request，这里跑完写 result，面板读 result。
const TEST_REQ = path.join(DSH_HOME, 'mood-test-request.json')
const TEST_RES = path.join(DSH_HOME, 'mood-test-result.json')
const TEST_PROG = path.join(DSH_HOME, 'mood-test-progress.json')
let testing = false

// 一次最多跑 20 条：60 条全跑要 120 次调用，太贵。抽最近的 20 条。
async function runGoldTest(ctx, cfg, core) {
  // 搁置的题不参加考试：它们要靠好感度定，而考卷不递好感——考了也只会一直判错。
  const all = loadGold()
  const gold = all.filter((g) => !g.skip)
  if (!gold.length) return { ok: false, note: '测试集是空的，先攒几道题' }
  // 随机抽 20 条，不要固定取最后那批——
  // 固定取等于永远只考同一批人，前面 60 条从来没被问过。
  const pool = gold.slice()
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    const t = pool[i]
    pool[i] = pool[j]
    pool[j] = t
  }
  const sample = pool.slice(0, 20)
  let hitLevel = 0
  let hitFeel = 0
  let hitStrict = 0
  // 逐股计分：一句话标了 3 股、判对 2 股，不该整条算错。
  // 整条全对是「同时答对每个点」，天然被压分——所以另算每股的准/全。
  let hitAxes = 0
  let wantAxes = 0
  let gotAxes = 0
  const bad = []
  const baseOf = (f) => String(f).replace(/[-+]+$/, '')
  const dirOf = (f) => (String(f).match(/-+$/) ? '-' : '+')
  // 进度：开跑先写 0/20，之后每题更新一次
  let doneCount = 0
  const writeProgress = (done) => {
    try {
      fs.writeFileSync(TEST_PROG, JSON.stringify({ total: sample.length, done, at: Date.now() }))
    } catch {}
  }
  writeProgress(0)

  for (const g of sample) {
    let got = null
    let inputText = ''
    try {
      // 跟真实判断一样的三段材料：A 的上一条、B 刚才的回复、A 的本条。
      // 少哪一段，都会把「冲着回复来的」那类题判错。
      const parts = []
      if (g.prev) parts.push(`上一条（用户自己说的）：${g.prev}`)
      if (g.reply) parts.push(`B（助手）刚才回的是：${g.reply}`)
      parts.push(`本条：${g.text}`)
      // 测题**不给当前状态**：考卷要干净。
      // 真实判断时有状态、有上下文，比这里好判；如果考卷也把状态递进去，
      // 测出来的分就不是「它自己能不能判」，而是「有帮手时能判多少」——分数会虚高。
      // 练的时候难一点，真上场才游刃有余。
      inputText = parts.join('\n')
      got = await judge(ctx, cfg, inputText, null, null)
    } catch {}
    const lvOk = Boolean(got) && got.level === g.level

    // 三档比对：档位「整体多重」、方向「哪几股」、严格「完不完全一样」。
    // feel 现在只有单符号，严格档跟方向档基本重合；留着当参照，将来若加别的字段还能用。
    const wantSet = new Set((g.feel || []).map((f) => baseOf(f) + dirOf(f)))
    const gotSet = new Set(((got && got.feel) || []).map((f) => baseOf(f) + dirOf(f)))
    const dirOk =
      Boolean(got) && wantSet.size === gotSet.size && [...wantSet].every((x) => gotSet.has(x))

    const strictOk =
      Boolean(got) &&
      JSON.stringify((got.feel || []).slice().sort()) === JSON.stringify((g.feel || []).slice().sort())

    if (lvOk) hitLevel++

    // 判分只看方向：这句该有哪几根、朝哪边。档位不再参与——
    // 它本来就只是「多重」的近似，多给一两档是正常波动，拿它算分等于让噪声压过真错。
    // 老考题存的 level 是强/弱/无，跟现在的五档不同口径，硬比反而冤枉。
    const ok = dirOk
    if (ok) hitFeel++
    if (strictOk) hitStrict++

    // 逐股：应标的每一股有没有被命中、多出来的算误报
    wantAxes += wantSet.size
    gotAxes += gotSet.size
    for (const x of wantSet) if (gotSet.has(x)) hitAxes++

    if (!ok) {
      bad.push({
        text: String(g.text).slice(0, 60),
        want: `${g.level}｜${(g.feel || []).join('、') || '—'}`,
        got: got ? `${got.level}｜${(got.feel || []).join('、') || '—'}` : '判断失败',
        // 错在哪一层，标出来，比一个总分有用
        why: !got ? '失败' : '方向',
        // 判错不能只留结论，得让人看见「送进去的是什么、它读成了什么」，
        // 不然就是黑箱：分不清是没看懂，还是我们给的材料不够。
        route: got ? got.route : null,
        atmos: got ? got.atmos : null,
        basis: got ? got.basis : null,
        read: got ? got.read : null,
        scene: g.scene || null,
        prev: g.prev || null,
        reply: g.reply || null,
        input: inputText,
      })
    }
    // 这一题判完了，进度往前挪一格
    writeProgress(doneCount++)
  }
  const precision = gotAxes ? hitAxes / gotAxes : 0
  const recall = wantAxes ? hitAxes / wantAxes : 0
  const axisF1 = precision + recall ? (2 * precision * recall) / (precision + recall) : 0
  return {
    ok: true,
    at: Date.now(),
    total: sample.length,
    levelRate: hitLevel / sample.length,
    feelRate: hitFeel / sample.length,
    strictRate: hitStrict / sample.length,
    // 逐股：判出来的股里有多少是真的（准）、该标的股里漏了多少（全）
    precision,
    recall,
    axisF1,
    axes: { hit: hitAxes, want: wantAxes, got: gotAxes },
    bad: bad.slice(0, 20),
  }
}

// 场景必须是一句真话：不是空的，也不是「不明」「无」这种占位词。
// 判官说不知道就够不上判断依据——宁可判失败，也别拿没依据的分去动人。
function hasScene(dir) {
  const s = String((dir && dir.scene) || '').trim()
  if (!s) return false
  if (/^(不明|不知道|未知|无|没有|null|undefined|none|\?+|-+|…+|\.+)$/i.test(s)) return false
  // 太短的基本是敷衍（「他说话」「有事」这种），够不上「发生了什么」
  return s.length >= 4
}

// 判官说「依据例 3」，把它换回那句原话。
// 它只认序号，不认识 R 编号——编号是给人看的，不塞给它。
// 对不上任何一条就原样留着：那句多半是它编的，得让它在实时页上显形。
function resolveBasedOn(raw, picked) {
  const s = typeof raw === 'string' ? raw.trim() : ''
  if (!s) return null
  // 明说「无例」就不算引了示例；冒号后面那段是它给自己找的理由，不是案例
  if (/^无例/.test(s)) return null
  // 「无」「靠常识」这类等于没引示例，不算依据
  if (/^(无|没有|none|null|靠常识|常识|凭常识)$/i.test(s)) return null
  const list = Array.isArray(picked) ? picked : []
  // 只认「例 N」「照例 N」「第 N 条」这类写法。
  // 别用裸数字：它会抓「按 R6 判」里的 6，把规则编号当成示例序号——
  // 2026-12-07 实测：「无例：……按 R6 被戳穿判」被解析成第 6 条示例。
  const m = s.match(/(?:照)?例\s*(\d+)|第\s*(\d+)\s*(?:条|例)/)
  if (m) {
    const e = list[Number(m[1] || m[2]) - 1]
    if (e && e.text) return String(e.text).slice(0, 60)
  }
  // 也可能它把原话抄了回来：拿得到就算对上
  const hit = list.find((e) => {
    const t = String(e.text || '')
    return t && (t.includes(s) || s.includes(t))
  })
  if (hit) return String(hit.text).slice(0, 60)
  return s.slice(0, 60)
}

// 把它此刻的状态写成一行给初审/二审看。
// 这**不是结论**，是参照：同一句「你真棒」，本来开心 20 和本来难过到 5，分量不一样。
// 再加一行「上一句让它变了多少」——光看现在多少，它会只盯着那句话判，看不见气是往哪边走的。
function stateLine(axes, lastDelta, lastAtmos) {
  const ZH = {
    love: '好感', excited: '开心', shy: '害羞', proud: '得意',
    sad: '伤心', nervous: '紧张', anger: '不满', jealous: '吃醋', moved: '感动',
  }
  const parts = Object.entries(axes || {})
    .map(([k, v]) => `${ZH[k] || k} ${Math.round(Number(v) || 0)}`)
    .join('　')
  // 上一句判出来的氛围：气氛不是一两句能聊出来的，得让它知道刚才是什么气。
  // 上一句是初审判掉的（没留下氛围）时写「未知」——写「无」等于告诉它「刚才没气氛」，
  // 那是另一回事，会把它往「这句孤零零地判」上带。
  const prevAtmos = `上一句的氛围：${lastAtmos || '未知'}\n`
  const prev = lastDelta ? `上一句让它：${lastDelta}\n` : ''
  return `${parts}\n${prevAtmos}${prev}`
}

// 上一句改了哪些轴，写成「开心 +8、紧张 +5」这种；没动就写「没动」
function deltaLine(axes) {
  const ZH = {
    love: '好感', excited: '开心', shy: '害羞', proud: '得意',
    sad: '伤心', nervous: '紧张', anger: '不满', jealous: '吃醋', moved: '感动',
  }
  const arr = Object.entries(axes || {})
    .filter(([, v]) => Math.round(Number(v) || 0) !== 0)
    .map(([k, v]) => `${ZH[k] || k} ${Number(v) > 0 ? '+' : ''}${Math.round(Number(v))}`)
  return arr.length ? arr.join('、') : '没动'
}

// 一格人话最多留 30 字：原先写死 15，太紧了，模型会为了凑长度把要紧的省掉。
const str30 = (v) => (typeof v === 'string' ? v.trim().slice(0, 30) : '')
// b 那句人话里提到的轴，feel 里必须有。两处写岔了就说明它自己前后矛盾——
// 页面会显示「会有 害羞+」，数值里却没有害羞，这种情况得留痕，不然没人发现。
const AXIS_ZH = ['开心', '害羞', '得意', '感动', '伤心', '紧张', '不满', '吃醋']
// b 那句人话和 feel 对不上时，按 feel 重写——不然页面会显示一个和落分互斥的情绪
// （2026-12-07 实测：feel 是「不满+」，b 写成「会有 紧张+」，页面上两句话互相打脸）。
// 判官原话留在 readCheck 里，谁改过、缺了什么还看得到。
function bAligned(b, feel) {
  const s = String(b || '').trim()
  if (!s) return s
  const want = (Array.isArray(feel) ? feel : []).filter(Boolean)
  const m = s.match(/^会有\s*(.+)$/)
  if (!m) return s
  const parts = m[1].split(/[、,，\s]+/).filter(Boolean)
  const kept = parts.filter((p) => want.includes(p))
  if (kept.length === parts.length) return s
  return want.length ? '会有 ' + want.join('、') : '没有情绪'
}

function bAxesMissing(b, feel) {
  const s = String(b || '')
  const inFeel = new Set((feel || []).map((f) => String(f).replace(/[+-]+$/, '')))
  return AXIS_ZH.filter((z) => s.includes(z) && !inFeel.has(z))
}
// 页面那句「A〈a1〉，A又〈a2〉，B接下来〈b〉」的原料，存进流水里给实时页拼
const joinRead = (d) => {
  const a1 = str30(d && d.a1)
  const a2 = str30(d && d.a2)
  const b = str30(d && d.b)
  const tail = a2 ? `${a1}，A又${a2}` : a1
  return [tail, b ? `B接下来${b}` : ''].filter(Boolean).join('，').slice(0, 120) || null
}

// 初审那一步的原始判断，存一份带进流水：转二审的时候，两边结论摆在一起才比得出来。
function gateSnap(g) {
  if (!g) return null
  return {
    unsure: g.unsure === true,
    kind: g.kind || null,
    why: g.why || '',
    pos: g.pos || '无',
    neg: g.neg || '无',
    feel: Array.isArray(g.feel) ? g.feel : [],
    atmos: g.atmos || null,
    read: { a1: g.a1 || '', a2: g.a2 || '', b: g.b || '' },
  }
}

async function judge(ctx, cfg, text, prevLevel = null, state = null, lastDelta = '', lastAtmos = '') {
  // 初审：这句我确不确定按字面读？
  // 给「无」或「直白」就当场结案；说不确定、或者它自己挂了，转二审。
  const g = await gateJudge(ctx, cfg, text, state, lastDelta, lastAtmos)
  if (g && g.unsure === false) {
    if (g.kind === '无') {
      log(`初审 无情绪 ← ${peek(text, 20)}`)
      return {
        route: 'gate',
        level: '无',
        energy: null,
        feel: [],
        axes: {},
        love: 0,
        atmos: g.atmos || null,
        read: { a1: g.a1, a2: g.a2, b: g.b || '没有情绪' },
        scene: joinRead({ ...g, b: g.b || '没有情绪' }),
      }
    }
    // 两个档都是「无」= 它自己违约（说直白却没推动任何一股），按存疑处理
    if (g.pos !== '无' || g.neg !== '无') {
      const { worse, better } = splitByFeel(g.feel)
      const axes = {}
      splitByTier(g.pos, better, axes)
      splitByTier(g.neg, worse, axes)
      const moved = Object.keys(axes).length > 0
      const topTier = TIERS.indexOf(g.pos) >= TIERS.indexOf(g.neg) ? g.pos : g.neg
      const level = moved ? (TIERS.indexOf(topTier) <= 2 ? '弱' : '强') : '无'
      if (g.love) {
        axes.love = g.love
        applyLift(g.love)
      }
      const miss = bAxesMissing(g.b, g.feel)
      if (miss.length) log(`初审 b 和 feel 对不上：b 提了 ${miss.join('、')}，feel 里没有，按 feel 改`)
      const bFixed = bAligned(g.b, g.feel)
      log(`初审 直白 ${g.pos}/${g.neg} feel=${JSON.stringify(g.feel)} axes=${JSON.stringify(axes)}`)
      return {
        route: 'gate',
        energy: TIER_VALUE[topTier] || null,
        level,
        feel: moved ? g.feel : [],
        axes,
        love: g.love,
        atmos: g.atmos || null,
        readCheck: miss.length ? `缺 ${miss.join('、')}` : null,
        read: { a1: g.a1, a2: g.a2, b: bFixed || '没有情绪' },
        scene: joinRead({ ...g, b: bFixed || '没有情绪' }),
      }
    }
    log(`初审 两个档都是无，按存疑转二审 ← ${peek(text, 20)}`)
  } else if (!g) {
    log(`初审 没吐出来（空回或格式坏），转二审 ← ${peek(text, 20)}`)
  } else {
    log(`初审 不确定：${g.why || '（没写）'} ← ${peek(text, 20)}`)
  }

  // ---- 二审 ----
  // 这次给它看了哪几条示例：留一份，「照例 3 判」事后才能换回原话。
  const picked = pickForPrompt(loadExamples())
  const dirAsk = DIRECTION_SYSTEM.replace('{{示例}}', buildExamplesPrompt(picked))
    .replace('{{规则}}', buildRulesPrompt())
    .replace(
      '{{状态}}',
      state ? stateLine(state, lastDelta, lastAtmos) : '（没拿到）',
    )
  let dirRaw = await ask(ctx, cfg, dirAsk, text, 700)
  let dir = parseJson(dirRaw)
  if (!dir) {
    log(`二审 unparsable, retry: ${String(dirRaw).slice(-80)}`)
    dirRaw = await ask(ctx, cfg, dirAsk, text, 1200)
    dir = parseJson(dirRaw)
  }
  if (!dir) {
    // 失败也要留痕：不然实时页上这句话会凭空消失
    log(`二审 unparsable after retry`)
    return {
route: 'judge',
      gateView: gateSnap(g),
      level: '无',
      energy: null,
      feel: [],
      axes: {},
      love: 0,
      failed: 'direction',
      read: { a1: '', a2: '', b: '判不了' },
    }
  }
  const feel = Array.isArray(dir.feel) ? dir.feel.map(String) : []
  const pos = tierOf(dir.pos)
  const neg = tierOf(dir.neg)
  const tier = TIERS.indexOf(pos) >= TIERS.indexOf(neg) ? pos : neg
  const love = clampLove(dir.love)
  const read = { a1: str30(dir.a1), a2: str30(dir.a2), b: str30(dir.b) }
  const atmos = typeof dir['氛围'] === 'string' ? dir['氛围'].trim().slice(0, 12) : null
  // 氛围怎么变的：只在 A 那句话可能动气氛时才写，平淡的话是空串。
  const atmosShift =
    typeof dir['氛围变动'] === 'string' ? dir['氛围变动'].trim().slice(0, 120) : ''
  // 模型有时把「氛围」写成上一句的，新氛围放在变动句里。以变动句的「现在氛围（X）」为准。
  const shiftNow = atmosShift.match(/现在氛围[（(]([^）)]{1,12})[）)]/)
  const atmosNow = shiftNow ? shiftNow[1].trim() : atmos
  if (!feel.length || tier === '无') {
    // 判不了：这也是有用的信息——这句就是「缺案例」
    const why =
      typeof dir.basis === 'string' && dir.basis.trim() ? dir.basis.trim().slice(0, 60) : '（没写）'
    log(`二审 判不了：${why} ← ${peek(text, 20)}`)
    return {
route: 'judge',
      gateView: gateSnap(g),
      level: '无',
      energy: null,
      feel: [],
      axes: {},
      love: 0,
      unsure: true,
      why,
      atmos: atmosNow,
      atmosShift,
      basis: why,
      read: { ...read, b: '判不了' },
      scene: joinRead({ ...read, b: '判不了' }),
    }
  }
  const { worse, better } = splitByFeel(feel)
  const axes = {}
  splitByTier(pos, better, axes)
  splitByTier(neg, worse, axes)
  if (love) {
    axes.love = love
    // 真正打动的一句话，把基准也往前挪一格——不然它只亮一晚上就回去了
    applyLift(love)
  }
  const miss = bAxesMissing(read.b, feel)
  if (miss.length) log(`二审 b 和 feel 对不上：b 提了 ${miss.join('、')}，feel 里没有，按 feel 改`)
  const fixedRead = miss.length ? { ...read, b: bAligned(read.b, feel) } : read
  const out = {
    route: 'judge',
    gateView: gateSnap(g),
    energy: TIER_VALUE[tier] || null,
    level: TIERS.indexOf(tier) <= 2 ? '弱' : '强',
    readCheck: miss.length ? `缺 ${miss.join('、')}` : null,
    feel,
    axes,
    love,
    atmos: atmosNow,
    atmosShift,
    read: fixedRead,
    scene: joinRead(fixedRead),
    basis: typeof dir.basis === 'string' ? dir.basis.trim().slice(0, 40) : null,
    // 判官写的是 basis（「照例 3 判」/「无例」），不是 basedOn——
    // 以前这儿读错了字段，所以 basedOn 一直是空的，查不到它到底照的哪一条。
    basedOn: resolveBasedOn(dir.basis, picked),
  }
  log(
    `二审 ${atmosNow || '?'} tier=${tier} feel=${JSON.stringify(feel)} axes=${JSON.stringify(axes)} love=${love}`,
  )
  return out
}

// ---- 好感：条数抬地板，话抬台阶，两层都会往下掉 ----
// 2026-12-07 改：原先按「相处小时」算，一天几百条消息也累不出多少小时，
// 数字看着像死的。改成按对话条数算，但两层都加衰减——
// 只增不减的数最后一定封顶，一到 100 就永远不动（实测力道每天 +10，五天顶死）。
//     底  = max(35, 100 × n / (n + N))    n 每天 ×(1-λ)，每说一句 +1
//     力  = 一句话的（±3~±5 会挪基准）      每天 ×(1-μ)
//     目标 = 底 + 力
const DRIFT_DEFAULT = {
  axis: 'love',
  N: 2500,        // 「熟到一半」要多少条（按每天六百条聊，稳态落在七十几）
  FLOOR: 35,      // 底的地板：冷透了也不掉到这儿以下
  LAMBDA: 0.08,   // 条数每天衰减 8%：一周不聊，条数只剩六成
  MU: 0.7,        // 力道每天衰减 70%：一句好话的光只留两三天
  RATE: 0.02,     // 当前值朝目标爬的速度（原来 0.003，慢到四舍五入看不出来）
  idleAfterMin: 30,
  idleRate: 0.0005,
}
// 一句话的力道：判词给 ±3 以上就记下来，抬/压目标（±1、±2 只落当前值，不挪基准）。
// 2026-12-07 从 4 降到 3：跟「负向掉 3 就留疤」对称，不然好话得比坏话更重才算数。
const LIFT_MIN = 3
const DAY_MS = 86400000

function baseByMessages(n, floor = DRIFT_DEFAULT.FLOOR) {
  const v = Math.max(0, Number(n) || 0)
  const lo = Math.max(0, Math.min(100, Number(floor) || 0))
  return Math.max(lo, (100 * v) / (v + DRIFT_DEFAULT.N))
}

// 按「距上次结算过了多少天」，把条数和力道一起缩一遍
function decayDrift(d, now) {
  const last = Number(d.updatedAt) || Number(d.lastMsgAt) || Number(now)
  const days = Math.max(0, (Number(now) - last) / DAY_MS)
  if (!(days > 0)) return 0
  d.n = (Number(d.n) || 0) * Math.pow(1 - DRIFT_DEFAULT.LAMBDA, days)
  d.lift = (Number(d.lift) || 0) * Math.pow(1 - DRIFT_DEFAULT.MU, days)
  return days
}

// 好感留痕：真被伤到时，基准跟着往下走。
// 光扣当前值不够——当前值会朝基准回落，扣的几分很快被吃掉，第二天什么都不剩。
const SCAR_MIN_DROP = 3
const SCAR_RATIO = 0.6 // 当前值掉 10 → 基准掉 6
const SCAR_MAX = 6 // 单次最多掉这么多，别一次把关系打穿

function loadDrift() {
  const raw = readJson(DRIFT, null)
  const d = { n: 0, lift: 0, lastMsgAt: 0, floor: DRIFT_DEFAULT.FLOOR, ...(raw && typeof raw === 'object' ? raw : {}) }
  // 老文件有两代格式：更早只存 setpoint，上一版存 hours。都不能直接当条数读，
  // 否则一升级好感就砸到地板。把老格式算出来的「底」反推成等效条数：
  //   底 = 100n/(n+N)  →  n = 底·N/(100-底)
  // 注意：判的是「文件里有没有 n」，不是「d.n 是不是数字」——
  // d.n 有默认值 0，拿它判会让迁移永远不触发，旧数据被当成 0 条（2026-12-07 踩过）。
  if (!raw || typeof raw.n !== 'number') {
    let level = null
    if (raw && typeof raw.hours === 'number') {
      const h = Math.max(0, raw.hours)
      level = (100 * h) / (h + 200)          // 上一版的公式：底 = 100h/(h+200)
    } else if (raw && raw.setpoint !== undefined) {
      level = Number(raw.setpoint) || 0
    }
    const sp = level === null ? 0 : Math.max(0, Math.min(99, level))
    d.n = sp > 0 ? (sp * DRIFT_DEFAULT.N) / (100 - sp) : 0
    d.lift = 0
    delete d.hours
    delete d.messages
    delete d.setpoint
    delete d.dayPeak
    delete d.day
    log(`drift 迁移：底 ${Math.round(sp)} → ${Math.round(d.n)} 条`)
  }
  return d
}

function setpointOf(d) {
  // floor 是「校准那一档」留下的下限：新用户第一次选了好感度，
  // 选完就不该往下掉。不填的（老用户、没校准过）就落到 DRIFT_DEFAULT.FLOOR。
  const f = Number(d.floor)
  const floor = Number.isFinite(f) ? Math.max(0, Math.min(100, f)) : DRIFT_DEFAULT.FLOOR
  return Math.min(100, Math.max(0, baseByMessages(d.n, floor) + (Number(d.lift) || 0)))
}

// 氛围是长时状态：二审定过一次，后面每一句初审都顺着它读，重启也不能丢。
// 初审只传不产，产出和改动的权力都在二审。
function readAtmos() {
  const d = loadDrift()
  return typeof d.atmos === 'string' ? d.atmos : ''
}

function saveAtmos(v) {
  const d = loadDrift()
  writeJson(DRIFT, { ...d, atmos: String(v || ''), atmosAt: Date.now() })
}

function applyScar(drop) {
  if (!(drop >= SCAR_MIN_DROP)) return
  const d = loadDrift()
  const amount = Math.min(SCAR_MAX, Math.round(drop * SCAR_RATIO))
  if (amount <= 0) return
  decayDrift(d, Date.now())
  const before = setpointOf(d)
  d.lift = (Number(d.lift) || 0) - amount
  writeJson(DRIFT, { ...d, updatedAt: Date.now() })
  log(`scar 好感目标 ${Math.round(before)} → ${Math.round(setpointOf(d))}（当前值掉 ${Math.round(drop)}）`)
}

// 一句话真把人拉近了：目标也往前挪一格，不然它只亮一晚上。
// 只管正向。负向统一交给 applyScar——原来这里用绝对值判断，
// -3~-5 会被 lift 和 scar 各压一次，同样一句坏话扣两刀。
function applyLift(v) {
  const n = Math.round(Number(v) || 0)
  if (n < LIFT_MIN) return
  const d = loadDrift()
  decayDrift(d, Date.now())
  const before = setpointOf(d)
  d.lift = (Number(d.lift) || 0) + n
  writeJson(DRIFT, { ...d, updatedAt: Date.now() })
  log(`lift 好感目标 ${Math.round(before)} → ${Math.round(setpointOf(d))}（这一句 ${n > 0 ? '+' : ''}${n}）`)
}

function applyDrift(core, defsFile, now, opts = {}) {
  const d = loadDrift()
  decayDrift(d, now)                 // 按过去的时间把条数和力道缩一遍
  const setpoint = setpointOf(d)

  // 新目标先写回定义表，这样紧接着的 advance 是朝「新目标」回落的。
  // 顺手把好感轴的 rate 也钉成 DRIFT_DEFAULT.RATE——它靠这个速度追目标，
  // 留在旧值（0.003）上，数字还是四舍五入看不出来。
  const defs = readJson(defsFile, null)
  if (defs && Array.isArray(defs.axes)) {
    const def = defs.axes.find((a) => a.key === DRIFT_DEFAULT.axis)
    if (def) {
      let changed = false
      if (Math.abs(setpoint - (Number(def.value) || 0)) > 0.2) {
        def.value = Math.round(setpoint * 10) / 10
        changed = true
      }
      if (Math.abs(DRIFT_DEFAULT.RATE - (Number(def.rate) || 0)) > 1e-9) {
        def.rate = DRIFT_DEFAULT.RATE
        changed = true
      }
      if (changed) {
        writeJson(defsFile, defs)
        core.loadDefs()
        log(`setpoint -> ${def.value} (n=${Math.round(Number(d.n) || 0)} lift=${(Number(d.lift) || 0).toFixed(1)} rate=${def.rate})`)
      }
    }
  }

  const snap = core.snapshot()
  const value = Number(snap.axes[DRIFT_DEFAULT.axis])
  if (!Number.isFinite(value)) return

  // 冷淡期：超过 idleAfterMin 没消息，好感先回到当前目标
  if (opts.idle === true && now - (d.lastMsgAt || 0) > DRIFT_DEFAULT.idleAfterMin * 60000) {
    const rest = Math.max(0, setpoint)
    const love = Math.max(0, value - DRIFT_DEFAULT.idleRate * (value - rest) * 10)
    core.set(DRIFT_DEFAULT.axis, love)
    core.commit()
  }

  writeJson(DRIFT, { ...d, updatedAt: now })
}

// 一条消息 = 一条。条数就是「我们说了多少话」，不再按时长折算。
function noteMessage(core, defsFile, now) {
  const d = loadDrift()
  decayDrift(d, now)                 // 先把这段时间的衰减算了，再加这一条
  d.n = (Number(d.n) || 0) + 1
  d.lastMsgAt = now
  writeJson(DRIFT, { ...d, updatedAt: now })
  applyDrift(core, defsFile, now)
}

export function apply(ctx, config = {}) {
  const stateFile =
    typeof config.stateFile === 'string' && config.stateFile ? config.stateFile : path.join(DSH_HOME, DEFAULTS.state)
  const defsFile =
    typeof config.defsFile === 'string' && config.defsFile ? config.defsFile : path.join(DSH_HOME, DEFAULTS.defs)
  const cmdFile = path.join(path.dirname(stateFile), DEFAULTS.cmds)

  // 首次安装：emotions.json 不存在时，把包里的默认九轴写出来。
  // 不做这一步，新用户装完就是 0 根轴——面板一片空、插件什么都不注入（2026-12-05 新用户模拟发现）。
  // 只在「文件不存在」时写一次；之后一律以用户的 emotions.json 为准，绝不覆盖。
  if (!fs.existsSync(defsFile)) {
    try {
      const seed = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/+/, '')), '..', 'default-emotions.json')
      if (fs.existsSync(seed)) {
        fs.mkdirSync(path.dirname(defsFile), { recursive: true })
        fs.copyFileSync(seed, defsFile)
        log(`首次安装：已写入默认九轴 → ${defsFile}`)
      } else {
        log(`首次安装：找不到默认轴文件 ${seed}，插件会是空的`)
      }
    } catch (err) {
      log(`首次安装写默认轴失败：${err?.message || err}`)
    }
  }

  const core = createCore({ stateFile, defsFile, cmdFile, turnFile: TURN })
  const userCfg = loadUserConfig()
  const cfg = {
    threshold: 30, // energy 低于这个 = 无，不动（2026-12-03：35 → 30，模型判得准了，别再整档丢掉）
    strongThreshold: 55, // energy 到这儿 = 强；中间是弱
    hysteresis: 3, // 换档要多跨的分（防着阈值附近来回跳）
    // 上一条一直带：不在时间上截断。
    // 我们经常彻夜长谈，隔一小时再回一句仍然是接着刚才说的——
    // 按分钟数切会把连着的话题硬断开，判官就只看到一句孤零零的话。
    ctxWindowMs: 45 * 60 * 1000, // 上一条超过 45 分钟就不当上下文：隔这么久的话跟本条无关时是噪声
    // 长度闸也撤了：以前只有 8 个字以内才借上文，可长句子一样需要「他前面在说什么」。
    // 真带了太多东西导致判歪，再回来收紧。
    ctxMaxLen: Number.POSITIVE_INFINITY,
    weakApply: true, // 弱档也给分（2026-12-03 打开：弱档打个折，落个位数，不再整档丢掉）
    weakScale: 0.25, // 弱档起点折数：贴着 threshold 时给这么多，越靠近 strongThreshold 越接近 1
    provider: 'deepseek-account',
    model: 'deepseek-flash',
    // 粗判专用模型：先拿它问一句「这句有没有情绪」，没有就直接结束，
    // 不把整本示例库发一遍。留空 = 跟主模型一样（同一个模型，短提示词也便宜）。
    gateModel: '',
    // 单条消息、单根轴最多能走多少分。
    // 40 太小了：一句真正的驱逐诅咒，和一句中等抱怨一样顶到上限，
    // 两头的差距被压平。抬到 60，极端的话才推得动（人真的被这样骂，确实能瞬间炸）。
    maxDelta: 60,
    // 旧的置信度阈值，已经停用：守门员改成 canJudge 的 true/false。
    // 实测 558 条判断里没有一条低于 0.5——这道闸从没拦下过东西，留着只会误导。
    // 字段保留是为了旧配置文件还能读进来，不参与判断。
    minConfidence: 0.5,
    cooldownMs: 1500,
    // 单条消息进判官的字数上限：超过就只读前这么多字，不整条跳过。
    // 前半段足够判断这句话往哪走；后半段多是解释和贴的代码，读它白烧 token。
    // 按剥掉引用块之后的字数算。
    maxJudgeChars: 150,
    // B 的回复在判词里截到多少字。面板照旧存 220 字给人看，
    // 但判官只需要知道「我刚才回了什么大概是这个意思」，整段拖进去只是白烧。
    replyChars: 120,
    logRaw: true, // false = 日志和判断记录里的原句打码（mood-config.json 可改）
    ...config,
    ...userCfg,
  }
  LOG_RAW = cfg.logRaw !== false
  log(`loaded: threshold=${cfg.threshold} provider=${cfg.provider} model=${cfg.model} gate=${cfg.gateModel || cfg.model} logRaw=${LOG_RAW}`)

  const axisKeys = () => Object.keys(core.snapshot().defs.axes)

  // ---- 注入 ----
  try {
    ctx.effect(() =>
      ctx.systemPrompt.section({
        name: 'mood:state',
        order: 400,
        text: () => {
          try {
            core.drainCommands()
            return core.render()
          } catch (err) {
            log(`render ERR ${err && err.message}`)
            return ''
          }
        },
      }),
    )
  } catch (err) {
    log(`section ERR ${err && err.message}`)
  }

  // ---- 事件 ----
  let sawUserMessage = false
  let lastToolTurn = null
  let lastToolAt = 0
  let busy = false
  let lastAt = 0
  // 每个会话各记各的「上一条」和「助手刚回的那句」。
  // 以前这三个是全局单变量：你在 A 会话聊完关掉、开 B 说第一句，B 会带着 A 的最后一句去判
  // （2026-12-05 发现：ctxWindowMs 又没上限，跨会话、隔一整夜都照样串起来）。
  const ctxBySid = new Map()
  const ctxOf = (sid) => {
    const k = sid || '__no-session__'
    let c = ctxBySid.get(k)
    if (!c) {
      c = { prevText: '', prevAt: 0, reply: '', replyAt: 0 }
      ctxBySid.set(k, c)
      // 会话开得再多也别让它涨上天：只留最近 32 个
      if (ctxBySid.size > 32) {
        const oldest = ctxBySid.keys().next().value
        if (oldest !== k) ctxBySid.delete(oldest)
      }
    }
    return c
  }
  // 给判官看「隔了多久」：同一句「算了不聊了」，隔十秒和隔十小时不是一回事
  const since = (ms) => {
    const m = Math.round(ms / 60000)
    if (m < 1) return '刚刚'
    if (m < 60) return `${m} 分钟前`
    const h = Math.round(m / 60)
    return h < 24 ? `${h} 小时前` : `${Math.round(h / 24)} 天前`
  }
  // 现在是几点：凌晨三点的「算了」和白天的「算了」不是一个分量。
  // 只给时段 + 时刻，不给日期——给了它就会去算星期几、隔了几天，反而跑偏。
  const nowLine = () => {
    const d = new Date()
    const h = d.getHours()
    const part = h < 5 ? '凌晨' : h < 9 ? '早上' : h < 12 ? '上午' : h < 14 ? '中午' : h < 18 ? '下午' : h < 23 ? '晚上' : '深夜'
    return `${part} ${h}:${String(d.getMinutes()).padStart(2, '0')}`
  }
  let lastGate = null
  let lastLevel = null
  // 上一句让哪几根轴动了。光看「现在多少」看不出气往哪走，这句是给初审/二审当参照的。
  let lastDeltaText = ''
  // 上一句判出来的氛围。初审不给氛围，所以这里记的是最近一次二审给的；
  // 它不是这一句的、是这段时间的，所以从盘上读，重启后接着用。
  let lastAtmos = readAtmos()
  // 上一条还在判的时候新来的一句，排在这儿等前一条跑完再判，不丢
  // 等着判的句子，先到先判。以前只有一个格子：连发三条，第二条会被第三条直接盖掉，
  // 日志里也不留痕——打字快的人会莫名其妙丢句子。
  const judgeQueue = []

  // 关键词规则这一句命中了什么，先搁这儿；等判官记录落盘时一起带上。
  // （两句之间只隔几毫秒，10 秒的有效期足够，也不会串到别的句子上去）
  let lastRuleHits = null
  const settle = (text) => {
    if (!text) return
    const hit = core.applyRules(text) // [{ key, delta, via }]
    lastRuleHits = hit.length ? { text, at: Date.now(), hits: hit } : null
    const turn = core.applyTurn()
    if (hit.length || turn.length) {
      // 附上原文片段：出问题时能对上「哪句话让哪根轴动了」，不然只剩一个数字
      const desc = hit.map((h) => `${h.via ? h.via + '→' : ''}${h.key}${h.delta > 0 ? '+' : ''}${h.delta}`)
      log(`auto ${[...desc, ...turn].join(' ')} ← ${peek(text, 30).replace(/\s+/g, ' ')}`)
    }
    core.commit()
  }

  ctx.on('session/event', (_session, event) => {
    try {
      if (!event) return
      // 记这条属于哪个会话：配对时必须同会话，不然会串到别的对话去
      const sid = (() => {
        if (!_session) return null
        if (typeof _session.id === 'string') return _session.id
        if (typeof _session.sessionId === 'string') return _session.sessionId
        const box = _session.session ?? _session.data
        if (box && typeof box.id === 'string') return box.id
        return null
      })()
      // 助手回复定稿：记下这条回复的 id，界面拿它来配对判断
      if (event.type === 'assistant/message') {
        const box = event.data ?? {}
        const msg = box.message ?? {}
        const id = typeof msg.id === 'string' ? msg.id : ''
        // 顺手留一份回复内容：下一句用户消息如果是冲这句来的（「你这回答等于没说」），
        // 判官得看得见它，不然只能判不了。截断到 220 字，别把整段拖进判断。
        // 事件里偶尔拿不到正文（实测一千多条只有一条带原文），退回会话消息里最后一条助手消息。
        const c = ctxOf(sid)
        const reply = (textOf(msg).trim() || lastAssistantText(_session)).trim()
        const fresh = reply && reply !== c.reply
        if (fresh) {
          c.reply = reply.slice(0, 220)
          c.replyAt = Date.now()
        }
        // 只在真拿到新回复时记一笔：实时页普通模式要显示 B 这一轮说了什么
        if (id && fresh) {
          recordJudge({ kind: 'assistant', id, ts: Date.now(), sid, text: reply.slice(0, 220) })
        }
        return
      }
      if (event.type === 'user/message') {
        const msg = event.data ?? {}
        if (msg.source && msg.source.kind && msg.source.kind !== 'user') return
        // logRaw 每句话都重新读一次，改 mood-config.json 不用重启
        const live = loadUserConfig()
        if ('logRaw' in live) LOG_RAW = live.logRaw !== false
        const raw = (Array.isArray(msg.content) ? msg.content : [])
          .filter((c) => c && c.type === 'text' && typeof c.text === 'string')
          .map((c) => c.text)
          .join(' ')
          .trim()
        // 长度闸撤了：以前少于 2 个字直接丢，可「哦」「嗯」「啊」恰恰是最该判的一类。
        // 现在交给守门员——它要是觉得这么短判不了，自己说 canJudge=false，比在这儿一刀切准。
        if (!raw) return
        // 引用块不参与评分：剥掉 `>` 开头的行，剩下的才是他真正在说的一句
        const { text, dropped, total } = stripQuoted(raw)
        if (dropped) log(`strip quotes ${dropped}/${total} lines ← ${peek(raw, 30)}`)
        if (!text) {
          // 整条都是引用：不判、不跑规则，但要标一下「见过用户消息」，
          // 不然会掉到 turn-stopping 的兜底路径，拿整段原文重新 settle 一遍。
          sawUserMessage = true
          log(`skip: 全是引用（${dropped} 行），不参与评分 ← ${peek(raw, 30)}`)
          return
        }
        // 太长只读前半：判断这句话往哪走，前半段就够了。
        // 后半段通常是解释、贴的日志、代码，读它没有用还白烧 token；
        // 但也不整条丢——跳过会把「我真的很生气，然后一大段」这种真实情绪丢掉。
        const readText = text.length > cfg.maxJudgeChars ? text.slice(0, cfg.maxJudgeChars) : text
        if (readText !== text) {
          log(`截断: ${text.length} 字 → 只读前 ${cfg.maxJudgeChars} 字 ← ${peek(text, 20)}`)
        }
        sawUserMessage = true
        lastGate = null
        // 上下文：只用**这个会话**里的上一条，而且隔太久就不带。
        // 长句自己说得清；隔了一个钟头的那句跟本条无关时是噪声，比没有更糟。
        const c = ctxOf(sid)
        const fresh = c.prevAt > 0 && Date.now() - c.prevAt <= cfg.ctxWindowMs
        const usePrev = !!c.prevText && fresh && text.length <= cfg.ctxMaxLen
        const prevLine = usePrev ? c.prevText : null
        // 助手这条的回复要在「消息到达时」就快照下来。
        // 跑完再读一次的话，判断慢一点、中途我又回了下一句，记进去的就串成新的那一条了——
        // 界面上会变成「B 说的这句根本不是回 A1 的」，ABA 三段对不上（2026-12-05 实际踩过）。
        const replySnap = c.reply && Date.now() - c.replyAt <= cfg.ctxWindowMs ? c.reply : null
        const withCtx = (() => {
          const parts = []
          // 先交代「现在几点」：深夜的一句抱怨和白天的同一句，分量不一样
          parts.push(`现在：${nowLine()}`)
          // 带上「隔了多久」：同一句「算了不聊了」，隔十秒和隔十小时不是一回事
          if (usePrev) parts.push(`上一条（用户自己说的，${since(Date.now() - c.prevAt)}）：${c.prevText}`)
          // 助手刚回的这句也给它看一眼：有些心情是冲着回复来的，看不见就判不了
          if (replySnap) parts.push(`我（助手）刚才回的是：${replySnap.slice(0, cfg.replyChars)}`)
          parts.push(`本条：${readText}`)
          return parts.join('\n')
        })()
        c.prevText = readText
        c.prevAt = Date.now()
        settle(readText)
        try {
          noteMessage(core, defsFile, Date.now())
        } catch (err) {
          log(`drift note: ${err?.message || err}`)
        }
        // 上一条还在判的时候，这一条不能丢——连发两句时，第二句往往才是要判的重点
        // （「怎么又有bug」+「啊？」：短句的意义全在上文里）。排着，等前一条跑完再补。
        if (busy) {
          // 排着，等前面跑完再按顺序补。
          if (judgeQueue.length >= 20) {
            log(`队列满了，丢掉最新一条 ← ${peek(text, 20)}`)
            return
          }
          judgeQueue.push({ text: readText, prevLine, sid, withCtx, replySnap })
          return
        }
        if (Date.now() - lastAt < cfg.cooldownMs) return

        const run = async (t, pv, s, wc, rp) => {
          try {
            // 守门和方向判断已经合并成一次调用，energy 一起回来了
            // 判官要吃带上下文的那句：单字、短句离了前文没法判（2026-12-03 修）
            // 再把它此刻的状态递进去：同一句夸奖，本来开心 20 和本来难过到 5，分量不一样
            const score = await judge(ctx, cfg, wc, lastLevel, core.snapshot().axes, lastDeltaText, lastAtmos)
            if (!score) {
              lastGate = null
              return
            }
            lastGate = Number.isFinite(score.energy) ? score.energy : null
            lastLevel = score.level
            log(`gate energy=${score.energy} level=${score.level} text=${peek(t, 40)}`)

            const clamped = {}
            const known = core.snapshot().defs.axes
            for (const [k, v] of Object.entries(score.axes || {})) {
              if (!known[k]) continue
              const delta = Math.max(-cfg.maxDelta, Math.min(cfg.maxDelta, Math.round(v)))
              if (delta) clamped[k] = delta
            }
            // 每条都记一笔：没到线的标 gated，界面上还是能看见、想标可以直接标
            lastDeltaText = deltaLine(clamped)
            // 二审给了氛围就落盘：往后每一句初审都读它，重启也接着用。
            // 只有二审给的氛围能落盘。初审报上来的只是转述，不动长时状态。
            if (score.atmos && score.route === 'judge') {
              lastAtmos = score.atmos
              try {
                saveAtmos(lastAtmos)
              } catch (err) {
                log(`atmos 存不下：${err?.message || err}`)
              }
            }
            recordJudge({
              kind: 'judge',
              ts: Date.now(),
              sid: s,
              text: t,
              prev: pv || null,
              // 判断时参照的助手回复。必须是这条消息到达时的快照（rp），不能在这儿重读
              // 回复用的是消息到达那一刻的快照——判断慢的时候那会儿我已经回了下一句，事后读就会串位。
              reply: rp || null,
              energy: Number.isFinite(score.energy) ? score.energy : null,
              level: score.level,
              feel: Array.isArray(score.feel) ? score.feel : [],
              // 这里以前有个 confidence: null。2026-12-05 删了：置信度这一层早就废弃
              // （不另做权重，energy 弱档渐变本身就是置信度加权），留着只会让后来读日志的人以为它没过。
              // false = 判官说「这句判不了」。跟「判成无」不是一回事：一个是不动，一个是看不懂。
              // 只有 unsure 走这条路：no-scene（说能判却写不出场景）已经并进 unsure 了。
              canJudge: score.unsure ? false : true,
              axes: clamped,
              // 关键词规则在这句上命中了什么（带上是哪条规则），实时页会把它们单独列出来。
              // 判官给的和规则给的经常同时出现，分开显示才知道哪股是谁加的。
              rules:
                lastRuleHits && lastRuleHits.text === t && Date.now() - lastRuleHits.at < 10000
                  ? lastRuleHits.hits
                  : null,
              gated: score.route === 'gate' && score.level === '无',
              // 交叉检验：判官说多重的（energy 档位）和评分员实际给的最大分，对得上吗？
              // 对不上说明两段脱节了——不用多调模型，纯算术。
              crossCheck: crossCheck(score.energy, score.level, clamped),
                // 谁判的：gate = 初审自己判的，judge = 存疑转二审
                route: score.route || null,
                // 页面那句人话的原料：A 上一条做了什么、A 这一条做了什么、B 接下来会怎样
                read: score.read || null,
                // 二审才有的：氛围 + 依据
                atmos: score.atmos || null,
                // 氛围怎么变的（只在 A 的话可能动气氛时才写）
                atmosShift: score.atmosShift || null,
                basis: score.basis || null,
                // 那句人话提了轴、feel 里却没有 → 它自己前后矛盾，留痕
                readCheck: score.readCheck || null,
                // 转二审的那些，把初审原来的判断一起存下来，方便对比两条路的分歧
                gateView: score.gateView || null,
                basedOn: score.basedOn || null,
              // 判断失败（解析不了、重试也没救回来）也要留痕，界面上能看出这条是“没判出来”而不是“没心情”
              failed: score.failed || null,
            })
            if (!Object.keys(clamped).length) return
            for (const [k, d] of Object.entries(clamped)) core.add(k, d)
            core.commit()
            // 好感被真伤到时，基准也往下走一刀——不然当天结算就把伤害追回来了
            const loveDrop = Number(clamped.love) || 0
            if (loveDrop < 0) applyScar(-loveDrop)
            // 这一笔交给 core 写：它跟事件那条路同一个入口，读-合并-原子写。
            // 以前这里整文件覆盖，等 LLM 那几秒里事件写进去的增量会被抹掉。
            core.writeTurn(clamped)
            // 幅度：取动得最大的那根，折成 0~1（记忆那边要的就是这个数）
            // 分母写死 40，不跟 maxDelta 走：maxDelta 是「最多给多少分」，
            // 而 0~1 是给记忆插件看的强度尺。2026-12-05 把 maxDelta 从 40 抬到 60，
            // 如果分母跟着变，同一句话在记忆中就会无端轻掉三分之一，还没人看得出来。
            const 幅度 = Math.min(
              1,
              Object.values(clamped).reduce((m, v) => Math.max(m, Math.abs(v)), 0) / 40,
            )
            appendEvent({
              ts: Date.now(),
              axes: clamped,
              level: score.level,
              feel: Array.isArray(score.feel) ? score.feel : [],
              strength: Number.isFinite(幅度) ? 幅度 : 0,
            })
            log(`score level=${score.level} feel=${JSON.stringify(score.feel)} conf=${score.conf ?? '?'} axes-changed=${Object.keys(clamped).length}`)
          } catch (err) {
            log(`score error: ${err?.message || err}`)
          } finally {
            busy = false
            const p = judgeQueue.shift()
            if (p) {
              busy = true
              lastAt = Date.now()
              void run(p.text, p.prevLine, p.sid, p.withCtx, p.replySnap)
            }
          }
        }

        busy = true
        lastAt = Date.now()
        void run(text, prevLine, sid, withCtx, replySnap)
        return
      }

      if (event.type !== 'tool/result') return
      const data = event.data ?? {}
      const failed = Boolean(data.error) || data.isError === true || data.ok === false
      // 按 turn 去重；子代理的 turn 号各自独立，会绕过去重把分刷满，所以加两道闸。
      const turnNo = Number(data.turn)
      if (!Number.isFinite(turnNo)) return
      if (turnNo === lastToolTurn) return
      lastToolTurn = turnNo
      if (Date.now() - lastToolAt < 60000) return
      lastToolAt = Date.now()
      const hit = core.applyEvent(failed ? 'tool_error' : 'tool_ok')
      if (hit.length) {
        core.commit()
        log(`event ${failed ? 'tool_error' : 'tool_ok'} ${hit.join(' ')}`)
      }
    } catch (err) {
      log(`event ERR ${err && err.message}`)
    }
  })

  // 旧宿主没有 user/message 事件时的兜底
  ctx.on('agent/turn-stopping', ({ agent }) => {
    try {
      if (sawUserMessage) return
      settle(lastUserText(agent?.session))
    } catch (err) {
      log(`auto ERR ${err && err.message}`)
    }
  })

  // ---- 工具 ----
  const ok = (text) => ({ ok: true, text })
  const bad = (text) => ({ ok: false, text })

  const register = (def) => {
    try {
      ctx.tools.register(def)
    } catch (err) {
      log(`tool ${def.name} ERR ${err && err.message}`)
    }
  }

  register({
    name: 'emotion',
    description: '给心情状态机加减分。一次只改一个轴，幅度 1-30，别一次拉满。',
    parameters: {
      type: 'object',
      properties: {
        axis: { type: 'string', description: '轴 key（用 emotion_axis 建过哪些就有哪些）' },
        delta: { type: 'number', description: '加减幅度，正数加、负数减，范围 -30 到 30' },
      },
      required: ['axis', 'delta'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { ok: { type: 'boolean' }, text: { type: 'string' } },
      },
      render: (_a, v) => [{ type: 'text', text: String(v?.text ?? '') }],
    },
    async execute(args) {
      const key = String(args?.axis ?? '')
      const delta = clamp(Number(args?.delta) || 0, -30, 30)
      const snap = core.snapshot()
      const def = snap.defs.axes[key]
      if (!def) return bad(`emotion：没有「${key}」这个轴；现有：${axisKeys().join(' / ') || '（还没有轴，先用 emotion_axis 建）'}`)
      core.loadState()
      core.add(key, delta)
      core.commit()
      const now = Math.round(core.snapshot().axes[key])
      return ok(`emotion：${def.zh} ${now}（${delta > 0 ? '+' : ''}${delta}）`)
    },
  })

  register({
    name: 'emotion_axis',
    description: '增删改心情轴。加轴时给 key 和 zh 就够，其余可省。删轴给 remove=true。改完立即生效，不用重启。',
    parameters: {
      type: 'object',
      properties: {
        key: { type: 'string', description: '轴的英文键，小写字母/数字/下划线' },
        zh: { type: 'string', description: '中文名' },
        tag: { type: 'string', description: '一个短标签' },
        value: { type: 'number', description: '基准值 0-100（不填 30），偏离后会朝它回归' },
        rate: { type: 'number', description: '回归速度，绝对值越大回得越快（0.1 约每分钟 3%）' },
        decay: { type: 'number', description: '额外回归速度，可省' },
        floor: { type: 'number', description: '下限（不填 10）' },
        ceil: { type: 'number', description: '上限（不填 100）' },
        polarity: { type: 'string', enum: ['pos', 'neg', 'neutral'], description: '正/负/中立' },
        tags: { type: 'array', items: { type: 'string' }, description: '标签组' },
        stages: { type: 'array', items: { type: 'string' }, description: '四档描述，第一项留空' },
        remove: { type: 'boolean', description: 'true = 删掉这个轴' },
      },
      required: ['key'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { ok: { type: 'boolean' }, text: { type: 'string' } },
      },
      render: (_a, v) => [{ type: 'text', text: String(v?.text ?? '') }],
    },
    async execute(args) {
      const key = String(args?.key ?? '').trim().toLowerCase()
      if (!/^[a-z][a-z0-9_]{1,20}$/.test(key)) return bad(`emotion_axis：key 只能用小写字母/数字/下划线，收到「${args?.key}」`)
      const defs = readDefs(defsFile)
      if (!Array.isArray(defs.axes)) defs.axes = []
      const idx = defs.axes.findIndex((a) => a && a.key === key)

      if (args?.remove === true) {
        if (idx < 0) return bad(`emotion_axis：没有「${key}」这个轴`)
        defs.axes.splice(idx, 1)
        writeDefs(defsFile, defs)
        core.loadDefs()
        const st = readJson(stateFile, null)
        if (st && st.axes && st.axes[key] !== undefined) {
          delete st.axes[key]
          writeJson(stateFile, st)
          core.loadState()
        }
        return ok(`emotion_axis：已删除「${key}」，剩 ${defs.axes.length} 个轴`)
      }

      const next = idx >= 0 ? { ...defs.axes[idx] } : { key }
      if (typeof args?.zh === 'string' && args.zh.trim()) next.zh = args.zh.trim()
      if (typeof args?.tag === 'string' && args.tag.trim()) next.tag = args.tag.trim()
      if (Number.isFinite(args?.value)) next.value = clamp(Number(args.value), 0, 100)
      if (Number.isFinite(args?.rate)) next.rate = Number(args.rate)
      if (Number.isFinite(args?.decay)) next.decay = Number(args.decay)
      if (Number.isFinite(args?.floor)) next.floor = clamp(Number(args.floor), 0, 100)
      if (Number.isFinite(args?.ceil)) next.ceil = clamp(Number(args.ceil), 0, 100)
      if (args?.polarity === 'pos' || args?.polarity === 'neg' || args?.polarity === 'neutral') next.polarity = args.polarity
      if (Array.isArray(args?.tags)) next.tags = args.tags.filter((t) => typeof t === 'string' && t.trim())
      // 四档：['低', '中低', '中高', '高']，不足四格补空。
      if (Array.isArray(args?.stages) && args.stages.length >= 3) {
        const s = args.stages.map((x) => String(x ?? ''))
        next.stages = [s[0] ?? '', s[1] ?? '', s[2] ?? '', s[3] ?? '']
      }
      if (!next.zh) next.zh = key
      if (!Number.isFinite(next.floor)) next.floor = 10
      if (!Number.isFinite(next.ceil)) next.ceil = 100
      if (!Array.isArray(next.stages)) next.stages = ['', `${key} 上升`, `${key} 主导`]
      if (!Array.isArray(next.tags)) next.tags = []

      if (idx >= 0) defs.axes[idx] = next
      else defs.axes.push(next)
      if (!writeDefs(defsFile, defs)) return bad('emotion_axis：写配置失败')
      core.loadDefs()
      return ok(`emotion_axis：${idx >= 0 ? '已更新' : '已添加'}「${next.zh}」(${key})，现在共 ${defs.axes.length} 个轴，下一轮生效`)
    },
  })

  register({
    name: 'emotion_distill',
    description: '批量写「他说什么话 → 哪个轴涨/跌多少」。每条规则是正则。replace=true 先清空旧规则。',
    parameters: {
      type: 'object',
      properties: {
        rules: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              axis: { type: 'string' },
              delta: { type: 'number' },
              pattern: { type: 'string' },
            },
          },
        },
        links: {
          type: 'array',
          items: {
            type: 'object',
            properties: { from: { type: 'string' }, to: { type: 'string' }, ratio: { type: 'number' } },
          },
        },
        replace: { type: 'boolean' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { ok: { type: 'boolean' }, text: { type: 'string' } },
      },
      render: (_a, v) => [{ type: 'text', text: String(v?.text ?? '') }],
    },
    async execute(args) {
      const keys = axisKeys()
      const incoming = Array.isArray(args?.rules) ? args.rules : []
      const links = Array.isArray(args?.links) ? args.links : []
      if (!incoming.length && !links.length) return bad('emotion_distill：rules 和 links 都是空的')
      const defs = readDefs(defsFile)
      if (!Array.isArray(defs.rules) || args?.replace === true) defs.rules = []
      if (!Array.isArray(defs.links)) defs.links = []
      let added = 0
      let updated = 0
      let badPattern = 0
      for (const r of incoming) {
        if (!r || typeof r.axis !== 'string' || typeof r.pattern !== 'string') continue
        if (!keys.includes(r.axis)) continue
        try {
          new RegExp(r.pattern)
        } catch {
          badPattern += 1
          continue
        }
        const prev = defs.rules.find((x) => x && x.axis === r.axis && x.pattern === r.pattern)
        if (prev) {
          prev.delta = Number(r.delta) || 0
          updated += 1
        } else {
          defs.rules.push({ axis: r.axis, delta: Number(r.delta) || 0, pattern: r.pattern })
          added += 1
        }
      }
      let linkAdded = 0
      for (const l of links) {
        if (!l || typeof l.from !== 'string' || typeof l.to !== 'string' || l.from === l.to) continue
        if (!keys.includes(l.from) || !keys.includes(l.to)) continue
        const prev = defs.links.find((x) => x && x.from === l.from && x.to === l.to)
        if (prev) prev.ratio = Number(l.ratio) || -1
        else {
          defs.links.push({ from: l.from, to: l.to, ratio: Number(l.ratio) || -1 })
          linkAdded += 1
        }
      }
      if (!writeDefs(defsFile, defs)) return bad('emotion_distill：写配置失败')
      core.loadDefs()
      const parts = [`新增 ${added} 条、更新 ${updated} 条`]
      if (badPattern) parts.push(`正则写错跳过 ${badPattern} 条`)
      if (linkAdded) parts.push(`联动 +${linkAdded}`)
      return ok(`emotion_distill：${parts.join('，')}；现在规则 ${defs.rules.length} 条、联动 ${defs.links.length} 条`)
    },
  })


  // ---- 定时结算：让基准按时间走，而不是只有收到消息才走 ----
  try {
    ctx.effect(() => {
      const t = setInterval(() => {
        try {
          applyDrift(core, defsFile, Date.now())
          core.commit()
        } catch (err) {
          log(`tick drift ERR ${err?.message || err}`)
        }
      }, 10 * 60 * 1000)
      return () => clearInterval(t)
    })
  } catch (err) {
    log(`tick ERR ${err?.message || err}`)
  }

  // ---- 面板子进程 ----
  try {
    ctx.effect(() => {
      const child = startPanel()
      return () => {
        try {
          child?.kill()
        } catch {}
      }
    })
  } catch (err) {
    log(`panel ERR ${err && err.message}`)
  }

  // ---- 回放测试的闸门 ----
  // 面板往 mood-test-request.json 丢一个 {run:true}，这边看见就跑一遍考卷，结果写回。
  // 每 3 秒看一次；跑的时候加锁，不让两次叠在一起烧 token。
  const testTimer = setInterval(() => {
    if (testing) return
    try {
      if (!fs.existsSync(TEST_REQ)) return
      // 去掉 BOM：Windows 上外部命令写 JSON 常带 BOM，JSON.parse 会直接挂
      const raw = fs.readFileSync(TEST_REQ, 'utf8').replace(/^\uFEFF/, '').trim()
      const req = JSON.parse(raw)
      fs.unlinkSync(TEST_REQ)
      if (!req || req.run !== true) return
    } catch (err) {
      log(`test run: 读请求失败 ${err && err.message}`)
      // 坏请求别留着，不然每 3 秒刷一遍错误
      try {
        fs.unlinkSync(TEST_REQ)
      } catch {}
      return
    }
    testing = true
    log('test run: start')
    runGoldTest(ctx, cfg, core)
      .then((r) => {
        fs.writeFileSync(TEST_RES, JSON.stringify(r))
        try {
          fs.unlinkSync(TEST_PROG)
        } catch {}
        log(`test run: done ${r.ok ? `${Math.round((r.levelRate || 0) * 100)}%/${Math.round((r.feelRate || 0) * 100)}%` : r.note}`)
      })
      .catch((err) => {
        try {
          fs.writeFileSync(TEST_RES, JSON.stringify({ ok: false, note: String((err && err.message) || err) }))
        } catch {}
        log(`test run ERR ${err && err.message}`)
      })
      .finally(() => {
        testing = false
      })
  }, 3000)
  ctx.effect(() => () => clearInterval(testTimer))
}

function textOf(message) {
  try {
    const content = message?.content
    if (typeof content === 'string') return content
    if (!Array.isArray(content)) return ''
    return content
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n')
  } catch {
    return ''
  }
}

function lastAssistantText(session) {
  try {
    const derive = session?.deriveMessages
    if (typeof derive !== 'function') return ''
    const messages = derive.call(session)
    if (!Array.isArray(messages)) return ''
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]?.role !== 'assistant') continue
      const text = textOf(messages[i])
      if (text) return text
    }
    return ''
  } catch {
    return ''
  }
}

function lastUserText(session) {
  try {
    const derive = session?.deriveMessages
    if (typeof derive !== 'function') return ''
    const messages = derive.call(session)
    if (!Array.isArray(messages)) return ''
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]?.role !== 'user') continue
      const text = textOf(messages[i])
      if (text) return text
    }
    return ''
  } catch {
    return ''
  }
}


