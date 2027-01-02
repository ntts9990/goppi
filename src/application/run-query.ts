import type { z } from "zod"
import { canonicalJson } from "../content-addressing/canonical-json.js"
import { LocalAliasSchema } from "../contracts/local-alias.js"
import { partitionForDevelopmentStage } from "../evalset/stage-partition.js"
import { loadApprovedEvalset } from "../evalset/storage.js"
import {
  assertNotRemovedGoppiDocumentVersion,
  assertNotRemovedGoppiDocumentWithPolicy,
  DocumentVersionError,
  V2_CONTINUE_UNSTATED_LOCK_ADVICE,
} from "../measurement/document-version.js"
import { PACKAGE_NAME, PACKAGE_VERSION } from "../package-info.js"
import {
  ProjectArtifactTooLargeError,
  ProjectReadBudgetExceededError,
  type ReadProjectByteBudget,
  readObservedProjectDirectory,
  readProjectFile,
  resolveOptionalProjectDirectoryWithIdentity,
} from "../project/artifacts.js"
import { ProjectConfigSchema } from "../project/contracts.js"
import { ProjectError } from "../project/errors.js"
import { isMissing } from "../project/private-filesystem.js"
import { loadStoredProposal } from "../proposals/load.js"
import { PiInstallationError } from "../runtime/pi-installation.js"
import { type ApplicationCommandResult, sealApplicationCommandResult } from "./command-contracts.js"
import { localRunViewCauses, unreadableLocalRunViewRefusal } from "./command-presentation.js"
import { projectExecutionState } from "./execution-state.js"
import { projectRunAttemptDiagnostics } from "./live-execution/attempt-diagnostics.js"
import {
  fixedProgramResumable,
  recordedFixedProgramVersion,
} from "./live-execution/fixed-program-version.js"
import { LocalIntegrityError, loadLocalIntegrityKey } from "./live-execution/integrity-key.js"
import {
  deriveLocalRunInventoryPresencePaths,
  LocalRunInventoryPresenceError,
  verifyLocalRunInventoryPresence,
} from "./live-execution/inventory-presence.js"
import { isLocalNativeCyclePlan, loadLocalCyclePlan } from "./live-execution/local-plan.js"
import { NativePiIdentityError } from "./live-execution/native-pi-identity.js"
import {
  calculateLocalNativeRequiredRuns,
  validateLocalNativePlanResources,
} from "./live-execution/native-preparation.js"
import {
  checkExecutionPolicy,
  hasReservationGate,
  PlanPolicyError,
} from "./live-execution/plan-policy.js"
import { validateLocalDockerPlanResources } from "./live-execution/preparation.js"
import { resolveLocalPlanReference } from "./live-execution/references.js"
import { defaultLocalRunAlias } from "./live-execution/run-alias.js"
import { projectLocalRunClassification } from "./live-execution/run-classification.js"
import { loadAuthenticatedRunEvidence } from "./live-execution/run-evidence.js"
import {
  loadLocalRunReservation,
  loadLocalRunResult,
  localRunResultExists,
} from "./live-execution/run-store.js"
import { loadAuthenticatedLocalRunView } from "./live-execution/run-view.js"
import {
  DiagnoseRunResultDataSchema,
  GetRunResultDataSchema,
  GetRunResultDataV2Schema,
  InspectProjectResultDataSchema,
  ReadQueryInputSchema,
  RunListResultDataSchema,
  type UsabilityReasonCode,
  ValidatePlanResultDataSchema,
} from "./usability-contracts.js"

const DIRECTORY_ENTRY_LIMIT = 10_000
const DIRECTORY_SCAN_LIMIT_MS = 5_000
const DEFAULT_PAGE_LIMIT = 50
const SMALL_ARTIFACT_MAX_BYTES = 64 * 1024
const QUERY_ARTIFACT_MAX_BYTES = 8 * 1024 * 1024
const QUERY_TOTAL_READ_BYTES = 64 * 1024 * 1024
const DIAGNOSTIC_REDACTION =
  "Identifiers only. This bundle carries digests, enumerated states and version strings; it has no field for prompts, model answers, verifier text, environment values or credentials."
const RESULTLESS_COVERAGE_REASONS = [
  "activity_unknown",
  "inventory_coverage_unavailable",
  "run_unfinished",
] as const

/**
 * Host facts a diagnostic bundle reports. They are injected rather than read from `process`
 * because this layer does not read globals, and because a bundle built from a recording should
 * report the host that produced it, not the one re-reading it.
 */
export type ReadQueryHost = Readonly<{
  readonly node_version: string
  readonly platform: string
}>

const UNKNOWN_HOST: ReadQueryHost = { node_version: "unknown", platform: "unknown" }

export async function executeReadQuery(
  root: string,
  input: unknown,
  host: ReadQueryHost = UNKNOWN_HOST,
): Promise<ApplicationCommandResult> {
  const query = ReadQueryInputSchema.parse(input)
  const budget: ReadProjectByteBudget = { remainingBytes: QUERY_TOTAL_READ_BYTES }
  try {
    switch (query.action) {
      case "inspect_project":
        return result("doctor", await inspectProject(root, budget))
      case "validate_plan":
        return result("config", await validatePlan(root, query.plan, budget))
      case "list_runs":
        return result("run", await listRuns(root, query, budget))
      case "get_run":
        try {
          return result(
            "run",
            await getRun(root, query.run_alias, budget, {
              unreadableView: "refuse",
              includeAttempts: query.include_attempts === true,
            }),
          )
        } catch (cause) {
          if (cause instanceof UnreadableLocalRunViewError)
            return unreadableLocalRunViewRefusal("run", cause.causes)
          throw cause
        }
      case "get_execution_state":
        return result(
          "run",
          projectExecutionState(
            query.run_alias,
            await getRun(root, query.run_alias, budget, { unreadableView: "invalid" }),
          ),
        )
      case "diagnose_run":
        return result("run", await diagnoseRun(root, query.run_alias, host, budget))
    }
  } catch (cause) {
    if (cause instanceof DocumentVersionError || cause instanceof PlanPolicyError)
      return documentVersionRefusal(query.action === "validate_plan" ? "config" : "run", cause)
    throw cause
  }
}

