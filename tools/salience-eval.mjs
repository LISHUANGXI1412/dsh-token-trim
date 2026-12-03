// salience-eval — 在**真实 artifact** 上比较「纯头尾截断」与「重点行保底 + 省略区索引」。
//
// 关心三件事：
//   1) 关键行（错误/栈帧/失败用例/退出码/file:line）有多少条落在被丢弃的中间区；
//   2) 新算法把它们救回来多少；
//   3) 代价是多少字符 / token。
//
// 用法：node tools/salience-eval.mjs [--dir ~/.dsh/token-trim] [--sample 0.2]
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const T = require('../lib/transforms.cjs')
const S = require('../lib/salience.cjs')

const BASE = process.env.TOKEN_TRIM_DIR || path.join(os.homedir(), '.dsh', 'token-trim')
const args = process.argv.slice(2)
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt
}
const SAMPLE = Number(opt('sample', 0)) // 0 = 全量
const CAPS = {
  pwsh: 2500,
  cordis_inspect_query: 8000,
  cordis_inspect_list: 8000,
  plugin_manager: 6000,
  job_output: 4000,
  grep: 6000,
  skill: 8000,
  'mcp__local-proxy__proxy_run': 4000,
  read: 0,
}
const DEFAULT_CAP = 6000

const manifestPath = path.join(BASE, 'manifest.jsonl')
const artifactDir = path.join(BASE, 'artifacts')
if (!fs.existsSync(manifestPath)) {
  console.error('没有 manifest:', manifestPath)
  process.exit(1)
}

const records = fs.readFileSync(manifestPath, 'utf8').trim().split('\n').map((l) => {
  try { return JSON.parse(l) } catch { return null }
}).filter(Boolean)

// 只保留真正被截断过、且当时 mode=capped 的条目（summary 走的是另一条路径）
const targets = []
const seen = new Set()
for (const r of records) {
  if (r.mode !== 'capped' || !r.id || seen.has(r.id)) continue
  if (r.tool === 'guard_query') continue
  seen.add(r.id)
  const cap = CAPS[r.tool] ?? DEFAULT_CAP
  if (!cap) continue
  const file = path.join(artifactDir, `${r.id}.txt`)
  if (!fs.existsSync(file)) continue
  targets.push({ id: r.id, tool: r.tool, cap, file })
}
const picked = SAMPLE > 0 ? targets.filter((_, i) => i % Math.max(1, Math.round(1 / SAMPLE)) === 0) : targets

// 行号 → 字符区间（1 起）
const offsetsOf = (ls) => {
  const off = new Array(ls.length)
  let acc = 0
  for (let i = 0; i < ls.length; i += 1) { off[i] = acc; acc += ls[i].length + 1 }
  return { off, total: acc }
}

const stats = {
  artifacts: 0,
  withCritical: 0,
  criticalLines: 0,
  legacyLost: 0,
  salientLost: 0,
  legacyLostArtifacts: 0,
  salientLostArtifacts: 0,
  overhead: [],
  sections: 0,
  examples: [],
  signals: 0,
  legacyLostSignals: 0,
  salientLostSignals: 0,
  legacyLostSignalArtifacts: 0,
  salientLostSignalArtifacts: 0,
}

