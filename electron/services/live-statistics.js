import { CANDLE_INTERVALS } from './market-records.js'

const FIVE_MINUTES = CANDLE_INTERVALS['5m']
const RETENTION_MS = 3 * CANDLE_INTERVALS['1H']
const OI_FRESHNESS_MS = 30_000
const TRADE_REPLAY_LIMIT = 2_048

const timestamp = value => Number.isSafeInteger(value) && value >= 0
const instrumentId = value => typeof value === 'string' && /^[A-Za-z0-9-]{1,128}$/.test(value)
const bucketStart = value => Math.floor(value / FIVE_MINUTES) * FIVE_MINUTES
const sourceNumber = value => typeof value === 'string' && value.trim() ? Number(value) : value

function nonnegativeAmount(value) {
  const number = sourceNumber(value)
  return Number.isFinite(number) && number >= 0 ? number : null
}

function candleClose({ timestamp: start, timeframe }) {
  if (typeof timeframe !== 'string' || !Object.hasOwn(CANDLE_INTERVALS, timeframe)) return null
  const interval = CANDLE_INTERVALS[timeframe]
  return timestamp(start) && start % interval === 0 ? start + interval : null
}

/** An instrument's observations for its current listing lifetime. */
class InstrumentStatistics {
  #activeSince = null
  #coverage = []
  #trades = new Map()
  #interest = new Map()
  #replay = new Map()
  #retiredThrough = -1n
  #unsequencedRetiredThrough = -1
  #prunedAt = null

