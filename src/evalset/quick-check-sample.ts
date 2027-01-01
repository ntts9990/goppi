import { z } from "zod"

import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../contracts/common.js"
import { frozenCopy } from "../contracts/frozen-copy.js"
import { PORTABLE_PATH_SEGMENT } from "../contracts/path-segment.js"

const PUBLIC_SET_DOMAIN = "goppi:quick-check-public-set:v1"
const ROSTER_DOMAIN = "goppi:quick-check-roster:v1"
const CASE_ORDER_DOMAIN = "goppi:quick-check-case-order:v1"
const AGENT_ORDER_DOMAIN = "goppi:quick-check-agent-order:v1"

/**
 * An ID that is not well formed is refused: the hashes read UTF-8, where every lone surrogate
 * becomes U+FFFD, so different IDs would share one hash.
 */
const CaseIdSchema = z
  .string()
  .min(1)
  .refine((id) => id.isWellFormed())

const QuickCheckCaseSchema = z
  .object({
    case_id: CaseIdSchema,
    content_digest: DigestSchema,
    visibility: z.enum(["public", "sealed"]),
  })
  .strict()
  .readonly()

/** One case as the caller lists it. A case without a visibility is refused, never assumed public. */
export type QuickCheckCase = z.infer<typeof QuickCheckCaseSchema>

const CasesSchema = z
  .array(QuickCheckCaseSchema)
  .min(1)
  .refine((cases) => isUnique(cases.map(({ case_id }) => case_id)))
const RosterSchema = z.array(z.string().regex(PORTABLE_PATH_SEGMENT)).min(1).refine(isUnique)

export type QuickCheckSample = Readonly<{
  agent_id: string
  public_set_digest: string
  /** Over the sorted agent IDs: the same members give the same digest in any listing order. */
  agent_roster_digest: string
  agent_count: number
  /** This agent's place among them, from 0: the `i` in the window rule of `createQuickCheckSample`. */
  agent_slot: number
  case_ids: readonly string[]
}>

export type QuickCheckSampleErrorCode =
  | "INPUT_INVALID"
  | "SEALED_CASE_REFUSED"
  | "PUBLIC_SET_MISMATCH"
  | "AGENT_NOT_IN_ROSTER"
  | "SAMPLE_SIZE_INVALID"

/** Carries a code only: a refusal must not tell the loop which case is sealed. */
export class QuickCheckSampleError extends Error {
  readonly name = "QuickCheckSampleError"
  constructor(readonly code: QuickCheckSampleErrorCode) {
    super(code)
  }
}

/** The identity of a public case list, whatever its order. It is registered before the loop starts. */
export function calculatePublicCaseSetDigest(
  cases: readonly Pick<QuickCheckCase, "case_id" | "content_digest">[],
): string {
  if (!cases.every(({ case_id }) => CaseIdSchema.safeParse(case_id).success))
    throw new QuickCheckSampleError("INPUT_INVALID")
  return calculateLengthPrefixedSha256([
    PUBLIC_SET_DOMAIN,
    ...cases
      .map(({ case_id, content_digest }) =>
        calculateLengthPrefixedSha256([case_id, content_digest]),
      )
      .sort(),
  ])
}

/**
 * The digest of a roster, as its samples carry it. It is for a person or a program that knows the
 * roster of a team and compares it with the one in the team's quick checks.
 */
export function calculateAgentRosterDigest(roster: readonly string[]): string {
  const parsed = RosterSchema.safeParse(roster)
  if (!parsed.success) throw new QuickCheckSampleError("INPUT_INVALID")
  return calculateLengthPrefixedSha256([ROSTER_DOMAIN, ...[...parsed.data].sort()])
}

/**
 * The public cases one agent checks while it works. The same agent ID gets the same sample for the
 * same public set, roster and sample size, whatever order they are listed in.
 *
 * Coverage does not depend on chance. The public set alone fixes one circular order of its cases;
 * hashing each agent ID places the roster's agents in slots, and the agent in slot `i` of `N` takes
 * `sampleSize` consecutive cases of the `M` in that order from `floor(i * M / N)`. Neighbouring
 * starts are at most `ceil(M / N)` apart, so windows of that size leave no gap. A smaller window is
 * refused, because `N` of them hold fewer than `M` cases and cannot cover the set.
 *
 * So the samples are sure to cover every public case when every agent of the declared roster runs
 * its whole sample and all of them use one public set and one roster. Sample sizes may differ,
 * since none may be too small. Without that condition coverage is a matter of luck: an agent that
 * does not run, or a roster or public set that changes between agents, can leave cases unchecked,
 * and this function cannot see that. An ID outside the roster has no slot and is refused.
 *
 * The roster is not registered, so the sample records its digest, its number of agents and this
 * agent's slot. That does not stop an agent from choosing its ID or its roster, and with them its
 * cases. It shows a careless or honest change to a reader who compares the samples of a team with
 * each other and with the roster it knows. A sample written by hand can carry any roster.
 *
 * One sealed case refuses the whole request. Calling a sealed case public does not pass it either:
 * the listed set must equal the one registered before the loop. The registration is what this
 * trusts, so a sealed case that was registered as public is public here.
 */
export function createQuickCheckSample(
  input: Readonly<{
    cases: readonly QuickCheckCase[]
    registeredPublicSetDigest: string
    roster: readonly string[]
    agentId: string
    /** At least `ceil(cases / agents)`, which is the default, and at most the number of cases. */
    sampleSize?: number
  }>,
): QuickCheckSample {
  const parsedCases = CasesSchema.safeParse(input.cases)
  const parsedRoster = RosterSchema.safeParse(input.roster)
  if (!parsedCases.success || !parsedRoster.success)
    throw new QuickCheckSampleError("INPUT_INVALID")
  const cases = parsedCases.data
  const roster = parsedRoster.data
  if (cases.some(({ visibility }) => visibility !== "public"))
    throw new QuickCheckSampleError("SEALED_CASE_REFUSED")
  const publicSetDigest = calculatePublicCaseSetDigest(cases)
  if (publicSetDigest !== input.registeredPublicSetDigest)
    throw new QuickCheckSampleError("PUBLIC_SET_MISMATCH")

  const slot = seededOrder(AGENT_ORDER_DOMAIN, publicSetDigest, roster).indexOf(input.agentId)
  if (slot === -1) throw new QuickCheckSampleError("AGENT_NOT_IN_ROSTER")
  const smallest = Math.ceil(cases.length / roster.length)
  const size = input.sampleSize ?? smallest
  if (!Number.isSafeInteger(size) || size < smallest || size > cases.length)
    throw new QuickCheckSampleError("SAMPLE_SIZE_INVALID")

  const order = seededOrder(
    CASE_ORDER_DOMAIN,
    publicSetDigest,
    cases.map(({ case_id }) => case_id),
  )
  const start = Math.floor((slot * order.length) / roster.length)
  return frozenCopy({
    agent_id: input.agentId,
    public_set_digest: publicSetDigest,
    agent_roster_digest: calculateAgentRosterDigest(roster),
    agent_count: roster.length,
    agent_slot: slot,
    case_ids: [...order, ...order].slice(start, start + size),
  })
}

/** The IDs ordered by their seeded hashes, so the order they were listed in has no effect. */
function seededOrder(domain: string, seed: string, ids: readonly string[]): readonly string[] {
  return ids
    .map((id) => ({ id, rank: calculateLengthPrefixedSha256([domain, seed, id]) }))
    .sort((left, right) => (left.rank < right.rank ? -1 : 1))
    .map(({ id }) => id)
}

function isUnique(values: readonly string[]): boolean {
  return new Set(values).size === values.length
}