async function inspectProject(root: string, budget: ReadProjectByteBudget) {
  let state: "initialized" | "missing" | "invalid"
  let tooLarge = false
  let budgetExceeded = false
  try {
    ProjectConfigSchema.parse(
      JSON.parse(
        await readProjectFile(root, ".goppi/config.json", {
          maxBytes: SMALL_ARTIFACT_MAX_BYTES,
          budget,
        }),
      ),
    )
    state = "initialized"
  } catch (cause) {
    state = isMissing(cause) ? "missing" : "invalid"
    tooLarge = isArtifactTooLarge(cause)
    budgetExceeded = isReadBudgetExceeded(cause)
  }
  const executionReadiness = "unknown" as const
  const reasons: UsabilityReasonCode[] = [
    state === "missing"
      ? "project_missing"
      : state === "invalid"
        ? "project_invalid"
        : "project_initialized",
    budgetExceeded
      ? "query_read_budget_exceeded"
      : tooLarge
        ? "artifact_too_large"
        : "execution_readiness_unknown",
  ]
  return InspectProjectResultDataSchema.parse({
    schema: "goppi.inspect_project_result.v1",
    action: "inspect_project",
    assessment_status: state === "initialized" ? "complete" : "unavailable",
    reason_codes: sortedUnique(reasons),
    evidence_refs: state === "initialized" ? [".goppi/config.json"] : [],
    next_actions: state === "initialized" ? [{ action: "list_runs", arguments: {} }] : [],
    required_fields: [],
    requires_user_decision: false,
    project: { state },
    read_tools_ready: true,
    execution_readiness: executionReadiness,
    capabilities: { run_query: true, plan_validation: true, evaluation_available: false },
    checks: [
      { code: "project_config", status: state === "initialized" ? "pass" : "fail" },
      { code: "execution_prerequisites", status: "advisory" },
    ],
  })
}

type PlanCheckResult = z.infer<typeof ValidatePlanResultDataSchema>["checks"][number]
type PlanCheck = { -readonly [Key in keyof PlanCheckResult]: PlanCheckResult[Key] }

