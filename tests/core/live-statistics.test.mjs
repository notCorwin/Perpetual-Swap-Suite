import assert from 'node:assert/strict'
import test from 'node:test'
import { LiveStatistics } from '../../electron/services/live-statistics.js'

const instrument = 'BTC-USDT-SWAP'
const start = Date.UTC(2024, 0, 1)
const step = 300_000

const candle = (timestamp, volume, fields = {}) => ({
  instrument, timeframe: '5m', timestamp, volume, confirmed: true, buy: null, sell: null, oi: null, ...fields,
})
const trade = (tradeId, timestamp, sz, side = 'buy') => ({ tradeId, ts: String(timestamp), sz: String(sz), side })

test('only a single uninterrupted subscription can establish complete taker coverage', () => {
  const statistics = new LiveStatistics()
  const close = start + step
  const first = candle(start, 5)
  statistics.start(instrument, start + 1)
  statistics.trades(instrument, [trade('1', start + 2, 5)], start + 2)
  assert.equal(statistics.canFinalize(first, close), false)
  assert.deepEqual(statistics.enrich(first, close), first)

  statistics.disconnect([instrument], close)
  statistics.start(instrument, close)
  statistics.trades(instrument, [trade('2', close + 1, 5)], close + 1)
  statistics.disconnect([instrument], close + 2)
  statistics.start(instrument, close + 2)
  const second = candle(close, 5)
  assert.equal(statistics.canFinalize(second, close + step), false)
  assert.deepEqual(statistics.enrich(second, close + step), second)

  statistics.trades(instrument, [trade('3', close + step + 1, 5)], close + step + 1)
  const third = candle(close + step, 5)
  statistics.disconnect([instrument], close + 2 * step)
  assert.equal(statistics.canFinalize(third, close + 2 * step), true)
  assert.deepEqual(statistics.enrich(third, close + 2 * step), { ...third, buy: 5, sell: 0 })

  statistics.remove([instrument])
  assert.equal(statistics.canFinalize(third, close + 2 * step), false)
  assert.deepEqual(statistics.enrich(third, close + 2 * step), third)
})

test('confirmed totals reconcile with contract volume and count each native trade once', () => {
  const statistics = new LiveStatistics()
  const close = start + 3 * step
  statistics.start(instrument, start)
  const first = { ...trade('1', start + 1, 2), count: '40' }
  statistics.trades(instrument, [first, { ...first }, trade('2', start + step + 1, 3, 'sell')], start + step + 1)
  const parent = candle(start, 7, { timeframe: '15m' })
  assert.deepEqual(statistics.enrich(parent, close), parent)

  const forming = { ...parent, confirmed: false, volume: 4 }
  assert.deepEqual(statistics.enrich(forming, start + step + 1), { ...forming, buy: 2, sell: 3 })
  statistics.trades(instrument, [trade('3', close - 1, 2, 'sell')], close)
  assert.deepEqual(statistics.enrich(parent, close), { ...parent, buy: 2, sell: 5 })
  assert.deepEqual(statistics.enrich({ ...parent, volume: 6 }, close), { ...parent, volume: 6 })
  assert.deepEqual(statistics.enrich(parent, close - 1), parent)
})

test('contradictory trade replays invalidate both affected periods', () => {
  const statistics = new LiveStatistics()
  const close = start + step
  statistics.start(instrument, start)
  statistics.trades(instrument, [trade('1', start + 1, 4)], start + 1)
  const first = candle(start, 4)
  assert.deepEqual(statistics.enrich(first, close), { ...first, buy: 4, sell: 0 })

  statistics.trades(instrument, [trade('1', close + 1, 4), trade('2', close + 2, 6)], close + 2)
  const second = candle(close, 6)
  assert.deepEqual(statistics.enrich(first, close + step), first)
  assert.deepEqual(statistics.enrich(second, close + step), second)
})

test('out-of-order trades above the retired watermark remain valid while evicted replays invalidate totals', () => {
  const statistics = new LiveStatistics()
  const close = start + step
  const receivedAt = start + 1
  statistics.start(instrument, start)
  const trades = Array.from({ length: 2_049 }, (_, index) => trade(String(index * 2 + 10), receivedAt, 1))
  statistics.trades(instrument, trades, receivedAt)
  statistics.trades(instrument, [trade('11', receivedAt, 1)], receivedAt)
  const first = candle(start, trades.length + 1)
  assert.deepEqual(statistics.enrich(first, close), { ...first, buy: trades.length + 1, sell: 0 })

  statistics.trades(instrument, [trades[0]], close)
  assert.deepEqual(statistics.enrich(first, close), first)
})

test('invalid timestamps mark the receiving period incomplete while wrong instruments are ignored', () => {
  const statistics = new LiveStatistics({ maxClockSkewMS: 5 })
  const close = start + step
  statistics.start(instrument, start)
  statistics.trades(instrument, [trade('1', start + 6, 2), { instId: 'ETH-USDT-SWAP' }], start + 1)
  const first = candle(start, 2)
  assert.deepEqual(statistics.enrich(first, close), { ...first, buy: 2, sell: 0 })

  statistics.trades(instrument, [trade('2', close + 1, 4), trade('3', close + 7, 1)], close + 1)
  const second = candle(close, 4)
  assert.deepEqual(statistics.enrich(second, close + step), second)
  assert.deepEqual(statistics.enrich(first, close + step), { ...first, buy: 2, sell: 0 })
})

test('a candle close takes fresh contract OI at or before the close independently of taker coverage', () => {
  const statistics = new LiveStatistics()
  const close = start + step
  statistics.openInterest(instrument, { ts: close - 1, oi: '20', oiUsd: '200' }, close - 1)
  statistics.openInterest(instrument, { ts: close, oi: '25', oiUsd: '250' }, close)
  statistics.openInterest(instrument, { ts: close + 5, oi: '30', oiUsd: '300' }, close + 5)
  const first = candle(start, 2)
  assert.deepEqual(statistics.enrich(first, close + 5), { ...first, oi: 25 })
  const forming = candle(close, 2, { confirmed: false })
  assert.deepEqual(statistics.enrich(forming, close + 30_005), { ...forming, oi: 30 })
  assert.deepEqual(statistics.enrich(forming, close + 30_006), forming)
  statistics.clearInterest(instrument)
  assert.deepEqual(statistics.enrich(first, close + 30_006), first)
})
