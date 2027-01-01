import { lstat } from "node:fs/promises"
import { join } from "node:path"

import { z } from "zod"
import { normalizeSafeIdentifier } from "../../binding/safe-identifier.js"
import type { ExternalVerifierOutcome } from "../../binding/types.js"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { LocalAliasSchema } from "../../contracts/local-alias.js"
import { OPENAI_COMPATIBLE_PROVIDER } from "../../contracts/pi-provider.js"
import { countProviderErrors } from "../../contracts/provider-error.js"
import {
  type BaselineResponseModel,
  type BaselineSelectedModel,
  baselineSelectedModel,
  responseModelArm,
} from "../../contracts/response-model.js"
import { loadFrozenLocalExploreCases } from "../../evalset/local-authoring.js"
import { loadApprovedEvalset } from "../../evalset/storage.js"
import { plannedDisposition } from "../../measurement/planned-disposition.js"
import {
  ensurePrivateProjectDirectory,
  ProjectReadBudgetExceededError,
  type ReadProjectByteBudget,
  readProjectFile,
} from "../../project/artifacts.js"
import { assertNativeAutomationAllowed } from "../../project/automation-policy.js"
import { ProjectConfigSchema } from "../../project/contracts.js"
import { canonicalProjectRoot, isMissing } from "../../project/private-filesystem.js"
import type { ProjectDataIdentity } from "../../project/project-identity-contracts.js"
import { readProjectDataIdentity } from "../../project/project-identity-store.js"
import {
  readWorkspaceAuthority,
  WorkspaceAuthorityError,
} from "../../project/workspace-authority-store.js"
import { assertNativeRunPlaces } from "../../runtime/native-cache.js"
import {
  type AnyNativeProcessRequest,
  type NativeProcessReceipt,
  NativeProcessReceiptSchema,
  NativeProcessRequestV2Schema,
} from "../../runtime/native-contracts.js"
import { createLocalNativeExecutor } from "../../runtime/native-executor.js"
import { readNativeExecutable } from "../../runtime/native-material.js"
import { countCutAnswers } from "../live-execution/answer-stop.js"
import { hasCompletedMessage, lastAnsweredAttempts } from "../live-execution/answered-attempts.js"
import {
  type ArmProcessFact,
  type ArmSettledAnswerFact,
  executeLocalArm,
  type LocalRolloutBudgetLedger,
} from "../live-execution/arm-execution.js"
import {
  OpenRequestCostSchema,
  recordedProviderOutage,
} from "../live-execution/attempt-accounting-contracts.js"
import {
  type LocalExecutionProgressEvent,
  throwIfLocalExecutionCancelled,
} from "../live-execution/cancellation.js"
import { mayHideUsage, summarizeUnknownCostBudget } from "../live-execution/cost-coverage.js"
import {
  normalizeLocalProviderCredential,
  resolveLocalProviderCredential,
} from "../live-execution/credentials.js"
import {
  type GeneratedHarnessControl,
  type HarnessInventory,
  inventoryHarness,
} from "../live-execution/harness-snapshot.js"
import { countImageDelivery } from "../live-execution/image-delivery.js"
import { loadLocalIntegrityKey } from "../live-execution/integrity-key.js"
import { countLimitStops } from "../live-execution/limit-stops.js"
import {
  readClaudeAccountExecutable,
  requireClaudeApiKeyRunner,
  resolveClaudeApiKey,
  verifyClaudeAccountPreflight,
} from "../live-execution/native-claude-account.js"
import { claudeAccountProfileMaterial } from "../live-execution/native-claude-account-contracts.js"
import {
  CLAUDE_CODE_EXPECTED_VERSION_OUTPUT,
  CLAUDE_PREVIEW_CREDENTIAL_RESOLVER,
  ClaudePreviewCredentialError,
  type ClaudePreviewRunner,
  claudePreviewPreflightEnvironment,
  claudePreviewProfileMaterial,
  createClaudePreviewSystemPromptControl,
} from "../live-execution/native-claude-preview.js"
import { assertHarnessImportsInside } from "../live-execution/native-harness-imports.js"
import {
  type NativePiBaseIdentity,
  verifyNativePiBaseIdentityForProfile,
} from "../live-execution/native-pi-identity.js"
import { saveNativePiLogicalProfileMetadata } from "../live-execution/native-pi-logical-metadata.js"
import {
  createNativePiControlFiles,
  materializeNativePiProfileForDescriptor,
} from "../live-execution/native-pi-profile.js"
import {
  NativePiResourceSelectionError,
  selectNativePiResourcePaths,
} from "../live-execution/native-pi-resources.js"
import { exportNativeBaselineSnapshot } from "../live-execution/native-snapshot.js"
import { buildNativeSnapshotMaterial } from "../live-execution/native-snapshot-material.js"
import { validateAnyNativeHarnessSnapshot } from "../live-execution/native-snapshot-validation.js"
import { assertVerifierImportsInside } from "../live-execution/native-verifier-imports.js"
import {
  materializeNativeWorkspaceCacheV2,
  validateNativeWorkspaceCacheV2,
} from "../live-execution/native-workspace-cache.js"
import {
  captureNativeWorkspaceGraphV2,
  readNativeWorkspaceGraphV2,
} from "../live-execution/native-workspace-graph.js"
import { executeOrRecover } from "../live-execution/paired-process.js"
import {
  assertCaseCostLimits,
  assertCaseOutputLimits,
  assertPiModelDeclaration,
  type PiModelRunner,
  partialCostSource,
  sentThinkingLevel,
  stopsOnSelectedModelChange,
} from "../live-execution/pi-declared-model.js"
import { piRunnerSelection } from "../live-execution/pi-profile.js"
import {
  assertExecutablePiRunnerProfile,
  isExecutablePiRunnerProfile,
  isLegacyPiRunnerProfile,
  isPiRunnerProfile,
  LegacyPiRuntimeUnavailableError,
  PI_1_8_0_PROFILE_DESCRIPTOR,
  PI_PROFILE_DESCRIPTORS,
} from "../live-execution/pi-profile-descriptor.js"
import { resolveLocalReference } from "../live-execution/references.js"
import { listPendingBaselineAnswerMetadata } from "../observations/pending-query.js"
import {
  readBaselineObservation,
  readBaselineObservationEvidence,
  saveBaselineObservation,
  savePendingBaselineAnswer,
} from "../observations/store.js"
import {
  acquireBaselineActivity,
  finalizeBaselineActivity,
  readBaselineActivityHistory,
  scanBaselineActivity,
} from "./baseline-activity-admission.js"
import type { BaselineInspectionOutput } from "./command-output.js"
import {
  type BaselineDiscoveryPlan,
  BaselineDiscoveryPlanAuthoringSchema,
  type BaselineDiscoveryPreparation,
  type BaselineDiscoveryResult,
  BaselineExecutionGrantSchema,
  type BaselineGrantConsumption,
  type BaselineProgressEvent,
  calculateBaselineGrantDigest,
  createBaselineDiscoveryPlan,
  sealBaselineGrantConsumption,
  sealBaselinePreparation,
  sealBaselineResult,
} from "./contracts.js"
import { BaselineDiscoveryError } from "./errors.js"
import {
  readBaselineCutAnswers,
  readBaselineRunner,
  type StoredBaselineReading,
} from "./runner-reading.js"
import { createBaselineDiscoveryStore } from "./store.js"
import { createBaselineVerifierControlStore } from "./verifier-control-store.js"

const METADATA_READ_BUDGET = 64 * 1024 * 1024

