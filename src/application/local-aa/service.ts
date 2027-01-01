import { join } from "node:path"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { LocalAliasSchema } from "../../contracts/local-alias.js"
import { loadFrozenLocalExploreCases } from "../../evalset/local-authoring.js"
import { type ApprovedEvalsetBundle, loadApprovedEvalset } from "../../evalset/storage.js"
import {
  assertGateStatement,
  assertNotRemovedGoppiDocumentWithPolicy,
} from "../../measurement/document-version.js"
import {
  ensurePrivateProjectDirectory,
  projectDirectoryExists,
  type ReadProjectByteBudget,
  readProjectFile,
} from "../../project/artifacts.js"
import { assertNativeAutomationAllowed } from "../../project/automation-policy.js"
import { ProjectConfigSchema } from "../../project/contracts.js"
import { canonicalProjectRoot } from "../../project/private-filesystem.js"
import type {
  AnyNativeProcessRequest,
  NativeProcessReceipt,
} from "../../runtime/native-contracts.js"
import {
  type ArmParsedOutcomeFact,
  type ArmProcessFact,
  executeLocalArm,
  type LocalRolloutBudgetLedger,
} from "../live-execution/arm-execution.js"
import { conformanceRunnerArgv } from "../live-execution/arm-requests.js"
import { throwIfLocalExecutionCancelled } from "../live-execution/cancellation.js"
import { assertLocalReceiptMatchesRequest } from "../live-execution/execution-port.js"
import { inventoryHarness } from "../live-execution/harness-snapshot.js"
import { loadLocalIntegrityKey } from "../live-execution/integrity-key.js"
import { assertHarnessImportsInside } from "../live-execution/native-harness-imports.js"
import { assertVerifierImportsInside } from "../live-execution/native-verifier-imports.js"
import { hasGateRecord } from "../live-execution/plan-policy.js"
import { resolveLocalReference } from "../live-execution/references.js"
import {
  calculateLocalAaAuthoringDigest,
  createLocalAaPairPlan,
  createLocalAaPairSummary,
  type LocalAaPairCompletion,
  type LocalAaPairEnrollment,
  type LocalAaPairPlan,
  type LocalAaPairPlanAuthoring,
  LocalAaPairPlanAuthoringSchema,
  type LocalAaPairResult,
  type LocalAaPairSummary,
} from "./backend-contracts.js"
import {
  createLocalAaRequestCommitment,
  deriveLocalAaAttemptId,
  localAaArgvDigest,
  sealLocalAaPairCompletion,
  sealLocalAaPairEnrollment,
  sealLocalAaPairResult,
  sealLocalAaParsedOutcome,
  sealLocalAaProcessObservation,
} from "./contracts.js"
import { LocalAaError } from "./errors.js"
import {
  aaExecutionBackend,
  freezeAaHarness,
  validateFrozenAaHarness,
} from "./execution-backend.js"
import {
  deriveLocalAaRunId,
  deriveLocalAaWorkspaceNamespace,
  LOCAL_AA_LIMITS,
  type LocalAaArm,
  LocalAaCaseIdSchema,
} from "./identity-contracts.js"
import {
  createNativeAaRequestCommitment,
  nativeAaArgvDigest,
  sealNativeAaEnrollment,
  sealNativeAaObservation,
  sealNativeAaOutcome,
} from "./native-evidence.js"
import { sealNativeAaCompletion, sealNativeAaResult } from "./native-result.js"
import { acquireLocalAaOwner } from "./owner-store.js"
import {
  createLocalAaExecutionAssurance,
  createLocalAaLimitations,
  projectLocalAaPair,
} from "./projector.js"
import { createLocalAaStore, type LocalAaFrozenFacts, type LocalAaStore } from "./store.js"

type Session = Readonly<{
  root: string
  alias: string
  key: Uint8Array
  budget: ReadProjectByteBudget
  store: LocalAaStore
}>
type FrozenState = Readonly<{
  plan: LocalAaPairPlan
  enrollment: LocalAaPairEnrollment
  facts: LocalAaFrozenFacts
  result: LocalAaPairResult | undefined
  completion: LocalAaPairCompletion | undefined
}>
type ArmWork = Readonly<{ arm: LocalAaArm; position: 0 | 1; start: number }>