async function validatePlan(root: string, requestedPlan: string, budget: ReadProjectByteBudget) {
  let digest: string | undefined
  let backend: "native" | "docker" = "docker"
  const checks: PlanCheck[] = []
  let reason: UsabilityReasonCode = "plan_valid"
  try {
    const reference = await resolveLocalPlanReference(root, requestedPlan, {
      maxBytes: SMALL_ARTIFACT_MAX_BYTES,
      budget,
    })
    digest = reference.digest
    backend = reference.backend
  } catch (cause) {
    if (cause instanceof DocumentVersionError) throw cause
    reason = readFailureReason(
      cause,
      isMissing(cause) ? "plan_unavailable" : "plan_reference_invalid",
    )
    checks.push({ code: "plan", status: "fail" })
    return planValidationData(requestedPlan, undefined, false, reason, checks, backend)
  }
  try {
    const plan = await loadLocalCyclePlan(root, digest, backend, {
      maxBytes: QUERY_ARTIFACT_MAX_BYTES,
      budget,
    })
    await checkExecutionPolicy(root, plan, {}, "validate", { budget })
    checks.push({ code: "plan", status: "pass" })
    let approved: Awaited<ReturnType<typeof loadApprovedEvalset>>
    try {
      approved = await loadApprovedEvalset(`${root}/goppi.project.json`, plan.approved_draft, {
        maxBytes: QUERY_ARTIFACT_MAX_BYTES,
        budget,
      })
      checks.push({ code: "approved_evalset", status: "pass" })
    } catch (cause) {
      checks.push({ code: "approved_evalset", status: "fail" })
      return planValidationData(
        requestedPlan,
        digest,
        false,
        readFailureReason(cause, "plan_evalset_invalid"),
        checks,
        backend,
      )
    }
    let proposal: Awaited<ReturnType<typeof loadStoredProposal>>
    try {
      proposal = await loadStoredProposal(root, plan.proposal, {
        maxBytes: QUERY_ARTIFACT_MAX_BYTES,
        budget,
      })
      checks.push({ code: "proposal", status: "pass" })
    } catch (cause) {
      checks.push({ code: "proposal", status: "fail" })
      return planValidationData(
        requestedPlan,
        digest,
        false,
        readFailureReason(cause, "plan_proposal_invalid"),
        checks,
        backend,
      )
    }
    const assignedCases = (["same_batch", "held_in", "held_out"] as const).reduce(
      (count, stage) =>
        count +
        approved.partition.assignments.filter(
          (entry) => entry.split === partitionForDevelopmentStage(stage),
        ).length,
      0,
    )
    const native = isLocalNativeCyclePlan(plan)
    const requiredRuns = native
      ? calculateLocalNativeRequiredRuns(approved.partition.assignments, plan.repeats)
      : assignedCases * 2 * plan.repeats
    const withinBudget = requiredRuns <= proposal.manifest.constraints.rollout_budget.max_runs
    checks.push({
      code: "rollout_budget",
      status: withinBudget ? "pass" : native || plan.repeats > 1 ? "fail" : "advisory",
    })
    if (!withinBudget && (native || plan.repeats > 1))
      return planValidationData(
        requestedPlan,
        digest,
        false,
        "plan_rollout_budget_invalid",
        checks,
        backend,
      )
    try {
      const inventory = native
        ? (
            await validateLocalNativePlanResources(root, plan, {
              evalsetMaxBytes: QUERY_ARTIFACT_MAX_BYTES,
              readBudget: budget,
              approved,
              proposal,
            })
          ).inventory
        : await validateLocalDockerPlanResources(root, plan, {
            evalsetMaxBytes: QUERY_ARTIFACT_MAX_BYTES,
            readBudget: budget,
          })
      const target = inventory.files.find((file) => file.path === proposal.target.path)
      if (
        inventory.harness_version !== proposal.manifest.parent.harness_version ||
        canonicalJson(inventory.manifest) !== canonicalJson(proposal.manifest.parent.manifest) ||
        target?.digest !== proposal.target.before_digest
      ) {
        const proposalCheck = checks.find((check) => check.code === "proposal")
        if (proposalCheck !== undefined) proposalCheck.status = "fail"
        return planValidationData(
          requestedPlan,
          digest,
          false,
          "plan_proposal_invalid",
          checks,
          backend,
        )
      }
      checks.push({ code: "harness_resources", status: "pass" })
    } catch (cause) {
      // The user's Pi says nothing about the plan: a person installs Pi, or the check runs again
      // after another installation ends, and the plan stays as it is.
      if (cause instanceof PiInstallationError) {
        checks.push({ code: "pi_installation", status: "fail" })
        return planValidationData(requestedPlan, digest, false, cause.code, checks, backend, cause)
      }
      checks.push({ code: "harness_resources", status: "fail" })
      return planValidationData(
        requestedPlan,
        digest,
        false,
        readFailureReason(cause, "plan_resource_invalid"),
        checks,
        backend,
        cause instanceof NativePiIdentityError ? cause : undefined,
      )
    }
    return planValidationData(
      requestedPlan,
      digest,
      true,
      "plan_valid",
      checks,
      backend,
      undefined,
      plan.measurement_policy.schema === "goppi.measurement_policy.v3",
    )
  } catch (cause) {
    if (cause instanceof DocumentVersionError || cause instanceof PlanPolicyError) throw cause
    checks.push({ code: "plan", status: "fail" })
    reason = readFailureReason(cause, isMissing(cause) ? "plan_unavailable" : "plan_invalid")
    return planValidationData(requestedPlan, digest, false, reason, checks, backend)
  }
}

function planValidationData(
  requestedPlan: string,
  digest: string | undefined,
  valid: boolean,
  reason: UsabilityReasonCode,
  checks: readonly PlanCheck[],
  backend: "native" | "docker" = "docker",
  refusal?: PiInstallationError | NativePiIdentityError,
  comparison = false,
) {
  const piUnusable = refusal instanceof PiInstallationError
  const installPi = piUnusable && refusal.code !== "NATIVE_PI_RUNTIME_CHANGED"
  const nextActions = valid
    ? [
        {
          action: "evaluate" as const,
          arguments: {
            plan: requireValidPlanDigest(digest),
            ...(comparison ? { for_self_improvement_gate: false as const } : {}),
            run_alias: defaultLocalRunAlias(requireValidPlanDigest(digest)),
          },
        },
      ]
    : piUnusable
      ? [
          installPi
            ? { action: "install_pi" as const, arguments: {} }
            : { action: "validate_plan" as const, arguments: { plan: requestedPlan } },
        ]
      : [{ action: "edit_input" as const, arguments: { field: "plan" as const } }]
  return ValidatePlanResultDataSchema.parse({
    schema: "goppi.validate_plan_result.v1",
    action: "validate_plan",
    assessment_status: valid
      ? "complete"
      : piUnusable || reason === "plan_unavailable"
        ? "unavailable"
        : "rejected",
    reason_codes: sortedUnique(refusal === undefined ? [reason] : [reason, refusal.code]),
    evidence_refs:
      digest === undefined
        ? []
        : [`.goppi/${backend}-plans/${digest.slice("sha256:".length)}.json`],
    next_actions: nextActions,
    required_fields: [],
    requires_user_decision: valid || installPi,
    requested_plan: requestedPlan,
    ...(digest === undefined ? {} : { resolved_plan_digest: digest }),
    valid,
    execution_readiness: piUnusable ? "not_ready" : "unknown",
    checks,
    ...(refusal === undefined ? {} : { remediation: refusal.context.remediation }),
  })
}

function requireValidPlanDigest(digest: string | undefined): string {
  if (digest === undefined) throw new TypeError("VALID_PLAN_DIGEST_MISSING")
  return digest
}

