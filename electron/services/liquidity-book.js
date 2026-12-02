import { HUNDRED, ZERO, add, subtract, multiply, divide, compare, positive, nonnegative } from './liquidity-decimal.js'

const BLOCK_SIZE = 32
const contractFields = instrument => [instrument?.instId, instrument?.ctVal, instrument?.ctMult, instrument?.ctValCcy]
const priceOrder = { ask: 1, bid: -1 }

function quoteConverter([instrument, rawValue, rawMultiplier, currency]) {
  const value = positive(rawValue), multiplier = positive(rawMultiplier)
  const base = typeof instrument === 'string' ? instrument.split('-')[0] : null
  if (!value || !multiplier || !base || currency !== base && currency !== 'USDT') return null
  const units = multiply(value, multiplier)
  return currency === 'USDT'
    ? contracts => multiply(contracts, units)
    : (contracts, price) => multiply(multiply(contracts, units), price)
}

function readLevel(rawPrice, rawSize, quote) {
  const price = positive(rawPrice), size = nonnegative(rawSize)
  if (!price || !size) return null
  return { rawPrice, rawSize, price, quote: quote(size, price) }
}

function buildBlock(entries, prior) {
  if (prior && prior.entries.length === entries.length && entries.every((entry, index) => entry === prior.entries[index])) return prior
  let depth = ZERO
  const through = entries.map(entry => {
    depth = add(depth, entry.quote)
    return depth
  })
  return { entries, through, depth }
}

function readSide(levels, quote, direction, prior) {
  if (!Array.isArray(levels)) return null
  const observed = [], active = []
  let previous
  for (const raw of levels) {
    if (!Array.isArray(raw)) return null
    const price = raw[0], size = raw[1]
    const cached = prior?.observed[observed.length]
    const entry = cached && Object.is(cached.rawPrice, price) && Object.is(cached.rawSize, size)
      ? cached : readLevel(price, size, quote)
    if (!entry || previous && compare(entry.price, previous) !== priceOrder[direction]) return null
    previous = entry.price
    observed.push(entry)
    if (entry.quote.n > 0n) active.push(entry)
  }

  const blocks = [], through = []
  let depth = ZERO
  for (let start = 0; start < active.length; start += BLOCK_SIZE) {
    const block = buildBlock(active.slice(start, start + BLOCK_SIZE), prior?.blocks[blocks.length])
    blocks.push(block)
    depth = add(depth, block.depth)
    through.push(depth)
  }
  return { observed, blocks, through, depth, best: active[0]?.price, base: [ZERO] }
}

function fillIndex(through, target) {
  let first = 0, last = through.length - 1
  while (first < last) {
    const middle = Math.floor((first + last) / 2)
    if (compare(through[middle], target) < 0) first = middle + 1
    else last = middle
  }
  return first
}

function baseThrough(block, count) {
  const base = block.base ??= [ZERO]
  while (base.length <= count) {
    const level = block.entries[base.length - 1]
    base.push(add(base.at(-1), divide(level.quote, level.price)))
  }
  return base[count]
}

function slippage(side, target, direction) {
  if (!side || compare(side.depth, target) < 0) return null
  const blockIndex = fillIndex(side.through, target)
  const block = side.blocks[blockIndex]
  const blockTarget = subtract(target, blockIndex ? side.through[blockIndex - 1] : ZERO)
  const levelIndex = fillIndex(block.through, blockTarget)
  const remaining = subtract(blockTarget, levelIndex ? block.through[levelIndex - 1] : ZERO)

  while (side.base.length <= blockIndex) {
    const previous = side.blocks[side.base.length - 1]
    side.base.push(add(side.base.at(-1), baseThrough(previous, previous.entries.length)))
  }
  const partial = divide(remaining, block.entries[levelIndex].price)
  const quantity = add(side.base[blockIndex], add(baseThrough(block, levelIndex), partial))
  const average = divide(target, quantity)
  const difference = direction === 'ask' ? subtract(average, side.best) : subtract(side.best, average)
  return multiply(divide(difference, side.best), HUNDRED)
}

export class LiquidityBook {
  #contract
  #bid = null
  #ask = null
  #fill

  constructor(book, instrument, prior) {
    this.#contract = contractFields(instrument)
    const quote = quoteConverter(this.#contract)
    if (!quote) return
    if (!prior?.#matches(this.#contract)) prior = null
    const bid = readSide(book?.bids, quote, 'bid', prior?.#bid)
    const ask = readSide(book?.asks, quote, 'ask', prior?.#ask)
    if (bid?.best && ask?.best && compare(bid.best, ask.best) > 0) return
    this.#bid = bid
    this.#ask = ask
  }

  matches(instrument) {
    return this.#matches(contractFields(instrument))
  }

  #matches(fields) {
    return this.#contract.every((value, index) => Object.is(value, fields[index]))
  }

  depth() {
    const bid = this.#bid?.depth ?? null
    const ask = this.#ask?.depth ?? null
    const minimum = bid && ask ? (compare(bid, ask) < 0 ? bid : ask) : null
    return { bid, ask, minimum }
  }

  slippage(target) {
    if (this.#fill?.target.n !== target.n || this.#fill.target.d !== target.d) {
      this.#fill = { target, ask: slippage(this.#ask, target, 'ask'), bid: slippage(this.#bid, target, 'bid') }
    }
    return this.#fill
  }
}
