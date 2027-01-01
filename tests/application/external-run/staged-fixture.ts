import { createHash } from "node:crypto"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { externalStagedManifestDigest } from "../../../src/application/offline-assessment/external-run/staged-exchange-contract.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../../src/content-addressing/length-prefixed-sha256.js"
import { sealGateClaimPolicy } from "../../../src/evidence/gate-claim-policy.js"
import {
  type Arm,
  equalityVerifier,
  external,
  externalSpec,
  resultFile,
  reviewDeclaration,
  writePrivateJson,
} from "./fixture.js"

export const STAGED_ALIAS = "water-staged"
export type Stage = "same_batch" | "held_in" | "held_out"
const STAGES = ["same_batch", "held_in", "held_out"] as const

const statisticsPolicy = (independent_units: boolean) => ({
  schema: "goppi_eosa.paired_binary_common_policy.v1",
  method: "paired_case_mean_percentile_sign_flip.v1",
  alpha: 0.49,
  case_order: "utf8_bytewise_ascending",
  independent_units,
  sign_flip_invariance: true,
  fixed_sample: true,
  pre_outcome_uniform_sampling: true,
  bootstrap_replicates: 64,
  bootstrap_indices: Array.from({ length: 64 }, (_, i) =>
    Array.from({ length: 3 }, (_, j) => (i + j) % 3),
  ),
  max_work: 1000,
})
const stageSpec = (stage: Stage, prefix: string, independent = true) => ({
  stage,
  split: stage === "held_out" ? "confirm" : "explore",
  verifier_profile: "goppi_exact_match_v1",
  cases: ["a", "b", "c"].map((suffix) => ({
    case_id: `${prefix}-${suffix}`,
    instruction: "Find the leaking pipe.",
    private_material: `${prefix}-${suffix}`,
    verifier_source: "goppi:exact-match:v1",
    control_pass: `${prefix}-${suffix}`,
    control_fail: "wrong",
  })),
  repeats: 1,
  policy: externalSpec().policy,
  statistics_policy: statisticsPolicy(independent),
  minimum_meaningful_improvement: 0.1,
})

/** One synthetic staged import. No case, answer or identity comes from a real run. */
export const stagedSpec = (independent = true) => ({
  schema: "goppi.external_staged_spec.v1",
  import_alias: STAGED_ALIAS,
  plan: {
    shape: "staged",
    stages: [
      stageSpec("same_batch", "explore", independent),
      stageSpec("held_in", "validate"),
      stageSpec("held_out", "confirm"),
    ],
  },
  runner: externalSpec().runner,
  arms: externalSpec().arms,
  gate_claim_policy: sealGateClaimPolicy({
    schema: "goppi.gate_claim_policy.v1",
    required_claims: Object.fromEntries(
      STAGES.map((stage) => [
        stage,
        [
          { claim_id: "external_conditions", effect: "disqualifying" },
          { claim_id: "external_controls", effect: "validity" },
          { claim_id: "external_paired_effect", effect: "validity" },
        ],
      ]),
    ),
  }),
  evidence_profile: "verified_external_stage_signals.v1",
})
export type StagedSpecFixture = ReturnType<typeof stagedSpec>

/** Makes the first stage use an operator verifier instead of Goppi's exact match. */
export function useOperatorVerifier(spec: StagedSpecFixture) {
  const [stage] = spec.plan.stages
  if (stage === undefined) throw new Error("fixture stage missing")
  stage.verifier_profile = "operator_json_stdio_v1"
  for (const item of stage.cases) item.verifier_source = equalityVerifier
}

export async function declareAndReviewStaged(root: string, spec: StagedSpecFixture) {
  await writePrivateJson(join(root, "spec.json"), spec)
  const declared = await external(root, "staged-declare", "--spec", "spec.json")
  if (declared.exit !== 0) throw new Error(`fixture declare refused: ${declared.stdout}`)
  await writePrivateJson(
    join(root, "review.json"),
    reviewDeclaration(declared.data.spec_digest, STAGED_ALIAS),
  )
  const reviewed = await external(
    root,
    "staged-review",
    "--import",
    STAGED_ALIAS,
    "--declaration",
    "review.json",
  )
  if (reviewed.exit !== 0) throw new Error(`fixture review refused: ${reviewed.stdout}`)
}

