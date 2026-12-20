import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const S = require('../lib/sessions.cjs')
const C = require('../lib/session-compact.cjs')
const WS = require('../lib/session-workspaces.cjs')
const CG = require('../lib/session-gate.cjs')

function msg(seq, text = 'x') {
  return { seq, type: 'user/message', data: { message: { role: 'user', content: [{ type: 'text', text }] } } }
}

function assistant(seq, toolCalls = 0) {
  const content = [{ type: 'text', text: 'a' }]
  for (let i = 0; i < toolCalls; i += 1) content.push({ type: 'tool-call', name: 'pwsh', arguments: '{}' })
  return { seq, type: 'assistant/message', data: { message: { role: 'assistant', content } } }
}

function result(seq) {
  return { seq, type: 'tool/result', data: { callId: 'c', content: [{ type: 'text', text: 'ok' }] } }
}

function makeSession(events) {
  return {
    surface: { nodes: events.map((event) => event.seq) },
    eventAt: (seq) => events.find((event) => event.seq === seq),
  }
}

function measure(pairs) {
  return { totalTokens: pairs.reduce((sum, [, tokens]) => sum + tokens, 0), nodes: pairs.map(([seq, tokens]) => ({ seq, tokens })) }
}

// ---------------- sessions.cjs ----------------

test('store: set / clear / effective ratio', () => {
  let store = S.defaults()
  store = S.setOverride(store, 's1', 0.35)
  assert.equal(S.effectiveRatio(store, 's1', 0.5).ratio, 0.35)
  assert.equal(S.effectiveRatio(store, 's1', 0.5).source, 'session')
  assert.deepEqual(S.effectiveRatio(store, 's2', 0.5), { ratio: 0.5, retainRatio: undefined, source: 'global' })
  store = S.setOverride(store, 's1', null)
  assert.equal(S.effectiveRatio(store, 's1', 0.5).ratio, 0.5)
})

test('store: rejects ratios outside 0.05–0.95 and bad ids', () => {
  assert.throws(() => S.setOverride(S.defaults(), 's1', 0.99), /0.05/)
  assert.throws(() => S.setOverride(S.defaults(), 's1', 0.01), /0.05/)
  assert.throws(() => S.setOverride(S.defaults(), '', 0.4), /sessionId/)
})

test('store: normalize drops garbage and keeps valid retain', () => {
  const store = S.normalizeStore({
    sessions: {
      good: { ratio: 0.4, retainRatio: 0.2, label: 'demo' },
      bad: { ratio: 5 },
      text: { ratio: 0.3, retainRatio: 0.9 },
      broken: null,
    },
  })
  assert.deepEqual(Object.keys(store.sessions), ['good', 'text'])
  assert.equal(store.sessions.good.retainRatio, 0.2)
  assert.equal(store.sessions.text.retainRatio, undefined)
})

test('store: prune keeps the newest entries', () => {
  const store = S.defaults()
  for (let i = 0; i < 5; i += 1) {
    store.sessions[`s${i}`] = { ratio: 0.4, updatedAt: `2026-01-0${i + 1}T00:00:00.000Z` }
  }
  const pruned = S.pruneSessions(store, 3)
  assert.deepEqual(Object.keys(pruned.sessions).sort(), ['s2', 's3', 's4'])
})

// ---------------- session-compact.cjs ----------------

test('pendingToolCalls counts unmatched calls and clamps', () => {
  const session = makeSession([msg(1), assistant(2, 2), result(3), result(4), msg(5)])
  assert.equal(C.pendingToolCalls(session, 3), 2)
  assert.equal(C.pendingToolCalls(session, 4), 1)
  assert.equal(C.pendingToolCalls(session, 6), 0)
})

test('balancedBefore rejects a cut inside a tool pair', () => {
  const session = makeSession([msg(1), assistant(2, 1), result(3), msg(4)])
  assert.equal(C.balancedBefore(session, 2), true)
  assert.equal(C.balancedBefore(session, 3), false)
  assert.equal(C.balancedBefore(session, 4), true)
})

