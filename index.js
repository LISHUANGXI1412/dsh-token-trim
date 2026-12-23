// token-trim — 工具结果进入上下文前的确定性治理：截断 + 结构化摘要 + 重跑差异 + 原文落盘
//
// 设计原则（全部来自实测，见 reports/evidence_block/replay-report-v1.md）：
//   1. 失败开放：任何异常、任何非文本内容，一律 next()，绝不阻断工具。
//   2. 只处理白名单工具；edit/write/todo/子 agent 等一律不动。
//   3. 原文必须落盘，模型可用 read 取回。
//   4. 日志类只截断不摘要（摘要召回归 77.2%，实测否决）。
//   5. 差异只在「差异 < 全量 60%」时使用。
import { mkdir, writeFile, appendFile } from 'node:fs/promises'
import { mkdirSync, appendFileSync, existsSync, renameSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const T = require('./lib/transforms.cjs')
const R = require('./lib/ranker.cjs')
const CP = require('./lib/compaction-prompt.cjs')
const { queryArtifact, fullArtifact, resolveId } = require('./lib/query.cjs')
const CG = require('./lib/session-gate.cjs')

// 数据目录：0.1.0 从早期的 token-guard 目录迁移一次（保留已累积的 manifest 与 artifact）。
const DATA_DIR = path.join(homedir(), '.dsh', 'token-trim')
const LEGACY_DIR = path.join(homedir(), '.dsh', 'token-guard')
function resolveDataDir() {
  try {
    if (!existsSync(DATA_DIR) && existsSync(LEGACY_DIR)) renameSync(LEGACY_DIR, DATA_DIR)
  } catch {}
  if (existsSync(DATA_DIR)) return DATA_DIR
  return existsSync(LEGACY_DIR) ? LEGACY_DIR : DATA_DIR
}
const BASE = resolveDataDir()

const DEFAULTS = {
  enabled: true,
  dryRun: false,
  minChars: 1200,
  // 未显式列出的工具（MCP、adb、flowscope…）用这个默认上限兜底。之前是"未知工具一律不截"，
  // 2026-11-17 实测：7 天 8,551 条工具结果里，未覆盖的 MCP 工具占了 0.6M 字符且一条没截。
  capsDefault: 6000,
  caps: {
    pwsh: 2500,
    cordis_inspect_query: 8000,
    cordis_inspect_list: 8000,
    plugin_manager: 6000,
    job_output: 4000,
    grep: 6000,
    skill: 8000,
    'mcp__local-proxy__proxy_run': 4000,
    cua_driver_native__get_window_state: 8000,
    cua_driver_native__list_windows: 8000,
    // 内容类工具：显式不截（2026-10-29 实测回退）。
    // 试过 8K：两轮真实会话里 2 条被截的 read 全部触发重读（agent 用 offset/limit 补尾部），
    //   省 2.3K token 却多花 2 步（约 5 万 token）→ 净亏。
    // 原因：read 的"内容"就是 agent 要的产物；截断等于让它返工。逻辑上更接近"去冗余"的工具才值得截。
    read: 0,
    web_fetch: 0,
    // 改写/落盘类：结果就是 agent 的校验依据，别截。
    edit: 0,
    write: 0,
    // 取原文的工具：它本身就是"要完整内容"的出口，截断会让 guard_query 失去意义。
    guard_query: 0,
  },
  summaryTools: [
    'cordis_inspect_query',
    'cordis_inspect_list',
    'plugin_manager',
    'list_agents',
    'grep',
    'skill',
    'cua_driver_native__get_window_state',
    'cua_driver_native__list_windows',
  ],
  deltaTools: [
    'cordis_inspect_query',
    'cordis_inspect_list',
    'plugin_manager',
    'job_output',
    'grep',
    'skill',
    'pwsh',
    'read',
    'list_agents',
    'cua_driver_native__get_window_state',
    'cua_driver_native__list_windows',
  ],
  deltaWindow: 200,
  // 重点行保底 + 省略区索引（0.3.0）：中间区先按"信息价值"挑行保留，再给一份
  // 分段索引（行区间 + 命中数 + 代表行）。关闭则退回纯头尾截断。
  salience: true,
  // 学习式重点行排序（lib/ranker.cjs，纯 JS GBDT + 小 MLP 集成）；false 回退规则挑选。
  learnedSalience: true,
  headRatio: 0.42,
  tailRatio: 0.28,
  critRatio: 0.22,
  salienceMaxLines: 14,
  coverageMaxSeg: 4,
  // 截断结果的硬上限倍率：p99 实测 1.22× 会让 cap 变成软上限，1.1 是"能塞下索引"和
  // "不放大单条体积"的折中；越小越省，但密集日志能留下的重点行越少。
  maxOverflow: 1.1,
  // 同一目标 15 分钟内再次被调用时，主动交代"上次那条被截断过、这次不覆盖它"
  rerunClosure: true,
  rerunClosureWindowMs: 15 * 60 * 1000,
  // 压缩摘要提示词：'default' = 原样放行；'layered' = 在 llm/stream 上把
  // "压缩指令"那条消息换成"先分档再写"的版本（不动 core，见 lib/compaction-prompt.cjs）
  compactionPrompt: 'default',
  // 把会话主请求的 reasoningEffort 镜像到摘要调用，让摘要请求与主请求同形状、
  // 复用会话的 KV 前缀缓存（compaction-basic 自己漏传此字段）。
  compactionEffortAlign: true,
  // 每个 artifact 允许的"分次取回"次数；超过就直接给全文。
  // 依据：一次取回 = 一步 = 约 44 万 token 的上下文重发，取回 3 次以上净值转负。
  maxFetches: 2,
  fullReturnChars: 12000,
  // 按会话的压缩阈值：开启后，某个会话在 ~/.dsh/token-trim/sessions.json 里
  // 设了 ratio，就在 pre-step 用它自己的触发点提前压缩（不影响其它会话）。
  sessionThresholds: true,
  sessionCooldownMs: 60000,
  artifactDir: path.join(BASE, 'artifacts'),
  manifest: path.join(BASE, 'manifest.jsonl'),
  // Token 效率约定的自定义文本（设置页编辑；guidelines-host 按同一路径读取）
  guidelinesFile: path.join(BASE, 'guidelines.json'),
}

function contentText(result) {
  const blocks = Array.isArray(result?.content) ? result.content : []
  return blocks.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n')
}

// 只接受"整条结果就是一个文本块"，其它形态（图片/多块/结构化值）一律不动
function isSingleText(result) {
  const blocks = Array.isArray(result?.content) ? result.content : null
  if (!blocks) return typeof result?.value === 'string'
  return blocks.length === 1 && blocks[0]?.type === 'text' && typeof blocks[0].text === 'string'
}

const sha16 = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16)