export async function prepareBaselineDiscovery(input: {
  projectRoot: string
  alias: string
  plan: unknown
  signal?: AbortSignal
  createExecutor?: typeof createLocalNativeExecutor
}): Promise<BaselineDiscoveryPreparation> {
  throwIfLocalExecutionCancelled(input.signal)
  const alias = LocalAliasSchema.parse(input.alias)
  const authoring = BaselineDiscoveryPlanAuthoringSchema.parse(input.plan)
  if (isLegacyPiRunnerProfile(authoring.runner.profile)) throw new LegacyPiRuntimeUnavailableError()
  if (authoring.retention_profile === "full_trace_private")
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_INPUT_INVALID")
  assertPiModelDeclaration(authoring.runner)
  await assertNativeAutomationAllowed(input.projectRoot)
  const approvedDraftDigest = await resolveApprovedDraft(
    input.projectRoot,
    authoring.approved_draft,
  )
  const approved = await loadApprovedEvalset(
    `${input.projectRoot}/goppi.project.json`,
    approvedDraftDigest,
  )
  const exploreCaseIds = approved.partition.explore_case_ids
  if (
    exploreCaseIds.length === 0 ||
    exploreCaseIds.length > 200 ||
    exploreCaseIds.length > authoring.rollout_budget.max_fresh_runner_attempts ||
    approved.evalset.cases.some(
      (evalCase) =>
        exploreCaseIds.includes(evalCase.case_id) &&
        (evalCase.verifier.outcome !== "binary" ||
          ((authoring.runner.profile === "claude_code_2_1_283_preview" ||
            authoring.runner.profile === "claude_code_2_1_341_native") &&
            evalCase.budget.max_cost_usd <= 0)),
    )
  )
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_INPUT_INVALID")
  const exploreCases = approved.evalset.cases.filter(({ case_id }) =>
    exploreCaseIds.includes(case_id),
  )
  assertCaseCostLimits(authoring.runner, exploreCases)
  assertCaseOutputLimits(authoring.runner, exploreCases)

  const dataIdentity =
    authoring.schema === "goppi.baseline_discovery_plan_authoring.v2"
      ? await readProjectDataIdentity(input.projectRoot)
      : undefined
  if (
    authoring.schema === "goppi.baseline_discovery_plan_authoring.v2" &&
    dataIdentity === undefined
  )
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_DATA_IDENTITY_REQUIRED")

  const budget = { remainingBytes: METADATA_READ_BUDGET }
  const key = await loadLocalIntegrityKey(input.projectRoot, { create: true, budget })
  const workspaceAuthority = await workspaceAuthorityDigest(input.projectRoot, key)
  const store = createBaselineDiscoveryStore({ projectRoot: input.projectRoot, alias, key, budget })
  const plan = createBaselineDiscoveryPlan({ authoring, approvedDraftDigest, integrityKey: key })
  const control = await readBaselineDiscoveryLifecycle({
    projectRoot: input.projectRoot,
    alias,
    key,
    budget,
    store,
  })
  const existingPlan = control.state === "empty" ? undefined : control.plan
  const existingPreparation = "preparation" in control ? control.preparation : undefined
  if (existingPlan !== undefined && existingPlan.content_digest !== plan.content_digest)
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_IDENTITY_CONFLICT")
  if (existingPreparation !== undefined) {
    if (existingPreparation.workspace_authority_digest !== workspaceAuthority)
      throw new BaselineDiscoveryError("BASELINE_DISCOVERY_AUTHORITY_INVALID")
    if (existingPreparation.schema === "goppi.baseline_discovery_preparation.v2")
      await rematerializeBaselineV2Cache(input.projectRoot, existingPreparation)
    return existingPreparation
  }
  await validateExecutables(plan)
  const verifiedBase = isExecutablePiRunnerProfile(plan.runner.profile)
    ? await verifyNativePiBaseIdentityForProfile(
        PI_1_8_0_PROFILE_DESCRIPTOR,
        plan.runner.profile_identity_digest,
      )
    : undefined
  try {
    await lstat(join(input.projectRoot, "harness"))
  } catch (cause) {
    if (!isMissing(cause)) throw cause
    await canonicalProjectRoot(input.projectRoot)
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_HARNESS_MISSING", { cause })
  }
  const inventory = await inventoryHarness(input.projectRoot, "harness")
  if (plan.schema === "goppi.baseline_discovery_plan.v2")
    return prepareBaselineDiscoveryV2({
      input,
      alias,
      plan,
      approved,
      approvedDraftDigest,
      exploreCaseIds,
      key,
      workspaceAuthority,
      store,
      inventory,
      verifiedBase,
      dataIdentity: requiredDataIdentity(dataIdentity),
    })
  const workspaceNamespace = calculateLengthPrefixedSha256([
    "goppi:baseline-discovery-workspace:v1",
    plan.content_digest,
    alias,
  ]).slice(7)
  const runRoot = await ensurePrivateProjectDirectory(
    input.projectRoot,
    `.goppi/workspaces/${workspaceNamespace}`,
  )
  const profiles = await buildProfiles(
    plan,
    inventory,
    approved.evalset.cases.filter((evalCase) => exploreCaseIds.includes(evalCase.case_id)),
    join(runRoot, "baseline"),
    verifiedBase,
  )
  const harness = await exportNativeBaselineSnapshot(runRoot, inventory, profileControls(profiles))
  await saveNativePiLogicalProfileMetadata({
    projectRoot: input.projectRoot,
    planDigest: plan.content_digest,
    harnessRoot: join(runRoot, "baseline"),
    snapshot: harness,
    profiles,
    cases: approved.evalset.cases,
  })
  const config = ProjectConfigSchema.parse(
    JSON.parse(await readProjectFile(input.projectRoot, ".goppi/config.json")),
  )
  const runId = calculateLengthPrefixedSha256([
    "goppi:baseline-discovery-run:v1",
    alias,
    plan.content_digest,
    approved.receipt.content_digest,
    approved.evalset.content_digest,
    approved.partition.assignment_digest,
    config.content_digest,
    harness.reference.source_digest,
    ...exploreCaseIds,
  ])
  const profilesRecord = Object.fromEntries(profiles)
  const inputBindingDigest = calculateLengthPrefixedSha256([
    "goppi:baseline-discovery-input-binding:v1",
    runId,
    plan.content_digest,
    approved.receipt.content_digest,
    approved.partition.assignment_digest,
    harness.reference.source_digest,
    workspaceAuthority,
    canonicalJson(profilesRecord),
  ])
  const preparation = sealBaselinePreparation(
    {
      schema: "goppi.baseline_discovery_preparation.v1",
      alias,
      plan_digest: plan.content_digest,
      run_id: runId,
      input_binding_digest: inputBindingDigest,
      approved: {
        draft_digest: approvedDraftDigest,
        evalset_digest: approved.evalset.content_digest,
        approval_receipt_digest: approved.receipt.content_digest,
        assignment_digest: approved.partition.assignment_digest,
        explore_case_ids: exploreCaseIds,
      },
      project_config_digest: config.content_digest,
      workspace_authority_digest: workspaceAuthority,
      workspace_namespace: workspaceNamespace,
      harness,
      profiles: profilesRecord,
      confirmation_case_access: false,
      paired_effect_available: false,
      model_contacted: false,
    },
    key,
  )
  if ((await workspaceAuthorityDigest(input.projectRoot, key)) !== workspaceAuthority)
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_AUTHORITY_INVALID")
  throwIfLocalExecutionCancelled(input.signal)
  await store.writePlan(plan)
  await store.writePreparation(preparation)
  return preparation
}

async function prepareBaselineDiscoveryV2(input: {
  input: {
    projectRoot: string
    signal?: AbortSignal
    createExecutor?: typeof createLocalNativeExecutor
  }
  alias: string
  plan: Extract<
    ReturnType<typeof createBaselineDiscoveryPlan>,
    { schema: "goppi.baseline_discovery_plan.v2" }
  >
  approved: Awaited<ReturnType<typeof loadApprovedEvalset>>
  approvedDraftDigest: string
  exploreCaseIds: readonly string[]
  key: Uint8Array
  workspaceAuthority: string
  store: ReturnType<typeof createBaselineDiscoveryStore>
  inventory: HarnessInventory
  verifiedBase: NativePiBaseIdentity | undefined
  dataIdentity: ProjectDataIdentity
}): Promise<BaselineDiscoveryPreparation> {
  const cases = input.approved.evalset.cases.filter((item) =>
    input.exploreCaseIds.includes(item.case_id),
  )
  let claudeSystemPrompt: ReturnType<typeof createClaudePreviewSystemPromptControl> | undefined
  let controls: readonly GeneratedHarnessControl[]
  try {
    if (
      input.plan.runner.profile === "claude_code_2_1_283_preview" ||
      input.plan.runner.profile === "claude_code_2_1_341_native"
    ) {
      claudeSystemPrompt = createClaudePreviewSystemPromptControl(input.inventory)
      controls = [claudeSystemPrompt.control]
    } else {
      assertExecutablePiRunnerProfile(input.plan.runner.profile)
      controls = createPiControls(input.plan.runner, cases)
    }
  } catch (cause) {
    if (cause instanceof TypeError)
      throw new BaselineDiscoveryError("BASELINE_DISCOVERY_INPUT_INVALID", { cause })
    throw cause
  }
  const material = buildNativeSnapshotMaterial({
    sourceFiles: input.inventory.files,
    manifest: input.inventory.manifest,
    generatedControls: controls,
  })
  const captured = await captureNativeWorkspaceGraphV2({
    projectRoot: input.input.projectRoot,
    dataIdentity: input.dataIdentity,
    material,
  })
  const closure = await readNativeWorkspaceGraphV2({
    projectRoot: input.input.projectRoot,
    graphDigest: captured.graph.graph_digest,
    bindingDigest: captured.binding.content_digest,
    expectedDataIdentityDigest: input.dataIdentity.content_digest,
  })
  const cache = await materializeNativeWorkspaceCacheV2({
    projectRoot: input.input.projectRoot,
    graph: closure.graph,
    binding: closure.binding,
    blobs: closure.blobs,
  })
  const harness = {
    reference: cache.bind,
    harness_version: material.harness_version,
    manifest: material.manifest,
    files: input.inventory.files.map(({ path, digest, bytes }) => ({ path, digest, bytes })),
  } as const
  const profiles = await buildProfiles(
    input.plan,
    input.inventory,
    cases,
    cache.sourcePath,
    input.verifiedBase,
  )
  if (
    isExecutablePiRunnerProfile(input.plan.runner.profile) &&
    canonicalJson(sortedControls(profileControls(profiles))) !==
      canonicalJson(sortedControls(controls))
  )
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_IDENTITY_CONFLICT")
  if (isExecutablePiRunnerProfile(input.plan.runner.profile))
    await saveNativePiLogicalProfileMetadata({
      projectRoot: input.input.projectRoot,
      planDigest: input.plan.content_digest,
      harnessRoot: cache.sourcePath,
      snapshot: harness,
      profiles,
      cases: input.approved.evalset.cases,
    })
  const config = ProjectConfigSchema.parse(
    JSON.parse(await readProjectFile(input.input.projectRoot, ".goppi/config.json")),
  )
  const runId = calculateLengthPrefixedSha256([
    "goppi:baseline-discovery-run:v2",
    input.alias,
    input.plan.content_digest,
    input.approved.receipt.content_digest,
    input.approved.evalset.content_digest,
    input.approved.partition.assignment_digest,
    config.content_digest,
    canonicalJson(cache.bind),
    ...input.exploreCaseIds,
  ])
  const claudeVersionPreflight =
    input.plan.runner.profile === "claude_code_2_1_283_preview"
      ? await verifyClaudePreviewVersion({
          projectRoot: input.input.projectRoot,
          planDigest: input.plan.content_digest,
          runner: input.plan.runner,
          harness,
          resources: input.plan.resources,
          createExecutor: input.input.createExecutor ?? createLocalNativeExecutor,
          ...(input.input.signal === undefined ? {} : { signal: input.input.signal }),
        })
      : undefined
  if (input.plan.runner.profile === "claude_code_2_1_341_native")
    await verifyClaudeAccountPreflight(input.plan.runner, input.input.signal)
  const profilesRecord = Object.fromEntries(profiles)
  const runnerMaterial =
    input.plan.runner.profile === "claude_code_2_1_283_preview"
      ? {
          profile: input.plan.runner.profile,
          material: claudePreviewProfileMaterial({
            runner: input.plan.runner,
            systemPromptControl: requiredClaudeSystemPrompt(claudeSystemPrompt).descriptor,
            versionPreflight: requiredClaudeVersionPreflight(claudeVersionPreflight),
          }),
        }
      : input.plan.runner.profile === "claude_code_2_1_341_native"
        ? {
            profile: input.plan.runner.profile,
            material: claudeAccountProfileMaterial(
              input.plan.runner,
              requiredClaudeSystemPrompt(claudeSystemPrompt).descriptor,
            ),
          }
        : { profile: input.plan.runner.profile, profiles: profilesRecord }
  const inputBindingDigest = calculateLengthPrefixedSha256([
    "goppi:baseline-discovery-input-binding:v2",
    runId,
    input.plan.content_digest,
    input.approved.receipt.content_digest,
    input.approved.partition.assignment_digest,
    config.content_digest,
    input.workspaceAuthority,
    canonicalJson(cache.bind),
    canonicalJson(runnerMaterial),
  ])
  const preparation = sealBaselinePreparation(
    {
      schema: "goppi.baseline_discovery_preparation.v2",
      alias: input.alias,
      plan_digest: input.plan.content_digest,
      run_id: runId,
      input_binding_digest: inputBindingDigest,
      approved: {
        draft_digest: input.approvedDraftDigest,
        evalset_digest: input.approved.evalset.content_digest,
        approval_receipt_digest: input.approved.receipt.content_digest,
        assignment_digest: input.approved.partition.assignment_digest,
        explore_case_ids: input.exploreCaseIds,
      },
      project_config_digest: config.content_digest,
      workspace_authority_digest: input.workspaceAuthority,
      harness,
      runner_material: runnerMaterial,
      confirmation_case_access: false,
      paired_effect_available: false,
      model_contacted: false,
    },
    input.key,
  )
  if (
    (await workspaceAuthorityDigest(input.input.projectRoot, input.key)) !==
    input.workspaceAuthority
  )
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_AUTHORITY_INVALID")
  throwIfLocalExecutionCancelled(input.input.signal)
  await input.store.writePlan(input.plan)
  await input.store.writePreparation(preparation)
  return preparation
}