/** A repository-local conformance pair; never produces a gate decision or independence attestation. */
export async function runLocalAaPair(
  input: Readonly<{
    projectRoot: string
    forSelfImprovementGate?: boolean
    plan: unknown
    alias: string
    dockerExecutable?: string
    signal?: AbortSignal
  }>,
): Promise<LocalAaPairSummary> {
  throwIfLocalExecutionCancelled(input.signal)
  const alias = LocalAliasSchema.parse(input.alias)
  assertNotRemovedGoppiDocumentWithPolicy(input.plan)
  const authoring = LocalAaPairPlanAuthoringSchema.parse(input.plan)
  const stated = input.forSelfImprovementGate === true
  const projectRoot =
    authoring.schema === "goppi.local_aa_pair_plan_authoring.v2"
      ? await canonicalProjectRoot(input.projectRoot)
      : input.projectRoot
  if (Buffer.byteLength(canonicalJson(authoring), "utf8") > LOCAL_AA_LIMITS.maxPlanBytes)
    throw new LocalAaError("LOCAL_AA_INPUT_INVALID")
  const budget = { remainingBytes: LOCAL_AA_LIMITS.metadataReadBytes }
  const exists = await directoryExists(projectRoot, `.goppi/aa-pairs/${alias}`)
  let session: Session
  if (exists) {
    session = makeSession(
      projectRoot,
      alias,
      await loadLocalIntegrityKey(projectRoot, { create: false, budget }),
      budget,
    )
    const stored = await session.store.readPlan()
    if (!stored) throw new LocalAaError("LOCAL_AA_ARTIFACT_INVALID")
    assertAuthoring(stored, authoring)
    if (!(await session.store.readEnrollment())) {
      await requireAaGate(session, stored, stated)
      if ((await session.store.readResult()) || (await session.store.readCompletion()))
        throw new LocalAaError("LOCAL_AA_ARTIFACT_INVALID")
      if (stored.schema === "goppi.local_aa_pair_plan.v2")
        await assertNativeAutomationAllowed(projectRoot)
      await prepareEnrollment(session, stored, input.signal)
    }
  } else {
    assertGateStatement("lock", stated)
    if (authoring.schema === "goppi.local_aa_pair_plan_authoring.v2")
      await assertNativeAutomationAllowed(projectRoot)
    // Public preflight precedes even integrity-key initialization.
    const target = await resolveLocalReference(projectRoot, "draft", authoring.approved_draft, {
      maxBytes: LOCAL_AA_LIMITS.maxPlanBytes,
      budget,
    })
    const prepared = await currentApprovedAndConfig(projectRoot, target, budget)
    throwIfLocalExecutionCancelled(input.signal)
    let key: Uint8Array
    try {
      key = await loadLocalIntegrityKey(projectRoot, { create: false, budget })
    } catch (cause) {
      if (
        !(cause instanceof Error) ||
        !["LOCAL_INTEGRITY_KEY_MISSING", "LOCAL_INTEGRITY_IDENTITY_MISSING"].includes(cause.message)
      )
        throw cause
      key = await loadLocalIntegrityKey(projectRoot, { create: true, budget })
    }
    session = makeSession(projectRoot, alias, key, budget)
    const plan = createLocalAaPairPlan({
      forSelfImprovementGate: stated,
      authoring,
      approvedDraftDigest: target,
      integrityKey: key,
    })
    await session.store.writePlan(plan, { forSelfImprovementGate: stated })
    await prepareEnrollment(session, plan, input.signal, prepared)
  }
  let state = await readFrozenState(session)
  assertAuthoring(state.plan, authoring)
  if (state.completion && state.result)
    return createLocalAaPairSummary(state.result, state.completion)
  if (state.result) throw new LocalAaError("LOCAL_AA_FINALIZATION_INCOMPLETE")
  await requireAaGate(session, state.plan, stated)
  const pendingWork = validateHistory(state)
  if (pendingWork.length > 0) assertRunnerProgramUnchanged(state, session.root)
  if (state.plan.schema === "goppi.local_aa_pair_plan.v2" && pendingWork.length > 0)
    await assertNativeAutomationAllowed(projectRoot)
  throwIfLocalExecutionCancelled(input.signal)
  const owner = await acquireLocalAaOwner({
    projectRoot: session.root,
    key: session.key,
    budget,
    binding: ownerBinding(state.enrollment),
  })
  try {
    state = await readConsistentState(session, state, true)
    assertAuthoring(state.plan, authoring)
    if (state.completion && state.result)
      return createLocalAaPairSummary(state.result, state.completion)
    if (state.result) throw new LocalAaError("LOCAL_AA_FINALIZATION_INCOMPLETE")
    const work = validateHistory(state)
    let reason: LocalAaPairResult["terminal_reason"] = "explicit_partial"
    if (work.length > 0) {
      throwIfLocalExecutionCancelled(input.signal)
      if (state.plan.schema === "goppi.local_aa_pair_plan.v2")
        await assertNativeAutomationAllowed(session.root)
      const privateCases = await loadFrozenLocalExploreCases(
        session.root,
        approvedBundle(state.enrollment),
        {
          maxBytes: LOCAL_AA_LIMITS.privateExploreMaxBytes,
          readBudget: { remainingBytes: LOCAL_AA_LIMITS.privateExploreReadBytes },
        },
      )
      if (
        canonicalJson(privateCases.map((value) => value.case_id)) !==
        canonicalJson(state.enrollment.ordered_case_ids)
      )
        throw new LocalAaError("LOCAL_AA_IDENTITY_CONFLICT")
      throwIfLocalExecutionCancelled(input.signal)
      const priorRunners = state.facts.processObservations.filter(
        (fact) => fact.operation === "runner",
      )
      const ledger: LocalRolloutBudgetLedger = {
        attempts: priorRunners.length,
        attemptIds: new Set(priorRunners.map((fact) => fact.receipt.attempt_id)),
        piReportedCostUsd: 0,
        usageKnownAttemptIds: new Set(),
        costUnknown: false,
        pendingTransportOutage: undefined,
        consecutiveTransportFailures: 0,
        transportFailures: 0,
        transportWaitedSeconds: 0,
      }
      const enrollment = state.enrollment
      const executionBackend = aaExecutionBackend({
        root: session.root,
        plan: state.plan,
        enrollment,
        dockerExecutable: input.dockerExecutable ?? "docker",
      })
      const harness = executionBackend.harness
      if (executionBackend.backend === "native") {
        const leaf = executionBackend.harness.reference.source_leaf_relative
        await assertHarnessImportsInside([join(session.root, leaf)], { kind: "conformance" })
        await assertVerifierImportsInside(session.root, executionBackend.verifier, [leaf])
      }
      for (const item of work) {
        throwIfLocalExecutionCancelled(input.signal)
        const result = await executeLocalArm({
          projectRoot: session.root,
          approved: approvedBundle(enrollment),
          privateCases,
          ...executionBackend,
          arm: item.arm,
          armPosition: item.position,
          runnerStartIndex: item.start,
          identity: {
            evidenceRunId: enrollment.aa_run_id,
            progressRunId: enrollment.aa_run_id,
            logicalStage: "held_in",
            projectConfigDigest: enrollment.project_config.content_digest,
            harness: { harnessVersion: harness.harness_version, manifest: harness.manifest },
            attemptId: (caseId, operation) =>
              deriveLocalAaAttemptId(
                enrollment.aa_run_id,
                item.position,
                item.arm,
                caseId,
                operation,
                enrollment.schema === "goppi.local_aa_pair_enrollment.v2" ? "native" : "docker",
              ),
          },
          verifierVariantIds: ["baseline", "candidate"],
          budget: {
            maxRunnerAttempts: state.plan.rollout_budget.max_runner_attempts,
            maxCostUsd: state.plan.rollout_budget.max_cost_usd,
          },
          budgetLedger: ledger,
          recordObservation: (
            fact:
              | ArmProcessFact<LocalAaArm, 0 | 1>
              | ArmProcessFact<LocalAaArm, 0 | 1, AnyNativeProcessRequest, NativeProcessReceipt>,
          ) => recordProcess(session, enrollment, fact),
          recordParsedOutcome: (fact) => recordOutcome(session, enrollment, fact),
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        })
        if (result.kind === "stopped") {
          reason =
            result.reason === "budget"
              ? "budget"
              : result.limitation === "runner unavailable" ||
                  result.limitation === "verifier unavailable"
                ? "executor_unavailable"
                : "explicit_partial"
          break
        }
      }
    }
    throwIfLocalExecutionCancelled(input.signal)
    state = await readConsistentState(session, state)
    validateHistory(state)
    const result = buildResult(session, state, reason)
    await session.store.writeResult(result)
    // Read back authenticated bytes and all references before the commit record.
    const prepared = await readConsistentState(session, { ...state, result })
    if (!prepared.result) throw new LocalAaError("LOCAL_AA_ARTIFACT_INVALID")
    throwIfLocalExecutionCancelled(input.signal)
    const completion = makeCompletion(session, prepared.result)
    await session.store.writeCompletion(completion)
    return createLocalAaPairSummary(prepared.result, completion)
  } finally {
    await owner.release()
  }
}

