import { HUNDRED, ZERO, add, subtract, multiply, divide, compare, numeric, positive, nonnegative } from './liquidity-decimal.js'
import { LiquidityBook } from './liquidity-book.js'

const FIVE_MINUTES = 300_000
const HOUR = 3_600_000
const configured = (criterion, key) => typeof criterion[key] === 'number' ? positive(criterion[key]) : null
const populated = value => value !== undefined && value !== null && value !== '' && !(Array.isArray(value) && value.length === 0)

function instrumentCheck(instrument) {
  if (!instrument || typeof instrument !== 'object' || Array.isArray(instrument)) return { status: 'unknown', reason: 'Instrument metadata is unavailable.' }
  const fields = { instType: 'SWAP', ctType: 'linear', settleCcy: 'USDT', state: 'live', instCategory: '1', ruleType: 'normal' }
  for (const [field, expected] of Object.entries(fields)) {
    const value = instrument[field]
    if (typeof value !== 'string' || !value) return { status: 'unknown', reason: `Instrument ${field} is unavailable.` }
    if (value !== expected) return { status: 'failed', reason: `Instrument ${field} must be ${expected}.` }
  }
  if (typeof instrument.instId !== 'string' || !/^[A-Z0-9]+-USDT-SWAP$/.test(instrument.instId)) return { status: 'unknown', reason: 'Instrument ID must identify a USDT perpetual.' }
  if (populated(instrument.expTime)) return { status: 'failed', reason: 'An expiring or scheduled delisting instrument is ineligible.' }
  // instCategory=1 is the documented Crypto class, whose normal perpetual
  // rules specify continuous 24/7 trading. Reject any additional session or
  // TradFi restriction rather than guessing what an undocumented value means.
  // openType and contTdSwTime describe initial listing, not recurring sessions.
  if (Object.entries(instrument).some(([key, value]) => /session|tradfi|tradinghours|markethours|tradingcalendar/i.test(key) && populated(value))) {
    return { status: 'unknown', reason: 'Instrument has unsupported trading-session or TradFi metadata.' }
  }
  return { status: 'verified', reason: 'Live, normal Crypto USDT linear perpetual with continuous trading rules.' }
}

export function eligibleInstrument(instrument) {
  return instrumentCheck(instrument).status === 'verified'
}

function closedWindow(candles, asOf, interval, timeframe, count) {
  if (!Number.isSafeInteger(asOf) || asOf < 0 || !Array.isArray(candles)) return null
  const end = Math.floor(asOf / interval) * interval, start = end - count * interval
  const window = new Map()
  let instrument
  for (const candle of candles) {
    if (!candle || !Number.isSafeInteger(candle.timestamp)) return null
    if (candle.timestamp < start || candle.timestamp >= end) continue
    if (candle.timestamp % interval !== 0 || candle.timeframe !== timeframe || candle.confirmed !== true || window.has(candle.timestamp)) return null
    if (candle.instrument !== undefined) {
      if (typeof candle.instrument !== 'string' || !candle.instrument || instrument !== undefined && instrument !== candle.instrument) return null
      instrument = candle.instrument
    }
    const volume = typeof candle.quoteVolume === 'number' ? nonnegative(candle.quoteVolume) : null
    if (!volume) return null
    window.set(candle.timestamp, volume)
  }
  // Unique on-grid timestamps fill the window when its cardinality matches.
  if (window.size !== count) return null
  return [...window.values()]
}

// Window ends at floor(asOf / 5m) * 5m, excludes the forming candle, and
// contains exactly 288 confirmed, native 5m quote amounts. Never reprice base
// volume, aggregate another timeframe, or deduplicate a missing interval away.
export function quoteTurnover24h(candles, asOf) {
  const volumes = closedWindow(candles, asOf, FIVE_MINUTES, '5m', 288)
  return volumes ? numeric(volumes.reduce(add, ZERO)) : null
}

export function evaluateLiquidity(input) {
  return evaluateLiquiditySnapshot(input)
}

// Market observations are immutable snapshots. Cache their exact fractions,
// never rounded output values, while comparing every new threshold afresh.
export function createLiquidityEvaluator() {
  const books = new WeakMap()
  return (input, previousBook) => evaluateLiquiditySnapshot(input, books, previousBook)
}

