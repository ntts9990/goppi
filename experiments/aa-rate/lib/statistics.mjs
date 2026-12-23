/**
 * Exact binomial calculations for the study report. The product has its own binomial tail in
 * TypeScript inside the build; these scripts have no build step, and the tests compare this
 * file with closed forms and with published interval tables.
 */
const logFactorials = [0]

function logFactorial(n) {
  for (let next = logFactorials.length; next <= n; next += 1)
    logFactorials.push(logFactorials[next - 1] + Math.log(next))
  return logFactorials[n]
}

function probabilityOf(n, k, p) {
  return Math.exp(
    logFactorial(n) -
      logFactorial(k) -
      logFactorial(n - k) +
      k * Math.log(p) +
      (n - k) * Math.log1p(-p),
  )
}

/** P(X >= k) when X counts successes in n independent trials that each succeed with p. */
export function binomialUpperTail(n, k, p) {
  if (k <= 0) return 1
  if (k > n || p <= 0) return 0
  if (p >= 1) return 1
  // Add the shorter side, so that a small tail does not come from 1 minus a large sum.
  if (k > n * p) {
    let tail = 0
    for (let count = n; count >= k; count -= 1) tail += probabilityOf(n, count, p)
    return Math.min(1, tail)
  }
  let below = 0
  for (let count = 0; count < k; count += 1) below += probabilityOf(n, count, p)
  return Math.max(0, 1 - below)
}

/** The p in [0, 1] at which the rising function `tail` equals `target`. */
function solve(tail, target) {
  let low = 0
  let high = 1
  for (let step = 0; step < 200 && low < high; step += 1) {
    const middle = (low + high) / 2
    if (middle === low || middle === high) break
    if (tail(middle) < target) low = middle
    else high = middle
  }
  return (low + high) / 2
}

/**
 * The exact (Clopper-Pearson) two-sided interval for a proportion: x events in n trials at the
 * given confidence. Its coverage is at least the confidence for each true proportion.
 */
export function clopperPearson(x, n, confidence) {
  if (!Number.isSafeInteger(n) || !Number.isSafeInteger(x) || n < 1 || x < 0 || x > n)
    throw new RangeError(`cannot make an interval for ${x} events in ${n} trials`)
  if (!(confidence > 0 && confidence < 1))
    throw new RangeError(`confidence must be between 0 and 1, not ${confidence}`)
  const side = (1 - confidence) / 2
  return {
    low: x === 0 ? 0 : solve((p) => binomialUpperTail(n, x, p), side),
    high: x === n ? 1 : solve((p) => binomialUpperTail(n, x + 1, p), 1 - side),
  }
}

/**
 * The exact two-sided sign test of two counts. With no difference between the two sides, each
 * event goes to either side with probability 1/2.
 */
export function signTest(left, right) {
  const events = left + right
  const larger = Math.max(left, right)
  let ways = 0n
  let choose = 1n
  for (let count = 0; count <= events; count += 1) {
    if (count >= larger) ways += choose
    choose = (choose * BigInt(events - count)) / BigInt(count + 1)
  }
  const total = 2n ** BigInt(events)
  const doubled = left === right ? total : 2n * ways
  return { events, pValue: Number((doubled * 10n ** 15n) / total) / 1e15 }
}
