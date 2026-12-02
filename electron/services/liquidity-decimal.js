export const HUNDRED = { n: 100n, d: 1n }
export const ZERO = { n: 0n, d: 1n }

// Compare decimal API prices and configured boundaries exactly. Binary
// subtraction alone can turn an exactly 0.05% spread into 0.049999999999997%.
const gcd = (left, right) => {
  let a = left < 0n ? -left : left, b = right
  while (b) [a, b] = [b, a % b]
  return a
}
const fraction = (n, d = 1n) => {
  if (d < 0n) { n = -n; d = -d }
  const divisor = gcd(n, d)
  return { n: n / divisor, d: d / divisor }
}
export const add = (a, b) => fraction(a.n * b.d + b.n * a.d, a.d * b.d)
export const subtract = (a, b) => fraction(a.n * b.d - b.n * a.d, a.d * b.d)
export const multiply = (a, b) => fraction(a.n * b.n, a.d * b.d)
export const divide = (a, b) => fraction(a.n * b.d, a.d * b.n)
export const compare = (a, b) => {
  const difference = a.n * b.d - b.n * a.d
  return difference < 0n ? -1 : difference > 0n ? 1 : 0
}

function decimal(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return null
  if (typeof value === 'string' && !value.trim()) return null
  if (!Number.isFinite(Number(value))) return null
  const text = String(value).trim()
  if (text.length > 350) return null
  const match = /^([+-]?)(\d+)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(text)
  if (!match) return null
  const scale = (match[3]?.length ?? 0) - Number(match[4] ?? 0)
  if (Math.abs(scale) > 350) return null
  const numerator = BigInt(`${match[1] === '-' ? '-' : ''}${match[2]}${match[3] ?? ''}`)
  return scale >= 0 ? fraction(numerator, 10n ** BigInt(scale)) : fraction(numerator * 10n ** BigInt(-scale))
}

export function numeric(value) {
  if (!value) return null
  let result = Number(value.n) / Number(value.d)
  if (!Number.isFinite(result)) {
    const numerator = (value.n < 0n ? -value.n : value.n).toString(), denominator = value.d.toString()
    const n = numerator.slice(0, 16), d = denominator.slice(0, 16)
    result = (value.n < 0n ? -1 : 1) * Number(n) / Number(d) * 10 ** (numerator.length - n.length - denominator.length + d.length)
  }
  return Number.isFinite(result) ? result : null
}

export const positive = value => {
  const parsed = decimal(value)
  return parsed && parsed.n > 0n ? parsed : null
}
export const nonnegative = value => {
  const parsed = decimal(value)
  return parsed && parsed.n >= 0n ? parsed : null
}