test('pickRange protects the system head and respects retain budget', () => {
  const events = [{ seq: 1, type: 'system/message', data: {} }, msg(2), msg(3), msg(4), msg(5)]
  const session = makeSession(events)
  const m = measure([[1, 100], [2, 100], [3, 100], [4, 100], [5, 100]])
  const range = C.pickRange(session, m, 250)
  // 尾部累计到 300 ≥ 250 时停在 seq 3；压缩 system 之后的 seq 2 一段，保留 3→5
  assert.deepEqual(range, { start: 2, end: 2 })
})

test('pickRange snaps back to a balanced boundary', () => {
  const events = [msg(1), assistant(2, 1), msg(3), result(4), msg(5)]
  const session = makeSession(events)
  const m = measure([[1, 100], [2, 100], [3, 100], [4, 100], [5, 100]])
  const range = C.pickRange(session, m, 150)
  // retain 150 会落在 tool pair（seq2→seq4）内部，必须回退到 seq2 之前，只剩 seq1
  assert.ok(range)
  assert.equal(range.end, 1)
  assert.equal(C.balancedAfter(session, range.end), true)
})

test('pickRange rejects a measurement that does not match the surface', () => {
  const session = makeSession([msg(1), msg(2)])
  assert.equal(C.pickRange(session, measure([[1, 10]]), 0), null)
})

test('plan: below threshold / cooldown / compact', () => {
  const session = makeSession([msg(1), msg(2), msg(3)])
  const m = measure([[1, 100], [2, 100], [3, 100]])
  assert.equal(C.plan({ session, measurement: m, triggerTokens: 1000, retainTokens: 50 }).action, 'none')
  const now = 1_000_000
  assert.equal(C.plan({ session, measurement: m, triggerTokens: 100, retainTokens: 50, cooldownMs: 60_000, lastAt: now - 1000, now }).reason, 'cooldown')
  const ok = C.plan({ session, measurement: m, triggerTokens: 100, retainTokens: 50, now })
  assert.equal(ok.action, 'compact')
  assert.deepEqual(ok.range, { start: 1, end: 2 })
})

// ---------------- session-titles.cjs ----------------

test('titles: read title / first prompt / lastPromptAt from projcache', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-titles-'))
  const id = 'session-aaaa1111-2222-3333-4444-555566667777'
  fs.writeFileSync(
    path.join(dir, `${id}.json`),
    JSON.stringify({
      record: {
        rows: {
          title: { ver: 1, seq: 9, val: '插件开发与发布收尾验证' },
          titleInput: { ver: 3, seq: 9, val: { first: { seq: 1, text: '第一句话\n换行也要压平' } } },
          sessionListMetadata: { ver: 1, seq: 9, val: { blank: false, lastPromptAt: 1796530558760 } },
        },
      },
    }),
    'utf8',
  )
  const T = require('../lib/session-titles.cjs').createTitleResolver({ dir })
  assert.equal(T.labelOf(id), '插件开发与发布收尾验证')
  assert.equal(T.lookup(id).lastPromptAt, 1796530558760)
  // 裸 uuid 也要能命中（缓存目录两种命名都存在）
  assert.equal(T.labelOf(id.replace(/^session-/, '')), '插件开发与发布收尾验证')
})

test('titles: missing cache falls back to null, long first prompt is trimmed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-titles-'))
  const T = require('../lib/session-titles.cjs').createTitleResolver({ dir })
  assert.equal(T.labelOf('session-nope'), null)

  const id = 'session-bbbb1111-2222-3333-4444-555566667777'
  fs.writeFileSync(
    path.join(dir, `${id}.json`),
    JSON.stringify({
      record: {
        rows: {
          title: { val: null },
          titleInput: { val: { first: { text: '很长的一段开场白'.repeat(10) } } },
        },
      },
    }),
    'utf8',
  )
  const label = T.labelOf(id)
  assert.ok(label.endsWith('…'))
  assert.ok(label.length <= 41)
})