async function rematerializeBaselineV2Cache(
  projectRoot: string,
  preparation: Extract<
    BaselineDiscoveryPreparation,
    { schema: "goppi.baseline_discovery_preparation.v2" }
  >,
) {
  const reference = preparation.harness.reference
  const closure = await readNativeWorkspaceGraphV2({
    projectRoot,
    graphDigest: reference.graph_digest,
    bindingDigest: reference.materialization_binding_digest,
    expectedDataIdentityDigest: reference.data_identity_digest,
  })
  const cache = await materializeNativeWorkspaceCacheV2({
    projectRoot,
    graph: closure.graph,
    binding: closure.binding,
    blobs: closure.blobs,
  })
  if (canonicalJson(cache.bind) !== canonicalJson(reference))
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_IDENTITY_CONFLICT")
}

export async function executeBaselineDiscovery(input: {
  projectRoot: string
  alias: string
  authorization: unknown
  environment?: Readonly<Record<string, string | undefined>>
  signal?: AbortSignal
  now?: Date
  createExecutor?: typeof createLocalNativeExecutor
  resolvePrivateEnvironment?: (
    credentialEnvName: string,
  ) => Promise<Readonly<Record<string, string>>>
  resolveClaudeCredential?: (
    runner: ClaudePreviewRunner,
  ) => Promise<Readonly<{ ANTHROPIC_API_KEY: string }>>
  onProgress?: (event: BaselineProgressEvent) => void
}): Promise<BaselineDiscoveryResult> {
  throwIfLocalExecutionCancelled(input.signal)
  const alias = LocalAliasSchema.parse(input.alias)
  await assertNativeAutomationAllowed(input.projectRoot)
  const budget = { remainingBytes: METADATA_READ_BUDGET }
  const key = await loadLocalIntegrityKey(input.projectRoot, { create: false, budget })
  const store = createBaselineDiscoveryStore({ projectRoot: input.projectRoot, alias, key, budget })
  const control = await readBaselineDiscoveryLifecycle({
    projectRoot: input.projectRoot,
    alias,
    key,
    budget,
    store,
  })
  if (control.state === "empty" || control.state === "plan_only")
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_NOT_PREPARED")
  if (control.result !== undefined) {
    await validateResultObservations(input.projectRoot, control.result)
    return control.result
  }
  if (isLegacyPiRunnerProfile(control.plan.runner.profile))
    throw new LegacyPiRuntimeUnavailableError()
  if (control.consumption !== undefined)
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ALREADY_CONSUMED")
  assertPiModelDeclaration(control.plan.runner)

  const { plan, preparation } = control

  const grant = BaselineExecutionGrantSchema.parse(input.authorization)
  const now = input.now ?? new Date()
  if (
    grant.run_alias !== alias ||
    grant.input_binding_digest !== preparation.input_binding_digest ||
    Date.parse(grant.authorized_at) > Date.parse(grant.expires_at) ||
    now.getTime() < Date.parse(grant.authorized_at) ||
    now.getTime() > Date.parse(grant.expires_at) ||
    grant.max_fresh_runner_attempts > plan.rollout_budget.max_fresh_runner_attempts ||
    grant.max_reported_cost_usd > plan.rollout_budget.max_reported_cost_usd
  )
    throw new BaselineDiscoveryError(
      now.getTime() > Date.parse(grant.expires_at)
        ? "BASELINE_DISCOVERY_AUTHORIZATION_EXPIRED"
        : "BASELINE_DISCOVERY_AUTHORIZATION_INVALID",
    )
  const expectedAuthority = await workspaceAuthorityDigest(input.projectRoot, key)
  if (preparation.workspace_authority_digest !== expectedAuthority)
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_AUTHORIZATION_INVALID")

  // Validate every local prerequisite before consuming the one-use grant. Credential values are
  // held only in memory; all process dispatch remains strictly after the durable claim below.
  await assertNativeRunPlaces(input.projectRoot)
  await validateExecutables(plan)
  if (isExecutablePiRunnerProfile(plan.runner.profile))
    await verifyNativePiBaseIdentityForProfile(
      PI_1_8_0_PROFILE_DESCRIPTOR,
      plan.runner.profile_identity_digest,
    )
  if (plan.runner.profile === "claude_code_2_1_341_native")
    await verifyClaudeAccountPreflight(plan.runner, input.signal)
  const approved = await loadApprovedEvalset(
    `${input.projectRoot}/goppi.project.json`,
    preparation.approved.draft_digest,
  )
  assertApprovedBinding(preparation, approved)
  const privateCases = await loadFrozenLocalExploreCases(input.projectRoot, approved, {
    maxBytes: 8 * 1024 * 1024,
    readBudget: { remainingBytes: 8 * 1024 * 1024 },
  })
  if (
    canonicalJson(privateCases.map((value) => value.case_id)) !==
    canonicalJson(preparation.approved.explore_case_ids)
  )
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_IDENTITY_CONFLICT")
  const harness = preparation.harness
  const validatedHarness = await validateBaselineHarness(input.projectRoot, preparation)
  if ("pi_resources" in plan.runner)
    await assertHarnessImportsInside([validatedHarness.sourcePath], {
      kind: "pi_extensions",
      paths: plan.runner.pi_resources.extension_entrypoints,
    })
  else if (plan.runner.profile === "deterministic_node_conformance")
    await assertHarnessImportsInside([validatedHarness.sourcePath], { kind: "conformance" })
  await assertVerifierImportsInside(input.projectRoot, plan.verifier, [
    harness.reference.source_leaf_relative,
  ])
  if (
    preparation.schema === "goppi.baseline_discovery_preparation.v2" &&
    preparation.runner_material.profile === "claude_code_2_1_283_preview"
  ) {
    const control = preparation.runner_material.material.system_prompt_control
    const stored = validatedHarness.manifest.generated_controls.find(
      (entry) => entry.path === control.path,
    )
    if (
      stored === undefined ||
      stored.digest !== control.digest ||
      stored.bytes !== control.bytes ||
      canonicalJson(
        preparation.runner_material.material.version_preflight.request.harness_snapshot,
      ) !== canonicalJson(harness.reference)
    )
      throw new BaselineDiscoveryError("BASELINE_DISCOVERY_IDENTITY_CONFLICT")
  }
  if (
    preparation.schema === "goppi.baseline_discovery_preparation.v2" &&
    preparation.runner_material.profile === "claude_code_2_1_341_native"
  ) {
    const control = preparation.runner_material.material.system_prompt_control
    const stored = validatedHarness.manifest.generated_controls.find(
      (entry) => entry.path === control.path,
    )
    if (stored === undefined || stored.digest !== control.digest || stored.bytes !== control.bytes)
      throw new BaselineDiscoveryError("BASELINE_DISCOVERY_IDENTITY_CONFLICT")
  }
  assertCompatibleBaselineRunner(plan.runner)
  let activity: Awaited<ReturnType<typeof acquireBaselineActivity>>
  try {
    activity = await acquireBaselineActivity({
      projectRoot: input.projectRoot,
      alias,
      key,
      budget,
      preparationDigest: preparation.content_digest,
      inputBindingDigest: preparation.input_binding_digest,
      operation: "execute_baseline",
    })
  } catch (cause) {
    if (cause instanceof BaselineDiscoveryError && cause.code === "BASELINE_DISCOVERY_BUSY") {
      const activeAtBusy = await scanBaselineActivity({
        projectRoot: input.projectRoot,
        alias,
        key,
        budget,
        preparationDigest: preparation.content_digest,
        inputBindingDigest: preparation.input_binding_digest,
      })
      // A verifier lease cannot consume this baseline grant. The authenticated scan only
      // establishes why this acquisition was busy; it neither releases nor predicts the lease.
      if (activeAtBusy.active?.operation === "check_verifier") throw cause
      for (let poll = 0; poll < 100; poll += 1) {
        if ((await store.readConsumption()) !== undefined)
          throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ALREADY_CONSUMED")
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      const scan = await scanBaselineActivity({
        projectRoot: input.projectRoot,
        alias,
        key,
        budget,
        preparationDigest: preparation.content_digest,
        inputBindingDigest: preparation.input_binding_digest,
      })
      if (
        scan.active?.operation === "execute_baseline" &&
        scan.activeOwnerStatus === "same_host_not_live" &&
        (await store.readConsumption()) === undefined &&
        (await store.readResult()) === undefined
      ) {
        await finalizeBaselineActivity({
          projectRoot: input.projectRoot,
          alias,
          key,
          budget,
          reservation: scan.active,
          basis: "automatic_quiescent",
          closureDigest: calculateLengthPrefixedSha256([
            "goppi:baseline-execute-dead-preconsumption-release:v1",
            preparation.content_digest,
            scan.active.content_digest,
          ]),
        })
        activity = await acquireBaselineActivity({
          projectRoot: input.projectRoot,
          alias,
          key,
          budget,
          preparationDigest: preparation.content_digest,
          inputBindingDigest: preparation.input_binding_digest,
          operation: "execute_baseline",
        })
      } else {
        throw cause
      }
    } else {
      throw cause
    }
  }
  const resolveCredential = async (credentialEnvName: string) =>
    input.resolvePrivateEnvironment === undefined
      ? resolveLocalProviderCredential({
          projectRoot: input.projectRoot,
          environment: input.environment ?? {},
          credentialEnvName,
        })
      : normalizeLocalProviderCredential(
          await input.resolvePrivateEnvironment(credentialEnvName),
          credentialEnvName,
        )
  let resolvedPrivateEnvironment: Readonly<Record<string, string>> | undefined
  let consumption: ReturnType<typeof sealBaselineGrantConsumption> | undefined
  try {
    const [racedConsumption, racedResult] = await Promise.all([
      store.readConsumption(),
      store.readResult(),
    ])
    if (racedConsumption !== undefined || racedResult !== undefined)
      throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ALREADY_CONSUMED")
    if (plan.runner.profile === PI_1_8_0_PROFILE_DESCRIPTOR.runnerProfile) {
      resolvedPrivateEnvironment = await resolveCredential(
        plan.runner.credential_environment_names[0],
      )
    } else if (plan.runner.profile === "claude_code_2_1_283_preview") {
      if (
        plan.runner.credential_binding.resolver_id !== CLAUDE_PREVIEW_CREDENTIAL_RESOLVER ||
        input.resolveClaudeCredential === undefined
      )
        throw new BaselineDiscoveryError("BASELINE_DISCOVERY_CREDENTIAL_INVALID")
      resolvedPrivateEnvironment = await input.resolveClaudeCredential(plan.runner)
    } else if (plan.runner.profile === "claude_code_2_1_341_native") {
      resolvedPrivateEnvironment = await resolveClaudeApiKey(plan.runner, resolveCredential)
    }
    consumption = sealBaselineGrantConsumption(
      {
        schema: "goppi.baseline_execution_grant_consumption.v1",
        alias,
        authorization_id: grant.authorization_id,
        authorization_digest: calculateBaselineGrantDigest(grant),
        input_binding_digest: grant.input_binding_digest,
        consumed_at: now.toISOString(),
        status: "consumed_before_dispatch",
      },
      key,
    )
    // This immutable no-replace write is the dispatch boundary. After it succeeds, an absent
    // result is outcome-unknown and this alias is never automatically retried.
    if ((await store.claimConsumption(consumption)) === "existing") {
      const [claimed, completed] = await Promise.all([store.readConsumption(), store.readResult()])
      if (completed !== undefined) {
        if (claimed === undefined)
          throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ARTIFACT_INVALID")
        assertStoredBindings(alias, plan, preparation, claimed, completed)
        await validateResultObservations(input.projectRoot, completed)
        await activity.release({
          basis: "owner_completed",
          closureDigest: completed.content_digest,
        })
        return completed
      }
      throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ALREADY_CONSUMED")
    }
    await activity.release({ basis: "owner_completed", closureDigest: consumption.content_digest })
  } catch (cause) {
    if (consumption === undefined)
      await activity.release({
        basis: "automatic_quiescent",
        closureDigest: calculateLengthPrefixedSha256([
          "goppi:baseline-execute-preconsumption-release:v1",
          preparation.content_digest,
          calculateBaselineGrantDigest(grant),
        ]),
      })
    if (cause instanceof ClaudePreviewCredentialError)
      throw new BaselineDiscoveryError("BASELINE_DISCOVERY_CREDENTIAL_INVALID")
    throw cause
  }
  if (consumption === undefined)
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ARTIFACT_INVALID")
  throwIfLocalExecutionCancelled(input.signal)
  const ledger: LocalRolloutBudgetLedger = {
    attempts: 0,
    attemptIds: new Set(),
    piReportedCostUsd: 0,
    usageKnownAttemptIds: new Set(),
    costUnknown: false,
    pendingTransportOutage: undefined,
    consecutiveTransportFailures: 0,
    transportFailures: 0,
    transportWaitedSeconds: 0,
  }
  const processFacts: ArmProcessFact<
    "baseline",
    0,
    AnyNativeProcessRequest,
    NativeProcessReceipt
  >[] = []
  const observationRefs: { observation_id: string; manifest_digest: string }[] = []
  const persistedCaseIds = new Set<string>()
  const settledAnswers = new Map<string, ArmSettledAnswerFact<"baseline", 0>>()
  const privateEnvironment =
    resolvedPrivateEnvironment === undefined ? undefined : async () => resolvedPrivateEnvironment
  const piProfilesByCaseId =
    preparation.schema === "goppi.baseline_discovery_preparation.v1"
      ? new Map(Object.entries(preparation.profiles))
      : preparation.runner_material.profile === "pi_0_84_4" ||
          preparation.runner_material.profile === "pi_1_3_0" ||
          preparation.runner_material.profile === "pi_1_8_0"
        ? new Map(Object.entries(preparation.runner_material.profiles))
        : undefined
  const result = await executeLocalArm({
    projectRoot: input.projectRoot,
    approved,
    privateCases,
    backend: "native",
    runner: plan.runner,
    verifier: plan.verifier,
    resources: plan.resources,
    harness,
    execute: observeBaselineExecutor({
      delegate: (input.createExecutor ?? createLocalNativeExecutor)({
        projectRoot: input.projectRoot,
        snapshotValidator: validateAnyNativeHarnessSnapshot,
      }),
      alias,
      runId: preparation.run_id,
      preparationSchema: preparation.schema,
      caseIds: privateCases.map((value) => value.case_id),
      settledCount: () => settledAnswers.size,
      onProgress: input.onProgress,
    }),
    arm: "baseline",
    armPosition: 0,
    identity: {
      evidenceRunId: preparation.run_id,
      progressRunId: preparation.run_id,
      logicalStage: "held_in",
      projectConfigDigest: preparation.project_config_digest,
      harness: { harnessVersion: harness.harness_version, manifest: harness.manifest },
      attemptId: (caseId, operation) =>
        baselineAttemptId(preparation.run_id, caseId, operation, preparation.schema),
    },
    verifierVariantIds: ["baseline", "candidate"],
    budget: {
      maxRunnerAttempts: grant.max_fresh_runner_attempts,
      maxCostUsd: grant.max_reported_cost_usd,
    },
    budgetLedger: ledger,
    // A run that stops early can still grade the sessions that finished. No session starts for it.
    gradeFinishedOnStop: true,
    ...(piProfilesByCaseId === undefined ? {} : { piProfilesByCaseId }),
    ...(preparation.schema === "goppi.baseline_discovery_preparation.v2" &&
    preparation.runner_material.profile === "claude_code_2_1_283_preview"
      ? { claudeProfile: preparation.runner_material.material }
      : {}),
    ...(preparation.schema === "goppi.baseline_discovery_preparation.v2" &&
    preparation.runner_material.profile === "claude_code_2_1_341_native"
      ? { claudePromptControl: preparation.runner_material.material.system_prompt_control }
      : {}),
    ...(privateEnvironment === undefined ? {} : { privateEnvironment }),
    recordObservation: (fact) => {
      processFacts.push(fact)
    },
    recordSettledAnswer: async (fact) => {
      const runner = processFacts.find((value) => value.receipt.attempt_id === fact.runnerAttemptId)
      if (runner === undefined)
        throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ARTIFACT_INVALID")
      await savePendingBaselineAnswer(input.projectRoot, {
        identity: {
          case_id: fact.caseId,
          repeat_index: 0,
          attempt_id: fact.runnerAttemptId,
          evalset_digest: preparation.approved.evalset_digest,
          input_digest: runner.receipt.request_digest,
          verifier_digest: fact.verifierDigest,
        },
        retention_profile: plan.retention_profile,
        answer: fact.answer,
        runner_receipt: runnerArtifact(runner),
      })
      settledAnswers.set(fact.caseId, fact)
    },
    recordParsedOutcome: async (fact) => {
      const runner = processFacts.find(
        (value) => value.caseId === fact.caseId && value.operation === "runner",
      )
      const verifier = processFacts.find(
        (value) => value.receipt.attempt_id === fact.verifierAttemptId,
      )
      if (runner === undefined || verifier === undefined)
        throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ARTIFACT_INVALID")
      const manifest = await saveBaselineObservation(input.projectRoot, {
        identity: {
          case_id: fact.caseId,
          repeat_index: 0,
          attempt_id: runner.receipt.attempt_id,
          evalset_digest: preparation.approved.evalset_digest,
          input_digest: runner.receipt.request_digest,
          verifier_digest: fact.expectedPublicIdentity.verifier.verifierDigest,
        },
        retention_profile: plan.retention_profile,
        answer: fact.answer,
        receipt: { ...runnerArtifact(runner), verifier: verifier.receipt },
        verifier_result: fact.outcome,
      })
      observationRefs.push({
        observation_id: manifest.observation_id,
        manifest_digest: manifest.content_digest,
      })
      persistedCaseIds.add(fact.caseId)
    },
    ...(input.onProgress === undefined
      ? {}
      : { onProgress: forwardBaselineTransportWait(alias, input.onProgress) }),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  })
  // The run has stopped: a signal or a grader error from here on ends the grading only, and the
  // partial result below is stored.
  if (result.kind === "stopped" && result.gradeFinished !== undefined) {
    emitBaselineProgress(input.onProgress, {
      phase: "grading_started",
      alias,
      finished_cases: settledAnswers.size,
      planned_cases: privateCases.length,
      stop_cause: result.cause,
    })
  }
  const graded = result.kind === "stopped" ? await result.gradeFinished?.() : undefined
  const outcomes =
    result.kind === "completed"
      ? result.bundle.outcomes
      : (graded?.outcomes ?? result.partialOutcomes)
  for (const fact of settledAnswers.values()) {
    if (persistedCaseIds.has(fact.caseId)) continue
    const runner = processFacts.find((value) => value.receipt.attempt_id === fact.runnerAttemptId)
    if (runner === undefined)
      throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ARTIFACT_INVALID")
    const outcome = outcomes.find((value) => value.case_id === fact.caseId)
    const endpointFailure = outcome !== undefined && isEndpointFailureOutcome(outcome)
    const manifest = await saveBaselineObservation(input.projectRoot, {
      identity: {
        case_id: fact.caseId,
        repeat_index: 0,
        attempt_id: fact.runnerAttemptId,
        evalset_digest: preparation.approved.evalset_digest,
        input_digest: runner.receipt.request_digest,
        verifier_digest: fact.verifierDigest,
      },
      retention_profile: plan.retention_profile,
      answer: fact.answer,
      receipt: runnerArtifact(runner),
      verifier_result: {
        ...(endpointFailure
          ? { outcome, verifier_executed: false, scored_as: false }
          : {
              status: "missing",
              reason:
                outcome === undefined
                  ? "paired_arm_stopped_before_parsed_verifier_outcome"
                  : outcome.outcome,
              verifier_execution: "not_observed",
            }),
      },
    })
    observationRefs.push({
      observation_id: manifest.observation_id,
      manifest_digest: manifest.content_digest,
    })
    persistedCaseIds.add(fact.caseId)
  }
  for (const outcome of outcomes) {
    if (!isEndpointFailureOutcome(outcome) || persistedCaseIds.has(outcome.case_id)) continue
    const runner = processFacts.find(
      (value) => value.caseId === outcome.case_id && value.operation === "runner",
    )
    if (runner === undefined)
      throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ARTIFACT_INVALID")
    const manifest = await saveBaselineObservation(input.projectRoot, {
      identity: {
        case_id: outcome.case_id,
        repeat_index: 0,
        attempt_id: runner.receipt.attempt_id,
        evalset_digest: preparation.approved.evalset_digest,
        input_digest: runner.receipt.request_digest,
        verifier_digest: outcome.verifier.verifier_digest,
      },
      retention_profile: plan.retention_profile,
      answer: {
        status: "unavailable",
        reason:
          outcome.outcome.kind === "unknown" || outcome.outcome.kind === "indeterminate"
            ? outcome.outcome.reason
            : "observed_false",
        ...((outcome.outcome.kind === "unknown" || outcome.outcome.kind === "indeterminate") &&
        outcome.outcome.detail !== undefined
          ? { detail: outcome.outcome.detail }
          : {}),
      },
      receipt: runnerArtifact(runner),
      verifier_result: {
        outcome,
        verifier_executed: false,
        scored_as: false,
      },
    })
    observationRefs.push({
      observation_id: manifest.observation_id,
      manifest_digest: manifest.content_digest,
    })
    persistedCaseIds.add(outcome.case_id)
  }
  const { observedTrue, observedFalse, observedCases } = summarizeBaselineOutcomes(outcomes)
  const pi =
    plan.runner.profile === PI_1_8_0_PROFILE_DESCRIPTOR.runnerProfile ? plan.runner : undefined
  const complete =
    result.kind === "completed" && observedCases === preparation.approved.explore_case_ids.length
  const commonResult = {
    alias,
    run_id: preparation.run_id,
    plan_digest: plan.content_digest,
    preparation_digest: preparation.content_digest,
    grant_consumption_digest: consumption.content_digest,
    status: complete ? "complete" : "partial",
    terminal_reason: complete ? "completed" : result.kind === "stopped" ? result.reason : "partial",
    planned_cases: preparation.approved.explore_case_ids.length,
    observed_cases: observedCases,
    observed_true: observedTrue,
    observed_false: observedFalse,
    missing: preparation.approved.explore_case_ids.length - observedCases,
    ...(result.kind === "stopped"
      ? {
          stop: {
            cause: result.cause,
            ...(graded?.endedBy === undefined ? {} : { grading_ended_by: graded.endedBy }),
          },
        }
      : {}),
    fresh_runner_attempts_started: ledger.attempts,
    cost_is_lower_bound:
      ledger.costUnknown ||
      processFacts.some(
        (fact) =>
          fact.unknownCost !== undefined ||
          fact.runnerUnknownCost !== undefined ||
          fact.providerOutage !== undefined ||
          (pi !== undefined &&
            fact.operation === "runner" &&
            mayHideUsage({
              terminationReason: fact.receipt.termination_reason,
              exitCode: fact.receipt.exit_code,
            })),
      ),
    ...(result.kind === "completed" ? { baseline_evidence: result.bundle } : {}),
    observation_refs: observationRefs,
    confirmation_case_access: false,
    paired_effect_available: false,
  } as const
  const runnerReports = processFacts.flatMap((fact) =>
    fact.runnerReport === undefined ? [] : [{ case_id: fact.caseId, ...fact.runnerReport }],
  )
  const costSource =
    processFacts.find((fact) => fact.usage?.cost_source !== undefined)?.usage?.cost_source ??
    (pi === undefined ? null : partialCostSource(pi, ledger.piReportedCostUsd))
  const thinkingLevel = pi === undefined ? undefined : sentThinkingLevel(pi)
  const providerErrors = countProviderErrors(
    processFacts.flatMap(
      (fact) =>
        fact.providerOutage?.providerError ??
        (fact.unknownCost?.kind === "transport_error"
          ? fact.unknownCost.provider_error
          : (fact.runnerUnknownCost?.provider_error ?? [])),
    ),
  )
  const responseModel = baselineResponseModel(plan.runner, processFacts)
  const selectedModel =
    pi === undefined ? undefined : baselineSelectedModelForFacts(pi, processFacts)
  const imageDelivery = countImageDelivery(
    processFacts.map((fact) => ({ image_delivery: fact.imageDelivery })),
  )
  const stored = sealBaselineResult(
    plan.schema === "goppi.baseline_discovery_plan.v1"
      ? {
          schema: "goppi.baseline_discovery_result.v1",
          ...commonResult,
          pi_reported_cost_usd: ledger.piReportedCostUsd,
        }
      : {
          schema: "goppi.baseline_discovery_result.v2",
          ...commonResult,
          runner_profile: plan.runner.profile,
          support_scope:
            plan.runner.profile === "claude_code_2_1_283_preview"
              ? "preview_protocol"
              : plan.runner.profile === "claude_code_2_1_341_native"
                ? "native_claude"
                : "existing_pi",
          runner_reported_cost_usd:
            pi !== undefined && commonResult.cost_is_lower_bound && ledger.piReportedCostUsd === 0
              ? null
              : ledger.piReportedCostUsd,
          provider_authentication_verified: false,
          provider_billing_verified: false,
          ...(runnerReports.length === 0 ? {} : { runner_reports: runnerReports }),
          ...(costSource === null ? {} : { cost_source: costSource }),
          ...(thinkingLevel === undefined ? {} : { thinking_level_sent: thinkingLevel }),
          ...(pi === undefined
            ? {}
            : {
                cut_answers: countCutAnswers(
                  processFacts.map((fact) => ({ answer_stop: fact.answerStop })),
                  commonResult.planned_cases,
                ),
              }),
          ...(providerErrors === undefined ? {} : { provider_errors: providerErrors }),
          ...(imageDelivery === undefined ? {} : { image_delivery: imageDelivery }),
          ...(responseModel === undefined ? {} : { response_model: responseModel }),
          ...(selectedModel === undefined ? {} : { selected_model: selectedModel }),
        },
    key,
  )
  await store.writeResult(stored)
  return stored
}

function assertCompatibleBaselineRunner(
  runner: Readonly<{ profile: string; provider?: string | undefined }>,
): void {
  if (
    runner.profile === "claude_code_2_1_283_preview" ||
    (runner.profile === PI_1_8_0_PROFILE_DESCRIPTOR.runnerProfile &&
      runner.provider !== OPENAI_COMPATIBLE_PROVIDER)
  )
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_INPUT_INVALID")
}

async function verifyClaudePreviewVersion(input: {
  projectRoot: string
  planDigest: string
  runner: ClaudePreviewRunner
  harness: Extract<
    BaselineDiscoveryPreparation,
    { schema: "goppi.baseline_discovery_preparation.v2" }
  >["harness"]
  resources: Readonly<{
    workload_timeout_ms: number
    termination_grace_ms: number
    stdout_bytes: number
    stderr_bytes: number
  }>
  createExecutor: typeof createLocalNativeExecutor
  signal?: AbortSignal
}) {
  const request = NativeProcessRequestV2Schema.parse({
    schema: "goppi.native_process_request.v2",
    attempt_id: calculateLengthPrefixedSha256([
      "goppi:baseline-discovery-claude-version-preflight:v2",
      input.planDigest,
      input.runner.profile_identity_digest,
      canonicalJson(input.harness.reference),
    ]).slice(7),
    operation: "conformance",
    profile_identity_digest: input.runner.profile_identity_digest,
    executable: input.runner.executable,
    argv: ["--bare", "--version"],
    harness_snapshot: input.harness.reference,
    working_directory_relative: ".",
    stdin: { content: "", max_bytes: 1 },
    environment: claudePreviewPreflightEnvironment(),
    private_environment_names: [],
    limits: input.resources,
  })
  const executor = input.createExecutor({
    projectRoot: input.projectRoot,
    snapshotValidator: validateAnyNativeHarnessSnapshot,
  })
  const executed = await executeOrRecover(
    { backend: "native", request, executor },
    input.signal === undefined ? undefined : { signal: input.signal },
    input.signal,
  )
  if (executed.kind === "unavailable")
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_INPUT_INVALID")
  if (
    executed.kind === "observed" &&
    (executed.process.kind !== "completed" ||
      executed.process.exitCode !== 0 ||
      executed.output.stdout.exactText() !== CLAUDE_CODE_EXPECTED_VERSION_OUTPUT ||
      executed.output.stderr.byteLength !== 0)
  )
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_INPUT_INVALID")
  throwIfLocalExecutionCancelled(input.signal)
  const receipt = NativeProcessReceiptSchema.parse(executed.receipt)
  return {
    schema: "goppi.native_claude_preview_version_preflight.v1" as const,
    expected_output: CLAUDE_CODE_EXPECTED_VERSION_OUTPUT,
    request,
    receipt,
    credential_loaded: false as const,
    model_contacted: false as const,
  }
}

function requiredClaudeSystemPrompt<T>(value: T | undefined): T {
  if (value === undefined) throw new BaselineDiscoveryError("BASELINE_DISCOVERY_INPUT_INVALID")
  return value
}

function requiredClaudeVersionPreflight<T>(value: T | undefined): T {
  if (value === undefined) throw new BaselineDiscoveryError("BASELINE_DISCOVERY_INPUT_INVALID")
  return value
}

export function summarizeBaselineOutcomes(
  outcomes: readonly ExternalVerifierOutcome[],
): Readonly<{ observedTrue: number; observedFalse: number; observedCases: number }> {
  const observedTrue = outcomes.filter(
    (value) => value.outcome.kind === "binary" && value.outcome.value,
  ).length
  const observedFalse = outcomes.filter((value) => isEndpointFailureOutcome(value)).length
  return { observedTrue, observedFalse, observedCases: observedTrue + observedFalse }
}

function isEndpointFailureOutcome(outcome: ExternalVerifierOutcome): boolean {
  if (outcome.outcome.kind === "binary") return !outcome.outcome.value
  if (outcome.outcome.kind === "scalar") return false
  return plannedDisposition(outcome.outcome, outcome.trace_digest).kind === "endpoint_failure"
}

/** The model names of a baseline run, from the last answered attempt of each case. */
function baselineResponseModel(
  runner: Readonly<{ profile: string; model?: string }>,
  facts: readonly ArmProcessFact<"baseline", 0, AnyNativeProcessRequest, NativeProcessReceipt>[],
): BaselineResponseModel | undefined {
  const answered = lastAnsweredAttempts(
    facts.map((fact) => ({
      stage: "held_in" as const,
      variant: "baseline" as const,
      case_id: fact.caseId,
      operation: fact.operation,
      receipt: fact.receipt,
      usage: fact.usage,
      unknown_cost: fact.unknownCost,
      response_model: fact.responseModel,
    })),
  )
  const arm = responseModelArm(answered.map(({ response_model }) => response_model))
  return arm === null || runner.model === undefined
    ? undefined
    : { requested: runner.model, ...arm }
}

/** The models that the harness selected in a Pi baseline run. */
function baselineSelectedModelForFacts(
  runner: PiModelRunner & Readonly<{ model: string }>,
  facts: readonly ArmProcessFact<"baseline", 0, AnyNativeProcessRequest, NativeProcessReceipt>[],
): BaselineSelectedModel | undefined {
  const runners = facts.filter((fact) => fact.operation === "runner")
  const recorded = runners.filter(
    (fact) =>
      fact.selectedModel !== undefined ||
      hasCompletedMessage({ usage: fact.usage, unknown_cost: fact.unknownCost }),
  )
  return baselineSelectedModel({
    plan: {
      provider: normalizeSafeIdentifier(runner.provider ?? "zai"),
      model: normalizeSafeIdentifier(runner.model),
    },
    costFromPlanPrices: stopsOnSelectedModelChange(runner),
    arm: {
      answers: recorded.map((fact) => fact.selectedModel),
      attemptsWithoutAnswer: runners.length - recorded.length,
    },
  })
}

function runnerArtifact(
  fact: ArmProcessFact<"baseline", 0, AnyNativeProcessRequest, NativeProcessReceipt>,
): Readonly<Record<string, unknown>> {
  return {
    runner: fact.receipt,
    ...(fact.usage === undefined ? {} : { runner_usage: fact.usage }),
    ...(fact.runnerUsage === undefined ? {} : { runner_usage: fact.runnerUsage }),
    ...(fact.unknownCost === undefined ? {} : { runner_unknown_cost: fact.unknownCost }),
    ...(fact.runnerUnknownCost === undefined
      ? {}
      : { runner_unknown_cost: fact.runnerUnknownCost }),
    ...(fact.providerOutage === undefined
      ? {}
      : { runner_provider_outage: recordedProviderOutage(fact.providerOutage) }),
    ...(fact.answerStop === undefined ? {} : { answer_stop: fact.answerStop }),
    ...(fact.imageDelivery === undefined ? {} : { image_delivery: fact.imageDelivery }),
    ...(fact.responseModel === undefined ? {} : { runner_response_model: fact.responseModel }),
    ...(fact.selectedModel === undefined ? {} : { runner_selected_model: fact.selectedModel }),
  }
}

async function validateBaselineHarness(
  projectRoot: string,
  preparation: BaselineDiscoveryPreparation,
) {
  if (preparation.schema === "goppi.baseline_discovery_preparation.v1") {
    try {
      return await validateAnyNativeHarnessSnapshot(projectRoot, preparation.harness.reference)
    } catch (cause) {
      throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ARTIFACT_INVALID", { cause })
    }
  }
  const reference = preparation.harness.reference
  try {
    await readNativeWorkspaceGraphV2({
      projectRoot,
      graphDigest: reference.graph_digest,
      bindingDigest: reference.materialization_binding_digest,
      expectedDataIdentityDigest: reference.data_identity_digest,
    })
  } catch (cause) {
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ARTIFACT_INVALID", { cause })
  }
  try {
    return await validateNativeWorkspaceCacheV2(projectRoot, reference)
  } catch (cause) {
    if (
      isMissing(cause) ||
      (cause instanceof Error &&
        (cause.message === "NATIVE_WORKSPACE_CACHE_INTENT_MISSING" ||
          cause.message === "NATIVE_WORKSPACE_CACHE_INCOMPLETE"))
    )
      throw new BaselineDiscoveryError("BASELINE_DISCOVERY_CACHE_MISSING", { cause })
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ARTIFACT_INVALID", { cause })
  }
}

export async function inspectBaselineDiscovery(input: {
  projectRoot: string
  alias: string
}): Promise<BaselineInspectionOutput> {
  const { alias, plan, preparation, consumption, result } =
    await readAuthenticatedBaselineDiscoveryControlRecords(input)
  if (result !== undefined) await validateResultObservations(input.projectRoot, result)
  const pendingAnswers =
    result === undefined && consumption !== undefined
      ? await listPendingBaselineAnswerMetadata(input.projectRoot, {
          expected_attempt_ids: preparation.approved.explore_case_ids.map((caseId) =>
            baselineAttemptId(preparation.run_id, caseId, "runner", preparation.schema),
          ),
          evalset_digest: preparation.approved.evalset_digest,
        })
      : undefined
  return Object.freeze({
    schema: "goppi.baseline_discovery_view.v1",
    alias,
    run_id: preparation.run_id,
    state:
      result !== undefined
        ? result.status
        : consumption !== undefined
          ? "dispatch_recorded_activity_unknown"
          : "prepared",
    model_contacted_by_inspection: false,
    fresh_attempts_started_by_inspection: 0,
    resume_possible: false,
    confirmation_case_access: false,
    paired_effect_available: false,
    plan_digest: plan.content_digest,
    preparation_digest: preparation.content_digest,
    ...(consumption === undefined ? {} : { grant_consumption_digest: consumption.content_digest }),
    ...(pendingAnswers === undefined ? {} : { pending_answers: pendingAnswers }),
    ...(result === undefined
      ? {}
      : {
          result,
          ...(await readStoredBaseline(input.projectRoot, plan, result)),
          cut_answers: readBaselineCutAnswers(result),
        }),
  })
}

/** Authenticates sealed control records without reading or validating observation artifacts. */
export async function loadAuthenticatedBaselineDiscoveryControlSource(input: {
  projectRoot: string
  alias: string
}) {
  const { plan, preparation, result } =
    await readAuthenticatedBaselineDiscoveryControlRecords(input)
  if (result === undefined) throw new BaselineDiscoveryError("BASELINE_DISCOVERY_NOT_PREPARED")
  return Object.freeze({ plan, preparation, result })
}

/**
 * Reads a result with the runner of its plan. `execute` also returns results that Goppi 0.0.5 or
 * earlier stored. A plan that cannot be read again must not hide the result, so it gives no reading.
 */
export async function readStoredBaselineResult(
  projectRoot: string,
  result: BaselineDiscoveryResult,
): Promise<StoredBaselineReading | undefined> {
  try {
    const { plan } = await loadAuthenticatedBaselineDiscoveryControlSource({
      projectRoot,
      alias: result.alias,
    })
    return await readStoredBaseline(projectRoot, plan, result)
  } catch {
    return undefined
  }
}

const RunnerReceiptSchema = z
  .object({
    runner: NativeProcessReceiptSchema,
    runner_usage: z.unknown().optional(),
    runner_unknown_cost: z.unknown().optional(),
  })
  .passthrough()

async function readStoredBaseline(
  projectRoot: string,
  plan: BaselineDiscoveryPlan,
  result: BaselineDiscoveryResult,
): Promise<StoredBaselineReading> {
  const parsedReceipts: z.infer<typeof RunnerReceiptSchema>[] = []
  for (const { observation_id: id } of result.observation_refs) {
    const evidence = await readBaselineObservationEvidence(projectRoot, id)
    parsedReceipts.push(RunnerReceiptSchema.parse(evidence?.artifacts.receipt))
  }
  const stops = countLimitStops(
    parsedReceipts.map((item) => item.runner),
    plan.resources,
  )
  const openRequestCosts = parsedReceipts.flatMap((item) => {
    const parsed = OpenRequestCostSchema.safeParse(item.runner_unknown_cost)
    return parsed.success ? [parsed.data] : []
  })
  const unknownCostSessions =
    parsedReceipts.filter(
      (item) => item.runner_unknown_cost !== undefined || item.runner_usage === undefined,
    ).length + Math.max(0, result.fresh_runner_attempts_started - parsedReceipts.length)
  const unknownCostBudget = summarizeUnknownCostBudget(unknownCostSessions, openRequestCosts)
  return {
    runner_reading: readBaselineRunner(plan.runner, result),
    ...(stops === undefined ? {} : { limit_stops: stops }),
    ...(unknownCostBudget === undefined ? {} : { unknown_cost_budget: unknownCostBudget }),
  }
}

/** Authenticates a prepared, unconsumed baseline and releases explore-only private material. */
export async function loadAuthenticatedPreparedBaselineDiscoverySource(input: {
  projectRoot: string
  alias: string
  budget?: { remainingBytes: number }
}) {
  const budget = input.budget ?? { remainingBytes: METADATA_READ_BUDGET }
  const alias = LocalAliasSchema.parse(input.alias)
  const key = await loadLocalIntegrityKey(input.projectRoot, { create: false, budget })
  const store = createBaselineDiscoveryStore({ projectRoot: input.projectRoot, alias, key, budget })
  const control = await readBaselineDiscoveryLifecycle({
    projectRoot: input.projectRoot,
    alias,
    key,
    budget,
    store,
  })
  if (control.state === "empty" || control.state === "plan_only")
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_NOT_PREPARED")
  if (control.consumption !== undefined || control.result !== undefined)
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ALREADY_CONSUMED")
  const { plan: preparedPlan, preparation: preparedPreparation } = control
  if (
    (await workspaceAuthorityDigest(input.projectRoot, key)) !==
    preparedPreparation.workspace_authority_digest
  )
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_AUTHORITY_INVALID")
  const approved = await loadApprovedEvalset(
    `${input.projectRoot}/goppi.project.json`,
    preparedPreparation.approved.draft_digest,
  )
  assertApprovedBinding(preparedPreparation, approved)
  const exploreBudget = { remainingBytes: Math.min(8 * 1024 * 1024, budget.remainingBytes) }
  const exploreBudgetStart = exploreBudget.remainingBytes
  const privateCases = await loadFrozenLocalExploreCases(input.projectRoot, approved, {
    maxBytes: 8 * 1024 * 1024,
    readBudget: exploreBudget,
  })
  budget.remainingBytes -= exploreBudgetStart - exploreBudget.remainingBytes
  if (
    canonicalJson(privateCases.map(({ case_id: caseId }) => caseId)) !==
    canonicalJson(preparedPreparation.approved.explore_case_ids)
  )
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_IDENTITY_CONFLICT")
  await validateExecutables(preparedPlan)
  await validateBaselineHarness(input.projectRoot, preparedPreparation)
  return Object.freeze({
    alias,
    key,
    budget,
    plan: preparedPlan,
    preparation: preparedPreparation,
    approved,
    privateCases,
  })
}

export async function readAuthenticatedBaselineDiscoveryControlRecords(input: {
  projectRoot: string
  alias: string
  key?: Uint8Array
  budget?: { remainingBytes: number }
}) {
  const alias = LocalAliasSchema.parse(input.alias)
  const budget = input.budget ?? { remainingBytes: METADATA_READ_BUDGET }
  const key =
    input.key ?? (await loadLocalIntegrityKey(input.projectRoot, { create: false, budget }))
  const store = createBaselineDiscoveryStore({ projectRoot: input.projectRoot, alias, key, budget })
  const control = await readBaselineDiscoveryLifecycle({
    projectRoot: input.projectRoot,
    alias,
    key,
    budget,
    store,
  })
  if (control.state === "empty" || control.state === "plan_only")
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_NOT_PREPARED")
  return Object.freeze({
    alias,
    plan: control.plan,
    preparation: control.preparation,
    consumption: control.consumption,
    result: control.result,
  })
}

type BaselineDiscoveryControlTopology =
  | { readonly state: "empty" }
  | { readonly state: "plan_only"; readonly plan: BaselineDiscoveryPlan }
  | {
      readonly state: "prepared"
      readonly plan: BaselineDiscoveryPlan
      readonly preparation: BaselineDiscoveryPreparation
      readonly consumption: undefined
      readonly result: undefined
    }
  | {
      readonly state: "consumed"
      readonly plan: BaselineDiscoveryPlan
      readonly preparation: BaselineDiscoveryPreparation
      readonly consumption: BaselineGrantConsumption
      readonly result: undefined
    }
  | {
      readonly state: "complete"
      readonly plan: BaselineDiscoveryPlan
      readonly preparation: BaselineDiscoveryPreparation
      readonly consumption: BaselineGrantConsumption
      readonly result: BaselineDiscoveryResult
    }

function classifyBaselineDiscoveryControlTopology(input: {
  plan: BaselineDiscoveryPlan | undefined
  preparation: BaselineDiscoveryPreparation | undefined
  consumption: BaselineGrantConsumption | undefined
  result: BaselineDiscoveryResult | undefined
}): BaselineDiscoveryControlTopology {
  const { plan, preparation, consumption, result } = input
  if (
    plan === undefined &&
    preparation === undefined &&
    consumption === undefined &&
    result === undefined
  )
    return { state: "empty" }
  if (
    plan !== undefined &&
    preparation === undefined &&
    consumption === undefined &&
    result === undefined
  )
    return { state: "plan_only", plan }
  if (plan === undefined || preparation === undefined)
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ARTIFACT_INVALID")
  if (result !== undefined) {
    if (consumption === undefined)
      throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ARTIFACT_INVALID")
    return { state: "complete", plan, preparation, consumption, result }
  }
  if (consumption !== undefined)
    return {
      state: "consumed",
      plan,
      preparation,
      consumption,
      result: undefined,
    }
  return { state: "prepared", plan, preparation, consumption: undefined, result: undefined }
}

async function readBaselineDiscoveryLifecycle(input: {
  projectRoot: string
  alias: string
  key: Uint8Array
  budget: ReadProjectByteBudget
  store: ReturnType<typeof createBaselineDiscoveryStore>
}): Promise<BaselineDiscoveryControlTopology> {
  const readCore = async () => {
    const [plan, preparation, consumption, result] = await Promise.all([
      input.store.readPlan(),
      input.store.readPreparation(),
      input.store.readConsumption(),
      input.store.readResult(),
    ])
    const topology = classifyBaselineDiscoveryControlTopology({
      plan,
      preparation,
      consumption,
      result,
    })
    if (topology.state !== "empty" && topology.state !== "plan_only")
      assertStoredBindings(
        input.alias,
        topology.plan,
        topology.preparation,
        topology.consumption,
        topology.result,
      )
    return topology
  }

  const initial = await readCore()
  if (initial.state !== "empty" && initial.state !== "plan_only") return initial

  const witnesses: Array<{ preparation_digest: string; input_binding_digest?: string }> = []
  let historyError: unknown
  try {
    witnesses.push(
      ...(await readBaselineActivityHistory({
        projectRoot: input.projectRoot,
        alias: input.alias,
        key: input.key,
        budget: input.budget,
      })),
    )
  } catch (cause) {
    historyError = cause
  }
  if (historyError === undefined) {
    try {
      witnesses.push(
        ...(await createBaselineVerifierControlStore({
          projectRoot: input.projectRoot,
          alias: input.alias,
          key: input.key,
          budget: input.budget,
        }).readHistory()),
      )
    } catch (cause) {
      historyError = cause
    }
  }
  if (historyError === undefined && witnesses.length === 0) return initial

  let reread: BaselineDiscoveryControlTopology
  try {
    reread = await readCore()
  } catch (cause) {
    if (cause instanceof ProjectReadBudgetExceededError)
      throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ARTIFACT_INVALID", {
        cause: historyError ?? cause,
      })
    throw cause
  }
  if (reread.state === "empty" || reread.state === "plan_only")
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ARTIFACT_INVALID", {
      ...(historyError === undefined ? {} : { cause: historyError }),
    })
  if (historyError !== undefined)
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ARTIFACT_INVALID", {
      cause: historyError,
    })
  assertHistoryMatchesPreparation(witnesses, reread.preparation)
  return reread
}

