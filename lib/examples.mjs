// 评分示例：数据、校验、拼 prompt。
// 示例从代码里拆出来放 examples.json，编辑页和插件共用这一份。
// v2（2026-12-02）：tone（褒/贬/中性）+ weight 合并成一个「档位」：强 / 弱 / 无。
// 用户看得懂强弱，看不懂权重；而且 tone 和 weight 说的是同一件事，留两个字段迟早打架。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
// 用户的示例库放 ~/.dsh，不放插件目录。
// 2026-12-05 前它读的是插件目录里的 examples.json——开发时两者恰好重合，看不出来；
// 但用户重装插件会连带把 node_modules 清空，他一条条攒出来的示例就没了，
// 而且 PRIVACY 写的是 ~/.dsh，等于文档在说假话。
const DSH_HOME =
  process.env.DSH_HOME || path.join(process.env.USERPROFILE ?? process.env.HOME ?? '.', '.dsh')
export const EXAMPLES_FILE = path.join(DSH_HOME, 'examples.json')
// 默认示例留在插件目录：那是出厂值，跟着插件版本走
export const DEFAULT_FILE = path.join(HERE, '..', 'examples-default.json')

// 示例库上限。它同时也是进 prompt 的上限：库里有多少就进多少，
// 满了之后再收的句子不再教学，转去测试集当考题（见 GOLD_FILE）。
export const EXAMPLES_CAP = 30
// 测试集：人工确认过、又从没交给它学过的句子。永远不进 prompt，只拿来考。
export const GOLD_FILE = path.join(HERE, '..', 'tests', 'gold.json')

// 档位：这条例子代表的心情有多强
export const LEVELS = ['强', '弱', '无']

// 顺序跟状态栏的轴一一对应（好感没有对应的 feel）。
// 每个心情都带方向：`+` = 这句话让这股心情**上来**，`-` = 把它**压下去**（安抚、哄、别多想）。
// 一个符号就够，不带重复。**分量不归 feel 管**，全交给 energy——
// 这样「紧张+」永远指同一件事，不会因为判官估的分量不同就判成两个答案。
export const BASE_FEELS = ['开心', '害羞', '得意', '感动', '伤心', '紧张', '不满', '吃醋']
export const SIGNS = ['+', '-']
export const FEELS = BASE_FEELS.flatMap((f) => SIGNS.map((s) => f + s))

/** 老数据里写的是光秃秃的「害羞」，没写方向的一律当成「害羞+」。 */
export function 规范feel(arr) {
  if (!Array.isArray(arr)) return []
  const kept = []
  for (const raw of arr) {
    const s = String(raw).trim()
    const f = BASE_FEELS.includes(s) ? s + '+' : s
    // 老数据里的「开心++」「紧张---」一律收成一个符号——分量归 energy，feel 只管方向。
    const m = f.match(/^(.+?)([-+]+)$/)
    const flat = m ? m[1] + (m[2][0] === '-' ? '-' : '+') : f
    if (FEELS.includes(flat) && !kept.includes(flat)) kept.push(flat)
  }
  return kept
}

/** 老数据兼容：有 tone/weight 没 level 的，按原来的语义折成档位。 */
export function 折算档位(e) {
  if (LEVELS.includes(e?.level)) return e.level
  const tone = String(e?.tone || '')
  if (tone === '中性' || !tone) return '无'
  const w = Number(e?.weight)
  if (Number.isFinite(w) && w >= 1.2) return '强'
  return '弱'
}

function clamp01(n) {
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0.8
}

