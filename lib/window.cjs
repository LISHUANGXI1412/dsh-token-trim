// 上下文窗口（compaction 阈值）的读取/写回：不依赖 dsh-context-kit。
//
// 阈值实际存在 profile 的 cordis.patch.yml 里，形如：
//   - id: compaction-basic
//     config:
//       thresholdRatio: 0.4
//       retainRatio: 0.08
// 一个 profile 里可能有多个 preset 块各有一份（cordis / standard），
// 所以写入时必须**按 compaction-basic 行分块**替换，不能全文件盲改。
const { existsSync, readFileSync, writeFileSync, renameSync, copyFileSync, mkdirSync, readdirSync, statSync } = require('node:fs')
const { homedir } = require('node:os')
const path = require('node:path')

const PATCH_FILE = 'cordis.patch.yml'
const DEFAULTS = {
  contextWindow: 1048576,
  maxOutputTokens: 256000,
  headroomTokens: 65536,
  thresholdRatio: 0.5,
  retainRatio: 0.16,
}

const finite = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

// 行 → { indent, rowIndent }，只在 compaction-basic 块内部找 knob
function blockRanges(lines) {
  const blocks = []
  const rowRe = /^(\s*)-\s+id:\s*compaction-basic\s*$/
  for (let i = 0; i < lines.length; i += 1) {
    const m = rowRe.exec(lines[i])
    if (!m) continue
    const rowIndent = m[1]
    let end = lines.length
    for (let j = i + 1; j < lines.length; j += 1) {
      const line = lines[j]
      if (!line.trim()) continue
      const indent = line.match(/^\s*/)[0]
      // 同级或更外层的下一个条目 → 块结束
      if (indent.length <= rowIndent.length && /^\s*-\s/.test(line)) { end = j; break }
    }
    blocks.push({ start: i, end })
  }
  return blocks
}

/** 从补丁文本里读阈值：返回第一份，并带上块数与是否一致。 */
function readKnobs(text) {
  const lines = String(text ?? '').split('\n')
  const blocks = blockRanges(lines)
  const found = []
  for (const b of blocks) {
    let threshold
    let retain
    for (let i = b.start + 1; i < b.end; i += 1) {
      const t = /^(\s*)thresholdRatio:\s*([0-9.]+)\s*$/.exec(lines[i])
      if (t) threshold = Number(t[2])
      const r = /^(\s*)retainRatio:\s*([0-9.]+)\s*$/.exec(lines[i])
      if (r) retain = Number(r[2])
    }
    found.push({ threshold, retain })
  }
  const first = found.find((f) => f.threshold !== undefined || f.retain !== undefined) ?? {}
  return {
    blocks: blocks.length,
    thresholdRatio: first.threshold,
    retainRatio: first.retain,
    all: found,
    consistent: found.every((f) => f.threshold === first.threshold && f.retain === first.retain),
  }
}

/** 写回：只替换 compaction-basic 块内的值，其它字节原样保留。 */
function writeKnobs(text, { thresholdRatio, retainRatio }) {
  const lines = String(text ?? '').split('\n')
  const blocks = blockRanges(lines)
  let changed = 0
  let touchedBlocks = 0
  for (const b of blocks) {
    let touched = false
    for (let i = b.start + 1; i < b.end; i += 1) {
      const t = /^(\s*)thresholdRatio:\s*([0-9.]+)\s*$/.exec(lines[i])
      if (t && finite(thresholdRatio) !== undefined) {
        lines[i] = `${t[1]}thresholdRatio: ${thresholdRatio}`
        touched = true
        changed += 1
      }
      const r = /^(\s*)retainRatio:\s*([0-9.]+)\s*$/.exec(lines[i])
      if (r && finite(retainRatio) !== undefined) {
        lines[i] = `${r[1]}retainRatio: ${retainRatio}`
        touched = true
        changed += 1
      }
    }
    if (touched) touchedBlocks += 1
  }
  return { text: lines.join('\n'), replaced: changed, blocks: blocks.length, touchedBlocks }
}

/** 阈值 + 窗口 → 触发点/保留量（与 compaction-basic 的算法一致）。 */
function triggersFor({ contextWindow, maxOutputTokens, headroomTokens, thresholdRatio, retainRatio }) {
  const cw = finite(contextWindow) ?? DEFAULTS.contextWindow
  const maxOut = finite(maxOutputTokens) ?? DEFAULTS.maxOutputTokens
  const headroom = finite(headroomTokens) ?? DEFAULTS.headroomTokens
  const ratio = finite(thresholdRatio) ?? DEFAULTS.thresholdRatio
  const retain = finite(retainRatio) ?? DEFAULTS.retainRatio
  const byRatio = Math.floor(cw * ratio)
  const byBudget = cw - maxOut - headroom
  return {
    contextWindow: cw,
    thresholdRatio: ratio,
    retainRatio: retain,
    triggerTokens: Math.max(0, Math.min(byRatio, byBudget)),
    retainTokens: Math.max(0, Math.floor(cw * retain)),
  }
}

