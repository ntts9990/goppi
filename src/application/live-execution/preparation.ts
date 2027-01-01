import { posix } from "node:path"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { LocalAliasSchema } from "../../contracts/local-alias.js"
import { partitionForDevelopmentStage } from "../../evalset/stage-partition.js"
import { loadApprovedEvalset } from "../../evalset/storage.js"
import { assertNotRemovedGoppiDocumentWithPolicy } from "../../measurement/document-version.js"
import {
  ensurePrivateProjectDirectory,
  type ReadProjectByteBudget,
} from "../../project/artifacts.js"
import { loadStoredProposal } from "../../proposals/load.js"
import { assertCaseImageCoverage } from "./case-images.js"
import {
  exportBaselineSnapshot,
  type HarnessInventory,
  inventoryHarness,
  materializeCandidateSnapshot,
} from "./harness-snapshot.js"
import { materializePiProfileForDescriptor, piRunnerSelection } from "./pi-profile.js"
import {
  assertExecutablePiRunnerProfile,
  PI_1_8_0_PROFILE_DESCRIPTOR,
} from "./pi-profile-descriptor.js"
import { type LocalDockerCyclePlan, LocalDockerCyclePlanSchema } from "./plan.js"
import { checkExecutionPolicy } from "./plan-policy.js"

export async function validateLocalDockerPlanResources(
  projectRoot: string,
  planInput: LocalDockerCyclePlan,
  options: Readonly<{
    readonly evalsetMaxBytes?: number
    readonly readBudget?: ReadProjectByteBudget
  }> = {},
): Promise<HarnessInventory> {
  assertNotRemovedGoppiDocumentWithPolicy(planInput)
  const plan = LocalDockerCyclePlanSchema.parse(planInput)
  assertDockerRunnerExecutable(plan)
  const approved = await loadApprovedEvalset(
    `${projectRoot}/goppi.project.json`,
    plan.approved_draft,
    {
      ...(options.evalsetMaxBytes === undefined ? {} : { maxBytes: options.evalsetMaxBytes }),
      ...(options.readBudget === undefined ? {} : { budget: options.readBudget }),
    },
  )
  assertCaseImageCoverage(
    plan.case_images,
    approved.evalset.cases.map((item) => item.case_id),
  )
  const inventory = await inventoryHarness(projectRoot, "harness", {
    ...(options.readBudget === undefined ? {} : { readBudget: options.readBudget }),
  })
  buildPiProfiles(plan, inventory, approved.evalset.cases)
  return inventory
}

export async function prepareLocalDockerCycle(input: {
  readonly forSelfImprovementGate?: boolean
  readonly projectRoot: string
  readonly plan: LocalDockerCyclePlan
  readonly runAlias: string
}) {
  assertNotRemovedGoppiDocumentWithPolicy(input.plan)
  const plan = LocalDockerCyclePlanSchema.parse(input.plan)
  assertDockerRunnerExecutable(plan)
  await checkExecutionPolicy(input.projectRoot, plan, input, "start")
  const alias = LocalAliasSchema.parse(input.runAlias)
  const approved = await loadApprovedEvalset(
    `${input.projectRoot}/goppi.project.json`,
    plan.approved_draft,
  )
  assertCaseImageCoverage(
    plan.case_images,
    approved.evalset.cases.map((item) => item.case_id),
  )
  const proposal = await loadStoredProposal(input.projectRoot, plan.proposal)
  if (plan.repeats > 1) {
    const cases = (["same_batch", "held_in", "held_out"] as const).reduce(
      (count, stage) =>
        count +
        approved.partition.assignments.filter(
          (assignment) => assignment.split === partitionForDevelopmentStage(stage),
        ).length,
      0,
    )
    if (cases * 2 * plan.repeats > proposal.manifest.constraints.rollout_budget.max_runs) {
      throw new Error("LOCAL_REPEAT_RUN_BUDGET_INSUFFICIENT")
    }
  }
  const inventory = await inventoryHarness(input.projectRoot, "harness")
  const piProfiles = buildPiProfiles(plan, inventory, approved.evalset.cases)
  const controls = new Map<string, { path: string; content: string }>()
  for (const profile of piProfiles.values()) {
    for (const file of Object.values(profile.controlFiles)) {
      const path = file.path.slice("/goppi/harness/".length)
      const existing = controls.get(path)
      if (existing !== undefined && existing.content !== file.content)
        throw new Error("PI_CONTROL_IDENTITY_CONFLICT")
      controls.set(path, { path, content: file.content })
    }
  }
  const workspaceNamespace = calculateLengthPrefixedSha256([
    "goppi:local-workspace:v1",
    plan.content_digest,
    alias,
  ]).slice(7)
  const runRoot = await ensurePrivateProjectDirectory(
    input.projectRoot,
    `.goppi/workspaces/${workspaceNamespace}`,
  )
  const baseline = await exportBaselineSnapshot(runRoot, inventory, [...controls.values()])
  const candidate = await materializeCandidateSnapshot(runRoot, baseline, proposal, [
    ...controls.values(),
  ])
  const executionIdentityDigest = calculateLengthPrefixedSha256([
    "goppi:local-docker-execution:v1",
    plan.content_digest,
    alias,
    baseline.bind.source_digest,
    candidate.bind.source_digest,
    canonicalJson(
      [...piProfiles.entries()].map(([caseId, profile]) => ({ case_id: caseId, profile })),
    ),
  ])
  return {
    approved,
    proposal,
    snapshots: { baseline, candidate },
    piProfilesByCaseId: piProfiles,
    workspaceNamespace,
    executionIdentityDigest,
  }
}

