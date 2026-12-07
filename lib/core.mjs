// dsh-emotion 内核：一个状态、一个写者、一处裁边界。
// 旧实现的问题是「同一个状态有七八个地方各写一遍」，
// 这里把「能改数值」收成一个函数 set()，所有入口都必须走它。
import fs from 'node:fs'
import path from 'node:path'

export const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v))

function readJson(file, fb) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fb
  }
}

// 先写临时文件再改名，避免另一个进程读到写了一半的 JSON
function writeJson(file, obj) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 1))
    fs.renameSync(tmp, file)
    return true
  } catch {
    return false
  }
}

function normAxis(a) {
  if (!a || typeof a.key !== 'string' || !a.key) return null
  const floor = Number.isFinite(a.floor) ? Number(a.floor) : 10
  const ceil = Number.isFinite(a.ceil) ? Number(a.ceil) : 100
  const hi = Math.max(floor, ceil)
  return {
    key: a.key,
    zh: typeof a.zh === 'string' && a.zh.trim() ? a.zh.trim() : a.key,
    value: Number.isFinite(a.value) ? clamp(Number(a.value), floor, hi) : clamp(30, floor, hi),
    floor,
    ceil: hi,
    rate: Number.isFinite(a.rate) ? Number(a.rate) : 0,
    decay: Number.isFinite(a.decay) ? Number(a.decay) : 0,
    // 自己往上走的两条腿（照 feiyu-mood / dsh-emotion 的做法分开）：
    // grow = 每分钟漂移多少（时间型轴用），perTurn = 每轮加多少（轮次型轴用）
    grow: Number.isFinite(a.grow) ? Number(a.grow) : 0,
    perTurn: Number.isFinite(a.perTurn) ? Number(a.perTurn) : 0,
    polarity: a.polarity === 'pos' || a.polarity === 'neg' ? a.polarity : 'neutral',
    tag: typeof a.tag === 'string' ? a.tag : '',
    tags: Array.isArray(a.tags) ? a.tags.filter((t) => typeof t === 'string' && t) : [],
    // 四档描述：['低', '中低', '中高', '高']，四格都有内容。
    // 老数据不足四格时补空字符串，不丢。
    stages: [0, 1, 2, 3].map((i) => String(Array.isArray(a.stages) ? a.stages[i] ?? '' : '')),
    // 两段式回落（可选）：值高于 hot.at 时按 boost 加速散，冷了按 cool 减速拖长尾。
    // 人的心情是脉冲：几分钟从 90 掉到 30，然后那点余温能挂一整天。
    // 不配就是 null，走原来的单段衰减，行为一点不变。
    hot:
      a.hot && Number.isFinite(a.hot.at) && Number.isFinite(a.hot.boost) && Number.isFinite(a.hot.cool)
        ? { at: Number(a.hot.at), boost: Number(a.hot.boost), cool: Number(a.hot.cool) }
        : null,
  }
}

function normDefs(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const axes = {}
  for (const a of Array.isArray(src.axes) ? src.axes : []) {
    const n = normAxis(a)
    if (n) axes[n.key] = n
  }
  const rules = (Array.isArray(src.rules) ? src.rules : [])
    .filter((r) => r && typeof r.axis === 'string' && typeof r.pattern === 'string')
    .map((r) => {
      let re = null
      try {
        re = new RegExp(r.pattern)
      } catch {
        re = null
      }
      return { axis: r.axis, delta: Number(r.delta) || 0, pattern: r.pattern, re }
    })
    .filter((r) => r.re)
  const links = (Array.isArray(src.links) ? src.links : [])
    .filter((l) => l && typeof l.from === 'string' && typeof l.to === 'string')
    .map((l) => ({ from: l.from, to: l.to, ratio: Number(l.ratio) || -1 }))
  const events = (Array.isArray(src.events) ? src.events : [])
    .filter((e) => e && typeof e.on === 'string' && typeof e.axis === 'string')
    .map((e) => ({ on: e.on, axis: e.axis, delta: Number(e.delta) || 0 }))
  return { axes, rules, links, events }
}

