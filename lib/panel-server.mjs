import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { loadExamples, saveExamples, LEVELS, FEELS, BASE_FEELS, 折算档位, originOf, EXAMPLES_CAP, loadGold, saveGold, RULES } from './examples.mjs'

// 数据跟主插件同一套：$DSH_HOME 或 ~/.dsh（别人机器上没有 D:\dsh）。
const DSH_HOME = process.env.DSH_HOME || path.join(process.env.USERPROFILE ?? process.env.HOME ?? '.', '.dsh')
const DEFS = process.env.EMOTION_DEFS || path.join(DSH_HOME, 'emotions.json')
const STATE = process.env.EMOTION_STATE || path.join(DSH_HOME, 'emotion-state.json')
const TURN = process.env.EMOTION_TURN || path.join(DSH_HOME, 'affect-turn.json')
// 面板 HTML 跟着插件走（assets/panel.html），不再依赖 D:\dsh\tools
const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\//, ''))
const HTML = path.join(HERE, '..', 'assets', 'panel.html')
// 九根轴的地基：包里那份默认表。emotions.json 还没写出来的时候拿它顶着。
const DEFAULT_DEFS = path.join(HERE, '..', 'default-emotions.json')
// 判官规则原文。存在就以它为准（index.js 启动时读同一份），不存在就退回内置那份。
const RULES_FILE = path.join(HERE, '..', 'judge-rules.txt')
const PORT = Number(process.env.EMOTION_PORT || 7799)
const JUDGE = path.join(DSH_HOME, 'mood-judgements.jsonl')
// 回放测试的两个中转文件，跟主进程那边同名
const TEST_REQ = path.join(DSH_HOME, 'mood-test-request.json')
const TEST_RES = path.join(DSH_HOME, 'mood-test-result.json')
const TEST_PROG = path.join(DSH_HOME, 'mood-test-progress.json')
const CORRECTIONS = path.join(DSH_HOME, 'mood-corrections.json')
// 界面上的小开关（现在只有清零音效）。存在服务器这侧，是因为面板页和聊天页不同源，
// 各存 localStorage 会各说各话；写成一个文件，两边读的是同一份。
const UI_PREFS = path.join(DSH_HOME, 'mood-ui.json')
// 首次校准：老用户带着感情基础来装插件，不该从「陌生」起步
const DRIFT_FILE = path.join(DSH_HOME, 'mood-drift.json')
// 三档换算成「等效对话条数」（底 = 100n/(n+2500)，地板 35）
// 卡片上是 20 / 50 / 75 分，反推出来就是下面这些条数
const CALIB = {
  new: { n: 625, level: 20 },
  some: { n: 2500, level: 50 },
  old: { n: 7500, level: 75 },
}
/** 读判断流水：judge 是「判了什么」，assistant 是「哪条回复」，按时间就近配对 */
function readJudgeRows() {
  try {
    return fs
      .readFileSync(JUDGE, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l)
        } catch {
          return null
        }
      })
      .filter(Boolean)
  } catch {
    return []
  }
}

/**
 * 给定助手回复 id，找它对应的那次判断。
 * 配对按「时间最接近」来，不能只看“之前最近一条”——
 * 判断是异步的，有时比回复还晚落地，按“之前”找就会落到上一句去。
 */
function findJudgement(messageId) {
  const rows = readJudgeRows()
  if (!messageId) {
    let last = null
    for (const r of rows) if (r.kind === 'judge') last = r
    return { judged: last, anchor: null }
  }
  const anchor = rows.find((r) => r.kind === 'assistant' && r.id === messageId)
  // 找不到这条回复就返回空——绝不拿别的会话的顶上
  if (!anchor) return { judged: null, anchor: null }
  let best = null
  let bestGap = Infinity
  for (const r of rows) {
    if (r.kind !== 'judge') continue
    if (anchor.sid && r.sid && r.sid !== anchor.sid) continue
    const gap = Math.abs(r.ts - anchor.ts)
    if (gap < bestGap) {
      bestGap = gap
      best = r
    }
  }
  // 隔得太远（两分钟以上）就当没配到，别硬凑
  if (!best || bestGap > 120000) return { judged: null, anchor }
  return { judged: best, anchor }
}

