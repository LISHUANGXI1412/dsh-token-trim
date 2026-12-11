import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const S = require('../lib/sessions.cjs')
const C = require('../lib/session-compact.cjs')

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
