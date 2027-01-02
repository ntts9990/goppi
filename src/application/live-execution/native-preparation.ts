import { join } from "node:path"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { LocalAliasSchema } from "../../contracts/local-alias.js"
import { type ApprovedEvalsetBundle, loadApprovedEvalset } from "../../evalset/storage.js"
import { assertNotRemovedGoppiDocumentWithPolicy } from "../../measurement/document-version.js"
import {
  ensurePrivateProjectDirectory,
  type ReadProjectByteBudget,
  readProjectFile,
} from "../../project/artifacts.js"
import { ProjectConfigSchema } from "../../project/contracts.js"
import { GOPPI_LAYOUT } from "../../project/layout.js"
import { readWorkspaceAuthority } from "../../project/workspace-authority-store.js"
import type { ProposalArtifact } from "../../proposals/contracts.js"
import { loadStoredProposal } from "../../proposals/load.js"
import {
  type GeneratedHarnessControl,
  type HarnessInventory,
  inventoryHarness,
} from "./harness-snapshot.js"
import { createClaudePreviewSystemPromptControl } from "./native-claude-preview.js"
import { assertHarnessImportsInside } from "./native-harness-imports.js"
import type { NativePiBaseIdentity, NativePiRuntimePaths } from "./native-pi-identity.js"
import { saveNativePiLogicalProfileMetadata } from "./native-pi-logical-metadata.js"
import {
  type AnyNativePiProfileMaterialization,
  materializeNativePiProfileForDescriptor,
} from "./native-pi-profile.js"
import {
  NativePiResourceSelectionError,
  selectNativePiResourcePaths,
} from "./native-pi-resources.js"
import { type LocalNativeCyclePlan, LocalNativeCyclePlanSchema } from "./native-plan.js"
import { validateExecutables, verifyPiRuntime } from "./native-preparation-preflight.js"
import {
  exportNativeBaselineSnapshot,
  materializeNativeCandidateSnapshot,
} from "./native-snapshot.js"
import { assertVerifierImportsInside } from "./native-verifier-imports.js"
import { piRunnerSelection } from "./pi-profile.js"
import {
  isLegacyPiRunnerProfile,
  LegacyPiRuntimeUnavailableError,
  PI_1_8_0_PROFILE_DESCRIPTOR,
} from "./pi-profile-descriptor.js"
import { checkExecutionPolicy } from "./plan-policy.js"

type NativePiProfile = AnyNativePiProfileMaterialization
type ProfileCases = readonly Readonly<{ case_id: string; budget: { max_tokens: number } }>[]

export class LocalNativeRolloutBudgetError extends Error {
  readonly code = "LOCAL_REPEAT_RUN_BUDGET_INSUFFICIENT"

  constructor() {
    super("LOCAL_REPEAT_RUN_BUDGET_INSUFFICIENT")
    this.name = "LocalNativeRolloutBudgetError"
  }
}

export function calculateLocalNativeRequiredRuns(
  assignments: ApprovedEvalsetBundle["partition"]["assignments"],
  repeats: number,
): number {
  const explore = assignments.filter((assignment) => assignment.split === "explore").length
  const confirm = assignments.filter((assignment) => assignment.split === "confirm").length
  return 2 * repeats * (2 * explore + confirm)
}

export function assertLocalNativeRolloutBudget(
  assignments: ApprovedEvalsetBundle["partition"]["assignments"],
  repeats: number,
  maxRuns: number,
): void {
  if (calculateLocalNativeRequiredRuns(assignments, repeats) > maxRuns) {
    throw new LocalNativeRolloutBudgetError()
  }
}

/** The checks of the local programs, which read no approved case. */
export async function validateLocalNativePlanExecutables(
  plan: Pick<LocalNativeCyclePlan, "runner" | "verifier">,
  piRuntime?: NativePiRuntimePaths,
): Promise<void> {
  await verifyPiRuntime(plan, piRuntime)
  await validateExecutables(plan)
}

