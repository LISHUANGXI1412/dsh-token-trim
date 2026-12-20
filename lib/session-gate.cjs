// 会话级压缩门：把「本会话按自己的阈值提前压缩」这件事接到运行时。
//
// 依赖的三个公开入口（都不是内部 hack）：
//   ctx.tokenMeter.measure(session)        → { totalTokens, nodes:[{seq,tokens}] }
//   ctx.compaction.compactRegion(s,e,agent, signal) → 后端自己选范围并摘要
//   ctx.compaction 上的压缩锁会拒绝并发，这里再叠一层 per-session 冷却
const SS = require('./sessions.cjs')
const SC = require('./session-compact.cjs')
const W = require('./window.cjs')
const ST = require('./session-titles.cjs')
const COST = require('./session-cost.cjs')
const WS = require('./session-workspaces.cjs')

const DEFAULTS = {
  enabled: true,
  cooldownMs: 60000,
  // 没设 retainRatio 时，用全局 retain 与 trigger 的比例换算
  fallbackRetainRatio: 0.12,
}

function createSessionGate(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...config }
  const home = cfg.home ?? require('node:os').homedir()
  const file = cfg.file ?? SS.storePath(home)
  const workspaceFile = cfg.workspaceFile ?? WS.defaultFile(home)
  const titles = cfg.titles ?? ST.createTitleResolver({ home })
  let store = SS.loadStore(file)
  const sessions = new Map() // sessionId -> { agent, lastAt, lastAction, lastReason, lastTokens, error }
  let globalWindow = null
  let globalAt = 0
  const logged = new Set()

  const note = (message) => {
    try {
      cfg.log?.(`[session-gate] ${message}`)
    } catch {}
  }

  const noteOnce = (key, message) => {
    if (logged.has(key)) return
    logged.add(key)
    note(message)
  }

  function windowInfo() {
    const now = Date.now()
    if (globalWindow && now - globalAt < 30000) return globalWindow
    try {
      globalWindow = W.status({ config: { profileDir: cfg.profileDir } })
      globalAt = now
    } catch {
      globalWindow = globalWindow ?? { thresholdRatio: 0.5, retainRatio: 0.16, contextWindow: 1048576, triggerTokens: 524288, retainTokens: 167772 }
    }
    return globalWindow
  }

  function sessionIdOf(agent) {
    return agent?.session?.id ?? agent?.sessionId ?? agent?.id ?? null
  }

  function attach(agent) {
    const id = sessionIdOf(agent)
    if (!id) return null
    const entry = sessions.get(id) ?? { agent: null, lastAt: 0, lastAction: 'none', lastReason: '', lastTokens: 0 }
    entry.agent = agent
    sessions.set(id, entry)
    if (sessions.size > 300) sessions.delete(sessions.keys().next().value)
    return id
  }

  function detach(agent) {
    const id = sessionIdOf(agent)
    if (id) sessions.delete(id)
  }

  // 覆盖键可能是 session-<uuid> 也可能是裸 uuid，列表 id 与运行时 id 不保证同一种写法。
  function overrideKeyOf(id) {
    if (store.sessions[id]) return id
    const bare = WS.bareId(id)
    if (!bare) return null
    if (store.sessions[`session-${bare}`]) return `session-${bare}`
    if (store.sessions[bare]) return bare
    return null
  }

  function describe(id) {
    const entry = sessions.get(id) ?? {}
    const overrideKey = overrideKeyOf(id)
    const override = overrideKey ? store.sessions[overrideKey] : null
    const meta = titles.lookup(id)
    const win = windowInfo()
    const globalRatio = Number(win.thresholdRatio) || 0.5
    const effective = SS.effectiveRatio(store, overrideKey ?? id, globalRatio)
    const triggerTokens = Math.max(1, Math.round((Number(win.triggerTokens) || 1) * (effective.ratio / globalRatio)))
    const retainBase = Number(win.retainTokens) || Math.round((Number(win.contextWindow) || 1048576) * 0.16)
    const retainRatio = effective.retainRatio ?? cfg.fallbackRetainRatio
    const retainTokens = effective.retainRatio !== undefined
      ? Math.max(1, Math.round((Number(win.contextWindow) || 1048576) * effective.retainRatio))
      : Math.max(1, Math.round(retainBase * (effective.ratio / globalRatio)))
    // 触发点离保留量太近 → 压完立刻又超阈值，一个回合里反复压缩（实测 0.14 压了 701 次）。
    // 留 32K 的呼吸空间：压缩后历史 = 摘要 + 保留尾部，再叠加一步新增内容。
    const headroom = triggerTokens - retainTokens
    return {
      sessionId: id,
      thrashRisk: headroom < 32768,
      headroom,
      title: meta.title ?? null,
      shortTitle: meta.title ? (meta.title.length > 28 ? `${meta.title.slice(0, 28)}…` : meta.title) : null,
      firstPrompt: meta.firstPrompt ? (meta.firstPrompt.length > 60 ? `${meta.firstPrompt.slice(0, 60)}…` : meta.firstPrompt) : null,
      lastPromptAt: meta.lastPromptAt ?? null,
      blank: Boolean(meta.blank),
      cwd: meta.cwd ?? null,
      label: override?.label ?? null,
      ratio: effective.ratio,
      source: effective.source,
      retainRatio,
      triggerTokens,
      retainTokens,
      globalRatio,
      lastAction: entry.lastAction ?? 'none',
      lastReason: entry.lastReason ?? '',
      lastTokens: entry.lastTokens ?? 0,
      lastAt: entry.lastAt ?? null,
      error: entry.error ?? null,
      live: Boolean(entry.agent),
      cost: COST.readCost(id, { home }) ?? null,
    }
  }

  function sortRows(rows) {
    rows.sort(
      (a, b) =>
        Number(b.live) - Number(a.live) ||
        (b.lastPromptAt ?? 0) - (a.lastPromptAt ?? 0) ||
        String(a.sessionId).localeCompare(String(b.sessionId)),
    )
    return rows
  }

  /**
   * 列表 = 所有未归档的会话，按工作区分组；已归档会话一律不出现。
   * 分组依据是宿主侧栏的 workspace.json（同一份数据源），不再只看「在线 + 有覆盖」。
   * workspace.json 读不到时退回旧行为：在线会话 + 已存覆盖，单组平铺。
   */
  function listGroups() {
    const ws = WS.readWorkspaceState(workspaceFile)
    const archived = ws.archived
    const known = new Set()
    const groups = []
    if (ws.available) {
      for (const w of ws.workspaces) {
        const rows = []
        for (let i = 0; i < w.sessionIds.length; i += 1) {
          const id = w.sessionIds[i]
          const key = w.keys[i]
          if (archived.has(key) || known.has(key)) continue
          known.add(key)
          rows.push(describe(id))
        }
        groups.push({ id: w.id, title: w.title, path: w.path, sessions: sortRows(rows) })
      }
    }
    // 在线但还没写进 workspace.json 的新会话仍然要出现；工作区表可用时，
    // 既不在表里也不在线的旧缓存孤儿（以及它们的残留覆盖）不展示。
    const extras = []
    const ids = new Set([...sessions.keys(), ...Object.keys(store.sessions)])
    for (const id of ids) {
      const key = WS.bareId(id)
      if (!key || archived.has(key) || known.has(key)) continue
      if (ws.available && !sessions.has(id)) continue
      known.add(key)
      extras.push(describe(id))
    }
    if (extras.length) {
      const loose = []
      for (const row of sortRows(extras)) {
        const cwd = WS.normPath(row.cwd)
        const owner = cwd ? groups.find((g) => g.path && WS.normPath(g.path) === cwd) : null
        if (owner) {
          owner.sessions.push(row)
          sortRows(owner.sessions)
        } else {
          loose.push(row)
        }
      }
      if (loose.length) groups.push({ id: '', title: null, path: '', ungrouped: true, sessions: sortRows(loose) })
    }
    return {
      workspaceFile: ws.file,
      grouped: ws.available,
      archivedHidden: ws.archivedHidden,
      groups,
      sessions: groups.flatMap((g) => g.sessions),
    }
  }

  function list() {
    return listGroups().sessions
  }

  function set(sessionId, ratio, options = {}) {
    store = SS.setOverride(store, sessionId, ratio, options)
    store = SS.pruneSessions(store)
    store = SS.saveStore(store, file)
    const entry = sessions.get(sessionId)
    if (entry) {
      entry.lastAction = 'none'
      entry.lastReason = ''
    }
    return describe(sessionId)
  }

  function clear(sessionId) {
    return set(sessionId, null)
  }

  /** 每步之前跑一次；真的要压时等它压完再放行（与原生 pre-step 压缩同款节奏）。 */
  async function beforeStep(agent) {
    if (!cfg.enabled) return null
    const id = attach(agent)
    if (!id) return null
    noteOnce(`enter:${id}`, `enter session=${id} override=${Boolean(store.sessions[id])}`)
    const entry = sessions.get(id)
    const overrideKey = overrideKeyOf(id)
    const override = overrideKey ? store.sessions[overrideKey] : null
    if (!override) return null
    const info = describe(id)
    // 服务解析顺序：宿主注入的句柄 → agent 自己 scope（agent 是被注入 compaction 的）
    // → agent.loopCtx → 本插件 ctx（未 inject 时会抛，容错跳过）。
    // 依据：dsh-proactive-compact 用同一套顺序拿 compaction（agent 上下文里一定有）。
    const pick = (source, name) => {
      try {
        const value = source?.[name]
        if (value) return value
      } catch {}
      try {
        const value = source?.get?.(name)
        if (value) return value
      } catch {}
      // 关键逃生口：ctx.reflect.get(name) 明确允许「不 inject 读取 store 里的服务」，
      // 而 ctx.get(name) / ctx[name] 在未 inject 时会抛（cordis 的访问控制）。
      try {
        return source?.reflect?.get?.(name)
      } catch {
        return undefined
      }
    }
    const candidates = [agent, agent?.ctx, agent?.loopCtx, ctx]
    const svc = cfg.servicesFor?.(agent) ?? cfg.services ?? {}
    // compaction 是 preset 隔离组里的服务，官方入口是 agentPresets.serviceFor(agent, name)；
    // profile 级 ctx 直接 inject 拿不到（会一直 pending / 抛 without inject）。
    const presets = pick(agent, 'agentPresets') ?? pick(agent?.ctx, 'agentPresets') ?? pick(ctx, 'agentPresets')
    let presetCompaction
    try {
      presetCompaction = presets?.serviceFor?.(agent, 'compaction')
    } catch {}
    const engine =
      svc.compaction ??
      presetCompaction ??
      candidates.map((source) => pick(source, 'compaction')).find((value) => typeof value?.compactRegion === 'function' || typeof value?.compactNow === 'function') ??
      undefined
    const meter =
      svc.meter ??
      (() => {
        try {
          return presets?.serviceFor?.(agent, 'tokenMeter')
        } catch {
          return undefined
        }
      })() ??
      candidates.map((source) => pick(source, 'tokenMeter')).find((value) => typeof value?.measure === 'function')
    if (!meter || typeof meter.measure !== 'function' || !engine || typeof engine.compactRegion !== 'function') {
      entry.lastReason = 'no-services'
      noteOnce(
        `no-services:${id}`,
        `no-services session=${id} meter=${Boolean(meter)} compaction=${Boolean(engine)} ` +
          `agentKeys=${agent ? Object.keys(agent).slice(0, 8).join(',') : '-'} hasReflect=${Boolean(ctx?.reflect)}`,
      )
      return null
    }
    let measurement
    try {
      measurement = meter.measure(agent.session)
    } catch (error) {
      entry.lastReason = 'measure-failed'
      entry.error = String(error?.message ?? error)
      return null
    }
    const decision = SC.plan({
      session: agent.session,
      measurement,
      triggerTokens: info.triggerTokens,
      retainTokens: info.retainTokens,
      cooldownMs: cfg.cooldownMs,
      lastAt: entry.lastAt ?? 0,
      now: Date.now(),
    })
    entry.lastAction = decision.action
    entry.lastReason = decision.reason ?? ''
    entry.lastTokens = Number(measurement?.totalTokens) || 0
    noteOnce(
      `decision:${id}:${decision.action}:${decision.reason}`,
      `session=${id} action=${decision.action} reason=${decision.reason} total=${entry.lastTokens} trigger=${info.triggerTokens} retain=${info.retainTokens}`,
    )
    if (decision.action !== 'compact') return decision

    entry.lastAt = Date.now()
    entry.error = null
    try {
      const result = await engine.compactRegion(decision.range.start, decision.range.end, agent, undefined)
      entry.lastAction = 'compacted'
      entry.lastReason = `${decision.range.start}..${decision.range.end}`
      entry.summary = result ?? null
      note(`compacted session=${id} range=${entry.lastReason} totalBefore=${entry.lastTokens}`)
    } catch (error) {
      entry.lastAction = 'failed'
      entry.error = String(error?.message ?? error)
      note(`compact FAILED session=${id} range=${decision.range.start}..${decision.range.end}: ${entry.error}`)
    }
    return decision
  }

  return { attach, detach, beforeStep, list, listGroups, set, clear, describe, reload: () => { store = SS.loadStore(file); return store }, get store() { return store }, file, workspaceFile }
}

module.exports = { createSessionGate, DEFAULTS }
