import { randomBytes } from "node:crypto"

import { z } from "zod"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { hasDuplicateJsonKey } from "../contracts/strict-json-text.js"
import { ensurePrivateProjectJsonTemplate, readProjectFile } from "../project/artifacts.js"
import {
  CANDIDATE_JSON_SCORER_ID,
  type CandidateJsonCall,
  CandidateJsonCallSchema,
  type CandidateJsonInvocation,
  candidateJsonInvocation,
  canonicalCandidateJsonExpectedSourceBody,
  parseCanonicalCandidateJsonExpectedBody,
  serializePrivateCandidateJsonExpectedBodyV2,
} from "./candidate-call-contracts.js"
import type {
  LocalEvalsetAuthoringSpec,
  PreparedLocalEvalsetAuthoringSpec,
} from "./local-authoring.js"

const COMMITMENT_SOURCE_DOMAIN = "goppi:private-compare-json-commitment-source:v1"
const CANDIDATE_CALL_SOURCE_DOMAIN = "goppi:private-candidate-json-call-commitment-source:v1"
const JSON_STDIO_PROTOCOL = "json_stdio_v2"
const MAX_PRIVATE_RECORD_BYTES = 2 * 1_024 * 1_024

const CommitmentRecordSchema = z
  .object({
    schema: z.literal("goppi.private_compare_json_commitment.v1"),
    verifier_id: z.literal(CANDIDATE_JSON_SCORER_ID),
    outcome: z.literal("binary"),
    protocol: z.literal(JSON_STDIO_PROTOCOL),
    verifier_body_v1: z.string().min(1),
    verifier_body_v2: z.string().min(1),
    commitment_nonce: z.string().regex(/^[a-f0-9]{64}$/u),
  })
  .strict()
  .readonly()

type CommitmentRecord = z.infer<typeof CommitmentRecordSchema>

const CandidateCallCommitmentRecordSchema = z
  .object({
    schema: z.literal("goppi.private_candidate_json_call_commitment.v1"),
    candidate_call: CandidateJsonCallSchema,
  })
  .strict()
  .readonly()

export type EvalsetVerifierPreparationErrorCode =
  | "EVALSET_VERIFIER_PREPARATION_INPUT_INVALID"
  | "EVALSET_VERIFIER_COMMITMENT_INVALID"

export class EvalsetVerifierPreparationError extends Error {
  readonly name = "EvalsetVerifierPreparationError"

  constructor(readonly code: EvalsetVerifierPreparationErrorCode) {
    super(code)
  }
}

/** Rejects newly authored JSON key collisions before salt or commitment publication. */
export function assertNewJsonExpectedKeys(spec: LocalEvalsetAuthoringSpec): void {
  for (const evalCase of spec.cases) {
    if (evalCase.candidate_call === undefined) continue
    try {
      const body = parseCanonicalCandidateJsonExpectedBody(evalCase.verifier_body)
      if (hasDuplicateJsonKey(body.expected, (key) => key.normalize("NFC"))) {
        throw new Error("NFC_DUPLICATE_KEY")
      }
    } catch {
      throw new EvalsetVerifierPreparationError("EVALSET_VERIFIER_PREPARATION_INPUT_INVALID")
    }
  }
}

/**
 * Binds new isolated JSON cases to private commitments before draft authoring.
 *
 * - Legacy compare-JSON bodies become nonce-bound v2 bodies. The nonce lookup depends only on the
 *   exact private verifier source tuple, so changing evalset metadata does not change it.
 * - Each candidate call gets a 256-bit nonce, kept once per exact case material: instruction,
 *   outcome, scoring source and call. That is what the keyed held-out exposure identity binds,
 *   without labels. While its record is kept, a redraft or a renamed copy reuses the nonce; two
 *   cases that share a call but not their material get different public call digests.
 */