export const stageArgs = (stage: Stage) => ["--import", STAGED_ALIAS, "--stage", stage]
export const stagedSlotArgs = (stage: Stage, caseId: string, arm: Arm) => [
  ...stageArgs(stage),
  "--case",
  caseId,
  "--arm",
  arm,
  "--repeat",
  "0",
]

export async function reserveStaged(root: string, stage: Stage, caseId: string, arm: Arm) {
  const reserved = await external(root, "staged-reserve", ...stagedSlotArgs(stage, caseId, arm))
  if (reserved.exit !== 0) throw new Error(`fixture reserve refused: ${reserved.stdout}`)
  return String(reserved.data.nonce)
}

export async function attachStaged(
  root: string,
  stage: Stage,
  caseId: string,
  arm: Arm,
  value: unknown,
) {
  const path = join(root, `${stage}-${caseId}-${arm}.json`)
  await writePrivateJson(path, value)
  return external(
    root,
    "staged-attach",
    ...stagedSlotArgs(stage, caseId, arm),
    "--external-run-id",
    `${caseId}-${arm}`,
    "--file",
    `result=${path}`,
  )
}

type SlotPlan = Readonly<{ method?: string; answer?: string } | "reserved" | "untouched">

/** Attaches the slots of a stage and closes it. By default each candidate answer is correct. */
export async function fillCases(
  root: string,
  stage: Stage,
  caseIds: readonly string[],
  plan: (caseId: string, arm: Arm) => SlotPlan = () => ({}),
) {
  for (const caseId of caseIds)
    for (const arm of ["baseline", "candidate"] as const) {
      const slot = plan(caseId, arm)
      if (slot === "untouched") continue
      const nonce = await reserveStaged(root, stage, caseId, arm)
      if (slot === "reserved") continue
      const attached = await attachStaged(
        root,
        stage,
        caseId,
        arm,
        resultFile(nonce, arm, {
          inspection_method: slot.method ?? "visual",
          answer: slot.answer ?? (arm === "candidate" ? caseId : "wrong"),
        }),
      )
      if (attached.exit !== 0) throw new Error(`fixture attach refused: ${attached.stdout}`)
    }
  const graded = await external(root, "staged-grade", ...stageArgs(stage), "--close-unattached")
  if (graded.data.state !== "closed") throw new Error(`fixture grade refused: ${graded.stdout}`)
  return graded.data
}
export const fillStage = (root: string, stage: Stage, prefix: string, method = "visual") =>
  fillCases(
    root,
    stage,
    ["a", "b", "c"].map((suffix) => `${prefix}-${suffix}`),
    () => ({ method }),
  )

/** Plans another number of cases for a stage, with statistics that fit it. */
export function planCases(
  spec: StagedSpecFixture,
  stage: Stage,
  { count, alpha, maxWork = 100_000 }: { count: number; alpha: number; maxWork?: number },
) {
  const planned = spec.plan.stages.find((item) => item.stage === stage)
  const [first] = planned?.cases ?? []
  if (planned === undefined || first === undefined) throw new Error("fixture stage missing")
  const prefix = first.case_id.slice(0, -2)
  planned.cases = Array.from({ length: count }, (_, index) => {
    const case_id = `${prefix}-${String(index).padStart(2, "0")}`
    return { ...first, case_id, private_material: case_id, control_pass: case_id }
  })
  planned.statistics_policy = {
    ...planned.statistics_policy,
    alpha,
    bootstrap_indices: Array.from({ length: 64 }, (_, i) =>
      Array.from({ length: count }, (_, j) => (i + j) % count),
    ),
    max_work: maxWork,
  }
  return planned.cases.map((item) => item.case_id)
}

