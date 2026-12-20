// 会话标题读取：宿主把每个会话的展示信息缓存在
//   ~/.dsh/storages/session_projcache/sessions/<sessionId>.json
// 的 record.rows.title / sessionListMetadata / titleInput 里。
//
// 为什么读缓存文件而不是问宿主：profile 级插件拿不到会话列表服务（那在 preset 隔离组里，
// 与 compaction 同款限制）；而这份缓存恰好就是侧栏标题的数据源，只读、无副作用。
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')

const CACHE_LIMIT = 400
const FIRST_PROMPT_CHARS = 40

function defaultDir(home = os.homedir()) {
  return path.join(home, '.dsh', 'storages', 'session_projcache', 'sessions')
}

// 缓存目录里两种命名都存在：session-<uuid>.json 与 <uuid>.json。
function candidates(dir, sessionId) {
  const raw = String(sessionId ?? '').trim()
  if (!raw) return []
  const bare = raw.replace(/^session-/, '')
  const list = [path.join(dir, `session-${bare}.json`)]
  if (bare !== raw) list.push(path.join(dir, `${bare}.json`))
  else list.push(path.join(dir, `session-${raw}.json`))
  return list
}

function squash(text) {
  return String(text).replace(/\s+/g, ' ').trim()
}

function createTitleResolver(config = {}) {
  const dir = config.dir ?? defaultDir(config.home ?? os.homedir())
  const cache = new Map() // file -> { mtimeMs, title, firstPrompt, lastPromptAt }

  function readFile(file) {
    let stat
    try {
      stat = fs.statSync(file)
    } catch {
      return null
    }
    const hit = cache.get(file)
    if (hit && hit.mtimeMs === stat.mtimeMs) return hit
    let record = { mtimeMs: stat.mtimeMs, title: null, firstPrompt: null, lastPromptAt: null, blank: false, cwd: null }
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
      const rows = parsed?.record?.rows ?? {}
      const title = rows.title?.val
      if (typeof title === 'string' && title.trim()) record.title = title.trim()
      const first = rows.titleInput?.val?.first?.text
      if (typeof first === 'string' && first.trim()) record.firstPrompt = squash(first)
      const lastPromptAt = rows.sessionListMetadata?.val?.lastPromptAt
      if (Number.isFinite(lastPromptAt)) record.lastPromptAt = lastPromptAt
      if (rows.sessionListMetadata?.val?.blank === true) record.blank = true
      const cwd = rows.workingDirectory?.val
      if (typeof cwd === 'string' && cwd.trim()) record.cwd = cwd.trim()
    } catch {
      // 缓存文件可能正在被宿主重写：当作没有标题，不抛。
    }
    cache.set(file, record)
    if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value)
    return record
  }

  /** 返回 { title, firstPrompt, lastPromptAt, blank, cwd }；没有缓存时 title 为 null。 */
  function lookup(sessionId) {
    for (const file of candidates(dir, sessionId)) {
      const record = readFile(file)
      if (record) return record
    }
    return { title: null, firstPrompt: null, lastPromptAt: null, blank: false, cwd: null }
  }

  /** 面板/工具里显示用的一行名字：标题 → 首句 → null（调用方退回会话 id）。 */
  function labelOf(sessionId) {
    const record = lookup(sessionId)
    if (record.title) return record.title
    if (record.firstPrompt) {
      const text = record.firstPrompt
      return text.length > FIRST_PROMPT_CHARS ? `${text.slice(0, FIRST_PROMPT_CHARS)}…` : text
    }
    return null
  }

  return { lookup, labelOf, dir }
}

module.exports = { createTitleResolver, defaultDir, candidates, CACHE_LIMIT }
