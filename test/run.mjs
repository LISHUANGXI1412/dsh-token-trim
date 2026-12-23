// 单元/集成测试：不安装插件，用一个假 ctx 直接驱动 post-execute 处理器
import assert from 'node:assert'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { createRequire } from 'node:module'
import { apply } from '../index.js'

const require = createRequire(import.meta.url)
const T = require('../lib/transforms.cjs')
const R = require('../lib/index/render.cjs')
const sha16 = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16)

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'token-guard-test-'))
const seen = { next: 0, accept: [] }
let lastTool = null
let lastHandlers = null
let lastTools = null

function makeCtx(config) {
  const handlers = {}
  const tools = {}
  const ctx = {
    on(event, fn) {
      handlers[event] = fn
    },
    tools: {
      register(def) { tools[def.name] = def },
    },
  }
  apply(ctx, {
    artifactDir: path.join(tmp, 'artifacts'),
    manifest: path.join(tmp, 'manifest.jsonl'),
    ...config,
  })
  assert.ok(handlers['tools/post-execute'], 'handler 未注册')
  assert.ok(tools.guard_query, 'guard_query 未注册')
  return { handler: handlers['tools/post-execute'], handlers, tool: tools.guard_query, tools }
}

async function run(handler, exec, result) {
  let decided = null
  const next = async () => {
    seen.next += 1
    return { kind: 'accept', content: result.content ?? [{ type: 'text', text: String(result.value ?? '') }] }
  }
  decided = await handler(exec, result, next)
  return decided
}

const text = (t) => ({ content: [{ type: 'text', text: t }] })

// ---- 用例 ----
const cases = []
function test(name, fn) { cases.push({ name, fn }) }

test('小结果不动', async (h) => {
  const r = await run(h, { name: 'pwsh', callId: 'c1', arguments: '{"command":"x"}' }, text('short output'))
  assert.equal(r.kind, 'accept')
  assert.equal(r.content[0].text, 'short output')
})

test('非白名单工具不动（write/edit）', async (h) => {
  const big = 'x'.repeat(20000)
  const r = await run(h, { name: 'write', callId: 'c2', arguments: '{}' }, text(big))
  assert.equal(r.content[0].text, big)
})

test('非纯文本结果不动', async (h) => {
  const big = 'x'.repeat(20000)
  const r = await run(h, { name: 'pwsh', callId: 'c3', arguments: '{}' }, { content: [{ type: 'image', data: 'x' }, { type: 'text', text: big }] })
  assert.equal(r.content.length, 2)
})

test('pwsh 长输出被截断，且原文落盘', async (h) => {
  const lines = []
  for (let i = 1; i <= 1200; i += 1) lines.push(`line ${i} ` + 'y'.repeat(20))
  const original = lines.join('\n')
  const r = await run(h, { name: 'pwsh', callId: 'c4', arguments: '{"command":"a"}' }, text(original))
  const out = r.content[0].text
  assert.ok(out.length < original.length, '应被截断')
  assert.ok(out.includes('省略'), '应有省略提示')
  assert.ok(out.includes('line 1 '), '应保留开头')
  assert.ok(out.includes('line 1200'), '应保留结尾')
  const files = fs.readdirSync(path.join(tmp, 'artifacts'))
  assert.ok(files.length >= 1, '应写出 artifact')
  const artifactText = fs.readFileSync(path.join(tmp, 'artifacts', files[0]), 'utf8')
  assert.equal(artifactText, original, 'artifact 必须与原文逐字相同')
})

test('同调用重跑且内容未变 → 未变指针', async (h) => {
  const original = Array.from({ length: 800 }, (_, i) => `row ${i} ` + 'z'.repeat(20)).join('\n')
  const exec = { name: 'pwsh', callId: 'c5', arguments: '{"command":"same"}' }
  await run(h, exec, text(original))
  const r2 = await run(h, exec, text(original))
  assert.ok(r2.content[0].text.includes('未变'), `应返回未变，实际: ${r2.content[0].text.slice(0, 80)}`)
})

test('同调用内容变了 → 差异头必须带新 artifact id', async (h) => {
  const base = Array.from({ length: 800 }, (_, i) => `row ${i} ` + 'z'.repeat(20)).join('\n')
  const exec = { name: 'job_output', callId: 'c6', arguments: '{"job":"j1"}' }
  await run(h, exec, text(base))
  const changed = base + '\nERROR: something new happened'
  const r2 = await run(h, { ...exec, callId: 'c6b' }, text(changed))
  const out = r2.content[0].text
  const id = sha16(changed)
  assert.ok(out.includes('同比'), `必须走差异分支，实际: ${out.slice(0, 120)}`)
  assert.ok(!out.startsWith('[未变'), `不应走未变分支，实际: ${out.slice(0, 120)}`)
  assert.ok(out.includes(`全文 artifact ${id}`), `差异头必须带新 artifact id ${id}，实际: ${out.split('\n')[0]}`)
  assert.ok(fs.existsSync(path.join(tmp, 'artifacts', id + '.txt')), '差异指向的 artifact 必须真的落盘')
})

test('read 同参重跑小改 → 差异头带 sha16(新原文) 且不落到未变', async (h) => {
  const base = Array.from({ length: 200 }, (_, i) => 'line ' + i).join('\n')
  const exec = { name: 'read', callId: 'd1', arguments: '{"file_path":"a.txt"}' }
  await run(h, exec, text(base))
  const changed = base.replace('line 5', 'line 5 changed')
  const r2 = await run(h, { ...exec, callId: 'd2' }, text(changed))
  const out = r2.content[0].text
  const id = sha16(changed)
  assert.ok(out.startsWith('[同比'), `必须走差异分支，实际: ${out.slice(0, 120)}`)
  assert.ok(out.includes(`全文 artifact ${id}`), `差异头必须带新 artifact id，实际: ${out.split('\n')[0]}`)
  assert.ok(fs.existsSync(path.join(tmp, 'artifacts', id + '.txt')), 'artifact 应已落盘')
})