for (const t of picked) {
  const text = fs.readFileSync(t.file, 'utf8')
  if (text.length <= t.cap) continue
  const ls = text.split('\n')
  const scores = S.scoreLines(ls)
  const critical = []
  for (let i = 0; i < ls.length; i += 1) if (scores[i] >= 50) critical.push(i + 1)
  if (!critical.length) continue
  // 去重口径：同一模板的多条日志算 1 个"信号"（新算法会折叠重复，逐条统计会冤枉它）
  const groups = new Map()
  for (const n of critical) {
    const k = S.templateKey ? S.templateKey(ls[n - 1]) : ''
    const key = k || `line:${n}`
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(n)
  }

  stats.artifacts += 1
  stats.withCritical += 1
  stats.criticalLines += critical.length

  const salient = T.capHeadTailSalient(text, t.cap, t.id)
  // 旧算法：精确复算头/尾的字符切点，按"整行是否落在保留区"判定可见性
  const headLen0 = Math.floor(t.cap * 0.72)
  const headLen = T.safeHeadEnd(text, headLen0)
  const tailStart = T.safeTailStart(text, text.length - (t.cap - headLen0))
  const { off } = offsetsOf(ls)
  const legacyHas = (n) => {
    const i = n - 1
    const start = off[i]
    const end = start + ls[i].length
    return (end <= headLen) || (start >= tailStart)
  }
  const map = salient.map ?? {}
  const kept = new Set()
  for (const r of map.kept ?? []) for (let i = r.from; i <= r.to; i += 1) kept.add(i)
  const salientHas = (n) => kept.has(n) ||
    (map.head && n >= map.head[0] && n <= map.head[1]) ||
    (map.tail && n >= map.tail[0] && n <= map.tail[1])

  const lostL = critical.filter((n) => !legacyHas(n)).length
  const lostS = critical.filter((n) => !salientHas(n)).length
  // 信号级（按模板去重）
  let dLostL = 0
  let dLostS = 0
  for (const members of groups.values()) {
    if (!members.some((n) => legacyHas(n))) dLostL += 1
    if (!members.some((n) => salientHas(n))) dLostS += 1
  }
  stats.signals += groups.size
  stats.legacyLostSignals += dLostL
  stats.salientLostSignals += dLostS
  stats.legacyLostSignalArtifacts += dLostL ? 1 : 0
  stats.salientLostSignalArtifacts += dLostS ? 1 : 0
  stats.legacyLost += lostL
  stats.salientLost += lostS
  if (lostL) stats.legacyLostArtifacts += 1
  if (lostS) stats.salientLostArtifacts += 1
  const legacyVisibleChars = headLen + (text.length - tailStart)
  stats.overhead.push(salient.text.length / Math.max(1, legacyVisibleChars))
  stats.sections += salient.map?.segments?.length ?? 0

  if (stats.examples.length < 5 && lostL > 0) {
    const firstLost = critical.find((n) => !legacyHas(n))
    stats.examples.push({
      tool: t.tool, id: t.id, cap: t.cap, lines: ls.length,
      critical: critical.length, legacyLost: lostL, salientLost: lostS,
      sample: String(ls[firstLost - 1] ?? '').slice(0, 110),
      line: firstLost,
    })
  }
}

const pct = (a, b) => (b ? `${((100 * a) / b).toFixed(1)}%` : '0%')
const sorted = stats.overhead.slice().sort((a, b) => a - b)
const mean = sorted.length ? sorted.reduce((a, b) => a + b, 0) / sorted.length : 0
const p95 = sorted.length ? sorted[Math.floor(sorted.length * 0.95)] : 0

console.log(`真实 artifact（被 capped 且有 ≥1 条关键行）：${stats.artifacts} 个`)
console.log(`关键行总数：${stats.criticalLines}`)
console.log('')
console.log('                       纯头尾截断      重点行保底')
console.log(`关键行丢失条数            ${String(stats.legacyLost).padStart(6)}          ${String(stats.salientLost).padStart(6)}`)
console.log(`丢失率                    ${pct(stats.legacyLost, stats.criticalLines).padStart(6)}          ${pct(stats.salientLost, stats.criticalLines).padStart(6)}`)
console.log(`至少丢 1 条的 artifact     ${String(stats.legacyLostArtifacts).padStart(6)}          ${String(stats.salientLostArtifacts).padStart(6)}`)
console.log('')
console.log(`去重口径（同模板日志算 1 个信号）：信号 ${stats.signals} 个`)
console.log(`信号丢失                  ${pct(stats.legacyLostSignals, stats.signals).padStart(6)}          ${pct(stats.salientLostSignals, stats.signals).padStart(6)}`)
console.log(`至少丢 1 个信号的 artifact ${String(stats.legacyLostSignalArtifacts).padStart(6)}          ${String(stats.salientLostSignalArtifacts).padStart(6)}`)
console.log('')
console.log(`可见文本长度（新/旧）：mean ${mean.toFixed(2)}× · p95 ${p95.toFixed(2)}×`)
console.log(`平均省略区索引段数：${(stats.sections / Math.max(1, stats.artifacts)).toFixed(2)}`)
if (stats.examples.length) {
  console.log('\n例子（旧算法丢掉、新算法找回）：')
  for (const e of stats.examples) {
    console.log(`  [${e.tool}] ${e.id} cap=${e.cap} lines=${e.lines} 关键行=${e.critical} 旧丢=${e.legacyLost} 新丢=${e.salientLost}`)
    console.log(`    第 ${e.line} 行: ${e.sample}`)
  }
}