// manifest 里记一个"这是什么"，供上下文索引（dsh-context-index）展示。
// 没有它，索引里只有一串 artifact id，模型看不出那是哪个文件/哪条命令。
function targetOf(exec) {
  try {
    const args = typeof exec?.arguments === 'string' ? JSON.parse(exec.arguments) : exec?.arguments
    if (!args || typeof args !== 'object') return undefined
    const fileish = args.file_path ?? args.filePath ?? args.path
    if (typeof fileish === 'string' && fileish.trim()) return fileish.trim().slice(0, 160)
    const cmdish = args.command ?? args.cmd
    if (typeof cmdish === 'string' && cmdish.trim()) return cmdish.trim().replace(/\s+/g, ' ').slice(0, 80)
    const pattern = args.pattern
    if (typeof pattern === 'string' && pattern.trim()) return pattern.trim().slice(0, 80)
    return undefined
  } catch {
    return undefined
  }
}

// 从参数里抠出"这次操作的目标文件"：用于把"同文件的重跑"绑到一起。
// 只看 file_path/path 不够——pwsh 的 `Select-String -Path x -Pattern y` 与 `Get-Content x`
// 是同一个目标的两种取法，正是"窄化重跑"的典型形态。
const PATH_RE = /[A-Za-z]:\\[^"'\s]+|(?:[\w.\-]+[\\/])+[\w.\-]+\.\w{1,6}/g

function rerunKeyOf(exec, toolName) {
  try {
    const args = typeof exec?.arguments === 'string' ? JSON.parse(exec.arguments) : exec?.arguments
    if (!args || typeof args !== 'object') return null
    const direct = args.file_path ?? args.filePath ?? args.path
    let target = typeof direct === 'string' && direct.trim() ? direct.trim() : ''
    if (!target) {
      const hay = `${args.command ?? args.cmd ?? ''} ${args.pattern ?? ''}`
      const found = hay.match(PATH_RE)
      if (found?.length) target = found[0]
    }
    if (!target) return null
    return `${toolName}|${target.replace(/\\/g, '/').toLowerCase()}`
  } catch {
    return null
  }
}

// 结果尾部横幅：模型的注意力落在最后几行，省略提示只放中间很容易被当成"完整"。
function tailBanner(mode, id) {
  const what = mode === 'unchanged' ? '本条没有重发内容（与上次相同）'
    : mode === 'delta' ? '本条只给了差异，未变化部分不在本上下文'
      : '本结果不完整，已省略部分内容'
  return `\n[${what} · 全文 artifact ${id} · guard_query(id) 看结构索引 / section=N / fromLine-toLine 取回]`
}

export const name = 'dsh-token-trim'
// llm 是必须的：`llm/stream` 是 llm 服务上的 waterfall，监听器要挂在它的 scope 里才会被派发。
export const inject = ['tools', 'llm']

export function apply(ctx, config = {}) {
  const cfg = {
    ...DEFAULTS,
    ...config,
    caps: { ...DEFAULTS.caps, ...(config.caps ?? {}) },
    summaryTools: new Set(config.summaryTools ?? DEFAULTS.summaryTools),
    deltaTools: new Set(config.deltaTools ?? DEFAULTS.deltaTools),
  }
  const state = new Map()
  const order = []
  const fetchCounts = new Map()

  // 按会话的压缩阈值：本会话若设了 ratio，就在 pre-step 里用自己的触发点提前压一次。
  // 原生 compaction-basic 只支持按模型覆盖，没有会话级开关；这里沿用它的 compactRegion。
  let gate = null
  const gateServices = {}
  try {
    gate = CG.createSessionGate(ctx, {
      enabled: cfg.sessionThresholds !== false,
      cooldownMs: Number(cfg.sessionCooldownMs) > 0 ? Number(cfg.sessionCooldownMs) : 60000,
      profileDir: cfg.profileDir,
      services: gateServices,
      log: (message) => {
        try {
          logInit(message)
        } catch {}
      },
    })
    try {
      ctx.tokenTrimGate = gate
    } catch {}
  } catch {
    gate = null
  }
  // 「重跑闭环」：同一目标上一次的结果被截断时，下一次同目标调用要主动交接一句，
  // 否则模型会以为新结果就是全部——窄化重跑（Select-String / -First / offset）尤其危险：
  // 它的参数是从"看得见的头尾"推出来的，被丢掉的中间区永远搜不到。
  const lastTrim = new Map()
  const closureNotified = new Set()
  let writes = Promise.resolve()

  const takeClosure = (exec, toolName, agentKey = 'shared') => {
    if (cfg.rerunClosure === false) return ''
    try {
      const key = rerunKeyOf(exec, toolName)
      if (!key) return ''
      const scoped = `${agentKey}\u0000${key}`
      const last = lastTrim.get(scoped)
      if (!last) return ''
      if (Date.now() - last.ts > cfg.rerunClosureWindowMs) return ''
      const noticeKey = `${agentKey}\u0000${last.id}`
      if (closureNotified.has(noticeKey)) return ''
      closureNotified.add(noticeKey)
      if (closureNotified.size > 500) closureNotified.delete(closureNotified.values().next().value)
      const age = Math.max(1, Math.round((Date.now() - last.ts) / 60000))
      const what = last.droppedLines ? `另有 ${last.droppedLines} 行未进入上下文` : '另有部分内容未进入上下文'
      return `\n[承接上次 · 同一目标 ${age} 分钟前的输出被截断（${what}，artifact ${last.id}）；本条不覆盖那部分 · guard_query(${last.id}) 看索引]`
    } catch {
      return ''
    }
  }

  const noteTrim = (exec, toolName, info, agentKey = 'shared') => {
    try {
      if (cfg.rerunClosure === false) return
      const key = rerunKeyOf(exec, toolName)
      if (!key) return
      lastTrim.set(`${agentKey}\u0000${key}`, { ts: Date.now(), ...info })
      while (lastTrim.size > 500) lastTrim.delete(lastTrim.keys().next().value)
    } catch {}
  }

  // 运行时目录：dryRun 也要建，否则 appendFile 会 ENOENT 被静默吞掉（曾经踩过）
  let dirsReady = null
  const ensureDirs = async () => {
    if (!dirsReady) {
      dirsReady = (async () => {
        await mkdir(path.dirname(cfg.manifest), { recursive: true })
        await mkdir(cfg.artifactDir, { recursive: true })
      })().catch((e) => { dirsReady = null; throw e })
    }
    return dirsReady
  }

  const record = async (entry) => {
    writes = writes
      .then(async () => {
        await ensureDirs()
        await appendFile(cfg.manifest, JSON.stringify(entry) + '\n', 'utf8')
      })
      .catch(() => {})
    await writes
  }

  const remember = (key, value) => {
    if (state.has(key)) state.delete(key)
    state.set(key, value)
    order.push(key)
    while (order.length > cfg.deltaWindow) {
      const old = order.shift()
      if (old !== key) state.delete(old)
    }
  }

  // 查询式取回：让"摘要/截断"里的指针真的可用
  ctx.tools.register({
    name: 'guard_query',
    description:
      'Read inside a token-trim artifact (the full original tool output that was summarized or truncated). ' +
      'Artifact ids appear in tool results as "artifact <id>". Modes: ' +
      '(a) id only — returns the structure index: which line ranges were kept, which were dropped, and the section boundaries; ' +
      '(b) section=N — read dropped segment N straight from that index (the cheapest way to inspect what you did not see); ' +
      '(c) around=<line> (+context) — lines around a line number; ' +
      '(d) fromLine/toLine — exact range (1-based, inclusive); ' +
      '(e) pattern — substring or /regex/ search with context. ' +
      'When a trimmed result says it dropped the middle, prefer the index/section mode over guessing a keyword.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Artifact id (hex) shown in the tool result, or "last" for the most recent.' },
        section: { type: 'number', description: 'Read dropped segment N from the artifact structure index (1-based).' },
        around: { type: 'number', description: 'Line number to zoom around (1-based); pair with context.' },
        pattern: { type: 'string', description: 'Substring to search for, or /regex/ between slashes.' },
        fromLine: { type: 'number', description: 'First line to return (1-based, inclusive).' },
        toLine: { type: 'number', description: 'Last line to return (1-based, inclusive; defaults to fromLine).' },
        context: { type: 'number', description: 'Lines of context around each match (default 2, max 10); for around= it is the half-window (default 6, max 40).' },
        max: { type: 'number', description: 'Max matched lines to return (default 30).' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    timeoutMs: 5000,
    isConcurrencySafe: () => true,
    async execute(args, toolCtx) {
      const mode = args?.section != null ? 'section'
        : args?.around != null ? 'around'
        : (args?.fromLine != null || args?.toLine != null) ? 'range'
        : args?.pattern != null ? 'pattern' : 'index'
      const resolved = resolveId(cfg.artifactDir, args?.id)
      // 每一次取回都记账：这是"取回率"唯一可靠的数据源（guard_query 的结果不走 post-execute 统计）。
      const logFetch = async (text, status) => {
        await record({
          ts: Date.now(),
          tool: 'guard_query',
          mode: 'fetch',
          kind: mode,
          status,
          id: resolved ?? String(args?.id ?? ''),
          returnedChars: typeof text === 'string' ? text.length : 0,
          session: String(toolCtx?.agent?.id ?? toolCtx?.sessionId ?? 'shared'),
        })
        return text
      }
      if (!resolved) {
        return logFetch(queryArtifact({ dir: cfg.artifactDir, id: args?.id, pattern: args?.pattern }), 'unresolved')
      }
      // 只有"关键词检索"这种可能一次吐回大段内容的模式计入上限；
      // 结构索引 / section / around / 行区间都是小切片，不该被次数卡住——
      // 卡住它们恰恰会逼模型放弃核对、直接按残缺信息行动。
      const countsTowardLimit = mode === 'pattern'
      const attempt = countsTowardLimit ? (fetchCounts.get(resolved) ?? 0) + 1 : (fetchCounts.get(resolved) ?? 0) + 1
      if (countsTowardLimit) fetchCounts.set(resolved, attempt)
      if (countsTowardLimit && attempt > cfg.maxFetches) {
        return logFetch(fullArtifact({
          dir: cfg.artifactDir,
          id: resolved,
          maxChars: cfg.fullReturnChars,
          reason: `已取回 ${cfg.maxFetches} 次`,
        }), 'full')
      }
      return logFetch(queryArtifact({
        dir: cfg.artifactDir,
        id: resolved,
        pattern: args?.pattern,
        section: args?.section,
        around: args?.around,
        fromLine: args?.fromLine,
        toLine: args?.toLine,
        context: args?.context,
        max: args?.max,
        attempt,
        limit: cfg.maxFetches,
      }), 'ok')
    },
  })

  // Settings「工具节省」视图的数据面。只在宿主提供 plugin 装载时注册；
  // 动态 import 让 RPC 依赖缺失时不影响压缩主路径（失败开放）。
  // 成功/失败都写一行 init.log：宿主日志里看不到被 catch 掉的注册错误。
  const logInit = (message) => {
    try {
      const dir = path.dirname(cfg.manifest)
      mkdirSync(dir, { recursive: true })
      appendFileSync(path.join(dir, 'init.log'), `${new Date().toISOString()} ${message}\n`, 'utf8')
    } catch {}
  }
  // 压缩摘要提示词替换（compactionPrompt: 'layered'）。
  // 走 `llm/stream` waterfall：compaction-basic 把摘要指令作为最后一条 user 消息追加，
  // 整条请求带 purpose:'compaction'，adapterStream 用的就是同一个 options 引用，
  // 所以就地替换消息文本即可——不动 app.asar，也不 fork compaction 后端。
  // 开关放在 ~/.dsh/token-trim/compaction-prompt.json（可用 compaction_prompt 工具热切换），
  // 文件不存在时回落到配置里的 compactionPrompt。
  const modeFile = path.join(path.dirname(cfg.manifest), 'compaction-prompt.json')
  const MODES = new Set(['layered', 'default'])
  const readPromptMode = () => {
    try {
      const s = JSON.parse(readFileSync(modeFile, 'utf8'))
      if (s && MODES.has(s.mode)) return s.mode
    } catch {}
    // 文件里是未知模式（如已下线的 'hybrid'）时忽略，回落到配置/default
    return MODES.has(cfg.compactionPrompt) ? cfg.compactionPrompt : 'default'
  }
  // 压缩调用缓存对齐：compaction-basic 调摘要时不传 reasoningEffort，adapter 回落到
  // 默认 'high'。会话以别的强度运行时（如子代理常用 'low'），摘要请求体的
  // output_config.effort 与主请求不一致，服务端 KV 前缀缓存不跨请求形状复用，整段重算。
  // 这里记住每个会话最近一次普通（非 purpose）请求的 route，摘要调用缺省时补上。
  const routeBySession = new Map()
  const rememberConversationRoute = (options) => {
    if (!options || options.purpose !== undefined) return
    const sessionId = options.sessionId
    if (typeof sessionId !== 'string' || typeof options.reasoningEffort !== 'string') return
    if (routeBySession.has(sessionId)) routeBySession.delete(sessionId)
    routeBySession.set(sessionId, { provider: options.provider, model: options.model, reasoningEffort: options.reasoningEffort })
    if (routeBySession.size > 256) routeBySession.delete(routeBySession.keys().next().value)
  }
  const alignCompactionEffort = (options) => {
    if (options.reasoningEffort !== undefined) return false
    const seen = routeBySession.get(options.sessionId)
    if (!seen || seen.provider !== options.provider || seen.model !== options.model) return false
    try { options.reasoningEffort = seen.reasoningEffort } catch {}
    if (options.reasoningEffort !== seen.reasoningEffort) return false
    logInit(`compaction effort aligned session=${options.sessionId} effort=${seen.reasoningEffort}`)
    return true
  }
  try {
    ctx.on('llm/stream', (options, next) => {
      try {
        if (options && options.purpose === 'compaction') {
          if (cfg.compactionEffortAlign !== false) alignCompactionEffort(options)
          if (readPromptMode() === 'layered' && CP.rewriteCompactionInstruction(options)) {
            // 每次真正改写都留痕：这样"压缩次数 vs 改写次数"能对上号，
            // 不必再根据摘要风格去猜 hook 有没有生效。
            logInit(`compaction instruction rewritten (layered) session=${options.sessionId ?? '?'} messages=${Array.isArray(options.messages) ? options.messages.length : '?'}`)
          }
        } else {
          rememberConversationRoute(options)
        }
      } catch {}
      return next()
    })
    logInit('compaction prompt hook registered (mode read from ' + modeFile + ')')
  } catch (error) {
    logInit('compaction prompt hook FAILED: ' + (error && (error.stack || error.message || String(error))))
  }

  // 工具注册必须自带 output 声明（宿主会校验），否则 apply 抛错、整个插件 failed。
  // 这里再包一层 try/catch：一个附属工具写错不该把压缩主路径带下水。
  try {
  ctx.tools.register({
    name: 'compaction_prompt',
    description:
      'Inspect or switch how compaction summarizes the conversation. mode="layered" replaces the compaction instruction ' +
      '(the final user message of the summarization request) with a tiered version: MUST-KEEP facts verbatim, ' +
      'CONDENSE reasoning, DROP repeated output. mode="default" restores the built-in instruction. ' +
      'In both modes the compaction call also mirrors the conversation\'s reasoningEffort, which is what lets ' +
      'the provider reuse the conversation\'s prefix cache. ' +
      'The switch is hot: it applies to the next compaction, no restart. Call with no mode to read the current setting.',
    parameters: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['layered', 'default'], description: 'layered = use the tiered compaction instruction; default = built-in.' },
      },
      additionalProperties: false,
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    timeoutMs: 5000,
    isConcurrencySafe: () => true,
    async execute(args) {
      const current = readPromptMode()
      if (MODES.has(args?.mode)) {
        try {
          mkdirSync(path.dirname(modeFile), { recursive: true })
          writeFileSync(modeFile, JSON.stringify({ mode: args.mode, at: Date.now() }, null, 2), 'utf8')
        } catch (error) {
          return `[compaction_prompt] 写入失败: ${error && (error.message || String(error))}`
        }
      }
      const now = readPromptMode()
      const preview = CP.LAYERED_INSTRUCTION.split('\n').slice(0, 2).join('\n')
      return [
        `[compaction_prompt] 当前模式: ${now}${now !== current ? `（已切换，下一次压缩生效）` : ''}`,
        `  开关文件: ${modeFile}`,
        now === 'layered' ? `  替换后的指令开头: ${preview}` : '  使用内置压缩指令（未替换）',
      ].join('\n')
    },
  })
  } catch (error) {
    logInit('compaction_prompt tool FAILED: ' + (error && (error.stack || error.message || String(error))))
  }

  // 会话级阈值工具：列出/设置/清除某个会话自己的压缩触发点。
  if (gate) {
    try {
      ctx.tools.register({
        name: 'token_trim_sessions',
        description:
          'List or change the per-session compaction trigger. Each session can compact earlier than the profile-wide threshold: ' +
          'set ratio 0.2–0.85 for a session id, or ratio=0 / clear=true to fall back to the global value. ' +
          'The gate compacts once when that session crosses its own trigger, then waits for the cooldown. ' +
          'Takes effect on the next step, no restart. Call with no arguments to list sessions.',
        parameters: {
          type: 'object',
          properties: {
            sessionId: { type: 'string', description: 'Target session id (see the list output).' },
            ratio: { type: 'number', description: 'Trigger ratio 0.2–0.85; 0 clears the override.' },
            clear: { type: 'boolean', description: 'Clear the override for sessionId.' },
          },
          additionalProperties: false,
        },
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
        timeoutMs: 10000,
        isConcurrencySafe: () => true,
        async execute(args) {
          const sid = typeof args?.sessionId === 'string' ? args.sessionId.trim() : ''
          if (sid && (args?.clear === true || Number(args?.ratio) === 0)) {
            const info = gate.clear(sid)
            return `[token_trim_sessions] 已清除 ${sid} 的覆盖，回到全局阈值 ratio=${info.globalRatio}`
          }
          if (sid && args?.ratio !== undefined) {
            const info = gate.set(sid, Number(args.ratio))
            const lines = [
              `[token_trim_sessions] 已设置 ${sid}${info.shortTitle ? `（${info.shortTitle}）` : ''}`,
              `  ratio=${info.ratio}（全局 ${info.globalRatio}）`,
              `  触发点 ${info.triggerTokens.toLocaleString()} tokens，压缩后保留约 ${info.retainTokens.toLocaleString()} tokens`,
            ]
            if (info.ratio > info.globalRatio + 1e-9) {
              lines.push(`  ⚠ ${info.ratio} > 全局 ${info.globalRatio}：不会有效果——compaction-basic 自己的 pre-step 会先压。想更早压请设成小于 ${info.globalRatio} 的值。`)
            } else {
              lines.push('  下一步生效，不用重启。')
            }
            return lines.join('\n')
          }
          const list = gate.list()
          if (!list.length) return '[token_trim_sessions] 还没有任何会话记录（发一条消息后再看）。'
          const lines = ['[token_trim_sessions] 每行：标题 | 会话 | ratio | 触发点 | 保留 | 成本 | 最近动作']
          for (const info of list) {
            const flag = info.source === 'session' ? '*' : ' '
            const name = info.shortTitle ?? (info.firstPrompt ? `${info.firstPrompt.slice(0, 18)}…` : '（未命名）')
            const cost = info.cost
            const costText = cost
              ? `¥${cost.cny < 0.01 ? '<0.01' : cost.cny.toFixed(2)}·${Math.round((cost.cacheHitRate ?? 0) * 100)}%·${
                  cost.avgContext ? Math.round(cost.avgContext / 1000) + 'K/步' : '-'
                }`
              : '-'
            lines.push(
              `${flag} ${name}${info.live ? ' ●' : '  '} [${info.sessionId}] ratio=${info.ratio} ` +
                `trigger=${info.triggerTokens.toLocaleString()} retain=${info.retainTokens.toLocaleString()} ` +
                `cost=${costText} ` +
                `last=${info.lastAction}${info.lastReason ? `(${info.lastReason})` : ''}`,
            )
          }
          lines.push('* = 会话级覆盖；● = 当前活跃；cost = 折算费用·缓存命中率·平均每步上下文。设置：{sessionId, ratio:0.2–0.85}；清除：{sessionId, clear:true}')
          return lines.join('\n')
        },
      })
    } catch (error) {
      logInit('token_trim_sessions tool FAILED: ' + (error && (error.stack || error.message || String(error))))
    }
  }

  // 会话级压缩：根 ctx 的 agent/pre-step（payload.agent 指向当前会话）。
  if (gate) {
    try {
      const wired = new Set()
      let gateSawStep = false
      const wire = (agent) => {
        if (!agent?.id || wired.has(agent.id)) return
        wired.add(agent.id)
        gate.attach(agent)
      }
      ctx.on('agent/created', (payload) => wire(payload?.agent))
      ctx.on('agent/pre-step', async (payload, next) => {
        try {
          const target = payload?.agent
          if (!gateSawStep) {
            gateSawStep = true
            logInit(`[session-gate] pre-step listener fired (agent=${Boolean(target)} session=${target?.session?.id ?? '?'})`)
          }
          if (target?.session) await gate.beforeStep(target)
        } catch (error) {
          logInit('[session-gate] pre-step handler failed: ' + (error && (error.stack || error.message || String(error))))
        }
        return next()
      })
      ctx.on('agent/disposed', (payload) => {
        try {
          gate.detach(payload?.agent)
          if (payload?.agent?.id) wired.delete(payload.agent.id)
        } catch {}
      })
      logInit('session threshold gate registered')
    } catch (error) {
      logInit('session threshold gate FAILED: ' + (error && (error.stack || error.message || String(error))))
    }
  }

  if (typeof ctx.plugin === 'function') {
    import('./lib/remote.mjs')
      .then(async (module) => {
        const RemoteService = module.TokenTrimRemoteService ?? module.TokenGuardRemoteService
        // `await` matters: an activation failure (e.g. a protocol/cordis
        // mismatch rejecting in the service constructor) must not be logged
        // as a successful registration.
        await ctx.plugin(RemoteService, {
          manifest: cfg.manifest,
          artifactDir: cfg.artifactDir,
          dryRun: cfg.dryRun,
          caps: cfg.caps,
          profileDir: cfg.profileDir,
          guidelinesFile: cfg.guidelinesFile,
          gate,
        })
        logInit('remote service registered (tokenTrim)')
      })
      .catch((error) => logInit('remote service FAILED: ' + (error && (error.stack || error.message || String(error)))))
  } else {
    logInit('ctx.plugin unavailable; Settings view disabled')
  }

  ctx.on('tools/post-execute', async (exec, result, next) => {
    try {
      if (!cfg.enabled) return next()
      const toolName = exec?.name ?? exec?.tool?.name
      if (!toolName) return next()
      const capLimit = cfg.caps[toolName] ?? cfg.capsDefault
      const handlesCap = capLimit != null && capLimit > 0 // 0 = 显式不截
      const handlesSummary = cfg.summaryTools.has(toolName)
      const handlesDelta = cfg.deltaTools.has(toolName)
      if (!handlesCap && !handlesSummary && !handlesDelta) return next()
      if (!isSingleText(result)) return next()

      // 与 delta/未变同一个隔离原则：闭环状态必须按 agent 分，否则子 agent 会收到
      // 它从没见过的"上次那条被截断"（2026-11-14 那个 bug 的同类）。
      const agentKey = String(exec?.agent?.id ?? exec?.agentId ?? exec?.sessionId ?? 'shared')

      const original = contentText(result)
      if (!original) return next()
      // 取闭环提示（只对"同目标重跑"且上次确实被截断过的情况触发一次）。
      // 放在 original 判空之后：空结果不值得消费掉一次交接。
      const closure = takeClosure(exec, toolName, agentKey)
      if (original.length < cfg.minChars) {
        // 窄化重跑常常就是这种"很短"的结果：正是最需要交接的时候
        if (!closure) return next()
        await record({ ts: Date.now(), session: agentKey, tool: toolName, id: sha16(original), mode: 'closure', originalChars: original.length, visibleChars: original.length + closure.length, target: targetOf(exec) })
        return { kind: 'accept', content: [{ type: 'text', text: original + closure }] }
      }

      const argsKey = String(typeof exec?.arguments === 'string' ? exec.arguments : JSON.stringify(exec?.arguments ?? ''))
      // 返工统计需要区分「同一参数重跑」和「改了参数继续读」：把参数指纹与形状写进 manifest。
      // 旧记录没有这两个字段，report.cjs 会退回旧口径并标记 legacy。
      const argsHash = sha16(argsKey)
      const argShape = (() => {
        try {
          const parsed = typeof exec?.arguments === 'string' ? JSON.parse(exec.arguments) : exec?.arguments
          if (!parsed || typeof parsed !== 'object') return 'none'
          const ranged = ['offset', 'limit', 'fromLine', 'toLine', 'startLine', 'endLine'].filter((k) => parsed[k] != null)
          return ranged.length ? ranged.join('+') : 'plain'
        } catch {
          return 'unparsed'
        }
      })()
      // 关键：delta/未变状态必须按 agent 隔离（2026-11-14 实测 bug：全局 Map 让子 agent
      // 收到「[未变 · 与 #N 相同]」，而 #N 的原文只在父 agent 的上下文里 → 静默丢信息）。
      // agentKey 已在上面算好（闭环交接也要用同一把钥匙）。
      const key = `${agentKey}\u0000${toolName}\u0000${argsKey}`
      const prev = state.get(key)
      const id = sha16(original)

      // 1) 基础形态：结构化摘要优先，其次截断
      let base = original
      let kind = 'base'
      let capMap = null
      if (handlesSummary) {
        const shape = T.detectShape(original)
        if (shape.shape === 'json' && shape.parsed) {
          const s = T.summarizeJson(shape.parsed, { truncated: shape.truncated })
          const text = `[结构摘要 · 原文 ${original.length} 字符 / ${original.split('\n').length} 行 · 全文 artifact ${id} · guard_query(id, pattern) 检索命中行，或 guard_query(id, fromLine, toLine) 取行区间（最多 ${cfg.maxFetches} 次，超过给全文）${shape.truncated ? ' · 原文已被上游截断' : ''}]\n${JSON.stringify(s, null, 1)}`
          if (text.length < base.length) { base = text; kind = 'summary' }
        }
      }
      if (kind === 'base' && handlesCap) {
        // 尾部还要拼横幅，先把它的长度从预算里扣掉，否则变换按 cap 收紧到 1.1×
        // 之后再加横幅，最终又会冒出去（实测 p99 1.22× 主要就是这么来的）。
        const bannerReserve = tailBanner('capped', id).length + 1
        const learned = cfg.salience !== false && cfg.learnedSalience !== false && R.available
        const cap = T.capHeadTail(original, Math.max(200, capLimit - bannerReserve), id, {
          salience: cfg.salience !== false,
          learned,
          tool: toolName,
          // 未显式配置时由 transforms 按模式给默认预算（学习模式头尾更小、重点行更多）
          headRatio: config.headRatio ?? (learned ? undefined : cfg.headRatio),
          tailRatio: config.tailRatio ?? (learned ? undefined : cfg.tailRatio),
          critRatio: config.critRatio ?? (learned ? undefined : cfg.critRatio),
          maxLines: config.salienceMaxLines ?? (learned ? undefined : cfg.salienceMaxLines),
          maxSeg: config.coverageMaxSeg ?? (learned ? undefined : cfg.coverageMaxSeg),
          maxOverflow: cfg.maxOverflow,
        })
        if (cap.capped) { base = cap.text; kind = 'capped'; capMap = cap.map ?? null }
      }

      // 2) 差异 / 未变
      // 指针必须自足：压缩之后 `#N` 可能已经不在上下文里，"与 #N 相同"就成了一句空话。
      // 所以未变/差异都带 行数 + 首行摘要 + artifact id，让模型不依赖前文也能判断。
      const firstLine = (original.split('\n').find((l) => l && l.trim()) ?? '').replace(/\s+/g, ' ').slice(0, 100)
      const totalLines = original.split('\n').length
      let visible = base
      let mode = kind
      if (prev) {
        if (prev.text === base) {
          visible = `[未变 · 与 ${prev.ref} 相同 · 共 ${totalLines} 行 · 首行: ${firstLine} · 全文 artifact ${id} · guard_query(id) 看索引 / pattern 检索]`
          mode = 'unchanged'
        } else if (handlesDelta) {
          const { added, removed } = T.lineDiff(prev.text, base)
          const delta = T.formatDelta(added, removed, prev.ref, id)
          if (delta.length < base.length * 0.6) { visible = delta; mode = 'delta' }
        }
      }

      if (visible === original) {
        remember(key, { text: base, ref: `#${exec?.callId ?? id}` })
        if (!closure) return next()
        await record({ ts: Date.now(), session: agentKey, tool: toolName, id, mode: 'closure', originalChars: original.length, visibleChars: original.length + closure.length, target: targetOf(exec), argsHash, argShape })
        return { kind: 'accept', content: [{ type: 'text', text: original + closure }] }
      }

      // 截断/摘要/差异/未变：尾部再补一句"不完整"（模型看结尾），并带上上次的交接
      if (mode !== 'base') visible = visible + tailBanner(mode, id)
      if (closure) visible = visible + closure

      const mapStats = capMap
        ? {
            keptRuns: capMap.kept?.length ?? 0,
            sections: capMap.segments?.length ?? 0,
            droppedLines: (capMap.dropped ?? []).reduce((n, [a, b]) => n + (b - a + 1), 0),
          }
        : null

      if (cfg.dryRun) {
        await record({ ts: Date.now(), session: agentKey, tool: toolName, id, mode, originalChars: original.length, visibleChars: visible.length, dryRun: true, target: targetOf(exec), argsHash, argShape, ...mapStats, closure: Boolean(closure) })
        remember(key, { text: base, ref: `#${exec?.callId ?? id}` })
        return next()
      }

      // 3) 原文先落盘，再替换
      const file = path.join(cfg.artifactDir, `${id}.txt`)
      await mkdir(cfg.artifactDir, { recursive: true })
      await writeFile(file, original, 'utf8')
      // 结构索引落盘：guard_query(id) 无参时读它；section=N 也靠它定位。
      // 放在 artifacts 同级 maps/（artifacts 目录只留 <id>.txt）。
      if (capMap) {
        const mapDir = path.join(path.dirname(cfg.artifactDir), 'maps')
        await mkdir(mapDir, { recursive: true })
        await writeFile(path.join(mapDir, `${id}.map.json`), JSON.stringify(capMap), 'utf8').catch(() => {})
      }

      remember(key, { text: base, ref: `#${exec?.callId ?? id}` })
      // 记下"这个目标刚被截过"，供下一次同目标调用交接
      noteTrim(exec, toolName, { id, mode, droppedLines: mapStats?.droppedLines ?? null }, agentKey)
      await record({ ts: Date.now(), session: agentKey, tool: toolName, id, mode, originalChars: original.length, visibleChars: visible.length, artifact: file, target: targetOf(exec), argsHash, argShape, ...mapStats, closure: Boolean(closure) })

      return { kind: 'accept', content: [{ type: 'text', text: visible }] }
    } catch {
      return next()
    }
  })
}