/** Explicit recovery for durable valid result bytes whose completion publication was interrupted. */
export async function finalizeLocalAaPairCommit(
  input: Readonly<{ projectRoot: string; alias: string; signal?: AbortSignal }>,
): Promise<LocalAaPairSummary> {
  throwIfLocalExecutionCancelled(input.signal)
  const alias = LocalAliasSchema.parse(input.alias)
  const budget = { remainingBytes: LOCAL_AA_LIMITS.metadataReadBytes }
  const session = makeSession(
    input.projectRoot,
    alias,
    await loadLocalIntegrityKey(input.projectRoot, { create: false, budget }),
    budget,
  )
  let state = await readFrozenState(session)
  if (!state.result) throw new LocalAaError("LOCAL_AA_FINALIZATION_INCOMPLETE")
  if (state.completion) return createLocalAaPairSummary(state.result, state.completion)
  throwIfLocalExecutionCancelled(input.signal)
  const owner = await acquireLocalAaOwner({
    projectRoot: session.root,
    key: session.key,
    budget,
    binding: ownerBinding(state.enrollment),
  })
  try {
    state = await readConsistentState(session, state, true)
    if (!state.result) throw new LocalAaError("LOCAL_AA_ARTIFACT_INVALID")
    if (state.completion) return createLocalAaPairSummary(state.result, state.completion)
    throwIfLocalExecutionCancelled(input.signal)
    const completion = makeCompletion(session, state.result)
    await session.store.writeCompletion(completion)
    return createLocalAaPairSummary(state.result, completion)
  } finally {
    await owner.release()
  }
}

