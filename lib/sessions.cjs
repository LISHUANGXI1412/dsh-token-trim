// 按会话的压缩阈值（覆盖 profile 里的全局值）。
//
// 原生 compaction-basic 只支持「按模型」覆盖（modelPolicies），没有按会话的概念。
// 这里存的是「本会话自己想在什么比例上压缩」，由 index-host 在 pre-step 里
// 用 ctx.compaction.compactRegion() 提前触发一次，阈值本身不动 profile 文件。
const { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } = require('node:fs')
const path = require('node:path')

const FILE = 'sessions.json'
const MIN_RATIO = 0.05
const MAX_RATIO = 0.95

function storePath(home) {
  return path.join(home, '.dsh', 'token-trim', FILE)
}

function defaults() {
  return { version: 1, sessions: {}, updatedAt: null }
}

/** 只保留 { [sessionId]: { ratio, retainRatio?, updatedAt, label? } }。 */
function normalizeStore(input) {
  const base = defaults()
  if (!input || typeof input !== 'object' || Array.isArray(input)) return base
  const sessions = {}
  const raw = input.sessions && typeof input.sessions === 'object' ? input.sessions : {}
  for (const [id, value] of Object.entries(raw)) {
    if (typeof id !== 'string' || id === '' || !value || typeof value !== 'object') continue
    const ratio = Number(value.ratio)
    if (!Number.isFinite(ratio) || ratio < MIN_RATIO || ratio > MAX_RATIO) continue
    const entry = { ratio, updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : null }
    const retain = Number(value.retainRatio)
    if (Number.isFinite(retain) && retain >= 0.01 && retain < ratio) entry.retainRatio = retain
    if (typeof value.label === 'string' && value.label !== '') entry.label = value.label.slice(0, 80)
    sessions[id] = entry
  }
  return { version: 1, sessions, updatedAt: typeof input.updatedAt === 'string' ? input.updatedAt : null }
}

function loadStore(file = storePath(require('node:os').homedir())) {
  try {
    return normalizeStore(JSON.parse(readFileSync(file, 'utf8')))
  } catch {
    return defaults()
  }
}

function saveStore(store, file = storePath(require('node:os').homedir())) {
  const dir = path.dirname(file)
  mkdirSync(dir, { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  const next = normalizeStore(store)
  next.updatedAt = new Date().toISOString()
  writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8')
  renameSync(tmp, file)
  return next
}

function setOverride(store, sessionId, ratio, options = {}) {
  if (typeof sessionId !== 'string' || sessionId === '') throw new Error('setOverride: sessionId 必须是非空字符串')
  const next = normalizeStore(store)
  if (ratio === null || ratio === undefined) {
    delete next.sessions[sessionId]
    return next
  }
  const value = Number(ratio)
  if (!Number.isFinite(value) || value < MIN_RATIO || value > MAX_RATIO) {
    throw new Error(`ratio 必须在 ${MIN_RATIO}–${MAX_RATIO} 之间，收到 ${ratio}`)
  }
  const entry = { ratio: value, updatedAt: new Date().toISOString() }
  const retain = Number(options.retainRatio)
  if (Number.isFinite(retain) && retain >= 0.01 && retain < value) entry.retainRatio = retain
  if (typeof options.label === 'string' && options.label !== '') entry.label = options.label.slice(0, 80)
  next.sessions[sessionId] = entry
  return next
}

/** 会话有覆盖就用覆盖；否则回落到全局阈值。 */
function effectiveRatio(store, sessionId, globalRatio) {
  const entry = normalizeStore(store).sessions[sessionId]
  if (entry) return { ratio: entry.ratio, retainRatio: entry.retainRatio, source: 'session' }
  return { ratio: globalRatio, retainRatio: undefined, source: 'global' }
}

function pruneSessions(store, limit = 200) {
  const next = normalizeStore(store)
  const ids = Object.keys(next.sessions)
  if (ids.length <= limit) return next
  const sorted = ids
    .map((id) => [id, next.sessions[id].updatedAt ?? ''])
    .sort((a, b) => String(a[1]).localeCompare(String(b[1])))
  for (const [id] of sorted.slice(0, ids.length - limit)) delete next.sessions[id]
  return next
}

module.exports = {
  FILE,
  MIN_RATIO,
  MAX_RATIO,
  storePath,
  defaults,
  normalizeStore,
  loadStore,
  saveStore,
  setOverride,
  effectiveRatio,
  pruneSessions,
}
