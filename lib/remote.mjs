/**
 * 会话视图 <-> Host 的 RPC 服务。
 * 客户端调用：ctx.connection.rpc.call('/api', 'tokenTrim/<method>', { args: {} })
 *
 * 方法一律**不带参数**：窗口与按会话的筛选全部在客户端完成，
 * 避免 typert 网关按参数名做 strict 校验时出现字段不匹配。
 */
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import path from 'node:path'
import { Worker } from 'node:worker_threads'

const require = createRequire(import.meta.url)
const { buildReport, buildBill } = require('./report.cjs')
const W = require('./window.cjs')
const G = require('./guidelines-store.cjs')

// 回放常驻 worker：解压 10MB 日志要 4–5 秒，放在主线程会卡住整个 UI 的 RPC。
let replayWorker = null
let replaySeq = 0
const replayWaiters = new Map()

function getReplayWorker() {
  if (replayWorker) return replayWorker
  replayWorker = new Worker(new URL('./replay-worker.mjs', import.meta.url))
  replayWorker.on('message', (message) => {
    const waiter = replayWaiters.get(message && message.id)
    if (!waiter) return
    replayWaiters.delete(message.id)
    if (message.error) waiter.reject(new Error(message.error))
    else waiter.resolve(message.result)
  })
  replayWorker.on('error', (error) => {
    for (const waiter of replayWaiters.values()) waiter.reject(error)
    replayWaiters.clear()
    replayWorker = null
  })
  // 不要让 worker 拖住进程退出
  if (typeof replayWorker.unref === 'function') replayWorker.unref()
  return replayWorker
}

function replayInWorker(manifest, sessionsRoot) {
  const id = ++replaySeq
  return new Promise((resolve, reject) => {
    replayWaiters.set(id, { resolve, reject })
    try {
      getReplayWorker().postMessage({ id, manifest, sessionsRoot })
    } catch (error) {
      replayWaiters.delete(id)
      replayWorker = null
      reject(error)
    }
  })
}

export function markRemoteMethod(serviceClass, method, exportName = method) {
  const instance = Object.create(serviceClass.prototype)
  const decorate = Remote(exportName)
  decorate(undefined, {
    kind: 'method',
    name: method,
    static: false,
    private: false,
    addInitializer(fn) {
      fn.call(instance)
    },
  })
}

export class TokenTrimRemoteService extends TypertRemoteService {
  static inject = []

  constructor(ctx, config = {}) {
    super(ctx, 'tokenTrim')
    this.manifest = config.manifest
    this.artifactDir = config.artifactDir
    this.dryRun = config.dryRun === true
    this.caps = config.caps ?? {}
    this.profileDir = config.profileDir
    this.guidelinesFile = config.guidelinesFile
    this.gate = config.gate ?? null
  }

  /** 按会话的压缩阈值：所有未归档会话（按工作区分组）+ 已存覆盖 + 当前生效的触发点。 */
  sessions() {
    if (!this.gate) return { available: false, sessions: [], groups: [] }
    const listed =
      typeof this.gate.listGroups === 'function'
        ? this.gate.listGroups()
        : { grouped: false, archivedHidden: 0, groups: [], sessions: this.gate.list() }
    return { available: true, file: this.gate.file, ...listed }
  }

  /** 给某个会话设阈值（ratio 0.05–0.95）；传 null 表示回到全局。 */
  sessionSet(sessionId, ratio) {
    if (!this.gate) throw new Error('会话阈值不可用：宿主没有装上 token-trim 的会话门')
    if (typeof sessionId !== 'string' || sessionId === '') throw new Error('sessionId 不能为空')
    const value = ratio === null || ratio === undefined || ratio === '' ? null : Number(ratio)
    if (value !== null && (!Number.isFinite(value) || value < 0.05 || value > 0.95)) {
      throw new Error(`ratio 必须在 0.05–0.95 之间，收到 ${ratio}`)
    }
    return this.gate.set(sessionId, value)
  }

