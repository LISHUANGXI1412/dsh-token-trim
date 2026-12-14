// 回归：DSH 0.3.0-rc.1（cordis 4.2.0）上 Remote 服务必须能注册出 typertRemote。
// 旧依赖 @deepseek-ai/dsh-typert-protocol@0.2.1-rc.2 的 bindTypertRemote 会读 ctx.root，
// cordis 4.2.0 已移除 ctx.root，服务构造抛错且被 Cordis 吞掉 → Savings 视图 RPC 全部失败。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { remoteMethods } from '@deepseek-ai/dsh-typert-protocol'
import { TokenTrimRemoteService } from '../lib/remote.mjs'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'token-trim-remote-'))
const config = () => ({
  manifest: path.join(tmp, 'manifest.jsonl'),
  artifactDir: path.join(tmp, 'artifacts'),
  dryRun: true,
  caps: {},
  gate: null,
})

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }))

test('TokenTrimRemoteService 在 cordis 4.2 上能绑定 typert remote 并暴露方法', () => {
  const ctx = new Context()
  const service = new TokenTrimRemoteService(ctx, config())
  assert.ok(service.typertRemote, '应存在 typertRemote 元数据')
  assert.equal(service.typertRemote.serviceKey, 'tokenTrim')
  assert.equal(service.typertRemote.namespace, 'tokenTrim')
  const methods = remoteMethods(service).map((marker) => marker.exportName ?? marker.method)
  for (const name of ['status', 'report', 'bill', 'replay', 'windowStatus', 'windowSave', 'sessions', 'sessionSet', 'sessionClear']) {
    assert.ok(methods.includes(name), `应暴露 tokenTrim/${name}`)
  }
})

test('TokenTrimRemoteService 方法可调用（status / sessions）', () => {
  const ctx = new Context()
  const service = new TokenTrimRemoteService(ctx, config())
  const status = service.status()
  assert.equal(typeof status.manifest, 'string')
  assert.equal(status.dryRun, true)
  const sessions = service.sessions()
  assert.deepEqual(sessions, { available: false, sessions: [] })
})
