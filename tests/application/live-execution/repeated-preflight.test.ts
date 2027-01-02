import { access, mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { baselineFailureSource } from "../../../src/application/live-execution/baseline-failure-source-binding.js"
import { initLocalExample } from "../../../src/application/live-execution/example.js"
import {
  createLocalDockerCyclePlan,
  type LocalDockerCyclePlan,
  storeLocalDockerCyclePlan,
} from "../../../src/application/live-execution/plan.js"
import { prepareLocalDockerCycle } from "../../../src/application/live-execution/preparation.js"
import { importLocalProposal } from "../../../src/application/live-execution/proposal-import.js"
import { approveLocalEvalset, authorLocalEvalset } from "../../../src/evalset/local-authoring.js"
import {
  developmentStageCaseIds,
  partitionForDevelopmentStage,
} from "../../../src/evalset/stage-partition.js"

const roots = new Set<string>()

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { force: true, recursive: true })))
  roots.clear()
})

describe("repeated local preparation preflight", () => {
  it("rejects an approved case missing from the image map before workspace mutation", async () => {
    const fixture = await repeatedFixture(2, "equal", true)
    await expect(
      prepareLocalDockerCycle({
        forSelfImprovementGate: true,
        projectRoot: fixture.root,
        plan: fixture.plan,
        runAlias: "missing-image",
      }),
    ).rejects.toThrow("LOCAL_CASE_IMAGE_COVERAGE_MISMATCH")
    await expect(access(join(fixture.root, ".goppi", "workspaces"))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it("allows an exact all-stage runner budget", async () => {
    const fixture = await repeatedFixture(2, "equal")

    const prepared = await prepareLocalDockerCycle({
      forSelfImprovementGate: true,
      projectRoot: fixture.root,
      plan: fixture.plan,
      runAlias: "repeat-equal",
    })

    expect(fixture.maxRuns).toBe(fixture.assignmentCount * 2 * fixture.plan.repeats)
    expect(prepared.approved.partition.assignment_digest).toBe(
      fixture.approved.partition.assignment_digest,
    )
    await expect(access(join(fixture.root, ".goppi", "workspaces"))).resolves.toBeUndefined()
  })

  it("rejects one run over budget before harness inventory or workspace mutation", async () => {
    const fixture = await repeatedFixture(2, "over")
    await rm(join(fixture.root, "harness"), { force: true, recursive: true })

    await expect(
      prepareLocalDockerCycle({
        forSelfImprovementGate: true,
        projectRoot: fixture.root,
        plan: fixture.plan,
        runAlias: "repeat-over",
      }),
    ).rejects.toThrow("LOCAL_REPEAT_RUN_BUDGET_INSUFFICIENT")
    expect(fixture.assignmentCount * 2 * fixture.plan.repeats).toBe(fixture.maxRuns + 1)
    await expect(access(join(fixture.root, ".goppi", "workspaces"))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })
})

async function repeatedFixture(repeats: number, budget: "equal" | "over", omitImage = false) {
  const root = await mkdtemp(join(tmpdir(), `goppi-repeated-preflight-${budget}-`))
  roots.add(root)
  const paths = (await initLocalExample(root, { scenario: "better" })).paths
  const evalsetSpec = JSON.parse(await readFile(join(root, paths.evalset_authoring), "utf8"))
  const authored = await authorLocalEvalset(root, evalsetSpec, {
    hasEarlierDraft: async () => false,
  })
  const approved = await approveLocalEvalset(root, authored.draft.content_digest, {
    schema: "goppi.evalset_approval_spec.v1",
    decision: "approved",
    reviewer_id: "repeated-preflight-reviewer",
    decided_at: "2026-09-10T02:00:00.000Z",
    leakage_checklist: {
      no_solution_diffs: true,
      no_hidden_verifier_in_authoring: true,
      split_fixed_before_candidate_results: true,
      private_confirm_separated: true,
    },
    case_ids: evalsetSpec.cases.map((evalCase: { case_id: string }) => evalCase.case_id),
  })
  const assignmentCount = (["same_batch", "held_in", "held_out"] as const).reduce(
    (count, stage) =>
      count +
      approved.partition.assignments.filter(
        (assignment) => assignment.split === partitionForDevelopmentStage(stage),
      ).length,
    0,
  )
  const requiredRuns = assignmentCount * 2 * repeats
  const maxRuns = budget === "equal" ? requiredRuns : requiredRuns - 1
  const proposalSpec = JSON.parse(await readFile(join(root, paths.proposal_import), "utf8"))
  const proposal = await importLocalProposal(
    root,
    {
      ...proposalSpec,
      rollout_budget: { ...proposalSpec.rollout_budget, max_runs: maxRuns },
    },
    baselineFailureSource,
  )
  if (proposal.kind !== "proposal") throw new Error("repeated proposal fixture declined")
  const authoring = JSON.parse(await readFile(join(root, paths.docker_plan_authoring), "utf8"))
  const caseImages = evalsetSpec.cases.map((evalCase: { case_id: string }) => ({
    case_id: evalCase.case_id,
    runner_image_repo_digest: authoring.runner.image_repo_digest,
    verifier_image_repo_digest: authoring.verifier.image_repo_digest,
  }))
  const plan = createLocalDockerCyclePlan(
    {
      ...authoring,
      ...(omitImage ? { case_images: caseImages.slice(0, -1) } : {}),
      schema: "goppi.local_docker_cycle_plan_authoring.v5",
      repeats,
      measurement_policy: { ...authoring.measurement_policy, expected_repeats: repeats },
    },
    {
      forSelfImprovementGate: true,
      approvedDraftDigest: authored.draft.content_digest,
      proposalDigest: proposal.artifact.content_digest,
      stageCases: developmentStageCaseIds(approved.partition),
    },
  )
  await storeLocalDockerCyclePlan(root, plan, { forSelfImprovementGate: true })
  if (plan.schema !== "goppi.local_docker_cycle_plan.v5") {
    throw new Error("expected repeated local Docker plan")
  }
  return {
    root,
    plan: plan satisfies LocalDockerCyclePlan,
    approved,
    assignmentCount,
    maxRuns,
  }
}
