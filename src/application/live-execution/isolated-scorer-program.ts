import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { parseCanonicalCandidateJsonExpectedBody } from "../../evalset/candidate-call-contracts.js"
import { createCompareVerifierProgram } from "../../verifier/compare-verifier-scripts.js"

/** One owner for the approved JSON body and the program used at admission and settlement. */
export function createIsolatedScorerProgram(
  verifierBody: string,
): ReturnType<typeof createCompareVerifierProgram> {
  let body: ReturnType<typeof parseCanonicalCandidateJsonExpectedBody>
  try {
    body = parseCanonicalCandidateJsonExpectedBody(verifierBody)
  } catch {
    throw new TypeError("ISOLATED_JSON_SCORER_BODY_INVALID")
  }
  const program = createCompareVerifierProgram({
    kind: "json",
    expected: body.expected,
    ...(body.schema === "goppi.compare_expected.v2"
      ? { commitment_nonce: body.commitment_nonce }
      : {}),
  })
  if (program.body !== verifierBody) throw new TypeError("ISOLATED_JSON_SCORER_BODY_INVALID")
  return program
}

/** Matches a sealed plan to approved private bodies without accepting an unrelated program. */
export function resolveIsolatedScorerPlanProgram(
  submitted: Readonly<{ executable: string; argv: readonly string[] }>,
  verifierBodies: readonly string[],
): Readonly<{ executable: string; argv: readonly string[] }> {
  const programs = verifierBodies.map(createIsolatedScorerProgram)
  const expected = programs[0]
  if (expected === undefined || programs.some((program) => !sameProgram(program, expected))) {
    throw new TypeError("ISOLATED_JSON_VERIFIER_PLAN_MISMATCH")
  }
  if (sameProgram(submitted, expected)) return submitted
  const historical = createCompareVerifierProgram({ kind: "json", expected: "null" })
  if (!sameProgram(submitted, historical)) {
    throw new TypeError("ISOLATED_JSON_VERIFIER_PLAN_MISMATCH")
  }
  return { executable: expected.executable, argv: expected.argv }
}

function sameProgram(
  left: Readonly<{ executable: string; argv: readonly string[] }>,
  right: Readonly<{ executable: string; argv: readonly string[] }>,
): boolean {
  return (
    left.executable === right.executable && canonicalJson(left.argv) === canonicalJson(right.argv)
  )
}
