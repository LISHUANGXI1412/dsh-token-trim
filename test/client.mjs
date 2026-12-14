// 前端辅助函数的单测：加载客户端面板模块（stub 掉 react / window），只测纯函数。
//
// 来历：0.7.0 在 costText 里调用了组件作用域的 t()，渲染时抛 ReferenceError 把
// 整个「节省」页打死。这个测试就是防这一类回归。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const source = fs.readFileSync(path.join(here, '..', 'client', 'panel.js'), 'utf8')

let plugin = null
global.window = {
  __ModuleLoader__: {
    load(def) {
      plugin = def.factory((id) => {
        if (id === 'react') return { createElement: () => null }
        return {}
      })
    },
  },
}
global.document = { createElement: () => ({ dataset: {}, style: {}, remove() {} }), head: { appendChild() {} } }

// 直接执行模块体（它只调用 window.__ModuleLoader__.load，不会碰 React 渲染）
new Function(source)()
assert.ok(plugin, '客户端模块没有通过 __ModuleLoader__ 注册')
assert.ok(plugin.__test__, '客户端模块缺少 __test__ 钩子')

const { costText, fmtCny } = plugin.__test__

assert.equal(fmtCny(0), '¥0')
assert.equal(fmtCny(0.004), '<¥0.01')
assert.equal(fmtCny(0.123), '¥0.123')
assert.equal(fmtCny(12.345), '¥12.35')

const cost = { cny: 24.81, cacheHitRate: 0.9804, avgContext: 235431, tokens: { input: 1 }, steps: 128 }

// 正常路径：有 t 函数
assert.equal(costText(cost, (k) => (k === 'sessPerStep' ? '/步' : k)), '¥24.81 · 98% · 235K/步')

// 回归路径：漏传 t 不能抛错（0.7.0 白屏的根因）
const withoutT = costText(cost)
assert.ok(typeof withoutT === 'string' && withoutT.includes('¥'), '漏传 t 时应降级而不是抛错')
assert.ok(withoutT.includes('/step'))

// 脏数据不能炸
assert.equal(costText(null), null)
assert.equal(costText({}), null)
assert.equal(costText({ cny: 1 }), null, '没有 tokens 字段直接不显示')
assert.equal(costText({ cny: 1, tokens: {}, cacheHitRate: null, avgContext: null }), '¥1.00')

console.log('客户端辅助函数测试通过：costText / fmtCny（4 条回归断言）')