async function listRuns(
  root: string,
  input: { readonly limit?: number | undefined; readonly cursor?: string | undefined },
  budget: ReadProjectByteBudget,
) {
  const limit = input.limit ?? DEFAULT_PAGE_LIMIT
  const after = decodeCursor(input.cursor)
  const aliases: string[] = []
  let entryLimitExceeded = false
  let scanLimitExceeded = false
  let invalidEntry = false
  let inventoryUnavailable = false
  try {
    const aliasDirectory = ".goppi/runs/by-alias"
    const observed = await resolveOptionalProjectDirectoryWithIdentity(root, aliasDirectory)
    if (observed !== undefined) {
      let visited = 0
      const deadline = performance.now() + DIRECTORY_SCAN_LIMIT_MS
      await readObservedProjectDirectory(observed, aliasDirectory, async (entries) => {
        for await (const entry of entries) {
          if (performance.now() > deadline) {
            scanLimitExceeded = true
            break
          }
          visited += 1
          if (visited > DIRECTORY_ENTRY_LIMIT) {
            entryLimitExceeded = true
            break
          }
          if (!entry.name.endsWith(".json")) {
            invalidEntry = true
            continue
          }
          const alias = entry.name.slice(0, -5)
          if (!LocalAliasSchema.safeParse(alias).success) {
            invalidEntry = true
            continue
          }
          aliases.push(alias)
        }
      })
    }
  } catch (cause) {
    if (
      !isMissing(cause) &&
      !(
        cause instanceof ProjectError &&
        ["PATH_INVALID", "PATH_SYMLINK_REJECTED", "PUBLICATION_SCAN_BUDGET_EXHAUSTED"].includes(
          cause.code,
        )
      )
    )
      throw cause
    // Only absence observed by the optional resolver is an empty inventory.
    inventoryUnavailable = true
    aliases.length = 0
  }
  aliases.sort()
  const eligible = aliases.filter((alias) => after === undefined || alias > after)
  const selected = eligible.slice(0, limit)
  const items = []
  let budgetExceeded = false
  for (const alias of selected) {
    const item = await runListItem(root, alias, budget)
    if (item.reason_codes.some((reason) => reason === "query_read_budget_exceeded")) {
      budgetExceeded = true
      // Retry this alias with a fresh page budget when earlier items provide a cursor.
      if (items.length === 0) items.push(item)
      break
    }
    items.push(item)
  }
  const inventoryIncomplete =
    entryLimitExceeded || scanLimitExceeded || budgetExceeded || inventoryUnavailable
  const assessmentIncomplete = inventoryIncomplete || invalidEntry
  const hasNext =
    !entryLimitExceeded &&
    !scanLimitExceeded &&
    !inventoryUnavailable &&
    items.length > 0 &&
    eligible.length > items.length
  const pageEnd = items.at(-1)?.run_alias
  const nextCursor = hasNext && pageEnd !== undefined ? encodeCursor(pageEnd) : undefined
  const reasons: UsabilityReasonCode[] = [
    ...(entryLimitExceeded ? (["run_directory_entry_limit_exceeded"] as const) : []),
    ...(scanLimitExceeded ? (["run_inventory_scan_limit_exceeded"] as const) : []),
    ...(invalidEntry ? (["run_directory_entry_invalid"] as const) : []),
    ...(inventoryUnavailable ? (["run_inventory_unavailable"] as const) : []),
    ...(budgetExceeded ? (["query_read_budget_exceeded"] as const) : []),
  ]
  const firstUse =
    !assessmentIncomplete &&
    aliases.length === 0 &&
    after === undefined &&
    (await inspectProject(root, budget)).project.state === "initialized"
  return RunListResultDataSchema.parse({
    schema: "goppi.run_list_result.v1",
    action: "list_runs",
    assessment_status: assessmentIncomplete ? "indeterminate" : "complete",
    reason_codes: sortedUnique(reasons),
    evidence_refs: firstUse
      ? [".goppi/config.json", ".goppi/runs/by-alias"]
      : [".goppi/runs/by-alias"],
    next_actions:
      nextCursor !== undefined
        ? [{ action: "list_runs", arguments: { limit, cursor: nextCursor } }]
        : firstUse
          ? [{ action: "try", arguments: {} }]
          : [],
    required_fields: [],
    requires_user_decision: firstUse,
    items,
    ...(nextCursor === undefined ? {} : { next_cursor: nextCursor }),
  })
}

