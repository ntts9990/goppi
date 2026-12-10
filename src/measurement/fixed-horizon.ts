import type { PairedBinaryCounts } from "./paired.js"

export const PAIRED_BINARY_INTERVAL_METHOD = "tango_score_interval" as const

const NORMAL_QUANTILES = new Map<number, number>()

export type McNemarResult = Readonly<{
  discordant: number
  exact_p_value: number
  mid_p_value: number
}>

export type ScoreInterval = Readonly<{
  estimate: number
  level: number
  low: number
  high: number
}>

export function pairedDelta(counts: PairedBinaryCounts): number {
  const total = totalPairedBinary(counts)
  return total === 0 ? 0 : (counts.fail_pass - counts.pass_fail) / total
}

export function exactMcNemar(
  discordance: Readonly<{ fail_pass: number; pass_fail: number }>,
): McNemarResult {
  const discordant = discordance.fail_pass + discordance.pass_fail
  if (discordant === 0) {
    return { discordant: 0, exact_p_value: 1, mid_p_value: 1 }
  }
  const observedMass = binomialMass(discordant, discordance.fail_pass)
  const greaterTail = binomialUpperTail(discordant, discordance.fail_pass + 1)
  return {
    discordant,
    exact_p_value: Math.min(1, greaterTail + observedMass),
    mid_p_value: Math.min(1, greaterTail + observedMass / 2),
  }
}

export function tangoScoreInterval(counts: PairedBinaryCounts, alpha: number): ScoreInterval {
  const total = totalPairedBinary(counts)
  const estimate = pairedDelta(counts)
  const level = 1 - alpha
  if (total === 0) return { estimate, level, low: -1, high: 1 }
  const critical = inverseNormal(1 - alpha / 2)
  if (counts.fail_pass === 0 && counts.pass_fail === 0) {
    const bound = critical ** 2 / (total + critical ** 2)
    return { estimate, level, low: -bound, high: bound }
  }
  return {
    estimate,
    level,
    low: solveScoreLimit(counts, critical, -1, estimate),
    high: solveScoreLimit(counts, -critical, estimate, 1),
  }
}

export function minimumDiscordanceForMidP(alpha: number): number {
  let discordant = 1
  while (0.5 ** (discordant + 1) > alpha) discordant += 1
  return discordant
}

function solveScoreLimit(
  counts: PairedBinaryCounts,
  target: number,
  initialLow: number,
  initialHigh: number,
): number {
  let low = initialLow
  let high = initialHigh
  for (let iteration = 0; iteration < 100; iteration += 1) {
    const middle = (low + high) / 2
    if (tangoScore(counts, middle) > target) low = middle
    else high = middle
  }
  return (low + high) / 2
}

function tangoScore(counts: PairedBinaryCounts, theta: number): number {
  const total = totalPairedBinary(counts)
  const delta = -theta
  const coefficientA = 2 * total
  const coefficientB =
    -counts.fail_pass - counts.pass_fail - (2 * total - counts.fail_pass + counts.pass_fail) * delta
  const coefficientC = counts.pass_fail * delta * (delta + 1)
  const discriminant = Math.max(0, coefficientB ** 2 - 4 * coefficientA * coefficientC)
  const constrainedPassFail = (Math.sqrt(discriminant) - coefficientB) / (2 * coefficientA)
  const variance = total * (2 * constrainedPassFail - delta * (delta + 1))
  const numerator = counts.fail_pass - counts.pass_fail + total * delta
  if (variance <= 0) return numerator >= 0 ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY
  return numerator / Math.sqrt(variance)
}

export function totalPairedBinary(counts: PairedBinaryCounts): number {
  return counts.fail_fail + counts.fail_pass + counts.pass_fail + counts.pass_pass
}

function binomialUpperTail(trials: number, lower: number): number {
  if (lower > trials) return 0
  const logs = Array.from({ length: trials - lower + 1 }, (_, offset) =>
    logBinomialMass(trials, lower + offset),
  )
  const maximum = Math.max(...logs)
  return Math.exp(maximum) * logs.reduce((sum, value) => sum + Math.exp(value - maximum), 0)
}

function binomialMass(trials: number, successes: number): number {
  return Math.exp(logBinomialMass(trials, successes))
}

function logBinomialMass(trials: number, successes: number): number {
  const mirrored = Math.min(successes, trials - successes)
  let logChoose = 0
  for (let index = 1; index <= mirrored; index += 1) {
    logChoose += Math.log(trials - mirrored + index) - Math.log(index)
  }
  return logChoose - trials * Math.LN2
}

function inverseNormal(probability: number): number {
  const cached = NORMAL_QUANTILES.get(probability)
  if (cached !== undefined) return cached
  let low = -9
  let high = 9
  for (let iteration = 0; iteration < 64; iteration += 1) {
    const middle = (low + high) / 2
    if (normalCdf(middle) < probability) low = middle
    else high = middle
  }
  const quantile = (low + high) / 2
  NORMAL_QUANTILES.set(probability, quantile)
  return quantile
}

function normalCdf(value: number): number {
  if (value === 0) return 0.5
  const absolute = Math.abs(value)
  const intervals = 1024
  const width = absolute / intervals
  let weightedDensity = 1 + Math.exp(-(absolute ** 2) / 2)
  for (let index = 1; index < intervals; index += 1) {
    const point = index * width
    weightedDensity += (index % 2 === 0 ? 2 : 4) * Math.exp(-(point ** 2) / 2)
  }
  const area = (width * weightedDensity) / (3 * Math.sqrt(2 * Math.PI))
  return value > 0 ? 0.5 + area : 0.5 - area
}
