// transforms.cjs — 确定性变换 + 形状摘要（全部纯函数，无模型）
// 设计原则：
//   - 任何变换都必须能通过 artifact 完整取回原文
//   - 输出必须带显式说明（模型据此判断完整性）
//   - 形状摘要只压缩"结构"，不重写"内容"

const S = require('./salience.cjs')
const R = require('./ranker.cjs')

const NOTE_LIMIT = 130 // 省略提示的目标长度（token 约 40）

// ---------- 基础 ----------
const lines = (t) => t.split('\n')

// 切片必须落在 code point 边界：UTF-16 slice 切在代理对中间会产出孤立代理，
// 经 UTF-8 编码后变成 U+FFFD（模型看到乱码）。头部退回一个 unit，尾部前进一个 unit。
const isHighSurrogate = (code) => code >= 0xd800 && code <= 0xdbff
const isLowSurrogate = (code) => code >= 0xdc00 && code <= 0xdfff

function safeHeadEnd(text, end) {
  if (end <= 0) return 0
  if (end >= text.length) return text.length
  return isHighSurrogate(text.charCodeAt(end - 1)) ? end - 1 : end
}

function safeTailStart(text, start) {
  if (start <= 0) return 0
  if (start >= text.length) return text.length
  return isLowSurrogate(text.charCodeAt(start)) ? start - 1 : start
}

function note(omittedChars, fromLine, toLine, artifactId, hint) {
  return `\n[…省略 ${omittedChars} 字符（第 ${fromLine}-${toLine} 行）· 全文 artifact ${artifactId}${hint ? ' · ' + hint : ''}]\n`
}

// 头 + 尾截断（日志类：错误常在尾部）
// opts.salience = true 时走"重点行保底 + 省略区索引"（见 capHeadTailSalient）；
// 不传则保持原有行为，纯函数层的调用方（含测试）不受影响。
function capHeadTail(text, limit, artifactId, opts = {}) {
  if (opts.salience) return capHeadTailSalient(text, limit, artifactId, opts)
  if (text.length <= limit) return { text, capped: false }
  return capHeadTailLegacy(text, limit, artifactId)
}

// 头 + 尾 + 重点行 + 省略区索引。
// 预算：头 42% / 尾 28% / 重点行 ≤22%（不足时不给索引让路）/ 索引 ≤ 剩余。
// 学习模式重点行预算更高、索引更紧凑（见 buildSalient），避免索引挤占省略区重点行。
// 契约：返回值额外带 map（供 guard_query 的 section/around 模式和 panel 使用）。
function capHeadTailSalient(text, limit, artifactId, opts = {}) {
  if (text.length <= limit) return { text, capped: false }
  // 硬上限：重点行 + 索引是"变量部分"，必须把结果压回 1.1×；否则 cap 就变成软上限。
  const maxOverflow = opts.maxOverflow ?? 1.1
  const target = Math.floor(limit * maxOverflow)
  const ls = lines(text)
  const cache = { ls, scores: S.scoreLines(ls) }
  const first = buildSalient(text, limit, artifactId, opts, 1, cache)
  if (first.text.length <= target) return first
  // 需要收缩：对 scale 做 6 轮二分，保留"满足上限的最大 scale"——缩得越少，留的信息越多。
  let best = null
  let lo = 0.2
  let hi = 1
  for (let i = 0; i < 6; i += 1) {
    const mid = (lo + hi) / 2
    const attempt = buildSalient(text, limit, artifactId, opts, mid, cache)
    if (attempt.text.length <= target) {
      best = attempt
      lo = mid
    } else {
      hi = mid
    }
  }
  // 长度随 scale 并不严格单调（预算跨过阈值时多选一行可能把整段间隙合并进来），
  // 二分可能恰好没踩到可行区；补测下端 0.2，仍不行就退回纯头尾截断守住 1.1× 上限。
  if (!best) {
    const edge = buildSalient(text, limit, artifactId, opts, 0.2, cache)
    if (edge.text.length <= target) best = edge
  }
  return best ?? capHeadTailLegacy(text, limit, artifactId)
}

