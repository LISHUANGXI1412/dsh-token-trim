// 会话级压缩：只做「什么时候压、从哪压到哪」的纯计算，真正的压缩交给
// ctx.compaction.compactRegion(start, end, agent, signal)（后端负责摘要与落盘）。
//
// 选段逻辑与 @deepseek-ai/dsh-compaction-basic 的 selectCompactableRange 对齐：
//   - 从尾部往前累计，凑够 retainTokens 就是保留边界
//   - 边界必须落在「没有未完成的 tool-call」的位置（tool-pairing 平衡点）
//   - 头部如果是 system 消息则保护，不参与压缩

function surfaceNodes(session) {
  try {
    const nodes = session?.surface?.nodes
    return Array.isArray(nodes) ? nodes : []
  } catch {
    return []
  }
}

function eventType(session, seq) {
  try {
    return session?.eventAt?.(seq)?.type
  } catch {
    return undefined
  }
}

/** 截至 seq（不含）为止，尚未配对的 tool-call 数量。 */
function pendingToolCalls(session, upToSeq) {
  let pending = 0
  for (const seq of surfaceNodes(session)) {
    if (upToSeq !== undefined && seq >= upToSeq) break
    const type = eventType(session, seq)
    if (type === 'tool/result') {
      pending -= 1
      if (pending < 0) pending = 0
      continue
    }
    if (type !== 'assistant/message') continue
    try {
      const blocks = session.eventAt(seq).data.message.content
      if (!Array.isArray(blocks)) continue
      for (const block of blocks) if (block?.type === 'tool-call') pending += 1
    } catch {}
  }
  return pending
}

/** 在 seq 之前切安全（seq 前面的 tool-call 全部有结果）。 */
function balancedBefore(session, seq) {
  return pendingToolCalls(session, seq) === 0
}

/** 把 seq 也包含进来之后仍然安全。 */
function balancedAfter(session, seq) {
  const nodes = surfaceNodes(session)
  const index = nodes.indexOf(seq)
  if (index < 0) return false
  const next = nodes[index + 1]
  return remainderAfter(session, index) === 0 && (next === undefined || balancedBefore(session, next))
}

function remainderAfter(session, index) {
  const nodes = surfaceNodes(session)
  let pending = 0
  for (let i = 0; i <= index; i += 1) {
    const type = eventType(session, nodes[i])
    if (type === 'tool/result') pending = Math.max(0, pending - 1)
    else if (type === 'assistant/message') {
      try {
        for (const block of session.eventAt(nodes[i]).data.message.content) if (block?.type === 'tool-call') pending += 1
      } catch {}
    }
  }
  return pending
}

/**
 * 选一段可以安全压缩的最旧区间。
 * @param {object} session - 带 surface.nodes 与 eventAt(seq)
 * @param {{nodes:{seq:number,tokens:number}[], totalTokens:number}} measurement - ctx.tokenMeter.measure() 的结果
 * @param {number} retainTokens - 尾部至少保留多少 token
 * @returns {{start:number,end:number}|null}
 */
function pickRange(session, measurement, retainTokens) {
  const priced = Array.isArray(measurement?.nodes) ? measurement.nodes : []
  if (priced.length === 0) return null
  const surface = surfaceNodes(session)
  if (surface.length !== priced.length) return null
  for (let i = 0; i < surface.length; i += 1) if (surface[i] !== priced[i]?.seq) return null

  const firstIdx = eventType(session, surface[0]) === 'system/message' ? 1 : 0
  let keepFromIdx = priced.length
  let accumulated = 0
  for (let index = priced.length - 1; index >= 0; index -= 1) {
    accumulated += Number(priced[index].tokens) || 0
    keepFromIdx = index
    if (accumulated >= (Number(retainTokens) || 0)) break
  }
  if (keepFromIdx <= firstIdx) return null
  while (keepFromIdx > firstIdx) {
    if (balancedBefore(session, surface[keepFromIdx])) break
    keepFromIdx -= 1
  }
  if (keepFromIdx <= firstIdx) return null
  return { start: surface[firstIdx], end: surface[keepFromIdx - 1] }
}

/**
 * 决策：这次 pre-step 要不要压、压哪段。
 * @returns {{action:'none',reason:string}|{action:'compact',range:{start:number,end:number},tokens:number}}
 */
function plan({ session, measurement, triggerTokens, retainTokens, cooldownMs = 0, lastAt = 0, now = Date.now(), disabled = false }) {
  if (disabled) return { action: 'none', reason: 'disabled' }
  const total = Number(measurement?.totalTokens)
  if (!Number.isFinite(total)) return { action: 'none', reason: 'no-measurement' }
  const trigger = Number(triggerTokens)
  if (!Number.isFinite(trigger) || trigger <= 0) return { action: 'none', reason: 'no-trigger' }
  if (total < trigger) return { action: 'none', reason: 'below-threshold' }
  if (cooldownMs > 0 && now - lastAt < cooldownMs) return { action: 'none', reason: 'cooldown' }
  const range = pickRange(session, measurement, retainTokens)
  if (range === null) return { action: 'none', reason: 'no-safe-range' }
  return { action: 'compact', range, tokens: total }
}

module.exports = { surfaceNodes, pendingToolCalls, balancedBefore, balancedAfter, pickRange, plan }
