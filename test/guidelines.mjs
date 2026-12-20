import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { apply, __test, DEFAULT_RULES, name, inject } from '../guidelines-host.js'

const require = createRequire(import.meta.url)
const Store = require('../lib/guidelines-store.cjs')
const { normalizeConfig } = __test

// 每个用例用独立的临时 store 文件，绝不读写本机真实的 ~/.dsh/token-trim/guidelines.json
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'token-trim-guidelines-'))
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
let seq = 0
const freshFile = () => path.join(tmp, `guidelines-${++seq}.json`)

function makeCtx({ throwGlobal = false } = {}) {
  const handlers = new Map()
  const effects = []
  const calls = { registered: [], disposed: 0 }
  const systemPrompt = {
    section(def) {
      if (throwGlobal) throw new Error('duplicate section')
      calls.registered.push(def)
      return () => { calls.disposed += 1 }
    },
  }
  const ctx = {
    systemPrompt,
    get(key) { return key === 'systemPrompt' ? systemPrompt : undefined },
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, [])
      handlers.get(event).push(fn)
    },
    effect(fn) { effects.push(fn()) },
  }
  const emit = (event, payload) => {
    for (const fn of handlers.get(event) ?? []) fn(payload)
  }
  const dispose = () => {
    while (effects.length) effects.pop()?.()
  }
  return { ctx, calls, emit, dispose }
}

test('宿主入口声明与核心约定文本', () => {
  assert.equal(name, 'dsh-token-trim-guidelines')
  assert.deepEqual(inject, ['systemPrompt'])
  for (const phrase of ['Token 效率约定', '结论先行', '并行', 'grep/glob/offset/limit', 'guard_query', '最小相关测试', '新会话']) {
    assert.ok(DEFAULT_RULES.includes(phrase), `内置约定缺少: ${phrase}`)
  }
})

test('默认注册静态 system prompt section', () => {
  const { ctx, calls, dispose } = makeCtx()
  apply(ctx, { guidelinesFile: freshFile() })
  assert.equal(calls.registered.length, 1)
  const section = calls.registered[0]
  assert.equal(section.name, 'token-trim:guidelines')
  assert.equal(section.order, 10400)
  assert.equal(section.interpolate, false)
  assert.equal(section.text(), DEFAULT_RULES)
  assert.equal(section.text(), section.text(), '静态文本：多次渲染同值，不触发 in-history 更新')
  assert.equal(ctx.tokenTrimGuidelines.stats.injection, 'global')
  assert.equal(ctx.tokenTrimGuidelines.text, DEFAULT_RULES)
  dispose()
  assert.equal(calls.disposed, 1, '卸载时应释放 section')
})

test('配置可覆盖 sectionName / sectionOrder / text', () => {
  const { ctx, calls } = makeCtx()
  apply(ctx, { guidelinesFile: freshFile(), sectionName: 'custom:rules', sectionOrder: 900, text: '  ## 自定义约定\n- 短一点  ' })
  assert.equal(calls.registered.length, 1)
  const section = calls.registered[0]
  assert.equal(section.name, 'custom:rules')
  assert.equal(section.order, 900)
  assert.equal(section.text(), '## 自定义约定\n- 短一点')
  const cfg = normalizeConfig({ sectionOrder: 99999 })
  assert.equal(cfg.sectionOrder, 20000)
  assert.equal(normalizeConfig({ sectionOrder: 'bad' }).sectionOrder, 10400)
  assert.equal(normalizeConfig({ text: '   ' }).text, DEFAULT_RULES)
})

test('enabled:false 或 injectMode:none 不注册任何 section', () => {
  const a = makeCtx()
  apply(a.ctx, { guidelinesFile: freshFile(), enabled: false })
  assert.equal(a.calls.registered.length, 0)

  const b = makeCtx()
  apply(b.ctx, { guidelinesFile: freshFile(), injectMode: 'none' })
  assert.equal(b.calls.registered.length, 0)
  assert.equal(b.ctx.tokenTrimGuidelines.stats.injection, 'none')
})

test('设置页保存的约定：启动即读、运行中保存下一步生效、恢复默认回内置', () => {
  const file = freshFile()
  const custom = '## 自定义约定\n- 先给结论，再给代码。'
  const saved = Store.write(file, custom)
  assert.equal(saved.custom, true)
  assert.equal(saved.text, custom)
  assert.ok(fs.existsSync(file))

  // 新实例启动即读到自定义文本
  const { ctx, calls } = makeCtx()
  apply(ctx, { guidelinesFile: file })
  const section = calls.registered[0]
  assert.equal(section.text(), custom)
  assert.equal(ctx.tokenTrimGuidelines.stats.custom, true)
  assert.equal(ctx.tokenTrimGuidelines.stats.chars, custom.length)

  // 运行中保存 → 下次取文本时发现文件签名变化（无需重启/重注册）
  const next = '## 自定义约定 v2\n- 只保留一行。'
  Store.write(file, next)
  assert.equal(section.text(), next)
  assert.equal(section.text(), next, '未再改动时保持同值（不触发 in-history 更新）')

  // 恢复默认（空文本）→ 回到内置约定，自定义文件被删除
  Store.write(file, '   ')
  assert.equal(section.text(), DEFAULT_RULES)
  assert.equal(fs.existsSync(file), false)
})

test('约定文本校验：过长拒绝、CRLF 归一、默认文本不落盘', () => {
  const file = freshFile()
  assert.throws(() => Store.write(file, 'x'.repeat(Store.MAX_CHARS + 1)), /最多/)
  assert.equal(fs.existsSync(file), false)

  const win = Store.write(file, '## A\r\n- b\r\n')
  assert.equal(win.text, '## A\n- b')
  assert.equal(win.custom, true)

  const back = Store.write(file, DEFAULT_RULES)
  assert.equal(back.custom, false)
  assert.equal(back.text, DEFAULT_RULES)
  assert.equal(fs.existsSync(file), false)
})

test('损坏的自定义文件失败开放：回到内置默认', () => {
  const file = freshFile()
  fs.writeFileSync(file, '{not json', 'utf8')
  assert.equal(Store.read(file).text, DEFAULT_RULES)
  assert.equal(Store.read(file).custom, false)
  const { ctx, calls } = makeCtx()
  apply(ctx, { guidelinesFile: file })
  assert.equal(calls.registered[0].text(), DEFAULT_RULES)
})

test('失败开放：全局注册失败时退到 per-agent 注册', () => {
  const { ctx, calls, emit } = makeCtx({ throwGlobal: true })
  assert.doesNotThrow(() => apply(ctx, { guidelinesFile: freshFile() }))
  assert.equal(calls.registered.length, 0, '全局 section 未注册')
  assert.equal(ctx.tokenTrimGuidelines.stats.injection, 'agent')

  const agentRegistered = []
  const agent = {
    id: 'agent-1',
    ctx: {
      systemPrompt: {
        section(def) {
          agentRegistered.push(def)
          return () => { calls.disposed += 1 }
        },
      },
    },
  }
  emit('agent/created', { agent })
  assert.equal(agentRegistered.length, 1)
  assert.equal(agentRegistered[0].name, 'token-trim:guidelines')
  assert.equal(agentRegistered[0].text(), DEFAULT_RULES)
  emit('agent/disposed', { agent })
  assert.equal(calls.disposed, 1)

  // 没有 systemPrompt 的 agent 不抛错
  assert.doesNotThrow(() => emit('agent/created', { agent: { id: 'agent-2', ctx: {} } }))
  assert.equal(ctx.tokenTrimGuidelines.stats.injection, 'none')
})