// 单轮构建；scale 缩的是三块可变预算（头/尾/重点行），索引与取回指引不缩——
// 那是"看不看得回去"的唯一通道，宁可少留上下文也不能把索引挤掉。
function buildSalient(text, limit, artifactId, opts, scale = 1, cache = null) {
  const ls = cache ? cache.ls : lines(text)
  const scores = cache ? cache.scores : S.scoreLines(ls)
  const total = ls.length
  const learned = opts.learned === true && R.available
  // 收缩重建时各行排序分数与头尾预算无关：整段只算一次，避免 6 轮二分重复推理。
  let learnedScores
  if (learned && cache) {
    if (!cache.learnedScores) {
      cache.learnedScores = R.scoreRange(ls, scores, { bodyLen: text.length, n: total, cap: limit, tool: opts.tool }, 0, total - 1)
    }
    learnedScores = cache.learnedScores
  }

  // 关键行密度决定预算分配：
  //   - 稀疏（普通命令输出）：头/尾保留上下文，重点行占 ~22%
  //   - 密集（日志/测试输出，几乎每行都是信号）：头尾只留少量，重点行吃到 ~55%，
  //     否则"每行都重要"的结果会被头尾规则吃掉大半。
  // 学习模式（ranker.cjs）把预算更多给"可能被后续引用的行"，头尾只留少量锚点；
  // 索引只保留少量分组/分段摘要，把大部分预算留给重点行。
  // 索引/指引等固定开销仍由 capHeadTailSalient 的 1.1× 收缩兜底。
  let critLines = 0
  let critChars = 0
  for (let i = 0; i < total; i += 1) {
    if (scores[i] >= 50) { critLines += 1; critChars += ls[i].length + 1 }
  }
  const density = critChars / Math.max(1, text.length)
  const dense = density > 0.15 || critLines > Math.max(20, Math.floor(total * 0.2))

  const headDefault = learned ? (dense ? 0.05 : 0.075) : (dense ? 0.12 : 0.42)
  const tailDefault = learned ? (dense ? 0.04 : 0.05) : (dense ? 0.10 : 0.28)
  // 学习模式索引/指引压缩后固定开销变小，多出来的预算给重点行（总量仍由 1.1× 收缩兜底）
  const critDefault = learned ? (dense ? 0.668 : 0.611) : (dense ? 0.72 : 0.22)
  const headChars = Math.floor(limit * (opts.headRatio ?? headDefault) * scale)
  const tailChars = Math.floor(limit * (opts.tailRatio ?? tailDefault) * scale)
  const critBudget = Math.floor(limit * (opts.critRatio ?? critDefault) * scale)
  const maxLines = opts.maxLines ?? (learned ? 100 : dense ? 40 : 14)
  const lineMax = opts.lineMax ?? (dense ? 170 : 220)

  // 按字符定位头/尾的行边界
  let acc = 0
  let headEnd = 0
  for (; headEnd < total; headEnd += 1) {
    const len = ls[headEnd].length + 1
    if (acc + len > headChars) break
    acc += len
  }
  acc = 0
  let tailStart = total
  for (let i = total - 1; i >= 0; i -= 1) {
    const len = ls[i].length + 1
    if (acc + len > tailChars) break
    acc += len
    tailStart = i
  }
  // 头尾重叠（文本刚好比 limit 大一点）→ 退回通用截断，别硬塞
  if (headEnd >= tailStart - 1) return capHeadTailLegacy(text, limit, artifactId)

  const runs = learned
    ? R.pickLearned(ls, scores, headEnd, tailStart - 1, critBudget, {
        maxLines,
        lineMax,
        tool: opts.tool,
        bodyLen: text.length,
        cap: limit,
        _scores: learnedScores,
      })
    : S.pickCritical(ls, scores, headEnd, tailStart - 1, critBudget, { maxLines, lineMax, dedupe: dense })
  const kept = new Set()
  for (const r of runs) for (let i = r.from - 1; i <= r.to - 1; i += 1) kept.add(i)

  // 省略区 = 中间区间扣掉已保留的重点行
  const dropped = []
  for (let i = headEnd; i < tailStart; i += 1) {
    if (kept.has(i)) continue
    const last = dropped[dropped.length - 1]
    if (last && i === last[1] + 1) last[1] = i
    else dropped.push([i, i])
  }
  const droppedLines = dropped.reduce((n, [a, b]) => n + (b - a + 1), 0)
  let droppedChars = 0
  for (const [a, b] of dropped) for (let i = a; i <= b; i += 1) droppedChars += ls[i].length + 1

  // 索引必须覆盖全部省略区：先把碎片化的 dropped 区间按"最小间隙"合并到 segBudget 组，
  // 再每组切段。否则段数用完之后的省略区对模型完全不可见——那正是"忘了取回"的温床。
  const segBudget = Math.max(2, opts.maxSeg ?? (learned ? 2 : 4))
  let groups = dropped.map(([a, b]) => [a, b])
  while (groups.length > segBudget) {
    let bestAt = 0
    let bestGap = Infinity
    for (let i = 0; i < groups.length - 1; i += 1) {
      const gap = groups[i + 1][0] - groups[i][1]
      if (gap < bestGap) { bestGap = gap; bestAt = i }
    }
    groups = [
      ...groups.slice(0, bestAt),
      [groups[bestAt][0], groups[bestAt + 1][1]],
      ...groups.slice(bestAt + 2),
    ]
  }
  const segments = []
  for (const [a, b] of groups) {
    segments.push(...S.coverageSegments(ls, scores, a, b, { maxSeg: segBudget, labelMax: opts.segLabelMax ?? (learned ? 40 : 96) }))
  }

  const parts = []
  parts.push(ls.slice(0, headEnd).join('\n'))

  if (runs.length) {
    const keptLines = runs.reduce((n, r) => n + r.lines.length, 0)
    parts.push(`\n[重点行 · 从省略区保留 ${keptLines} 行（${runs.length} 段）]`)
    for (const r of runs) {
      for (let i = 0; i < r.lines.length; i += 1) parts.push(`  ${r.from + i}: ${r.lines[i]}`)
    }
  }

  if (segments.length) {
    if (learned) {
      parts.push(`\n[省略区索引 ${droppedLines} 行/${droppedChars} 字符 · ${segments.length} 段]`)
      for (const g of segments) {
        parts.push(`  ${g.from}-${g.to}(${g.lines}行,${g.hits}信号)${g.rep ? `:${g.rep}` : ''}`)
      }
    } else {
      parts.push(`\n[省略区索引 · ${droppedLines} 行 / ${droppedChars} 字符 · 分 ${segments.length} 段]`)
      for (const g of segments) {
        parts.push(`  · 第 ${g.from}-${g.to} 行 (${g.lines} 行, ${g.hits} 处信号)${g.rep ? `: ${g.rep}` : ''}`)
      }
    }
  }

  parts.push(learned
    ? `\n[…原文 artifact ${artifactId} · guard_query(id, section=N | fromLine,toLine | pattern) · 改代码/断言前先核对省略区]`
    : `\n[…原文 artifact ${artifactId} · 取第 N 段: guard_query(id, section=N) · 跨段: fromLine/toLine · 按关键词: pattern\n` +
      ` 本结果省略了中段；据此修改代码/断言之前，先核对被省略的区域，不要按残缺内容行动]`)
  parts.push(ls.slice(tailStart).join('\n'))

  return {
    text: parts.join('\n'),
    capped: true,
    map: {
      totalLines: total,
      head: [1, headEnd],
      tail: [tailStart + 1, total],
      kept: runs.map((r) => ({ from: r.from, to: r.to })),
      dropped: dropped.map(([a, b]) => [a + 1, b + 1]),
      segments,
      scores: undefined,
    },
  }
}