export async function validateLocalNativePlanResources(
  projectRoot: string,
  planInput: LocalNativeCyclePlan,
  options: Readonly<{
    evalsetMaxBytes?: number
    readBudget?: ReadProjectByteBudget
    piRuntime?: NativePiRuntimePaths
    approved?: ApprovedEvalsetBundle
    proposal?: ProposalArtifact
    /** The caller has just run validateLocalNativePlanExecutables for this runner and verifier. */
    executablesChecked?: boolean
  }> = {},
): Promise<Readonly<{ inventory: HarnessInventory; approved: ApprovedEvalsetBundle }>> {
  assertNotRemovedGoppiDocumentWithPolicy(planInput)
  const plan = LocalNativeCyclePlanSchema.parse(planInput)
  if (isLegacyPiRunnerProfile(plan.runner.profile)) throw new LegacyPiRuntimeUnavailableError()
  if (options.executablesChecked !== true)
    await validateLocalNativePlanExecutables(plan, options.piRuntime)
  const readOptions = {
    ...(options.evalsetMaxBytes === undefined ? {} : { maxBytes: options.evalsetMaxBytes }),
    ...(options.readBudget === undefined ? {} : { budget: options.readBudget }),
  }
  const approved =
    options.approved ??
    (await loadApprovedEvalset(
      `${projectRoot}/goppi.project.json`,
      plan.approved_draft,
      readOptions,
    ))
  const proposal =
    options.proposal ?? (await loadStoredProposal(projectRoot, plan.proposal, readOptions))
  if (
    approved.receipt.draft_digest !== plan.approved_draft ||
    proposal.content_digest !== plan.proposal
  ) {
    throw new TypeError("LOCAL_NATIVE_RESOURCE_CONTEXT_MISMATCH")
  }
  assertLocalNativeRolloutBudget(
    approved.partition.assignments,
    plan.repeats,
    proposal.manifest.constraints.rollout_budget.max_runs,
  )
  const inventory = await inventoryHarness(projectRoot, "harness", {
    ...(options.readBudget === undefined ? {} : { readBudget: options.readBudget }),
  })
  if (plan.runner.profile === "claude_code_2_1_341_native")
    createClaudePreviewSystemPromptControl(inventory)
  nativeResourcePaths(plan, inventory)
  return { inventory, approved }
}
export async function prepareLocalNativeCycle(
  input: Readonly<{
    forSelfImprovementGate?: boolean
    projectRoot: string
    plan: LocalNativeCyclePlan
    runAlias: string
    piRuntime?: NativePiRuntimePaths
  }>,
) {
  assertNotRemovedGoppiDocumentWithPolicy(input.plan)
  const plan = LocalNativeCyclePlanSchema.parse(input.plan)
  if (isLegacyPiRunnerProfile(plan.runner.profile)) throw new LegacyPiRuntimeUnavailableError()
  await checkExecutionPolicy(input.projectRoot, plan, input, "start")
  const authority = await readWorkspaceAuthority(input.projectRoot)
  const verifiedBase = await verifyPiRuntime(plan, input.piRuntime)
  await validateExecutables(plan)
  const alias = LocalAliasSchema.parse(input.runAlias)
  const config = ProjectConfigSchema.parse(
    JSON.parse(await readProjectFile(input.projectRoot, GOPPI_LAYOUT.config)),
  )
  const approved = await loadApprovedEvalset(
    `${input.projectRoot}/goppi.project.json`,
    plan.approved_draft,
  )
  const proposal = await loadStoredProposal(input.projectRoot, plan.proposal)
  assertLocalNativeRolloutBudget(
    approved.partition.assignments,
    plan.repeats,
    proposal.manifest.constraints.rollout_budget.max_runs,
  )
  const inventory = await inventoryHarness(input.projectRoot, "harness")
  const workspaceNamespace = calculateLengthPrefixedSha256([
    "goppi:native-workspace:v1",
    plan.content_digest,
    alias,
  ]).slice(7)
  const runRoot = await ensurePrivateProjectDirectory(
    input.projectRoot,
    `.goppi/workspaces/${workspaceNamespace}`,
  )
  const baselineProfiles = await buildNativePiProfiles(
    plan,
    inventory,
    approved.evalset.cases,
    join(runRoot, "baseline"),
    verifiedBase,
  )
  const candidateProfiles = await buildNativePiProfiles(
    plan,
    inventory,
    approved.evalset.cases,
    join(runRoot, "candidate"),
    verifiedBase,
  )
  const accountRunner = plan.runner.profile === "claude_code_2_1_341_native"
  const baselineControl = accountRunner
    ? createClaudePreviewSystemPromptControl(inventory)
    : undefined
  let candidateControl: ReturnType<typeof createClaudePreviewSystemPromptControl> | undefined
  const baseline = await exportNativeBaselineSnapshot(
    runRoot,
    inventory,
    baselineControl === undefined ? profileControls(baselineProfiles) : [baselineControl.control],
  )
  const candidate = await materializeNativeCandidateSnapshot(
    runRoot,
    baseline,
    proposal,
    accountRunner
      ? (files) => {
          candidateControl = createClaudePreviewSystemPromptControl({ files })
          return [candidateControl.control]
        }
      : profileControls(candidateProfiles),
  )
  // The account runner reads the harness as text and runs none of it.
  if (!accountRunner)
    await assertHarnessImportsInside(
      [join(runRoot, "baseline"), join(runRoot, "candidate")],
      plan.runner.profile === PI_1_8_0_PROFILE_DESCRIPTOR.runnerProfile
        ? { kind: "pi_extensions", paths: nativeResourcePaths(plan, inventory).extensions }
        : { kind: "conformance" },
    )
  await assertVerifierImportsInside(input.projectRoot, plan.verifier, [
    `.goppi/workspaces/${workspaceNamespace}/baseline`,
    `.goppi/workspaces/${workspaceNamespace}/candidate`,
  ])
  if (!accountRunner)
    for (const [variant, snapshot, profiles] of [
      ["baseline", baseline, baselineProfiles],
      ["candidate", candidate, candidateProfiles],
    ] as const) {
      await saveNativePiLogicalProfileMetadata({
        projectRoot: input.projectRoot,
        planDigest: plan.content_digest,
        harnessRoot: join(runRoot, variant),
        snapshot,
        profiles,
        cases: approved.evalset.cases,
      })
    }
  const executionIdentityDigest = calculateLengthPrefixedSha256([
    authority === undefined ? "goppi:local-native-execution:v1" : "goppi:local-native-execution:v2",
    plan.content_digest,
    alias,
    config.content_digest,
    approved.evalset.content_digest,
    approved.receipt.content_digest,
    approved.partition.assignment_digest,
    proposal.content_digest,
    baseline.reference.source_digest,
    candidate.reference.source_digest,
    canonicalJson({ baseline: [...baselineProfiles], candidate: [...candidateProfiles] }),
    ...(authority === undefined ? [] : [authority.binding_digest]),
  ])
  return {
    plan,
    approved,
    proposal,
    snapshots: { baseline, candidate },
    piProfilesByCaseId: baselineProfiles,
    piProfilesByArm: { baseline: baselineProfiles, candidate: candidateProfiles },
    ...(baselineControl === undefined || candidateControl === undefined
      ? {}
      : {
          claudePromptByArm: {
            baseline: baselineControl.descriptor,
            candidate: candidateControl.descriptor,
          },
        }),
    workspaceNamespace,
    executionIdentityDigest,
    ...(authority === undefined
      ? {}
      : { workspaceAuthorityBindingDigest: authority.binding_digest }),
  }
}
function nativeResourcePaths(plan: LocalNativeCyclePlan, inventory: HarnessInventory) {
  if (plan.runner.profile !== PI_1_8_0_PROFILE_DESCRIPTOR.runnerProfile)
    return { extensions: [], skills: [], prompts: [] }
  try {
    return selectNativePiResourcePaths({
      files: inventory.files,
      extensionEntrypoints: plan.runner.pi_resources.extension_entrypoints,
      unsupportedFiles: "reject",
    })
  } catch (error) {
    if (!(error instanceof NativePiResourceSelectionError)) throw error
    throw new TypeError(
      error.code === "extension_entrypoint_invalid"
        ? "PI_EXTENSION_ENTRYPOINT_INVALID"
        : "PI_RESOURCE_UNSUPPORTED",
      { cause: error },
    )
  }
}
async function buildNativePiProfiles(
  plan: LocalNativeCyclePlan,
  inventory: HarnessInventory,
  cases: ProfileCases,
  harnessRoot: string,
  verifiedBase: NativePiBaseIdentity | undefined,
): Promise<ReadonlyMap<string, NativePiProfile>> {
  const profiles = new Map<string, NativePiProfile>()
  const paths = nativeResourcePaths(plan, inventory)
  if (plan.runner.profile !== PI_1_8_0_PROFILE_DESCRIPTOR.runnerProfile) return profiles
  const absolute = (path: string) => join(harnessRoot, path.slice("harness/".length))
  for (const item of cases)
    profiles.set(
      item.case_id,
      await materializeNativePiProfileForDescriptor(
        PI_1_8_0_PROFILE_DESCRIPTOR,
        {
          harnessRoot,
          ...piRunnerSelection(plan.runner),
          maxTokens: item.budget.max_tokens,
          systemPromptPaths: paths.prompts.map(absolute),
          extensionPaths: paths.extensions.map(absolute),
          skillPaths: paths.skills.map(absolute),
        },
        verifiedBase,
      ),
    )
  return profiles
}
function profileControls(
  profiles: ReadonlyMap<string, NativePiProfile>,
): readonly GeneratedHarnessControl[] {
  const controls = new Map<string, GeneratedHarnessControl>()
  for (const profile of profiles.values()) {
    const id = calculateLengthPrefixedSha256([
      "goppi:native-pi-controls:v2",
      profile.controlFiles.models.content,
      profile.controlFiles.settings.content,
    ]).slice(7)
    for (const [name, file] of Object.entries(profile.controlFiles))
      controls.set(`${id}/${name}`, {
        path: `.goppi-runtime/${id}/${name}.json`,
        content: file.content,
      })
  }
  return [...controls.values()]
}