export async function gateStage(root: string, stage: Stage) {
  const gate = await external(root, "staged-gate", ...stageArgs(stage))
  if (gate.exit !== 0) throw new Error(`fixture gate refused: ${gate.stdout}`)
  return gate.data
}
export async function exportStaged(root: string, parent: string) {
  const output = join(parent, "exchange")
  const exported = await external(
    root,
    "staged-export",
    "--import",
    STAGED_ALIAS,
    "--output",
    output,
    "--assignment-salt-output",
    join(parent, "salt"),
  )
  if (exported.exit !== 0) throw new Error(`fixture export refused: ${exported.stdout}`)
  return output
}

/** Changes the stages of an exchange and makes every file digest agree again. */
export async function recloseStaged(
  output: string,
  // biome-ignore lint/suspicious/noExplicitAny: a forgery can break any part of the document.
  change: (document: any) => void,
  changeManifest: (manifest: Record<string, unknown>) => void = () => {},
) {
  const document = JSON.parse(await readFile(join(output, "stages.json"), "utf8"))
  change(document)
  for (const stage of document.stages) {
    if (stage.evidence === null) continue
    const { content_digest: _evidence, ...evidence } = stage.evidence
    stage.evidence.content_digest = calculateLengthPrefixedSha256([
      "goppi:external-staged-evidence:v1",
      canonicalJson(evidence),
    ])
    if (stage.gate !== null) stage.gate.evidence_digest = stage.evidence.content_digest
  }
  const documentBytes = Buffer.from(`${canonicalJson(document)}\n`)
  await writeFile(join(output, "stages.json"), documentBytes)
  const manifest = JSON.parse(await readFile(join(output, "manifest.json"), "utf8"))
  manifest.files[0].sha256 = `sha256:${createHash("sha256").update(documentBytes).digest("hex")}`
  manifest.files[0].bytes = documentBytes.length
  manifest.import_id = document.import_id
  changeManifest(manifest)
  const { content_digest: _manifest, ...payload } = manifest
  manifest.content_digest = externalStagedManifestDigest(payload)
  await writeFile(join(output, "manifest.json"), `${canonicalJson(manifest)}\n`)
}

/** Gives every attachment and grade another journal sequence, and makes the digests agree again. */
export function resequence(
  // biome-ignore lint/suspicious/noExplicitAny: a forgery can break any part of the document.
  document: any,
  change: (sequence: number, stage: Stage, kind: "attach" | "grade", rowIndex: number) => number,
) {
  const digest = (domain: string, value: unknown) =>
    calculateLengthPrefixedSha256([domain, canonicalJson(value)])
  for (const stage of document.stages) {
    if (stage.evidence === null) continue
    const attachments = []
    const grades = []
    for (const [rowIndex, row] of stage.rows.entries()) {
      const slot = {
        stage: row.stage,
        case_id: row.case_id,
        arm: row.arm,
        repeat: row.repeat_index,
      }
      if (row.attachment_sequence !== null && row.grade_sequence !== null) {
        const value =
          row.grade_status === "observed"
            ? {
                status: "observed",
                outcome_origin: row.outcome_origin,
                value: row.grade_value,
              }
            : { status: "missing", outcome_origin: "not_evaluated", reason: "verifier" }
        row.attachment_sequence = change(row.attachment_sequence, stage.stage, "attach", rowIndex)
        row.grade_sequence = change(row.grade_sequence, stage.stage, "grade", rowIndex)
        const sequence = row.grade_sequence
        row.grade_digest = digest("goppi:external-staged-grade-ref:v1", { slot, sequence, value })
        attachments.push({
          slot,
          sequence: row.attachment_sequence,
          file_sha256: row.attachment_digest,
        })
        grades.push({ slot, sequence, value })
      } else {
        attachments.push({ slot, sequence: null, file_sha256: null })
        grades.push({ slot, sequence: null, value: null })
      }
    }
    stage.evidence.attachment_set_digest = digest(
      "goppi:external-stage-attachments:v1",
      attachments,
    )
    stage.evidence.grade_set_digest = digest("goppi:external-stage-grades:v1", grades)
  }
}