function evaluateLiquiditySnapshot(input, books, previousBook) {
  const { instrument, ticker, book, openInterest, hourlyCandles, turnover24hUSDT, asOf, config } = input ?? {}
  const metadata = instrumentCheck(instrument)
  const checks = [{ key: 'instrument', ...metadata, value: null }]
  const result = { turnover: null, spread: null, oiUSD: null, askSlippage: null, bidSlippage: null, volumeRatio: null, depthBid: null, depthAsk: null }
  const check = (key, evaluate) => {
    const criterion = config?.[key]
    if (criterion?.enabled === false) { checks.push({ key, status: 'disabled', value: null, reason: 'Disabled.' }); return }
    if (criterion?.enabled !== true) { checks.push({ key, status: 'unknown', value: null, reason: `The ${key} configuration is unavailable.` }); return }
    checks.push({ key, ...evaluate(criterion) })
  }
  const unknown = reason => ({ status: 'unknown', value: null, reason })
  const threshold = (value, limit, relation, reason) => {
    if (!limit) return unknown('The enabled threshold must be a finite positive number.')
    const measured = numeric(value)
    if (measured === null) return unknown('The measured value is unavailable or outside the supported numeric range.')
    return { status: relation(compare(value, limit)) ? 'verified' : 'failed', value: measured, reason }
  }

  check('spread', criterion => {
    const bid = positive(ticker?.bidPx), ask = positive(ticker?.askPx)
    if (!bid || !ask || compare(ask, bid) < 0) return unknown('A valid, non-crossed bid and ask are required for spread.')
    const spread = multiply(divide(subtract(ask, bid), bid), HUNDRED)
    result.spread = numeric(spread)
    return threshold(spread, configured(criterion, 'maxPercent'), comparison => comparison < 0, `Spread must be strictly below ${criterion.maxPercent}%.`)
  })

  let snapshot, visibleDepth
  const loadBook = () => {
    if (snapshot) return
    snapshot = books?.get(book)
    if (!snapshot?.matches(instrument)) {
      snapshot = new LiquidityBook(book, instrument, books?.get(previousBook))
      if (books && book && typeof book === 'object') books.set(book, snapshot)
    }
    const { bid, ask, minimum } = snapshot.depth()
    result.depthBid = numeric(bid)
    result.depthAsk = numeric(ask)
    visibleDepth = minimum
  }
  check('depth', criterion => {
    loadBook()
    const minimum = configured(criterion, 'minUSDT')
    if (!minimum) return unknown('The enabled depth minimum must be a finite positive number.')
    if (result.depthBid === null || result.depthAsk === null) return unknown('Valid book levels and explicit contract units are required for depth.')
    // A finite snapshot proves a lower bound, not the absence of deeper orders.
    const value = numeric(visibleDepth)
    if (compare(visibleDepth, minimum) <= 0) return { status: 'unknown', value, reason: `Visible depth does not prove that both sides strictly exceed ${criterion.minUSDT} USDT.` }
    return { status: 'verified', value, reason: `Both visible book sides strictly exceed ${criterion.minUSDT} USDT.` }
  })

  check('slippage', criterion => {
    loadBook()
    const target = configured(criterion, 'notionalUSDT'), maximum = configured(criterion, 'maxPercent')
    if (!target || !maximum) return unknown('Slippage requires finite positive notionalUSDT and maxPercent.')
    const { ask, bid } = snapshot.slippage(target)
    result.askSlippage = numeric(ask)
    result.bidSlippage = numeric(bid)
    let worst = ask
    if (bid && (!ask || compare(bid, ask) > 0)) worst = bid
    const bothMeasured = result.askSlippage !== null && result.bidSlippage !== null
    // A measured failure can disqualify the book even with one unavailable side.
    if (!bothMeasured && (!worst || compare(worst, maximum) < 0)) {
      return unknown('Both book sides must fill the entire configured USDT notional with explicit contract units.')
    }
    return threshold(worst, maximum, comparison => comparison < 0, `Both sides' ${criterion.notionalUSDT} USDT slippage must be strictly below ${criterion.maxPercent}%.`)
  })

  check('volume24h', criterion => {
    const turnover = typeof turnover24hUSDT === 'number' ? nonnegative(turnover24hUSDT) : null
    if (!turnover) return unknown('Complete, actual 24h USDT quote turnover is required.')
    result.turnover = numeric(turnover)
    return threshold(turnover, configured(criterion, 'minUSDT'), comparison => comparison > 0, `Actual 24h quote turnover must strictly exceed ${criterion.minUSDT} USDT.`)
  })

  check('openInterest', criterion => {
    const oi = nonnegative(openInterest?.oiUsd)
    if (!oi) return unknown('USDT-quoted open interest is unavailable.')
    result.oiUSD = numeric(oi)
    return threshold(oi, configured(criterion, 'minUSDT'), comparison => comparison > 0, `Open interest must strictly exceed ${criterion.minUSDT} USDT.`)
  })

  check('volumeStability', criterion => {
    const maximum = configured(criterion, 'maxRatio')
    if (!maximum) return unknown('The enabled volume-stability maximum must be a finite positive number.')
    const volumes = closedWindow(hourlyCandles, asOf, HOUR, '1H', 24)
    if (!volumes) return unknown('The latest 24 consecutive, confirmed native hours with quote volumes are required.')
    if (volumes.some(volume => volume.n === 0n)) return { status: 'failed', value: null, reason: 'An hourly quote volume is zero; the max/min volume ratio is undefined or unbounded.' }
    const minimum = volumes.reduce((a, b) => compare(a, b) < 0 ? a : b), largest = volumes.reduce((a, b) => compare(a, b) > 0 ? a : b)
    const ratio = divide(largest, minimum)
    result.volumeRatio = numeric(ratio)
    return threshold(ratio, maximum, comparison => comparison < 0, `Hourly quote-volume max/min must be strictly below ${criterion.maxRatio}.`)
  })

  const status = checks.some(item => item.status === 'failed') ? 'failed' : checks.some(item => item.status === 'unknown') ? 'unknown' : 'verified'
  return { eligible: status === 'verified', status, reasons: checks.filter(item => item.status === 'failed' || item.status === 'unknown').map(item => item.reason), ...result, checks }
}