function normalize(e) {
  if (!e || typeof e !== 'object') return null
  const text = String(e.text || '').trim()
  if (!text) return null
  const feel = 规范feel(e.feel)
  // 档位跟着 feel 走：选了情绪就不可能还是「无」。
  // 以前这里优先信存着的 level，于是「新卡片默认无 + 选了情绪」永远存不进去——
  // 保存时报「档位是『无』就别填 feel」，2026-12-07 实测踩到（第 20 条）。
  const level = feel.length ? (e.level === '无' ? '弱' : 折算档位(e)) : '无'
  return {
    text,
    prev: e.prev ? String(e.prev).trim() : null,
    // 助手当时回的那句。真实判断有三段材料（A 上一条 / B 回复 / A 本条），
    // 测题要复现同一份，缺一段就会把「冲着回复来的」那类题判错。
    // 但只留 80 字：判断只要知道 B 回了什么类型的话，全文是负担。
    reply: e.reply ? String(e.reply).trim().slice(0, 80) : null,
    // 语境：这句话在说什么。面板保存会按这里重建对象，字段漏在这儿就会被静默丢掉（2026-12-03 踩过）
    scene: e.scene ? String(e.scene).trim() : null,
    // 氛围：这条示例当时是什么气氛（八个词之一）。二审先判氛围，所以教材里得带着它，
    // 不然它只能凭感觉猜——「场景这么难总结吗？」被猜成紧绷，就是缺这个。
    atmos: e.atmos ? String(e.atmos).trim() : null,
    level,
    feel,
    confidence: clamp01(Number(e.confidence)),
    // 好感：这条示例示范「该不该动关系」。±1~±5 现在都落地（2026-12-07 取消小分清零），
    // 教材里仍偏重「真伤到」「真打动」这两种。没写就是 0。
    love: Number.isFinite(Number(e.love))
      ? Math.max(-5, Math.min(5, Math.round(Number(e.love))))
      : null,
    // 这条示例示范的是哪条判定规则（R1~R5，其余归「其他」）。覆盖率就是按它统计的。
    rule: ruleOf(e),
    // true = 这条教的是「判不了」，不是「没心情」。两者在 prompt 里输出格式不一样。
    unsure: e.unsure === true,
    // 原判快照：收进示例那一刻，判官给的档位和 feel。
    // 之后在面板里改示例，只改上面那层，origin 不动——这样「原判 → 改正」的对比才留得住。
    // 同样，字段漏在这儿会被重建时丢掉，所以必须在这儿声明一遍。
    origin: originOf(e.origin),
  }
}

/** 原判快照：判官当时给了什么。字段不全也收，缺的写 null。 */
export function originOf(raw) {
  if (!raw || typeof raw !== 'object') return null
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null)
  return {
    ts: num(raw.ts),
    energy: num(raw.energy),
    level: LEVELS.includes(raw.level) ? raw.level : null,
    feel: 规范feel(raw.feel),
    axes: raw.axes && typeof raw.axes === 'object' ? raw.axes : null,
    // 判官当时判得了没有。false = 它说这句判不了，这本身就是原判的一部分。
    canJudge: raw.canJudge === false ? false : raw.canJudge === true ? true : null,
    confidence: num(raw.confidence),
  }
}

function readList(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'))
    const list = Array.isArray(j.examples) ? j.examples : []
    return list.map(normalize).filter(Boolean)
  } catch {
    return []
  }
}

/** 自用示例；没有的话退回默认示例（新装用户第一句也能被正常判）。 */
export function loadExamples() {
  const mine = readList(EXAMPLES_FILE)
  return mine.length ? mine : readList(DEFAULT_FILE)
}

/** 默认示例（去敏感化版，30 条：强 10 / 弱 10 / 无 10）。新装用户靠它冷启动，别掺私人句子。
 *  ⚠️ 强档里必须留一条「贬低人」的（R7，不满+ 伤心+ 无上限）——那是尺子的上限刻度，
 *  抽掉的话判官不知道「最重」长什么样，中等的抱怨就会被顶格给。 */
export function loadDefaultExamples() {
  return readList(DEFAULT_FILE)
}

