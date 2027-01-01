import { z } from "zod"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../contracts/common.js"
import { frozenCopy } from "../contracts/frozen-copy.js"
import type { QuickCheckSample } from "../evalset/quick-check-sample.js"

export const QUICK_CHECK_RESULT_SCHEMA = "goppi.quick_check_result.v1"
const DIGEST_DOMAIN = "goppi:quick-check-result:v1"

const QuickCheckOutcomeSchema = z
  .object({ case_id: z.string().min(1), outcome: z.enum(["pass", "fail", "unknown"]) })
  .strict()
  .readonly()

const QuickCheckResultPayloadSchema = z
  .object({
    schema: z.literal(QUICK_CHECK_RESULT_SCHEMA),
    /** For programs: this record is feedback for the agent at work and never supports an approval. */
    approval_evidence: z.literal(false),
    agent_id: z.string().min(1),
    public_set_digest: DigestSchema,
    /** The roster the sample was made with. Two results with different digests used different ones. */
    agent_roster_digest: DigestSchema,
    agent_count: z.number().int().min(1),
    /** Below `agent_count`: the agent's place in that roster. */
    agent_slot: z.number().int().min(0),
    outcomes: z.array(QuickCheckOutcomeSchema).min(1).readonly(),
  })
  .strict()

const QuickCheckResultSchema = QuickCheckResultPayloadSchema.extend({
  content_digest: DigestSchema,
})
  .refine(hasSlotInRoster)
  .readonly()

export type QuickCheckOutcome = z.infer<typeof QuickCheckOutcomeSchema>
export type QuickCheckResult = z.infer<typeof QuickCheckResultSchema>

export class QuickCheckResultError extends Error {
  readonly name = "QuickCheckResultError"
  constructor(readonly code: "OUTCOMES_DO_NOT_MATCH_SAMPLE" | "RESULT_INVALID") {
    super(code)
  }
}

/** Records one outcome for each sampled case. A case that was not measured is `unknown`. */
export function createQuickCheckResult(
  input: Readonly<{ sample: QuickCheckSample; outcomes: readonly QuickCheckOutcome[] }>,
): QuickCheckResult {
  const byCase = new Map(input.outcomes.map((outcome) => [outcome.case_id, outcome]))
  const outcomes = input.sample.case_ids.flatMap((caseId) => byCase.get(caseId) ?? [])
  if (outcomes.length !== input.sample.case_ids.length || input.outcomes.length !== outcomes.length)
    throw new QuickCheckResultError("OUTCOMES_DO_NOT_MATCH_SAMPLE")
  const payload = QuickCheckResultPayloadSchema.refine(hasSlotInRoster).safeParse({
    schema: QUICK_CHECK_RESULT_SCHEMA,
    approval_evidence: false,
    agent_id: input.sample.agent_id,
    public_set_digest: input.sample.public_set_digest,
    agent_roster_digest: input.sample.agent_roster_digest,
    agent_count: input.sample.agent_count,
    agent_slot: input.sample.agent_slot,
    outcomes,
  })
  if (!payload.success) throw new QuickCheckResultError("RESULT_INVALID")
  return frozenCopy({ ...payload.data, content_digest: resultDigest(payload.data) })
}

/**
 * Reads a quick check result back. The roster in it is the one the caller declared, so it shows
 * which roster was used, not that it was the right one.
 *
 * The digest has no key: it finds a damaged or carelessly edited record, and whoever rewrites the
 * whole record can compute it again. What keeps a rewritten record out of the gate is the
 * evaluator's tag; see `gate-evidence-admission.ts`.
 */
export function parseQuickCheckResult(input: unknown): QuickCheckResult {
  const parsed = QuickCheckResultSchema.safeParse(input)
  if (!parsed.success) throw new QuickCheckResultError("RESULT_INVALID")
  const { content_digest: contentDigest, ...payload } = parsed.data
  if (contentDigest !== resultDigest(payload)) throw new QuickCheckResultError("RESULT_INVALID")
  return parsed.data
}

function hasSlotInRoster(result: Readonly<{ agent_slot: number; agent_count: number }>): boolean {
  return result.agent_slot < result.agent_count
}

function resultDigest(payload: z.infer<typeof QuickCheckResultPayloadSchema>): string {
  return calculateLengthPrefixedSha256([DIGEST_DOMAIN, canonicalJson(payload)])
}