function assertHistoryMatchesPreparation(
  witnesses: readonly { preparation_digest: string; input_binding_digest?: string }[],
  preparation: BaselineDiscoveryPreparation,
): void {
  if (
    witnesses.some(
      (witness) =>
        witness.preparation_digest !== preparation.content_digest ||
        (witness.input_binding_digest !== undefined &&
          witness.input_binding_digest !== preparation.input_binding_digest),
    )
  )
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ARTIFACT_INVALID")
}

function baselineAttemptId(
  runId: string,
  caseId: string,
  operation: "runner" | "verifier",
  preparationSchema:
    | "goppi.baseline_discovery_preparation.v1"
    | "goppi.baseline_discovery_preparation.v2" = "goppi.baseline_discovery_preparation.v1",
): string {
  return calculateLengthPrefixedSha256([
    preparationSchema === "goppi.baseline_discovery_preparation.v1"
      ? "goppi:baseline-discovery-attempt:v1"
      : "goppi:baseline-discovery-attempt:v2",
    runId,
    caseId,
    operation,
  ]).slice(7)
}

function emitBaselineProgress(
  onProgress: ((event: BaselineProgressEvent) => void) | undefined,
  event: BaselineProgressEvent,
): void {
  try {
    onProgress?.(event)
  } catch {
    // Host progress rendering is observational and cannot change execution or sealed records.
  }
}