  get observingTrades() { return this.#activeSince !== null }

  get retainsObservations() {
    return this.observingTrades || this.#coverage.length > 0 || this.#trades.size > 0 || this.#interest.size > 0
  }

  start(receivedAt) {
    this.#activeSince ??= receivedAt
  }

  disconnect(receivedAt) {
    if (!this.observingTrades) return
    this.#coverage.push({ from: this.#activeSince, through: Math.max(this.#activeSince, receivedAt) })
    this.#activeSince = null
  }

  clearInterest() { this.#interest.clear() }

  prune(cutoff) {
    const boundary = bucketStart(cutoff)
    if (this.#prunedAt === boundary) return
    this.#prunedAt = boundary
    this.#coverage = this.#coverage.filter(value => value.through >= cutoff)
    for (const key of this.#trades.keys()) if (key + FIVE_MINUTES <= cutoff) this.#trades.delete(key)
    for (const key of this.#interest.keys()) if (key + FIVE_MINUTES <= cutoff) this.#interest.delete(key)
    for (const [id, value] of this.#replay) if (value.time < cutoff) this.#replay.delete(id)
  }

  acceptsTradeAt(time, cutoff) {
    return time >= this.#activeSince && time >= cutoff
  }

  invalidateTradePeriod(time) {
    this.#tradeBucket(time).valid = false
  }

  observeTrade({ tradeId, side, size, time }) {
    const bucket = this.#tradeBucket(time)
    const previous = this.#replay.get(tradeId)
    if (previous) {
      // A conflicting replay makes both observations unreliable.
      if (previous.side !== side || previous.size !== size || previous.time !== time) {
        bucket.valid = false
        const original = this.#trades.get(bucketStart(previous.time))
        if (original) original.valid = false
      }
      return
    }

    const sequence = /^\d{1,40}$/.test(tradeId) ? BigInt(tradeId) : null
    // An unseen trade at or below a retired watermark might be a replay.
    if (sequence === null ? time <= this.#unsequencedRetiredThrough : sequence <= this.#retiredThrough) {
      bucket.valid = false
      return
    }

    this.#replay.set(tradeId, { side, size, time, sequence })
    this.#trimReplay()
    bucket.latestTimestamp = Math.max(bucket.latestTimestamp, time)
    // OKX reports aggregate contract size. Execution count is metadata.
    bucket[side] += size
  }

  #trimReplay() {
    if (this.#replay.size <= TRADE_REPLAY_LIMIT) return
    const [id, oldest] = this.#replay.entries().next().value
    this.#replay.delete(id)
    if (oldest.sequence === null) {
      this.#unsequencedRetiredThrough = Math.max(this.#unsequencedRetiredThrough, oldest.time)
    } else if (oldest.sequence > this.#retiredThrough) {
      this.#retiredThrough = oldest.sequence
    }
  }

  #tradeBucket(time) {
    const key = bucketStart(time)
    let bucket = this.#trades.get(key)
    if (!bucket) {
      bucket = { buy: 0, sell: 0, latestTimestamp: time, valid: true }
      this.#trades.set(key, bucket)
    }
    return bucket
  }

  observeInterest(time, value) {
    const key = bucketStart(time)
    // Keep the last sample in each five-minute period and any sample taken
    // exactly at its start, which also belongs to the preceding candle close.
    const bucket = this.#interest.get(key) ?? {}
    const sample = { time, value }
    if (!bucket.latest || time >= bucket.latest.time) bucket.latest = sample
    if (time === key) bucket.boundary = sample
    this.#interest.set(key, bucket)
  }

  coversTrades(from, through) {
    return this.observingTrades && this.#activeSince <= from
      || this.#coverage.some(value => value.from <= from && value.through >= through)
  }

  #interestAt(through) {
    // Freshness is shorter than one bucket. Only the current and previous
    // buckets can contain a sample that is both fresh and at/before through.
    const key = bucketStart(through)
    const bucket = this.#interest.get(key)
    const sample = bucket?.latest.time <= through
      ? bucket.latest
      : bucket?.boundary ?? this.#interest.get(key - FIVE_MINUTES)?.latest
    return sample && through - sample.time <= OI_FRESHNESS_MS ? sample.value : null
  }

  enrich(candle, result, close, receivedAt, cutoff) {
    const { timestamp: start, confirmed } = candle
    const through = confirmed ? close : Math.min(close, receivedAt)
    if (through < start || start < cutoff) return
    const interest = this.#interestAt(through)
    if (interest !== null) result.oi = interest
    if (receivedAt < through || !this.coversTrades(start, through)) return
    const volume = nonnegativeAmount(candle.volume)
    if (volume === null) return

    let buy = 0, sell = 0
    for (let time = start; time < close; time += FIVE_MINUTES) {
      const bucket = this.#trades.get(time)
      if (!bucket) continue
      if (!bucket.valid || bucket.latestTimestamp > through) return
      buy += bucket.buy
      sell += bucket.sell
    }

    // Reconcile a closed candle exactly within numeric tolerance. A forming
    // candle can trail the independent trades stream.
    const total = buy + sell, tolerance = Math.max(1e-8, volume * 1e-10)
    if (!Number.isFinite(total) || total + tolerance < volume
      || confirmed && Math.abs(total - volume) > tolerance) return
    result.buy = buy
    result.sell = sell
  }
}

/** Statistics observed by the public socket, without a historical fallback. */
export class LiveStatistics {
  #now
  #maxClockSkewMS
  #instruments = new Map()
  #cutoff = -RETENTION_MS

  constructor(options = {}) {
    this.#now = options.now ?? Date.now
    if (typeof this.#now !== 'function') throw new TypeError('now must be a function.')
    this.#maxClockSkewMS = timestamp(options.maxClockSkewMS) ? options.maxClockSkewMS : 0
  }

  #observation(instId, receivedAt, create = false) {
    if (!instrumentId(instId) || !timestamp(receivedAt)) return null
    this.#cutoff = Math.max(this.#cutoff, receivedAt - RETENTION_MS)
    let observation = this.#instruments.get(instId)
    if (!observation && create) {
      observation = new InstrumentStatistics()
      this.#instruments.set(instId, observation)
    }
    observation?.prune(this.#cutoff)
    return observation
  }

  start(instId, receivedAt = this.#now()) {
    this.#observation(instId, receivedAt, true)?.start(receivedAt)
  }

  remove(instIds) {
    for (const instId of instIds) this.#instruments.delete(instId)
  }

  /** Retire OI observations without disturbing trade coverage. */
  clearInterest(instId) {
    this.#instruments.get(instId)?.clearInterest()
  }

  /** Every interruption breaks coverage, even when reconnection is immediate. */
  disconnect(instIds, receivedAt = this.#now()) {
    if (!Array.isArray(instIds) || !timestamp(receivedAt)) return
    for (const instId of instIds) this.#observation(instId, receivedAt)?.disconnect(receivedAt)
    for (const [instId, observation] of this.#instruments) {
      observation.prune(this.#cutoff)
      if (!observation.retainsObservations) this.#instruments.delete(instId)
    }
  }

  trades(instId, rows, receivedAt = this.#now()) {
    const observation = this.#observation(instId, receivedAt)
    if (!observation?.observingTrades || !Array.isArray(rows)) return
    const latestExpected = receivedAt + this.#maxClockSkewMS
    for (const raw of rows) {
      if (raw?.instId !== undefined && raw.instId !== instId) continue
      const time = sourceNumber(raw?.ts)
      if (!timestamp(time) || time > latestExpected) {
        observation.invalidateTradePeriod(receivedAt)
        continue
      }
      if (!observation.acceptsTradeAt(time, this.#cutoff)) continue
      const { tradeId, side } = raw
      const size = nonnegativeAmount(raw.sz)
      if ((side === 'buy' || side === 'sell') && typeof tradeId === 'string' && tradeId.trim() && size !== null) {
        observation.observeTrade({ tradeId, side, size, time })
      } else observation.invalidateTradePeriod(time)
    }
  }

  openInterest(instId, raw, receivedAt = this.#now()) {
    const observation = this.#observation(instId, receivedAt, true)
    if (!observation || raw?.instId !== undefined && raw.instId !== instId) return
    const time = sourceNumber(raw?.ts)
    if (!timestamp(time) || time > receivedAt + this.#maxClockSkewMS || time < this.#cutoff) return
    const value = nonnegativeAmount(raw.oi)
    if (value !== null) observation.observeInterest(time, value)
  }

  canFinalize(candle, receivedAt = this.#now()) {
    const close = candleClose(candle)
    if (close === null || receivedAt < close) return false
    return this.#observation(candle.instrument, receivedAt)?.coversTrades(candle.timestamp, close) ?? false
  }

  enrich(candle, receivedAt = this.#now()) {
    const result = { ...candle }
    const close = candleClose(candle)
    if (close === null) return result
    this.#observation(candle.instrument, receivedAt)?.enrich(candle, result, close, receivedAt, this.#cutoff)
    return result
  }
}