function load(p, fb) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')) } catch { return fb }
}
function save(p, v) {
  fs.writeFileSync(p, JSON.stringify(v, null, 2))
}
// 默认开声音；文件里缺哪项就补哪项，别因为一个老文件让整块设成 undefined
function loadUi() {
  const cur = load(UI_PREFS, {})
  return { sound: cur.sound !== false }
}
function emptyDefs() {
  return { version: 1, axes: [], combos: [], rules: [], events: [], links: [] }
}
function snapshot() {
  // 九根轴是这个插件的地基，不该依赖「插件主体先跑一遍、把 emotions.json 写出来」。
  // 文件还没有（刚装完 / 插件没加载 / 加载失败）就用包里那份默认表顶着，
  // 面板永远立着这九根轴——空面板会让人以为插件坏了，而不是以为它还没跑起来。
  let defs = load(DEFS, null)
  if (!defs || !Array.isArray(defs.axes) || defs.axes.length === 0) {
    defs = load(DEFAULT_DEFS, emptyDefs())
  }
  const st = load(STATE, { axes: {} })
  const vals = st.axes ?? {}
  return {
    empty: (defs.axes ?? []).length === 0,
    axes: (defs.axes ?? []).map((a) => ({
      key: a.key,
      zh: a.zh ?? a.key,
      tag: a.tag ?? '',
      value: Math.round(Number(vals[a.key] ?? a.value ?? 0)),
      rate: Number(a.rate ?? 0),
      decay: Number(a.decay ?? 0),
      polarity: a.polarity === 'pos' || a.polarity === 'neg' ? a.polarity : 'neutral',
      tags: Array.isArray(a.tags) ? a.tags : [],
      stages: Array.isArray(a.stages) ? a.stages : ['', '', '', ''],
    })),
    rules: (defs.rules ?? []).map((r) => ({ axis: r.axis, delta: r.delta, deltas: r.deltas, pattern: r.pattern })),
    events: (defs.events ?? []).map((e) => ({ on: e.on, axis: e.axis, delta: e.delta })),
    links: (defs.links ?? []).map((l) => ({ from: l.from, to: l.to, ratio: l.ratio })),
    combos: (defs.combos ?? []).map((c) => ({ when: c.when, text: c.text })),
  }
}
function readBody(req) {
  return new Promise((resolve) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      try { resolve(JSON.parse(raw || '{}')) } catch { resolve({}) }
    })
  })
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost')
  const send = (code, body, type = 'application/json; charset=utf-8') => {
    res.writeHead(code, {
      'content-type': type,
      'cache-control': 'no-store',
      // GUI 页面在另一个端口，客户端组件要跨源读 /state；只读接口，放开来源即可。
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'content-type',
    })
    res.end(typeof body === 'string' ? body : JSON.stringify(body))
  }

  // 浏览器跨源 POST 会先发预检；不接这个，按钮点了就是「没反应」
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers': 'content-type',
      'access-control-max-age': '600',
      'cache-control': 'no-store',
    })
    return res.end()
  }

  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    try { return send(200, fs.readFileSync(HTML, 'utf8'), 'text/html; charset=utf-8') }
    catch (e) { return send(500, 'panel html missing: ' + e.message) }
  }
  if (req.method === 'GET' && url.pathname === '/api/state') return send(200, snapshot())

  if (req.method === 'POST' && url.pathname === '/api/set') {
    const b = await readBody(req)
    // 高级关着就不让改：面板上滑杆已经锁了，这是第二道。只锁界面锁不住人——
    // 接口谁都能直接打，等于没锁。
    if (b.advanced !== true) {
      return send(403, { error: '心情轴是固定的，不能手调。想调整判断，请改示例库。' })
    }
    const st = load(STATE, { axes: {} })
    st.axes = st.axes ?? {}
    st.axes[String(b.key ?? '')] = Math.max(0, Math.min(100, Number(b.value) || 0))
    st.lastTick = Date.now()
    save(STATE, st)
    return send(200, snapshot())
  }

  if (req.method === 'POST' && url.pathname === '/api/update') {
    const b = await readBody(req)
    if (b.advanced !== true) {
      return send(403, { error: '心情轴的名字和系数是固定的。0.2.0 之前不开放自定义。' })
    }
    const defs = load(DEFS, emptyDefs())
    const a = (defs.axes ?? []).find((x) => x.key === b.key)
    if (!a) return send(404, { error: '没有这个轴' })
    if (typeof b.zh === 'string' && b.zh.trim()) a.zh = b.zh.trim()
    if (typeof b.tag === 'string') a.tag = b.tag.trim()
    if (Number.isFinite(Number(b.rate))) a.rate = Number(b.rate)
    if (Number.isFinite(Number(b.decay))) a.decay = Number(b.decay)
    if (b.polarity === 'pos' || b.polarity === 'neg' || b.polarity === 'neutral') a.polarity = b.polarity
    if (Array.isArray(b.tags)) a.tags = b.tags.map((t) => String(t).trim()).filter(Boolean)
    save(DEFS, defs)
    return send(200, snapshot())
  }

  // 增删轴：故意关掉。轴是判断词的骨架，少一根示例里的 feel 就没主，
  // 多一根判断员不知道该什么时候给分——那是改协议，不属于使用者。
  // 这里返回明确原因，而不是假装这个地址不存在：别人看到 404 会以为坏了。
  if (req.method === 'POST' && (url.pathname === '/api/add' || url.pathname === '/api/del')) {
    return send(403, { error: '心情轴是固定的九根，不支持增删。想调整判断，请改示例库。' })
  }

  // 触发：对话规则
  if (req.method === 'POST' && url.pathname === '/api/rule-add') {
    const b = await readBody(req)
    const pattern = String(b.pattern || '').trim()
    if (!pattern) return send(400, { error: '说一句什么话会触发它（正则）' })
    try { new RegExp(pattern) } catch (e) { return send(400, { error: '正则写错了: ' + e.message }) }
    let effects = []
    if (Array.isArray(b.deltas) && b.deltas.length) {
      effects = b.deltas
        .filter((e) => e && e.axis && Number.isFinite(Number(e.delta)) && Number(e.delta) !== 0)
        .map((e) => ({ axis: String(e.axis), delta: Number(e.delta) }))
    } else if (b.axis && Number.isFinite(Number(b.delta))) {
      effects = [{ axis: String(b.axis), delta: Number(b.delta) }]
    }
    if (!effects.length) return send(400, { error: '至少要有一个心情和加减幅度' })
    const defs = load(DEFS, emptyDefs())
    defs.rules = defs.rules ?? []
    if (effects.length === 1) defs.rules.push({ axis: effects[0].axis, delta: effects[0].delta, pattern })
    else defs.rules.push({ deltas: effects, pattern })
    save(DEFS, defs)
    return send(200, snapshot())
  }
  if (req.method === 'POST' && url.pathname === '/api/rule-del') {
    const b = await readBody(req)
    const defs = load(DEFS, emptyDefs())
    defs.rules = (defs.rules ?? []).filter((_, i) => i !== Number(b.index))
    save(DEFS, defs)
    return send(200, snapshot())
  }

  // 事件 / 联动 / 组合：2026-12-03 关闭。触发方式只留关键词规则。
  // 返回明确原因，不假装地址不存在。
  if (req.method === 'POST' && /^\/api\/(event|link|combo)-(add|del)$/.test(url.pathname)) {
    return send(403, { error: '触发方式只保留关键词规则；事件、联动、组合已移除。' })
  }

  // 只记「用户这句话」引起的增量（scorer 写），给箭头用，不含时间漂移
  if (req.method === 'GET' && url.pathname === '/turn') {
    return send(200, load(TURN, { ts: 0, axes: {} }))
  }

  // 给聊天界面用的精简状态（client.js 的消息尾行每 8 秒拉一次）
  if (req.method === 'GET' && url.pathname === '/state') {
    const st = load(STATE, { axes: {} })
    const defs = load(DEFS, emptyDefs())
    const names = {}
    for (const a of defs.axes ?? []) names[a.key] = a.zh || a.key
    return send(200, { axes: st.axes ?? {}, names, ui: loadUi() })
  }

  // 界面小开关：面板页读写，聊天页只读（跟 /state 一起拿到）
  if (req.method === 'GET' && url.pathname === '/api/ui') {
    const d = load(DRIFT_FILE, {})
    return send(200, { ...loadUi(), calibrated: d.calibrated === true })
  }
  // 第一次打开时校准一次：刚认识 / 聊过一阵 / 处了很久
  if (req.method === 'POST' && url.pathname === '/api/calibrate') {
    const b = await readBody(req)
    const pick = CALIB[String(b.level || '')]
    if (!pick) return send(400, { ok: false, error: '没有这一档' })
    const d = load(DRIFT_FILE, {})
    d.n = pick.n
    d.floor = pick.level        // 选了哪一档，好感的下限就是哪一档——选完不会往下掉
    d.lift = 0
    d.calibrated = true
    d.updatedAt = Date.now()
    save(DRIFT_FILE, d)
    // 顺手把轴上的基准也改掉，不然面板数字要等下一句话才动
    const defs = load(DEFS, emptyDefs())
    const love = (defs.axes ?? []).find((a) => a.key === 'love')
    if (love) {
      love.value = pick.level
      love.rate = 0.02
      save(DEFS, defs)
    }
    return send(200, { ok: true, n: pick.n, love: love ? love.value : null })
  }
  if (req.method === 'POST' && url.pathname === '/api/ui') {
    const b = await readBody(req)
    const next = loadUi()
    if (typeof b.sound === 'boolean') next.sound = b.sound
    save(UI_PREFS, next)
    return send(200, next)
  }

  // 评分示例页：跟面板同一个端口，客户端里用 tab 切
  if (req.method === 'GET' && url.pathname === '/examples') {
    try {
      return send(200, fs.readFileSync(path.join(HERE, '..', 'assets', 'examples.html'), 'utf8'), 'text/html; charset=utf-8')
    } catch (e) {
      return send(500, 'examples page missing: ' + e.message)
    }
  }

  // 改判页：判官收进示例那一刻给了什么，你后来改成了什么
  if (req.method === 'GET' && url.pathname === '/revise') {
    try {
      return send(200, fs.readFileSync(path.join(HERE, '..', 'assets', 'revise.html'), 'utf8'), 'text/html; charset=utf-8')
    } catch (e) {
      return send(500, 'revise page missing: ' + e.message)
    }
  }

  // 异常页：独立一页。判断流水归判断流水，这里只放「还能再准一点」的那些。
  if (req.method === 'GET' && url.pathname === '/alarm') {
    try {
      return send(200, fs.readFileSync(path.join(HERE, '..', 'assets', 'alarm.html'), 'utf8'), 'text/html; charset=utf-8')
    } catch (e) {
      return send(500, 'alarm page missing: ' + e.message)
    }
  }

  // 测题页：考卷，跟示例库分开存。这里只给看和删，跑回放的入口以后再加。
  if (req.method === 'GET' && url.pathname === '/tests') {
    try {
      return send(200, fs.readFileSync(path.join(HERE, '..', 'assets', 'tests.html'), 'utf8'), 'text/html; charset=utf-8')
    } catch (e) {
      return send(500, 'tests page missing: ' + e.message)
    }
  }
  // 跑测试之前自检：规则、示例库、测题库三方对不对得上。
  // 对不上就别浪费那几十次调用——问题不在模型，在教材。
  function checkConsistency() {
    const CN = ['不满', '吃醋', '害羞', '感动', '得意', '紧张', '伤心', '开心']
    const problems = []

    // 规则描述里提到过的轴 = 这套教材能教的范围
    const covered = new Set()
    for (const v of Object.values(RULES)) {
      for (const a of CN) if (v.desc.includes(a)) covered.add(a)
    }
    const uncovered = CN.filter((a) => !covered.has(a))
    if (uncovered.length) {
      problems.push({
        kind: 'axis-none',
        msg: '这几根轴没有任何规则教：' + uncovered.join('、'),
      })
    }

    // 示例库：每条的 feel 都得有规则教
    const exs = loadExamples()
    for (const e of exs) {
      const miss = (e.feel || [])
        .map((x) => String(x).replace(/[-+]$/, ''))
        .filter((a) => !covered.has(a))
      if (miss.length) {
        problems.push({
          kind: 'example',
          msg: '示例「' + String(e.text || '').slice(0, 20) + '」用了没规则教的轴：' + miss.join('、'),
        })
      }
    }

    // 测题库：每条的 feel 都得有规则教（不然它在考没教过的东西）
    const goldRaw = loadGold()
    const goldList = Array.isArray(goldRaw) ? goldRaw : (goldRaw && goldRaw.examples) || []
    for (const g of goldList) {
      const miss = (g.feel || [])
        .map((x) => String(x).replace(/[-+]$/, ''))
        .filter((a) => !covered.has(a))
      if (miss.length) {
        problems.push({
          kind: 'gold',
          msg: '测题「' + String(g.text || '').slice(0, 20) + '」用了没规则教的轴：' + miss.join('、'),
        })
      }
    }

    // 只有「字面不能当真」那五类（R1~R5）需要在示例库里有示范：
    // 那才是判官真正要处理的活。其余都归「其他」，不该挂 R6~R19 的编号。
    const cnt = {}
    for (const e of exs) {
      const r = e.rule
      if (r) cnt[r] = (cnt[r] || 0) + 1
    }
    for (const k of ['R1', 'R2', 'R3', 'R4', 'R5']) {
      if (!RULES[k]) continue
      if (!cnt[k]) problems.push({ kind: 'empty-rule', msg: k + ' 在示例库里还没有示范：' + RULES[k].desc })
    }
    const stray = exs.filter((e) => /^R([6-9]|1[0-9])$/i.test(String(e.rule || ''))).length
    if (stray > 0) {
      problems.push({
        kind: 'stray',
        msg: '示例库里还有 ' + stray + ' 条挂在 R6~R19 上的句子——那些编号已经不用了，改成「R0 其他」或者清空',
      })
    }

    // 描述 vs 示例：示例里给了描述没写的轴，就报出来。
    // 上面的覆盖检查只管「这根轴有没有规则教」，管不了「同一条规则前后给的是不是同一组」——
    // 2026-12-05 实际踩过：R3 描述写「开心、紧张」，示例却多给了「伤心-」，检查一片绿。
    const AXIS_NAMES = ['好感', '开心', '害羞', '得意', '感动', '伤心', '紧张', '不满', '吃醋']
    for (const k of Object.keys(RULES)) {
      // 开放型的规则（跟着上文走的那种）不查：轴本来就不该限定，描述也没必要穷举。
      if (RULES[k].open) continue
      const said = new Set(AXIS_NAMES.filter((a) => String(RULES[k].desc || '').includes(a)))
      const used = new Set()
      for (const e of exs.filter((x) => x.rule === k)) {
        for (const f of e.feel || []) used.add(String(f).replace(/[-+]$/, ''))
      }
      const extra = [...used].filter((a) => !said.has(a))
      if (extra.length) {
        problems.push({
          kind: 'desc-vs-example',
          msg: k + ' 的示例给了描述里没写的轴：' + extra.join('、') + '（描述：' + RULES[k].desc + '）',
        })
      }
    }

    // 描述里不许再出现分值 —— 判法现在只出方向，档位归门，它照着分数也做不到。
    // 2026-12-05 删掉「强度」那一步之后，这些数字就成了空头指令：模型看见会自己估一个，
    // 而且估出来的东西没人收，白白多一层瞎猜。
    const SCORE_RE = [
      [/\d+\s*[~～]\s*\d+\s*分?/, '区间分数'],
      [/\d+\s*分(?!钟)/, '分数'],
      [/\d+\s*起/, '分数起点'],
      [/无上限/, '分值上限'],
    ]
    const scanScore = (text, where) => {
      const s = String(text || '')
      for (const [re, kind] of SCORE_RE) {
        const m = s.match(re)
        if (!m) continue
        const at = Math.max(0, (m.index || 0) - 8)
        problems.push({
          kind: 'stale-score',
          msg: where + ' 还有分值语言（' + kind + '）「' + m[0] + '」：…' + s.slice(at, at + 30).trim() + '…　判法已经不打分了，这段去掉',
        })
      }
    }
    for (const k of Object.keys(RULES)) scanScore(RULES[k].desc, k + ' 的描述')
    try {
      const raw = fs.readFileSync(RULES_FILE, 'utf8')
      raw.split('\n').forEach((line, i) => scanScore(line, 'judge-rules.txt 第 ' + (i + 1) + ' 行'))
    } catch {}

    return {
      ok: problems.length === 0,
      problems,
      summary: {
        rules: Object.keys(RULES).length,
        examples: exs.length,
        gold: goldList.length,
        axesCovered: [...covered],
      },
    }
  }

  if (req.method === 'GET' && url.pathname === '/api/gold') {
    return send(200, { examples: loadGold() })
  }
  if (req.method === 'POST' && url.pathname === '/api/gold') {
    const b = await readBody(req)
    if (!b || !Array.isArray(b.examples)) return send(400, { ok: false, errors: ['请求体不对'] })
    return send(200, saveGold(b.examples))
  }

  if (req.method === 'GET' && url.pathname === '/api/check-consistency') {
    try {
      return send(200, checkConsistency())
    } catch (e) {
      return send(200, { ok: false, problems: [], note: String(e.message || e) })
    }
  }

  // 回放测试：面板碰不到模型，只能把请求丢给主进程（它 3 秒看一次）。
  // 结果从另一个文件读回来。
  if (req.method === 'POST' && url.pathname === '/api/run-test') {
    try {
      fs.writeFileSync(TEST_REQ, JSON.stringify({ run: true, ts: Date.now() }))
      try {
        fs.unlinkSync(TEST_RES)
      } catch {}
      return send(200, { ok: true, note: '开始跑了，大概几十秒' })
    } catch (e) {
      return send(200, { ok: false, note: String(e.message || e) })
    }
  }
  // 跑测试的进度：主进程每判完一题写一次，这边读出来给前端画进度条
  if (req.method === 'GET' && url.pathname === '/api/test-progress') {
    try {
      const raw = fs.readFileSync(TEST_PROG, 'utf8').replace(/^\uFEFF/, '')
      return send(200, JSON.parse(raw))
    } catch {
      return send(200, { total: 0, done: 0, idle: true })
    }
  }

  if (req.method === 'GET' && url.pathname === '/api/run-test') {
    try {
      const raw = fs.readFileSync(TEST_RES, 'utf8')
      return send(200, JSON.parse(raw))
    } catch {
      return send(200, { ok: false, note: '还没有结果' })
    }
  }

  // ---- 每条回复的判断：查、纠 ----
  // 实时页：每一次判断的来龙去脉，自己刷新
  if (req.method === 'GET' && url.pathname === '/live') {
    try { return send(200, fs.readFileSync(path.join(HERE, '..', 'assets', 'live.html'), 'utf8'), 'text/html; charset=utf-8') }
    catch (e) { return send(500, 'live html missing: ' + e.message) }
  }
  if (req.method === 'GET' && url.pathname === '/api/live') {
    const n = Math.max(1, Math.min(200, Number(url.searchParams.get('n') || 40)))
    const all = readJudgeRows()
    const judges = all.filter((r) => r.kind === 'judge')
    // 助手回复按时间排好，每条只让一条判断认领。
    const assistants = all.filter((r) => r.kind === 'assistant' && r.text)
    const taken = new Set()
    const items = judges
      .slice(-n)
      .reverse()
      .map((j) => {
        // 找时间上离这条判断最近、还没被别的判断认领的回复。
        // 原来用「判断之后的第一条」——不行：judge 是判完才写进日志的，ts 比它对应的回复
        // 还晚是常事，顺着一找就会跳过去（2026-12-06 22:36:56 那句整句从面板上消失）。
        let a = null
        let gap = Infinity
        for (const x of assistants) {
          if (taken.has(x)) continue
          if (x.sid && j.sid && x.sid !== j.sid) continue
          const g = Math.abs(x.ts - j.ts)
          if (g < 180000 && g < gap) {
            a = x
            gap = g
          }
        }
        if (a) {
          taken.add(a)
          return { ...j, nextReply: a.text }
        }
        // 还没定稿：只有下一轮判断看到了新的回复，才算这轮 B 说过话；没变就是没回，不能拿旧的顶上。
        const i = judges.indexOf(j)
        const nxt = judges[i + 1]
        const viaNext =
          nxt && nxt.reply && nxt.reply !== j.reply && (!j.sid || !nxt.sid || nxt.sid === j.sid)
            ? nxt.reply
            : null
        return { ...j, nextReply: viaNext }
      })
    return send(200, { items })
  }
  // 面板顶上那个小圆点看的就是这里：最近 120 条判断里有多少不对劲。
  // 判法跟实时页的「可疑」筛选一致，但放在后端算，免得前后端各写一套。
  if (req.method === 'GET' && url.pathname === '/api/health') {
    const rows = readJudgeRows().filter((r) => r.kind === 'judge').slice(-120)
    const SUSP_RE = /烦|累|算了|难受|不爽|服了|无语|失望|讨厌|气死/
    const sig = (x) => `${x.level || ''}|${(x.feel || []).join(',')}`
    const failed = rows.filter((r) => r.failed).length
    const unsure = rows.filter((r) => r.canJudge === false).length
    let suspicious = 0
    for (const r of rows) {
      const t = String(r.text || '').trim()
      const en = Number(r.energy)
      const feel = r.feel || []
      let bad = false
      if (Number.isFinite(en) && en >= 28 && en <= 32) bad = true
      if (!feel.length && SUSP_RE.test(t)) bad = true
      if (r.canJudge === false && t.length > 8) bad = true
      if (!bad) {
        const same = rows.filter((x) => String(x.text || '').trim() === t)
        if (same.length > 1 && new Set(same.map(sig)).size > 1) bad = true
      }
      if (bad) suspicious++
    }
    const total = rows.length
    return send(200, {
      total,
      failed,
      unsure,
      suspicious,
      unsureRate: total ? unsure / total : 0,
      suspiciousRate: total ? suspicious / total : 0,
    })
  }
  if (req.method === 'GET' && url.pathname === '/judgement') {
    const id = url.searchParams.get('messageId') || ''
    const { judged, anchor } = findJudgement(id)
    if (!judged) return send(200, { none: true })
    const fixed = load(CORRECTIONS, {})
    const mine = id && fixed[id] ? fixed[id] : null
    return send(200, {
      none: false,
      messageId: id || null,
      text: judged.text || '',
      level: mine?.level ?? 折算档位(judged),
      feel: mine?.feel ?? judged.feel ?? [],
      confidence: mine?.confidence ?? judged.confidence ?? null,
      gated: Boolean(judged.gated),
      judgedLevel: 折算档位(judged),
      judgedFeel: judged.feel ?? [],
      corrected: Boolean(mine),
      at: judged.ts,
      anchorTs: anchor?.ts ?? null,
    })
  }

  if (req.method === 'POST' && url.pathname === '/judgement/fix') {
    const b = await readBody(req)
    const id = String(b.messageId || '')
    const level = LEVELS.includes(b.level) ? b.level : null
    if (!level) return send(400, { ok: false, error: '档位只能是 ' + LEVELS.join(' / ') })
    const feel = Array.isArray(b.feel) ? b.feel.filter((f) => FEELS.includes(f)) : []
    const confidence = Math.min(1, Math.max(0, Number(b.confidence) || 0.8))

    // 1) 记下这次纠正：界面以后就显示改后的结果
    const fixed = load(CORRECTIONS, {})
    fixed[id] = { level, feel, confidence, at: Date.now() }
    save(CORRECTIONS, fixed)

    // 2) 顺手收进样本池（池子有上限，收不下就只记纠正）
    const { judged } = findJudgement(id)
    const text = String(judged?.text || b.text || '').trim()
    let pooled = false
    let note = ''
    if (!text) {
      note = '没找到对应的原话'
    } else if (text.length > 300) {
      note = '这句超过 300 字，样本池不收'
    } else {
      const list = loadExamples()
      if (list.some((e) => e.text === text)) {
        note = '样本池里已经有这句了'
      } else if (list.length >= 200) {
        note = '示例满了（最多 200 条），只记下纠正'
      } else {
        const r = saveExamples([...list, { text, prev: judged?.prev ?? null, level, feel, confidence, origin: originOf(judged) }])
        pooled = Boolean(r.ok)
        if (!r.ok) note = (r.errors || []).join('；') || '收进样本池失败'
      }
    }
    return send(200, { ok: true, pooled, note, level, feel, confidence })
  }

  // 一句话直接加进评分示例（用这次的判断值打底）
  if (req.method === 'POST' && url.pathname === '/example/from-turn') {
    const b = await readBody(req)
    const id = String(b.messageId || '')
    const { judged } = findJudgement(id)
    if (!judged) return send(200, { ok: false, note: '这个会话里没有这句的判断记录' })
    const fixed = load(CORRECTIONS, {})
    const mine = id && fixed[id] ? fixed[id] : null
    const level = mine?.level ?? 折算档位(judged)
    const feel = mine?.feel ?? judged.feel ?? []
    const confidence = mine?.confidence ?? judged.confidence ?? 0.8
    const text = String(judged.text || '').trim()
    if (!text) return send(200, { ok: false, note: '找不到这句原话' })
    const list = loadExamples()
    if (list.some((e) => e.text === text)) return send(200, { ok: true, note: '示例里已经有这句了' })
    if (text.length > 300) return send(200, { ok: false, note: '这句超过 300 字，示例收不下' })
    const prev = judged.prev ? String(judged.prev).slice(0, 80) : null
    // 库满了：高级关着就提示，开着就转去测试集当考题
    if (list.length >= EXAMPLES_CAP) {
      if (b.advanced !== true) {
        return send(200, {
          ok: false,
          note: `示例库满了（${EXAMPLES_CAP}/${EXAMPLES_CAP}）。删一条腾个位置，或者在顶上的「高级」里打开开关——满了之后的新例句会自动进测试集。`,
        })
      }
      const gold = loadGold()
      if (gold.some((e) => e.text === text)) return send(200, { ok: true, note: '测试集里已经有这句了' })
      const g = saveGold([...gold, { text, prev, reply: judged.reply || null, level, feel, confidence, origin: originOf(judged) }])
      if (!g.ok) return send(200, { ok: false, note: (g.errors || []).join('；') || '存不进去' })
      return send(200, { ok: true, note: '示例库满了，这句进了测试集' })
    }
    const r = saveExamples([...list, { text, prev, level, feel, confidence, origin: originOf(judged) }])
    if (!r.ok) return send(200, { ok: false, note: (r.errors || []).join('；') || '存不进去' })
    return send(200, { ok: true, note: '已加进示例' })
  }

  // 实时页上直接收：按流水里那一条自己的档位和 feel 存成示例。
  // 和 /example/from-turn 的区别是不依赖 messageId——流水里没有会话 id 也能用。
  if (req.method === 'POST' && url.pathname === '/example/from-live') {
    const b = await readBody(req)
    const text = String(b.text || '').trim()
    if (!text) return send(200, { ok: false, note: '这句话是空的' })
    const list = loadExamples()
    if (list.some((e) => e.text === text)) return send(200, { ok: true, note: '示例里已经有这句了' })
    if (text.length > 300) return send(200, { ok: false, note: '这句超过 300 字，示例收不下' })
    const level = LEVELS.includes(b.level) ? b.level : '无'
    const feel = Array.isArray(b.feel) ? b.feel.map(String) : []
    const confidence = Number(b.confidence)
    const entry = {
      text,
      prev: b.prev ? String(b.prev).slice(0, 80) : null,
      // 判断这条时助手刚回的那句（如果有）。测题跑回放要复现同一份材料。
      // 只留前 80 字：判断只需要知道「B 回了什么类型的话」，不需要技术细节的全文。
      // 以前留 220，示例库光这一项就被撑到四千多字。
      reply: b.reply ? String(b.reply).slice(0, 80) : null,
      // 语境：老记录有 scene 就直接用；新记录不写 scene 了，判官把「这一条在做什么」
      // 放在 read.a2 里——正好是语境要的东西（写事不写心情）。a2 空就退 a1。
      scene: b.scene
        ? String(b.scene).slice(0, 60)
        : b.read && (b.read.a2 || b.read.a1)
          ? String(b.read.a2 || b.read.a1).slice(0, 60)
          : null,
      // 从实时页收进来的句子，把它当时的氛围也带上——二审先判氛围，有它才教得准
      atmos: b.atmos ? String(b.atmos).slice(0, 12) : null,
      level,
      feel: level === '无' ? [] : feel,
      confidence: Number.isFinite(confidence) ? confidence : 0.8,
      // 收进来的这一刻判官给的是什么，留一份，以后改了还能对得上
      origin: originOf({
        ts: b.ts,
        energy: b.energy,
        level,
        feel,
        axes: b.axes,
        canJudge: b.canJudge,
      }),
    }
    // 库满了：高级关着就提示，开着就转去测试集当考题
    if (list.length >= EXAMPLES_CAP) {
      if (b.advanced !== true) {
        return send(200, {
          ok: false,
          note: `示例库满了（${EXAMPLES_CAP}/${EXAMPLES_CAP}）。删一条腾个位置，或者在顶上的「高级」里打开开关——满了之后的新例句会自动进测试集。`,
        })
      }
      const gold = loadGold()
      if (gold.some((e) => e.text === text)) return send(200, { ok: true, note: '测试集里已经有这句了' })
      const g = saveGold([...gold, entry])
      if (!g.ok) return send(200, { ok: false, note: (g.errors || []).join('；') || '存不进去' })
      return send(200, { ok: true, note: '示例库满了，这句进了测试集' })
    }
    const r = saveExamples([...list, entry])
    if (!r.ok) return send(200, { ok: false, note: (r.errors || []).join('；') || '存不进去' })
    return send(200, { ok: true, note: '已加进示例' })
  }

  if (req.method === 'GET' && url.pathname === '/api/examples') {
    return send(200, { levels: LEVELS, feels: FEELS, bases: BASE_FEELS, rules: RULES, examples: loadExamples() })
  }
  if (req.method === 'POST' && url.pathname === '/api/examples') {
    const b = await readBody(req)
    if (!b || !Array.isArray(b.examples)) return send(400, { ok: false, errors: ['请求体不对'] })
    return send(200, saveExamples(b.examples))
  }

  // ---- 规则页：看判官的提示词原文，不满意当场改 ----
  if (req.method === 'GET' && url.pathname === '/rules') {
    try {
      return send(200, fs.readFileSync(path.join(HERE, '..', 'assets', 'rules.html'), 'utf8'), 'text/html; charset=utf-8')
    } catch (e) {
      return send(500, 'rules page missing: ' + e.message)
    }
  }
  if (req.method === 'GET' && url.pathname === '/api/rules') {
    let text = ''
    let exists = true
    try {
      text = fs.readFileSync(RULES_FILE, 'utf8')
    } catch {
      exists = false
    }
    return send(200, { ok: true, text, exists, file: RULES_FILE })
  }
  if (req.method === 'POST' && url.pathname === '/api/rules') {
    const b = await readBody(req)
    if (!b) return send(400, { ok: false, note: '请求体不对' })
    // 恢复默认：删掉文件，插件下次启动就退回内置那份
    if (b.reset) {
      try {
        fs.unlinkSync(RULES_FILE)
      } catch {}
      return send(200, { ok: true, note: '已删除自定义规则，插件会退回原版（重启后生效）', text: '' })
    }
    if (typeof b.text !== 'string') return send(400, { ok: false, note: '请求体不对' })
    const t = String(b.text).trim()
    // 太短说明是误删或者只写了一半，存进去判官就没规则可依了
    if (t.length < 200) return send(200, { ok: false, note: '太短了（不到 200 字），不像一份完整规则，没存' })
    try {
      fs.writeFileSync(RULES_FILE + '.tmp', t + '\n', 'utf8')
      fs.renameSync(RULES_FILE + '.tmp', RULES_FILE)
      return send(200, { ok: true, note: '已保存，重启插件后判官会用新的' })
    } catch (e) {
      return send(200, { ok: false, note: '写不进去：' + (e && e.message) })
    }
  }

  send(404, { error: 'not found' })
})

// 端口被别的软件占着就往上找一个（客户端会在 7799-7805 之间挨个试），
// 不让人为了一个端口去改配置。
let port = PORT
server.on('error', (err) => {
  if (err && err.code === 'EADDRINUSE' && port < PORT + 6) {
    port += 1
    setTimeout(() => server.listen(port, '127.0.0.1'), 50)
    return
  }
  console.log('心情面板起不来：' + (err && (err.message || err)))
})
server.listen(port, '127.0.0.1', () => {
  console.log('心情面板: http://127.0.0.1:' + port + '/')
})
