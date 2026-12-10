import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { initializeProject } from "../../../src/application/init.js"
import {
  prepareReviewedOfflineAssessment,
  reviewPreparedOfflineAssessment,
} from "../../../src/application/offline-assessment/reviewed-preparation.js"
import { enrollProjectDataIdentity } from "../../../src/project/project-identity-store.js"

export const SINGLE_CASE_ASSESSMENT_ID = "reviewed-assessment-one"
export const SINGLE_CASE_ANSWER = "subject answer\n\0tail"
export const SINGLE_CASE_REVIEW_DECLARATION = {
  reviewer_id: "reviewer-one",
  reviewed_at: "2026-11-03T01:00:00.000Z",
  approved: true,
  instructions_and_private_material_reviewed: true,
  controls_reviewed: true,
  verifier_source_reviewed: true,
  source_claims_reviewed: true,
  source_and_mapping_reviewed: true,
  resources_reviewed: true,
  producer_claim_reviewed: true,
  verifier_reference_reviewed: true,
  control_references_reviewed: true,
  trusted_local_verifier_filesystem_and_network_access_acknowledged: true,
  subject_answer_seen_before_decision: true,
  external_exposure: "unknown",
} as const

export async function completedSingleCaseDeclaration(root: string, templatePath: string) {
  const template = JSON.parse(await readFile(join(root, templatePath), "utf8")) as Record<
    string,
    unknown
  >
  return { ...template, ...SINGLE_CASE_REVIEW_DECLARATION }
}

export function singleCaseAuthoringSpec(verifierBody: string) {
  return {
    schema: "goppi.case_inventory_authoring_spec.v1" as const,
    inventory_id: "reviewed-inventory-one",
    created_at: "2026-11-03T00:00:00.000Z",
    classification: "synthetic_fixture" as const,
    verifier: {
      verifier_id: "reviewed-neutral-verifier",
      outcome: "binary" as const,
      protocol: "json_stdio_assessment_v1" as const,
      verifier_body: verifierBody,
    },
    cases: [
      {
        case_id: "case-one",
        family: "reviewed-fixture",
        source_group: null,
        source: { kind: "synthetic" as const, reference: "fixture/case-one" },
        instruction: "Return the reviewed answer.",
        private_material: "private expected material\n",
        controls: [
          {
            control_id: "control-correct",
            assistant_output: "known correct\n",
            expected_binary: true,
          },
          {
            control_id: "control-wrong",
            assistant_output: "known wrong\n",
            expected_binary: false,
          },
        ] as const,
      },
    ],
  }
}

export async function createSingleCaseAssessmentFixture(options: { verifierBody?: string } = {}) {
  const root = await mkdtemp(join(tmpdir(), "goppi-single-case-service-"))
  const sourcePath = "answers/final.txt"
  await mkdir(join(root, "harness"), { recursive: true })
  await writeFile(join(root, "harness/system-prompt.md"), "single case fixture\n")
  await initializeProject(root, "./harness")
  await enrollProjectDataIdentity(root)
  await mkdir(join(root, dirname(sourcePath)), { recursive: true, mode: 0o700 })
  await writeFile(join(root, sourcePath), SINGLE_CASE_ANSWER, { mode: 0o600 })
  await chmod(join(root, sourcePath), 0o600)
  const verifierBody =
    options.verifierBody ??
    (await readFile(
      join(dirname(fileURLToPath(import.meta.url)), "fixtures/single-case-verifier.cjs"),
      "utf8",
    ))
  const prepared = await prepareReviewedOfflineAssessment({
    projectRoot: root,
    assessmentId: SINGLE_CASE_ASSESSMENT_ID,
    finalAnswerPath: sourcePath,
    resources: {
      workload_timeout_ms: 5_000,
      termination_grace_ms: 1_000,
      stdout_bytes: 64 * 1024,
      stderr_bytes: 64 * 1024,
    },
    producerClaim: { id: "operator-result", version: "v1" },
    caseSpec: singleCaseAuthoringSpec(verifierBody),
  })
  await reviewPreparedOfflineAssessment({
    projectRoot: root,
    assessmentId: SINGLE_CASE_ASSESSMENT_ID,
    declaration: await completedSingleCaseDeclaration(root, prepared.declaration_template_path),
  })
  return { root }
}