// 名称保留给内部回退用：老行为原样搬一层，避免两处实现漂移
function capHeadTailLegacy(text, limit, artifactId) {
  const headLen0 = Math.floor(limit * 0.72)
  const headLen = safeHeadEnd(text, headLen0)
  const tailStart = safeTailStart(text, text.length - (limit - headLen0))
  if (tailStart <= headLen) return { text, capped: false }
  const head = text.slice(0, headLen)
  const tail = text.slice(tailStart)
  const omitted = tailStart - headLen
  const fromLine = head.split('\n').length
  const toLine = text.split('\n').length - tail.split('\n').length + 1
  return {
    text: head + note(omitted, fromLine, toLine, artifactId, 'guard_query(id, fromLine, toLine) 取该区间，或 pattern 检索') + tail,
    capped: true,
  }
}

// ---------- 形状识别 ----------
function stripSpill(text) {
  return text.replace(/\n+\(Omitted [\d,]+ bytes\.[\s\S]*$/i, '').replace(/\n+\(Omitted [\d,]+ bytes[\s\S]*$/i, '')
}

function detectShape(text) {
  const body = stripSpill(text).trim()
  if (body.startsWith('{') || body.startsWith('[')) {
    const parsed = parseLooseJson(body)
    return parsed ? { shape: 'json', parsed: parsed.value, truncated: parsed.truncated } : { shape: 'json-broken', parsed: null }
  }
  const ls = lines(body)
  const levelHits = ls.filter((l) => /\b(?:error|fatal|exception|failed)\b/i.test(l)).length
  if (levelHits > 0 || /\bexit code\b/i.test(text)) return { shape: 'log', parsed: null }
  return { shape: 'text', parsed: null }
}

// 有些工具输出是"准 JSON"：字符串里有未转义的换行/制表符。先规范化再解析。
function normalizeJsonText(s) {
  let out = ''
  let inStr = false
  let esc = false
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i]
    const code = ch.charCodeAt(0)
    if (inStr) {
      if (esc) { out += ch; esc = false; continue }
      if (ch === '\\') { out += ch; esc = true; continue }
      if (ch === '"') { out += ch; inStr = false; continue }
      if (code < 32) {
        if (ch === '\n') out += '\\n'
        else if (ch === '\r') out += '\\r'
        else if (ch === '\t') out += '\\t'
        else out += `\\u${code.toString(16).padStart(4, '0')}`
        continue
      }
      out += ch
      continue
    }
    if (ch === '"') inStr = true
    out += ch
  }
  return out
}