function buildPiProfiles(
  plan: LocalDockerCyclePlan,
  inventory: HarnessInventory,
  cases: readonly Readonly<{ case_id: string; budget: { max_tokens: number } }>[],
): ReadonlyMap<string, ReturnType<typeof materializePiProfileForDescriptor>> {
  const profiles = new Map<string, ReturnType<typeof materializePiProfileForDescriptor>>()
  if (plan.runner.profile === "deterministic_node_conformance") return profiles
  assertExecutablePiRunnerProfile(plan.runner.profile)
  const entrypoints = plan.runner.pi_resources.extension_entrypoints
  const paths = new Set(inventory.files.map((file) => file.path))
  if (
    new Set(entrypoints).size !== entrypoints.length ||
    entrypoints.some((path) => !paths.has(path) || !/\.(?:ts|js|mjs)$/u.test(path))
  )
    throw new Error("PI_EXTENSION_ENTRYPOINT_INVALID")
  const extensionComponents = new Set([
    "tool_descriptions",
    "tool_implementations",
    "middleware",
    "subagents",
  ])
  if (
    entrypoints.some(
      (path) =>
        !inventory.files.some(
          (file) => file.path === path && extensionComponents.has(file.component),
        ),
    )
  )
    throw new Error("PI_EXTENSION_ENTRYPOINT_INVALID")
  const skillPaths = inventory.files
    .filter((file) => file.component === "skills" && posix.basename(file.path) === "SKILL.md")
    .map((file) => file.path)
  const promptPaths = inventory.files
    .filter(
      (file) =>
        (file.component === "system_prompt" || file.component === "memory") &&
        /\.md$/iu.test(file.path),
    )
    .map((file) => file.path)
  const supported = new Set([...entrypoints, ...skillPaths, ...promptPaths])
  const unsupported = inventory.files.filter((file) => {
    if (supported.has(file.path)) return false
    if (
      file.component === "skills" &&
      skillPaths.some((entry) => file.path.startsWith(`${posix.dirname(entry)}/`))
    )
      return false
    // Explicit extension entrypoints can import support files across harness components.
    // Those files are supplied read-only, never discovered or executed independently.
    return !(entrypoints.length > 0 && extensionComponents.has(file.component))
  })
  const inContainer = (path: string) => `/goppi/harness/${path.slice("harness/".length)}`
  for (const evalCase of cases) {
    const controlId = calculateLengthPrefixedSha256([
      "goppi:pi-controls:v2",
      PI_1_8_0_PROFILE_DESCRIPTOR.runnerProfile,
      plan.runner.provider ?? "",
      plan.runner.model,
      plan.runner.credential_environment_names[0],
      plan.runner.endpoint ?? "",
      String(evalCase.budget.max_tokens),
      ...(plan.runner.declared_model === undefined
        ? []
        : [canonicalJson(plan.runner.declared_model), plan.runner.thinking_level ?? ""]),
    ]).slice(7)
    profiles.set(
      evalCase.case_id,
      materializePiProfileForDescriptor(PI_1_8_0_PROFILE_DESCRIPTOR, {
        ...piRunnerSelection(plan.runner),
        maxTokens: evalCase.budget.max_tokens,
        controlId,
        systemPromptPaths: promptPaths.map(inContainer),
        extensionPaths: entrypoints.map(inContainer),
        skillPaths: skillPaths.map(inContainer),
        unsupportedResources: unsupported.map((file) => ({
          component: file.component,
          path: file.path,
        })),
      }),
    )
  }
  return profiles
}

function assertDockerRunnerExecutable(plan: LocalDockerCyclePlan): void {
  if (plan.runner.profile !== "deterministic_node_conformance") {
    assertExecutablePiRunnerProfile(plan.runner.profile)
  }
}
