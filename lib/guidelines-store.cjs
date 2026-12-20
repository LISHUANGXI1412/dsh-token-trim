// Token 效率约定的持久化（设置页编辑 ↔ guidelines-host 注入）。
// 存储：~/.dsh/token-trim/guidelines.json = { text, updatedAt }；文件不存在或文本为空 = 用内置默认。
// guidelines-host 取文本时先比对文件签名（mtime+size），只有签名变了才重读：
// 平时返回值保持静态（不触发 in-history 的 system 更新）；设置页保存后下一步生效，无需重启。
const { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync, unlinkSync, statSync } = require('node:fs')
const { homedir } = require('node:os')
const path = require('node:path')

const MAX_CHARS = 8000

const DEFAULT_RULES = [
  '## Token 效率约定',
  '- 结论先行；不复述代码、不贴整文件、不复述已读内容；改动只给摘要和验证结果。',
  '- 独立工具调用尽量一次并行发出，合并命令；不做无意义的多轮试探。',
  '- 读文件优先 grep/glob/offset/limit 或 guard_query，不整读大文件；写文件优先局部编辑，批量生成交给脚本。',
  '- 只做任务要求的验证，跑最小相关测试，不重复跑同一验证；报错先定位再改。',
  '- 不主动写额外文档、长报告或背景解释，除非用户明确要求。',
  '- 长任务步数较多时提醒用户分阶段或开新会话。',
].join('\n')

function resolveFile(file) {
  return typeof file === 'string' && file.trim() ? path.resolve(file.trim()) : path.join(homedir(), '.dsh', 'token-trim', 'guidelines.json')
}

function signature(file) {
  try {
    const s = statSync(resolveFile(file))
    return `${s.mtimeMs}:${s.size}`
  } catch {
    return ''
  }
}

function clean(text) {
  return typeof text === 'string' ? text.replace(/\r\n?/g, '\n').trim() : ''
}

function read(file) {
  const target = resolveFile(file)
  const status = { text: DEFAULT_RULES, custom: false, defaultText: DEFAULT_RULES, path: target, updatedAt: null, maxChars: MAX_CHARS }
  try {
    if (!existsSync(target)) return status
    const parsed = JSON.parse(readFileSync(target, 'utf8'))
    const text = clean(parsed && parsed.text)
    if (Number.isFinite(parsed && parsed.updatedAt)) status.updatedAt = parsed.updatedAt
    if (text && text !== DEFAULT_RULES) {
      status.text = text
      status.custom = true
    }
  } catch {}
  return status
}

function write(file, text) {
  const target = resolveFile(file)
  const next = clean(text)
  if (next.length > MAX_CHARS) throw new Error(`约定文本过长（${next.length} 字，最多 ${MAX_CHARS} 字）`)
  // 空文本或与默认相同 = 恢复默认：删掉自定义文件，回到内置文本
  if (!next || next === DEFAULT_RULES) {
    try {
      if (existsSync(target)) unlinkSync(target)
    } catch {}
    return read(target)
  }
  mkdirSync(path.dirname(target), { recursive: true })
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, `${JSON.stringify({ text: next, updatedAt: Date.now() }, null, 2)}\n`, 'utf8')
  renameSync(tmp, target)
  return read(target)
}

module.exports = { DEFAULT_RULES, MAX_CHARS, resolveFile, signature, read, write }
