import { z } from "zod"

import { type ConditionAudit, ConditionAuditSchema } from "./condition-audit.js"
import { RunObservationSchema, resolveObservationDisposition } from "./contracts.js"
import { PRIMARY_INFERENCE_REPEAT_INDEX } from "./policy.js"

const AuditInputSchema = z
  .object({
    expected_repeats: z.number().int().positive(),
    observations: z.array(RunObservationSchema).readonly(),
  })
  .passthrough()

export function auditRawInput(
  request: unknown,
  expectedCaseIds: readonly string[],
): ConditionAudit {
  const requestProbe = z.object({ input: AuditInputSchema }).passthrough().safeParse(request)
  if (!requestProbe.success) return incompleteAudit(expectedCaseIds.length, 0)
  const expected = expectedCaseIds.length
  const observations = requestProbe.data.input.observations
  const mismatched: { case_id: string; repeat_index: number }[] = []
  let audited = 0
  for (const caseId of expectedCaseIds) {
    const pair = observations.filter(
      (item) => item.case_id === caseId && item.repeat_index === PRIMARY_INFERENCE_REPEAT_INDEX,
    )
    const baselines = pair.filter((item) => item.variant === "baseline")
    const candidates = pair.filter((item) => item.variant === "candidate")
    // An invalid duplicate cannot be selected arbitrarily as the condition evidence.
    if (baselines.length !== 1 || candidates.length !== 1) continue
    const [baseline] = baselines
    const [candidate] = candidates
    if (
      baseline === undefined ||
      candidate === undefined ||
      resolveObservationDisposition(baseline).kind === "missing" ||
      resolveObservationDisposition(candidate).kind === "missing"
    ) {
      continue
    }
    audited += 1
    if (baseline.condition_digest !== candidate.condition_digest) {
      mismatched.push({ case_id: caseId, repeat_index: PRIMARY_INFERENCE_REPEAT_INDEX })
    }
  }
  if (mismatched.length > 0) {
    return ConditionAuditSchema.parse({
      status: "fail",
      expected_pairs: expected,
      audited_pairs: audited,
      mismatched_pairs: mismatched,
    })
  }
  return audited === expected ? completeAudit(expected) : incompleteAudit(expected, audited)
}

export function completeAudit(expected: number): ConditionAudit {
  return ConditionAuditSchema.parse({
    status: "pass",
    expected_pairs: expected,
    audited_pairs: expected,
    mismatched_pairs: [],
  })
}

export function incompleteAudit(expected: number, audited: number): ConditionAudit {
  return ConditionAuditSchema.parse({
    status: "not_measured",
    expected_pairs: expected,
    audited_pairs: Math.min(audited, Math.max(0, expected - 1)),
    mismatched_pairs: [],
  })
}
