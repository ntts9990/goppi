import { join } from "node:path"
import type { StageArtifact } from "../../artifacts/contracts.js"
import { DigestSchema } from "../../contracts/common.js"
import { splitSaltView } from "../../evalset/split-salt.js"
import { writeImmutableProjectJson } from "../../project/immutable-artifacts.js"
import { createDeterministicProposalProvider } from "../../proposals/providers.js"
import { proposeReviewArtifact } from "../../proposals/service.js"
import { createFileProposalStore } from "../../proposals/store.js"
import { renderReviewReport } from "../../report/render.js"
import type { ApplicationCommandRequest } from "../command-contracts.js"
import { approveEvalset, draftEvalset, partitionEvalset } from "../evalset.js"
import { cycleOptions, option, requireExactArgs, usage, withoutFixture } from "./args.js"
import { runFixtureCycle } from "./cycle.js"
import {
  createFixtureEvalset,
  createFixturePrivateConfirm,
  createFixtureProposalRequest,
  FIXTURE_DECIDED_AT,
  FIXTURE_REVIEWER,
} from "./data.js"

const AUTHORITY = {
  human_review: "required",
  merge_authorized: false,
  revert_authorized: false,
} as const

export function isFixtureCommand(request: ApplicationCommandRequest): boolean {
  return request.args.includes("--fixture")
}

export async function executeFixtureCommand(request: ApplicationCommandRequest): Promise<unknown> {
  switch (request.command) {
    case "evalset":
      return evalsetCommand(request)
    case "run":
      return runCommand(request)
    case "measure":
      return measureCommand(request)
    case "gate":
      return gateCommand(request)
    case "propose":
      return proposeCommand(request)
    case "report":
      return reportCommand(request)
    case "cycle":
      return cycleCommand(request)
    case "init":
    case "doctor":
    case "config":
    case "baseline":
    case "assessment":
    case "external":
    case "setup":
      throw usage(request.command)
  }
}

async function evalsetCommand(request: ApplicationCommandRequest): Promise<unknown> {
  const args = withoutFixture(request.args)
  const action = args[0]
  const projectFile = join(request.system.cwd, ".goppi", "config.json")
  switch (action) {
    case "draft": {
      requireExactArgs(args, 1, request.command)
      const draft = await draftEvalset({
        projectFile,
        evalset: createFixtureEvalset(),
        privateConfirm: createFixturePrivateConfirm(),
      })
      return {
        action,
        synthetic_only: true,
        draft_digest: draft.content_digest,
        evalset_digest: draft.evalset.content_digest,
        classification: draft.evalset.classification,
      }
    }
    case "approve": {
      requireExactArgs(args, 5, request.command)
      const draftDigest = option(args, "--draft")
      const reviewer = option(args, "--reviewer")
      if (reviewer !== FIXTURE_REVIEWER) throw usage(request.command)
      const evalset = createFixtureEvalset()
      const approved = await approveEvalset({
        projectFile,
        draft_digest: draftDigest,
        reviewer_id: reviewer,
        leakage_checklist: {
          no_solution_diffs: true,
          no_hidden_verifier_in_authoring: true,
          split_fixed_before_candidate_results: true,
          private_confirm_separated: true,
        },
        case_ids: evalset.cases.map((evalCase) => evalCase.case_id),
        decided_at: FIXTURE_DECIDED_AT,
      })
      return {
        action,
        synthetic_only: true,
        decision: approved.receipt.decision,
        draft_digest: approved.receipt.draft_digest,
        receipt_digest: approved.receipt.content_digest,
        assignment_digest: approved.partition.assignment_digest,
        // The approved case list is the fixture's own, so its classification is the fixture's.
        split_salt: splitSaltView({
          classification: evalset.classification,
          split_salt_origin: approved.receipt.split_salt_origin,
        }),
        human_review: "recorded",
      }
    }
    case "partition": {
      requireExactArgs(args, 3, request.command)
      return partitionEvalset({ projectFile, draft_digest: option(args, "--draft") })
    }
    default:
      throw usage(request.command)
  }
}