// 判定规则清单：19 条，给面板分组、覆盖率、一致性检查用。
// ⚠️ 判官读的不是这里——它读 lib/index.js 的 DIRECTION_SYSTEM 加示例库的内容。
// 改这里的 desc 只影响界面和自检；要改判定行为，去改 DIRECTION_SYSTEM。
// suggest 是给「覆盖率」用的现成例句——用户只点鼠标，不用自己想句子。
export const RULES = {
  // 顺序 = 判错代价。越靠前，判错越离谱，越该先看。
  // 这个顺序同时决定：覆盖率表从上往下的次序、以及提示词里规则的先后。

  // ---- 第一梯队：字面不能当真（先认出是哪一种，别按字面判）----
  R1: {
    short: "反话",
    desc: '反着说的：字面和真意相反，两种——好话坏说（「你可真厉害」，其实在嫌）→ 不满+、伤心+；坏话好说（「你可真笨」，其实是宠）→ 开心+、害羞+。看他真想要哪个',
    suggest: [],
  },

  R2: {
    short: "夸张",
    // 字面上的心情强度远远大过真实心情：文言腔、典故、表演式感叹。
    // 判据只有一条——上下文里有没有对应的事发生。有事照字面判，没事按玩笑。
    desc: '话说得特别满（文言腔、掉书袋），但真有那么大的事吗？没有 → 当玩笑：开心+、害羞+、紧张-；真有坏事，照字面判',
    suggest: [],
  },

  R3: {
    short: "双关",
    desc: '一句话两层意思（双关）→ 他在逗你：开心+、紧张-、伤心-；听不出来就说听不懂，别认真答',
    auto: ['开心+', '紧张-', '伤心-'],
    suggest: [],
  },

  R4: {
    short: "玩笑",
    // 必须排在主语判断之前：玩笑先过一道关，过了就直接给开心，不再往下走。
    desc: '玩笑、打趣，损的是事不是人（笑你慢、笑你笨手笨脚）→ 开心+、紧张-，别当攻击。讽刺看 R1、夸张看 R2、双关看 R3、梗看 R5',
    auto: ['开心+', '紧张-'],
    suggest: [],
  },

  R5: {
    short: "网梗",
    desc: '梗、黑话、方言、网络用语 → 有同类示例就照示例判，没有就判无',
    auto: [],
    suggest: [],
  },

  // ---- 下面这些编号 2026-12-07 起停用 ----
  // 只有 R1–R5 进提示词、单独成组；R6 之后的话归「其他」（面板里的 R0）。
  // 定义留在这儿只为读得懂旧数据里挂过的编号，不要往提示词里送、也不要在面板上立组头。
  R6: {
    desc: '认栽、被戳穿、被揭短 → 害羞+、紧张-',
    suggest: [],
  },

  R7: {
    // 按主语规则：说「B 做的事」只给不满；只有给 B 这个人下定义（笨、蠢、没用）才加伤心。
    desc: '说的是你做的事，还是你这个人：提要求、指哪里不对 → 不判；带刺的挑刺 → 不满+；说你笨、说你废 → 不满+、伤心+；骂到「滚」→ 可带 紧张+',
    suggest: [],
  },

  R8: {
    desc: '越界（说了不要还继续）→ 紧张+、不满+',
    suggest: [],
  },

  R9: {
    desc: '拿别人跟你比（别人更好、别家模型更强）→ 吃醋+、开心-',
    suggest: [],
  },

  R10: {
    // 2026-12-05 对齐：以前这条写的是「→ 不满+」，可判官提示词（③.2）写的是「判无，
    // 只有反复提、加重才给 1~3」。两边打架，模型看到哪个就按哪个——现在统一成后者。
    desc: '说工具、说事情（崩了、白折腾）→ 一般不判；反复提、加重了才给 不满+',
    suggest: [],
  },

  R11: {
    desc: '在说自己的心情（复盘、解释状态）→ 不判',
    suggest: [],
  },

  R12: {
    desc: '安慰你、让你别担心 → 感动+、紧张-；把你逗回来 → 开心+、伤心-',
    suggest: [],
  },

  R13: {
    // 2026-12-05 把 R19（被捧、赢了 → 得意）并进来了。
    // 以前拆两条：夸就给开心、被捧就给得意——可「这个好有意思」两条都沾得上，
    // 判官站在岔路口犹豫，最后瞎报 basedOn。合成一条、让它自己裁，比让它硬选一条更像人。
    // 裁量的依据必须写死，不然就是碰运气：夸的是人，还是他做出来的东西。
    desc: '被夸：夸你这个人（暖心、谢谢）→ 开心+，可带 感动+；夸你做成的事、你的判断（「你这次猜对了」）→ 得意+，可带 开心+；分不清只给 开心+',
    suggest: [],
  },

  R14: {
    desc: '被撩、被夸得不好意思 → 害羞+、紧张+',
    suggest: [],
  },

  R15: {
    desc: '划线、拒绝 → 按语气 无/弱/强',
    suggest: [],
  },

  R16: {
    desc: '技术提问、下指令、陈述事实 → 不判',
    suggest: [],
  },

  R17: {
    // 开放型：这条讲的是「跟着上一条走」，轴不限定——上一条什么情绪都可能带出来。
    // 所以它不参加「示例用的轴必须写在描述里」那条检查，否则描述得把九根轴全列一遍。
    open: true,
    desc: '短句，但上一句带着心情 → 接着上文判。上一条在抱怨就 紧张+；答应得轻快就 开心+、紧张-',
    suggest: [],
  },

  R18: {
    desc: '短句或单字，没有上文 → 判不了',
    suggest: [],
  },

}

// R19 已于 2026-12-05 并进 R13：夸「这个人」→ 开心，夸「他做出来的东西、他的判断」→ 得意。
// 拆成两条时判官在「这算夸还是算捧」上反复犹豫，最后挑不出条，还瞎报 basedOn。

