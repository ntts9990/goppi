/**
 * The probability of a signal for one bundle when the two arms are equal. The signal cells come
 * from the judgement of goppi, so this file holds no pass rule.
 */

function cellKey(failPass, passFail) {
  return `${failPass},${passFail}`
}

/**
 * The cells (`fail_pass`, `pass_fail`) of a bundle with `pairCount` pairs for which `judge`
 * reads `pass`. `fail_pass` counts the pairs that only the candidate role passed. The score
 * interval reads the two counts and the pair count, so the other pairs are all failed pairs.
 */
export function signalCells(judge, pairCount) {
  const cells = new Set()
  for (let failPass = 0; failPass <= pairCount; failPass += 1)
    for (let passFail = 0; failPass + passFail <= pairCount; passFail += 1) {
      const pairs = Array.from({ length: pairCount }, (_, index) => ({
        task_id: `task-${String(index).padStart(3, "0")}`,
        baseline: index >= failPass && index < failPass + passFail,
        candidate: index < failPass,
      }))
      if (judge(pairs).read === "pass") cells.add(cellKey(failPass, passFail))
    }
  return cells
}

/** The probability that two independent sessions of a task with pass rate `p` differ. */
export function discordance(passRate) {
  return 2 * passRate * (1 - passRate)
}

/**
 * The probability of a signal for one bundle with equal arms and independent tasks.
 * `discordances` holds, for each task, the probability that its two sessions differ. A pair
 * that differs goes to either side with probability 1/2.
 */
export function signalProbability(cells, discordances) {
  let mass = new Map([[cellKey(0, 0), 1]])
  for (const differ of discordances) {
    const next = new Map()
    const add = (key, value) => next.set(key, (next.get(key) ?? 0) + value)
    for (const [key, value] of mass) {
      const [failPass, passFail] = key.split(",").map(Number)
      add(key, value * (1 - differ))
      add(cellKey(failPass + 1, passFail), (value * differ) / 2)
      add(cellKey(failPass, passFail + 1), (value * differ) / 2)
    }
    mass = next
  }
  let total = 0
  for (const key of cells) total += mass.get(key) ?? 0
  return total
}

/**
 * The share of the ways to exchange the arm names inside the pairs of one bundle that give a
 * signal. `discordant` is the number of pairs in which the two sessions differ. Each such pair
 * goes to either side, so there are 2^discordant ways with the same probability.
 */
export function exchangeProbability(cells, discordant) {
  let ways = 0
  let choose = 1
  for (let failPass = 0; failPass <= discordant; failPass += 1) {
    if (cells.has(cellKey(failPass, discordant - failPass))) ways += choose
    choose = (choose * (discordant - failPass)) / (failPass + 1)
  }
  return ways / 2 ** discordant
}
