import { aggregatePriceCandles } from './candle-aggregation.js'
import { CANDLE_INTERVALS } from './market-records.js'

const BASE = CANDLE_INTERVALS['5m']
const HOUR = CANDLE_INTERVALS['1H']
const parentTimeframes = ['15m', '1H']

class LiveCandleSeries {
  #rows = new Map()
  #published = new Set()
  #revision = 0
  #prefixHour = null
  #loading = null
  #retryAt = 0
  #latest
  #receivedAt
  #source

  constructor(timestamp, source) {
    this.#latest = timestamp
    this.#source = source
  }

  observe(row, receivedAt) {
    const previous = this.#rows.get(row.timestamp)
    if (!row.confirmed && previous && (previous.confirmed || row.volume < previous.volume)) return Promise.resolve()
    if (row.confirmed) this.#revision += 1
    this.#rows.set(row.timestamp, row)
    if (row.timestamp >= this.#latest) {
      this.#latest = row.timestamp
      this.#receivedAt = receivedAt
    }
    for (const timestamp of this.#rows.keys()) {
      if (timestamp < this.#latest - HOUR) this.#rows.delete(timestamp)
    }
    this.#publish()
    return this.#readPrefix()
  }

  #readPrefix() {
    const hour = Math.floor(this.#latest / HOUR) * HOUR
    if (this.#latest === hour) this.#prefixHour = hour
    if (this.#prefixHour === hour || this.#loading || this.#retryAt > Date.now()) return this.#loading ?? Promise.resolve()
    this.#prefixHour = hour

    const revision = this.#revision
    this.#loading = this.#source.read(hour, this.#latest - BASE).then(rows => {
      if (!this.#source.isCurrent()) return
      if (revision !== this.#revision) {
        this.#prefixHour = null
        return
      }
      for (const row of rows) {
        if (!this.#rows.has(row.timestamp) && row.timestamp >= this.#latest - HOUR) this.#rows.set(row.timestamp, row)
      }
      this.#retryAt = 0
      this.#publish()
    }, () => {
      if (!this.#source.isCurrent()) return
      this.#prefixHour = null
      this.#retryAt = Date.now() + 1000
    }).finally(() => { this.#loading = null })
    return this.#loading
  }

  correct(rows, replacement) {
    const from = this.#latest - HOUR, through = this.#latest
    const corrections = rows.filter(row => row.timeframe === '5m' && row.timestamp >= from && row.timestamp <= through)
    if (!corrections.length && !(replacement && replacement.from <= through && replacement.through >= from)) return

    this.#revision += 1
    if (replacement) {
      for (const timestamp of this.#rows.keys()) {
        if (timestamp >= replacement.from && timestamp <= replacement.through) this.#rows.delete(timestamp)
      }
    }
    for (const row of corrections) this.#rows.set(row.timestamp, row)
    this.#publish()
  }

  #publish() {
    for (const timeframe of parentTimeframes) {
      const row = this.#formingParent(timeframe)
      // Completed buckets are published only after their writer transaction.
      if (row?.confirmed) continue
      if (row) this.#published.add(timeframe)
      else if (!this.#published.delete(timeframe)) continue
      void this.#source.publish(timeframe, row, { receivedAt: this.#receivedAt })
    }
  }

  #formingParent(timeframe) {
    const interval = CANDLE_INTERVALS[timeframe]
    const start = Math.floor(this.#latest / interval) * interval
    const rows = []
    for (let timestamp = start; timestamp <= this.#latest; timestamp += BASE) {
      const row = this.#rows.get(timestamp)
      if (!row) return null
      rows.push(row)
    }
    const expected = (this.#latest - start) / BASE + 1
    return rows.length === expected ? aggregatePriceCandles(rows, timeframe, { forming: true }) : null
  }
}

/** Bounded live prefixes. A missing prefix is read once, outside live delivery. */
export class CandleDerivations {
  #series = new Map()

  constructor({ store, onLive }) {
    this.store = store
    this.onLive = onLive
  }

  observe(row, context = {}) {
    if (!this.#series || row.timeframe !== '5m') return Promise.resolve()
    const instId = row.instrument
    let series = this.#series.get(instId)
    if (!series) {
      series = new LiveCandleSeries(row.timestamp, {
        read: (from, through) => this.store.candles({ instrument: instId, timeframe: '5m', from, through }, 'background'),
        publish: (timeframe, candle, context) => this.onLive(instId, timeframe, candle, context),
        isCurrent: () => this.#series?.get(instId) === series,
      })
      this.#series.set(instId, series)
    }
    return series.observe(row, context.receivedAt)
  }

  correct(instId, rows, replacement) {
    this.#series?.get(instId)?.correct(rows, replacement)
  }

  remove(instIds) {
    for (const instId of instIds) this.#series?.delete(instId)
  }

  close() {
    this.#series = null
  }
}