test('截断点落在代理对之间时不产生半个 emoji', async () => {
  // head 切点 = floor(100*0.72) = 72，把 emoji 放在 71/72 之间
  const original = 'a'.repeat(71) + '😀' + 'b'.repeat(3000)
  const r = T.capHeadTail(original, 100, 'abcdef1234567890')
  assert.equal(r.capped, true)
  const headEnd = r.text.indexOf('\n[…')
  const head = r.text.slice(0, headEnd)
  assert.equal(head.length, 71, 'head 应退回一个 code unit，实际 ' + head.length)
  assert.ok(!/[\uD800-\uDBFF]$/.test(head), 'head 不应以孤立高代理结尾')
  assert.ok(!Buffer.from(r.text, 'utf8').includes(Buffer.from([0xef, 0xbf, 0xbd])), 'UTF-8 里不应出现 U+FFFD')
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(r.text), '不应有孤立高代理')
  assert.ok(!/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(r.text), '不应有孤立低代理')
  // 边界函数本身：头切在高代理之后要退回，尾切在低代理之前要前进
  assert.equal(T.safeHeadEnd('ab😀cd', 3), 2)
  assert.equal(T.safeTailStart('ab😀cd', 3), 2)
  assert.equal(T.safeHeadEnd('abcdef', 3), 3)
  assert.equal(T.safeTailStart('abcdef', 3), 3)
  // 摘要里的 60 字截断同样不能切半个
  const summary = T.summarizeJson({ data: { v: 'x'.repeat(59) + '😀' + 'z'.repeat(10) } })
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(summary.data.v), '摘要字符串不应切半个 emoji')
})

test('上下文索引的取回提示用真实 artifact 目录（不再是 token-guard）', async () => {
  const artifacts = [{ id: 'abcdef123456', tool: 'pwsh', target: 'x.log', size: '2.5K', status: 'trunc' }]
  const custom = R.buildIndex({ paths: ['E:\\work\\a.txt'], artifacts, limits: { artifactDir: 'D:\\custom\\artifacts' } })
  assert.ok(custom.text.includes('D:\\custom\\artifacts'), custom.text)
  assert.ok(!custom.text.includes('token-guard'), '不应再出现废弃目录: ' + custom.text)
  const dflt = R.buildIndex({ paths: [], artifacts, limits: {} })
  assert.ok(/token-trim[\\/]artifacts/.test(dflt.text), '默认应指向 token-trim/artifacts: ' + dflt.text)
  assert.ok(dflt.text.includes('<id>.txt'), '提示应保留 <id>.txt 占位')
})

test('cordis 准 JSON（字符串含裸换行）能摘要', async (h) => {
  const obj = {
    platform: 'host',
    provider: 'Tool',
    method: 'listTools',
    data: { tools: Array.from({ length: 30 }, (_, i) => ({ name: `tool_${i}`, description: `desc\nline2 ${'q'.repeat(200)}`, parameters: { type: 'object', properties: { a: { type: 'string' }, b: { type: 'number' } } } })) },
  }
  // 故意把换行写成裸字符，模拟真实输出
  const raw = JSON.stringify(obj, null, 1).replace(/\\n/g, '\n')
  const r = await run(h, { name: 'cordis_inspect_query', callId: 'c7', arguments: '{"method":"listTools"}' }, text(raw))
  const out = r.content[0].text
  assert.ok(out.includes('结构摘要'), `应为结构摘要，实际: ${out.slice(0, 60)}`)
  assert.ok(out.includes('tool_0'), '摘要应含工具名')
  assert.ok(out.length < raw.length, '摘要应更短')
})

test('处理过程抛错时失败开放', async (h) => {
  const weird = { content: [{ type: 'text', get text() { throw new Error('boom') } }] }
  let threw = false
  try {
    await run(h, { name: 'pwsh', callId: 'c8', arguments: '{}' }, weird)
  } catch { threw = true }
  assert.equal(threw, false, '不应向外抛错')
})

test('dryRun 不改内容但记账', async (h2) => {
  const original = Array.from({ length: 1200 }, (_, i) => `l${i} ` + 'w'.repeat(20)).join('\n')
  const r = await run(h2, { name: 'pwsh', callId: 'c9', arguments: '{}' }, text(original))
  assert.equal(r.content[0].text, original)
  const manifest = fs.readFileSync(path.join(tmp, 'manifest-dry.jsonl'), 'utf8').trim().split('\n')
  assert.ok(manifest.length >= 1)
  assert.ok(JSON.parse(manifest[0]).dryRun)
})

test('guard_query 能按 pattern 取回命中行', async (h) => {
  const lines = []
  for (let i = 1; i <= 400; i += 1) lines.push(i === 250 ? 'ERROR: needle_here' : `line ${i} ` + 'k'.repeat(30))
  const original = lines.join('\n')
  const r = await run(h, { name: 'pwsh', callId: 'q1', arguments: '{"command":"q"}' }, text(original))
  const m = r.content[0].text.match(/artifact ([0-9a-f]+)/)
  assert.ok(m, '截断结果里应含 artifact id')
  const tool = lastTool
  const out = await tool.execute({ id: m[1], pattern: 'needle_here' })
  assert.ok(out.includes('needle_here'), '应返回命中行')
  assert.ok(out.includes('250:'), '应带行号')
  assert.ok(out.length < original.length, '查询结果应远小于原文')
})

test('guard_query 拒绝非法 id（防路径穿越）', async (h) => {
  const out = await lastTool.execute({ id: '../../etc/passwd', pattern: 'root' })
  assert.ok(out.includes('无效的 artifact id'), `应拒绝，实际: ${out.slice(0, 80)}`)
})

test('guard_query 超过 2 次取回后直接给全文', async (h) => {
  const lines = []
  for (let i = 1; i <= 500; i += 1) lines.push(i === 10 ? 'ERROR: first_needle' : `line ${i} ` + 'p'.repeat(30))
  const original = lines.join('\n')
  const r = await run(h, { name: 'pwsh', callId: 'q3', arguments: '{"command":"q3"}' }, text(original))
  const m = r.content[0].text.match(/artifact ([0-9a-f]+)/)
  const id = m[1]
  const first = await lastTool.execute({ id, pattern: 'first_needle' })
  assert.ok(first.includes('第 1/2 次取回'), `首次应标注次数，实际: ${first.slice(0, 100)}`)
  const second = await lastTool.execute({ id, pattern: 'first_needle' })
  assert.ok(second.includes('第 2/2 次取回'), `第二次应标注次数，实际: ${second.slice(0, 100)}`)
  const third = await lastTool.execute({ id, pattern: 'first_needle' })
  assert.ok(third.includes('已达取回上限'), `第三次应给全文，实际: ${third.slice(0, 100)}`)
  assert.ok(third.includes('line 500'), '全文应包含尾部内容')
})

test('回归：dryRun 在目录不存在时也能记账', async (h) => {
  const original = Array.from({ length: 400 }, (_, i) => `line ${i} ` + 'R'.repeat(20)).join('\n')
  const r = await run(h, { name: 'pwsh', callId: 'reg1', arguments: '{}' }, text(original))
  assert.equal(r.content[0].text, original, 'dryRun 不应改动内容')
  const mf = path.join(tmp, 'deep', 'nested', 'manifest.jsonl')
  assert.ok(fs.existsSync(mf), '应自动创建目录并写入 manifest')
  const line = fs.readFileSync(mf, 'utf8').trim().split('\n').pop()
  assert.ok(JSON.parse(line).dryRun, '记录应标记 dryRun')
})