export async function prepareLocalEvalsetAuthoringSpec(
  projectRoot: string,
  spec: LocalEvalsetAuthoringSpec,
): Promise<PreparedLocalEvalsetAuthoringSpec> {
  if (hasNoCandidateCall(spec)) return spec
  assertNewJsonExpectedKeys(spec)

  const cases = [] as Array<PreparedLocalEvalsetAuthoringSpec["cases"][number]>
  for (const { candidate_call: invocation, ...evalCase } of spec.cases) {
    // The authoring schema pairs every call with the fixed binary scorer, in all cases or none.
    if (
      evalCase.verifier.verifier_id !== CANDIDATE_JSON_SCORER_ID ||
      evalCase.verifier.outcome !== "binary" ||
      invocation === undefined
    ) {
      throw new EvalsetVerifierPreparationError("EVALSET_VERIFIER_PREPARATION_INPUT_INVALID")
    }

    let body: ReturnType<typeof parseCanonicalCandidateJsonExpectedBody>
    try {
      body = parseCanonicalCandidateJsonExpectedBody(evalCase.verifier_body)
    } catch {
      throw new EvalsetVerifierPreparationError("EVALSET_VERIFIER_PREPARATION_INPUT_INVALID")
    }
    const submittedV2Body =
      body.schema === "goppi.compare_expected.v2" ? evalCase.verifier_body : undefined
    const verifierBodyV1 = canonicalCandidateJsonExpectedSourceBody(evalCase.verifier_body)

    const source = {
      verifier_id: evalCase.verifier.verifier_id,
      outcome: "binary" as const,
      protocol: JSON_STDIO_PROTOCOL,
      verifier_body_v1: verifierBodyV1,
    } as const
    const sourceDigest = calculateLengthPrefixedSha256([
      COMMITMENT_SOURCE_DOMAIN,
      source.verifier_id,
      source.outcome,
      source.protocol,
      source.verifier_body_v1,
    ])
    const recordPath = `.goppi/authoring/private/compare-json-commitments/${sourceDigest.slice("sha256:".length)}.json`
    try {
      if (submittedV2Body === undefined) {
        const proposedNonce = randomBytes(32).toString("hex")
        const proposedRecord = {
          schema: "goppi.private_compare_json_commitment.v1",
          ...source,
          verifier_body_v2: serializePrivateCandidateJsonExpectedBodyV2(
            source.verifier_body_v1,
            proposedNonce,
          ),
          commitment_nonce: proposedNonce,
        }
        assertCanonicalWriteSize(
          proposedRecord,
          MAX_PRIVATE_RECORD_BYTES,
          "EVALSET_VERIFIER_COMMITMENT_INVALID",
        )
        await ensurePrivateProjectJsonTemplate(projectRoot, recordPath, proposedRecord)
      }
      const winner = CommitmentRecordSchema.parse(
        JSON.parse(
          await readProjectFile(projectRoot, recordPath, {
            maxBytes: MAX_PRIVATE_RECORD_BYTES,
            budget: { remainingBytes: MAX_PRIVATE_RECORD_BYTES },
          }),
        ),
      )
      assertCommitmentWinner(winner, source)
      if (submittedV2Body !== undefined && submittedV2Body !== winner.verifier_body_v2) {
        throw new EvalsetVerifierPreparationError("EVALSET_VERIFIER_COMMITMENT_INVALID")
      }
      const candidateCall = await commitCandidateCall(projectRoot, {
        instruction: evalCase.instruction,
        outcome: source.outcome,
        verifier_body_v1: verifierBodyV1,
        invocation,
      })
      cases.push({
        ...evalCase,
        verifier_body: winner.verifier_body_v2,
        candidate_call: candidateCall,
      })
    } catch (cause) {
      if (cause instanceof EvalsetVerifierPreparationError) throw cause
      throw new EvalsetVerifierPreparationError("EVALSET_VERIFIER_COMMITMENT_INVALID")
    }
  }

  return { ...spec, cases }
}

/** A spec without candidate calls has nothing to commit, so it is already prepared. */
function hasNoCandidateCall(
  spec: LocalEvalsetAuthoringSpec,
): spec is LocalEvalsetAuthoringSpec & PreparedLocalEvalsetAuthoringSpec {
  return spec.cases.every((evalCase) => evalCase.candidate_call === undefined)
}

/** Publishes a newly drawn call for this case material, or keeps the one there, and returns it. */
async function commitCandidateCall(
  projectRoot: string,
  source: Readonly<{
    instruction: string
    outcome: "binary"
    verifier_body_v1: string
    invocation: CandidateJsonInvocation
  }>,
): Promise<CandidateJsonCall> {
  const invocation = canonicalJson(source.invocation)
  const sourceDigest = calculateLengthPrefixedSha256([
    CANDIDATE_CALL_SOURCE_DOMAIN,
    source.instruction,
    source.outcome,
    source.verifier_body_v1,
    invocation,
  ])
  const recordPath = `.goppi/authoring/private/candidate-call-commitments/${sourceDigest.slice("sha256:".length)}.json`
  const proposed = {
    schema: "goppi.private_candidate_json_call_commitment.v1",
    candidate_call: { ...source.invocation, commitment_nonce: randomBytes(32).toString("hex") },
  }
  assertCanonicalWriteSize(
    proposed,
    MAX_PRIVATE_RECORD_BYTES,
    "EVALSET_VERIFIER_COMMITMENT_INVALID",
  )
  await ensurePrivateProjectJsonTemplate(projectRoot, recordPath, proposed)
  const winner = CandidateCallCommitmentRecordSchema.parse(
    JSON.parse(
      await readProjectFile(projectRoot, recordPath, {
        maxBytes: MAX_PRIVATE_RECORD_BYTES,
        budget: { remainingBytes: MAX_PRIVATE_RECORD_BYTES },
      }),
    ),
  )
  if (canonicalJson(candidateJsonInvocation(winner.candidate_call)) !== invocation) {
    throw new EvalsetVerifierPreparationError("EVALSET_VERIFIER_COMMITMENT_INVALID")
  }
  return winner.candidate_call
}

function assertCanonicalWriteSize(
  value: unknown,
  maxBytes: number,
  code: EvalsetVerifierPreparationErrorCode,
): void {
  if (Buffer.byteLength(`${canonicalJson(value)}\n`, "utf8") > maxBytes) {
    throw new EvalsetVerifierPreparationError(code)
  }
}

function assertCommitmentWinner(
  winner: CommitmentRecord,
  source: Readonly<{
    verifier_id: typeof CANDIDATE_JSON_SCORER_ID
    outcome: "binary"
    protocol: typeof JSON_STDIO_PROTOCOL
    verifier_body_v1: string
  }>,
): void {
  let expectedBody: string
  try {
    expectedBody = serializePrivateCandidateJsonExpectedBodyV2(
      source.verifier_body_v1,
      winner.commitment_nonce,
    )
  } catch {
    throw new EvalsetVerifierPreparationError("EVALSET_VERIFIER_COMMITMENT_INVALID")
  }
  if (
    winner.verifier_id !== source.verifier_id ||
    winner.outcome !== source.outcome ||
    winner.protocol !== source.protocol ||
    winner.verifier_body_v1 !== source.verifier_body_v1 ||
    winner.verifier_body_v2 !== expectedBody
  ) {
    throw new EvalsetVerifierPreparationError("EVALSET_VERIFIER_COMMITMENT_INVALID")
  }
}