test('titles: blank flag and working directory are exposed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-titles-'))
  const id = 'session-cccc1111-2222-3333-4444-555566667777'
  fs.writeFileSync(
    path.join(dir, `${id}.json`),
    JSON.stringify({
      record: {
        rows: {
          title: { val: null },
          sessionListMetadata: { val: { blank: true, lastPromptAt: 123 } },
          workingDirectory: { val: 'E:\\大创工作' },
        },
      },
    }),
    'utf8',
  )
  const T = require('../lib/session-titles.cjs').createTitleResolver({ dir })
  const meta = T.lookup(id)
  assert.equal(meta.blank, true)
  assert.equal(meta.cwd, 'E:\\大创工作')
  assert.equal(meta.lastPromptAt, 123)
  assert.equal(T.lookup('session-missing').blank, false)
  assert.equal(T.lookup('session-missing').cwd, null)
})

// ---------------- session-workspaces.cjs ----------------

test('workspaces: parse archived / pinned / ordered groups, dedupe, fail-open', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-ws-'))
  const file = path.join(dir, 'workspace.json')
  assert.equal(WS.readWorkspaceState(file).available, false)
  fs.writeFileSync(file, '{ broken', 'utf8')
  assert.equal(WS.readWorkspaceState(file).available, false)

  fs.writeFileSync(
    file,
    JSON.stringify({
      global: {
        workspaceIds: ['w1'],
        archivedSessionIds: ['session-a2', 'b9'],
        pinnedSessionIds: ['session-p1'],
      },
      tables: {
        workspaces: {
          w1: { path: 'E:\\甲', title: '工作区甲', sessionIds: ['session-a1', 'session-a2'] },
          w2: { path: 'E:\\乙\\', sessionIds: ['session-b1', 'session-a1'] },
          w3: { title: '空标题', sessionIds: [] },
        },
      },
    }),
    'utf8',
  )
  const state = WS.readWorkspaceState(file)
  assert.equal(state.available, true)
  assert.deepEqual([...state.archived].sort(), ['a2', 'b9'])
  assert.deepEqual([...state.pinned], ['p1'])
  // workspaceIds 顺序优先，剩下的表项补在后面
  assert.deepEqual(state.workspaces.map((w) => w.id), ['w1', 'w2', 'w3'])
  assert.equal(state.workspaces[0].title, '工作区甲')
  assert.equal(state.workspaces[1].title, '乙')
  assert.equal(state.workspaces[2].title, '空标题')
  // a1 同时出现在 w1 和 w2：只归第一个工作区
  const all = state.workspaces.flatMap((w) => w.sessionIds)
  assert.equal(all.filter((id) => id === 'session-a1').length, 1)
  assert.equal(state.archivedHidden, 1)
})

// ---------------- session-gate.cjs: workspace-grouped session list ----------------

function writeProjcache(cacheDir, bare, rows) {
  fs.mkdirSync(cacheDir, { recursive: true })
  fs.writeFileSync(path.join(cacheDir, `${bare}.json`), JSON.stringify({ record: { rows } }), 'utf8')
}

