#!/usr/bin/env node
// 隐私审计（开发用，不进发布包）
//
// 查两件事：
//  1. 会被发布/提交的文件里，有没有私人信息（路径、账号、私人句子、本机留痕）
//  2. 私人示例库里的句子，有没有逐字漏进那些文件
//
// 用法：node tools/audit-privacy.mjs

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))

// ---------- 1. 算出"会发布的文件" ----------
// 口径和 npm/pnpm 一致：files 里带 "/" 的是具体文件；不带 "/" 的是目录或顶层文件。
const shipped = []
const pushFile = (rel) => {
  if (!shipped.includes(rel)) shipped.push(rel)
}
const walkDir = (abs, rel) => {
  for (const name of fs.readdirSync(abs)) {
    const a = path.join(abs, name)
    const r = rel ? rel + '/' + name : name
    if (fs.statSync(a).isDirectory()) walkDir(a, r)
    else pushFile(r)
  }
}

for (const f of pkg.files) {
  if (f.includes('/')) {
    if (fs.existsSync(path.join(ROOT, f))) pushFile(f) // 明确的单个文件
  } else {
    const abs = path.join(ROOT, f)
    if (!fs.existsSync(abs)) continue
    if (fs.statSync(abs).isDirectory()) walkDir(abs, f)
    else pushFile(f)
  }
}

// 私人文件的判据（和 .gitignore 对齐）
const PRIVATE = [
  /^examples\.json$/,
  /^examples\.json\./,
  /^examples-archive\.json$/,
  /^tests\//,
  /^node_modules\//,
]
const isPrivate = (rel) => PRIVATE.some((re) => re.test(rel))

// ---------- 2. 敏感模式 ----------
// 只认"能定位到这台机器/这个人"的东西。文档里写 ~/.dsh/mood-judgements.jsonl 是必要的说明，不算隐私。
const RULES = [
  { re: /[A-Za-z]:\\\\Users\\\\[^\\\\\s"']+/i, why: 'Windows 本机绝对路径（带用户名）' },
  { re: /\/Users\/[a-z0-9._-]+\/|\/home\/[a-z0-9._-]+\//i, why: 'macOS/Linux 本机绝对路径（带用户名）' },
  { re: /[\w.+-]+@(?:qq|gmail|163|126|outlook)\.(?:com|cn)/i, why: '私人邮箱' },
  { re: /\b1[3-9]\d{9}\b/, why: '手机号' },
  { re: /(?:微信号|vx|VX)[:：]\s*\S{4,}/, why: '微信号' },
]

const hits = []
for (const rel of shipped) {
  if (rel === 'tools/audit-privacy.mjs') continue // 这个脚本自己就写着这些模式
  const abs = path.join(ROOT, rel)
  if (/\.(png|jpg|jpeg|gif|webp|ico|zip|gz)$/i.test(rel)) continue
  let text
  try {
    text = fs.readFileSync(abs, 'utf8')
  } catch {
    continue
  }
  for (const rule of RULES) {
    const m = text.match(rule.re)
    if (m) hits.push({ rel, why: rule.why, sample: m[0].slice(0, 60) })
  }
}

// ---------- 3. 私人句子有没有漏进发布文件 ----------
let leaked = []
// examples-default.json 是**故意**从私人库里挑出来发布的那批示例（作者逐条挑过、认定不敏感）。
// 它出现私人句子是预期行为，不算泄露；但要把数量报出来，提醒作者人工再过一眼。
let fromOwn = 0
try {
  const own = JSON.parse(fs.readFileSync(path.join(ROOT, 'examples.json'), 'utf8'))
  const list = Array.isArray(own) ? own : own.examples || []
  const sentences = list.map((e) => String(e.text ?? '').trim()).filter((t) => t.length >= 6)
  for (const rel of shipped) {
    const abs = path.join(ROOT, rel)
    if (!/\.(md|json|html|js|mjs|yml|txt)$/i.test(rel)) continue
    let text
    try {
      text = fs.readFileSync(abs, 'utf8')
    } catch {
      continue
    }
    for (const s of sentences) {
      if (!text.includes(s)) continue
      if (rel.replace(/\\/g, '/').endsWith('examples-default.json')) {
        fromOwn++
        continue
      }
      leaked.push({ rel, sentence: s })
    }
  }
} catch {
  /* 没有自己的示例库，跳过 */
}

// ---------- 输出 ----------
console.log('')
console.log('  隐私审计 · 会发布/提交的文件共 ' + shipped.length + ' 个')
console.log('')
console.log('  ① 私人文件是否被排除在发布之外')
const badShipped = shipped.filter(isPrivate)
if (badShipped.length) {
  for (const f of badShipped) console.log('    ✗ 会跟着发布：' + f)
} else {
  console.log('    ✓ 私人示例库、备份、tests 都不在发布清单里')
}

console.log('')
console.log('  ② 本机痕迹 / 账号信息')
if (hits.length) {
  for (const h of hits) console.log(`    ✗ ${h.rel} · ${h.why} · ${h.sample}`)
} else {
  console.log('    ✓ 没找到路径、邮箱、手机号、微信号')
}

console.log('')
console.log('  ③ 私人句子有没有逐字漏出去')
if (leaked.length) {
  for (const l of leaked.slice(0, 8)) console.log(`    ✗ ${l.rel} 里出现了「${l.sentence.slice(0, 24)}」`)
  if (leaked.length > 8) console.log(`    …… 共 ${leaked.length} 处`)
} else {
  console.log('    ✓ 没有句子漏到别的文件里')
}
if (fromOwn) {
  console.log(`    · examples-default.json 里有 ${fromOwn} 句来自你的私人库——那是你主动挑出来发的那批，`)
  console.log('      机器只能确认它们没漏到别处，敏不敏感还得你自己过一眼。')
}

console.log('')
const bad = badShipped.length + hits.length + leaked.length
if (bad) {
  console.log(`  ${bad} 处要处理。上面每一条都点名了文件和片段。`)
  process.exit(1)
} else {
  console.log('  干净。可以往外发了。')
}
