import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { runCli } from "../../../src/cli/run.js"

/** One synthetic single-stage import. No case, answer or identity comes from a real run. */
export const IMPORT_ALIAS = "water-check"
export type Arm = "baseline" | "candidate"

/** Answers `true` exactly when the answer equals the private material. */
export const equalityVerifier = `const fs=require("node:fs");const r=JSON.parse(fs.readFileSync(0,"utf8"));process.stdout.write(JSON.stringify({schema:"goppi.assessment_verifier_response.v1",request_digest:r.request_digest,verifier_runtime_digest:r.verifier.runtime_digest,outcome:{kind:"binary",value:r.task.assistant_output===r.material.private_material}}))`

export const externalSpec = () => ({
  schema: "goppi.external_run_spec.v1",
  import_alias: IMPORT_ALIAS,
  plan: { shape: "single_stage", stage: "held_out", split: "confirm" },
  runner: {
    profile: "external_declared_v1",
    runner_name: "synthetic-inspector",
    model_route: "none",
    human_in_loop: "none",
    identity_assurance: "declared",
  },
  arms: {
    baseline: { kind: "git_commit", value: "aaaaaaaa" },
    candidate: { kind: "git_commit", value: "bbbbbbbb" },
  },
  cases: ["pipe-a", "pipe-b"].map((case_id) => ({
    case_id,
    instruction: "Find the leaking pipe.",
    private_material: case_id,
    verifier_source: equalityVerifier,
    control_pass: case_id,
    control_fail: "wrong",
  })),
  repeats: 1,
  policy: {
    attempt_policy: "first_reserved_attempt",
    max_infra_retries: 1,
    invariant_mismatch: "exclude",
    nonce_pointer: "/nonce",
    answer_pointer: "/answer",
    treatment_pointer: "/revision",
    invariant_pointer: "/inspection_method",
    invariant_expected: "visual",
    forbidden_pointers: ["/environment_guard/evidence/token"],
  },
})
export type ExternalSpecFixture = ReturnType<typeof externalSpec>

/** Temporary directories of one test file; its `afterEach` calls `cleanup`. */
export function externalWorkspace() {
  const roots: string[] = []
  const temporary = async (prefix: string) => {
    const root = await mkdtemp(join(tmpdir(), prefix))
    roots.push(root)
    return root
  }
  return {
    temporary,
    cleanup: () =>
      Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))),
    project: async (change: (spec: ExternalSpecFixture) => void = () => {}) => {
      const root = await temporary("goppi-external-")
      const spec = externalSpec()
      change(spec)
      await writePrivateJson(join(root, "spec.json"), spec)
      return root
    },
  }
}

export async function writePrivateJson(path: string, value: unknown) {
  await writeFile(path, JSON.stringify(value), { mode: 0o600 })
}

export async function goppi(root: string, args: readonly string[], format = "--json") {
  let stdout = ""
  let stderr = ""
  const exit = await runCli([...args, format], {
    cwd: root,
    env: {},
    platform: process.platform,
    nodeVersion: process.version,
    stdout: (text) => {
      stdout += text
    },
    stderr: (text) => {
      stderr += text
    },
  })
  const data = format === "--json" && stdout !== "" ? JSON.parse(stdout).data : null
  return { exit, data, stdout, stderr }
}
export const external = (root: string, ...args: string[]) => goppi(root, ["external", ...args])

export const slotArgs = (caseId: string, arm: Arm, repeat = 0) => [
  "--import",
  IMPORT_ALIAS,
  "--case",
  caseId,
  "--arm",
  arm,
  "--repeat",
  String(repeat),
]

export const reviewDeclaration = (specDigest: string, alias = IMPORT_ALIAS) => ({
  schema: "goppi.external_review_declaration.v1",
  import_alias: alias,
  spec_digest: specDigest,
  reviewer_id: "synthetic-reviewer",
  reviewed_at: "2026-12-21T00:00:00.000Z",
  reviewed_private_material: true,
  acknowledged_unverified_runner_identity: true,
  acknowledged_trusted_verifier: true,
})

/** Declares `spec.json` and records its review. */
export async function declareAndReview(root: string) {
  const declared = await external(root, "declare", "--spec", "spec.json")
  if (declared.exit !== 0) throw new Error(`fixture declare refused: ${declared.stdout}`)
  await writePrivateJson(join(root, "review.json"), reviewDeclaration(declared.data.spec_digest))
  const reviewed = await external(
    root,
    "review",
    "--import",
    IMPORT_ALIAS,
    "--declaration",
    "review.json",
  )
  if (reviewed.exit !== 0) throw new Error(`fixture review refused: ${reviewed.stdout}`)
}

export async function reserve(root: string, caseId: string, arm: Arm): Promise<string> {
  const reserved = await external(root, "reserve", ...slotArgs(caseId, arm))
  if (reserved.exit !== 0) throw new Error(`fixture reserve refused: ${reserved.stdout}`)
  return reserved.data.nonce
}

/** A result file that satisfies the fixture policy unless `change` breaks it. */
export const resultFile = (nonce: string, arm: Arm, change: Record<string, unknown> = {}) => ({
  nonce,
  revision: arm === "baseline" ? "aaaaaaaa" : "bbbbbbbb",
  inspection_method: "visual",
  answer: "wrong",
  ...change,
})

/** Attaches exact file text, so a test can also attach text that no JSON writer produces. */
export async function attachText(root: string, caseId: string, arm: Arm, text: string) {
  const path = join(root, `${caseId}-${arm}.json`)
  await writeFile(path, text, { mode: 0o600 })
  return external(
    root,
    "attach",
    ...slotArgs(caseId, arm),
    "--external-run-id",
    `${caseId}-${arm}`,
    "--file",
    `result=${path}`,
  )
}
export const attach = (root: string, caseId: string, arm: Arm, value: unknown) =>
  attachText(root, caseId, arm, JSON.stringify(value))