test('gate: lists all unarchived sessions grouped by workspace, hides archived and orphans', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-gate-'))
  const dsh = path.join(home, '.dsh')
  const storages = path.join(dsh, 'storages')
  const cache = path.join(storages, 'session_projcache', 'sessions')
  fs.mkdirSync(path.join(dsh, 'token-trim'), { recursive: true })
  fs.mkdirSync(storages, { recursive: true })
  fs.writeFileSync(
    path.join(storages, 'workspace.json'),
    JSON.stringify({
      global: {
        defaultWorkspaceId: 'w1',
        workspaceIds: ['w1', 'w2'],
        archivedSessionIds: ['session-s3', 'session-s9'],
        pinnedSessionIds: ['session-s1'],
      },
      tables: {
        workspaces: {
          w1: { path: 'E:\\甲', title: '工作区甲', sessionIds: ['session-s1', 'session-s2', 'session-s3'] },
          w2: { path: 'E:\\乙', title: '工作区乙', sessionIds: ['session-s4'] },
        },
      },
    }),
    'utf8',
  )
  writeProjcache(cache, 'session-s1', {
    title: { val: '甲一' },
    sessionListMetadata: { val: { blank: false, lastPromptAt: 100 } },
    workingDirectory: { val: 'E:\\甲' },
  })
  writeProjcache(cache, 'session-s2', {
    title: { val: null },
    titleInput: { val: { first: { text: '第一句' } } },
    sessionListMetadata: { val: { blank: true, lastPromptAt: 200 } },
    workingDirectory: { val: 'E:\\甲' },
  })
  writeProjcache(cache, 'session-s3', {
    title: { val: '已归档' },
    sessionListMetadata: { val: { blank: false, lastPromptAt: 900 } },
  })
  writeProjcache(cache, 'session-s4', {
    title: { val: '乙一' },
    sessionListMetadata: { val: { blank: false, lastPromptAt: 300 } },
    workingDirectory: { val: 'E:\\乙' },
  })
  writeProjcache(cache, 'session-live5', {
    title: { val: '在线新会话' },
    sessionListMetadata: { val: { blank: false, lastPromptAt: 400 } },
    workingDirectory: { val: 'E:\\乙' },
  })
  writeProjcache(cache, 'session-live6', {
    title: { val: '无归属在线' },
    sessionListMetadata: { val: { blank: false, lastPromptAt: 500 } },
    workingDirectory: { val: 'E:\\别处' },
  })
  writeProjcache(cache, 'session-old7', {
    title: { val: '孤儿' },
    sessionListMetadata: { val: { blank: false, lastPromptAt: 800 } },
  })
  fs.writeFileSync(
    path.join(dsh, 'token-trim', 'sessions.json'),
    JSON.stringify({
      version: 1,
      sessions: {
        'session-s2': { ratio: 0.3, updatedAt: '2026-01-01T00:00:00.000Z' },
        'session-old7': { ratio: 0.4, updatedAt: '2026-01-01T00:00:00.000Z' },
      },
    }),
    'utf8',
  )

  const gate = CG.createSessionGate(null, { home })
  gate.attach({ session: { id: 'session-s4' } })
  gate.attach({ session: { id: 'session-live5' } })
  gate.attach({ session: { id: 'session-live6' } })
  // 已归档但还挂着的会话也不能出现在列表里
  gate.attach({ session: { id: 'session-s3' } })

  const listed = gate.listGroups()
  assert.equal(listed.grouped, true)
  assert.equal(listed.archivedHidden, 1)
  assert.deepEqual(listed.groups.map((g) => g.id), ['w1', 'w2', ''])
  assert.deepEqual(listed.groups[0].sessions.map((row) => row.sessionId), ['session-s2', 'session-s1'])
  assert.equal(listed.groups[0].title, '工作区甲')
  assert.equal(listed.groups[0].sessions[0].source, 'session')
  assert.equal(listed.groups[0].sessions[0].ratio, 0.3)
  assert.equal(listed.groups[0].sessions[0].blank, true)
  assert.equal(listed.groups[0].sessions[1].source, 'global')
  // 在线会话排在同组非在线会话前面；workdir 落在 E:\乙 的在线新会话归到 w2
  assert.deepEqual(listed.groups[1].sessions.map((row) => row.sessionId), ['session-live5', 'session-s4'])
  assert.equal(listed.groups[1].sessions[0].live, true)
  assert.equal(listed.groups[2].ungrouped, true)
  assert.deepEqual(listed.groups[2].sessions.map((row) => row.sessionId), ['session-live6'])

  const flat = listed.sessions.map((row) => row.sessionId).sort()
  assert.deepEqual(flat, ['session-live5', 'session-live6', 'session-s1', 'session-s2', 'session-s4'])
  assert.deepEqual(gate.list().map((row) => row.sessionId).sort(), flat)
})

test('gate: without workspace.json falls back to live + overridden sessions', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-gate-fallback-'))
  fs.mkdirSync(path.join(home, '.dsh', 'token-trim'), { recursive: true })
  fs.writeFileSync(
    path.join(home, '.dsh', 'token-trim', 'sessions.json'),
    JSON.stringify({ version: 1, sessions: { 'session-x': { ratio: 0.35, updatedAt: '2026-01-01T00:00:00.000Z' } } }),
    'utf8',
  )
  const gate = CG.createSessionGate(null, { home })
  gate.attach({ session: { id: 'session-y' } })
  const listed = gate.listGroups()
  assert.equal(listed.grouped, false)
  assert.equal(listed.archivedHidden, 0)
  assert.deepEqual(listed.sessions.map((row) => row.sessionId), ['session-y', 'session-x'])
  assert.equal(listed.groups.length, 1)
  assert.equal(listed.groups[0].ungrouped, true)
})
