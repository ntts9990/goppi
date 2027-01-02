// Steps 3 to 6 of the rule text PAIRED_CASE_DECISION_V1.md in ntts9990/eosa. The step numbers below
// are its numbers. paired-case-decision.ts has the other steps.
const LIMIT_ACCURACY = 5e-11

/** Steps 7 and 8: true if a result with this limit `Q` is above the threshold. */
export type Accepts = (limit: number) => boolean

/**
 * The results that are at least as favorable as one statistic value. One more improved case or one
 * fewer worsened case never leaves the region, so two lists of smallest counts describe it. A count
 * that is too large for the planned cases means that there is no such result.
 */
export type Region = Readonly<{
  cases: number
  /** For each worsened count, the smallest improved count. */
  leastImproved: readonly number[]
  /** For each improved count, the smallest count of cases that stay the same. */
  leastSame: readonly number[]
}>

/** The coefficients of a polynomial in `z`, the constant first. */
type Polynomial = Float64Array
const UNIT: Polynomial = Float64Array.of(1)

/** The truths of step 5 with one count `K` of varying cases and one direction `s` of the others. */
export type Family = Readonly<{ varying: number; isImproving: boolean }>

/** Independent trials with one success probability, given at the two ends of a range. */
type Group = Readonly<{ trials: number; atLow: number; atHigh: number }>

/** Step 3. The score statistic of Tango (1998) for "the difference is `threshold`". */
export function statistic(
  cases: number,
  improved: number,
  worsened: number,
  threshold: number,
): number {
  // The subtraction from 0 prevents a negative zero.
  if (threshold < 0) return 0 - statistic(cases, worsened, improved, -threshold)
  const spread = cases * threshold * (1 - threshold)
  const middle = -improved - worsened + (2 * cases - improved + worsened) * threshold
  const root = Math.sqrt(middle * middle + 8 * worsened * spread)
  const variance = (root - middle) / 2 + spread
  return variance === 0 ? 0 : (improved - worsened - cases * threshold) / Math.sqrt(variance)
}

/** The statistic of each result: one row for each worsened count, one entry for each improved. */
export function statistics(cases: number, threshold: number): readonly Float64Array[] {
  const rows = Array.from({ length: cases + 1 }, (_, worsened) =>
    Float64Array.from({ length: cases + 1 - worsened }, (_, improved) =>
      statistic(cases, improved, worsened, threshold),
    ),
  )
  // Step 8 refuses a table that does not agree with three conditions. This order gives the three
  // conditions for each table, and the regions need it too.
  const isOrdered = rows.every((row, worsened) =>
    row.every(
      (score, improved) =>
        !(score <= (row[improved - 1] ?? -Infinity)) &&
        !(score >= (rows[worsened - 1]?.[improved] ?? Infinity)),
    ),
  )
  if (!isOrdered)
    throw new RangeError("The statistic must grow with improved and fall with worsened")
  return rows
}

/** Step 4. */
export function regionFrom(scores: readonly Float64Array[], least: number): Region {
  const cases = scores.length - 1
  const isInside = (improved: number, worsened: number) =>
    (scores[worsened]?.[improved] ?? -Infinity) >= least
  return {
    cases,
    leastImproved: scores.map((_, worsened) =>
      firstCount(cases - worsened, (improved) => isInside(improved, worsened)),
    ),
    leastSame: scores.map((_, improved) =>
      firstCount(cases - improved, (same) => isInside(improved, cases - improved - same)),
    ),
  }
}

/** The smallest count that agrees with the condition, or `largest + 1`. */
function firstCount(largest: number, agrees: (count: number) => boolean): number {
  let count = 0
  while (count <= largest && !agrees(count)) count += 1
  return count
}

/** Step 5. Each family. A family can have no truth for a mean difference. */
export function familiesOf(cases: number): readonly Family[] {
  return Array.from({ length: cases + 1 }, (_, varying) => [
    { varying, isImproving: true },
    { varying, isImproving: false },
  ]).flat()
}

