import test from 'node:test'
import assert from 'node:assert/strict'
import { apply, __test, DEFAULT_RULES, name, inject } from '../guidelines-host.js'

const { normalizeConfig } = __test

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
  apply(ctx, {})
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
  apply(ctx, { sectionName: 'custom:rules', sectionOrder: 900, text: '  ## 自定义约定\n- 短一点  ' })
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
  apply(a.ctx, { enabled: false })
  assert.equal(a.calls.registered.length, 0)

  const b = makeCtx()
  apply(b.ctx, { injectMode: 'none' })
  assert.equal(b.calls.registered.length, 0)
  assert.equal(b.ctx.tokenTrimGuidelines.stats.injection, 'none')
})

test('失败开放：全局注册失败时退到 per-agent 注册', () => {
  const { ctx, calls, emit } = makeCtx({ throwGlobal: true })
  assert.doesNotThrow(() => apply(ctx, {}))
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