test('guard_query 按行区间取回（截断 read 的安全通道）', async (h) => {
  const original = Array.from({ length: 600 }, (_, i) => `line ${i + 1} payload`).join('\n')
  const r = await run(h, { name: 'pwsh', callId: 'range1', arguments: '{"command":"range1"}' }, text(original))
  const id = r.content[0].text.match(/artifact ([0-9a-f]+)/)[1]
  const slice = await lastTool.execute({ id, fromLine: 200, toLine: 203 })
  assert.ok(slice.includes('第 200-203 行'), slice.slice(0, 100))
  assert.ok(slice.includes('200: line 200 payload'), 'first line: ' + slice.slice(0, 200))
  assert.ok(slice.includes('203: line 203 payload'), 'last line: ' + slice.slice(-200))
  assert.ok(!slice.includes('204: line 204 payload'), 'should not leak past toLine')
  const single = await lastTool.execute({ id, fromLine: 42 })
  assert.ok(single.includes('42: line 42 payload'), single.slice(0, 120))
})

test('区间越界时夹到文件范围，并回显总行数', async (h) => {
  const original = Array.from({ length: 90 }, (_, i) => `row ${i + 1} ` + 'p'.repeat(40)).join('\n')
  const r = await run(h, { name: 'pwsh', callId: 'range2', arguments: '{"command":"range2"}' }, text(original))
  const id = r.content[0].text.match(/artifact ([0-9a-f]+)/)[1]
  const out = await lastTool.execute({ id, fromLine: 80, toLine: 9999 })
  assert.ok(out.includes('共 90 行'), out.slice(0, 120))
  assert.ok(out.includes('90: row 90'), out.slice(-120))
})

test('guard_query 未命中时给出明确说明', async (h) => {
  const original = Array.from({ length: 400 }, (_, i) => `line ${i} ` + 'm'.repeat(30)).join('\n')
  const r = await run(h, { name: 'pwsh', callId: 'q2', arguments: '{"command":"q2"}' }, text(original))
  const m = r.content[0].text.match(/artifact ([0-9a-f]+)/)
  const out = await lastTool.execute({ id: m[1], pattern: 'nonexistent_zzz' })
  assert.ok(out.includes('未命中'), out.slice(0, 80))
})

test('未列出的工具走 capsDefault 兜底', async (h) => {
  const original = Array.from({ length: 400 }, (_, i) => `row ${i} ` + 'x'.repeat(40)).join('\n')
  assert.ok(original.length > 6000)
  const r = await run(h, { name: 'some_mcp__tool', callId: 'u1', arguments: '{"q":1}' }, text(original))
  const out = r.content[0].text
  assert.ok(out.length < original.length, 'uncapped: ' + out.length)
  assert.ok(out.length < 6000 + 800, 'cap exceeded: ' + out.length)
})

test('显式 caps 0 的工具不截（read / guard_query）', async (h) => {
  const original = Array.from({ length: 400 }, (_, i) => `line ${i} ` + 'y'.repeat(40)).join('\n')
  for (const tool of ['read', 'guard_query']) {
    const r = await run(h, { name: tool, callId: 'zero-' + tool, arguments: '{"file_path":"a"}' }, text(original))
    assert.equal(r.content[0].text, original, tool + ' was modified')
  }
})

// ---------- 0.3.0：重点行保底 + 省略区索引 ----------

test('中间区的关键行不会被头尾截断丢掉', async (h) => {
  const ls = []
  for (let i = 1; i <= 1200; i += 1) {
    ls.push(i === 600 ? 'ERROR: needle_in_the_middle at src/x.ts:42' : `noise ${i} ` + 'n'.repeat(30))
  }
  const original = ls.join('\n')
  const r = await run(h, { name: 'pwsh', callId: 'sal1', arguments: '{"command":"t"}' }, text(original))
  const out = r.content[0].text
  assert.ok(out.includes('needle_in_the_middle'), '关键行应被保留，实际前 200 字: ' + out.slice(0, 200))
  assert.ok(out.includes('[重点行'), '应有重点行区块')
  assert.ok(/600: ERROR: needle_in_the_middle/.test(out), '重点行应带原始行号')
  assert.ok(out.includes('[省略区索引'), '应有省略区索引')
  assert.ok(out.length <= 2500 * 1.2, '超出预算太多: ' + out.length)
})

test('重点行优先于行号位置：错误在开头附近也能带上行号', async (h) => {
  const ls = []
  for (let i = 1; i <= 900; i += 1) ls.push(i === 300 ? 'TypeError: cannot read x' : `row ${i} ` + 'a'.repeat(40))
  const original = ls.join('\n')
  const r = await run(h, { name: 'grep', callId: 'sal2', arguments: '{"pattern":"x"}' }, text(original))
  const out = r.content[0].text
  assert.ok(out.includes('300: TypeError: cannot read x'), '应保留并标注行号: ' + out.slice(0, 300))
})

test('结构索引落盘在 maps/ 而不是 artifacts/，且不给 .txt 列表添乱', async (h) => {
  const original = Array.from({ length: 1500 }, (_, i) => `l${i} ` + 'z'.repeat(25)).join('\n')
  const r = await run(h, { name: 'pwsh', callId: 'map1', arguments: '{"command":"m"}' }, text(original))
  const id = r.content[0].text.match(/artifact ([0-9a-f]+)/)[1]
  const mapFile = path.join(tmp, 'maps', id + '.map.json')
  assert.ok(fs.existsSync(mapFile), 'map 应落盘')
  const map = JSON.parse(fs.readFileSync(mapFile, 'utf8'))
  assert.ok(Array.isArray(map.segments) && map.segments.length >= 1, '应有分段')
  const txtFiles = fs.readdirSync(path.join(tmp, 'artifacts'))
  assert.ok(txtFiles.every((f) => f.endsWith('.txt')), 'artifacts 目录应只有 .txt: ' + txtFiles.join(','))
})

