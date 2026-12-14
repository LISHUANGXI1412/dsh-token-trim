// 从 DSH 的 session_projcache 里读一个会话的真实用量，折算成成本指标。
//
// 数据源（宿主自己写的账本，不是估算）：
//   record.rows.tokenUsage.val.totals  { uncachedInputTokens, cacheReadTokens, cacheWriteTokens, outputTokens }
//   record.rows.sessionStats.val       { turns, steps, ... }
//   record.rows.contextBreakdown.val   { surfaceTokens, systemTokens, toolsTokens, messageTokens }
// 这里只做「读 + 折算」，不写任何东西。

const fs = require('node:fs')
const path = require('node:path')
const PC = require('./pricing.cjs')

const CACHE_LIMIT = 64
const cache = new Map() // file -> { mtimeMs, value }

function defaultDir(home = require('node:os').homedir()) {
  return path.join(home, '.dsh', 'storages', 'session_projcache', 'sessions')
}

function candidates(dir, sessionId) {
  const bare = String(sessionId ?? '').replace(/^session-/, '')
  if (!bare) return []
  return [path.join(dir, `session-${bare}.json`), path.join(dir, `${bare}.json`)]
}

function empty() {
  return {
    turns: 0,
    steps: 0,
    tokens: { input: 0, output: 0, cacheRead: 0, uncached: 0, cacheWrite: 0 },
    cny: 0,
    cacheHitRate: null,
    avgContext: null,
    surfaceTokens: null,
    breakpoint: null,
  }
}

function readFile(file) {
  let stat
  try {
    stat = fs.statSync(file)
  } catch {
    return null
  }
  const hit = cache.get(file)
  if (hit && hit.mtimeMs === stat.mtimeMs) return hit.value
  let value = null
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    const rows = parsed?.record?.rows ?? {}
    const totals = rows.tokenUsage?.val?.totals ?? {}
    const stats = rows.sessionStats?.val ?? {}
    const breakdown = rows.contextBreakdown?.val ?? {}
    // 宿主把三块体积放在 breakdown 子对象里（老版本可能平铺）
    const parts = breakdown.breakdown ?? breakdown
    const cost = PC.costOf(totals)
    const steps = Number(stats.steps) || 0
    value = {
      turns: Number(stats.turns) || 0,
      steps,
      tokens: cost.tokens,
      cny: cost.cny,
      peak: cost.peak,
      cacheHitRate: cost.cacheHitRate,
      avgContext: steps > 0 ? Math.round(cost.tokens.input / steps) : null,
      surfaceTokens: Number(breakdown.surfaceTokens) || null,
      breakdown: {
        systemTokens: Number(parts.systemTokens) || 0,
        toolsTokens: Number(parts.toolsTokens) || 0,
        messageTokens: Number(parts.messageTokens) || 0,
      },
    }
  } catch {
    value = null
  }
  cache.set(file, { mtimeMs: stat.mtimeMs, value })
  if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value)
  return value
}

/** @returns {ReturnType<typeof empty>|null} 读不到返回 null（不编数值） */
function readCost(sessionId, options = {}) {
  const dir = options.dir ?? defaultDir(options.home)
  for (const file of candidates(dir, sessionId)) {
    const value = readFile(file)
    if (value) return value
  }
  return null
}

module.exports = { readCost, defaultDir, candidates, empty }
