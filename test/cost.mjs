// 成本仪表：价格折算 + 从 projcache 读真实用量。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const P = require('../lib/pricing.cjs')
const C = require('../lib/session-cost.cjs')

const bj = (iso) => new Date(iso)

test('高峰判定：北京时间工作日 9–12 / 14–18，其余空闲', () => {
  assert.equal(P.isPeak(bj('2026-12-11T01:00:00Z')), true) // 09:00 周五
  assert.equal(P.isPeak(bj('2026-12-11T03:59:00Z')), true) // 11:59
  assert.equal(P.isPeak(bj('2026-12-11T04:00:00Z')), false) // 12:00
  assert.equal(P.isPeak(bj('2026-12-11T06:00:00Z')), true) // 14:00
  assert.equal(P.isPeak(bj('2026-12-11T10:00:00Z')), false) // 18:00
  assert.equal(P.isPeak(bj('2026-12-13T02:00:00Z')), false) // 周日
})

test('成本折算：缓存读比未命中便宜 50 倍，输出是未命中的 4 倍', () => {
  const idle = P.costOf(
    { uncachedInputTokens: 1_000_000, cacheReadTokens: 1_000_000, outputTokens: 1_000_000 },
    bj('2026-12-11T14:00:00Z'), // 22:00 北京时间，空闲
  )
  assert.equal(Math.round(idle.inputCny * 1000) / 1000, 1.02)
  assert.equal(Math.round(idle.outputCny * 1000) / 1000, 4)
  assert.equal(idle.cacheHitRate, 0.5)
  assert.equal(idle.peak, false)

  const peak = P.costOf(
    { uncachedInputTokens: 1_000_000, cacheReadTokens: 1_000_000, outputTokens: 1_000_000 },
    bj('2026-12-11T02:00:00Z'), // 10:00 北京时间，高峰
  )
  assert.equal(Math.round(peak.cny * 1000) / 1000, Math.round(idle.cny * 2 * 1000) / 1000)
})

test('读不到账本时返回 null，不编数值', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-cost-'))
  assert.equal(C.readCost('session-does-not-exist', { dir }), null)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('从 projcache 读用量：缓存命中率 / 平均每步上下文', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-cost-home-'))
  const dir = path.join(home, '.dsh', 'storages', 'session_projcache', 'sessions')
  fs.mkdirSync(dir, { recursive: true })
  const id = 'session-abc123'
  fs.writeFileSync(
    path.join(dir, `${id}.json`),
    JSON.stringify({
      record: {
        rows: {
          tokenUsage: { val: { totals: { uncachedInputTokens: 2_000_000, cacheReadTokens: 98_000_000, outputTokens: 1_000_000 } } },
          sessionStats: { val: { turns: 10, steps: 100 } },
          contextBreakdown: { val: { surfaceTokens: 200000, systemTokens: 3400, toolsTokens: 10000, messageTokens: 186600 } },
        },
      },
    }),
    'utf8',
  )
  const cost = C.readCost(id, { home })
  assert.ok(cost)
  assert.equal(cost.steps, 100)
  assert.equal(cost.turns, 10)
  assert.equal(cost.avgContext, 1_000_000)
  assert.equal(Math.round(cost.cacheHitRate * 100), 98)
  assert.ok(cost.cny > 0)
  fs.rmSync(home, { recursive: true, force: true })
})

test('价格表与官方文档一致（空闲时段）', () => {
  assert.deepEqual(
    { cacheRead: P.FLASH.cacheRead, cacheMiss: P.FLASH.cacheMiss, output: P.FLASH.output },
    { cacheRead: 0.02, cacheMiss: 1, output: 4 },
  )
})
