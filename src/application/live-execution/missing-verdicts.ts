/**
 * What to do when the verifier gave no verdict for some answers. The count is the one of
 * `verifier_infra`: the process failed or ran out of time, its response was not valid, or it gave no
 * verdict and no reason that counts against the answer. A baseline that ran accepts no new verifier
 * check, so the check needs a new alias.
 */
export function missingVerdictLines(count: number): readonly string[] {
  if (count === 0) return []
  return [
    `The verifier gave no usable verdict for ${count} ${count === 1 ? "answer" : "answers"}: it stopped with an error, ran out of time, or gave a response without a verdict that Goppi can use.`,
    "Check the verifier before you pay for another run: run goppi baseline prepare with a new run alias, then goppi baseline check-verifier for that baseline. Neither calls a model. If you change the verifier, make a new baseline plan first.",
  ]
}

/** The first of these lines when the next action of a run view starts with it: the cause alone. */
export function missingVerdictCause(nextAction: string): string | undefined {
  return /^The verifier gave no usable verdict for [^.]+\./u.exec(nextAction)?.[0]
}