function tryParse(s) {
  try { return JSON.parse(s) } catch { return undefined }
}

// 容错解析：① 规范化控制字符 ② 仍失败则截到最后一个完整逗号处并补齐闭合
function parseLooseJson(body) {
  const fixed = tryParse(normalizeJsonText(body))
  if (fixed !== undefined) return { value: fixed, truncated: false }

  const normalized = normalizeJsonText(body)
  const stack = []
  let inStr = false
  let esc = false
  const cuts = []
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i]
    if (inStr) {
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') { inStr = true; continue }
    if (ch === '{' || ch === '[') stack.push(ch)
    else if (ch === '}' || ch === ']') stack.pop()
    else if (ch === ',' && stack.length) cuts.push({ idx: i, stack: [...stack] })
  }
  for (let k = cuts.length - 1; k >= Math.max(0, cuts.length - 60); k -= 1) {
    const { idx, stack: st } = cuts[k]
    const close = st.slice().reverse().map((c) => (c === '{' ? '}' : ']')).join('')
    const v = tryParse(normalized.slice(0, idx) + close)
    if (v !== undefined) return { value: v, truncated: true }
  }
  return null
}

// ---------- JSON 紧凑摘要 ----------
const STR_KEEP = 60
function compactValue(v, depth) {
  if (v === null) return null
  if (typeof v === 'number' || typeof v === 'boolean') return v
  if (typeof v === 'string') {
    if (v.length <= STR_KEEP) return v
    const end = safeHeadEnd(v, STR_KEEP)
    return `${v.slice(0, end)}…(+${v.length - end})`
  }
  if (Array.isArray(v)) {
    if (depth >= 3) return `<array:${v.length}>`
    const head = v.slice(0, 2).map((x) => compactValue(x, depth + 1))
    return v.length > 2 ? [...head, `<…(+${v.length - 2} more)>`] : head
  }
  if (typeof v === 'object') {
    if (depth >= 4) return `<obj:${Object.keys(v).length}keys>`
    const out = {}
    for (const [k, val] of Object.entries(v)) out[k] = compactValue(val, depth + 1)
    return out
  }
  return v
}