test('guard_query(id) 无参给结构索引，section=N 能直接取回被省略的段', async (h) => {
  const original = Array.from({ length: 1500 }, (_, i) => `l${i} ` + 'q'.repeat(25)).join('\n')
  const r = await run(h, { name: 'pwsh', callId: 'sec1', arguments: '{"command":"s"}' }, text(original))
  const id = r.content[0].text.match(/artifact ([0-9a-f]+)/)[1]
  const index = await lastTool.execute({ id })
  assert.ok(index.includes('结构索引'), index.slice(0, 120))
  assert.ok(index.includes('section=1'), '索引应告诉模型怎么取: ' + index.slice(0, 300))
  const seg = await lastTool.execute({ id, section: 1 })
  const map = JSON.parse(fs.readFileSync(path.join(tmp, 'maps', id + '.map.json'), 'utf8'))
  const g = map.segments[0]
  assert.ok(seg.includes(`${g.from}: `), `section=1 应从第 ${g.from} 行开始: ` + seg.slice(0, 160))
  assert.ok(seg.includes('共 1500 行'), seg.slice(0, 120))
})

test('省略区索引覆盖全部被丢弃的行（没有"看不见的省略区"）', async (h) => {
  const ls = []
  for (let i = 1; i <= 2000; i += 1) ls.push(i % 97 === 0 ? `ERROR: e${i} at f.ts:${i}` : `line ${i} ` + 'w'.repeat(30))
  const original = ls.join('\n')
  const r = await run(h, { name: 'pwsh', callId: 'cov1', arguments: '{"command":"c"}' }, text(original))
  const id = r.content[0].text.match(/artifact ([0-9a-f]+)/)[1]
  const map = JSON.parse(fs.readFileSync(path.join(tmp, 'maps', id + '.map.json'), 'utf8'))
  assert.ok(map.dropped.length > 4, '构造应产生多于 4 个碎片区间: ' + map.dropped.length)
  const covered = (n) => map.segments.some((g) => n >= g.from && n <= g.to)
  const uncovered = []
  for (const [a, b] of map.dropped) for (let n = a; n <= b; n += 1) if (!covered(n)) uncovered.push(n)
  assert.equal(uncovered.length, 0, '存在未进索引的省略行: ' + uncovered.slice(0, 10).join(','))
})

test('guard_query(around) 围绕行号取回', async (h) => {
  const ls = []
  for (let i = 1; i <= 800; i += 1) ls.push(i === 401 ? 'FATAL: boom' : `line ${i}`)
  const r = await run(h, { name: 'pwsh', callId: 'ar1', arguments: '{"command":"a"}' }, text(ls.join('\n')))
  const id = r.content[0].text.match(/artifact ([0-9a-f]+)/)[1]
  const out = await lastTool.execute({ id, around: 401, context: 3 })
  assert.ok(out.includes('FATAL: boom'), out.slice(0, 200))
  assert.ok(out.includes('398: line 398') && out.includes('404: line 404'), '窗口应覆盖 ±3: ' + out.slice(0, 300))
})