function profileUsesPackage(dir, packageName) {
  try {
    const manifest = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'))
    const deps = manifest?.dependencies
    const bundles = manifest?.dsh?.profile?.bundles
    return Boolean(
      (deps && typeof deps === 'object' && Object.prototype.hasOwnProperty.call(deps, packageName)) ||
        (Array.isArray(bundles) && bundles.includes(packageName)),
    )
  } catch {
    return false
  }
}

/** 找 profile 目录：config > 环境变量 > 启动参数 > 模块路径 > 显式名字 > 启用本插件的 profile > 唯一 profile。 */
function resolveProfileDir({ config = {}, moduleUrl, home = homedir(), env = process.env, argv = process.argv } = {}) {
  const base = env.DSH_HOME ? path.resolve(env.DSH_HOME) : path.join(home, '.dsh')
  if (config.profileDir) return { dir: path.resolve(config.profileDir), via: 'config.profileDir' }
  if (env.DSH_PROFILE_DIR) return { dir: path.resolve(env.DSH_PROFILE_DIR), via: 'env.DSH_PROFILE_DIR' }
  for (const raw of argv ?? []) {
    if (typeof raw !== 'string') continue
    const m = /[\\/]profiles[\\/]([^\\/]+)[\\/]?$/.exec(raw)
    if (!m) continue
    const candidate = path.resolve(raw)
    if (existsSync(path.join(candidate, 'package.json'))) return { dir: candidate, via: 'process.argv' }
  }
  if (moduleUrl) {
    const m = /[\\/]profiles[\\/]([^\\/]+)[\\/]/.exec(moduleUrl)
    if (m) {
      const candidate = path.join(base, 'profiles', m[1])
      if (existsSync(candidate)) return { dir: candidate, via: 'module path' }
    }
  }
  if (typeof config.profile === 'string' && config.profile.trim()) {
    const named = path.join(base, 'profiles', config.profile.trim())
    if (existsSync(named)) return { dir: named, via: `profiles/${config.profile.trim()}` }
  }
  const root = path.join(base, 'profiles')
  const names = existsSync(root)
    ? readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() && e.name !== 'node_modules').map((e) => e.name)
    : []
  const owners = names.filter((name) => profileUsesPackage(path.join(root, name), 'dsh-token-trim'))
  if (owners.length === 1) return { dir: path.join(root, owners[0]), via: '启用本插件的 profile' }
  if (names.length === 1) return { dir: path.join(root, names[0]), via: '唯一 profile' }
  throw new Error(`找不到 DSH profile 目录${names.length ? `（候选: ${owners.length > 1 ? owners.join(', ') : names.join(', ')}）` : ''}；请在插件配置里设置 profileDir`)
}

function readPatch(profileDir) {
  const patchPath = path.join(profileDir, PATCH_FILE)
  if (!existsSync(patchPath)) throw new Error(`profile 里没有 ${PATCH_FILE}: ${patchPath}`)
  return { patchPath, text: readFileSync(patchPath, 'utf8') }
}

/** 写回补丁：先写临时文件再 rename，失败时原文件不变；保留一份 .bak。 */
function saveKnobs(profileDir, knobs) {
  const { patchPath, text } = readPatch(profileDir)
  const result = writeKnobs(text, knobs)
  if (!result.replaced) {
    return { changed: false, replaced: 0, patchPath, ...result, reason: '没有找到可写的 thresholdRatio/retainRatio（可能不是托管块格式）' }
  }
  const tmp = `${patchPath}.tmp-${process.pid}-${Date.now()}`
  try {
    copyFileSync(patchPath, `${patchPath}.bak`)
  } catch {}
  mkdirSync(path.dirname(patchPath), { recursive: true })
  writeFileSync(tmp, result.text, 'utf8')
  renameSync(tmp, patchPath)
  return { ...result, patchPath, changed: result.text !== text }
}

function status({ profileDir, config = {} } = {}) {
  const resolved = resolveProfileDir({ config, moduleUrl: config.moduleUrl, argv: config.argv, env: config.env })
  const { patchPath, text } = readPatch(resolved.dir)
  const knobs = readKnobs(text)
  const trig = triggersFor({
    contextWindow: config.contextWindow,
    maxOutputTokens: config.maxOutputTokens,
    headroomTokens: config.headroomTokens,
    thresholdRatio: knobs.thresholdRatio,
    retainRatio: knobs.retainRatio,
  })
  return {
    profileDir: resolved.dir,
    profileVia: resolved.via,
    patchPath,
    patchUpdatedAt: (() => { try { return statSync(patchPath).mtimeMs } catch { return null } })(),
    managedBlocks: knobs.blocks,
    consistent: knobs.consistent,
    all: knobs.all,
    ...trig,
  }
}

module.exports = { PATCH_FILE, DEFAULTS, blockRanges, readKnobs, writeKnobs, triggersFor, resolveProfileDir, saveKnobs, status }