async function requireAaGate(session: Session, plan: LocalAaPairPlan, stated: boolean) {
  assertGateStatement(
    "continue",
    stated,
    await hasGateRecord(session.root, plan.content_digest, session.store.paths.gate, {
      budget: session.budget,
    }),
  )
}
function makeSession(
  root: string,
  alias: string,
  key: Uint8Array,
  budget: ReadProjectByteBudget,
): Session {
  return {
    root,
    alias,
    key,
    budget,
    store: createLocalAaStore({ projectRoot: root, alias, key, budget }),
  }
}

async function currentApprovedAndConfig(
  root: string,
  draft: string,
  budget: ReadProjectByteBudget,
) {
  const approved = await loadApprovedEvalset(`${root}/goppi.project.json`, draft, {
    maxBytes: LOCAL_AA_LIMITS.maxEnrollmentBytes,
    budget,
  })
  const ids = approved.partition.explore_case_ids
  if (
    ids.length < 1 ||
    ids.length > LOCAL_AA_LIMITS.maxCases ||
    ids.some((id) => !LocalAaCaseIdSchema.safeParse(id).success) ||
    approved.evalset.cases.some(
      (value) => ids.includes(value.case_id) && value.verifier.outcome !== "binary",
    )
  )
    throw new LocalAaError("LOCAL_AA_INPUT_INVALID")
  const config = ProjectConfigSchema.parse(
    JSON.parse(
      await readProjectFile(root, ".goppi/config.json", {
        maxBytes: LOCAL_AA_LIMITS.maxPlanBytes,
        budget,
      }),
    ),
  )
  return { approved, config }
}