function forwardBaselineTransportWait(
  alias: string,
  onProgress: (event: BaselineProgressEvent) => void,
): (event: LocalExecutionProgressEvent) => void {
  return (event) => {
    if (event.phase !== "transport_wait") return
    emitBaselineProgress(onProgress, {
      phase: "transport_wait",
      alias,
      run_id: event.run_id,
      attempt_id: event.attempt_id,
      outcome: event.outcome,
      probes: event.probes,
      waited_seconds: event.waited_seconds,
      budget_seconds: event.budget_seconds,
    })
  }
}

function observeBaselineExecutor(input: {
  delegate: ReturnType<typeof createLocalNativeExecutor>
  alias: string
  runId: string
  preparationSchema: BaselineDiscoveryPreparation["schema"]
  caseIds: readonly string[]
  settledCount: () => number
  onProgress: ((event: BaselineProgressEvent) => void) | undefined
}): ReturnType<typeof createLocalNativeExecutor> {
  const { onProgress } = input
  if (onProgress === undefined) return input.delegate
  const attempts = new Map<
    string,
    Readonly<{ caseId: string; index: number; operation: "runner" | "verifier" }>
  >()
  for (const [offset, caseId] of input.caseIds.entries()) {
    attempts.set(baselineAttemptId(input.runId, caseId, "runner", input.preparationSchema), {
      caseId,
      index: offset + 1,
      operation: "runner",
    })
    attempts.set(baselineAttemptId(input.runId, caseId, "verifier", input.preparationSchema), {
      caseId,
      index: offset + 1,
      operation: "verifier",
    })
  }
  let gradingIndex = 0
  return {
    ...input.delegate,
    execute: (request, options) => {
      const entry = attempts.get(request.attempt_id)
      if (entry?.operation === "runner") {
        emitBaselineProgress(onProgress, {
          phase: "case_running",
          alias: input.alias,
          case_id: entry.caseId,
          index: entry.index,
          total: input.caseIds.length,
        })
      } else if (entry?.operation === "verifier") {
        gradingIndex += 1
        emitBaselineProgress(onProgress, {
          phase: "case_grading",
          alias: input.alias,
          case_id: entry.caseId,
          index: gradingIndex,
          total: Math.max(input.settledCount(), gradingIndex),
        })
      }
      return input.delegate.execute(request, options)
    },
  }
}

