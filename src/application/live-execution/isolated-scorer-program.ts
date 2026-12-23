import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { parseCanonicalCandidateJsonExpectedBody } from "../../evalset/candidate-call-contracts.js"
import {
  createCompareVerifierProgram,
  createHistoricalCompareJsonVerifierProgram,
} from "../../verifier/compare-verifier-scripts.js"

/** One owner for the approved JSON body and the program used at admission and settlement. */
export function createIsolatedScorerProgram(
  verifierBody: string,
  pinned?: Readonly<{ executable: string; argv: readonly string[] }>,
): ReturnType<typeof createCompareVerifierProgram> {
  if (pinned === undefined) return reconstruct(verifierBody, false)
  let validBody = false
  for (const legacy of [false, true]) {
    try {
      const program = reconstruct(verifierBody, legacy)
      validBody = true
      if (sameProgram(program, pinned)) return program
    } catch {
      // A body admitted by the old key policy may not be valid under NFC.
    }
  }
  throw new TypeError(
    validBody ? "ISOLATED_JSON_VERIFIER_PLAN_MISMATCH" : "ISOLATED_JSON_SCORER_BODY_INVALID",
  )
}

function reconstruct(
  verifierBody: string,
  legacy: boolean,
): ReturnType<typeof createCompareVerifierProgram> {
  let body: ReturnType<typeof parseCanonicalCandidateJsonExpectedBody>
  try {
    body = parseCanonicalCandidateJsonExpectedBody(verifierBody)
  } catch {
    throw new TypeError("ISOLATED_JSON_SCORER_BODY_INVALID")
  }
  const spec = {
    kind: "json",
    expected: body.expected,
    ...(body.schema === "goppi.compare_expected.v2"
      ? { commitment_nonce: body.commitment_nonce }
      : {}),
  } as const
  const program = legacy
    ? createHistoricalCompareJsonVerifierProgram(spec)
    : createCompareVerifierProgram(spec)
  if (program.body !== verifierBody) throw new TypeError("ISOLATED_JSON_SCORER_BODY_INVALID")
  return program
}

/** Matches a sealed plan to approved private bodies without accepting an unrelated program. */
export function resolveIsolatedScorerPlanProgram(
  submitted: Readonly<{ executable: string; argv: readonly string[] }>,
  verifierBodies: readonly string[],
): Readonly<{ executable: string; argv: readonly string[] }> {
  for (const legacy of [false, true]) {
    try {
      const programs = verifierBodies.map((body) => reconstruct(body, legacy))
      const expected = programs[0]
      if (expected === undefined || programs.some((program) => !sameProgram(program, expected))) {
        continue
      }
      if (sameProgram(submitted, expected)) return submitted
      const placeholder = legacy
        ? createHistoricalCompareJsonVerifierProgram({ kind: "json", expected: "null" })
        : createCompareVerifierProgram({ kind: "json", expected: "null" })
      if (sameProgram(submitted, placeholder)) {
        return { executable: expected.executable, argv: expected.argv }
      }
    } catch {
      // Try the other sealed program generation.
    }
  }
  throw new TypeError("ISOLATED_JSON_VERIFIER_PLAN_MISMATCH")
}

function sameProgram(
  left: Readonly<{ executable: string; argv: readonly string[] }>,
  right: Readonly<{ executable: string; argv: readonly string[] }>,
): boolean {
  return (
    left.executable === right.executable && canonicalJson(left.argv) === canonicalJson(right.argv)
  )
}