async function prepareEnrollment(
  session: Session,
  plan: LocalAaPairPlan,
  signal?: AbortSignal,
  current?: Awaited<ReturnType<typeof currentApprovedAndConfig>>,
): Promise<void> {
  const namespace = deriveLocalAaWorkspaceNamespace(plan.content_digest, session.alias)
  if (await directoryExists(session.root, `.goppi/workspaces/${namespace}/baseline`))
    throw new LocalAaError("LOCAL_AA_ENROLLMENT_INCOMPLETE")
  const { approved, config } =
    current ?? (await currentApprovedAndConfig(session.root, plan.approved_draft, session.budget))
  throwIfLocalExecutionCancelled(signal)
  const inventory = await inventoryHarness(session.root, "harness")
  const runRoot = await ensurePrivateProjectDirectory(
    session.root,
    `.goppi/workspaces/${namespace}`,
  )
  const harness = await freezeAaHarness({ runRoot, inventory, plan })
  const native = plan.schema === "goppi.local_aa_pair_plan.v2"
  const enrollment = (native ? sealNativeAaEnrollment : sealLocalAaPairEnrollment)(
    {
      schema: native ? "goppi.local_aa_pair_enrollment.v2" : "goppi.local_aa_pair_enrollment.v1",
      ...(native ? { backend: "native" } : {}),
      alias: session.alias,
      plan_digest: plan.content_digest,
      aa_run_id: deriveLocalAaRunId({
        alias: session.alias,
        planDigest: plan.content_digest,
        approvalReceiptDigest: approved.receipt.content_digest,
        evalsetDigest: approved.evalset.content_digest,
        assignmentDigest: approved.partition.assignment_digest,
        configDigest: config.content_digest,
        snapshotSourceDigest: harness.snapshot_bind.source_digest,
        orderedCaseIds: approved.partition.explore_case_ids,
        armOrder: plan.arm_order,
      }),
      workspace_namespace: namespace,
      approved: {
        draft_digest: plan.approved_draft,
        evalset: approved.evalset,
        approval_receipt: approved.receipt,
        partition_receipt: approved.partition,
        authoring_view: approved.authoring,
      },
      logical_stage: "held_in",
      private_partition: "explore",
      ordered_case_ids: approved.partition.explore_case_ids,
      project_config: config,
      harness,
      arm_order: plan.arm_order,
      target_criterion: {
        measurement_policy_digest: plan.measurement_policy_digest,
        method: "tango_score_interval_v1",
        estimand: "candidate_minus_baseline_binary_success_rate",
        two_sided_alpha: 2 * plan.measurement_policy.fixed_horizon.alpha,
        minimum_meaningful_improvement:
          plan.measurement_policy.fixed_horizon.minimum_meaningful_improvement,
        minimum_pairs: plan.measurement_policy.fixed_horizon.minimum_pairs,
        decision_rule: "low_strictly_greater_than_minimum_meaningful_improvement",
      },
    },
    session.key,
  )
  throwIfLocalExecutionCancelled(signal)
  await session.store.writeEnrollment(enrollment)
}