async function resolveApprovedDraft(root: string, reference: string): Promise<string> {
  if (/^sha256:[a-f0-9]{64}$/.test(reference)) return reference
  return resolveLocalReference(root, "draft", reference)
}

async function validateExecutables(plan: Pick<BaselineDiscoveryPlan, "runner" | "verifier">) {
  if (plan.runner.profile === "claude_code_2_1_341_native") requireClaudeApiKeyRunner(plan.runner)
  await Promise.all([
    plan.runner.profile === "claude_code_2_1_341_native"
      ? readClaudeAccountExecutable(plan.runner)
      : readNativeExecutable({ executable: plan.runner.executable }),
    readNativeExecutable({ executable: plan.verifier.executable }),
  ])
}

function resourcePaths(
  plan: {
    runner: { profile: string; pi_resources?: { extension_entrypoints: readonly string[] } }
  },
  inventory: HarnessInventory,
) {
  if (!isPiRunnerProfile(plan.runner.profile)) return { extensions: [], skills: [], prompts: [] }
  try {
    return selectNativePiResourcePaths({
      files: inventory.files,
      extensionEntrypoints: plan.runner.pi_resources?.extension_entrypoints ?? [],
      unsupportedFiles: "allow",
    })
  } catch (error) {
    if (!(error instanceof NativePiResourceSelectionError)) throw error
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_INPUT_INVALID", { cause: error })
  }
}

