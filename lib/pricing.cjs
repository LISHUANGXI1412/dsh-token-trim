// deepseek-flash 价格表 + 高峰/空闲判定，用于把 token 折算成钱。
//
// 官方价目（CNY / 百万 tokens，2026-12 读取）：
//   缓存命中输入  空闲 0.02 / 高峰 0.04
//   缓存未命中输入 空闲 1.00 / 高峰 2.00
//   输出          空闲 4.00 / 高峰 8.00
// 高峰 = 北京时间周一至周五（非法定节假日）9:00–12:00、14:00–18:00；其余为空闲。
// 价格会变，这里是「量级参考」，不是账单对账口径。

const FLASH = { model: 'deepseek-flash', cacheRead: 0.02, cacheMiss: 1, output: 4 }

/** 北京时间的小时/星期（不依赖系统时区偏移，用 UTC+8 硬算） */
function beijingParts(date = new Date()) {
  const shifted = new Date(date.getTime() + 8 * 3600 * 1000)
  return { hour: shifted.getUTCHours(), minute: shifted.getUTCMinutes(), day: shifted.getUTCDay() }
}

function isPeak(date = new Date()) {
  const { hour, day } = beijingParts(date)
  if (day === 0 || day === 6) return false
  if (hour >= 9 && hour < 12) return true
  if (hour >= 14 && hour < 18) return true
  return false
}

/** 打折倍率：空闲 1，高峰 2（官方说法是空闲价为高峰价的一半） */
function multiplier(date = new Date()) {
  return isPeak(date) ? 2 : 1
}

/**
 * 把 tokenUsage 的 totals 折算成 CNY。
 * @param {{uncachedInputTokens?:number, cacheReadTokens?:number, cacheWriteTokens?:number, outputTokens?:number}} totals
 */
function costOf(totals, date = new Date()) {
  const uncached = Number(totals?.uncachedInputTokens) || 0
  const cacheRead = Number(totals?.cacheReadTokens) || 0
  const cacheWrite = Number(totals?.cacheWriteTokens) || 0
  const output = Number(totals?.outputTokens) || 0
  const k = multiplier(date)
  const input = uncached + cacheRead + cacheWrite
  const inputCny = ((uncached + cacheWrite) * FLASH.cacheMiss + cacheRead * FLASH.cacheRead) * k / 1e6
  const outputCny = output * FLASH.output * k / 1e6
  const total = input + output
  return {
    model: FLASH.model,
    peak: k === 2,
    tokens: { input, output, cacheRead, uncached, cacheWrite: cacheWrite },
    cacheHitRate: input > 0 ? cacheRead / input : null,
    cny: inputCny + outputCny,
    inputCny,
    outputCny,
  }
}

module.exports = { FLASH, isPeak, multiplier, costOf, beijingParts }
