export type PairedCellCounts = {
  readonly failFail: number
  readonly failPass: number
  readonly passFail: number
  readonly passPass: number
}

export function countPairedBinary(
  pairs: readonly (readonly [baseline: boolean, candidate: boolean])[],
): PairedCellCounts {
  return pairs.reduce<PairedCellCounts>(
    (counts, [baseline, candidate]) => ({
      failFail: counts.failFail + Number(!baseline && !candidate),
      failPass: counts.failPass + Number(!baseline && candidate),
      passFail: counts.passFail + Number(baseline && !candidate),
      passPass: counts.passPass + Number(baseline && candidate),
    }),
    { failFail: 0, failPass: 0, passFail: 0, passPass: 0 },
  )
}

export function pairedDifference(counts: PairedCellCounts): number {
  const total = counts.failFail + counts.failPass + counts.passFail + counts.passPass
  return (counts.failPass - counts.passFail) / total
}

export function eBhRejectedCount(eValuesDescending: readonly number[], alpha: number): number {
  return eValuesDescending.reduce(
    (largest, eValue, index) =>
      eValue >= eValuesDescending.length / (alpha * (index + 1)) ? index + 1 : largest,
    0,
  )
}
