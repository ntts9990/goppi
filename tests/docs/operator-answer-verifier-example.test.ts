import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import {
  AssessmentVerifierResponseSchema,
  createAssessmentVerifierRequest,
  encodeAssessmentVerifierRequest,
} from "../../src/verifier/assessment-protocol.js"

const guide = readFileSync(
  join(import.meta.dirname, "../../docs/OPERATOR_ANSWER_ASSESSMENT.md"),
  "utf8",
)
const example = guide.match(
  /```js\n(\/\/ \.goppi\/authoring\/verify\.cjs — neutral exact-text example\n[\s\S]*?)\n```/u,
)?.[1]

describe("published one-case assessment verifier example", () => {
  it("runs the exact documented source and emits bound v1 binary outcomes", () => {
    if (example === undefined) throw new Error("documented verifier example is missing")
    const syntax = spawnSync(process.execPath, ["--check", "-"], {
      input: example,
      encoding: "utf8",
      timeout: 5_000,
    })
    expect(syntax.status).toBe(0)
    expect(syntax.stderr).toBe("")

    const verifierRuntimeDigest = digest("a")
    for (const [assistantOutput, value] of [
      ["reviewed expected answer\n", true],
      ["different answer\n", false],
    ] as const) {
      const request = createAssessmentVerifierRequest({
        schema: "goppi.assessment_verifier_request.v1",
        assessment_id: "documented-assessment",
        case_id: "documented-case",
        slot_kind: "subject",
        slot_id: "documented-case",
        input_binding_digest: digest("b"),
        case_source: {
          kind: "reviewed_inventory",
          inventory_id: "documented-inventory",
          inventory_digest: digest("c"),
          private_closure_tag: digest("d"),
          review_receipt_tag: digest("e"),
        },
        submission_fingerprint: `hmac-sha256:${"f".repeat(64)}`,
        verifier: {
          verifier_id: "documented-neutral-verifier",
          verifier_identity_digest: digest("1"),
          source_digest: digest("2"),
          profile_identity_digest: digest("3"),
          runtime_digest: verifierRuntimeDigest,
        },
        task: { assistant_output: assistantOutput },
        material: {
          instruction: "Return the reviewed answer.",
          private_material: "reviewed expected answer\n",
        },
      })
      const run = spawnSync(process.execPath, ["-e", example], {
        input: encodeAssessmentVerifierRequest(request),
        encoding: "utf8",
        timeout: 5_000,
      })
      expect(run.status).toBe(0)
      expect(run.stderr).toBe("")
      expect(run.stdout.trim().split("\n")).toHaveLength(1)
      expect(run.stdout).not.toContain("reviewed expected answer")
      expect(AssessmentVerifierResponseSchema.parse(JSON.parse(run.stdout))).toEqual({
        schema: "goppi.assessment_verifier_response.v1",
        request_digest: request.request_digest,
        verifier_runtime_digest: verifierRuntimeDigest,
        outcome: { kind: "binary", value },
      })
    }
  })
})

function digest(character: string): `sha256:${string}` {
  return `sha256:${character.repeat(64)}`
}
