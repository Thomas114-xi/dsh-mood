#!/usr/bin/env node
// mood 自检：DSH 升级之后跑一次，看插进 DSH 的那几根钉子还在不在。
//
// 用法：
//   node tools/mood-selfcheck.mjs
//   node tools/mood-selfcheck.mjs --asar "C:\path\to\app.asar"
//   DSH_ASAR=... node tools/mood-selfcheck.mjs
//
// 退出码：全过 0；有 ✗ 是 1；只有 ⚠ 仍算 0（那些不是我们造成的）。
//
// 设计原则：只读、不改任何东西。面板服务没开就跳过那一项，不判失败。

import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN = path.resolve(HERE, '..')

const args = process.argv.slice(2)

const results = []
const add = (level, name, detail = '') => results.push({ level, name, detail })
const ok = (n, d) => add('ok', n, d)
const fail = (n, d) => add('fail', n, d)
const warn = (n, d) => add('warn', n, d)
const skip = (n, d) => add('skip', n, d)

// ---------- 1. 文件是否齐 ----------
const NEEDED = [
  'package.json',
  'lib/index.js',
  'lib/core.mjs',
  'lib/client.js',
  'lib/panel-server.mjs',
  'lib/examples.mjs',
  'assets/panel.html',
  'assets/live.html',
  'assets/examples.html',
  'icon.svg',
  'locale/zh.json',
  'examples-default.json',
  'cordis.patch.yml',
]
const missing = NEEDED.filter((f) => !fs.existsSync(path.join(PLUGIN, f)))
if (missing.length) fail('文件完整', '缺 ' + missing.join('、'))
else ok('文件完整', NEEDED.length + ' 个关键文件都在')

// ---------- 2. package.json 关键声明 ----------
let pkg = null
try {
  pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'package.json'), 'utf8'))
  const problems = []
  if (!pkg.exports || !pkg.exports['./client']) problems.push('exports["./client"] 没了（客户端插件会加载不到）')
  if (!pkg.dsh || !pkg.dsh.client) problems.push('dsh.client 没了')
  if (!pkg.dsh || !pkg.dsh.bundle || !pkg.dsh.bundle.patch) problems.push('dsh.bundle.patch 没了（bundle 挂不上）')
  if (!pkg.icon) problems.push('icon 字段没了（列表里会没图）')
  if (Array.isArray(pkg.files) && pkg.files.includes('examples.json')) {
    problems.push('files 里又写回了 examples.json（会把私人示例打进发布包）')
  }
  if (problems.length) fail('清单声明', problems.join('；'))
  else ok('清单声明', `v${pkg.version}，exports/dsh.bundle/icon 都在`)
} catch (e) {
  fail('清单声明', 'package.json 读不出来：' + e.message)
}

// ---------- 3. 示例库能读、格式合法 ----------
try {
  const ownPath = path.join(PLUGIN, 'examples.json')
  const defPath = path.join(PLUGIN, 'examples-default.json')
  const usingOwn = fs.existsSync(ownPath)
  const file = usingOwn ? ownPath : defPath
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  const list = Array.isArray(raw) ? raw : raw.examples || []
  const LEVELS = ['强', '弱', '无']
  const bad = []
  list.forEach((e, i) => {
    if (!e || typeof e.text !== 'string' || !e.text.trim()) bad.push(`第${i + 1}条 没句子`)
    else if (!LEVELS.includes(e.level)) bad.push(`第${i + 1}条 档位是「${e.level}」`)
    else if (!Array.isArray(e.feel)) bad.push(`第${i + 1}条 feel 不是数组`)
    else if (e.level === '无' && e.feel.length) bad.push(`第${i + 1}条 档位「无」却有 feel`)
    else if (e.level !== '无' && !e.feel.length) bad.push(`第${i + 1}条 档位「${e.level}」没 feel`)
  })
  if (bad.length) fail('示例库', bad.slice(0, 3).join('；') + (bad.length > 3 ? ` 等 ${bad.length} 条` : ''))
  else ok('示例库', `${list.length} 条（${usingOwn ? '你自己的 examples.json' : '内置 examples-default.json'}）`)
} catch (e) {
  fail('示例库', '读不出来：' + e.message)
}

// ---------- 4. 面板服务 ----------
const PORTS = [7799, 7800, 7801, 7802, 7803, 7804, 7805]
const getJson = (port, p) =>
  new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: p, timeout: 2500 }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (c) => (body += c))
      res.on('end', () => {
        try {
          resolve(JSON.parse(body))
        } catch {
          reject(new Error('不是 JSON（可能打到了别的软件）'))
        }
      })
    })
    req.on('timeout', () => req.destroy(new Error('超时')))
    req.on('error', reject)
  })