function summarizeJson(obj, opts = {}) {
  const docLimit = opts.docLimit ?? 0 // 0 = 不带描述（可查询取回）
  const truncated = Boolean(opts.truncated)
  // 针对 cordis 的工具清单：保留 name / 参数键 / 可选描述前缀
  const tools = obj?.data?.tools
  if (Array.isArray(tools)) {
    return {
      platform: obj.platform,
      provider: obj.provider,
      method: obj.method,
      tools_seen: tools.length,
      upstream_truncated: truncated || undefined,
      note: truncated ? '原文被上游截断，这是完整解析到的部分' : undefined,
      tools: tools.map((t) => {
        const item = { name: t?.name, params: Object.keys(t?.parameters?.properties ?? {}) }
        if (docLimit > 0 && typeof t?.description === 'string') item.doc = t.description.slice(0, docLimit)
        return item
      }),
    }
  }
  return compactValue(obj, 0)
}

// ---------- 日志摘要 ----------
function summarizeLog(text, artifactId) {
  const ls = lines(text)
  const total = ls.length
  const errLines = ls.filter((l) => /\b(?:error|fatal|exception|failed|unhandled)\b/i.test(l))
  const warn = ls.filter((l) => /\bwarn(?:ing)?\b/i.test(l)).length
  const exit = ls.filter((l) => /\[exit code:?\s*-?\d+\]/i.test(l)).slice(-2)
  const head = ls.slice(0, 8)
  const tail = ls.slice(-6)
  const parts = []
  parts.push(`[日志摘要 · 共 ${total} 行 · 错误 ${errLines.length} · 警告 ${warn}]`)
  if (exit.length) parts.push('退出码: ' + exit.join(' | '))
  parts.push('--- 开头 8 行 ---', ...head)
  if (errLines.length) {
    parts.push('--- 错误行（前 12 条） ---', ...errLines.slice(0, 12))
    if (errLines.length > 12) parts.push(`[…另有 ${errLines.length - 12} 条错误行]`)
  }
  parts.push('--- 结尾 6 行 ---', ...tail)
  parts.push(note(text.length - parts.join('\n').length > 0 ? Math.max(0, text.length - parts.join('\n').length) : 0, 1, total, artifactId, '可用 read offset/limit，或 guard_query(id, pattern) 取回命中行').trim())
  return parts.join('\n')
}

// ---------- 行级差异 ----------
function lineDiff(aText, bText) {
  const a = lines(aText)
  const b = lines(bText)
  // 大文本退化到集合差（保持线性）
  if (a.length * b.length > 4e6) {
    const setA = new Set(a)
    const setB = new Set(b)
    return { added: b.filter((l) => !setA.has(l)), removed: a.filter((l) => !setB.has(l)) }
  }
  const n = a.length, m = b.length
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1))
  for (let i = n - 1; i >= 0; i -= 1) for (let j = m - 1; j >= 0; j -= 1) {
    dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
  }
  const added = [], removed = []
  let i = 0, j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) { i += 1; j += 1 }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { removed.push(a[i]); i += 1 }
    else { added.push(b[j]); j += 1 }
  }
  while (i < n) { removed.push(a[i]); i += 1 }
  while (j < m) { added.push(b[j]); j += 1 }
  return { added, removed }
}

function formatDelta(added, removed, refId, artifactId) {
  // artifactId 必须有：差异本身不含原文，没有指针模型就只能重跑工具（README 安全不变式 3）
  const pointer = artifactId
    ? ` · 全文 artifact ${artifactId} · guard_query(${artifactId}, fromLine/toLine 或 pattern) 取回 · 未变化部分不在本上下文`
    : ' · 需要全文用 artifact'
  return [`[同比 ${refId}：+${added.length}/-${removed.length} 行 · 未变化部分已省略${pointer}]`,
    ...removed.map((l) => `-${l}`),
    ...added.map((l) => `+${l}`)].join('\n')
}

module.exports = {
  capHeadTail,
  capHeadTailSalient,
  capHeadTailLegacy,
  detectShape,
  summarizeJson,
  summarizeLog,
  lineDiff,
  formatDelta,
  stripSpill,
  note,
  safeHeadEnd,
  safeTailStart,
  STR_KEEP,
}