async function readFrozenState(session: Session): Promise<FrozenState> {
  const plan = await session.store.readPlan()
  const enrollment = await session.store.readEnrollment()
  if (!plan || !enrollment) throw new LocalAaError("LOCAL_AA_ARTIFACT_INVALID")
  if (
    enrollment.alias !== session.alias ||
    enrollment.plan_digest !== plan.content_digest ||
    enrollment.approved.draft_digest !== plan.approved_draft ||
    canonicalJson(enrollment.arm_order) !== canonicalJson(plan.arm_order) ||
    enrollment.target_criterion.measurement_policy_digest !== plan.measurement_policy_digest ||
    enrollment.target_criterion.minimum_pairs !==
      plan.measurement_policy.fixed_horizon.minimum_pairs ||
    enrollment.target_criterion.minimum_meaningful_improvement !==
      plan.measurement_policy.fixed_horizon.minimum_meaningful_improvement ||
    enrollment.target_criterion.two_sided_alpha !== 2 * plan.measurement_policy.fixed_horizon.alpha
  )
    throw new LocalAaError("LOCAL_AA_IDENTITY_CONFLICT")
  await validateFrozenAaHarness(session.root, enrollment)
  const facts = await session.store.loadFacts(plan, enrollment)
  const completion = await session.store.readCompletion()
  let result: LocalAaPairResult | undefined
  try {
    result = await session.store.readResult()
  } catch (cause) {
    if (completion) throw new LocalAaError("LOCAL_AA_COMMITTED_RESULT_INVALID")
    throw cause
  }
  if (
    completion &&
    (!result ||
      completion.result_digest !== result.content_digest ||
      completion.enrollment_digest !== enrollment.content_digest ||
      completion.plan_digest !== plan.content_digest ||
      completion.aa_run_id !== enrollment.aa_run_id ||
      completion.alias !== session.alias)
  )
    throw new LocalAaError("LOCAL_AA_COMMITTED_RESULT_INVALID")
  const state = { plan, enrollment, facts, result, completion }
  validateHistory(state)
  if (result) {
    session.store.validateResultReferences(result, facts)
    const projection = projectLocalAaPair({ enrollment, ...facts })
    const assurance = createLocalAaExecutionAssurance(facts.processObservations, enrollment)
    const limitations = createLocalAaLimitations({
      projection,
      executionAssurance: assurance,
      terminalReason: result.terminal_reason,
    })
    if (
      result.alias !== session.alias ||
      result.aa_run_id !== enrollment.aa_run_id ||
      result.plan_digest !== plan.content_digest ||
      result.enrollment_digest !== enrollment.content_digest ||
      canonicalJson(result.projection) !== canonicalJson(projection) ||
      canonicalJson(result.execution_assurance) !== canonicalJson(assurance) ||
      canonicalJson(result.limitations) !== canonicalJson(limitations)
    )
      throw new LocalAaError("LOCAL_AA_ARTIFACT_INVALID")
  }
  return state
}

async function readConsistentState(
  session: Session,
  previous: FrozenState,
  exact = false,
): Promise<FrozenState> {
  const current = await readFrozenState(session)
  if (
    current.plan.content_digest !== previous.plan.content_digest ||
    current.enrollment.content_digest !== previous.enrollment.content_digest ||
    (previous.result !== undefined &&
      current.result?.content_digest !== previous.result.content_digest) ||
    (previous.completion !== undefined &&
      current.completion?.content_digest !== previous.completion.content_digest)
  ) {
    throw new LocalAaError("LOCAL_AA_IDENTITY_CONFLICT")
  }
  if (
    exact &&
    (current.result?.content_digest !== previous.result?.content_digest ||
      current.completion?.content_digest !== previous.completion?.content_digest ||
      canonicalJson(current.facts.processObservations.map((fact) => fact.content_digest)) !==
        canonicalJson(previous.facts.processObservations.map((fact) => fact.content_digest)) ||
      canonicalJson(current.facts.parsedOutcomes.map((fact) => fact.content_digest)) !==
        canonicalJson(previous.facts.parsedOutcomes.map((fact) => fact.content_digest)))
  )
    throw new LocalAaError("LOCAL_AA_HISTORY_INVALID")
  const processDigests = new Map(
    current.facts.processObservations.map((fact) => [fact.receipt.attempt_id, fact.content_digest]),
  )
  const outcomeDigests = new Map(
    current.facts.parsedOutcomes.map((fact) => [fact.verifier_attempt_id, fact.content_digest]),
  )
  if (
    previous.facts.processObservations.some(
      (fact) => processDigests.get(fact.receipt.attempt_id) !== fact.content_digest,
    ) ||
    previous.facts.parsedOutcomes.some(
      (fact) => outcomeDigests.get(fact.verifier_attempt_id) !== fact.content_digest,
    )
  ) {
    throw new LocalAaError("LOCAL_AA_HISTORY_INVALID")
  }
  return current
}

/**
 * A pair's runner requests keep their argv's digest. Resuming with another argv, which another
 * goppi's fixed runner program or another project location builds, would answer the pair's cases
 * with two programs, so the resume is refused before its owner is taken and nothing runs: the pair
 * is finished with the goppi and project that began it, or a new alias starts it again.
 */