async function runListItem(root: string, alias: string, budget: ReadProjectByteBudget) {
  let reservation: Awaited<ReturnType<typeof loadLocalRunReservation>>
  try {
    reservation = await loadLocalRunReservation(root, alias, {
      maxBytes: SMALL_ARTIFACT_MAX_BYTES,
      budget,
    })
  } catch (cause) {
    return {
      run_alias: alias,
      storage_state: "invalid" as const,
      assessment_status: "indeterminate" as const,
      activity: "unknown" as const,
      reason_codes: [readFailureReason(cause, "run_reservation_invalid")] as const,
    }
  }
  let resultExists: boolean
  try {
    resultExists = await localRunResultExists(root, reservation.run_id)
  } catch {
    return {
      run_alias: alias,
      run_id: reservation.run_id,
      storage_state: "invalid" as const,
      assessment_status: "indeterminate" as const,
      activity: "unknown" as const,
      reason_codes: ["run_result_invalid"] as const,
    }
  }
  if (!resultExists) {
    try {
      const assessment = await assessResultlessLocalRun(root, reservation, budget)
      return {
        run_alias: alias,
        run_id: reservation.run_id,
        storage_state: "reserved" as const,
        assessment_status: resultlessAssessmentStatus(assessment),
        activity: "unknown" as const,
        reason_codes: assessment.reason_codes,
      }
    } catch (cause) {
      if (cause instanceof DocumentVersionError) {
        return {
          run_alias: alias,
          run_id: reservation.run_id,
          storage_state: "invalid" as const,
          assessment_status: "indeterminate" as const,
          activity: "unknown" as const,
          reason_codes: ["VERSION_NOT_READ"] as const,
          remediation: cause.remediation,
        }
      }
      throw cause
    }
  }
  try {
    const key = await loadLocalIntegrityKey(root, {
      create: false,
      maxBytes: SMALL_ARTIFACT_MAX_BYTES,
      budget,
    })
    const completed = await loadLocalRunResult(root, alias, key, {
      reservationMaxBytes: SMALL_ARTIFACT_MAX_BYTES,
      resultMaxBytes: QUERY_ARTIFACT_MAX_BYTES,
      readBudget: budget,
    })
    const evidenceContext = await loadAuthenticatedRunEvidence(root, completed, key, {
      maxBytes: QUERY_ARTIFACT_MAX_BYTES,
      budget,
    })
    return {
      run_alias: alias,
      run_id: reservation.run_id,
      storage_state: "complete" as const,
      assessment_status: "complete" as const,
      activity: "unknown" as const,
      result_schema: completed.schema,
      classification:
        evidenceContext.kind === "comparison"
          ? evidenceContext.comparison.result
          : projectLocalRunClassification(completed).classification,
      reason_codes: ["run_result_complete"] as const,
    }
  } catch (cause) {
    if (cause instanceof DocumentVersionError) {
      return {
        run_alias: alias,
        run_id: reservation.run_id,
        storage_state: "invalid" as const,
        assessment_status: "indeterminate" as const,
        activity: "unknown" as const,
        reason_codes: ["VERSION_NOT_READ"] as const,
        remediation: cause.remediation,
      }
    }
    return {
      run_alias: alias,
      run_id: reservation.run_id,
      storage_state: "invalid" as const,
      assessment_status: "indeterminate" as const,
      activity: "unknown" as const,
      reason_codes: [completedRunFailureReason(cause)] as const,
    }
  }
}

/** The stored result is authentic, but this version cannot read the view that it made of it. */
class UnreadableLocalRunViewError extends Error {
  constructor(readonly causes: readonly string[]) {
    super("LOCAL_RUN_VIEW_UNREADABLE")
    this.name = "UnreadableLocalRunViewError"
  }
}

async function getRun(
  root: string,
  alias: string,
  budget: ReadProjectByteBudget,
  options: Readonly<{
    /** `refuse` throws `UnreadableLocalRunViewError`; `invalid` reports the result as invalid. */
    unreadableView: "refuse" | "invalid"
    includeAttempts?: boolean
  }>,
) {
  const { unreadableView, includeAttempts = false } = options
  let reservation: Awaited<ReturnType<typeof loadLocalRunReservation>>
  try {
    reservation = await loadLocalRunReservation(root, alias, {
      maxBytes: SMALL_ARTIFACT_MAX_BYTES,
      budget,
    })
  } catch (cause) {
    const missing = isMissing(cause)
    return getRunResult(
      {
        schema: "goppi.run_get_result.v1",
        action: "get_run",
        assessment_status: missing ? "unavailable" : "indeterminate",
        reason_codes: [
          missing ? "run_not_found" : readFailureReason(cause, "run_reservation_invalid"),
        ],
        evidence_refs: [],
        next_actions: missing ? [{ action: "list_runs", arguments: {} }] : [],
        required_fields: [],
        requires_user_decision: false,
        storage_state: missing ? "missing" : "invalid",
        activity: "unknown",
      },
      includeAttempts,
    )
  }
  const summary = {
    ...(reservation.backend === "native" ? { backend: "native" as const } : {}),
    run_alias: reservation.alias,
    run_id: reservation.run_id,
    plan_digest: reservation.plan_digest,
  }
  let resultExists: boolean
  try {
    resultExists = await localRunResultExists(root, reservation.run_id)
  } catch {
    return getRunResult(
      {
        schema: "goppi.run_get_result.v1",
        action: "get_run",
        assessment_status: "indeterminate",
        reason_codes: ["run_result_invalid"],
        evidence_refs: [`.goppi/runs/by-alias/${alias}.json`],
        next_actions: [],
        required_fields: [],
        requires_user_decision: false,
        reservation: summary,
        storage_state: "invalid",
        activity: "unknown",
      },
      includeAttempts,
    )
  }
  if (!resultExists) {
    const assessment = await assessResultlessLocalRun(root, reservation, budget)
    return getRunResult(
      {
        schema: "goppi.run_get_result.v1",
        action: "get_run",
        assessment_status: resultlessAssessmentStatus(assessment),
        reason_codes: assessment.reason_codes,
        evidence_refs: [
          `.goppi/runs/by-alias/${alias}.json`,
          ...(assessment.marker === undefined ? [] : [assessment.marker]),
        ].sort(),
        next_actions: resultlessNextActions(assessment, reservation.plan_digest, alias),
        ...(assessment.reason_codes.includes("gate_lock_missing")
          ? { remediation: V2_CONTINUE_UNSTATED_LOCK_ADVICE }
          : {}),
        required_fields: [],
        requires_user_decision: assessment.resumable,
        reservation: summary,
        storage_state: "reserved",
        activity: "unknown",
      },
      includeAttempts,
    )
  }
  try {
    const { result: completed, view } = await loadAuthenticatedLocalRunView(root, alias, "gate", {
      keyMaxBytes: SMALL_ARTIFACT_MAX_BYTES,
      reservationMaxBytes: SMALL_ARTIFACT_MAX_BYTES,
      resultMaxBytes: QUERY_ARTIFACT_MAX_BYTES,
      maxArtifactBytes: QUERY_ARTIFACT_MAX_BYTES,
      readBudget: budget,
    })
    assertNotRemovedGoppiDocumentVersion(view)
    const causes = localRunViewCauses(view)
    if (causes !== undefined) throw new UnreadableLocalRunViewError(causes)
    return getRunResult(
      {
        schema: "goppi.run_get_result.v1",
        action: "get_run",
        assessment_status: "complete",
        reason_codes: ["run_result_complete"],
        evidence_refs: [runResultEvidenceRef(reservation.run_id)],
        next_actions: [{ action: "review_result", arguments: { run_alias: alias } }],
        required_fields: [],
        requires_user_decision: false,
        reservation: summary,
        storage_state: "complete",
        activity: "unknown",
        view,
      },
      includeAttempts,
      completed,
    )
  } catch (cause) {
    if (cause instanceof DocumentVersionError) throw cause
    if (cause instanceof UnreadableLocalRunViewError && unreadableView === "refuse") throw cause
    return getRunResult(
      {
        schema: "goppi.run_get_result.v1",
        action: "get_run",
        assessment_status: "indeterminate",
        reason_codes: [completedRunFailureReason(cause)],
        evidence_refs: [`.goppi/runs/by-alias/${alias}.json`],
        next_actions: [],
        required_fields: [],
        requires_user_decision: false,
        reservation: summary,
        storage_state: "invalid",
        activity: "unknown",
      },
      includeAttempts,
    )
  }
}