export function createCore({ stateFile, defsFile, cmdFile, turnFile, maxElapsedMin = 720 }) {
  let defs = { axes: {}, rules: [], links: [], events: [] }
  let defsMtime = 0
  let state = { axes: {}, lastTick: 0, lastUserAt: 0, born: 0, intro: false }
  let dirty = false
  let inited = false
  let stateMtime = -1

  // 只在第一次用时读盘；之后内存是权威，否则每次快照都会把内存里的改动冲掉
  function ensure() {
    loadDefs()
    // panel-server 是第二个写者：它直接改 emotion-state.json，进程内存会过期。
    // 盘上 mtime 变了就重载，否则下一次 commit 会把他刚调好的值整份写回旧值。
    try {
      const m = fs.statSync(stateFile).mtimeMs
      if (inited && stateMtime !== -1 && m !== stateMtime) loadState()
    } catch {}
    if (!inited) {
      loadState()
      inited = true
      return
    }
    // 配置热载后对齐：新加的轴补基准值，删掉的轴从状态里清掉（不留残影）
    let changed = false
    for (const def of Object.values(defs.axes)) {
      if (!Number.isFinite(state.axes[def.key])) {
        state.axes[def.key] = def.value
        changed = true
      }
    }
    for (const k of Object.keys(state.axes)) {
      if (!defs.axes[k]) {
        delete state.axes[k]
        changed = true
      }
    }
    if (changed) dirty = true
  }

  // ---- 加载 ----
  function loadDefs() {
    try {
      const m = fs.statSync(defsFile).mtimeMs
      if (m === defsMtime) return
      defsMtime = m
      // 文件读不到 / 写坏：当空配置，绝不退回代码里写死的一副默认人设
      defs = normDefs(readJson(defsFile, null))
      // JSON 存不了 RegExp：把规则里的正则字符串编译回对象；坏正则当"永不匹配"，不让它抛
      for (const r of defs.rules) {
        if (!r || typeof r !== 'object') continue
        const src = typeof r.pattern === 'string' ? r.pattern : typeof r.re === 'string' ? r.re : null
        if (src) {
          try { r.re = new RegExp(src, r.flags || 'i') } catch { r.re = /(?!x)x/ }
        }
      }
    } catch {
      if (defsMtime !== -1) {
        defsMtime = -1
        defs = { axes: {}, rules: [], links: [], events: [] }
      }
    }
  }

  function loadState() {
    const raw = readJson(stateFile, null)
    const axes = {}
    for (const key of Object.keys(defs.axes)) {
      const v = raw && raw.axes ? Number(raw.axes[key]) : NaN
      const def = defs.axes[key]
      axes[key] = Number.isFinite(v) ? clamp(v, def.floor, def.ceil) : def.value
    }
    const prev = raw && typeof raw === 'object' ? raw : {}
    state = {
      axes,
      lastTick: Number.isFinite(prev.lastTick) ? Number(prev.lastTick) : 0,
      lastUserAt: Number.isFinite(prev.lastUserAt) ? Number(prev.lastUserAt) : 0,
      born: Number.isFinite(prev.born) ? Number(prev.born) : Date.now(),
      intro: prev.intro === true,
    }
    try { stateMtime = fs.statSync(stateFile).mtimeMs } catch { stateMtime = -1 }
  }

  function commit() {
    dirty = false
    writeJson(stateFile, state)
    try { stateMtime = fs.statSync(stateFile).mtimeMs } catch { stateMtime = -1 }
  }

  // 唯一的写入口：所有数值改动都必须经过它，边界只在这里裁一次
  function set(key, value) {
    const def = defs.axes[key]
    if (!def) return false
    state.axes[key] = clamp(Number(value), def.floor, def.ceil)
    dirty = true
    return true
  }

  function add(key, delta) {
    const def = defs.axes[key]
    if (!def) return false
    const cur = Number.isFinite(state.axes[key]) ? state.axes[key] : def.value
    return set(key, cur + Number(delta || 0))
  }

  // ---- 时间 ----
  function advance(now = Date.now()) {
    const span = Math.min(Math.max(0, (now - (state.lastTick || now)) / 60000), maxElapsedMin)
    if (span > 0) {
      // 开心高的时候，坏情绪散得快一点：人就是这么工作的——心情好的时候，
      // 刚才那点委屈/火气留不住。系数按开心的比例放大，开心 100 时负面回落快一倍。
      const JOY_BOOST = 1.0
      const NEG_AXES = new Set(['sad', 'nervous', 'anger', 'jealous'])
      // 开心到这条线以上，负面改成直线回落：每分钟掉 LINE_SPEED × 开心/100 点，
      // 掉到离基准不到 1 就直接归位，不留尾巴。
      const LINE_MIN_JOY = 40
      const LINE_SPEED = 6
      // 开心高过这条线，四根负面轴直接清零
      const ZERO_JOY = 70
      const joy = Math.max(0, Math.min(100, Number(state.axes.excited) || 0))
      for (const def of Object.values(defs.axes)) {
        let cur = Number.isFinite(state.axes[def.key]) ? state.axes[def.key] : def.value
        // 只在负面还高于基准时加速；已经落下去的不再额外拖，免得变成负值
        const boost = NEG_AXES.has(def.key) && cur > def.value ? 1 + (JOY_BOOST * joy) / 100 : 1
        // 时间型轴先自己漂移（被需要：越久没人找越高），再按 rate 朝基准回归
        if (def.grow) cur += def.grow * span
        let next
        // 开心真的高（>70）的时候，坏情绪直接清零：人高兴成那样，刚才那点不痛快留不住。
        // 40~70 之间是直线掉；低于 40 走原来的曲线。
        if (NEG_AXES.has(def.key) && cur > def.value) {
          if (joy > ZERO_JOY) {
            set(def.key, def.value)
            continue
          }
          if (joy >= LINE_MIN_JOY) {
            const drop = ((LINE_SPEED * joy) / 100) * span
            next = Math.max(def.value, cur - drop)
            if (next - def.value < 1) next = def.value
            set(def.key, next)
            continue
          }
        }
        // 两段式回落：还烫着的时候散得快，冷下来之后拖一条长尾。
        // 一分钟一步地积分，才有机会在中间换档；一次算完的话整段都按起始值判档。
        // 只有配了 hot 的轴走这条路，其余轴的行为和以前完全一样。
        if (def.hot && Math.abs(def.value - cur) > 1e-6) {
          const fast = Math.abs(def.rate) + def.decay
          let v = cur
          let left = span
          while (left > 1e-9) {
            const step = Math.min(left, 1)
            const rateNow = fast * (v > def.hot.at ? def.hot.boost : def.hot.cool) * boost
            const kk = Math.min(1, rateNow * step * 0.3)
            v = v + (def.value - v) * kk
            left -= step
          }
          next = v
        } else {
          const k = Math.min(1, (Math.abs(def.rate) + def.decay) * boost * span * 0.3)
          next = k > 0 ? cur + (def.value - cur) * k : cur
        }
        // 指数衰减永远到不了 0，离基准不到半分就直接归位。
        // 只对以 0 为基准的心情轴做，好感那种基准在 55 的轴不碰。
        if (def.value === 0 && next > 0 && next < 0.5) next = 0
        set(def.key, next)
      }
      const linkSpan = Math.min(span, 3)
      for (const l of defs.links) {
        if (!defs.axes[l.from] || !defs.axes[l.to]) continue
        const from = state.axes[l.from]
        // 本地补丁：只在越过 50 的那一段施压，基准以下不再反向推回去；
        // 单次结算最多按 3 分钟算、最多扣 1.5，避免长时间挂机后一口气扣掉几十点
        const over = (from - 50) / 50
        const pressure = over > 0 ? over * l.ratio * linkSpan * 0.05 : 0
        if (pressure > 0) add(l.to, -Math.min(pressure, 1.5))
      }
    }
    state.lastTick = now
    dirty = true
    return span
  }

  function minutesSinceUser(now = Date.now()) {
    const t = state.lastUserAt || state.lastTick || now
    return Math.max(0, (now - t) / 60000)
  }

  // ---- 注入文本 ----
  function render(now = Date.now()) {
    ensure()
    advance(now)
    commit()

    // 九根轴的输出顺序：正面五根在前，负面四根在后。
    // 这张表要和 assets/panel.html 的 AXIS_ORDER、assets/live.html 的 AXIS_ZH 一致——
    // 三处顺序不同的话，同一次状态在三个地方读出来是三种排列。
    const AXIS_ORDER = ['love', 'excited', 'shy', 'proud', 'moved', 'sad', 'nervous', 'anger', 'jealous']
    const rankOf = (k) => {
      const i = AXIS_ORDER.indexOf(k)
      return i < 0 ? AXIS_ORDER.length : i
    }
    const entries = Object.values(defs.axes).sort((a, b) => rankOf(a.key) - rankOf(b.key))
    if (entries.length === 0) return ''

    const mins = minutesSinceUser(now)
    const human =
      mins < 1 ? '刚刚还在一起'
        : mins < 60 ? `隔了 ${Math.round(mins)} 分钟`
          : mins < 1440 ? `隔了 ${(mins / 60).toFixed(mins < 180 ? 1 : 0)} 小时`
            : `隔了 ${(mins / 1440).toFixed(1)} 天`

    // 四档：低（<25）/ 中低（25-49）/ 中高（50-74）/ 高（>=75）。
    // 2026-12-04：三档时中档一句要盖 30 分，太糊；改回四档，每格 25 分。
    const stageOf = (v) => (v >= 75 ? 3 : v >= 50 ? 2 : v >= 25 ? 1 : 0)
    const lines = ['## 心情状态（外部状态机维护，只读）']
    lines.push(entries.map((d) => `${d.zh} ${Math.round(state.axes[d.key])}`).join(' · '))
    lines.push(`距上次说话：${human}。`)

    const active = entries
      .map((d) => [d, state.axes[d.key]])
      .filter(([, v]) => stageOf(v) > 0)
      .sort((a, b) => b[1] - a[1])

    lines.push('')
    if (active.length === 0) {
      lines.push('所有轴都在 40 以下：正常说话，不表现心情。')
    } else {
      lines.push('当前阶段（数值决定说到哪一层，不用解释）：')
    }
    // 九根轴的档位谱：当前值 + 低/中/高 各是什么样子，标出自己在哪一档
    lines.push('```text')
    for (const d of entries) {
      const v = Math.round(state.axes[d.key] ?? 0)
      const s = stageOf(v)
      const label = s === 3 ? '高' : s === 2 ? '中高' : s === 1 ? '中低' : '低'
      const pol = d.polarity === 'pos' ? '（正）' : d.polarity === 'neg' ? '（负）' : ''
      // 2026-12-04：标签组不再进提示。
      // 它跟下面那句档位描述说的是同一件事（这股情绪长什么样），而且它是个词池——
      // 「亲近 / 喜欢」这两个词本身分不出高低，只有「露几个」在表达强度，信息量很低。
      // 数据里的 tags 字段保留着，留给以后的性格版。
      lines.push(`${d.zh}${pol}${v}（${label}）`)
      // 只写它现在这一档。
      // 以前是「中/高 两行全列出来」，九根轴就是十八行；
      // 那些没走到的档位，对「现在该怎么说话」没有用，白白吃掉上下文。
      // 2026-12-04：低档也写了（很短的词），所以现在三档都会出，但每根轴永远只有一行。
      const st = d.stages || []
      const txt = String(st[s] ?? '').trim()
      if (txt) {
        const mark = ['低', '中低', '中高', '高'][s]
        lines.push(`  ${mark}：${txt}`)
      }
    }
    lines.push('```')

    // 2026-12-03：这里原来会在某根轴 ≥90 时插一句「回复最后写〔触发 X〕」。
    // 他说过那东西破坏沉浸感——数值照旧驱动语气，只是不外露。整段删掉，别再长回来。
    lines.push('')
    lines.push('规则：这些数字不是你算的，不许自己改，也别在正文里报别的数字。说到哪一层就停在哪一层，不用说明为什么。')
    return lines.join('\n')
  }

  // ---- 他的消息 → 自动加减 ----
  function applyRules(text, now = Date.now()) {
    if (!text) return []
    ensure()
    advance(now)
    const hit = []
    // hit 里带上是哪条规则命中的（via），不然界面上只能看到「紧张-6」，看不出是谁干的。
    // 感叹号连用这类没有正则的，via 给个人话的名字。
    const note = (key, delta, via) => {
      if (add(key, delta)) hit.push({ key, delta: Math.round(delta), via: via || null })
    }

    // 关键词规则只做粗筛：别往里加太多，加得越多，误判越多。
    // 正则只认字面，分不清「拿它举例论证」和「真的在拿它扎人」——
    // 你说「别的模型怎么怎么样」是在讲道理，它照样当吃醋 +8（2026-12-03 实际踩过）。
    // 76 条 → 20 条 → 6 条 → 3 条，每砍一次都更准。想加之前先问一句：
    // 这句话会不会被人拿去当例子说？会，就别加，交给判官。
    for (const r of defs.rules) {
      if (!r || !defs.axes[r.axis]) continue
      if (!(r.re instanceof RegExp)) continue
      if (!r.re.test(text)) continue
      note(r.axis, r.delta, r.pattern || null)
    }

    const ex = (text.match(/[！!]/g) ?? []).length
    if (ex >= 2) note('anger', 2, '感叹号连用')

    state.lastUserAt = now
    dirty = true
    commit()
    return hit
  }

  // 把这一笔增量并进 affect-turn.json，让箭头也能反映事件（不只用户消息）
  //
  // 2026-12-05 收口：以前 index.js 那笔是整文件覆盖、这里是读-合并-写，
  // 评分是异步的，等 LLM 那几秒里事件写进去的增量，评分回来一覆盖就没了。
  // 现在两个写者都走这一个入口：先读盘上的，再在上面累加，最后原子写。
  // 只有这一条路能写这个文件，别再在外面直接 writeFileSync。
  const TURN_WINDOW_MS = 20000 // 跟面板读箭头的有效期一致：过了就当作新一轮，从头记
  function writeTurn(delta, now = Date.now()) {
    try {
      const keys = Object.keys(delta || {})
      if (!keys.length) return false
      const file = turnFile || path.join(path.dirname(stateFile), 'affect-turn.json')
      const cur = readJson(file, {})
      // 窗口从这一轮的起点算，不是从上一笔算。否则一轮里一直有动静，
      // 就会无限往后滚，把十分钟的工具调用全算成「这一句」的变化。
      // ts 还是最后一次写入的时间，面板拿它判过期。
      const roundStart = Number(cur.roundTs) || Number(cur.ts) || 0
      const fresh = !roundStart || now - roundStart > TURN_WINDOW_MS
      const axes = fresh ? {} : { ...(cur.axes || {}) }
      for (const k of keys) {
        const v = Number(delta[k])
        if (!Number.isFinite(v) || !v) continue
        axes[k] = (axes[k] || 0) + v
      }
      if (!Object.keys(axes).length) return false
      return writeJson(file, { ts: now, roundTs: fresh ? now : roundStart, axes })
    } catch {
      return false
    }
  }

  // 事件那条路只加不减，语义一样，交给 writeTurn 做
  function writeTurnDelta(delta) {
    return writeTurn(delta)
  }

  function applyEvent(kind, now = Date.now()) {
    if (!defs.events.length) return []
    ensure()
    advance(now)
    const hit = []
    const delta = {}
    for (const e of defs.events) {
      if (e.on !== kind) continue
      if (add(e.axis, e.delta)) {
        hit.push(`${e.axis}${e.delta > 0 ? '+' : ''}${e.delta}`)
        delta[e.axis] = (delta[e.axis] || 0) + e.delta
      }
    }
    if (hit.length) {
      commit()
      writeTurnDelta(delta)
    }
    return hit
  }

  // 每轮一次的增长（轮次型轴：上头随对话次数涨）。不写进时间线，直接加。
  function applyTurn(now = Date.now()) {
    ensure()
    advance(now)
    const hit = []
    for (const def of Object.values(defs.axes)) {
      if (!def.perTurn) continue
      if (add(def.key, def.perTurn)) hit.push(`${def.key}${def.perTurn > 0 ? '+' : ''}${def.perTurn}`)
    }
    if (hit.length) commit()
    return hit
  }

  // ---- 面板命令队列：面板进程只追加，主进程消费（保证只有一个写者）----
  function drainCommands() {
    if (!cmdFile) return []
    let raw = ''
    try {
      raw = fs.readFileSync(cmdFile, 'utf8')
    } catch {
      return []
    }
    if (!raw.trim()) return []
    try {
      fs.unlinkSync(cmdFile)
    } catch {}
    ensure()
    const out = []
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue
      let cmd = null
      try {
        cmd = JSON.parse(line)
      } catch {
        continue
      }
      if (!cmd || typeof cmd !== 'object') continue
      if (cmd.op === 'set' && typeof cmd.key === 'string') {
        if (set(cmd.key, cmd.value)) out.push(`set ${cmd.key}=${Math.round(state.axes[cmd.key])}`)
      } else if (cmd.op === 'add' && typeof cmd.key === 'string') {
        if (add(cmd.key, cmd.delta)) out.push(`add ${cmd.key}`)
      }
    }
    if (dirty) commit()
    return out
  }

  // ---- 对外快照 ----
  function snapshot() {
    ensure()
    return {
      axes: Object.fromEntries(Object.keys(defs.axes).map((k) => [k, state.axes[k]])),
      defs,
      lastUserAt: state.lastUserAt,
      lastTick: state.lastTick,
    }
  }

  return { render, applyRules, applyEvent, applyTurn, advance, set, add, snapshot, drainCommands, loadDefs, loadState, commit, writeTurn }
}
