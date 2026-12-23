// context-index — 压缩安全的上下文索引（Host 插件，零依赖）
//
// 目标：压缩（compaction）把历史换成摘要后，模型仍能"看见"指针——
//   最近的 artifact（token-trim 落盘的全文）和最近触碰过的路径。
//
// 更新节奏（2026-11-14 修正；2026-12-23 改为按会话隔离）：
//   deepseek-flash 的 systemPromptUpdate 是 "in-history"：system prompt 每变一次就
//   append 一条新的 system 消息进历史，之后每个请求都要重发。因此必须同时满足：
//     1) 会话内稳定：同一会话里索引文本只在"会话开始 / 该会话自己的压缩之后"变化，
//        不随步数、工具执行变化（同值 → 投影零事件）；
//     2) 会话间隔离：每个会话一份自己的 state（text/compactions/paths…），section 挂在
//        agent 自己的 systemPrompt 上（同 dsh-memory-local 的写法）。旧实现用全局单例
//        state + 全局 section，任何会话 session/created 的 rebuild 都会改写**所有活跃会话**
//        的系统提示，导致整份快照重发。
//   触发点：
//     - 会话开始（session/created / agent/created 首次装配）→ reason 'start'
//     - 该会话自己的压缩总结之后（session/event 里的 compaction/*）→ reason 'compaction'
//     - 显式入口 ctx.contextIndex.rebuild('manual')
//   text() 返回该会话当前状态字符串；重建后字符串没变就丢掉（同值 → 投影零事件）。
//   渲染头不带 step（A2）——step 每步都变，会让"同值"保护失效；step 只进审计。
//
// 其余原则：
//   1. 失败开放：任何异常都返回上一次的索引或空串，绝不阻断 agent / 工具。
//   2. 硬上限：≤1,000 token（字符口径估算，见 lib/tokens.cjs），超了先裁最不常用的路径。
//   3. 只记路径不记内容；命中脱敏规则的路径整条丢弃；非工作区的用户目录只留尾部两段。
//   4. 审计：每次真正改变内容的重建写一行 ~/.dsh/token-trim/index-manifest.jsonl。
import { appendFile, mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const S = require('./lib/index/sources.cjs')
const R = require('./lib/index/render.cjs')
const E = require('./lib/index/events.cjs')

const DEFAULTS = {
  enabled: true,
  // 'section' = 给每个 agent 的 system prompt 挂一个 section；'none' = 只记账不注入，用来观察成本。
  injectMode: 'section',
  sectionName: 'index:index-page',
  // 必须 > DEPLOYMENT_PERSONA_SUFFIX(10200)，才是最后一个 section（A1：上界不能夹掉它）
  sectionOrder: 10500,
  maxTokens: 1000,
  pathLimit: 40,
  artifactLimit: 20,
  targetChars: 48,
  manifestLines: 500,
  maxTrackedPaths: 300,
  trimManifest: path.join(homedir(), '.dsh', 'token-trim', 'manifest.jsonl'),
  // 索引里“原文在哪”的提示必须指向真实落盘目录（0.1.0 起从 token-guard 改名到 token-trim）
  artifactDir: path.join(homedir(), '.dsh', 'token-trim', 'artifacts'),
  auditManifest: path.join(homedir(), '.dsh', 'token-trim', 'index-manifest.jsonl'),
}

function pickInt(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.floor(n)))
}

function normalizeConfig(config = {}) {
  const cfg = config && typeof config === 'object' ? config : {}
  const cwd = typeof cfg.cwd === 'string' && cfg.cwd ? cfg.cwd : process.cwd()
  return {
    enabled: cfg.enabled !== false,
    injectMode: cfg.injectMode === 'none' ? 'none' : 'section',
    sectionName: typeof cfg.sectionName === 'string' && cfg.sectionName ? cfg.sectionName : DEFAULTS.sectionName,
    sectionOrder: pickInt(cfg.sectionOrder, DEFAULTS.sectionOrder, -10000, 20000),
    maxTokens: pickInt(cfg.maxTokens, DEFAULTS.maxTokens, 120, 100000),
    pathLimit: pickInt(cfg.pathLimit, DEFAULTS.pathLimit, 1, 200),
    artifactLimit: pickInt(cfg.artifactLimit, DEFAULTS.artifactLimit, 1, 100),
    targetChars: pickInt(cfg.targetChars, DEFAULTS.targetChars, 12, 120),
    manifestLines: pickInt(cfg.manifestLines, DEFAULTS.manifestLines, 1, 2000),
    maxTrackedPaths: pickInt(cfg.maxTrackedPaths, DEFAULTS.maxTrackedPaths, 40, 2000),
    trimManifest: path.resolve(String(cfg.trimManifest ?? cfg.tokenGuardManifest ?? DEFAULTS.trimManifest)),
    artifactDir: path.resolve(String(cfg.artifactDir ?? DEFAULTS.artifactDir)),
    auditManifest: path.resolve(String(cfg.auditManifest ?? DEFAULTS.auditManifest)),
    cwd,
    // 工作区根：工作区内的路径原样显示；工作区外 + 用户目录降级（B2）
    workspaceRoot: typeof cfg.workspaceRoot === 'string' && cfg.workspaceRoot ? cfg.workspaceRoot : cwd,
  }
}