function getRunResult(
  input: Record<string, unknown>,
  includeAttempts: boolean,
  completed?: Awaited<ReturnType<typeof loadLocalRunResult>>,
) {
  if (!includeAttempts) return GetRunResultDataSchema.parse(input)
  return GetRunResultDataV2Schema.parse({
    ...input,
    schema: "goppi.run_get_result.v2",
    attempt_diagnostics: projectRunAttemptDiagnostics(completed),
  })
}

function result(command: "doctor" | "config" | "run", data: unknown): ApplicationCommandResult {
  return sealApplicationCommandResult({
    schema: "goppi.command_result.v1",
    command,
    status: "success",
    code: "COMMAND_COMPLETED",
    exit_code: 0,
    data,
    human_review: "required",
    merge_authorized: false,
    revert_authorized: false,
  })
}

function documentVersionRefusal(
  command: "config" | "run",
  cause: DocumentVersionError | PlanPolicyError,
): ApplicationCommandResult {
  return sealApplicationCommandResult({
    schema: "goppi.command_result.v1",
    command,
    status: "refused",
    code: "COMMAND_INPUT_INVALID",
    exit_code: 3,
    data: {
      failure_code: cause.code,
      message: cause.message,
      remediation: cause.remediation,
    },
    human_review: "required",
    merge_authorized: false,
    revert_authorized: false,
  })
}

function encodeCursor(alias: string): string {
  return Buffer.from(JSON.stringify({ v: 1, after: alias }), "utf8").toString("base64url")
}

/**
 * A read query argument that names nothing this project returned, such as a cursor no page of the
 * run list named: the caller's input, not stored evidence, is wrong.
 */
export class ReadQueryArgumentError extends TypeError {
  readonly argument = "cursor"

  constructor() {
    super("RUN_CURSOR_INVALID")
    this.name = "ReadQueryArgumentError"
  }
}

function decodeCursor(cursor: string | undefined): string | undefined {
  if (cursor === undefined) return undefined
  let decoded: unknown
  try {
    decoded = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"))
  } catch {
    throw new ReadQueryArgumentError()
  }
  if (
    typeof decoded !== "object" ||
    decoded === null ||
    Reflect.ownKeys(decoded).length !== 2 ||
    !("v" in decoded) ||
    decoded.v !== 1 ||
    !("after" in decoded) ||
    typeof decoded.after !== "string"
  )
    throw new ReadQueryArgumentError()
  return decoded.after
}

function sortedUnique<T extends string>(values: readonly T[]): T[] {
  return [...new Set(values)].sort()
}

function isArtifactTooLarge(cause: unknown): boolean {
  return cause instanceof ProjectArtifactTooLargeError
}

function isReadBudgetExceeded(cause: unknown): boolean {
  return cause instanceof ProjectReadBudgetExceededError
}

function readFailureReason(cause: unknown, fallback: UsabilityReasonCode): UsabilityReasonCode {
  if (isReadBudgetExceeded(cause)) return "query_read_budget_exceeded"
  if (isArtifactTooLarge(cause)) return "artifact_too_large"
  return fallback
}

function completedRunFailureReason(cause: unknown): UsabilityReasonCode {
  if (isMissing(cause)) return "run_result_unavailable"
  const integrity =
    cause instanceof Error &&
    (cause.message.startsWith("LOCAL_INTEGRITY_") ||
      cause.message === "LOCAL_RUN_FIXED_PROGRAM_EVIDENCE_UNVERIFIED")
  return readFailureReason(
    cause,
    integrity ? "integrity_material_unavailable" : "run_result_invalid",
  )
}