/**
 * Step 6. An upper limit of the largest probability of the region over the truths of the families.
 *
 * Each piece has the Bernstein coefficients of the probability on a part of one range. Its first and
 * last coefficients are probabilities of real truths, and no probability is above its largest one.
 * To halve a piece never makes its largest coefficient larger. So with `accepts`, the search can
 * stop when the limit is accepted or when a real truth is refused: more steps cannot change this.
 */
export function upperLimit(
  region: Region,
  mean: number,
  families: readonly Family[],
  accepts?: Accepts,
): number {
  const pieces: { limit: number; coefficients: Polynomial }[] = []
  let best = 0
  const add = (coefficients: Polynomial) => {
    pieces.push({ limit: coefficients.reduce((a, b) => Math.max(a, b)), coefficients })
    best = Math.max(best, coefficients[0] ?? 0, coefficients.at(-1) ?? 0)
  }
  const choose = binomialCoefficients(region.cases)
  for (const family of families) {
    const coefficients = bernstein(region, mean, family, choose)
    if (coefficients === null) continue
    add(coefficients)
    if (accepts?.(best) === false) return best
  }
  for (;;) {
    const index = pieces.reduce(
      (largest, { limit }, at) => (limit > (pieces[largest]?.limit ?? 0) ? at : largest),
      0,
    )
    const { limit, coefficients } = pieces[index] ?? { limit: 0, coefficients: new Float64Array() }
    const isSettled = accepts?.(limit) === true || accepts?.(best) === false
    if (isSettled || limit <= best + LIMIT_ACCURACY) return limit
    pieces.splice(index, 1)
    for (const half of halves(coefficients)) add(half)
  }
}

/**
 * Step 5 for one count of varying cases and one direction of the other cases: the Bernstein
 * coefficients on the full range of truths, or `null` if there is no truth.
 *
 * `share` is the probability that one of the other cases has the more favorable of its two results:
 * improved instead of the same, or the same instead of worsened. The mean difference is constant,
 * so a larger share has a smaller improvement rate of the varying cases.
 */
function bernstein(
  { cases, leastImproved, leastSame }: Region,
  mean: number,
  { varying, isImproving }: Family,
  choose: readonly Polynomial[],
): Polynomial | null {
  const others = cases - varying
  // Each truth has varying * (2 * rate - 1) + others * share = balance.
  const balance = cases * mean + (isImproving ? 0 : others)
  if (balance < -varying || balance > cases) return null
  const rate = (share: number) =>
    varying === 0 ? 0 : (varying + balance - others * share) / (2 * varying)
  // At each end of the range, the share or the rate is 0 or 1.
  const [lowShare, rateAtLow] = balance > varying ? [(balance - varying) / others, 1] : [0, rate(0)]
  const [highShare, rateAtHigh] =
    balance + varying < others ? [(balance + varying) / others, 0] : [1, rate(1)]

  const varyingGroup = { trials: varying, atLow: rateAtLow, atHigh: rateAtHigh }
  const otherGroup = { trials: others, atLow: lowShare, atHigh: highShare }
  const neededOthers = Array.from({ length: varying + 1 }, (_, improved) =>
    isImproving
      ? (leastImproved[varying - improved] ?? Infinity) - improved
      : (leastSame[improved] ?? Infinity),
  )
  const neededVarying = () =>
    Array.from({ length: others + 1 }, (_, count) =>
      firstCount(varying, (improved) => (neededOthers[improved] ?? Infinity) <= count),
    )
  // The two orders give the same sum. The tails of the smaller group need less work.
  const sum =
    varying < others
      ? jointTail(otherGroup, varyingGroup, neededVarying(), choose)
      : jointTail(varyingGroup, otherGroup, neededOthers, choose)
  return sum.map((coefficient, index) => coefficient / (choose[cases]?.[index] ?? 1))
}

/**
 * The probability that the second of two independent binomial counts is `needed[first]` or more.
 * The needed count never falls when the first count falls.
 *
 * The probability is a sum of products with one factor for each trial of the two groups. A success
 * has the factor `atLow + atHigh * z`, and a failure has `(1 - atLow) + (1 - atHigh) * z`. For `N`
 * trials, coefficient `i` of the sum divided by `C(N, i)` is the Bernstein coefficient `i`.
 */