async function buildProfiles(
  plan: ReturnType<typeof createBaselineDiscoveryPlan>,
  inventory: HarnessInventory,
  cases: readonly { case_id: string; budget: { max_tokens: number } }[],
  harnessRoot: string,
  verifiedBase: NativePiBaseIdentity | undefined,
) {
  const profiles = new Map<
    string,
    Awaited<ReturnType<typeof materializeNativePiProfileForDescriptor>>
  >()
  if (plan.runner.profile !== PI_1_8_0_PROFILE_DESCRIPTOR.runnerProfile) return profiles
  const paths = resourcePaths(plan, inventory)
  const absolute = (path: string) => join(harnessRoot, path.slice("harness/".length))
  for (const evalCase of cases) {
    profiles.set(
      evalCase.case_id,
      await materializeNativePiProfileForDescriptor(
        PI_1_8_0_PROFILE_DESCRIPTOR,
        {
          harnessRoot,
          ...piRunnerSelection(plan.runner),
          maxTokens: evalCase.budget.max_tokens,
          systemPromptPaths: paths.prompts.map(absolute),
          extensionPaths: paths.extensions.map(absolute),
          skillPaths: paths.skills.map(absolute),
        },
        verifiedBase,
      ),
    )
  }
  return profiles
}

function profileControls(
  profiles: ReadonlyMap<
    string,
    Awaited<ReturnType<typeof materializeNativePiProfileForDescriptor>>
  >,
): readonly GeneratedHarnessControl[] {
  const controls = new Map<string, GeneratedHarnessControl>()
  for (const profile of profiles.values()) {
    const id = calculateLengthPrefixedSha256([
      profile.profile === PI_1_8_0_PROFILE_DESCRIPTOR.nativeProfile
        ? "goppi:native-pi-controls:v2"
        : "goppi:native-pi-controls:v1",
      profile.controlFiles.models.content,
      profile.controlFiles.settings.content,
    ]).slice(7)
    for (const [name, file] of Object.entries(profile.controlFiles)) {
      controls.set(`${id}/${name}`, {
        path: `.goppi-runtime/${id}/${name}.json`,
        content: file.content,
      })
    }
  }
  return [...controls.values()]
}