async function isResultlessComparison(
  root: string,
  reservation: Awaited<ReturnType<typeof loadLocalRunReservation>>,
  budget: ReadProjectByteBudget,
): Promise<boolean | undefined> {
  const planDir = reservation.backend === "native" ? ".goppi/native-plans" : ".goppi/docker-plans"
  const relativePath = `${planDir}/${reservation.plan_digest.slice("sha256:".length)}.json`
  let raw: string
  try {
    raw = await readProjectFile(root, relativePath, {
      maxBytes: QUERY_ARTIFACT_MAX_BYTES,
      budget,
    })
  } catch (cause) {
    if (isMissing(cause)) return
    if (isReadBudgetExceeded(cause) || isArtifactTooLarge(cause)) throw cause
    return
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return
  }
  assertNotRemovedGoppiDocumentWithPolicy(parsed)
  if (
    reservation.schema === "goppi.local_run_reservation.v3" &&
    reservation.for_self_improvement_gate !== true
  ) {
    const plan = await loadLocalCyclePlan(root, reservation.plan_digest, reservation.backend, {
      maxBytes: QUERY_ARTIFACT_MAX_BYTES,
      budget,
    })
    if (plan.measurement_policy.schema === "goppi.measurement_policy.v3") {
      await checkExecutionPolicy(root, plan, {}, "validate", { budget })
      return true
    }
  }
  return false
}

async function assessResultlessLocalRun(
  root: string,
  reservation: Awaited<ReturnType<typeof loadLocalRunReservation>>,
  budget: ReadProjectByteBudget,
): Promise<
  | Readonly<{
      resumable: true
      comparison: boolean
      marker: string
      reason_codes: readonly UsabilityReasonCode[]
    }>
  | Readonly<{ resumable: false; marker?: string; reason_codes: readonly UsabilityReasonCode[] }>
> {
  try {
    const comparison = (await isResultlessComparison(root, reservation, budget)) === true
    if (reservation.schema !== "goppi.local_run_reservation.v3")
      return { resumable: false, reason_codes: RESULTLESS_COVERAGE_REASONS }
    const key = await loadLocalIntegrityKey(root, {
      create: false,
      maxBytes: SMALL_ARTIFACT_MAX_BYTES,
      budget,
    })
    const presence = await verifyLocalRunInventoryPresence(root, reservation, key, budget)
    const marker = deriveLocalRunInventoryPresencePaths(reservation).marker
    if (!comparison && !(await hasReservationGate(root, reservation, { budget })))
      return {
        resumable: false,
        marker,
        reason_codes: ["activity_unknown", "gate_lock_missing", "run_unfinished"],
      }
    // The resume the cycle would refuse is not offered; the same plan can run under a new alias.
    if (!fixedProgramResumable(recordedFixedProgramVersion(presence, reservation)))
      return {
        resumable: false,
        marker,
        reason_codes: ["activity_unknown", "run_fixed_program_changed", "run_unfinished"],
      }
    return {
      resumable: true,
      comparison,
      marker,
      reason_codes: ["activity_unknown", "run_unfinished"],
    }
  } catch (cause) {
    if (
      !isReadBudgetExceeded(cause) &&
      !isArtifactTooLarge(cause) &&
      !(cause instanceof LocalIntegrityError) &&
      !(cause instanceof LocalRunInventoryPresenceError)
    )
      throw cause
    return {
      resumable: false,
      reason_codes: sortedUnique([
        ...RESULTLESS_COVERAGE_REASONS,
        ...(isReadBudgetExceeded(cause) ? (["query_read_budget_exceeded"] as const) : []),
      ]),
    }
  }
}

/**
 * Only a v3 reservation with authenticated live inventory reaches this guidance. Its own sealed
 * plan is the sole identity-preserving resume input, and the action remains human-gated because
 * this read projection cannot observe process liveness or prior charges.
 */
function resumeReservedRun(planDigest: string, alias: string, comparison: boolean) {
  return {
    action: "evaluate" as const,
    arguments: {
      plan: planDigest,
      run_alias: alias,
      ...(comparison ? { for_self_improvement_gate: false as const } : {}),
    },
  }
}

/** A resultless run's next action: its one resume, or a new alias for a run that cannot resume. */
function resultlessNextActions(
  assessment: Awaited<ReturnType<typeof assessResultlessLocalRun>>,
  planDigest: string,
  alias: string,
) {
  if (assessment.resumable) return [resumeReservedRun(planDigest, alias, assessment.comparison)]
  return assessment.reason_codes.includes("run_fixed_program_changed")
    ? [{ action: "edit_input" as const, arguments: { field: "run_alias" as const } }]
    : []
}

/** Unfinished when it is known how the run stands, as a changed-program run's verified marker says. */
function resultlessAssessmentStatus(
  assessment: Awaited<ReturnType<typeof assessResultlessLocalRun>>,
) {
  return assessment.resumable ||
    assessment.reason_codes.includes("run_fixed_program_changed") ||
    assessment.reason_codes.includes("gate_lock_missing")
    ? ("unfinished" as const)
    : ("indeterminate" as const)
}

function runResultEvidenceRef(runId: string): string {
  return `.goppi/runs/${runId.slice("sha256:".length)}/local-result.json`
}

/**
 * Builds the support bundle for one run.
 *
 * Every value here is copied field by field into a `.strict()` shape whose members are digests,
 * enumerated states and version strings. Nothing is spread from a parsed artifact, so a field
 * added to a reservation or a result later cannot ride along into a bundle a person is about to
 * send somewhere. The redaction sentence is part of the contract rather than a comment, so a
 * reader of the file knows what it does and does not contain without reading this function.
 *
 * It reports what it could not read instead of omitting it: an unreadable reservation is
 * `invalid` with the reason that names why, never `missing`.
 */