test('取回会写入 manifest 的 fetch 记录（取回率可度量）', async (h) => {
  const original = Array.from({ length: 1200 }, (_, i) => `r${i} ` + 'v'.repeat(25)).join('\n')
  const r = await run(h, { name: 'pwsh', callId: 'fm1', arguments: '{"command":"f"}' }, text(original))
  const id = r.content[0].text.match(/artifact ([0-9a-f]+)/)[1]
  await lastTool.execute({ id, section: 1 })
  const mf = fs.readFileSync(path.join(tmp, 'manifest.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const fetch = mf.filter((e) => e.mode === 'fetch' && e.id === id).pop()
  assert.ok(fetch, '应有 fetch 记录')
  assert.equal(fetch.kind, 'section')
  assert.ok(fetch.returnedChars > 0)
})

test('salience=false 时退回纯头尾截断（可回滚）', async (h3) => {
  const original = Array.from({ length: 1200 }, (_, i) => `x${i} ` + 'c'.repeat(30)).join('\n')
  const r = await run(h3, { name: 'pwsh', callId: 'off1', arguments: '{"command":"o"}' }, text(original))
  const out = r.content[0].text
  assert.ok(!out.includes('[重点行'), '关闭后不应有重点行区块')
  assert.ok(!out.includes('[省略区索引'), '关闭后不应有索引')
  assert.ok(out.includes('省略'), '仍应有省略提示')
})

test('learnedSalience=false 时回退规则重点行（可回滚）', async (h5) => {
  const ls = []
  for (let i = 1; i <= 1200; i += 1) {
    ls.push(i === 600 ? 'ERROR: needle_rule_fallback at src/x.ts:42' : `noise ${i} ` + 'n'.repeat(30))
  }
  const r = await run(h5, { name: 'pwsh', callId: 'off2', arguments: '{"command":"r"}' }, text(ls.join('\n')))
  const out = r.content[0].text
  assert.ok(out.includes('[重点行'), '规则模式仍应有重点行区块')
  assert.ok(/600: ERROR: needle_rule_fallback/.test(out), '规则模式应保留并标注错误行')
  assert.ok(out.includes('[省略区索引'), '规则模式仍应有索引')
})

// ---------- 0.3.0：尾部横幅 / 自足指针 / 重跑闭环 ----------

test('截断结果的最后一行有"不完整"横幅（模型的注意力在尾部）', async (h) => {
  const original = Array.from({ length: 1200 }, (_, i) => `line ${i} ` + 'b'.repeat(30)).join('\n')
  const r = await run(h, { name: 'pwsh', callId: 'tb1', arguments: '{"command":"x"}' }, text(original))
  const out = r.content[0].text
  const lastLine = out.trim().split('\n').pop()
  assert.ok(lastLine.includes('本结果不完整'), '最后一行应是横幅，实际: ' + lastLine)
  assert.ok(/guard_query\(\w+\)/.test(lastLine), '横幅应带可执行的取回调用')
})

test('未变指针自足：带行数、首行与 id，不依赖前文', async (h) => {
  const original = Array.from({ length: 900 }, (_, i) => (i === 0 ? 'HEADER LINE' : `row ${i} `) + 'z'.repeat(20)).join('\n')
  const exec = { name: 'pwsh', callId: 'u2', arguments: '{"command":"same"}' }
  await run(h, exec, text(original))
  const r2 = await run(h, exec, text(original))
  const out = r2.content[0].text
  assert.ok(out.startsWith('[未变'), out.slice(0, 80))
  assert.ok(/共 900 行/.test(out), '应带行数: ' + out.slice(0, 160))
  assert.ok(out.includes('首行: HEADER LINE'), '应带首行摘要: ' + out.slice(0, 160))
  assert.ok(/全文 artifact [0-9a-f]{16}/.test(out), '应带 artifact id')
})

test('差异头带取回指引，并声明未变化部分不在上下文', async (h) => {
  const base = Array.from({ length: 800 }, (_, i) => `row ${i} ` + 'z'.repeat(20)).join('\n')
  const exec = { name: 'job_output', callId: 'd3', arguments: '{"job":"j"}' }
  await run(h, exec, text(base))
  const r2 = await run(h, { ...exec, callId: 'd4' }, text(base + '\nERROR: new'))
  const out = r2.content[0].text
  assert.ok(out.startsWith('[同比'), out.slice(0, 80))
  assert.ok(out.includes('未变化部分不在本上下文'), out.split('\n')[0])
  assert.ok(/guard_query\([0-9a-f]{16}/.test(out.split('\n')[0]), out.split('\n')[0])
})

test('重跑闭环：同目标再调用时主动交代"上次被截断、这次不覆盖"', async (h) => {
  const file = 'E:\\work\\a.log'
  const big = Array.from({ length: 1500 }, (_, i) => (i === 700 ? 'ERROR: middle' : `n ${i} `) + 'c'.repeat(25)).join('\n')
  const first = await run(h, { name: 'pwsh', callId: 'rc1', arguments: JSON.stringify({ command: `Get-Content '${file}'` }) }, text(big))
  assert.ok(first.content[0].text.includes('省略区索引'), '第一枪应被截断并带索引')
  const second = await run(h, { name: 'pwsh', callId: 'rc2', arguments: JSON.stringify({ command: `Select-String -Path '${file}' -Pattern error` }) }, text('ERROR: middle'))
  const out = second.content[0].text
  assert.ok(out.includes('承接上次'), '窄化重跑应收到交接提示: ' + out.slice(0, 160))
  assert.ok(/未进入上下文/.test(out), out.slice(-200))
})

test('重跑闭环只交接一次，且不误伤别的目标', async (h) => {
  const a = 'E:\\work\\a.log'
  const b = 'E:\\work\\b.log'
  const big = Array.from({ length: 1500 }, (_, i) => `n ${i} ` + 'd'.repeat(25)).join('\n')
  await run(h, { name: 'pwsh', callId: 'r1', arguments: JSON.stringify({ command: `Get-Content '${a}'` }) }, text(big))
  const other = await run(h, { name: 'pwsh', callId: 'r2', arguments: JSON.stringify({ command: `Select-String -Path '${b}' -Pattern x` }) }, text('short b'))
  assert.ok(!other.content[0].text.includes('承接上次'), '别的文件不应收到交接')
  const first = await run(h, { name: 'pwsh', callId: 'r3', arguments: JSON.stringify({ command: `Select-String -Path '${a}' -Pattern x` }) }, text('short a'))
  assert.ok(first.content[0].text.includes('承接上次'), '同文件应收到交接')
  const again = await run(h, { name: 'pwsh', callId: 'r4', arguments: JSON.stringify({ command: `Select-String -Path '${a}' -Pattern y` }) }, text('short a2'))
  assert.ok(!again.content[0].text.includes('承接上次'), '同一次截断只交接一次')
})

test('重跑闭环按 agent 隔离（子 agent 不背父 agent 的账）', async (h) => {
  const file = 'E:\\work\\s.log'
  const big = Array.from({ length: 1500 }, (_, i) => `n ${i} ` + 'f'.repeat(25)).join('\n')
  await run(h, { name: 'pwsh', agent: { id: 'parent' }, callId: 'a1', arguments: JSON.stringify({ command: `Get-Content '${file}'` }) }, text(big))
  const child = await run(h, { name: 'pwsh', agent: { id: 'child' }, callId: 'a2', arguments: JSON.stringify({ command: `Select-String -Path '${file}' -Pattern x` }) }, text('child short'))
  assert.ok(!child.content[0].text.includes('承接上次'), '子 agent 不应收到父 agent 的交接')
  const parent = await run(h, { name: 'pwsh', agent: { id: 'parent' }, callId: 'a3', arguments: JSON.stringify({ command: `Select-String -Path '${file}' -Pattern y` }) }, text('parent short'))
  assert.ok(parent.content[0].text.includes('承接上次'), '父 agent 自己应收到')
})

test('重跑闭环可关（rerunClosure:false）', async (h4) => {
  const file = 'E:\\work\\c.log'
  const big = Array.from({ length: 1500 }, (_, i) => `n ${i} ` + 'e'.repeat(25)).join('\n')
  await run(h4, { name: 'pwsh', callId: 'x1', arguments: JSON.stringify({ command: `Get-Content '${file}'` }) }, text(big))
  const r = await run(h4, { name: 'pwsh', callId: 'x2', arguments: JSON.stringify({ command: `Select-String -Path '${file}' -Pattern z` }) }, text('short'))
  assert.ok(!r.content[0].text.includes('承接上次'), '关闭后不应交接')
})

// ---------- 0.4.0：压缩摘要提示词替换（llm/stream） ----------

const compactionOptions = () => ({
  purpose: 'compaction',
  provider: 'p',
  model: 'm',
  messages: [
    { role: 'system', content: [{ type: 'text', text: 'you are an assistant' }] },
    { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    { role: 'user', content: [{ type: 'text', text: 'You are now acting as a compaction engine for this AI coding assistant. Condense the conversation ABOVE.' }] },
  ],
})

test('compactionPrompt=layered 时替换压缩指令，普通请求不动', async (h5) => {
  const stream = lastHandlers['llm/stream']
  assert.ok(stream, '应注册 llm/stream 监听')
  let nextCount = 0
  const next = () => { nextCount += 1; return 'stream' }
  const options = compactionOptions()
  assert.equal(await stream(options, next), 'stream')
  assert.equal(nextCount, 1, '必须放行给下游')
  const last = options.messages[options.messages.length - 1]
  assert.ok(last.content[0].text.includes('FIRST tier the material'), '应换成分层指令')
  assert.ok(last.content[0].text.includes('MUST-KEEP'), '应含 MUST-KEEP 档位')
  assert.ok(last.content[0].text.includes('## Critical Context'), '应保留原有章节结构')
  assert.equal(options.messages[0].content[0].text, 'you are an assistant', '前缀消息不能动（护住 KV 缓存）')

  const normal = { purpose: 'chat', messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] }
  await stream(normal, next)
  assert.equal(normal.messages[0].content[0].text, 'hello', '非压缩请求不应被改')
})

// 0.3.0-rc.1 起 compaction-basic 的 COMPACTION_INSTRUCTION 改成了
// "You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary ..."，
// 不再包含旧标记 'acting as a compaction engine'；这里锁住新格式也能被识别和替换。
const compactionOptionsNew = () => ({
  purpose: 'compaction',
  provider: 'p',
  model: 'm',
  messages: [
    { role: 'system', content: [{ type: 'text', text: 'you are an assistant' }] },
    { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    {
      role: 'user',
      content: [{
        type: 'text',
        text: 'You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.',
      }],
    },
  ],
})

test('新版压缩指令（CONTEXT CHECKPOINT COMPACTION）也能被 layered 替换', async (h8) => {
  const stream = lastHandlers['llm/stream']
  assert.ok(stream, '应注册 llm/stream 监听')
  let nextCount = 0
  const next = () => { nextCount += 1; return 'stream' }
  const options = compactionOptionsNew()
  assert.equal(await stream(options, next), 'stream')
  assert.equal(nextCount, 1, '必须放行给下游')
  const last = options.messages[options.messages.length - 1]
  assert.ok(last.content[0].text.includes('FIRST tier the material'), '新版压缩指令应被换成分层指令')
  assert.ok(last.content[0].text.includes('MUST-KEEP'), '应含 MUST-KEEP 档位')
  assert.equal(options.messages[0].content[0].text, 'you are an assistant', '前缀消息不能动')
})

test('compactionPrompt=default 时压缩请求原样放行（默认不改变行为）', async (h) => {
  const stream = lastHandlers['llm/stream']
  assert.ok(stream, '钩子应注册（决定发生在请求时，便于热切换）')
  const options = compactionOptions()
  const before = options.messages[options.messages.length - 1].content[0].text
  await stream(options, () => 'stream')
  assert.equal(options.messages[options.messages.length - 1].content[0].text, before, '默认模式不应改指令')
})

test('compaction_prompt 工具是热开关：layered 后下一次压缩就用新指令', async (h6) => {
  const tool = lastTools.compaction_prompt
  assert.ok(tool, '应注册 compaction_prompt 工具')
  // 宿主校验：工具必须声明 output { schema, render }，否则 apply 抛错、插件整只 failed
  assert.equal(typeof tool.output?.schema, 'object', 'compaction_prompt 必须声明 output.schema')
  assert.equal(typeof tool.output?.render, 'function', 'compaction_prompt 必须声明 output.render')
  assert.equal(typeof lastTools.guard_query.output?.render, 'function', 'guard_query 也应有 output.render')
  const initial = await tool.execute({})
  assert.ok(initial.includes('当前模式: default'), initial.slice(0, 160))
  assert.deepEqual(tool.parameters.properties.mode.enum, ['layered', 'default'], '只提供 layered/default 两种模式')
  const set = await tool.execute({ mode: 'layered' })
  assert.ok(set.includes('当前模式: layered'), set.slice(0, 160))
  const options = compactionOptions()
  await lastHandlers['llm/stream'](options, () => 'stream')
  assert.ok(options.messages[options.messages.length - 1].content[0].text.includes('MUST-KEEP'), '切换后应使用分层指令')
  const back = await tool.execute({ mode: 'default' })
  assert.ok(back.includes('当前模式: default'), back.slice(0, 160))
})

test('压缩请求结构不符或对象冻结时失败开放', async (h5) => {
  const stream = lastHandlers['llm/stream']
  let nextCount = 0
  const next = () => { nextCount += 1; return 'stream' }
  const noMarker = { purpose: 'compaction', messages: [{ role: 'user', content: [{ type: 'text', text: 'summarize this' }] }] }
  await stream(noMarker, next)
  assert.equal(noMarker.messages[0].content[0].text, 'summarize this', '无标记时不应改')
  const frozen = Object.freeze(compactionOptions())
  const res = await stream(frozen, next)
  assert.equal(res, 'stream')
  assert.equal(nextCount, 2, '冻结也要放行')
})

test('压缩改写会在 init.log 留痕（压缩次数能对上改写次数）', async (h7) => {
  const stream = lastHandlers['llm/stream']
  assert.ok(stream, '应注册 llm/stream')
  const options = compactionOptions()
  await stream(options, () => 'stream')
  const logFile = path.join(tmp, 'cp-e', 'init.log')
  assert.ok(fs.existsSync(logFile), '应有 init.log')
  const log = fs.readFileSync(logFile, 'utf8')
  assert.ok(log.includes('compaction instruction rewritten (layered)'), '改写应留一行日志: ' + log.slice(-300))
  // default 模式不该留痕
  const before = log.length
  const opts2 = compactionOptions()
  opts2.purpose = 'chat'
  await stream(opts2, () => 'stream')
  assert.equal(fs.readFileSync(logFile, 'utf8').length, before, '非压缩请求不应写日志')
})

// ---------- 压缩调用缓存对齐：摘要请求缺省的 reasoningEffort 跟随会话主请求 ----------

test('压缩调用 effort 对齐（layered）：同会话同路由才补，显式值/异路由/异会话/辅助请求都不动', async () => {
  const stream = lastHandlers['llm/stream']
  const next = () => 'stream'
  // 普通会话请求（无 purpose）带 sessionId + reasoningEffort
  await stream({ provider: 'p', model: 'm', sessionId: 'sess-1', reasoningEffort: 'low', messages: [] }, next)
  // 辅助请求（有 purpose）不能污染记录的 route
  await stream({ purpose: 'session-title', provider: 'p', model: 'm', sessionId: 'sess-1', reasoningEffort: 'high', messages: [] }, next)
  // 同会话同路由：缺省 effort 补成 low，且 layered 指令照常替换
  const comp = { ...compactionOptions(), sessionId: 'sess-1' }
  await stream(comp, next)
  assert.equal(comp.reasoningEffort, 'low', '应与会话主请求的 effort 对齐')
  assert.ok(comp.messages[comp.messages.length - 1].content[0].text.includes('MUST-KEEP'), 'layered 指令仍替换')
  // 显式传了 effort：尊重原值
  const explicit = { ...compactionOptions(), sessionId: 'sess-1', reasoningEffort: 'high' }
  await stream(explicit, next)
  assert.equal(explicit.reasoningEffort, 'high', '显式 effort 不应被覆盖')
  // 别的会话：没有记录，不动
  const other = { ...compactionOptions(), sessionId: 'sess-2' }
  await stream(other, next)
  assert.equal(other.reasoningEffort, undefined, '未见过主请求的会话不应改')
  // 同会话但换了 model：路由不一致，不动
  await stream({ provider: 'p', model: 'm3', sessionId: 'sess-3', reasoningEffort: 'max', messages: [] }, next)
  const diffModel = { ...compactionOptions(), sessionId: 'sess-3' }
  await stream(diffModel, next)
  assert.equal(diffModel.reasoningEffort, undefined, 'provider/model 不一致不应改')
  // 主请求本身没带 reasoningEffort（用 adapter 默认）：摘要调用也保持缺省
  await stream({ provider: 'p', model: 'm', sessionId: 'sess-4', messages: [] }, next)
  const noEffort = { ...compactionOptions(), sessionId: 'sess-4' }
  await stream(noEffort, next)
  assert.equal(noEffort.reasoningEffort, undefined, '主请求缺省时无需对齐')
  // init.log 留痕只记真正对齐的那一次
  const log = fs.readFileSync(path.join(tmp, 'cp-i', 'init.log'), 'utf8')
  assert.equal(log.split('compaction effort aligned').length - 1, 1, '对齐应留一行日志: ' + log.slice(-400))
  assert.ok(log.includes('session=sess-1 effort=low'), '日志应写明会话与 effort')
})

test('压缩调用 effort 对齐（default）：原样保留指令，仅补 effort', async () => {
  const stream = lastHandlers['llm/stream']
  const next = () => 'stream'
  await stream({ provider: 'p', model: 'm', sessionId: 'sess-d', reasoningEffort: 'max', messages: [] }, next)
  const comp = { ...compactionOptions(), sessionId: 'sess-d' }
  const before = comp.messages[comp.messages.length - 1].content[0].text
  await stream(comp, next)
  assert.equal(comp.reasoningEffort, 'max', 'default 模式也应补 effort')
  assert.equal(comp.messages[comp.messages.length - 1].content[0].text, before, 'default 模式不应改指令')
})

test('已下线的 hybrid 残留（配置/热开关文件）回落到 default：不改指令、不抽稀，effort 照常对齐', async () => {
  const stream = lastHandlers['llm/stream']
  const tool = lastTools.compaction_prompt
  // 配置里残留 compactionPrompt: 'hybrid'：工具读出来应是回落的 default
  const cur = await tool.execute({})
  assert.ok(cur.includes('当前模式: default'), cur.slice(0, 160))
  // 热开关文件里残留 {"mode":"hybrid"}：同样忽略，且工具拒绝切到 hybrid
  fs.writeFileSync(path.join(tmp, 'cp-k', 'compaction-prompt.json'), JSON.stringify({ mode: 'hybrid', at: 1 }), 'utf8')
  const curFile = await tool.execute({})
  assert.ok(curFile.includes('当前模式: default'), curFile.slice(0, 160))
  const rejected = await tool.execute({ mode: 'hybrid' })
  assert.ok(rejected.includes('当前模式: default'), rejected.slice(0, 160))
  // 压缩请求：tools 保留（不抽稀）、指令原样、effort 照常对齐
  await stream({ provider: 'p', model: 'm', sessionId: 'sess-h', reasoningEffort: 'low', messages: [] }, () => 'stream')
  const comp = { ...compactionOptions(), sessionId: 'sess-h', tools: [{ name: 'read' }], toolHistory: { tools: [] } }
  const before = comp.messages[comp.messages.length - 1].content[0].text
  await stream(comp, () => 'stream')
  assert.equal(comp.reasoningEffort, 'low', '回落后的 default 模式仍应对齐 effort')
  assert.equal(comp.messages[comp.messages.length - 1].content[0].text, before, 'default 不应改指令')
  assert.deepEqual(comp.tools, [{ name: 'read' }], '不再抽稀，tools 应保留')
})

test('压缩调用 effort 对齐（关闭）：compactionEffortAlign=false 时不改 effort', async () => {
  const stream = lastHandlers['llm/stream']
  await stream({ provider: 'p', model: 'm', sessionId: 'sess-o', reasoningEffort: 'low', messages: [] }, () => 'stream')
  const comp = { ...compactionOptions(), sessionId: 'sess-o' }
  await stream(comp, () => 'stream')
  assert.equal(comp.reasoningEffort, undefined, '关闭后不应补 effort')
  assert.ok(comp.messages[comp.messages.length - 1].content[0].text.includes('MUST-KEEP'), 'layered 指令仍替换')
})

test('可见长度硬上限：密集日志不再超出 cap 的 1.1 倍', async (h) => {
  const ls = []
  for (let i = 1; i <= 1500; i += 1) ls.push(`ERROR at src/file${i % 7}.ts:${i} — ` + 'x'.repeat(100))
  const r = await run(h, { name: 'pwsh', callId: 'ovf1', arguments: '{"command":"t"}' }, text(ls.join('\n')))
  const out = r.content[0].text
  const cap = 2500
  assert.ok(out.length <= Math.floor(cap * 1.1), `超出硬上限: ${out.length} > ${Math.floor(cap * 1.1)}`)
  assert.ok(out.includes('[省略区索引'), '索引不能被挤掉')
  assert.ok(out.includes('guard_query'), '取回指引不能被挤掉')
})

// ---------- 上下文窗口（compaction 阈值）----------

const winMod = require('../lib/window.cjs')

test('上下文窗口：只改 compaction-basic 块内的阈值，其它字节不动', async () => {
  const patch = [
    '# profile',
    '- id: something-else',
    '  config:',
    '    thresholdRatio: 0.9',
    '    retainRatio: 0.5',
    '- id: preset-cordis',
    '  config:',
    '    plugins:',
    '      - id: compaction-basic',
    "        name: '@deepseek-ai/dsh-compaction-basic'",
    '        config:',
    '          thresholdRatio: 0.4',
    '          retainRatio: 0.08',
    '      - id: other',
    '        thresholdRatio: 0.7',
    '- id: preset-standard',
    '  config:',
    '    plugins:',
    '      - id: compaction-basic',
    '        config:',
    '          thresholdRatio: 0.4',
    '          retainRatio: 0.08',
  ].join('\n')
  const before = winMod.readKnobs(patch)
  assert.equal(before.blocks, 2, '应识别两个 compaction-basic 块')
  assert.equal(before.thresholdRatio, 0.4)
  assert.equal(before.consistent, true)
  const out = winMod.writeKnobs(patch, { thresholdRatio: 0.55, retainRatio: 0.1 })
  assert.equal(out.replaced, 4, '两份块各两个键')
  assert.equal(out.touchedBlocks, 2)
  const after = winMod.readKnobs(out.text)
  assert.equal(after.thresholdRatio, 0.55)
  assert.equal(after.retainRatio, 0.1)
  assert.ok(out.text.includes('    thresholdRatio: 0.9'), '块外阈值不能被改')
  assert.ok(out.text.includes('        thresholdRatio: 0.7'), '别的插件行不能被改')
  assert.ok(out.text.startsWith('# profile'), '头部注释保留')
})

test('上下文窗口：triggersFor 与 compaction-basic 的预算算法一致', async () => {
  const t1 = winMod.triggersFor({ contextWindow: 1000000, maxOutputTokens: 256000, headroomTokens: 64000, thresholdRatio: 0.5, retainRatio: 0.1 })
  assert.equal(t1.triggerTokens, 500000)
  assert.equal(t1.retainTokens, 100000)
  const t2 = winMod.triggersFor({ contextWindow: 1000000, maxOutputTokens: 256000, headroomTokens: 64000, thresholdRatio: 0.9, retainRatio: 0.1 })
  assert.equal(t2.triggerTokens, 680000, '超过预算时以预算为准')
})

test('上下文窗口：saveKnobs 原子写回并保留 .bak', async () => {
  const dir = path.join(tmp, 'profile-win')
  fs.mkdirSync(dir, { recursive: true })
  const patchPath = path.join(dir, 'cordis.patch.yml')
  fs.writeFileSync(patchPath, ['- id: compaction-basic', '  config:', '    thresholdRatio: 0.4', '    retainRatio: 0.08'].join('\n'), 'utf8')
  const result = winMod.saveKnobs(dir, { thresholdRatio: 0.3, retainRatio: 0.06 })
  assert.equal(result.changed, true)
  assert.ok(fs.existsSync(patchPath + '.bak'), '应保留备份')
  const text = fs.readFileSync(patchPath, 'utf8')
  assert.ok(text.includes('thresholdRatio: 0.3') && text.includes('retainRatio: 0.06'), text)
  assert.equal(fs.readdirSync(dir).filter((f) => f.includes('.tmp-')).length, 0, '不应残留临时文件')
})

test('上下文窗口：profile 定位按启用插件的 profile，不硬回退到 clean', async () => {
  const home = path.join(tmp, 'dsh-home')
  const writeProfile = (name, bundles) => {
    const dir = path.join(home, 'profiles', name)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dsh: { profile: { bundles } } }), 'utf8')
  }
  writeProfile('clean', ['@deepseek-ai/dsh-base'])
  writeProfile('desktop', ['@deepseek-ai/dsh-base', 'dsh-token-trim'])
  const resolved = winMod.resolveProfileDir({ env: { DSH_HOME: home }, argv: [], home })
  assert.equal(resolved.dir, path.join(home, 'profiles', 'desktop'))
  assert.equal(resolved.via, '启用本插件的 profile')
  const explicit = winMod.resolveProfileDir({ config: { profile: 'clean' }, env: { DSH_HOME: home }, argv: [], home })
  assert.equal(explicit.dir, path.join(home, 'profiles', 'clean'))
})

let passed = 0
const failures = []
for (const c of cases) {
  const isRegression = c.name.startsWith('回归：')
  const ctxObj = makeCtx(isRegression
    ? {
        dryRun: true,
        manifest: path.join(tmp, 'deep', 'nested', 'manifest.jsonl'),
        artifactDir: path.join(tmp, 'deep', 'nested', 'artifacts'),
      }
    : c.name === 'dryRun 不改内容但记账'
      ? { dryRun: true, manifest: path.join(tmp, 'manifest-dry.jsonl') }
      : c.name.startsWith('salience=false')
        ? { salience: false }
        : c.name.startsWith('learnedSalience=false')
          ? { learnedSalience: false }
          : c.name.startsWith('重跑闭环可关')
          ? { rerunClosure: false }
          : c.name.startsWith('compactionPrompt=layered')
            ? { compactionPrompt: 'layered', manifest: path.join(tmp, 'cp-a', 'manifest.jsonl'), artifactDir: path.join(tmp, 'cp-a', 'artifacts') }
            : c.name.startsWith('新版压缩指令')
              ? { compactionPrompt: 'layered', manifest: path.join(tmp, 'cp-f', 'manifest.jsonl'), artifactDir: path.join(tmp, 'cp-f', 'artifacts') }
            : c.name.startsWith('压缩请求结构不符')
              ? { compactionPrompt: 'layered', manifest: path.join(tmp, 'cp-b', 'manifest.jsonl'), artifactDir: path.join(tmp, 'cp-b', 'artifacts') }
              : c.name.startsWith('compaction_prompt 工具')
                ? { manifest: path.join(tmp, 'cp-c', 'manifest.jsonl'), artifactDir: path.join(tmp, 'cp-c', 'artifacts') }
                : c.name.startsWith('compactionPrompt=default')
                  ? { compactionPrompt: 'default', manifest: path.join(tmp, 'cp-d', 'manifest.jsonl'), artifactDir: path.join(tmp, 'cp-d', 'artifacts') }
                  : c.name.startsWith('压缩改写会在 init.log 留痕')
                    ? { compactionPrompt: 'layered', manifest: path.join(tmp, 'cp-e', 'manifest.jsonl'), artifactDir: path.join(tmp, 'cp-e', 'artifacts') }
                    : c.name.startsWith('压缩调用 effort 对齐（layered）')
                      ? { compactionPrompt: 'layered', manifest: path.join(tmp, 'cp-i', 'manifest.jsonl'), artifactDir: path.join(tmp, 'cp-i', 'artifacts') }
                      : c.name.startsWith('压缩调用 effort 对齐（default）')
                        ? { compactionPrompt: 'default', manifest: path.join(tmp, 'cp-j', 'manifest.jsonl'), artifactDir: path.join(tmp, 'cp-j', 'artifacts') }
                        : c.name.startsWith('已下线的 hybrid 残留')
                          ? { compactionPrompt: 'hybrid', manifest: path.join(tmp, 'cp-k', 'manifest.jsonl'), artifactDir: path.join(tmp, 'cp-k', 'artifacts') }
                          : c.name.startsWith('压缩调用 effort 对齐（关闭）')
                            ? { compactionPrompt: 'layered', compactionEffortAlign: false, manifest: path.join(tmp, 'cp-l', 'manifest.jsonl'), artifactDir: path.join(tmp, 'cp-l', 'artifacts') }
                            : {})
  lastTool = ctxObj.tool
  lastHandlers = ctxObj.handlers
  lastTools = ctxObj.tools
  try {
    await c.fn(ctxObj.handler)
    passed += 1
    console.log(`  ✅ ${c.name}`)
  } catch (e) {
    failures.push({ name: c.name, error: e.message })
    console.log(`  ❌ ${c.name}: ${e.message}`)
  }
}
console.log(`\n通过 ${passed}/${cases.length}`)
if (failures.length) { console.log(JSON.stringify(failures, null, 2)); process.exitCode = 1 }
fs.rmSync(tmp, { recursive: true, force: true })
