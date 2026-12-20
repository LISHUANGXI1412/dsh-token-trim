// 工作区与归档状态：读宿主自己维护的 ~/.dsh/storages/workspace.json。
//
// 侧栏的「工作区 → 会话」关系就存在这里：
//   global.archivedSessionIds / pinnedSessionIds / workspaceIds
//   tables.workspaces[id] = { title, path, sessionIds }
// 只读、失败开放：文件缺失或损坏时返回 available:false，调用方退回旧的全量列表。

const fs = require('node:fs')
const path = require('node:path')

function bareId(id) {
  return String(id ?? '').trim().replace(/^session-/, '')
}

function fullId(raw) {
  const bare = bareId(raw)
  return bare ? `session-${bare}` : ''
}

function normPath(value) {
  return String(value ?? '').replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase()
}

function baseName(value) {
  const parts = String(value ?? '').split(/[\\/]+/).filter(Boolean)
  return parts[parts.length - 1] ?? ''
}

function defaultFile(home = require('node:os').homedir()) {
  return path.join(home, '.dsh', 'storages', 'workspace.json')
}

function emptyState(target) {
  return { available: false, file: target, archived: new Set(), pinned: new Set(), workspaces: [], archivedHidden: 0 }
}

function idSet(input) {
  const set = new Set()
  for (const raw of Array.isArray(input) ? input : []) {
    const key = bareId(raw)
    if (key) set.add(key)
  }
  return set
}

function readWorkspaceState(file) {
  const target = file || defaultFile()
  let parsed
  try {
    parsed = JSON.parse(fs.readFileSync(target, 'utf8'))
  } catch {
    return emptyState(target)
  }
  if (!parsed || typeof parsed !== 'object') return emptyState(target)
  const g = parsed.global && typeof parsed.global === 'object' ? parsed.global : {}
  const archived = idSet(g.archivedSessionIds)
  const pinned = idSet(g.pinnedSessionIds)
  const table = parsed.tables && parsed.tables.workspaces && typeof parsed.tables.workspaces === 'object' ? parsed.tables.workspaces : {}
  const order = []
  for (const raw of Array.isArray(g.workspaceIds) ? g.workspaceIds : []) {
    const id = String(raw ?? '')
    if (id && table[id] && !order.includes(id)) order.push(id)
  }
  for (const id of Object.keys(table)) if (!order.includes(id)) order.push(id)

  const seen = new Set()
  const workspaces = []
  let archivedHidden = 0
  for (const id of order) {
    const w = table[id] && typeof table[id] === 'object' ? table[id] : {}
    const rawPath = typeof w.path === 'string' ? w.path : ''
    const title = typeof w.title === 'string' && w.title.trim() ? w.title.trim() : baseName(rawPath) || '工作区'
    const sessionIds = []
    const keys = []
    for (const raw of Array.isArray(w.sessionIds) ? w.sessionIds : []) {
      const key = bareId(raw)
      if (!key || seen.has(key)) continue
      seen.add(key)
      keys.push(key)
      sessionIds.push(`session-${key}`)
      if (archived.has(key)) archivedHidden += 1
    }
    workspaces.push({ id: String(id), title, path: rawPath, sessionIds, keys })
  }
  return { available: true, file: target, archived, pinned, workspaces, archivedHidden }
}

module.exports = { bareId, fullId, normPath, defaultFile, readWorkspaceState, emptyState }