function assertRunnerProgramUnchanged(
  state: Pick<FrozenState, "enrollment" | "facts">,
  root: string,
): void {
  const enrollment = state.enrollment
  const current =
    enrollment.schema === "goppi.local_aa_pair_enrollment.v2"
      ? nativeAaArgvDigest(
          conformanceRunnerArgv({
            backend: "native",
            projectRoot: root,
            harness: { reference: enrollment.harness.snapshot_bind },
          }),
        )
      : localAaArgvDigest(conformanceRunnerArgv({ backend: "docker" }))
  if (
    state.facts.processObservations.some(
      (fact) => fact.operation === "runner" && fact.request_commitment.argv_digest !== current,
    )
  )
    throw new LocalAaError("LOCAL_AA_RUNNER_PROGRAM_CHANGED")
}

function validateHistory(state: Pick<FrozenState, "enrollment" | "facts">): readonly ArmWork[] {
  const work: ArmWork[] = []
  const ids = state.enrollment.ordered_case_ids
  let previousArmHasAllRunners = true
  for (const [index, arm] of state.enrollment.arm_order.entries()) {
    const position = index === 0 ? 0 : 1
    const facts = state.facts.processObservations.filter((value) => value.arm === arm)
    const runners = new Set(
      facts.filter((value) => value.operation === "runner").map((value) => value.case_id),
    )
    let prefix = 0
    while (prefix < ids.length && runners.has(ids[prefix] ?? "")) prefix += 1
    const verifierStarted = facts.some((value) => value.operation === "verifier")
    if (
      prefix !== runners.size ||
      (facts.length > 0 && !previousArmHasAllRunners) ||
      (verifierStarted && prefix !== ids.length)
    )
      throw new LocalAaError("LOCAL_AA_HISTORY_INVALID")
    if (!verifierStarted && prefix < ids.length) work.push({ arm, position, start: prefix })
    previousArmHasAllRunners = prefix === ids.length
  }
  return work
}

async function recordProcess(
  session: Session,
  enrollment: LocalAaPairEnrollment,
  fact:
    | ArmProcessFact<LocalAaArm, 0 | 1>
    | ArmProcessFact<LocalAaArm, 0 | 1, AnyNativeProcessRequest, NativeProcessReceipt>,
): Promise<void> {
  assertLocalReceiptMatchesRequest(fact.request, fact.receipt)
  if (
    fact.request.operation !== fact.operation &&
    !(fact.request.operation === "conformance" && fact.operation === "runner")
  )
    throw new LocalAaError("LOCAL_AA_HISTORY_INVALID")
  if (fact.request.schema === "goppi.native_process_request.v2")
    throw new LocalAaError("LOCAL_AA_HISTORY_INVALID")
  const native = fact.request.schema === "goppi.native_process_request.v1"
  const commitment =
    fact.request.schema === "goppi.native_process_request.v1"
      ? createNativeAaRequestCommitment(fact.request, session.key, fact.expectedPublicIdentity)
      : createLocalAaRequestCommitment(fact.request, session.key, fact.expectedPublicIdentity)
  await session.store.writeProcessObservation(
    (native ? sealNativeAaObservation : sealLocalAaProcessObservation)(
      {
        schema: native
          ? "goppi.local_aa_process_observation.v2"
          : "goppi.local_aa_process_observation.v1",
        ...(native ? { backend: "native" } : {}),
        aa_run_id: enrollment.aa_run_id,
        enrollment_digest: enrollment.content_digest,
        arm: fact.arm,
        arm_position: fact.armPosition,
        case_id: fact.caseId,
        operation: fact.operation,
        receipt: fact.receipt,
        request_commitment: commitment,
      },
      session.key,
    ),
  )
}

