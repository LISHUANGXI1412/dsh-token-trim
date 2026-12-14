// 压缩阈值扫描：不跑真实会话，用历史会话日志重放，估算不同触发点的总成本。
//
// 模型（写在明面上，方便反驳）：
//   - 每一步的输入 = 当前历史 token + 固定部分（系统提示词 + 工具 schema）；
//   - 历史 token 用 DSH 的估算器算（CJK/1.6 + ASCII/3.6），绝对值偏低约 1.2~2 倍，
//     但各档阈值的相对比较是同一口径，所以看「相对差」；
//   - 超过触发点就压一次：这次压缩调用本身要读一遍上下文（按缓存价计），输出一份摘要；
//   - 压缩后历史 = 摘要 + 保留尾部（窗口 × retainRatio）；
//   - 输出按每步 assistant 内容计，价格用 lib/pricing.cjs。
//
// 用法：node scripts/sweep.mjs [会话 id 前缀 ...]
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { decompress } from 'file:///E:/dsh%E7%9A%84%E5%B7%A5%E4%BD%9C%E5%8C%BA/zstd-tools/node_modules/fzstd/esm/index.mjs'

const require = createRequire(import.meta.url)
const P = require('../lib/pricing.cjs')
const { estimateTokens } = await import('file:///E:/dsh%E7%9A%84%E5%B7%A5%E4%BD%9C%E5%8C%BA/dsh-tool-gate/lib/tokens.mjs')

const WINDOW = 1048576
const FIXED = 15808 // 系统提示词 3424 + 工具 schema 12384
const RETAIN_RATIO = Number(process.env.SWEEP_RETAIN ?? 0.12)
const SUMMARY_TOKENS = 3360 // 实测 10 次压缩摘要共 33,601 tokens
const RATIOS = (process.env.SWEEP_RATIOS ?? '0.4,0.35,0.3,0.25,0.2,0.15').split(',').map(Number).filter((n) => n > 0)

const HOME = os.homedir()

function sessionFiles() {
  const dir = path.join(HOME, '.dsh', 'sessions')
  const out = []
  for (const ws of fs.readdirSync(dir)) {
    const wsDir = path.join(dir, ws)
    let names
    try {
      names = fs.readdirSync(wsDir)
    } catch {
      continue
    }
    for (const name of names) {
      if (!name.startsWith('session-')) continue
      const dir2 = path.join(wsDir, name)
      let files
      try {
        files = fs.readdirSync(dir2)
      } catch {
        continue
      }
      const zst = files.find((f) => f.endsWith('.jsonl.zstd'))
      if (zst) out.push({ id: name, file: path.join(dir2, zst) })
    }
  }
  return out
}

function loadEvents(file) {
  const raw = Buffer.from(decompress(new Uint8Array(fs.readFileSync(file)))).toString('utf8')
  return raw
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => {
      try {
        return JSON.parse(l)
      } catch {
        return null
      }
    })
    .filter(Boolean)
    .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
}

const tok = (v) => estimateTokens(typeof v === 'string' ? v : JSON.stringify(v ?? ''))

/** 把日志压成「一步一项」的 token 序列：这一步新增的历史 + 这一步的输出 */
function stepStream(events) {
  const steps = []
  let pending = [] // 自上次 step/start 以来新增内容的 token
  let current = { added: 0, output: 0 }
  for (const ev of events) {
    if (ev.type === 'step/start') {
      steps.push(current)
      current = { added: 0, output: 0 }
      continue
    }
    if (ev.type === 'assistant/message') {
      const t = tok(ev.data?.message?.content ?? '')
      current.output += t
      current.added += t
      continue
    }
    if (ev.type === 'tool/result') {
      current.added += tok(ev.data?.message?.content ?? ev.data?.content ?? '')
      continue
    }
    if (ev.type === 'user/message') {
      current.added += tok(ev.data?.message?.content ?? ev.data?.content ?? '')
      continue
    }
    if (ev.type === 'compaction/summary') {
      // 真实日志里已经压过一次：重放时按新阈值决定，不预先计入
      continue
    }
    if (ev.type === 'compaction/prune' || ev.type === 'compaction/end') continue
  }
  return steps.filter((s) => s.added > 0 || s.output > 0)
}

function simulate(steps, ratio) {
  const trigger = WINDOW * ratio
  const retain = WINDOW * RETAIN_RATIO
  let history = 0
  let input = 0
  let output = 0
  let compactions = 0
  let compactionInput = 0
  for (const step of steps) {
    const context = history + FIXED
    if (context > trigger) {
      compactions += 1
      compactionInput += context
      // 压缩输出摘要；压缩后保留尾部
      output += SUMMARY_TOKENS
      history = SUMMARY_TOKENS + Math.min(history, retain)
    }
    input += history + FIXED
    history += step.added
    output += step.output
  }
  const inputCny = (input * P.FLASH.cacheRead) / 1e6 + (compactionInput * P.FLASH.cacheRead) / 1e6
  const outputCny = (output * P.FLASH.output) / 1e6
  return { ratio, compactions, input, output, cny: inputCny + outputCny }
}

function pickSessions(prefixes) {
  const files = sessionFiles()
  if (prefixes.length) {
    return files.filter((f) => prefixes.some((p) => f.id.includes(p)))
  }
  // 默认挑比较大的几个（按日志体积近似"长会话"）
  return files
    .map((f) => ({ ...f, size: fs.statSync(f.file).size }))
    .sort((a, b) => b.size - a.size)
    .slice(0, 3)
}

const targets = pickSessions(process.argv.slice(2))
if (!targets.length) {
  console.log('没有找到会话日志')
  process.exit(0)
}

for (const target of targets) {
  const steps = stepStream(loadEvents(target.file))
  if (steps.length < 20) continue
  const totalAdded = steps.reduce((s, x) => s + x.added, 0)
  console.log(`\n== ${target.id} · ${steps.length} 步 · 内容合计 ≈${Math.round(totalAdded / 1000)}K tokens`)
  console.log('  ratio | 压缩次数 |   输入 tokens | 输出 tokens |  折算 ¥')
  let best = null
  for (const ratio of RATIOS) {
    const r = simulate(steps, ratio)
    if (!best || r.cny < best.cny) best = r
    console.log(
      `  ${String(ratio).padEnd(5)} | ${String(r.compactions).padStart(7)} | ${String(Math.round(r.input / 1000))
        .padStart(10)}K | ${String(Math.round(r.output / 1000)).padStart(9)}K | ${r.cny.toFixed(2)}`,
    )
  }
  console.log(`  → 最低成本档位：ratio=${best.ratio}（¥${best.cny.toFixed(2)}）`)
}