function jointTail(
  first: Group,
  second: Group,
  needed: readonly number[],
  choose: readonly Polynomial[],
): Polynomial {
  const tails = binomialTails(second, choose)
  const sum = new Float64Array(first.trials + second.trials + 1)
  const failures = new Float64Array(first.trials + 1)
  failures[0] = 1
  const tailFor = (count: number) => tails[needed[count] ?? Infinity]
  // Horner's method over the first count, from the largest count down.
  let count = first.trials
  const addCount = (tail: Polynomial) => {
    timesFactor(sum, first.atLow, first.atHigh)
    const ways = choose[first.trials]?.[count] ?? 0
    addProduct(sum, failures, tail, ways)
    timesFactor(failures, 1 - first.atLow, 1 - first.atHigh)
    count -= 1
  }
  // For the largest first counts, each second count is sufficient. Its factors are then 1 + z.
  while ((needed[count] ?? Infinity) <= 0) addCount(UNIT)
  for (let trial = 0; trial < second.trials; trial += 1) timesFactor(sum, 1, 1)
  for (let tail = tailFor(count); tail !== undefined; tail = tailFor(count)) addCount(tail)
  for (; count >= 0; count -= 1) timesFactor(sum, first.atLow, first.atHigh)
  return sum
}

/** Entry `count` is the probability of `count` or more successes. */
function binomialTails(
  { trials, atLow, atHigh }: Group,
  choose: readonly Polynomial[],
): readonly Polynomial[] {
  const successes = powers(atLow, atHigh, trials)
  const failures = powers(1 - atLow, 1 - atHigh, trials)
  const tails: Polynomial[] = []
  const tail = new Float64Array(trials + 1)
  for (let count = trials; count >= 0; count -= 1) {
    const ways = choose[trials]?.[count] ?? 0
    addProduct(tail, failures[trials - count] ?? UNIT, successes[count] ?? UNIT, ways)
    tails[count] = tail.slice()
  }
  return tails
}

/** Row `k` has the binomial coefficients `C(k, i)`, for `k` from 0 to `largest`. */
export function binomialCoefficients(largest: number): readonly Polynomial[] {
  return powers(1, 1, largest)
}

/** The powers 0 to `largest` of `atLow + atHigh * z`. */
function powers(atLow: number, atHigh: number, largest: number): readonly Polynomial[] {
  const rows = [UNIT]
  for (let power = 1; power <= largest; power += 1) {
    const row = new Float64Array(power + 1)
    row.set(rows[power - 1] ?? UNIT)
    timesFactor(row, atLow, atHigh)
    rows.push(row)
  }
  return rows
}

/** Multiply in place by `atLow + atHigh * z`. A term above the last coefficient is lost. */
function timesFactor(target: Polynomial, atLow: number, atHigh: number): void {
  let previous = 0
  for (let i = 0; i < target.length; i += 1) {
    const current = target[i] ?? 0
    target[i] = atLow * current + atHigh * previous
    previous = current
  }
}

function addProduct(target: Polynomial, left: Polynomial, right: Polynomial, scale: number): void {
  for (let i = 0; i < left.length; i += 1) {
    const factor = scale * (left[i] ?? 0)
    if (factor === 0) continue
    for (let j = 0; j < right.length; j += 1)
      target[i + j] = (target[i + j] ?? 0) + factor * (right[j] ?? 0)
  }
}

/** The step of de Casteljau at the middle. */
function halves(coefficients: Polynomial): readonly [Polynomial, Polynomial] {
  const left = new Float64Array(coefficients.length)
  const right = coefficients.slice()
  for (let end = right.length; end > 0; end -= 1) {
    left[right.length - end] = right[0] ?? 0
    for (let i = 0; i + 1 < end; i += 1) right[i] = ((right[i] ?? 0) + (right[i + 1] ?? 0)) / 2
  }
  return [left, right]
}