async function recordOutcome(
  session: Session,
  enrollment: LocalAaPairEnrollment,
  fact: ArmParsedOutcomeFact<LocalAaArm, 0 | 1>,
): Promise<void> {
  const observation = await session.store.readProcessObservation(fact.verifierAttemptId)
  if (
    !observation ||
    observation.request_commitment.expected_public_identity_digest !==
      fact.expectedPublicIdentityDigest
  )
    throw new LocalAaError("LOCAL_AA_HISTORY_INVALID")
  await session.store.writeParsedOutcome(
    (enrollment.schema === "goppi.local_aa_pair_enrollment.v2"
      ? sealNativeAaOutcome
      : sealLocalAaParsedOutcome)(
      {
        schema:
          enrollment.schema === "goppi.local_aa_pair_enrollment.v2"
            ? "goppi.local_aa_parsed_outcome.v2"
            : "goppi.local_aa_parsed_outcome.v1",
        ...(enrollment.schema === "goppi.local_aa_pair_enrollment.v2" ? { backend: "native" } : {}),
        aa_run_id: enrollment.aa_run_id,
        enrollment_digest: enrollment.content_digest,
        arm: fact.arm,
        arm_position: fact.armPosition,
        case_id: fact.caseId,
        verifier_attempt_id: fact.verifierAttemptId,
        verifier_observation_digest: observation.content_digest,
        expected_public_identity_digest: fact.expectedPublicIdentityDigest,
        outcome: fact.outcome,
      },
      session.key,
    ),
  )
}

function buildResult(
  session: Session,
  state: FrozenState,
  reason: LocalAaPairResult["terminal_reason"],
): LocalAaPairResult {
  const projection = projectLocalAaPair({ enrollment: state.enrollment, ...state.facts })
  const assurance = createLocalAaExecutionAssurance(
    state.facts.processObservations,
    state.enrollment,
  )
  const terminal = projection.missing_pairs === 0 ? "completed" : reason
  const native = state.plan.schema === "goppi.local_aa_pair_plan.v2"
  return (native ? sealNativeAaResult : sealLocalAaPairResult)(
    {
      schema: native ? "goppi.local_aa_pair_result.v2" : "goppi.local_aa_pair_result.v1",
      ...(native ? { backend: "native" } : {}),
      alias: session.alias,
      aa_run_id: state.enrollment.aa_run_id,
      plan_digest: state.plan.content_digest,
      enrollment_digest: state.enrollment.content_digest,
      status: projection.missing_pairs === 0 ? "complete" : "partial",
      terminal_reason: terminal,
      process_observation_references: state.facts.processObservations.map((value) => ({
        attempt_id: value.receipt.attempt_id,
        observation_digest: value.content_digest,
      })),
      parsed_outcome_references: state.facts.parsedOutcomes.map((value) => ({
        verifier_attempt_id: value.verifier_attempt_id,
        outcome_digest: value.content_digest,
      })),
      projection,
      execution_assurance: assurance,
      limitations: createLocalAaLimitations({
        projection,
        executionAssurance: assurance,
        terminalReason: terminal,
      }),
    },
    session.key,
  )
}

function makeCompletion(session: Session, result: LocalAaPairResult): LocalAaPairCompletion {
  const native = result.schema === "goppi.local_aa_pair_result.v2"
  return (native ? sealNativeAaCompletion : sealLocalAaPairCompletion)(
    {
      schema: native ? "goppi.local_aa_pair_completion.v2" : "goppi.local_aa_pair_completion.v1",
      ...(native ? { backend: "native" } : {}),
      alias: session.alias,
      aa_run_id: result.aa_run_id,
      plan_digest: result.plan_digest,
      enrollment_digest: result.enrollment_digest,
      result_digest: result.content_digest,
      state: "committed",
    },
    session.key,
  )
}

function assertAuthoring(plan: LocalAaPairPlan, authoring: LocalAaPairPlanAuthoring): void {
  if (
    plan.authoring_digest !== calculateLocalAaAuthoringDigest(authoring) ||
    plan.authoring_reference !== authoring.approved_draft
  )
    throw new LocalAaError("LOCAL_AA_IDENTITY_CONFLICT")
}
function approvedBundle(enrollment: LocalAaPairEnrollment): ApprovedEvalsetBundle {
  return {
    evalset: enrollment.approved.evalset,
    receipt: enrollment.approved.approval_receipt,
    partition: enrollment.approved.partition_receipt,
    authoring: enrollment.approved.authoring_view,
  }
}
function ownerBinding(enrollment: LocalAaPairEnrollment) {
  return {
    alias: enrollment.alias,
    aa_run_id: enrollment.aa_run_id,
    enrollment_digest: enrollment.content_digest,
    arm_order: enrollment.arm_order,
  }
}
async function directoryExists(root: string, path: string): Promise<boolean> {
  return projectDirectoryExists(root, path)
}