export const name = 'dsh-token-trim-index'
// 注意：不再 inject 'systemPrompt'——section 挂在每个 agent 自己的 systemPrompt 上
// （agent.ctx.systemPrompt / agent.ctx.get('systemPrompt')），与 dsh-memory-local 相同；
// 宿主没有该 scoped 服务时本插件只是不注入（fail-open），不影响工具与 agent。
export const inject = ['tools']

export function apply(ctx, config = {}) {
  const cfg = normalizeConfig(config)
  if (!cfg.enabled) return

  // 每个会话一份 state；agent 与 session 一一对应（子 agent 也有自己的会话）
  const states = new Map() // sessionId -> state
  const agentSessions = new Map() // agentId -> sessionId
  const sectionDisposers = new Map() // agentId -> dispose

  const stats = { rebuilds: 0, unchanged: 0, audits: 0, recordedPaths: 0 }
  let artifactCache = { key: null, value: [] }
  let auditChain = Promise.resolve()

  const on = (event, handler) => {
    try {
      if (typeof ctx?.on === 'function') ctx.on(event, handler)
    } catch {}
  }

  const resolveSessionId = (session) => {
    try {
      return typeof session?.id === 'string' ? session.id : ''
    } catch {
      return ''
    }
  }

  const sessionIdOfAgent = (agent) => {
    try {
      if (!agent) return ''
      const direct = agent.session?.id
      if (typeof direct === 'string' && direct) return direct
      if (typeof agent.id === 'string' && agent.id) return agentSessions.get(agent.id) || ''
      return ''
    } catch {
      return ''
    }
  }

  const createState = (sessionId) => ({
    sessionId,
    text: '', // 本会话当前对外文本；只在重建后改变，且"同值不更新"
    step: 0,
    compactions: 0,
    reason: '',
    rebuiltAt: 0,
    // 实际走了哪条注入路径：'agent' | 'none'（写进审计，便于诊断）
    injection: 'agent',
    paths: [], // 本会话触碰过的路径（最近使用在前）；不跨会话共享
    pathKeys: new Map(),
    seenCompactions: new Set(),
    startedCompactions: new Set(),
    seenSummaries: new Set(),
    sawSessionEvent: false,
  })

  const stateFor = (sessionId) => {
    let st = states.get(sessionId)
    if (!st) {
      st = createState(sessionId)
      states.set(sessionId, st)
    }
    return st
  }

  // ---- 数据来源 1：路径（只更新内存，不重建文本） -------------------------

  const touchPath = (st, raw) => {
    try {
      const abs = S.normalizePath(raw, { cwd: cfg.cwd, workspaceRoot: cfg.workspaceRoot })
      if (!abs) return
      const key = abs.toLowerCase()
      const existing = st.pathKeys.get(key)
      if (existing === 0) return // 已在最前
      if (existing !== undefined) st.paths.splice(existing, 1)
      st.paths.unshift(abs)
      if (st.paths.length > cfg.maxTrackedPaths) st.paths.length = cfg.maxTrackedPaths
      st.pathKeys.clear()
      for (let i = 0; i < st.paths.length; i += 1) st.pathKeys.set(st.paths[i].toLowerCase(), i)
      stats.recordedPaths += 1
    } catch {}
  }

  const recordPaths = (st, values) => {
    try {
      if (!Array.isArray(values)) return
      for (const value of values) touchPath(st, value)
    } catch {}
  }

  // ---- 数据来源 2：token-trim artifact（全局清单，只读；各会话按需取尾部） ----

  const readArtifacts = () => {
    try {
      const read = S.readManifestTail(cfg.trimManifest, cfg.manifestLines)
      const key = `${read.size}:${read.mtimeMs}`
      if (key === artifactCache.key) return artifactCache.value
      // 不在这里截断：让 render 知道总条数，才能写出 "(+N more)"
      const value = S.summarizeArtifacts(read.records)
      artifactCache = { key, value }
      return value
    } catch {
      return []
    }
  }

  // ---- 审计 ---------------------------------------------------------------

  const scheduleAudit = (entry) => {
    stats.audits += 1
    auditChain = auditChain
      .then(async () => {
        await mkdir(path.dirname(cfg.auditManifest), { recursive: true })
        await appendFile(cfg.auditManifest, `${JSON.stringify({ ts: Date.now(), ...entry })}\n`, 'utf8')
      })
      .catch(() => {})
  }

  // ---- 重建（唯一入口；只重建指定会话，绝不影响其它会话） ------------------

  const rebuild = (sessionId, reason = 'manual') => {
    try {
      const st = states.get(sessionId)
      if (!st) return ''
      const artifacts = readArtifacts()
      const built = R.buildIndex({ paths: st.paths.slice(), artifacts, step: st.step, compactions: st.compactions, limits: cfg })
      const text = built.text || ''
      stats.rebuilds += 1
      // 关键：字符串没变就丢掉（同值 → 不产生新的 system 消息）
      if (text === st.text) {
        stats.unchanged += 1
        return st.text
      }
      st.text = text
      st.reason = reason
      st.rebuiltAt = Date.now()
      scheduleAudit({
        reason,
        session: sessionId,
        step: st.step,
        chars: built.chars,
        estTokens: built.estTokens,
        paths: built.pathLines,
        artifacts: built.artifactLines,
        injection: st.injection,
      })
      return st.text
    } catch {
      return states.get(sessionId)?.text || '' // 失败开放：保持上一次
    }
  }

  // ---- 注入：每个 agent 挂到自己的 systemPrompt（per-agent 隔离） -----------

  const attachSection = (agent, sessionId) => {
    try {
      try {
        sectionDisposers.get(agent.id)?.()
      } catch {}
      sectionDisposers.delete(agent.id)
      const st = stateFor(sessionId)
      if (cfg.injectMode === 'none') {
        st.injection = 'none'
        return
      }
      const scoped = agent.ctx?.systemPrompt ?? agent.ctx?.get?.('systemPrompt')
      if (!scoped || typeof scoped.section !== 'function') {
        st.injection = 'none'
        return
      }
      const dispose = scoped.section({
        name: cfg.sectionName,
        order: cfg.sectionOrder,
        interpolate: false,
        // 只读本会话自己的 state：别的会话 rebuild 不会改变这里的返回值
        text: () => states.get(sessionId)?.text || '',
      })
      sectionDisposers.set(agent.id, dispose)
      st.injection = 'agent'
    } catch {
      const st = states.get(sessionId)
      if (st) st.injection = 'none'
    }
  }

  // ---- 压缩事件 → 计数 + 重建（只作用于事件所属会话） ----------------------

  const noteCompaction = (sessionId, event) => {
    try {
      const st = states.get(sessionId)
      if (!st) return
      const type = E.eventType(event)
      const key = E.compactionKey(event) || `type:${type}`
      if (type === 'compaction/start') {
        st.startedCompactions.add(key)
        return
      }
      if (type === 'compaction/end') {
        // 正常路径在 summary 就计过数；只有"有 start 没有 summary"时才补记
        if (st.seenCompactions.has(key) || !st.startedCompactions.has(key)) return
      }
      if (st.seenCompactions.has(key)) return
      st.seenCompactions.add(key)
      st.compactions += 1
      rebuild(sessionId, 'compaction')
      // 去重集合不无限增长
      if (st.seenCompactions.size > 500) st.seenCompactions.delete(st.seenCompactions.values().next().value)
      if (st.startedCompactions.size > 500) st.startedCompactions.delete(st.startedCompactions.values().next().value)
    } catch {}
  }

  // ---- 事件接线 -----------------------------------------------------------

  // 会话开始：只初始化/重建这一个会话的索引（内容为空时 rebuild 是 no-op，不写审计）
  on('session/created', (session) => {
    try {
      const sessionId = resolveSessionId(session)
      if (!sessionId) return
      stateFor(sessionId)
      rebuild(sessionId, 'start')
    } catch {}
  })

  // 会话离开 store：释放该会话的 state（重开/恢复时会重新走 session/created）
  on('session/disposed', (session) => {
    try {
      const sessionId = resolveSessionId(session)
      if (sessionId) states.delete(sessionId)
    } catch {}
  })

  on('agent/created', (payload) => {
    try {
      const agent = payload?.agent
      if (!agent?.id) return
      const sessionId = resolveSessionId(agent.session) || agent.id
      agentSessions.set(agent.id, sessionId)
      const st = stateFor(sessionId)
      attachSection(agent, sessionId)
      // 首次装配时就要有索引（session/created 没赶上时在这里补）
      if (!st.text) rebuild(sessionId, 'start')
    } catch {}
  })

  on('agent/disposed', (payload) => {
    try {
      const agent = payload?.agent
      if (!agent?.id) return
      sectionDisposers.get(agent.id)?.()
      sectionDisposers.delete(agent.id)
      agentSessions.delete(agent.id)
    } catch {}
  })

  // 路径记录：只记到执行该工具的会话；绝不重建文本
  on('tools/post-execute', async (exec, result, next) => {
    try {
      const sessionId = sessionIdOfAgent(exec?.agent) || (typeof exec?.sessionId === 'string' ? exec.sessionId : '')
      if (sessionId) {
        const st = stateFor(sessionId)
        const toolName = exec?.name ?? exec?.tool?.name
        const found = S.extractPaths(toolName, exec?.arguments)
        if (found.length) recordPaths(st, found)
      }
    } catch {}
    return next()
  })

  on('agent/pre-step', (payload, next) => {
    try {
      const sessionId = sessionIdOfAgent(payload?.agent)
      if (sessionId) {
        const st = stateFor(sessionId)
        const step = Number(payload?.step)
        if (Number.isFinite(step)) st.step = Math.max(st.step, step)
        // 退化路径：拿不到 session/event 时，从进入本步的消息里识别压缩总结
        if (!st.sawSessionEvent) {
          const key = E.detectSummaryText(payload?.messages)
          if (key && !st.seenSummaries.has(key)) {
            st.seenSummaries.add(key)
            st.compactions += 1
            rebuild(sessionId, 'compaction')
          }
        }
      }
    } catch {}
    return next()
  })

  // 主路径：session/event 的压缩事件（真实日志里是 compaction/start|summary|end）
  // 真实签名为 (session, event)；兼容一参签名（只有 event）→ 仅当只有一个会话时才归属。
  on('session/event', (a, b) => {
    try {
      const hasPair = b !== undefined
      const session = hasPair ? a : null
      const event = hasPair ? b : a
      let sessionId = resolveSessionId(session)
      if (!sessionId && states.size === 1) sessionId = states.keys().next().value
      if (!sessionId) return
      const st = stateFor(sessionId)
      st.sawSessionEvent = true
      if (E.isCompactionEvent(event)) noteCompaction(sessionId, event)
    } catch {}
  })
  // 若某个版本直接以命名事件广播压缩总结，也接住（带 session 归属优先，否则仅唯一会话）
  on('compaction/summary', (payload) => {
    try {
      const event = payload?.event ?? payload
      let sessionId = resolveSessionId(payload?.session) || (typeof payload?.sessionId === 'string' ? payload.sessionId : '')
      if (!sessionId && states.size === 1) sessionId = states.keys().next().value
      if (sessionId && states.has(sessionId)) noteCompaction(sessionId, event)
    } catch {}
  })

  // 插件卸载/作用域销毁时释放所有 per-agent section
  try {
    if (typeof ctx?.effect === 'function') {
      ctx.effect(() => () => {
        for (const dispose of sectionDisposers.values()) {
          try {
            dispose?.()
          } catch {}
        }
        sectionDisposers.clear()
        agentSessions.clear()
        states.clear()
      })
    }
  } catch {}

  // ---- 显式入口（手动重建 / 诊断） ---------------------------------------

  const latestState = () => {
    let latest = null
    for (const st of states.values()) {
      if (!latest || st.rebuiltAt >= latest.rebuiltAt) latest = st
    }
    return latest
  }

  const api = {
    // rebuild(reason, sessionId?)：不传 sessionId 时重建所有已知会话
    rebuild: (reason = 'manual', sessionId = null) => {
      if (sessionId) return rebuild(String(sessionId), reason)
      let last = ''
      for (const id of [...states.keys()]) last = rebuild(id, reason)
      return last
    },
    textFor: (sessionId) => states.get(sessionId)?.text || '',
    get text() {
      return latestState()?.text || ''
    },
    get stats() {
      const latest = latestState()
      let paths = 0
      for (const st of states.values()) paths += st.paths.length
      return {
        ...stats,
        sessions: states.size,
        paths,
        compactions: latest?.compactions ?? 0,
        reason: latest?.reason ?? '',
        builtAt: latest?.rebuiltAt ?? 0,
        injection: latest?.injection ?? 'agent',
      }
    },
  }
  try {
    ctx.contextIndex = api
  } catch {
    try {
      Object.defineProperty(ctx, 'contextIndex', { configurable: true, value: api })
    } catch {}
  }
}

// 供测试直接引用（测试用假的 ctx 驱动 apply）
export const __test = { normalizeConfig, DEFAULTS }
