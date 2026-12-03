// salience.cjs — 行级"信息价值"评估 + 省略区索引（纯函数，无模型）
//
// 为什么需要它：
//   现行 capHeadTail 按位置保留 72% 头 + 28% 尾，中间整段丢弃，且省略提示只写
//   "省略了多少字符/行"，不写"省掉的是什么"。两个后果：
//     1) 关键行（报错、失败用例、栈帧、退出码、file:line）经常正好落在中间 → 直接丢；
//     2) 模型不知道自己缺什么，也就不会去 guard_query 取回 → 静默遗忘。
//   这里用确定性规则把"该留的行"挑出来，并给省略区生成一份可读的索引（分段 + 代表行），
//   让模型能判断"要不要取回、该取哪一段"。

const RE = {
  fatal: /(^|\s)(fatal|panic|traceback)\b|Unhandled (?:rejection|exception)/i,
  error: /(^|\s)(error|exception|failed|failure)\b|ERR!|\berror\[/i,
  exitBad: /\[exit code:?\s*-?[1-9]\d*\]/i,
  exitAny: /\[exit code:?\s*-?\d+\]/i,
  testFail: /^\s*(?:FAIL|✗|×|not ok)\b|Tests?:\s+\d+\s+failed/i,
  stack: /^\s+at\s+\S+.*(?:\(\S*:\d+:\d+\)|:\d+:\d+$)|^\s*File "[^"]+", line \d+/,
  missing: /\b(not found|cannot find|no such file|is not defined|undefined is not|EADDRINUSE|EACCES|ENOENT|TypeError|ReferenceError|SyntaxError)\b/i,
  fileLine: /(?:[A-Za-z]:)?[\\/][\w./\\-]*\.\w{1,6}:\d+/,
  todo: /\b(TODO|FIXME|HACK|XXX)\b/,
  warn: /\b(warn(?:ing)?|deprecated)\b/i,
  diffHunk: /^@@ .* @@/,
}

const SCORE = {
  fatal: 100,
  exitBad: 90,
  testFail: 85,
  error: 80,
  stack: 60,
  missing: 70,
  fileLine: 35,
  todo: 30,
  warn: 18,
  diffHunk: 25,
}

// 一行可能有多个信号，取最高分 + 少量叠加（避免"错误+栈帧"被当成一条）
function scoreLine(line) {
  if (!line) return 0
  if (line.length > 4000) return 0 // 超长单行（base64/压缩体）不作重点，避免撑爆预算
  let max = 0
  let hits = 0
  for (const [key, re] of Object.entries(RE)) {
    if (re.test(line)) {
      max = Math.max(max, SCORE[key])
      hits += 1
    }
  }
  if (!max) return 0
  return Math.min(120, max + Math.min(20, (hits - 1) * 10))
}

function scoreLines(lines) {
  const out = new Array(lines.length)
  for (let i = 0; i < lines.length; i += 1) out[i] = scoreLine(lines[i])
  return out
}

// 省略区索引：把 [start,end] 行区间分成至多 maxSeg 段，每段给 行数 / 命中数 / 代表行。
// 代表行优先取"最高分且够短"的行，其次取该段第一行非空行。
function coverageSegments(lines, scores, start, end, opts = {}) {
  const maxSeg = Math.max(1, opts.maxSeg ?? 4)
  const labelMax = Math.max(20, opts.labelMax ?? 96)
  const n = end - start + 1
  if (n <= 0) return []
  const segSize = Math.ceil(n / maxSeg)
  const segs = []
  for (let s = start; s <= end; s += segSize) {
    const e = Math.min(end, s + segSize - 1)
    let best = -1
    let bestScore = 0
    let hits = 0
    let firstNonEmpty = -1
    for (let i = s; i <= e; i += 1) {
      if (scores[i] > 0) hits += 1
      if (firstNonEmpty < 0 && lines[i] && lines[i].trim()) firstNonEmpty = i
      if (scores[i] > bestScore) { bestScore = scores[i]; best = i }
    }
    const repIdx = best >= 0 ? best : firstNonEmpty
    const rep = repIdx >= 0 ? String(lines[repIdx]).trim().replace(/\s+/g, ' ') : ''
    segs.push({
      from: s + 1,
      to: e + 1,
      lines: e - s + 1,
      hits,
      rep: rep.length > labelMax ? `${rep.slice(0, labelMax)}…` : rep,
    })
  }
  return segs
}

// 从中间区挑"重点行"：按分数降序选，受字符预算约束；相邻行合并成区间
// 日志行的"模板化"键：抹掉时间戳/id/数字后相同 → 视为同一类事件。
// 只在 key 足够长（>=24 字符）时才当作重复，避免把所有短行都折叠成一条。
function templateKey(line) {
  const k = String(line)
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?/g, '<ts>')
    .replace(/\b[0-9a-f]{8,}\b/gi, '<id>')
    .replace(/\b\d+(?:\.\d+)?\b/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
  return k.length >= 24 ? k.slice(0, 120) : ''
}

function pickCritical(lines, scores, fromIdx, toIdx, budgetChars, opts = {}) {
  const maxLines = Math.max(0, opts.maxLines ?? 14)
  const lineMax = Math.max(40, opts.lineMax ?? 220)
  const cand = []
  for (let i = fromIdx; i <= toIdx; i += 1) {
    if (scores[i] >= (opts.minScore ?? 25)) cand.push(i)
  }
  if (!cand.length) return []
  // 排序：先按分数降序，同分按位置靠前（错误通常在后面，但尾部本来就会被保留）
  cand.sort((a, b) => scores[b] - scores[a] || a - b)
  const picked = []
  const dup = new Map() // 模板 → 首条下标
  const extra = new Map() // 首条下标 → 同模板重复条数
  let used = 0
  for (const i of cand) {
    if (picked.length >= maxLines) break
    const len = Math.min(lineMax, lines[i].length) + 12
    if (used + len > budgetChars) continue
    // 重复模板只在"密集模式"折叠（opts.dedupe），普通输出保持原样
    if (opts.dedupe) {
      const key = templateKey(lines[i])
      if (key) {
        const first = dup.get(key)
        if (first !== undefined) {
          extra.set(first, (extra.get(first) ?? 0) + 1)
          continue
        }
        dup.set(key, i)
      }
    }
    picked.push(i)
    used += len
  }
  if (!picked.length) return []
  picked.sort((a, b) => a - b)
  // 合并相邻行（间隔 <= 2）
  const runs = []
  for (const i of picked) {
    const last = runs[runs.length - 1]
    if (last && i <= last.to + 2) last.to = i
    else runs.push({ from: i, to: i })
  }
  return runs.map((r) => ({
    from: r.from + 1,
    to: r.to + 1,
    lines: lines.slice(r.from, r.to + 1).map((l, k) => {
      const n = extra.get(r.from + k) ?? 0
      const body = l.length > lineMax ? `${l.slice(0, lineMax)}…` : l
      return n ? `${body}  (+${n} 条同模板)` : body
    }),
  }))
}

module.exports = { scoreLine, scoreLines, coverageSegments, pickCritical, templateKey, RE, SCORE }