function createPiControls(
  runner: Parameters<typeof piRunnerSelection>[0],
  cases: readonly { budget: { max_tokens: number } }[],
): readonly GeneratedHarnessControl[] {
  const controls = new Map<string, GeneratedHarnessControl>()
  for (const item of cases) {
    const files = createNativePiControlFiles({
      ...piRunnerSelection(runner),
      maxTokens: item.budget.max_tokens,
    })
    const id = calculateLengthPrefixedSha256([
      runner.profile === PI_1_8_0_PROFILE_DESCRIPTOR.runnerProfile
        ? "goppi:native-pi-controls:v2"
        : "goppi:native-pi-controls:v1",
      files.models.content,
      files.settings.content,
    ]).slice(7)
    for (const [name, file] of Object.entries(files))
      controls.set(`${id}/${name}`, {
        path: `.goppi-runtime/${id}/${name}.json`,
        content: file.content,
      })
  }
  return [...controls.values()]
}

function sortedControls(
  controls: readonly GeneratedHarnessControl[],
): readonly GeneratedHarnessControl[] {
  return [...controls].sort((left, right) => left.path.localeCompare(right.path))
}

function requiredDataIdentity(value: ProjectDataIdentity | undefined): ProjectDataIdentity {
  if (value === undefined)
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_DATA_IDENTITY_REQUIRED")
  return value
}

function assertApprovedBinding(
  preparation: BaselineDiscoveryPreparation,
  approved: Awaited<ReturnType<typeof loadApprovedEvalset>>,
): void {
  if (
    preparation.approved.evalset_digest !== approved.evalset.content_digest ||
    preparation.approved.approval_receipt_digest !== approved.receipt.content_digest ||
    preparation.approved.assignment_digest !== approved.partition.assignment_digest ||
    canonicalJson(preparation.approved.explore_case_ids) !==
      canonicalJson(approved.partition.explore_case_ids)
  )
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_IDENTITY_CONFLICT")
}

async function workspaceAuthorityDigest(root: string, key: Uint8Array): Promise<string> {
  try {
    const authority = await readWorkspaceAuthority(root)
    if (authority !== undefined) return authority.binding_digest
  } catch (cause) {
    if (cause instanceof WorkspaceAuthorityError)
      throw new BaselineDiscoveryError("BASELINE_DISCOVERY_AUTHORITY_INVALID", { cause })
    throw cause
  }
  return calculateLengthPrefixedSha256([
    "goppi:baseline-discovery-workspace-authority:v1",
    await canonicalProjectRoot(root),
    Buffer.from(key).toString("hex"),
  ])
}

async function validateResultObservations(
  projectRoot: string,
  result: BaselineDiscoveryResult,
): Promise<void> {
  for (const reference of result.observation_refs) {
    const stored = await readBaselineObservation(projectRoot, reference.observation_id)
    if (stored === undefined || stored.manifest.content_digest !== reference.manifest_digest)
      throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ARTIFACT_INVALID")
  }
}

function assertStoredBindings(
  alias: string,
  plan: ReturnType<typeof createBaselineDiscoveryPlan>,
  preparation: BaselineDiscoveryPreparation,
  consumption?: ReturnType<typeof sealBaselineGrantConsumption>,
  result?: BaselineDiscoveryResult,
): void {
  if (preparation.alias !== alias || preparation.plan_digest !== plan.content_digest)
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_IDENTITY_CONFLICT")
  if (
    plan.runner.profile === "claude_code_2_1_283_preview" &&
    (preparation.schema !== "goppi.baseline_discovery_preparation.v2" ||
      preparation.runner_material.profile !== "claude_code_2_1_283_preview" ||
      preparation.runner_material.material.runner_profile_identity_digest !==
        plan.runner.profile_identity_digest ||
      canonicalJson(preparation.runner_material.material.executable) !==
        canonicalJson(plan.runner.executable) ||
      preparation.runner_material.material.provider_policy_digest !==
        plan.runner.provider_policy.content_digest)
  )
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_IDENTITY_CONFLICT")
  if (
    plan.runner.profile === "claude_code_2_1_341_native" &&
    (preparation.schema !== "goppi.baseline_discovery_preparation.v2" ||
      preparation.runner_material.profile !== "claude_code_2_1_341_native" ||
      preparation.runner_material.material.runner_profile_identity_digest !==
        plan.runner.profile_identity_digest ||
      canonicalJson(preparation.runner_material.material.executable) !==
        canonicalJson(plan.runner.executable) ||
      preparation.runner_material.material.model !== plan.runner.model)
  )
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_IDENTITY_CONFLICT")
  if (
    isPiRunnerProfile(plan.runner.profile) &&
    preparation.schema === "goppi.baseline_discovery_preparation.v2" &&
    (!isPiRunnerProfile(preparation.runner_material.profile) ||
      preparation.runner_material.profile !== plan.runner.profile ||
      Object.values(preparation.runner_material.profiles).some(
        (profile) =>
          profile.profile !==
          PI_PROFILE_DESCRIPTORS.find(
            (descriptor) => descriptor.runnerProfile === plan.runner.profile,
          )?.nativeProfile,
      ))
  )
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_IDENTITY_CONFLICT")
  if (
    consumption !== undefined &&
    (consumption.alias !== alias ||
      consumption.input_binding_digest !== preparation.input_binding_digest)
  )
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_IDENTITY_CONFLICT")
  if (
    result !== undefined &&
    (consumption === undefined ||
      result.alias !== alias ||
      result.run_id !== preparation.run_id ||
      result.plan_digest !== plan.content_digest ||
      result.preparation_digest !== preparation.content_digest ||
      result.grant_consumption_digest !== consumption.content_digest)
  )
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_IDENTITY_CONFLICT")
}
