// compaction-prompt.cjs — 在 `llm/stream` 上替换"压缩摘要"那条请求的指令（不改 core）
//
// 为什么能这么做：compaction-basic 把摘要指令作为**最后一条 user 消息**追加在
// 重放的会话前缀之后（lib/index.js:305-311），整条请求带 `purpose: "compaction"`，
// 并且 `ctx.llm.stream(options)` 会经过 `llm/stream` waterfall，`adapterStream(options, …)`
// 用的就是同一个 options 引用（dsh-llm lib/index.js:2401-2402）。所以在 waterfall 里
// 就地换掉最后一条消息的文本 = 换掉摘要提示词，不动 app.asar、不 fork 后端。
//
// 失败开放：任何结构不符（不是 compaction 请求、找不到指令消息、对象被冻结）都原样放行。

// 压缩指令的识别标记（从后往前找最后一条含标记的 user 消息）。
// - 旧版（dsh <= 0.2.x）：'You are now acting as a compaction engine …'
// - 新版（dsh 0.3.0-rc.1 / compaction-basic COMPACTION_INSTRUCTION）：
//   'You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary …'
// 只认旧标记会让 layered 模式在新版上静默失效（findDirective 返回 null → 原样放行），
// 所以两代指令都要认；以后上游再改文案时在这里补一个片段即可。
const MARKER = 'acting as a compaction engine'
const MARKERS = [MARKER, 'CONTEXT CHECKPOINT COMPACTION', 'Create a handoff summary for another LLM']
const TAG_OPEN = '<compacted-summary>'
const TAG_CLOSE = '</compacted-summary>'

// 分层版指令：保留原有 8 段结构（下游检查点消费方按文本处理，结构保持一致最稳），
// 前面加"先分档再写"的指令，并把"哪些必须逐字保留"写成可执行规则。
const LAYERED_INSTRUCTION = [
  'You are now acting as a compaction engine for this AI coding assistant. Condense the conversation ABOVE into a compact checkpoint that lets another model resume the work with no loss of essential context.',
  '',
  'FIRST tier the material, THEN write the checkpoint. Do not skip the tiering step:',
  '- MUST-KEEP (verbatim): explicit user instructions and constraints; decisions and the reason behind them; exact file paths, commands, identifiers, version numbers, error strings and numeric values; the current task state (what is done, what is in progress, what is blocked); failed approaches that must not be retried.',
  '- CONDENSE (one terse bullet): exploration, reasoning, intermediate measurements.',
  '- DROP (do not mention): repeated tool output, superseded attempts, progress noise, restated background.',
  '',
  'Output EXACTLY the Markdown structure below: keep every section, in order. Use terse bullets, not prose paragraphs. Write "(none)" for an empty section — never drop a section.',
  '',
  '## Primary Request and Intent',
  '- [the user\'s original and evolving goals; quote verbatim where the exact wording matters]',
  '',
  '## Key Technical Concepts',
  '- [technologies, frameworks, patterns, and conventions in play]',
  '',
  '## Files and Code',
  '- [exact path: why it matters, key changes or snippets]',
  '',
  '## Errors and Fixes',
  '- [error: how it was resolved, plus any related user feedback]',
  '',
  '## Pending Jobs',
  '- [explicitly requested work not yet completed]',
  '',
  '## Current Work',
  '- [precisely what was in progress at this checkpoint]',
  '',
  '## Next Step',
  '- [the single next action, directly in line with the most recent request, or "(none)"]',
  '',
  '## Critical Context',
  '- [decisions and their rationale, constraints, user preferences, open questions, data needed to continue]',
  '',
  'Rules:',
  '- Write concise English engineering prose. Preserve exact file paths, commands, error strings, identifiers, numeric values, function signatures, and syntax fragments.',
  '- Capture user feedback and explicit instructions faithfully, especially corrections. A later instruction that supersedes an earlier one: keep only the later one, and say it supersedes.',
  '- Do NOT mention this summarization request or that the context was compacted.',
  '- Output only the checkpoint text: do not call any tool or take any other action.',
  `- If the conversation already contains a ${TAG_OPEN} block, it is a PRIOR checkpoint. Do not copy it forward verbatim: preserve still-true facts, drop stale ones, and merge newer information into a single consolidated summary under the same structure.`,
  '- If a detail is uncertain, keep the exact fragment and mark it "(unverified)" instead of paraphrasing it away.',
].join('\n')

function textOf(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n')
}

// 找到"压缩指令"那条消息：从后往前，最后一条 user 且文本含任一标记
function findDirective(messages) {
  if (!Array.isArray(messages)) return null
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]
    if (m?.role !== 'user') continue
    const text = textOf(m)
    if (!MARKERS.some((marker) => text.includes(marker))) continue
    return { index: i, message: m, text }
  }
  return null
}

// 在 waterfall 里就地替换。返回是否改成功（失败开放）。
function rewriteCompactionInstruction(options, instruction = LAYERED_INSTRUCTION) {
  try {
    if (!options || options.purpose !== 'compaction') return false
    const found = findDirective(options.messages)
    if (!found) return false
    const replacement = {
      role: 'user',
      content: [{ type: 'text', text: instruction }],
    }
    // 整体换数组最稳：消息对象可能是 deepFreeze 的，改字段会抛
    const next = options.messages.slice()
    next[found.index] = replacement
    options.messages = next
    return options.messages[found.index] === replacement
  } catch {
    try {
      // 数组本身被冻结时的退路：原地替换元素（不改被冻结的消息对象）
      const idx = findDirective(options.messages)?.index
      if (idx == null) return false
      options.messages[idx] = { role: 'user', content: [{ type: 'text', text: instruction }] }
      return true
    } catch {
      return false
    }
  }
}

// 只读：判断一条请求是不是压缩摘要请求
function isCompactionRequest(options) {
  return Boolean(options && options.purpose === 'compaction' && findDirective(options.messages))
}

module.exports = {
  LAYERED_INSTRUCTION,
  MARKER,
  MARKERS,
  TAG_OPEN,
  TAG_CLOSE,
  findDirective,
  rewriteCompactionInstruction,
  isCompactionRequest,
}