  /** 清掉某个会话的覆盖（等价于 sessionSet(sessionId, null)）。 */
  sessionClear(sessionId) {
    if (!this.gate) throw new Error('会话阈值不可用：宿主没有装上 token-trim 的会话门')
    return this.gate.clear(sessionId)
  }

  status() {
    const report = buildReport({
      manifest: this.manifest,
      artifactDir: this.artifactDir,
      dryRun: this.dryRun,
    })
    return {
      available: report.available,
      manifest: this.manifest,
      artifactDir: this.artifactDir,
      dryRun: this.dryRun,
      records: report.records ?? 0,
      totals: report.totals ?? null,
      caps: this.caps,
    }
  }

  report() {
    return buildReport({
      manifest: this.manifest,
      artifactDir: this.artifactDir,
      dryRun: this.dryRun,
    })
  }

  /** 语境窗口：读 profile 补丁里的 compaction 阈值（不依赖 dsh-context-kit）。 */
  windowStatus() {
    let shadowed = false
    try {
      shadowed = Boolean(this.ctx && typeof this.ctx.get === 'function' && this.ctx.get('contextKit'))
    } catch {}
    return { ...W.status({ config: { profileDir: this.profileDir } }), shadowed }
  }

  /**
   * 写回阈值。RPC 会把参数对象展开成位置参数（与 context-kit 的 save 同款），
   * 所以签名是 (thresholdRatio, retainRatio) 而不是单个对象。
   */
  windowSave(thresholdRatio, retainRatio) {
    const t = Number(thresholdRatio)
    const r = Number(retainRatio)
    if (!Number.isFinite(t) || t < 0.05 || t > 0.95) throw new Error(`thresholdRatio 必须在 0.05–0.95 之间，收到 ${thresholdRatio}`)
    if (!Number.isFinite(r) || r < 0.01 || r > 0.95) throw new Error(`retainRatio 必须在 0.01–0.95 之间，收到 ${retainRatio}`)
    if (r >= t) throw new Error(`retainRatio(${r}) 必须小于 thresholdRatio(${t})，否则压缩永远在触发`)
    const profile = W.resolveProfileDir({ config: { profileDir: this.profileDir } })
    const result = W.saveKnobs(profile.dir, { thresholdRatio: t, retainRatio: r })
    if (!result.changed) throw new Error(result.reason || '没有写入任何改动')
    return { ...W.status({ config: { profileDir: this.profileDir } }), changed: true, restartRequired: true }
  }

  /** 系统提示里的「Token 效率约定」：当前文本 + 是否自定义 + 内置默认（供恢复/预览）。 */
  guidelinesStatus() {
    return { available: true, ...G.read(this.guidelinesFile) }
  }

  /** 保存约定文本；空文本或与默认相同 = 恢复默认。写盘即被 guidelines-host 感知，下一步生效。 */
  guidelinesSave(text) {
    if (typeof text !== 'string') throw new Error('约定文本必须是字符串')
    return { ...G.write(this.guidelinesFile, text), saved: true }
  }

  /** 恢复内置默认约定（删掉自定义文件）。 */
  guidelinesReset() {
    return { ...G.write(this.guidelinesFile, ''), saved: true }
  }

  bill() {
    return buildBill({ cache: this.usageCache, manifest: this.manifest })
  }

  /**
   * 反事实回放（按需触发）：读真实会话日志，逐 step 计算"没有本次改写时"的账单。
   * 只对齐有 session id 的改写；legacy 行只计数。在 worker 里跑，不阻塞 UI。
   */
  async replay() {
    return replayInWorker(this.manifest, path.join(homedir(), '.dsh', 'sessions'))
  }
}

for (const method of ['status', 'report', 'bill', 'replay', 'windowStatus', 'windowSave', 'sessions', 'sessionSet', 'sessionClear', 'guidelinesStatus', 'guidelinesSave', 'guidelinesReset']) {
  markRemoteMethod(TokenTrimRemoteService, method)
}