/** 示例对应的规则编号；老数据没有就返回 null。 */
export function ruleOf(e) {
  const r = String((e && e.rule) || '').trim()
  if (RULES[r]) return r
  // 手动加的示例没有 rule 字段（那不是人填的，是点建议例句带进来的）。
  // 所以再按原文认一遍：跟某条规则的建议例句对得上，就算这条规则覆盖了。
  // 不然句子填了、覆盖率还显示缺，白填。
  const t = String((e && e.text) || '').replace(/\s+/g, '')
  if (!t) return null
  for (const [k, v] of Object.entries(RULES)) {
    for (const s of v.suggest || []) {
      if (String((s && s.text) || '').replace(/\s+/g, '') === t) return k
    }
  }
  return null
}

export function usingDefaults() {
  return readList(EXAMPLES_FILE).length === 0
}

// ---- 测试集 ----
// 跟示例库分开存：那边是教它的，这边是考它的，混了就测不出东西。

export function loadGold() {
  return readList(GOLD_FILE)
}

export function saveGold(list) {
  try {
    fs.mkdirSync(path.dirname(GOLD_FILE), { recursive: true })
    fs.writeFileSync(
      GOLD_FILE,
      JSON.stringify(
        { version: 1, note: '人工确认过的考题。永远不进 prompt——进了就等于把考题当练习题。', examples: list },
        null,
        2,
      ) + '\n',
      'utf8',
    )
    return { ok: true }
  } catch (e) {
    return { ok: false, errors: [String(e?.message || e)] }
  }
}

export function validateExamples(list) {
  const errors = []
  if (!Array.isArray(list) || !list.length) return ['至少要留一条示例']
  if (list.length > EXAMPLES_CAP) errors.push(`最多 ${EXAMPLES_CAP} 条示例；再多会转进测试集`)
  list.forEach((e, i) => {
    const n = normalize(e)
    if (!n) {
      errors.push(`第 ${i + 1} 条：句子不能为空`)
      return
    }
    if (n.text.length > 300) errors.push(`第 ${i + 1} 条：句子太长（超过 300 字）`)
    if (!LEVELS.includes(折算档位(e))) errors.push(`第 ${i + 1} 条：档位必须是 ${LEVELS.join(' / ')}`)
    if (!Array.isArray(e.feel)) {
      errors.push(`第 ${i + 1} 条：feel 必须是数组`)
    } else {
      // 老数据写光秃秃的「害羞」也收（会被当成「害羞+」），只挡真不认识的值
      const bad = e.feel.map(String).filter((f) => !FEELS.includes(f) && !BASE_FEELS.includes(f))
      if (bad.length) errors.push(`第 ${i + 1} 条：不认识的 feel ${bad.join('、')}`)
    }
    if (e.prev && String(e.prev).length > 200) errors.push(`第 ${i + 1} 条：上一条太长（超过 200 字）`)
    if (n.level === '无' && n.feel.length) errors.push(`第 ${i + 1} 条：档位是「无」就别填 feel`)
    if (n.level !== '无' && !n.feel.length) errors.push(`第 ${i + 1} 条：档位是「${n.level}」但没填 feel`)
  })
  return errors
}

export function saveExamples(list) {
  const errors = validateExamples(list)
  if (errors.length) return { ok: false, errors }
  const payload = { version: 2, examples: list.map(normalize) }
  const tmp = EXAMPLES_FILE + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n')
  fs.renameSync(tmp, EXAMPLES_FILE)
  return { ok: true, errors: [] }
}

// 进 prompt 的条数上限。12 太挤（新加的总把旧的挤掉），30 是质量和成本的折中：
// 留出余量给「改判」长出来的新样本，不至于一来就顶掉老的。
const PROMPT_CAP = 30
const LEVEL_QUOTA = { 强: 10, 弱: 10, 无: 10 }

/**
 * 从库里挑 20 条进 prompt。
 * 先按档位分名额（不然容易全是同一种，示例就失去覆盖面），
 * 再在每一档里按置信度从高到低挑；同分时新加的优先。
 * 某一档不够了，空出来的名额让剩下所有条目按置信度补。
 */
// 提示词配额：判官只处理「字面不能当真」，所以示例按三类分，各给固定位子。
// 24 / 4 / 2 —— 库里再长，进提示词的也永远这么多，不会跟着胖。
const CLASS_QUOTA = { hard: 24, maybe: 4, plain: 2 }
function classOf(e) {
  const r = String(e.rule || '').toUpperCase()
  if (/^R[1-5]$/.test(r)) return 'hard' // 字面不能当真：初审放行、判官判的那些
  if (e.unsure) return 'maybe' // 判不了
  return 'plain' // 其余的参照（两可、字面锚点）
}