let panelPort = null
for (const port of PORTS) {
  try {
    const s = await getJson(port, '/api/state')
    if (s && Array.isArray(s.axes)) {
      panelPort = port
      if (s.axes.length >= 9) ok('面板接口', `:${port} 正常，${s.axes.length} 根轴`)
      else fail('面板接口', `:${port} 只读到 ${s.axes.length} 根轴（应该是九根）`)
      break
    }
  } catch {
    /* 换下一个端口 */
  }
}
if (!panelPort) {
  skip('面板接口', '面板服务这会儿没开（正常，重启 DSH 时才会起）')
}

// ---------- 5. DSH 那边的钉子 ----------
// 优先用 DSH 自己报的安装目录（DSH_INSTALL_DIR）；没有再退回常见位置。
const explicitAsar = (() => {
  const i = args.indexOf('--asar')
  return i >= 0 ? args[i + 1] : null
})()
const derivedAsar = process.env.DSH_NODE_EXECUTABLE
  ? path.join(path.dirname(process.env.DSH_NODE_EXECUTABLE), 'resources', 'app.asar')
  : null

const CANDIDATES = [
  explicitAsar,
  process.env.DSH_ASAR,
  process.env.DSH_INSTALL_DIR,
  derivedAsar,
].filter(Boolean)

let asarPath = CANDIDATES.find((p) => {
  try {
    return fs.statSync(p).isFile()
  } catch {
    return false
  }
})

if (explicitAsar && asarPath !== explicitAsar) {
  warn('DSH 镜像', `你指定的 ${explicitAsar} 用不了，这次查的是 ${asarPath ?? '（没找到）'}`)
}

// 一条都没找到时，再试两个最常见的安装位置
if (!asarPath) {
  for (const guess of [
    'C:\\Program Files\\DeepSeek Harness\\resources\\app.asar',
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'DeepSeek Harness', 'resources', 'app.asar'),
  ]) {
    try {
      if (fs.statSync(guess).isFile()) {
        asarPath = guess
        break
      }
    } catch {}
  }
}

// 我们依赖的插槽名与内部服务。DSH 改名，这几项会立刻变 ✗。
const SLOT_NAMES = ['sidebar.panellist', 'conversation.chat.assistant-actions']
const API_NAMES = ['selectPanel']

if (!asarPath) {
  skip('DSH 镜像', '找不到 app.asar，用 --asar 指定一下路径')
} else {
  try {
    const buf = fs.readFileSync(asarPath)
    const pickleSize = buf.readUInt32LE(4)
    const jsonSize = buf.readUInt32LE(12)
    const header = JSON.parse(buf.slice(16, 16 + jsonSize).toString('utf8'))
    const base = 8 + pickleSize
    const readEntry = (node) =>
      buf.slice(base + Number(node.offset), base + Number(node.offset) + node.size).toString('utf8')

    // DSH 应用版本
    let dshVersion = null
    try {
      dshVersion = JSON.parse(readEntry(header.files['package.json'])).version
    } catch {}

    const declared = pkg?.dsh?.compatibility?.dsh ?? null
    if (dshVersion && declared) {
      ok('DSH 版本', `装的是 ${dshVersion}，插件声明面向 ${declared}`)
    } else if (dshVersion) {
      warn('DSH 版本', `装的是 ${dshVersion}，插件没声明版本`)
    }

    // 把所有客户端脚本读进来，找插槽名和 selectPanel
    const blob = []
    const walk = (node, p) => {
      if (!node.files) {
        if (node.size > 3_000_000 || !/\.(js|mjs|json)$/.test(p)) return
        try {
          blob.push(readEntry(node))
        } catch {}
        return
      }
      for (const [k, v] of Object.entries(node.files)) walk(v, p + '/' + k)
    }
    walk(header.files['node_modules'] || { files: {} }, '/node_modules')
    const all = blob.join('\n')

    const lostSlots = SLOT_NAMES.filter((n) => !all.includes(n))
    if (lostSlots.length) fail('插槽名', 'DSH 里找不到：' + lostSlots.join('、'))
    else ok('插槽名', SLOT_NAMES.join('、') + ' 都还在')

    const lostApi = API_NAMES.filter((n) => !all.includes(n))
    if (lostApi.length) fail('内部接口', '找不到：' + lostApi.join('、') + '（× 关闭和 Esc 会失效）')
    else ok('内部接口', 'layout.selectPanel 还在')
  } catch (e) {
    warn('DSH 镜像', '镜像读不动：' + e.message)
  }
}

// ---------- 输出 ----------
const mark = { ok: '✓', fail: '✗', warn: '⚠', skip: '·' }
console.log('')
console.log('  mood 自检 · ' + PLUGIN)
console.log('')
for (const r of results) {
  console.log(`  ${mark[r.level]} ${r.name.padEnd(8, '　')} ${r.detail}`)
}
const fails = results.filter((r) => r.level === 'fail').length
console.log('')
if (fails) {
  console.log(`  ${fails} 项没过。上面标 ✗ 的，就是 DSH 升级动过的地方——不是插件写错了。`)
  console.log('  想让鱼继续游，把这几行发给我。')
  process.exit(1)
} else {
  console.log('  全过。鱼还游得动。')
}
