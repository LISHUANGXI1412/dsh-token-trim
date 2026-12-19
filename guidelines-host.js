// guidelines-host — Token 效率约定（Host 插件，零依赖）
//
// 往 system prompt 里放一段静态的行为约定，用"改行为"省 token：
//   - 输出 4 元/M，是缓存命中的 200 倍、未命中的 4 倍 → 少写（不复述代码/不贴整文件/不写长总结）
//   - 每轮重发整段上下文，缓存命中量占账单 36~41% → 少来回（并行批量调用、减少试探）
//   - 未命中输入 1 元/M → 少整读/少重跑（grep/offset/guard_query、最小验证、不重复跑）
//
// 原则：
//   1. 文本静态：section 用 interpolate:false、text() 返回常量，不随步数/时间变化，
//      不会触发 in-history 的 system 更新（那会重发并打断前缀缓存）。
//   2. 失败开放：全局 section 注册被拒（如重名）时退到 per-agent 注册（同 index-host），
//      任何异常都不阻断会话。
//   3. 可关可换：enabled:false 或 injectMode:'none' 不注册；text 可整段替换内置约定。
export const name = 'dsh-token-trim-guidelines'

export const inject = ['systemPrompt']

export const DEFAULT_RULES = [
  '## Token 效率约定',
  '- 结论先行；不复述代码、不贴整文件、不复述已读内容；改动只给摘要和验证结果。',
  '- 独立工具调用尽量一次并行发出，合并命令；不做无意义的多轮试探。',
  '- 读文件优先 grep/glob/offset/limit 或 guard_query，不整读大文件；写文件优先局部编辑，批量生成交给脚本。',
  '- 只做任务要求的验证，跑最小相关测试，不重复跑同一验证；报错先定位再改。',
  '- 不主动写额外文档、长报告或背景解释，除非用户明确要求。',
  '- 长任务步数较多时提醒用户分阶段或开新会话。',
].join('\n')

const DEFAULTS = {
  enabled: true,
  injectMode: 'section',
  sectionName: 'token-trim:guidelines',
  // 在部署人设后缀（10200）之后、上下文索引（10500）之前
  sectionOrder: 10400,
  text: DEFAULT_RULES,
}

function pickInt(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.floor(n)))
}

function normalizeConfig(config = {}) {
  const cfg = config && typeof config === 'object' ? config : {}
  const custom = typeof cfg.text === 'string' ? cfg.text.trim() : ''
  return {
    enabled: cfg.enabled !== false,
    injectMode: cfg.injectMode === 'none' ? 'none' : 'section',
    sectionName: typeof cfg.sectionName === 'string' && cfg.sectionName ? cfg.sectionName : DEFAULTS.sectionName,
    sectionOrder: pickInt(cfg.sectionOrder, DEFAULTS.sectionOrder, -10000, 20000),
    text: custom || DEFAULTS.text,
  }
}

// 防御式取值：正常组合里 inject 已保证 systemPrompt 存在，这里只兜宿主未注入的异常态
function resolveSystemPrompt(ctx) {
  try {
    if (typeof ctx?.get === 'function') {
      const viaGet = ctx.get('systemPrompt')
      if (viaGet) return viaGet
    }
  } catch {}
  try {
    return ctx?.systemPrompt ?? null
  } catch {
    return null
  }
}

export function apply(ctx, config = {}) {
  const cfg = normalizeConfig(config)
  if (!cfg.enabled) return

  const sections = new Map()
  const state = { injection: 'none' }

  const on = (event, handler) => {
    try {
      if (typeof ctx?.on === 'function') ctx.on(event, handler)
    } catch {}
  }

  const installInjection = () => {
    if (cfg.injectMode === 'none') {
      state.injection = 'none'
      return
    }
    const section = {
      name: cfg.sectionName,
      order: cfg.sectionOrder,
      interpolate: false,
      text: () => cfg.text,
    }
    const systemPrompt = resolveSystemPrompt(ctx)
    if (systemPrompt && typeof systemPrompt.section === 'function') {
      try {
        sections.set('global', systemPrompt.section(section))
        state.injection = 'global'
        return
      } catch {
        // 注册失败（例如重名）→ 落到 per-agent 路径
      }
    }
    state.injection = 'agent'
    // 退化：全局 section 注册失败时，挂到每个 agent 的 scope 上（dsh-memory-local 的写法）
    on('agent/created', (payload) => {
      try {
        const agent = payload?.agent
        if (!agent?.id) return
        const scoped = agent.ctx?.systemPrompt ?? agent.ctx?.get?.('systemPrompt')
        if (!scoped || typeof scoped.section !== 'function') {
          state.injection = 'none'
          return
        }
        sections.set(agent.id, scoped.section(section))
      } catch {
        state.injection = 'none'
      }
    })
    on('agent/disposed', (payload) => {
      try {
        sections.get(payload?.agent?.id)?.()
        sections.delete(payload?.agent?.id)
      } catch {}
    })
  }

  installInjection()

  // 插件卸载/作用域销毁时释放所有 section（全局注册与 agent 作用域注册都覆盖）
  try {
    if (typeof ctx?.effect === 'function') {
      ctx.effect(() => () => {
        for (const dispose of sections.values()) {
          try {
            dispose?.()
          } catch {}
        }
        sections.clear()
      })
    }
  } catch {}

  const api = {
    get text() {
      return cfg.text
    },
    get stats() {
      return { injection: state.injection, chars: cfg.text.length }
    },
  }
  try {
    ctx.tokenTrimGuidelines = api
  } catch {
    try {
      Object.defineProperty(ctx, 'tokenTrimGuidelines', { configurable: true, value: api })
    } catch {}
  }
}

// 供测试直接引用（测试用假的 ctx 驱动 apply）
export const __test = { normalizeConfig, DEFAULTS, DEFAULT_RULES }
