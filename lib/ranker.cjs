// ranker.cjs — 轻量行级排序器（纯 JS：GBDT + 小 MLP 集成，模型在 ranker-weights.json / ranker-mlp.json）
//
// 训练口径：同一会话里被截断的工具结果，哪些"行"在后续步骤又被引用/复制过。
// 推理只在中间区候选行上打分（GBDT 与多随机种子 MLP 概率平均后各占一半混合）；
// 按"概率 / 占用字符"密度排序，规则（报错/失败/退出码）
// 作为保底分数叠加；模型缺失或异常时整个模块 fail-open，由 salience.cjs 的规则挑选接管。

const S = require('./salience.cjs')

const RE_PATHS = [
  ['fatal', /(^|\s)(fatal|panic|traceback)\b|Unhandled (?:rejection|exception)/i],
  ['error', /(^|\s)(error|exception|failed|failure)\b|ERR!|\berror\[/i],
  ['exitBad', /\[exit code:?\s*-?[1-9]\d*\]/i],
  ['testFail', /^\s*(?:FAIL|✗|×|not ok)\b|Tests?:\s+\d+\s+failed/i],
  ['stack', /^\s+at\s+\S+.*(?:\(\S*:\d+:\d+\)|:\d+:\d+$)|^\s*File "[^"]+", line \d+/],
  ['missing', /\b(not found|cannot find|no such file|is not defined|undefined is not|EADDRINUSE|EACCES|ENOENT|TypeError|ReferenceError|SyntaxError)\b/i],
  ['fileLine', /(?:[A-Za-z]:)?[\\/][\w./\\-]*\.\w{1,6}:\d+/],
  ['todo', /\b(TODO|FIXME|HACK|XXX)\b/],
  ['warn', /\b(warn(?:ing)?|deprecated)\b/i],
  ['diffHunk', /^@@ .* @@/],
]

const BASE_FEATURES = {
  pos: (s, m, i) => (m.n <= 1 ? 0 : i / (m.n - 1)),
  fromEnd: (s, m, i) => (m.n <= 1 ? 0 : (m.n - 1 - i) / (m.n - 1)),
  first: (s, m, i) => (i === 0 ? 1 : 0),
  last: (s, m, i) => (i === m.n - 1 ? 1 : 0),
  logTextLen: (s, m) => Math.min(1, Math.log1p(m.bodyLen) / 12),
  logLines: (s, m) => Math.min(1, Math.log1p(m.n) / 8),
  capRatio: (s, m) => Math.min(1, (m.bodyLen / m.cap - 1) / 3),
  isPwsh: (s, m) => (m.tool === 'pwsh' ? 1 : 0),
  isGrep: (s, m) => (m.tool === 'grep' ? 1 : 0),
  isOtherTool: (s, m) => (m.tool !== 'pwsh' && m.tool !== 'grep' ? 1 : 0),
  eligible: (s) => (s.len >= 16 && s.len <= 500 && !s.sep ? 1 : 0),
  lenNorm: (s) => Math.min(1, s.len / 160),
  veryLong: (s) => (s.len > 300 ? 1 : 0),
  shortLine: (s) => (s.len < 40 ? 1 : 0),
  indent: (s) => Math.min(1, s.indent / 12),
  indentAny: (s) => (s.indent > 0 ? 1 : 0),
  emptyLine: (s) => (s.len === 0 ? 1 : 0),
  slash: (s) => (s.t.includes('/') ? 1 : 0),
  backslash: (s) => (s.t.includes('\\') ? 1 : 0),
  drivePath: (s) => (/[A-Za-z]:[\\/]/.test(s.t) ? 1 : 0),
  fileExt: (s) => (/\.[A-Za-z0-9]{1,6}(?:$|[\s"'\`),;:\]}])/.test(s.t) ? 1 : 0),
  url: (s) => (/https?:\/\//.test(s.t) ? 1 : 0),
  pkgName: (s) => (/^[A-Za-z][\w-]*(?:\.[\w-]+){2,}$/.test(s.t) ? 1 : 0),
  identOnly: (s) => (/^[A-Za-z_$][\w$./:-]*$/.test(s.t) && s.len >= 6 ? 1 : 0),
  keyValue: (s) => (/^[\w.$/-]+\s*=\s*\S/.test(s.t) ? 1 : 0),
  colon: (s) => (s.t.includes(':') ? 1 : 0),
  quote: (s) => (/["'\`]/.test(s.t) ? 1 : 0),
  bracket: (s) => (/[()[\]{}]/.test(s.t) ? 1 : 0),
  comma: (s) => (s.t.includes(',') ? 1 : 0),
  semicolon: (s) => (s.t.includes(';') ? 1 : 0),
  digit: (s) => (/\d/.test(s.t) ? 1 : 0),
  underscore: (s) => (s.t.includes('_') ? 1 : 0),
  hyphen: (s) => (s.t.includes('-') ? 1 : 0),
  comment: (s) => (/^\s*(#|\/\/|\/\*|\*)/.test(s.t) ? 1 : 0),
  codeKeyword: (s) => (/^(?:import|from|const|let|var|function|def|class|return|if|for|while|async|await|export|package|using|#include|public|private|static|struct|fn|func|type|interface|enum|switch|case|try|catch|except|raise|throw|new)\b/.test(s.t) ? 1 : 0),
  funcCall: (s) => (/\b[A-Za-z_$][\w$]*\s*\(/.test(s.t) ? 1 : 0),
  assign: (s) => (/(?:^|[^=!<>])=(?!=)/.test(s.t) ? 1 : 0),
  arrow: (s) => (s.t.includes('=>') ? 1 : 0),
  jsonish: (s) => (/"[^"]+"\s*:/.test(s.t) ? 1 : 0),
  diffAddRemove: (s) => (/^[+-](?![+-]{2})/.test(s.t) ? 1 : 0),
  diffHeader: (s) => (/^(?:\+\+\+|---)\s/.test(s.t) ? 1 : 0),
  dashLabel: (s) => (/^-{2,}\s+\S+/.test(s.t) ? 1 : 0),
  tableSep: (s) => (/^[-=_|+: ]+$/.test(s.t) ? 1 : 0),
  upperRatio: (s) => Math.min(1, s.upper / Math.max(1, s.len)),
  digitRatio: (s) => Math.min(1, s.digits / Math.max(1, s.len)),
  nonAsciiRatio: (s) => Math.min(1, s.nonAscii / Math.max(1, s.len)),
  spaceRatio: (s) => Math.min(1, s.spaces / Math.max(1, s.len)),
  punctRatio: (s) => Math.min(1, s.punct / Math.max(1, s.len)),
  wordCount: (s) => Math.min(1, Math.log1p(s.words) / 4),
  ruleScore: (s) => s.ruleScore / 120,
  hasRule: (s) => (s.ruleScore > 0 ? 1 : 0),
  repeatedTemplate: (s) => (s.tplCount > 1 ? 1 : 0),
  tplFreq: (s) => Math.min(1, Math.log1p(s.tplCount) / 3),
  startsUpper: (s) => (s.t && /^[A-Z]/.test(s.t) ? 1 : 0),
  criticalWord: (s) => (/\b(critical|important|required|must|summary|total|result|status|success|passed)\b/i.test(s.t) ? 1 : 0),
  jsonKey: (s) => (/^\s*"[^"]+"\s*:/.test(s.t) ? 1 : 0),
  ansi: (s) => (/\x1b\[/.test(s.t) ? 1 : 0),
  uniqTokenRatio: (s) => s.uniqRatio || 0,
  rareTokenLen: (s) => s.rareLen || 0,
  blockStart: (s) => s.blockStart || 0,
  longToken: (s) => (/\b[A-Za-z_][A-Za-z0-9_]{10,}\b/.test(s.t) ? 1 : 0),
}

const FEATURE_FNS = { ...BASE_FEATURES }
for (const [name, re] of RE_PATHS) FEATURE_FNS['re_' + name] = (s) => (re.test(s.t) ? 1 : 0)
const FEATURES = Object.keys(FEATURE_FNS)
const FEATURE_LIST = FEATURES.map((n) => FEATURE_FNS[n])

function validTree(n, depth) {
  if (!Array.isArray(n)) return false
  if (n.length === 1) return typeof n[0] === 'number' && Number.isFinite(n[0])
  if (n.length !== 4 || depth > 16) return false
  return Number.isInteger(n[0]) && n[0] >= 0 && n[0] < FEATURES.length &&
    typeof n[1] === 'number' && Number.isFinite(n[1]) && validTree(n[2], depth + 1) && validTree(n[3], depth + 1)
}

let MODEL = null
try {
  const raw = require('./ranker-weights.json')
  if (raw && raw.kind === 'gbdt' && Number.isFinite(raw.base) && Array.isArray(raw.trees) && raw.trees.length > 0 &&
      Array.isArray(raw.features) && raw.features.length === FEATURES.length &&
      raw.features.every((name, idx) => name === FEATURES[idx]) &&
      raw.trees.every((t) => validTree(t, 0))) {
    MODEL = { base: raw.base, trees: raw.trees }
  }
} catch {}

function decodeInt8(b64) {
  const buf = Buffer.from(b64, 'base64')
  return new Int8Array(buf.buffer, buf.byteOffset, buf.byteLength)
}

// MLP 集成（ranker-mlp.json）：多随机种子小网络概率平均，再与 GBDT 概率混合。
// 权重 int8 按输出列量化 + base64；加载时把 (x-mean)/std 融进第一层，校验失败 fail-open。
function buildMlpModel(raw) {
  if (!raw || raw.kind !== 'mlp-ensemble' || raw.version !== 1) return null
  if (!Array.isArray(raw.models) || !raw.models.length || !Array.isArray(raw.arch)) return null
  if (!Array.isArray(raw.features) || raw.features.length !== FEATURES.length ||
      !raw.features.every((name, idx) => name === FEATURES[idx])) return null
  const F = FEATURES.length
  const h1 = raw.arch[1]
  const h2 = raw.arch[2]
  if (raw.arch[0] !== F || !Number.isInteger(h1) || !Number.isInteger(h2) || h1 < 1 || h1 > 256 || h2 < 1 || h2 > 256) return null
  const blend = typeof raw.blend === 'number' && raw.blend >= 0 && raw.blend <= 1 ? raw.blend : 0.5
  const models = []
  for (const m of raw.models) {
    if (!m || typeof m.w1 !== 'string' || typeof m.w2 !== 'string' || typeof m.w3 !== 'string') return null
    if (!Array.isArray(m.mean) || m.mean.length !== F || !Array.isArray(m.std) || m.std.length !== F) return null
    if (!Array.isArray(m.s1) || m.s1.length !== h1 || !Array.isArray(m.s2) || m.s2.length !== h2) return null
    if (!Array.isArray(m.b1) || m.b1.length !== h1 || !Array.isArray(m.b2) || m.b2.length !== h2) return null
    if (!Number.isFinite(m.s3) || !Number.isFinite(m.b3)) return null
    if (m.mean.some((v) => !Number.isFinite(v)) || m.std.some((v) => !Number.isFinite(v))) return null
    if (m.s1.some((v) => !Number.isFinite(v)) || m.s2.some((v) => !Number.isFinite(v))) return null
    if (m.b1.some((v) => !Number.isFinite(v)) || m.b2.some((v) => !Number.isFinite(v))) return null
    const q1 = decodeInt8(m.w1)
    const q2 = decodeInt8(m.w2)
    const q3 = decodeInt8(m.w3)
    if (q1.length !== F * h1 || q2.length !== h1 * h2 || q3.length !== h2) return null
    const w1 = new Float32Array(F * h1)
    const b1 = new Float32Array(h1)
    for (let c = 0; c < h1; c += 1) {
      let bias = m.b1[c]
      for (let j = 0; j < F; j += 1) {
        const sd = m.std[j] || 1
        const w = (q1[j * h1 + c] * m.s1[c]) / sd
        w1[j * h1 + c] = w
        bias -= w * m.mean[j]
      }
      b1[c] = bias
    }
    const w2 = new Float32Array(h1 * h2)
    for (let c = 0; c < h2; c += 1) for (let j = 0; j < h1; j += 1) w2[j * h2 + c] = q2[j * h2 + c] * m.s2[c]
    const w3 = new Float32Array(h2)
    for (let j = 0; j < h2; j += 1) w3[j] = q3[j] * m.s3
    models.push({ w1, b1, w2, b2: Float32Array.from(m.b2), w3, b3: m.b3 })
  }
  return { blend, h1, h2, models, hid1: new Float32Array(h1), hid2: new Float32Array(h2) }
}

let MLP = null
try {
  MLP = buildMlpModel(require('./ranker-mlp.json'))
} catch {}
const available = !!MODEL || !!MLP
const BLEND = MLP ? MLP.blend : 0

function mlpScore(vals) {
  const { h1, h2, models, hid1, hid2 } = MLP
  let sum = 0
  for (const m of models) {
    hid1.set(m.b1)
    for (let j = 0; j < vals.length; j += 1) {
      const x = vals[j]
      if (x === 0) continue
      const base = j * h1
      for (let c = 0; c < h1; c += 1) hid1[c] += x * m.w1[base + c]
    }
    hid2.set(m.b2)
    for (let j = 0; j < h1; j += 1) {
      const x = hid1[j] > 0 ? hid1[j] : 0
      if (x === 0) continue
      const base = j * h2
      for (let c = 0; c < h2; c += 1) hid2[c] += x * m.w2[base + c]
    }
    let z = m.b3
    for (let j = 0; j < h2; j += 1) if (hid2[j] > 0) z += hid2[j] * m.w3[j]
    sum += sigmoid(z)
  }
  return sum / models.length
}

function templateCounts(lines) {
  const tpl = new Map()
  for (const l of lines) {
    const k = S.templateKey(l)
    if (k) tpl.set(k, (tpl.get(k) || 0) + 1)
  }
  return tpl
}

function buildStats(lines, ruleScores) {
  const tpl = templateCounts(lines)
  const toksOf = lines.map((l) => l.match(/[A-Za-z_][A-Za-z0-9_-]{3,}/g) || [])
  const df = new Map()
  for (const toks of toksOf) for (const tok of new Set(toks)) df.set(tok, (df.get(tok) || 0) + 1)
  const stats = new Array(lines.length)
  let prevIndent = 0
  let prevBlank = true
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]
    const t = raw.replace(/\r$/, '').trim()
    const indent = (raw.match(/^\s*/) || [''])[0].length
    let uniq = 0
    let rareLen = 0
    for (const tok of new Set(toksOf[i])) {
      if (df.get(tok) === 1) {
        uniq += 1
        if (tok.length > rareLen) rareLen = tok.length
      }
    }
    const k = S.templateKey(raw)
    stats[i] = {
      raw,
      t,
      len: t.length,
      sep: t.length === 0 ? false : /^[-=_*#|+ ]+$/.test(t),
      indent,
      upper: (t.match(/[A-Z]/g) || []).length,
      digits: (t.match(/\d/g) || []).length,
      nonAscii: (t.match(/[^\x00-\x7f]/g) || []).length,
      spaces: (t.match(/\s/g) || []).length,
      punct: (t.match(/[^\w\s]/g) || []).length,
      words: t.split(/\s+/).filter(Boolean).length,
      ruleScore: ruleScores[i] || 0,
      tplCount: k ? tpl.get(k) || 1 : 0,
      uniqRatio: toksOf[i].length ? Math.min(1, uniq / toksOf[i].length) : 0,
      rareLen: Math.min(1, rareLen / 24),
      blockStart: i === 0 || prevBlank || prevIndent < indent ? 1 : 0,
    }
    prevIndent = indent
    prevBlank = t === ''
  }
  return stats
}

function sigmoid(z) {
  if (z > 30) return 1
  if (z < -30) return 0
  return 1 / (1 + Math.exp(-z))
}

function isEligible(raw) {
  const t = raw.replace(/\r$/, '').trim()
  if (t.length < 16 || t.length > 500) return false
  return !/^[-=_*#|+ ]+$/.test(t)
}

// 只给中间区候选行打分；候选 = 可复用长度的普通行，或规则命中的行（规则保底）。
// 返回 Float64Array：非候选行是 -1。
function scoreRange(lines, ruleScores, meta, from, to) {
  const out = new Float64Array(lines.length).fill(-1)
  if ((!MODEL && !MLP) || from > to) return out
  const stats = buildStats(lines, ruleScores)
  const vals = new Float64Array(FEATURES.length)
  for (let i = from; i <= to; i += 1) {
    const rule = ruleScores[i] || 0
    if (!isEligible(lines[i]) && rule < 50) continue
    const stat = stats[i]
    for (let j = 0; j < FEATURE_LIST.length; j += 1) vals[j] = FEATURE_LIST[j](stat, meta, i)
    let pg = -1
    if (MODEL) {
      let z = MODEL.base
      for (const tree of MODEL.trees) {
        let node = tree
        while (node.length === 4) node = vals[node[0]] <= node[1] ? node[2] : node[3]
        z += node[0]
      }
      if (Number.isFinite(z)) pg = sigmoid(z)
    }
    const pm = MLP ? mlpScore(vals) : -1
    let p = -1
    if (pg >= 0 && pm >= 0) p = BLEND * pg + (1 - BLEND) * pm
    else if (pg >= 0) p = pg
    else if (pm >= 0) p = pm
    if (!Number.isFinite(p)) continue
    out[i] = p
  }
  return out
}

function pickLearned(lines, ruleScores, fromIdx, toIdx, budgetChars, opts = {}) {
  const maxLines = Math.max(0, opts.maxLines ?? 100)
  const lineMax = Math.max(40, opts.lineMax ?? 220)
  const meta = {
    bodyLen: opts.bodyLen ?? lines.join('\n').length,
    n: lines.length,
    cap: opts.cap ?? 2500,
    tool: opts.tool ?? 'unknown',
  }
  const scores = opts._scores || scoreRange(lines, ruleScores, meta, fromIdx, toIdx)
  const cand = []
  for (let i = fromIdx; i <= toIdx; i += 1) {
    if (scores[i] < 0) continue
    const score = Math.max(scores[i], (ruleScores[i] || 0) / 120)
    const rawLen = lines[i].length
    cand.push({ i, key: score * rawLen / Math.pow(rawLen + 1, 1.5) })
  }
  if (!cand.length) return []
  cand.sort((a, b) => b.key - a.key || a.i - b.i)
  const picked = []
  let used = 0
  for (const c of cand) {
    if (picked.length >= maxLines) break
    const len = Math.min(lineMax, lines[c.i].length) + 1
    if (used + len > budgetChars) continue
    picked.push(c.i)
    used += len
  }
  if (!picked.length) return []
  picked.sort((a, b) => a - b)
  const runs = []
  for (const i of picked) {
    const last = runs[runs.length - 1]
    if (last && i <= last.to + 2) last.to = i
    else runs.push({ from: i, to: i })
  }
  return runs.map((r) => ({
    from: r.from + 1,
    to: r.to + 1,
    lines: lines.slice(r.from, r.to + 1).map((l) => (l.length > lineMax ? `${l.slice(0, lineMax)}…` : l)),
  }))
}

module.exports = { available, FEATURES, scoreRange, pickLearned, isEligible }