async function diagnoseRun(
  root: string,
  alias: string,
  host: ReadQueryHost,
  budget: ReadProjectByteBudget,
) {
  const tool = {
    name: PACKAGE_NAME,
    version: PACKAGE_VERSION,
    node_version: host.node_version,
    platform: host.platform,
  }
  const base = {
    schema: "goppi.diagnostic_bundle.v1",
    action: "diagnose_run",
    tool,
    run_alias: alias,
    activity: "unknown",
    next_actions: [],
    required_fields: [],
    requires_user_decision: false,
    redaction: DIAGNOSTIC_REDACTION,
  } as const
  const projectConfigDigest = await readProjectConfigDigest(root, budget)
  const project =
    projectConfigDigest === undefined ? {} : { project_config_digest: projectConfigDigest }

  let reservation: Awaited<ReturnType<typeof loadLocalRunReservation>>
  try {
    reservation = await loadLocalRunReservation(root, alias, {
      maxBytes: SMALL_ARTIFACT_MAX_BYTES,
      budget,
    })
  } catch (cause) {
    const missing = isMissing(cause)
    return DiagnoseRunResultDataSchema.parse({
      ...base,
      ...project,
      assessment_status: missing ? "unavailable" : "indeterminate",
      reason_codes: [
        missing ? "run_not_found" : readFailureReason(cause, "run_reservation_invalid"),
      ],
      evidence_refs: missing ? [] : [`.goppi/runs/by-alias/${alias}.json`],
      storage_state: missing ? "missing" : "invalid",
      ...(missing ? { next_actions: [{ action: "list_runs", arguments: {} }] } : {}),
    })
  }
  const identity = {
    run_id: reservation.run_id,
    reservation: {
      plan_digest: reservation.plan_digest,
      execution_identity_digest: reservation.execution_identity_digest,
      workspace_namespace: reservation.workspace_namespace,
      baseline_snapshot_digest: reservation.baseline_snapshot_digest,
      candidate_snapshot_digest: reservation.candidate_snapshot_digest,
    },
  }
  const evidence = [`.goppi/runs/by-alias/${alias}.json`]

  let resultExists: boolean
  try {
    resultExists = await localRunResultExists(root, reservation.run_id)
  } catch {
    return DiagnoseRunResultDataSchema.parse({
      ...base,
      ...project,
      ...identity,
      assessment_status: "indeterminate",
      reason_codes: ["run_result_invalid"],
      evidence_refs: evidence,
      storage_state: "invalid",
    })
  }
  if (!resultExists) {
    const assessment = await assessResultlessLocalRun(root, reservation, budget)
    return DiagnoseRunResultDataSchema.parse({
      ...base,
      ...project,
      ...identity,
      assessment_status: resultlessAssessmentStatus(assessment),
      reason_codes: assessment.reason_codes,
      evidence_refs: [
        ...evidence,
        ...(assessment.marker === undefined ? [] : [assessment.marker]),
      ].sort(),
      next_actions: resultlessNextActions(assessment, reservation.plan_digest, alias),
      ...(assessment.reason_codes.includes("gate_lock_missing")
        ? { remediation: V2_CONTINUE_UNSTATED_LOCK_ADVICE }
        : {}),
      requires_user_decision: assessment.resumable,
      storage_state: "reserved",
    })
  }
  try {
    const key = await loadLocalIntegrityKey(root, {
      create: false,
      maxBytes: SMALL_ARTIFACT_MAX_BYTES,
      budget,
    })
    const completed = await loadLocalRunResult(root, alias, key, {
      reservationMaxBytes: SMALL_ARTIFACT_MAX_BYTES,
      resultMaxBytes: QUERY_ARTIFACT_MAX_BYTES,
      readBudget: budget,
    })
    const evidenceContext = await loadAuthenticatedRunEvidence(root, completed, key, {
      maxBytes: QUERY_ARTIFACT_MAX_BYTES,
      budget,
    })
    return DiagnoseRunResultDataSchema.parse({
      ...base,
      ...project,
      ...identity,
      assessment_status: "complete",
      reason_codes: ["run_result_complete"],
      evidence_refs: [...evidence, runResultEvidenceRef(reservation.run_id)].sort(),
      next_actions: [{ action: "review_result", arguments: { run_alias: alias } }],
      storage_state: "complete",
      outcome: {
        result_schema: completed.schema,
        classification:
          evidenceContext.kind === "comparison"
            ? evidenceContext.comparison.result
            : projectLocalRunClassification(completed).classification,
      },
    })
  } catch (cause) {
    if (cause instanceof DocumentVersionError) throw cause
    return DiagnoseRunResultDataSchema.parse({
      ...base,
      ...project,
      ...identity,
      assessment_status: "indeterminate",
      reason_codes: [completedRunFailureReason(cause)],
      evidence_refs: evidence,
      storage_state: "invalid",
    })
  }
}

async function readProjectConfigDigest(
  root: string,
  budget: ReadProjectByteBudget,
): Promise<string | undefined> {
  try {
    return ProjectConfigSchema.parse(
      JSON.parse(
        await readProjectFile(root, ".goppi/config.json", {
          maxBytes: SMALL_ARTIFACT_MAX_BYTES,
          budget,
        }),
      ),
    ).content_digest
  } catch {
    return undefined
  }
}