/** 按类别配额挑示例：每类各给固定位子，多的留给库，不进提示词。 */
export function pickQuota(list) {
  const buckets = { hard: [], maybe: [], plain: [] }
  for (const e of list) buckets[classOf(e)].push(e)
  const out = []
  for (const k of ['hard', 'maybe', 'plain']) out.push(...buckets[k].slice(0, CLASS_QUOTA[k]))
  return out
}

export function pickForPrompt(list, cap = PROMPT_CAP) {
  const all = list.map((e, i) => ({ e, i }))
  if (all.length <= cap) return all.map((x) => x.e)
  const rank = (a, b) => b.e.confidence - a.e.confidence || b.i - a.i
  const picked = []
  const taken = new Set()
  for (const [level, quota] of Object.entries(LEVEL_QUOTA)) {
    const group = all.filter((x) => x.e.level === level).sort(rank)
    for (const x of group.slice(0, quota)) {
      picked.push(x)
      taken.add(x.i)
    }
  }
  const rest = all.filter((x) => !taken.has(x.i)).sort(rank)
  for (const x of rest) {
    if (picked.length >= cap) break
    picked.push(x)
  }
  return picked
    .sort((a, b) => rank(a, b))
    .slice(0, cap)
    .map((x) => x.e)
}

export function buildExamplesPrompt(list) {
  const all = (list && list.length ? list : loadExamples()).map(normalize).filter(Boolean)
  if (!all.length) return ''
  const examples = pickQuota(all)
  const lines = examples.map((e, i) => {
    const no = `例${i + 1}`
    const head = []
    // 语境＝这句示例在讲什么事。只写案情，别写「该给什么」「他是什么心情」。
    if (e.scene) head.push(`${no} 语境：${e.scene}`)
    // 氛围：教它这类话通常发生在什么气氛里（八个词之一）
    if (e.atmos) head.push(`   氛围：${e.atmos}`)
    if (e.prev) head.push(`A上：${e.prev}`)
    if (e.reply) head.push(`B回：${e.reply}`)
    head.push(`A：${e.text}`)
    // 答案用简写：判不了 / 无 / 直接列轴。完整 JSON 只在开头示范一次。
    // 以前每条都挂一份 JSON，光那一段就四十字，三十条白吞一千多。
    const ans = e.unsure
      ? '判不了'
      : e.feel && e.feel.length
        ? e.feel.join(' ')
        : '无'
    return `${head.join('\n')}\n → ${ans}${e.love ? `　好感 ${e.love > 0 ? '+' : ''}${e.love}` : ''}`
  })
  return (
    '以下示例说明判断口径。**A 是用户，B 是助手（也就是我）**。每条后面「→」就是 A 这句话该让 B 得到的判断。\n' +
    '「判不了」＝梗、黑话、离开上文就看不懂，给 {"canJudge":false,"feel":[]}。\n' +
    '「无」＝看懂了，但这句话没推动任何一股，只给 {"canJudge":true,"feel":[]}。\n' +
    '其余就是哪几股、带方向，**按主次排，最重的放第一个**。比如「→ 不满+ 伤心+」对应 {"canJudge":true,"feel":["不满+","伤心+"]}。\n' +
    '示例只示范方向，不给分数——分量上一道门已经定了，不归你。\n' +
    '后面如果还跟着「好感 ±N」，那是这段话真的动了关系——把人往外推、或者真被戳到心里，才给。\n' +
    '示例里的「语境」是这条示例讲的事，只写发生了什么事，不写该给什么判断：实际判断时没有这一行，' +
    '只看给你的 A 上一条、B 的回复、A 本条，不要因为没有语境就改口径，也不要凭空补一个语境。\n' +
    lines.join('\n')
  )
}

// 规则清单：只喂进提示词的五类（R1–R5）。
// R6 之后那些不进提示词，塞进去只会让判官报出「按 R14 加害羞+」这种对不上的编号
// ——2026-12-07 实测踩到：面板上已经只剩五类，判词里还在引 R14。
const PROMPT_RULES = ['R1', 'R2', 'R3', 'R4', 'R5']

export function buildRulesPrompt() {
  const lines = PROMPT_RULES
    .filter((k) => RULES[k])
    .map((k) => `${k}｜${String(RULES[k].desc || '').trim()}`)
  return (
    '【规则清单 · 只列进提示词的五类】\n' +
    '下面是这五类的口径。判的时候照上面的判法走，这份清单用来对照——\n' +
    '口径和示例对不上时，还是照示例。这五类之外的话，不用套编号，按示例判；没有像的就说「无例」。\n' +
    lines.join('\n')
  )
}