async function cycleCommand(request: ApplicationCommandRequest) {
  const options = cycleOptions(request)
  return runFixtureCycle({ root: request.system.cwd, ...options })
}

async function runCommand(request: ApplicationCommandRequest) {
  const cycle = await completedCycle(request)
  return {
    run_id: cycle.run_id,
    replay_mode: "recorded_replay",
    verifier: "synthetic-replay-verifier-v1",
    execution_attestation_digests: evaluated(cycle.stage_artifacts).map(
      (artifact) => artifact.execution_attestation.content_digest,
    ),
    ...AUTHORITY,
  }
}

async function measureCommand(request: ApplicationCommandRequest) {
  const cycle = await completedCycle(request)
  return {
    run_id: cycle.run_id,
    profile: "stable",
    receipt_digests: evaluated(cycle.stage_artifacts).map(
      (artifact) => artifact.measurement_receipt.content_digest,
    ),
    ...AUTHORITY,
  }
}

async function gateCommand(request: ApplicationCommandRequest) {
  const cycle = await completedCycle(request)
  return {
    run_id: cycle.run_id,
    classification: cycle.classification,
    lifecycle_state: cycle.lifecycle_state,
    decision_digests: evaluated(cycle.stage_artifacts).map(
      (artifact) => artifact.decision.content_digest,
    ),
    ...AUTHORITY,
  }
}

async function proposeCommand(request: ApplicationCommandRequest) {
  const cycle = await completedCycle(request)
  const evidence = evaluated(cycle.stage_artifacts).find((artifact) => artifact.stage === "held_in")
  if (evidence === undefined) throw new FixturePilotError("EVIDENCE_MISSING")
  const proposal = await proposeReviewArtifact({
    request: createFixtureProposalRequest(evidence.evidence.content_digest),
    provider: createDeterministicProposalProvider(),
    store: createFileProposalStore(request.system.cwd),
  })
  if (proposal.kind !== "proposal") throw new FixturePilotError("PROPOSAL_MISSING")
  return {
    kind: proposal.kind,
    proposal_digest: proposal.artifact.content_digest,
    manifest_digest: proposal.artifact.manifest.content_digest,
    authority: proposal.artifact.authority,
  }
}

async function reportCommand(request: ApplicationCommandRequest) {
  const args = withoutFixture(request.args)
  requireExactArgs(args, 4, request.command)
  const proposalDigest = DigestSchema.parse(option(args, "--proposal"))
  const cycle = await runFixtureCycle({
    root: request.system.cwd,
    draftDigest: DigestSchema.parse(option(args, "--draft")),
  })
  const rendered = renderReviewReport({
    schema: "goppi.review_report_request.v1",
    cycle,
    condition_audits: [],
    proposal: { status: "available", proposal_digest: proposalDigest },
  })
  const digestName = rendered.report.content_digest.slice("sha256:".length)
  await writeImmutableProjectJson(
    request.system.cwd,
    `.goppi/reports/${digestName}.json`,
    rendered.report,
  )
  return {
    report_digest: rendered.report.content_digest,
    classification: rendered.report.gate.classification,
    lifecycle_state: rendered.report.gate.lifecycle_state,
    synthetic_policy: "declared",
    authority: rendered.report.authority,
  }
}

async function completedCycle(request: ApplicationCommandRequest) {
  const args = withoutFixture(request.args)
  requireExactArgs(args, 2, request.command)
  return runFixtureCycle({
    root: request.system.cwd,
    draftDigest: DigestSchema.parse(option(args, "--draft")),
  })
}

function evaluated(artifacts: readonly StageArtifact[]) {
  return artifacts.filter((artifact) => artifact.status === "evaluated")
}

class FixturePilotError extends Error {
  constructor(readonly code: "EVIDENCE_MISSING" | "PROPOSAL_MISSING") {
    super(code)
    this.name = "FixturePilotError"
  }
}
