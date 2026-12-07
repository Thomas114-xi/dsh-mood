// mood 客户端：侧边栏入口 + 面板（心情轴 / 评分示例两个 tab）+ 每条回复尾部的实时状态行。
// 面板是本地 HTTP 服务（7799 起，被占就往上找），这里只做容器。
window.__ModuleLoader__.load({
  id: 'dsh-mood',
  factory: (require) => {
    const React = require('react')
    const PANEL_BASE = 'http://127.0.0.1:7799/'
    const KEY = 'mood-panel'
    // 打开面板的函数：apply() 里拿到 layout 之后塞进来，消息行的加号靠它把人带进面板。
    let openMoodPanel = null
    // 收完/满库之后去哪：不开浏览器新标签页，直接把人导航到面板里的「示例」页。
    // 新标签页是脱离 DSH 的一页临时网页，编辑体验差，还会跟面板里的数据打架。
    const goToExamples = () => {
      try { if (openMoodPanel) openMoodPanel() } catch {}
      // 面板刚打开时 iframe 还没挂上监听，隔一下再发切页消息
      setTimeout(() => {
        try { window.postMessage({ type: 'mood-tab', tab: 'examples' }, '*') } catch {}
      }, 400)
    }

    function MoodPanel(props) {
      const onClose = props && props.onClose
      // Esc 关闭：两条路都要接。
      // 焦点在面板外壳上时，父窗口能收到 keydown；
      // 焦点在 iframe（面板正文）里时收不到，只能由 iframe 发消息上来。
      React.useEffect(() => {
        if (!onClose) return
        const onKey = (e) => {
          if (e.key === 'Escape') onClose()
        }
        const onMsg = (e) => {
          if (!e || !e.data) return
          if (e.data.type === 'mood-close') onClose()
          // 实时页收完示例，自动跳到「示例」页，省得再点一次
          if (e.data.type === 'mood-tab' && ['axes', 'live', 'examples', 'revise', 'alarm', 'tests'].includes(e.data.tab)) {
            if (e.data.focus && e.data.focus.value) setFocus(e.data.focus)
            setTab(e.data.tab)
          }
        }
        window.addEventListener('keydown', onKey)
        window.addEventListener('message', onMsg)
        return () => {
          window.removeEventListener('keydown', onKey)
          window.removeEventListener('message', onMsg)
        }
      }, [onClose])
      const [tab, setTab] = React.useState('axes')
      // 页签是内联样式，写不了 :hover，所以注入一小段 CSS 给它一点手感
      React.useEffect(() => {
        if (document.getElementById('mood-tab-style')) return
        const s = document.createElement('style')
        s.id = 'mood-tab-style'
        s.textContent = [
          '.mood-tab{transition:transform .16s ease,background .22s ease,border-color .22s ease,color .22s ease,box-shadow .25s ease}',
          '.mood-tab:hover{transform:translateY(-1px);background:rgba(111,143,196,.14) !important}',
          '.mood-tab:active{transform:translateY(0) scale(.96)}',
          '.mood-tab-on{box-shadow:0 0 0 1px rgba(111,143,196,.22),0 4px 12px rgba(0,0,0,.22)}',
        ].join('\n')
        document.head.appendChild(s)
      }, [])
      // 从「异常」按钮跳过来时，要落地就选中「异常」这一栏。
      // 用 URL 参数带过去比发消息可靠：iframe 一加载就知道该选哪个，不会错过。
      const [wantFilter, setWantFilter] = React.useState(null)
      // 从实时页点「依据规则 / 依据示例」跳过来时，要落到示例页的对应位置。
      // 跟 wantFilter 一个套路：拼进 URL 参数，iframe 一加载就知道该滚到哪儿。
      const [focus, setFocus] = React.useState(null)
      // 「性格」「档位」两块路标：点一下把字换成「在路上」，一会儿变回来。
      // 它们还不是功能——但路标要有人味，点了得有点回音。
      const [soonPinged, setSoonPinged] = React.useState(null)
      // 高级功能开关，常驻在这儿。存在 localStorage 里，面板内各页自己读。
      // 高级功能是给作者和硬核佬用的：轻度用户改改示例就够了，不需要看见这些按钮。
      const [adv, setAdv] = React.useState(() => {
        try { return localStorage.getItem('mood.advanced') === '1' } catch { return false }
      })
      const toggleAdv = () => {
        const next = !adv
        setAdv(next)
        try { localStorage.setItem('mood.advanced', next ? '1' : '0') } catch {}
      }
      // 还没做的东西先立路标：虚线边、点不动的样子，点一下只能说一句「在路上」。
      // 为什么留着不藏：它告诉人这条路存在、往哪走；藏起来的话，用户根本不知道这插件会长成什么样。
      const soonBtn = (key, label, tip, pinged = '在路上') =>
        React.createElement(
          'button',
          {
            key,
            onClick: () => {
              setSoonPinged(key)
              setTimeout(() => setSoonPinged(null), 2200)
            },
            title: tip,
            'aria-disabled': 'true',
            style: {
              background: 'transparent',
              border: '1px dashed rgba(255,255,255,.18)',
              color: 'rgba(255,255,255,.38)',
              borderRadius: '8px',
              padding: '4px 14px',
              cursor: 'default',
              fontSize: '12px',
              font: 'inherit',
            },
          },
          soonPinged === key ? pinged : label,
        )
      // 顶上那个小圆点：最近 120 条判断里有没有不对劲的。每分钟问一次，不打扰。
      const [health, setHealth] = React.useState(null)
      React.useEffect(() => {
        let alive = true
        const tick = () => {
          fetch(PANEL_BASE + 'api/health')
            .then((r) => r.json())
            .then((j) => { if (alive) setHealth(j) })
            .catch(() => { if (alive) setHealth(null) })
        }
        tick()
        const t = setInterval(tick, 60000)
        return () => { alive = false; clearInterval(t) }
      }, [])
      // 什么算异常：判断失败是硬问题；可疑或判不了占到一定比例才提醒，不然天天亮着就没人看了
      const alarm = (() => {
        if (!health || !health.total) return null
        if (health.failed > 0) return { color: '#e06666', label: `有 ${health.failed} 条判断失败了，去实时页看看` }
        if (health.suspiciousRate >= 0.25) return { color: '#e0a05a', label: `最近 ${health.total} 条里有 ${health.suspicious} 条可疑（${Math.round(health.suspiciousRate * 100)}%），点开看看` }
        if (health.unsureRate >= 0.35) return { color: '#e0a05a', label: `最近 ${health.total} 条里有 ${health.unsure} 条判不了（${Math.round(health.unsureRate * 100)}%）` }
        return null
      })()
      // ⚠ 面板和 iframe 是跨源的（面板在 DSH 域名，页面在 127.0.0.1:7799），
      //    localStorage 不互通。高级开关必须靠 URL 参数传过去，不然子页面永远读到 false。
      const withAdv = (base, extra) => {
        const parts = []
        if (adv) parts.push('adv=1')
        if (extra) parts.push(extra)
        return base + (parts.length ? '?' + parts.join('&') : '')
      }
      const src =
        tab === 'examples' ? withAdv(
          PANEL_BASE + 'examples',
          focus && focus.value ? 'focus=' + encodeURIComponent(focus.kind + ':' + focus.value) : '',
        )
          : tab === 'live' ? withAdv(PANEL_BASE + 'live', wantFilter ? 'only=' + wantFilter : '')
            : tab === 'revise' ? withAdv(PANEL_BASE + 'revise')
              : tab === 'alarm' ? withAdv(PANEL_BASE + 'alarm')
                : tab === 'tests' ? withAdv(PANEL_BASE + 'tests')
                  : tab === 'rules' ? withAdv(PANEL_BASE + 'rules')
                    : PANEL_BASE
      const tabBtn = (id, label) =>
        React.createElement(
          'button',
          {
            key: id,
            className: 'mood-tab' + (tab === id ? ' mood-tab-on' : ''),
            onClick: () => { setFocus(null); setTab(id) },
            style: {
              background: tab === id ? 'rgba(111,143,196,.22)' : 'transparent',
              border: '1px solid ' + (tab === id ? 'rgba(111,143,196,.6)' : 'rgba(255,255,255,.14)'),
              color: tab === id ? '#dfe8f7' : 'rgba(255,255,255,.6)',
              borderRadius: '8px',
              padding: '4px 14px',
              cursor: 'pointer',
              fontSize: '12px',
              font: 'inherit',
            },
          },
          label,
        )
      return React.createElement(
        'div',
        {
          style: {
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'stretch',
            width: '100%',
            height: '100%',
            padding: '10px 16px 12px',
            boxSizing: 'border-box',
            overflow: 'hidden',
            gap: '8px',
          },
        },
        React.createElement(
          'div',
          {
            style: {
              display: 'flex',
              gap: '8px',
              // 左边一组（四页），右边一组（异常/测题/高级/关闭），中间留空
              justifyContent: 'space-between',
              alignItems: 'center',
            },
          },
          // ---- 左：日常四页 ----
          React.createElement(
            'div',
            { style: { display: 'flex', gap: '8px', alignItems: 'center' } },
            tabBtn('axes', '心情'),
            tabBtn('live', '实时'),
            tabBtn('examples', '示例'),
            // 两块路标：性格和档位都是后面的东西，先把路指出来。
            soonBtn('persona', '性格', '性格功能：默认一种性格，以后不同性格，对同一句话有不同的反应。', '敬请期待'),
            soonBtn('gears', '档位：中', '档位切换功能：默认设置中，低档更快更省，高档更准确', '敬请期待'),
          ),
          // ---- 右：给作者的工具 ----
          React.createElement(
            'div',
            { style: { display: 'flex', gap: '8px', alignItems: 'center' } },
            // 改判：拿旧判断对照着改。普通用户用不上，跟「异常」「测题」一样归高级。
            adv && tabBtn('revise', '改判'),
            // 异常单独一页：它跟判断流水是两件事，混在一起看会以为是报错。
            // 只给开高级的人看——里面大多是插件自己的毛病，普通用户修不了。
            adv && tabBtn('alarm', '异常'),
            // 测题：考卷，跟示例库分开。攒够了才跑得起来回放，所以也归高级。
            adv && tabBtn('tests', '测题'),
            // 规则：判官读的那份提示词原文，能看也能当场改。跟「异常」「测题」一样归高级——
            // 普通用户改这里等于改判断标准，改坏了没人能帮他修。
            // 放在「高级」开关左边：右边留给那个开关和关闭，才不显得一边重一边轻。
            adv && tabBtn('rules', '规则'),
            React.createElement(
              'button',
              {
                key: 'adv',
                onClick: toggleAdv,
                // 常驻开关：开给扫描、回放、覆盖率这些重活，关着面板就只留基础功能
                title: '高级功能：可疑扫描、回放测试、覆盖率分析',
                style: {
                  background: adv ? 'rgba(216,162,90,.22)' : 'transparent',
                  border: '1px solid ' + (adv ? 'rgba(216,162,90,.6)' : 'rgba(255,255,255,.14)'),
                  color: adv ? '#f0d9b5' : 'rgba(255,255,255,.5)',
                  borderRadius: '8px',
                  padding: '4px 10px',
                  cursor: 'pointer',
                  fontSize: '11px',
                  font: 'inherit',
                },
              },
              adv ? '高级 · 开' : '高级',
            ),
            // 右上角 ×：习惯性去右边找退出的人不用再找。点了就回到对话。
            onClose &&
              React.createElement(
                'button',
                {
                  key: 'close',
                  onClick: onClose,
                  title: '关闭面板，回到对话（Esc）',
                  'aria-label': '关闭面板',
                  style: {
                    width: '26px',
                    height: '26px',
                    padding: 0,
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    background: 'transparent',
                    border: '1px solid rgba(255,255,255,.14)',
                    borderRadius: '8px',
                    color: 'rgba(255,255,255,.6)',
                    fontSize: '15px',
                    lineHeight: 1,
                    cursor: 'pointer',
                  },
                },
                '×',
              ),
          ),
        ),
        React.createElement('iframe', {
          src,
          title: 'mood',
          style: {
            width: 'min(1080px, 100%)',
            flex: 1,
            alignSelf: 'center',
            border: '1px solid #2a2e36',
            borderRadius: '14px',
            background: 'transparent',
          },
        }),
      )
    }

    // 面板服务的端口可能被别的软件占着，所以从 7799 往上试几个，找到就记住。
    const STATE_PORTS = [7799, 7800, 7801, 7802, 7803, 7804, 7805]
    const ARROW_STEP = 0.8
    const PREV_KEY = 'mood:prev-axes'

    // 九根轴的颜色：和 assets/panel.html 的 AXIS_COLORS、assets/live.html 的 C、icon.svg 一套。
    // 原来这里是旧的、漂掉的那组（好感/开心/害羞/得意四个都跟面板不一样），2026-12-04 对齐。
    const AXIS_COLORS = {
      love: '#f08ba8',
      excited: '#f2c14e',
      shy: '#d68fe8',
      proud: '#f0954a',
      sad: '#6f8fc4',
      nervous: '#5fa8a0',
      anger: '#d1503c',
      jealous: '#93a03c',
      moved: '#a284c9',
    }
    // 显示顺序：正面五根在前，负面四根在后。跟面板、实时页、提示词同一张表。
    const AXIS_ORDER = ['love', 'excited', 'shy', 'proud', 'moved', 'sad', 'nervous', 'anger', 'jealous']
    const AXIS_COLOR_FALLBACK = 'rgba(255,255,255,0.62)'
    function chipBtn(label, on, key) {
      return React.createElement(
        'button',
        {
          key: key || label,
          onClick: on,
          style: {
            background: on ? 'rgba(111,143,196,.30)' : 'transparent',
            border: '1px solid ' + (on ? 'rgba(111,143,196,.75)' : 'rgba(255,255,255,.16)'),
            color: on ? '#e6eeff' : 'rgba(255,255,255,.62)',
            borderRadius: '7px',
            padding: '2px 9px',
            fontSize: '11.5px',
            cursor: 'pointer',
            font: 'inherit',
            lineHeight: '18px',
          },
        },
        label,
      )
    }

    // 一句话加进评分示例：点一下加进去，然后打开示例页去改。
    async function postPanel(pathname, body) {
      let lastErr = null
      for (let i = 0; i < STATE_PORTS.length; i++) {
        const base = `http://127.0.0.1:${STATE_PORTS[i]}`
        try {
          const r = await fetch(base + pathname, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body || {}),
          })
          if (!r.ok) continue
          return { base, data: await r.json() }
        } catch (err) {
          lastErr = err
        }
      }
      throw lastErr || new Error('面板服务没应答')
    }

    function ExampleButton({ messageId }) {
      const [state, setState] = React.useState('idle') // idle | busy | done | fail
      const [tip, setTip] = React.useState('把这句话加进评分示例')
      const [hover, setHover] = React.useState(false)
      const alive = React.useRef(true)
      React.useEffect(() => () => { alive.current = false }, [])

      const add = async () => {
        if (state === 'busy') return
        setState('busy')
        try {
          const res = await postPanel('/example/from-turn', { messageId })
          if (!alive.current) return
          if (!res.data || !res.data.ok) {
            setState('fail')
            const note = (res.data && res.data.note) || '加不进去'
            setTip(note)
            // 「库满了」不是加不进去，是没位置：把人带到示例页，那儿能删、也能看清怎么腾。
            // 只换一个感叹号加悬停提示，手快的人根本不知道自己点的是什么。
            if (note.includes('满了')) goToExamples()
            return
          }
          setState('done')
          setTip(res.data.note || '已加进示例')
          goToExamples()
        } catch (e) {
          if (!alive.current) return
          setState('fail')
          setTip('面板服务没应答')
        }
      }

      const face = state === 'busy' ? '…' : state === 'done' ? '✓' : state === 'fail' ? '!' : '+'
      const 有反馈 = state === 'done' || state === 'fail'
      const color =
        state === 'done'
          ? '#9fd0a8'
          : state === 'fail'
            ? '#e6a56b'
            : hover
              ? 'rgba(255,255,255,.78)'
              : 'rgba(255,255,255,.34)'
      return React.createElement(
        'button',
        {
          title: tip,
          onClick: add,
          onMouseEnter: () => setHover(true),
          onMouseLeave: () => setHover(false),
          style: {
            marginLeft: '6px',
            background: 'transparent',
            // 平时不画框，只有悬停或者有结果时才浮现一点
            border: '1px solid ' + (有反馈 ? 'rgba(255,255,255,.22)' : hover ? 'rgba(255,255,255,.20)' : 'transparent'),
            color,
            borderRadius: '4px',
            // 方框要做成正方形、字在正中间：padding 会把它撑成长条，所以用等宽等高 + flex 居中
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            width: '18px',
            height: '18px',
            minWidth: '18px',
            padding: 0,
            fontSize: '12px',
            lineHeight: '1',
            flex: '0 0 auto',
            cursor: 'pointer',
            font: 'inherit',
            whiteSpace: 'nowrap',
            verticalAlign: 'middle',
            opacity: state === 'busy' ? 0.6 : 1,
            transition: 'border-color .12s, color .12s',
          },
        },
        face,
      )
    }

    // 清零那一下：一道光从文字上扫过去。
    // 只有负面轴从「有」掉到 0 时才放，而且只在这块侧栏看得到——面板页是快照，不追这个。
    const CLEAR_KEYS = new Set(['sad', 'nervous', 'anger', 'jealous'])
    function SweepLight(props) {
      const box = React.useRef(null)
      React.useEffect(() => {
        const el = box.current
        if (!el || typeof el.animate !== 'function') return
        el.animate(
          [
            { transform: 'translateX(-130%) skewX(-18deg)', opacity: 0 },
            { transform: 'translateX(-50%) skewX(-18deg)', opacity: 0.95, offset: 0.22 },
            { transform: 'translateX(120%) skewX(-18deg)', opacity: 0.95, offset: 0.72 },
            { transform: 'translateX(190%) skewX(-18deg)', opacity: 0 },
          ],
          { duration: 430, easing: 'ease-out' },
        )
      }, [props.nonce])
      return React.createElement('i', {
        ref: box,
        style: {
          position: 'absolute',
          top: '-3px',
          bottom: '-3px',
          left: 0,
          width: '70%',
          background: 'linear-gradient(90deg, transparent, rgba(255,255,255,.9), transparent)',
          pointerEvents: 'none',
          willChange: 'transform, opacity',
        },
      })
    }

    // 清零那一下的声音：一段噪声过带通从低扫到高（唰），尾巴上落一声很轻的叮。
    // 不挂音频文件，现合成；浏览器要求先有用户操作才能出声，所以第一次可能静音，之后正常。
    let clearAudio = null
    // 开关在面板页顶部，存在服务器那份 mood-ui.json 里，跟 /state 一起带下来
    let soundOn = true
    function clearSound() {
      try {
        if (!soundOn) return
        const AC = window.AudioContext || window.webkitAudioContext
        if (!AC) return
        if (!clearAudio) clearAudio = new AC()
        const ctx = clearAudio
        if (ctx.state === 'suspended') ctx.resume()
        const now = ctx.currentTime
        const dur = 0.38

        const buf = ctx.createBuffer(1, Math.ceil(ctx.sampleRate * dur), ctx.sampleRate)
        const data = buf.getChannelData(0)
        for (let i = 0; i < data.length; i++) {
          // 尾巴上压下去，扫过去才像「唰」而不是一段白噪声
          data[i] = (Math.random() * 2 - 1) * (1 - i / data.length)
        }
        const src = ctx.createBufferSource()
        src.buffer = buf
        const bp = ctx.createBiquadFilter()
        bp.type = 'bandpass'
        bp.Q.value = 1.2
        bp.frequency.setValueAtTime(900, now)
        bp.frequency.exponentialRampToValueAtTime(4200, now + dur)
        const g = ctx.createGain()
        g.gain.setValueAtTime(0.0001, now)
        g.gain.exponentialRampToValueAtTime(0.15, now + 0.05)
        g.gain.exponentialRampToValueAtTime(0.0001, now + dur)
        src.connect(bp)
        bp.connect(g)
        g.connect(ctx.destination)
        src.start(now)

        const osc = ctx.createOscillator()
        const og = ctx.createGain()
        const at = now + dur * 0.78
        osc.type = 'sine'
        osc.frequency.setValueAtTime(1046.5, at)
        og.gain.setValueAtTime(0.0001, at)
        og.gain.exponentialRampToValueAtTime(0.06, at + 0.012)
        og.gain.exponentialRampToValueAtTime(0.0001, at + 0.5)
        osc.connect(og)
        og.connect(ctx.destination)
        osc.start(at)
        osc.stop(at + 0.55)
      } catch (e) {
        // 没声音就没声音，别让动画跟着挂掉
      }
    }

    // 清零时数字从旧值滚到 0：先慢后快，最后一下落到 0 上，跟扫光同时结束。
    function CountDown(props) {
      const from = Number(props.from) || 0
      const [n, setN] = React.useState(from)
      React.useEffect(() => {
        let raf = 0
        const t0 = performance.now()
        const dur = 420
        const step = (now) => {
          const p = Math.min(1, (now - t0) / dur)
          setN(Math.round(from * (1 - p * p)))
          if (p < 1) raf = requestAnimationFrame(step)
          else setN(0)
        }
        raf = requestAnimationFrame(step)
        return () => cancelAnimationFrame(raf)
      }, [props.nonce, from])
      return n
    }

    function MoodAxes(props) {
      const trailing = props && props.trailing
      const [snap, setSnap] = React.useState(null)
      const [flash, setFlash] = React.useState(null)
      const prevAxes = React.useRef(null)
      React.useEffect(() => {
        let alive = true
        let idx = 0
        const pull = (i = idx) => {
          fetch(`http://127.0.0.1:${STATE_PORTS[i]}/state`, { cache: 'no-store' })
            .then((r) => (r.ok ? r.json() : null))
            .then((d) => {
              if (!alive) return
              if (!d || !d.axes) {
                setSnap(null)
                return
              }
              idx = i
              soundOn = !d.ui || d.ui.sound !== false
              setSnap(d)
            })
            .catch(() => {
              if (!alive) return
              if (i + 1 < STATE_PORTS.length) pull(i + 1)
              else {
                idx = 0
                setSnap(null)
              }
            })
        }
        pull()
        const timer = setInterval(() => pull(), 8000)
        return () => {
          alive = false
          clearInterval(timer)
        }
      }, [])
      // 上一轮的数字记下来，才能判断「刚才还有，这一下没了」。
      React.useEffect(() => {
        if (!snap || !snap.axes) {
          prevAxes.current = null
          return
        }
        const prev = prevAxes.current
        prevAxes.current = { ...snap.axes }
        if (!prev) return
        const hit = {}
        // 只有「开心已经高过 70、负面被一下清空」才算数——那是被哄好的那一下。
        // 平时自然回落到 0 不扫光、不出声，不然一天能响好几回，就不值钱了。
        const joy = Number(snap.axes.excited) || 0
        if (joy > 70) {
          for (const [k, v] of Object.entries(snap.axes)) {
            if (!CLEAR_KEYS.has(k)) continue
            const before = prev[k]
            if (typeof before === 'number' && before >= 1 && v < 1) {
              hit[k] = { at: Date.now(), from: Math.round(before) }
            }
          }
        }
        if (Object.keys(hit).length) {
          setFlash(hit)
          clearSound()
        }
      }, [snap])
      // 扫完就把光撤掉，别让它一直挂在那儿
      React.useEffect(() => {
        if (!flash) return
        const t = setTimeout(() => setFlash(null), 700)
        return () => clearTimeout(t)
      }, [flash])
      if (!snap) {
        return React.createElement(
          'div',
          { style: { marginTop: '6px', fontSize: '12px', opacity: 0.45, display: 'flex', alignItems: 'center', gap: '6px' } },
          '心情 —',
          trailing || null,
        )
      }
      const names = snap.names || {}
      const rankOf = (k) => {
        const i = AXIS_ORDER.indexOf(k)
        return i < 0 ? AXIS_ORDER.length : i
      }
      // 按固定顺序排，不跟着状态对象里的键序走——那个顺序就是配置文件里的数组顺序，没有意义。
      const entries = Object.entries(snap.axes).sort((a, b) => rankOf(a[0]) - rankOf(b[0]))
      if (entries.length === 0) {
        return React.createElement(
          'div',
          { style: { marginTop: '6px', fontSize: '12px', opacity: 0.55 } },
          '心情未配置',
        )
      }
      const nodes = []
      entries.forEach(([k, v]) => {
        const tint = AXIS_COLORS[k] || AXIS_COLOR_FALLBACK
        const lit = flash && flash[k]
        const body = `${names[k] || k} ${Math.round(v)}`
        // 归零的轴保持自己的颜色，只是淡下去——不改成灰的，灰了看着像另一根轴
        const dimmed = !lit && Math.round(v) === 0
        if (!lit) {
          nodes.push(
            React.createElement(
              'span',
              {
                key: k,
                // 每个轴是一个整体：窄了整块换行，不会出现「感动」在一行、「2」在下一行
                style: { color: tint, whiteSpace: 'nowrap', opacity: dimmed ? 0.45 : 1 },
              },
              body,
            ),
          )
          return
        }
        // 刚清零的这根：文字外面套一层，让光能扫过去；数字从旧值滚到 0
        nodes.push(
          React.createElement(
            'span',
            {
              key: k,
              style: {
                color: tint,
                whiteSpace: 'nowrap',
                position: 'relative',
                display: 'inline-block',
                overflow: 'hidden',
              },
            },
            `${names[k] || k} `,
            React.createElement(CountDown, { from: lit.from, nonce: lit.at }),
            React.createElement(SweepLight, { nonce: lit.at }),
          ),
        )
      })
      // 加号放进同一行里：单独当 flex 项会被整块轴挤到下一行去
      if (trailing) nodes.push(React.createElement(React.Fragment, { key: '__trail' }, trailing))
      return React.createElement(
        'div',
        {
          style: {
            marginTop: '6px',
            fontSize: '12px',
            lineHeight: '18px',
            opacity: 0.92,
            fontVariantNumeric: 'tabular-nums',
            // 侧边栏一展开，这里就窄了：允许换行，靠 gap 分隔，别再拿空格当间隔
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            columnGap: '9px',
            rowGap: '4px',
            minWidth: 0,
          },
        },
        nodes,
      )
    }

    // 一条回复下面：心情轴 + 末尾的加号（加号跟着轴一起换行，不单独占一行）
    function MoodLine(props) {
      return React.createElement(MoodAxes, {
        trailing: React.createElement(ExampleButton, { messageId: props && props.messageId }),
      })
    }

    // 侧边栏那一列全是单色符号，这里也用单色心形：fill 取 currentColor 跟着主题走。
    // 形状和插件图标（icon.svg）是同一个路径，只是缩成 1em，两处看起来是一家的。
    function MoodIcon() {
      return React.createElement(
        'svg',
        {
          width: '1em',
          height: '1em',
          viewBox: '0 0 36 36',
          fill: 'currentColor',
          'aria-hidden': 'true',
          style: { display: 'block' },
        },
        React.createElement('path', {
          d:
            'M18 30.6 C 18 30.6 4.9 22.4 4.9 14.1 C 4.9 9.2 8.7 5.7 12.8 5.7 ' +
            'C 15.4 5.7 17.1 7 18 8.5 C 18.9 7 20.6 5.7 23.2 5.7 ' +
            'C 27.3 5.7 31.1 9.2 31.1 14.1 C 31.1 22.4 18 30.6 18 30.6 Z',
        }),
      )
    }

        // 服务名，不是包名
    const inject = ['slots', 'locale']

    function apply(ctx) {
      ctx.inject(['layout'], (pageCtx) => {
        if (!pageCtx || !pageCtx.slots) return
        // 关面板 = 把 layout 的 activePanelId 置空，DSH 就回到对话视图。
        // selectPanel(null) 是官方分支：非 null 的 id 必须先注册过，null 永远合法。
        const closePanel = () => {
          try {
            if (pageCtx.layout && typeof pageCtx.layout.selectPanel === 'function') {
              pageCtx.layout.selectPanel(null)
            }
          } catch (e) {
            console.warn('[mood] 关面板失败', e && e.message)
          }
        }
        // 反过来：把面板打开。侧边栏注册用的 id 就是 KEY，selectPanel 认它。
        openMoodPanel = () => {
          try {
            if (pageCtx.layout && typeof pageCtx.layout.selectPanel === 'function') {
              pageCtx.layout.selectPanel(KEY)
            }
          } catch (e) {
            console.warn('[mood] 开面板失败', e && e.message)
          }
        }
        const PanelView = () => React.createElement(MoodPanel, { onClose: closePanel })
        pageCtx.slots.inject('main', () =>
          pageCtx.slots.register(
            {
              name: 'main',
              key: KEY,
              locale: 'emotion',
              inject: () => ({ renderPanel: () => React.createElement(PanelView) }),
            },
            PanelView,
          ),
        )
        pageCtx.slots.inject('sidebar.panellist', () =>
          pageCtx.slots.register(
            {
              name: 'sidebar.panellist',
              id: KEY,
              order: 30,
              label: () => '心情',
              locale: 'emotion',
            },
            MoodIcon,
          ),
        )
      })

      

      // 每条回复尾部的实时状态行。必须在**顶层** ctx 上注册。
      ctx.slots.inject('conversation.chat.assistant-actions', () =>
        ctx.slots.register(
          {
            name: 'conversation.chat.assistant-actions',
            id: 'mood-line',
            order: 6,
            inject: () => ({}),
          },
          MoodLine,
        ),
      )
    }

    return { name: 'dsh-mood', apply, inject }
  },
})
