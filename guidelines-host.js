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
//   4. 设置页可编辑：文本存 ~/.dsh/token-trim/guidelines.json（lib/guidelines-store.cjs），
//      签名（mtime+size）变化时才重读 → 平时仍是静态文本，保存后下一步生效、无需重启。
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const Store = require('./lib/guidelines-store.cjs')

export const name = 'dsh-token-trim-guidelines'

export const inject = ['systemPrompt']

export const DEFAULT_RULES = Store.DEFAULT_RULES

const DEFAULTS = {
  enabled: true,
  injectMode: 'section',
  sectionName: 'token-trim:guidelines',
  // 在部署人设后缀（10200）之后、上下文索引（10500）之前
  sectionOrder: 10400,
  text: DEFAULT_RULES,
  guidelinesFile: '',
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
    guidelinesFile: typeof cfg.guidelinesFile === 'string' && cfg.guidelinesFile.trim() ? cfg.guidelinesFile.trim() : '',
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

  // 约定文本：设置页保存的自定义（store 文件）优先，其次 cordis 配置里的 text，最后内置默认。
  const storeFile = cfg.guidelinesFile || undefined
  const initial = Store.read(storeFile)
  let currentText = initial.custom ? initial.text : cfg.text
  let fileSig = Store.signature(storeFile)
  const text = () => {
    const nextSig = Store.signature(storeFile)
    if (nextSig !== fileSig) {
      fileSig = nextSig
      const saved = Store.read(storeFile)
      currentText = saved.custom ? saved.text : cfg.text
    }
    return currentText
  }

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
      text,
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
      return text()
    },
    get stats() {
      return { injection: state.injection, chars: text().length, custom: Store.read(storeFile).custom }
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
