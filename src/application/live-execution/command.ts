import { z } from "zod"
import { LocalAliasSchema } from "../../contracts/local-alias.js"
import {
  OPENAI_COMPATIBLE_PROVIDER,
  OpenAiCompatibleEndpointSchema,
  PiModelIdSchema,
  PiProviderIdSchema,
  ProviderCredentialEnvNameSchema,
} from "../../contracts/pi-provider.js"
import type { DevelopmentStage } from "../../contracts/stage.js"
import { CANDIDATE_JSON_SCORER_ID } from "../../evalset/candidate-call-contracts.js"
import {
  approveLocalEvalset,
  authorLocalEvalset,
  LocalEvalsetApprovalSpecSchema,
  loadFrozenLocalExploreCases,
  prepareLocalEvalsetApprovalWorksheet,
} from "../../evalset/local-authoring.js"
import { LocalEvalsetAuthoringError } from "../../evalset/local-authoring-error.js"
import { splitSaltView, unreadableSplitSaltRecord } from "../../evalset/split-salt.js"
import {
  developmentStageCaseIds,
  orderedDevelopmentStageCaseIds,
} from "../../evalset/stage-partition.js"
import {
  type ApprovedEvalsetBundle,
  enforceSplitAssignmentBoundary,
  loadApprovedEvalset,
} from "../../evalset/storage.js"
import {
  ComparisonGatePayloadSchema,
  GateClaimPolicyPayloadSchema,
} from "../../evidence/gate-claim-policy.js"
import {
  assertNotRemovedGoppiDocumentWithPolicy,
  COMPARISON_POLICY_SCHEMA_V3,
  DocumentVersionError,
} from "../../measurement/document-version.js"
import { MeasurementPolicyV2Schema } from "../../measurement/policy.js"
import { PACKAGE_VERSION } from "../../package-info.js"
import { readProjectFile } from "../../project/artifacts.js"
import {
  assertNativeAutomationAllowed,
  NativeAutomationPolicyError,
} from "../../project/automation-policy.js"
import { shellSingleQuote } from "../../project/display-text.js"
import { writeImmutableProjectJson } from "../../project/immutable-artifacts.js"
import { loadStoredProposal } from "../../proposals/load.js"
import {
  CLAUDE_CODE_NATIVE_VERSIONS,
  CLAUDE_CODE_NEWEST_NATIVE_VERSION,
} from "../../runner/claude-code-native-versions.js"
import { resolveDockerExecutable, runDockerCli } from "../../runtime/docker-cli.js"
import { NativeMaterialError } from "../../runtime/native-material.js"
import { SUPPORTED_NODE_TEXT } from "../../runtime/node-version.js"
import { PiInstallationError } from "../../runtime/pi-installation.js"
import { inspectBaselineActivity } from "../baseline-discovery/activity-inspection.js"
import {
  BaselinePlanAuthoringInputError,
  draftNativeBaselinePlan,
} from "../baseline-discovery/authoring.js"
import {
  createBaselineExecuteOutput,
  createBaselineInspectOutput,
  createBaselinePrepareOutput,
} from "../baseline-discovery/command-output.js"
import {
  BaselineDiscoveryPlanAuthoringSchema,
  type BaselineProgressEvent,
} from "../baseline-discovery/contracts.js"
import {
  executeBaselineDiscovery,
  inspectBaselineDiscovery,
  loadAuthenticatedBaselineDiscoveryControlSource,
  prepareBaselineDiscovery,
  readStoredBaselineResult,
} from "../baseline-discovery/service.js"
import {
  checkPreparedBaselineVerifierControls,
  reconcileBaselineActivity,
} from "../baseline-discovery/verifier-control-service.js"
import { CodexSkillSetupError, executeCodexSkillSetup } from "../codex-skill-setup.js"
import type { ApplicationCommandRequest } from "../command-contracts.js"
import { localRunViewCauses, unreadableLocalRunViewFailure } from "../command-presentation.js"
import {
  ComparisonViewSchema,
  type EosaGateCheckView,
  withEosaGateCheck,
} from "../comparison-view.js"
import { type EosaCheckRequest, runV4EosaCheck } from "../eosa-check.js"
import { ApplicationError } from "../errors.js"
import {
  exportEvalsetAuthoring,
  verifyEvalsetAuthoringExchange,
} from "../evalset-authoring-exchange.js"
import { generateEvalsetProposal, loadMatchingGeneration } from "../evalset-generation.js"
import { type FieldIssue, fieldPaths } from "../field-paths.js"
import type { LocalCommandOutcome, LocalCommandPort } from "../local-command.js"
import { executeAssessmentCommand } from "../offline-assessment/command.js"
import { OfflineAssessmentError } from "../offline-assessment/errors.js"
import { exportOperatorAnswerAssessment } from "../offline-assessment/exchange-export.js"
import {
  OperatorAnswerExchangeVerifyError,
  verifyOperatorAnswerAssessmentExchange,
} from "../offline-assessment/exchange-verify.js"
import {
  EXTERNAL_PAIRED_REMEDIATIONS,
  ExternalPairedError,
} from "../offline-assessment/external-paired-refusals.js"
import { ReviewedAnswerExchangeVerifyError } from "../offline-assessment/reviewed-exchange-verify.js"
import { compareAuthenticatedStoredOperatorAnswerAssessments } from "../offline-assessment/service.js"
import { ProjectNotFoundError, projectNotFound } from "../project-absence.js"
import { localPlanArmOrderView } from "./arm-order-view.js"
import { baselineFailureSource } from "./baseline-failure-source-binding.js"
import {
  type LocalExecutionProgressEvent,
  reportLocalExecutionProgress,
  throwIfLocalExecutionCancelled,
} from "./cancellation.js"
import {
  type LocalProviderCredentialRequest,
  normalizeLocalProviderCredential,
} from "./credentials.js"
import { sealedPlanLimitations } from "./criteria.js"
import { runLocalDockerCycle, runLocalNativeCycle } from "./cycle.js"
import { initLocalExample, LocalExampleScenarioSchema } from "./example.js"
import { LocalRunFixedProgramChangedError } from "./fixed-program-version.js"
import { LocalIntegrityError } from "./integrity-key.js"
import { resolveIsolatedScorerPlanProgram } from "./isolated-scorer-program.js"
import { ClaudeAccountError, requireClaudeApiKeyRunner } from "./native-claude-account.js"
import { resolveProjectClaudeCredential } from "./native-claude-preview.js"
import {
  createLocalNativeCyclePlan,
  loadLocalNativeCyclePlan,
  parseLocalNativeCyclePlanAuthoring,
  storeLocalNativeCyclePlan,
} from "./native-plan.js"
import {
  validateLocalNativePlanExecutables,
  validateLocalNativePlanResources,
} from "./native-preparation.js"
import {
  readNativeBaselineProfileInfo,
  readNativeClaudeAccountProfileInfo,
  readNativeClaudeProfileInfo,
  readNativeProfileInfo,
} from "./native-profile-info.js"
import {
  authorPairedPlanDraft,
  isPairedPlanCliCaseId,
  PairedPlanDraftError,
} from "./paired-plan-authoring.js"
import {
  assertInputTypesUsable,
  assertPiModelDeclaration,
  PiModelDeclarationError,
} from "./pi-declared-model.js"
import {
  PI_MODEL_OPTION_NAMES,
  PI_MODEL_OPTION_USAGE,
  type PiModelOptions,
  parsePiModelOptions,
} from "./pi-model-options.js"
import {
  assertDockerPlanDocumentVersions,
  createLocalDockerCyclePlan,
  LocalDockerCyclePlanAuthoringSchema,
  loadLocalDockerCyclePlan,
  storeLocalDockerCyclePlan,
} from "./plan.js"
import {
  checkPolicyAuthoring,
  comparisonCaseLimitations,
  PlanPolicyError,
  sealedComparisonLock,
} from "./plan-policy.js"
import { validateLocalDockerPlanResources } from "./preparation.js"
import { authorProposalDraft } from "./proposal-authoring.js"
import {
  AnyLocalProposalImportSpecSchema,
  importLocalProposal,
  LocalProposalImportError,
} from "./proposal-import.js"
import { localReferenceExists, resolveLocalReference, storeLocalReference } from "./references.js"
import { defaultLocalRunAlias } from "./run-alias.js"
import {
  baselineRunFailure,
  cycleRunFailure,
  keySearchFailure,
  type RunFailure,
} from "./run-failure.js"
import { loadAuthenticatedLocalRunView } from "./run-view.js"

export type { BaselineProgressEvent } from "../baseline-discovery/contracts.js"
export type { LocalExecutionProgressEvent } from "./cancellation.js"

const PROFILE_INPUT_REMEDIATION =
  "Use one of the exact profile forms shown by `goppi config --help`. `config plan profile` accepts profile options, not `--spec`; it does not seal a paired plan or prepare a baseline."
const BASELINE_PLAN_DRAFT_REMEDIATION = `Use the exact \`goppi config baseline-plan draft\` syntax with an explicit --provider, --model, --credential-env (and --endpoint <https-url> for openai_compatible), safe aliases or digest, attempts from 1 through 400, a positive plain decimal cost, and a nonempty private project-relative verifier file of at most 65,536 UTF-8 bytes. Model facts for openai_compatible: ${PI_MODEL_OPTION_USAGE}.`
const BASELINE_PREPARE_INPUT_REMEDIATION =
  "Use goppi baseline prepare --spec <private-baseline-plan.json> --run <alias> with a strict project-relative baseline-discovery authoring spec. For a new model call, use Pi with openai_compatible and an explicit HTTPS endpoint."
const PAIRED_PLAN_IN_BASELINE_REMEDIATION =
  "This is a paired-cycle plan, not a baseline-discovery authoring spec. Create a separate private baseline spec with goppi config baseline-plan draft, then use goppi baseline prepare --spec <private-baseline-plan.json> --run <alias>."
const PAIRED_CYCLE_PLAN_SCHEMA =
  /^goppi\.local_(?:native|docker)_cycle_plan(?:_authoring)?\.v[1-9]\d*$/
const EXPORT_ASSESSMENT_ARGUMENT_REMEDIATION =
  "Use goppi evalset export-assessment --assessment <safe-id> --output <new-normalized-absolute-directory>."
const VERIFY_ASSESSMENT_EXCHANGE_ARGUMENT_REMEDIATION =
  "Use goppi evalset verify-assessment-exchange --input <normalized-absolute-directory>."
const CANDIDATE_CALL_NONCE_REMEDIATION =
  "Remove commitment_nonce from every cases[].candidate_call; invalid_fields lists up to eight of them. goppi evalset draft generates each call's private 256-bit nonce and stores it under .goppi/authoring/private/; a nonce written in the spec is refused."
const SPLIT_CHANGE_WARNING =
  "Changing the salt or confirm_fraction changes the split of existing cases; if this evaluation set already has candidate results, use a new evalset_id."
const EVALSET_ID_REMEDIATION =
  "Use an evalset_id of 1 to 128 characters from A-Z, a-z, 0-9, '.', '_' and '-' that starts with a letter or digit; it also names the draft's local alias. Nothing was written."
const SPLIT_SALT_SUPPLIED_REMEDIATION = `Remove split_policy.salt from this curated_development spec, then draft again. goppi evalset draft generates a private 32-byte random salt, keeps it for this evalset_id under .goppi/authoring/private/split-salts/ and writes it only to private files. A salt written in the spec can be guessed from the split_policy_digest that exports publish, which reveals the split of any guessed case ID; only a synthetic_fixture spec may fix its salt. If a draft already uses this evalset_id, approve that draft as it is or use a new evalset_id. ${SPLIT_CHANGE_WARNING}`
const DIRECT_SPEC_MAX_BYTES = 8 * 1024 * 1024

export type LocalDockerCommandPortOptions = Readonly<{
  codexSkillAssetUrl?: URL
  resolveCredential?: (
    input: LocalProviderCredentialRequest,
  ) => Promise<Readonly<Record<string, string>>>
  dockerExecutable?: string
  signal?: AbortSignal
  onProgress?: (event: LocalExecutionProgressEvent) => void
  onBaselineProgress?: (event: BaselineProgressEvent) => void
  onEosaWait?: EosaCheckRequest["onWait"]
  /** @internal Test seam to isolate eosa trust checks from host `/tmp/.git`. */
  eosaAccountHome?: string
}>

export const createLocalDockerCommandPort = createLocalCommandPort

export function createLocalCommandPort(options: LocalDockerCommandPortOptions): LocalCommandPort {
  return async (request) => {
    try {
      return await executeLocalCommand(request, options)
    } catch (cause) {
      const outside =
        cause instanceof LocalIntegrityError && cause.code === "LOCAL_INTEGRITY_KEY_MISSING"
          ? await projectNotFound(request.system.cwd, cause)
          : undefined
      return failureOutcome(outside ?? cause, request)
    }
  }
}

async function executeLocalCommand(
  request: ApplicationCommandRequest,
  options: LocalDockerCommandPortOptions,
): Promise<LocalCommandOutcome> {
  switch (request.command) {
    case "setup":
      return setupCommand(request, options.codexSkillAssetUrl)
    case "init":
      return initExampleCommand(request)
    case "evalset":
      return evalsetCommand(request, options)
    case "propose":
      return request.args[0] === "draft"
        ? draftProposalCommand(request)
        : importProposalCommand(request)
    case "config":
      if (request.args[0] === "baseline-plan" && request.args[1] === "draft") {
        return draftBaselinePlanCommand(request)
      }
      if (request.args[0] === "plan" && request.args[1] === "profile") {
        if (request.args.length === 2) return success(await readNativeProfileInfo())
        if (request.args.includes("--context")) {
          const hasEndpoint = request.args.includes("--endpoint")
          const modelOptions = piModelOptions(request.args, PROFILE_INPUT_REMEDIATION)
          requireExactArgs(
            request.args,
            [
              "plan",
              "profile",
              "--context",
              "--provider",
              "--model",
              "--credential-env",
              ...(hasEndpoint ? ["--endpoint"] : []),
              ...Object.keys(modelOptions),
            ],
            PROFILE_INPUT_REMEDIATION,
          )
          if (
            option(request.args, "--context", PROFILE_INPUT_REMEDIATION) !==
            "baseline-no-extensions"
          )
            throw invalidProfileInput()
          const provider = PiProviderIdSchema.safeParse(
            option(request.args, "--provider", PROFILE_INPUT_REMEDIATION),
          )
          const model = PiModelIdSchema.safeParse(
            option(request.args, "--model", PROFILE_INPUT_REMEDIATION),
          )
          const credentialEnvName = ProviderCredentialEnvNameSchema.safeParse(
            option(request.args, "--credential-env", PROFILE_INPUT_REMEDIATION),
          )
          const endpoint = hasEndpoint
            ? OpenAiCompatibleEndpointSchema.safeParse(
                option(request.args, "--endpoint", PROFILE_INPUT_REMEDIATION),
              )
            : { success: true as const, data: undefined }
          const modelFacts = parsePiModelOptions(modelOptions)
          if (
            modelFacts === undefined ||
            !provider.success ||
            !model.success ||
            !credentialEnvName.success ||
            !endpoint.success
          )
            throw invalidProfileInput()
          try {
            return success(
              await readNativeBaselineProfileInfo({
                provider: provider.data,
                model: model.data,
                credentialEnvName: credentialEnvName.data,
                ...(endpoint.data === undefined ? {} : { endpoint: endpoint.data }),
                thinkingLevel: modelFacts.thinking_level,
                declaredModel: modelFacts.declared_model,
              }),
            )
          } catch (cause) {
            if (cause instanceof PiModelDeclarationError || cause instanceof PiInstallationError)
              throw cause
            throw invalidProfileInput()
          }
        }
        if (request.args.includes("--agent") && request.args.includes("--input-types"))
          assertInputTypesUsable({ runner: { profile: "claude_code", input_types: true } })
        if (option(request.args, "--agent", PROFILE_INPUT_REMEDIATION) === "claude-account") {
          // The 0.0.5 form named a configuration directory with a claude.ai login.
          if (request.args.includes("--config-dir"))
            throw new ClaudeAccountError("CLAUDE_LOGIN_UNSUPPORTED")
          requireExactArgs(
            request.args,
            ["plan", "profile", "--agent", "--executable", "--credential-env", "--model"],
            PROFILE_INPUT_REMEDIATION,
          )
          const credentialEnvName = ProviderCredentialEnvNameSchema.safeParse(
            option(request.args, "--credential-env", PROFILE_INPUT_REMEDIATION),
          )
          if (!credentialEnvName.success) throw invalidProfileInput()
          return success(
            await readNativeClaudeAccountProfileInfo({
              executable: option(request.args, "--executable", PROFILE_INPUT_REMEDIATION),
              credentialEnvName: credentialEnvName.data,
              model: option(request.args, "--model", PROFILE_INPUT_REMEDIATION),
            }),
          )
        }
        requireExactArgs(
          request.args,
          ["plan", "profile", "--agent", "--executable", "--provider", "--model"],
          PROFILE_INPUT_REMEDIATION,
        )
        if (option(request.args, "--agent", PROFILE_INPUT_REMEDIATION) !== "claude")
          throw invalidProfileInput()
        const claudeModel = PiModelIdSchema.safeParse(
          option(request.args, "--model", PROFILE_INPUT_REMEDIATION),
        )
        if (!claudeModel.success) throw invalidProfileInput()
        return success(
          await readNativeClaudeProfileInfo({
            executable: option(request.args, "--executable", PROFILE_INPUT_REMEDIATION),
            providerBaseUrl: option(request.args, "--provider", PROFILE_INPUT_REMEDIATION),
            model: claudeModel.data,
          }),
        )
      }
      if (request.args[0] === "plan" && request.args[1] === "draft") {
        return draftPairedPlanCommand(request)
      }
      return request.args[0] === "plan"
        ? sealNativePlanCommand(request)
        : sealPlanCommand(request, options.dockerExecutable)
    case "cycle":
      return cycleCommand(request, options)
    case "baseline":
      return baselineCommand(request, options)
    case "assessment":
      return executeAssessmentCommand(request, {
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...(options.dockerExecutable === undefined
          ? {}
          : { dockerExecutable: options.dockerExecutable }),
      })
    case "report":
    case "measure":
    case "gate":
      return storedViewCommand(request, options)
    case "doctor":
    case "external":
    case "run":
      throw new LocalCommandInputError("LOCAL_COMMAND_NOT_SUPPORTED")
  }
}

async function setupCommand(
  request: ApplicationCommandRequest,
  assetUrl: URL | undefined,
): Promise<LocalCommandOutcome> {
  if (request.host.kind !== "cli") throw new LocalCommandInputError("LOCAL_COMMAND_NOT_SUPPORTED")
  const remove = request.args.length === 2 && request.args[1] === "--remove"
  if (request.args[0] !== "codex" || (!remove && request.args.length !== 1))
    throw new LocalCommandInputError(
      "LOCAL_COMMAND_INPUT_INVALID",
      "Use goppi setup codex [--remove] from the target project root.",
    )
  if (assetUrl === undefined) throw new CodexSkillSetupError("CODEX_SKILL_SETUP_ASSET_INVALID")
  return success(
    await executeCodexSkillSetup({
      projectRoot: request.system.cwd,
      assetUrl,
      action: remove ? "remove" : "install",
    }),
  )
}

async function draftBaselinePlanCommand(
  request: ApplicationCommandRequest,
): Promise<LocalCommandOutcome> {
  const hasEndpoint = request.args.includes("--endpoint")
  const modelOptions = piModelOptions(request.args, BASELINE_PLAN_DRAFT_REMEDIATION)
  const expected = [
    "baseline-plan",
    "draft",
    "--plan-id",
    "--approved-draft",
    "--provider",
    "--model",
    "--credential-env",
    ...(hasEndpoint ? ["--endpoint"] : []),
    ...Object.keys(modelOptions),
    "--verifier",
    "--max-fresh-runner-attempts",
    "--max-reported-cost-usd",
  ]
  requireExactArgs(request.args, expected, BASELINE_PLAN_DRAFT_REMEDIATION)
  try {
    return success(
      await draftNativeBaselinePlan(request.system.cwd, {
        planId: option(request.args, "--plan-id", BASELINE_PLAN_DRAFT_REMEDIATION),
        approvedDraft: option(request.args, "--approved-draft", BASELINE_PLAN_DRAFT_REMEDIATION),
        provider: option(request.args, "--provider", BASELINE_PLAN_DRAFT_REMEDIATION),
        model: option(request.args, "--model", BASELINE_PLAN_DRAFT_REMEDIATION),
        credentialEnvName: option(
          request.args,
          "--credential-env",
          BASELINE_PLAN_DRAFT_REMEDIATION,
        ),
        ...(hasEndpoint
          ? { endpoint: option(request.args, "--endpoint", BASELINE_PLAN_DRAFT_REMEDIATION) }
          : {}),
        verifierPath: option(request.args, "--verifier", BASELINE_PLAN_DRAFT_REMEDIATION),
        maxFreshRunnerAttempts: option(
          request.args,
          "--max-fresh-runner-attempts",
          BASELINE_PLAN_DRAFT_REMEDIATION,
        ),
        maxReportedCostUsd: option(
          request.args,
          "--max-reported-cost-usd",
          BASELINE_PLAN_DRAFT_REMEDIATION,
        ),
        modelOptions,
      }),
    )
  } catch (cause) {
    if (cause instanceof BaselinePlanAuthoringInputError) {
      throw new LocalCommandInputError(
        "BASELINE_PLAN_AUTHORING_INPUT_INVALID",
        BASELINE_PLAN_DRAFT_REMEDIATION,
      )
    }
    throw cause
  }
}

async function draftPairedPlanCommand(
  request: ApplicationCommandRequest,
): Promise<LocalCommandOutcome> {
  const remediation =
    "Use goppi config plan draft --proposal <digest-or-alias> --run <baseline-alias> --case <exact-explore-id> --repeats <reviewed-1..100>."
  requireExactArgs(
    request.args,
    ["plan", "draft", "--proposal", "--run", "--case", "--repeats"],
    remediation,
  )
  try {
    return success(
      await authorPairedPlanDraft(
        {
          projectRoot: request.system.cwd,
          proposal: option(request.args, "--proposal", remediation),
          alias: option(request.args, "--run", remediation),
          caseId: option(request.args, "--case", remediation),
          repeats: option(request.args, "--repeats", remediation),
        },
        baselineFailureSource,
      ),
    )
  } catch (cause) {
    if (cause instanceof PairedPlanDraftError && cause.code === "PAIRED_PLAN_DRAFT_INPUT_INVALID")
      throw new LocalCommandInputError("LOCAL_COMMAND_INPUT_INVALID", remediation)
    throw cause
  }
}

async function baselineCommand(
  request: ApplicationCommandRequest,
  options: LocalDockerCommandPortOptions,
): Promise<LocalCommandOutcome> {
  const action = request.args[0]
  if (action === "check-verifier") {
    requireExactArgs(request.args, ["check-verifier", "--run", "--spec"])
    const data = await checkPreparedBaselineVerifierControls({
      projectRoot: request.system.cwd,
      alias: option(request.args, "--run"),
      specPath: option(request.args, "--spec"),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
    if (data.schema === "goppi.baseline_activity_inspection.v1")
      return { status: "refused", code: "COMMAND_FAILED", exit_code: 3, data }
    if (data.execution_status === "completed" && data.controls_match === true) return success(data)
    return {
      status: "refused",
      code:
        data.execution_status === "completed" ||
        data.execution_status === "incomplete_operator_attested"
          ? "COMMAND_COMPLETED"
          : "COMMAND_FAILED",
      exit_code: 3,
      data,
    }
  }
  if (action === "inspect-activity") {
    const hasSuite = request.args.includes("--suite")
    requireExactArgs(
      request.args,
      hasSuite ? ["inspect-activity", "--run", "--suite"] : ["inspect-activity", "--run"],
    )
    return success(
      await inspectBaselineActivity({
        projectRoot: request.system.cwd,
        alias: option(request.args, "--run"),
        ...(hasSuite ? { suiteId: option(request.args, "--suite") } : {}),
      }),
    )
  }
  if (action === "reconcile-activity") {
    requireExactArgs(request.args, ["reconcile-activity", "--run", "--attestation"])
    const data = await reconcileBaselineActivity({
      projectRoot: request.system.cwd,
      alias: option(request.args, "--run"),
      attestationPath: option(request.args, "--attestation"),
    })
    if (data.schema === "goppi.baseline_activity_inspection.v1")
      return { status: "refused", code: "COMMAND_FAILED", exit_code: 3, data }
    return data.reconciliation_status !== "verifier_controls_incomplete_operator_attested"
      ? success(data)
      : { status: "refused", code: "COMMAND_COMPLETED", exit_code: 3, data }
  }
  if (action === "prepare") {
    requireExactArgs(request.args, ["prepare", "--spec", "--run"])
    const spec = await readJsonSpec(request.system.cwd, option(request.args, "--spec"))
    if (
      typeof spec === "object" &&
      spec !== null &&
      "schema" in spec &&
      typeof spec.schema === "string" &&
      PAIRED_CYCLE_PLAN_SCHEMA.test(spec.schema)
    ) {
      throw new LocalCommandInputError(
        "LOCAL_COMMAND_INPUT_INVALID",
        PAIRED_PLAN_IN_BASELINE_REMEDIATION,
      )
    }
    assertInputTypesUsable(spec)
    const plan = BaselineDiscoveryPlanAuthoringSchema.parse(spec)
    const preparation = await prepareBaselineDiscovery({
      projectRoot: request.system.cwd,
      alias: option(request.args, "--run"),
      plan,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
    const { draft_digest: draft, explore_case_ids: explore } = preparation.approved
    const { evalset } = await loadApprovedEvalset(projectFile(request.system.cwd), draft)
    const timeouts = evalset.cases
      .filter(({ case_id: id }) => explore.includes(id))
      .map(({ budget }) => budget.timeout_ms)
    return success(createBaselinePrepareOutput(preparation, plan, timeouts))
  }
  if (action === "execute") {
    requireExactArgs(request.args, ["execute", "--run", "--authorization"])
    const resolveCredential = options.resolveCredential
    const result = await executeBaselineDiscovery({
      projectRoot: request.system.cwd,
      alias: option(request.args, "--run"),
      authorization: await readJsonSpec(
        request.system.cwd,
        option(request.args, "--authorization"),
      ),
      environment: request.system.env,
      ...(resolveCredential === undefined
        ? {}
        : {
            resolvePrivateEnvironment: async (credentialEnvName: string) =>
              normalizeLocalProviderCredential(
                await resolveCredential({
                  projectRoot: request.system.cwd,
                  credentialEnvName,
                }),
                credentialEnvName,
              ),
          }),
      resolveClaudeCredential: (runner) =>
        resolveProjectClaudeCredential({ projectRoot: request.system.cwd, runner }),
      ...(options.onBaselineProgress === undefined || request.format !== "human"
        ? {}
        : { onProgress: options.onBaselineProgress }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
    return finishedRun(
      createBaselineExecuteOutput(
        result,
        await readStoredBaselineResult(request.system.cwd, result),
      ),
      baselineRunFailure(result, await baselinePlanRunner(request.system.cwd, result.alias)),
    )
  }
  if (action === "inspect") {
    requireExactArgs(request.args, ["inspect", "--run"])
    const view = await inspectBaselineDiscovery({
      projectRoot: request.system.cwd,
      alias: option(request.args, "--run"),
    })
    return success(createBaselineInspectOutput(view))
  }
  throw new LocalCommandInputError("LOCAL_BASELINE_ACTION_INVALID")
}

/** A plan that cannot be read again must not hide the result of its run. */
async function baselinePlanRunner(projectRoot: string, alias: string): Promise<unknown> {
  try {
    return (await loadAuthenticatedBaselineDiscoveryControlSource({ projectRoot, alias })).plan
      .runner
  } catch {
    return undefined
  }
}

async function initExampleCommand(
  request: ApplicationCommandRequest,
): Promise<LocalCommandOutcome> {
  requireExactArgs(request.args, ["example", "--scenario"])
  const scenario = LocalExampleScenarioSchema.parse(option(request.args, "--scenario"))
  const output = await initLocalExample(request.system.cwd, { scenario })
  return success({
    schema: "goppi.local_command_output.v1",
    action: "init_example",
    ...output,
    next_command: `goppi evalset draft --spec ${output.paths.evalset_authoring}`,
  })
}

async function evalsetCommand(
  request: ApplicationCommandRequest,
  options: LocalDockerCommandPortOptions,
): Promise<LocalCommandOutcome> {
  const action = request.args[0]
  if (action === "generate") {
    if (request.host.kind !== "cli") throw new LocalCommandInputError("LOCAL_COMMAND_NOT_SUPPORTED")
    requireExactArgs(request.args, [
      "generate",
      "--context",
      "--provider",
      "--endpoint",
      "--model",
      "--credential-env",
      "--max-output-tokens",
    ])
    const common = {
      projectRoot: request.system.cwd,
      contextPath: option(request.args, "--context"),
      model: option(request.args, "--model"),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    }
    const maxOutputTokens = option(request.args, "--max-output-tokens")
    if (!/^[1-9][0-9]{0,4}$/u.test(maxOutputTokens) || Number(maxOutputTokens) > 32_768)
      throw new LocalCommandInputError(
        "LOCAL_COMMAND_INPUT_INVALID",
        "Use --max-output-tokens with a whole number from 1 through 32768.",
      )
    const output = await generateEvalsetProposal({
      ...common,
      provider: z.literal(OPENAI_COMPATIBLE_PROVIDER).parse(option(request.args, "--provider")),
      endpoint: option(request.args, "--endpoint"),
      credentialEnvName: option(request.args, "--credential-env"),
      maxOutputTokens: Number(maxOutputTokens),
      resolveCredential: () => {
        if (options.resolveCredential === undefined)
          throw new LocalCommandInputError("LOCAL_CREDENTIAL_RESOLVER_MISSING")
        return options.resolveCredential({
          projectRoot: request.system.cwd,
          credentialEnvName: option(request.args, "--credential-env"),
        })
      },
    })
    return output.state === "incomplete"
      ? { status: "setup_incomplete", code: "COMMAND_COMPLETED", exit_code: 2, data: output }
      : success(output)
  }
  if (action === "export-authoring") {
    requireExactArgs(request.args, ["export-authoring", "--draft", "--output"])
    const digest = await resolveLocalReference(
      request.system.cwd,
      "draft",
      option(request.args, "--draft"),
    )
    return success(
      await exportEvalsetAuthoring({
        projectRoot: request.system.cwd,
        draftDigest: digest,
        outputRoot: option(request.args, "--output"),
      }),
    )
  }
  if (action === "verify-authoring-exchange") {
    requireExactArgs(request.args, ["verify-authoring-exchange", "--input"])
    return success(await verifyEvalsetAuthoringExchange(option(request.args, "--input")))
  }
  if (action === "export-assessment") {
    requireExactArgs(
      request.args,
      ["export-assessment", "--assessment", "--output"],
      EXPORT_ASSESSMENT_ARGUMENT_REMEDIATION,
    )
    return success(
      await exportOperatorAnswerAssessment({
        projectRoot: request.system.cwd,
        assessmentId: option(request.args, "--assessment", EXPORT_ASSESSMENT_ARGUMENT_REMEDIATION),
        outputRoot: option(request.args, "--output", EXPORT_ASSESSMENT_ARGUMENT_REMEDIATION),
      }),
    )
  }
  if (action === "verify-assessment-exchange") {
    requireExactArgs(
      request.args,
      ["verify-assessment-exchange", "--input"],
      VERIFY_ASSESSMENT_EXCHANGE_ARGUMENT_REMEDIATION,
    )
    return success(
      await verifyOperatorAnswerAssessmentExchange({
        inputRoot: option(request.args, "--input", VERIFY_ASSESSMENT_EXCHANGE_ARGUMENT_REMEDIATION),
      }),
    )
  }
  if (action === "compare-assessments") {
    requireExactArgs(request.args, ["compare-assessments", "--baseline", "--candidate"])
    return success(
      await compareAuthenticatedStoredOperatorAnswerAssessments({
        projectRoot: request.system.cwd,
        baselineAssessmentId: option(request.args, "--baseline"),
        candidateAssessmentId: option(request.args, "--candidate"),
      }),
    )
  }
  if (action === "draft") {
    const hasGeneration = request.args.includes("--generation")
    requireExactArgs(
      request.args,
      hasGeneration ? ["draft", "--spec", "--generation"] : ["draft", "--spec"],
    )
    const spec = await readJsonSpec(request.system.cwd, option(request.args, "--spec"))
    const generationDigest = hasGeneration ? option(request.args, "--generation") : undefined
    if (generationDigest !== undefined)
      await loadMatchingGeneration(request.system.cwd, generationDigest, spec)
    const authored = await authorLocalEvalset(request.system.cwd, spec, {
      hasEarlierDraft: (evalsetId) => localReferenceExists(request.system.cwd, "draft", evalsetId),
    }).catch(refuseAuthoringSpecInput)
    const alias = authored.draft.evalset.evalset_id
    await enforceSplitAssignmentBoundary(request.system.cwd, {
      evalsetId: alias,
      salt: authored.draft.evalset.split_policy.salt,
      saltOrigin:
        authored.draft.split_salt_origin === "csprng_generated"
          ? "csprng_generated"
          : "synthetic_fixture_fixed",
      assignmentPolicy: authored.draft.evalset.split_policy,
      caseIds: authored.draft.evalset.cases.map(({ case_id }) => case_id),
    })
    if (generationDigest !== undefined) {
      await writeImmutableProjectJson(
        request.system.cwd,
        `.goppi/evalset/generation-links/${authored.draft.content_digest.slice(7)}.json`,
        {
          schema: "goppi.evalset_generation_link.v1",
          draft_digest: authored.draft.content_digest,
          generation_digest: generationDigest,
        },
      )
    }
    await storeLocalReference(request.system.cwd, "draft", alias, authored.draft.content_digest)
    const approvalWorksheet = await prepareLocalEvalsetApprovalWorksheet(
      request.system.cwd,
      authored,
    )
    return success({
      schema: "goppi.local_command_output.v1",
      action: "evalset_draft",
      alias,
      draft_digest: authored.draft.content_digest,
      evalset_digest: authored.draft.evalset.content_digest,
      private_explore_digest: authored.private_explore_digest,
      private_confirm_digest: authored.private_confirm_digest,
      case_ids: authored.public_case_ids,
      verifier_digests: authored.verifier_digests,
      split_salt_record: authored.split_salt_record,
      ...approvalWorksheet,
      next_command: `goppi evalset approve --draft ${authored.draft.content_digest} --spec ${approvalWorksheet.approval_spec_path}`,
    })
  }
  if (action === "approve") {
    requireExactArgs(request.args, ["approve", "--draft", "--spec"])
    const reference = option(request.args, "--draft")
    const draftDigest = await resolveLocalReference(request.system.cwd, "draft", reference)
    const approval = LocalEvalsetApprovalSpecSchema.safeParse(
      await readJsonSpec(request.system.cwd, option(request.args, "--spec")),
    )
    if (!approval.success) {
      throw new LocalCommandInputError("LOCAL_APPROVAL_SPEC_INVALID", APPROVAL_SPEC_REMEDIATION)
    }
    const approved = await approveLocalEvalset(request.system.cwd, draftDigest, approval.data)
    return success({
      schema: "goppi.local_command_output.v1",
      action: "evalset_approve",
      alias: reference,
      draft_digest: approved.receipt.draft_digest,
      approval_receipt_digest: approved.receipt.content_digest,
      assignment_digest: approved.partition.assignment_digest,
      case_ids: approved.receipt.case_ids,
      decision: approved.receipt.decision,
      split_salt: splitSaltView({
        classification: approved.evalset.classification,
        split_salt_origin: approved.receipt.split_salt_origin,
      }),
      next_command: `goppi config baseline-plan draft --plan-id <baseline-plan-id> --approved-draft ${approved.receipt.draft_digest} --provider openai_compatible --endpoint <https-url> --model <model> --credential-env <ENV_NAME> --token-prices input=<usd>,output=<usd>,cache_read=<usd>,cache_write=<usd> --verifier <project-relative-private.cjs> --max-fresh-runner-attempts <1..400> --max-reported-cost-usd <positive-decimal>`,
    })
  }
  throw new LocalCommandInputError("LOCAL_EVALSET_ACTION_INVALID")
}

async function importProposalCommand(
  request: ApplicationCommandRequest,
): Promise<LocalCommandOutcome> {
  requireExactArgs(request.args, ["import", "--spec"])
  const parsed = AnyLocalProposalImportSpecSchema.safeParse(
    await readJsonSpec(request.system.cwd, option(request.args, "--spec")),
  )
  if (!parsed.success)
    throw new LocalCommandInputError(
      "LOCAL_PROPOSAL_SPEC_INVALID",
      PROPOSAL_SPEC_REMEDIATION,
      proposalInvalidFieldPaths(parsed.error),
    )
  const spec = parsed.data
  const result = await importLocalProposal(request.system.cwd, spec, baselineFailureSource)
  if (result.kind !== "proposal") throw new Error("LOCAL_PROPOSAL_DECLINED")
  await storeLocalReference(
    request.system.cwd,
    "proposal",
    spec.proposal_id,
    result.artifact.content_digest,
  )
  let nextAction: { next_command: string } | { next_action_limitation: string }
  if (spec.schema === "goppi.proposal_import_spec.v2") {
    const failure = spec.failure_summary.baseline_failure
    nextAction = isPairedPlanCliCaseId(failure.case_id)
      ? {
          next_command: `goppi config plan draft --proposal ${result.artifact.content_digest} --run ${shellSingleQuote(failure.run)} --case ${shellSingleQuote(failure.case_id)} --repeats REVIEWED_REPEAT_COUNT --human`,
        }
      : { next_action_limitation: "case_id_not_cli_addressable" }
  } else {
    nextAction = { next_command: "goppi config plan seal --spec <plan-spec>" }
  }
  return success({
    schema: "goppi.local_command_output.v1",
    action: "proposal_import",
    alias: spec.proposal_id,
    proposal_digest: result.artifact.content_digest,
    manifest_digest: result.artifact.manifest.content_digest,
    authority: result.artifact.authority,
    ...nextAction,
  })
}

/**
 * Gives two authoring spec refusals their own field and guidance: a nonce written into an authored
 * call, which is the removed input path, and an evalset_id outside the alias grammar.
 */
function refuseAuthoringSpecInput(cause: unknown): never {
  if (cause instanceof z.ZodError) {
    const fields = fieldPaths(
      cause.issues.filter(
        (issue) =>
          issue.code === "unrecognized_keys" &&
          issue.keys.includes("commitment_nonce") &&
          issue.path.at(-1) === "candidate_call",
      ),
    )
    if (fields.length > 0)
      throw new LocalCommandInputError(
        "LOCAL_COMMAND_INPUT_INVALID",
        CANDIDATE_CALL_NONCE_REMEDIATION,
        fields,
      )
    if (cause.issues.some((issue) => issue.path.length === 1 && issue.path[0] === "evalset_id"))
      throw new LocalCommandInputError("LOCAL_COMMAND_INPUT_INVALID", EVALSET_ID_REMEDIATION, [
        "evalset_id",
      ])
  }
  throw cause
}

function proposalInvalidFieldPaths(error: z.ZodError): readonly string[] {
  return fieldPaths(error.issues)
}

function planInvalidFieldPaths(error: z.ZodError, value: unknown): readonly string[] {
  const input = typeof value === "object" && value !== null && !Array.isArray(value) ? value : {}
  const policy = Reflect.get(input, "measurement_policy") as unknown
  const gate = Reflect.get(input, "gate_policy") as unknown
  const policySchema =
    typeof policy === "object" && policy !== null && !Array.isArray(policy)
      ? Reflect.get(policy, "schema")
      : undefined
  const policyDetails =
    policy === null || policySchema === "goppi.measurement_policy.v2"
      ? MeasurementPolicyV2Schema.safeParse(policy)
      : undefined
  const gateDetails = (
    policySchema === COMPARISON_POLICY_SCHEMA_V3
      ? ComparisonGatePayloadSchema
      : GateClaimPolicyPayloadSchema
  ).safeParse(gate)
  const detailedIssues: FieldIssue[] = [
    ...(policyDetails?.success === false
      ? policyDetails.error.issues.map((issue) => ({
          path: ["measurement_policy", ...issue.path],
        }))
      : []),
    ...(gateDetails.success === false
      ? gateDetails.error.issues.map((issue) => ({ path: ["gate_policy", ...issue.path] }))
      : []),
    ...error.issues
      .filter(
        (issue) =>
          !(issue.path[0] === "measurement_policy" && policyDetails?.success === false) &&
          !(issue.path[0] === "gate_policy" && gateDetails.success === false),
      )
      .map((issue) => ({ path: issue.path })),
  ]
  return fieldPaths(detailedIssues)
}

async function draftProposalCommand(
  request: ApplicationCommandRequest,
): Promise<LocalCommandOutcome> {
  const withCase = request.args.includes("--case")
  requireExactArgs(
    request.args,
    withCase ? ["draft", "--run", "--case"] : ["draft", "--run"],
    "Use goppi propose draft --run <baseline-alias> [--case <explore-case-id>] --human.",
  )
  const result = await authorProposalDraft(
    {
      projectRoot: request.system.cwd,
      alias: option(request.args, "--run"),
      ...(withCase ? { caseId: option(request.args, "--case") } : {}),
    },
    baselineFailureSource,
  )
  return {
    status:
      result.draft_status === "created" || result.draft_status === "existing_preserved"
        ? "success"
        : "setup_incomplete",
    code: "COMMAND_COMPLETED",
    exit_code:
      result.draft_status === "created" || result.draft_status === "existing_preserved" ? 0 : 2,
    data: z.json().parse(result),
  }
}

async function sealPlanCommand(
  request: ApplicationCommandRequest,
  configuredDockerExecutable: string | undefined,
): Promise<LocalCommandOutcome> {
  const statement = gateStatement(request.args, ["docker-plan", "seal", "--spec"])
  const input = await readJsonSpec(request.system.cwd, option(request.args, "--spec"))
  assertDockerPlanDocumentVersions(input)
  checkPolicyAuthoring(input, statement)
  assertInputTypesUsable(input)
  const spec = LocalDockerCyclePlanAuthoringSchema.parse(input)
  const approvedDraftDigest = await resolveLocalReference(
    request.system.cwd,
    "draft",
    spec.approved_draft,
  )
  const proposalDigest = await resolveLocalReference(request.system.cwd, "proposal", spec.proposal)
  const [approved] = await Promise.all([
    loadApprovedEvalset(projectFile(request.system.cwd), approvedDraftDigest),
    loadStoredProposal(request.system.cwd, proposalDigest),
  ])
  let sealedSpec = spec
  if (approved.evalset.cases.some((evalCase) => evalCase.candidate_call_digest !== undefined)) {
    if (
      approved.evalset.cases.some(
        (evalCase) =>
          evalCase.candidate_call_digest === undefined ||
          evalCase.verifier.verifier_id !== CANDIDATE_JSON_SCORER_ID,
      )
    ) {
      throw new TypeError("ISOLATED_JSON_METHOD_INVALID")
    }
    const privateCases = await loadFrozenLocalExploreCases(request.system.cwd, approved, {
      maxBytes: DIRECT_SPEC_MAX_BYTES,
      readBudget: { remainingBytes: DIRECT_SPEC_MAX_BYTES },
    })
    const verifierProgram = resolveIsolatedScorerPlanProgram(
      spec.verifier,
      privateCases.map((privateCase) => privateCase.verifier_body),
    )
    sealedSpec = { ...spec, verifier: { ...spec.verifier, ...verifierProgram } }
  }
  const plan = createLocalDockerCyclePlan(sealedSpec, {
    ...statement,
    approvedDraftDigest,
    proposalDigest,
    stageCases: developmentStageCaseIds(approved.partition),
  })
  await validateLocalDockerPlanResources(request.system.cwd, plan)
  await inspectPlanImages(plan, configuredDockerExecutable)
  await storeLocalDockerCyclePlan(request.system.cwd, plan, statement)
  await storeLocalReference(request.system.cwd, "plan", plan.plan_id, plan.content_digest)
  return success({
    schema: "goppi.local_command_output.v1",
    action: "docker_plan_seal",
    alias: plan.plan_id,
    plan_digest: plan.content_digest,
    ...(plan.case_images === undefined
      ? {
          runner_image: plan.runner.image_repo_digest,
          verifier_image: plan.verifier.image_repo_digest,
        }
      : { case_images: plan.case_images }),
    arm_order: localPlanArmOrderView(plan),
    model_contacted: false,
    ...sealGuidance(plan, approved, "--docker-plan"),
  })
}

async function cycleCommand(
  request: ApplicationCommandRequest,
  options: LocalDockerCommandPortOptions,
): Promise<LocalCommandOutcome> {
  throwIfLocalExecutionCancelled(options.signal)
  reportLocalExecutionProgress(options.onProgress, { phase: "preparing" })
  throwIfLocalExecutionCancelled(options.signal)
  if (request.args.includes("--plan") && request.args.includes("--docker-plan"))
    throw new LocalPlanSelectorConflictError()
  const native = request.args.includes("--plan")
  const pauseAfter = request.args.includes("--pause-after")
    ? z.enum(["same_batch", "held_in"]).parse(option(request.args, "--pause-after"))
    : undefined
  if (pauseAfter !== undefined && !native)
    throw new LocalCommandInputError("LOCAL_EXECUTION_SCOPE_NATIVE_ONLY")
  const selector = native ? "--plan" : "--docker-plan"
  const statement = gateStatement(request.args, [
    selector,
    "--run",
    ...(pauseAfter === undefined ? [] : ["--pause-after"]),
  ])
  const planDigest = await resolveLocalReference(
    request.system.cwd,
    "plan",
    option(request.args, selector),
  )
  throwIfLocalExecutionCancelled(options.signal)
  const runAlias = LocalAliasSchema.parse(option(request.args, "--run"))
  const common = {
    ...statement,
    projectRoot: request.system.cwd,
    runAlias,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.onProgress === undefined ? {} : { onProgress: options.onProgress }),
    ...(pauseAfter === undefined ? {} : { pauseAfterStage: pauseAfter }),
  }
  const makeCredentialResolver = (
    runner: Readonly<{ credential_environment_names?: readonly string[] | undefined }>,
  ) => {
    const credentialEnvName = runner.credential_environment_names?.[0]
    return () => {
      if (options.resolveCredential === undefined || credentialEnvName === undefined)
        throw new LocalCommandInputError("LOCAL_CREDENTIAL_RESOLVER_MISSING")
      return options.resolveCredential({
        projectRoot: request.system.cwd,
        credentialEnvName,
      })
    }
  }
  let runner: unknown
  if (native) {
    const plan = await loadLocalNativeCyclePlan(request.system.cwd, planDigest)
    runner = plan.runner
    await runLocalNativeCycle({
      ...common,
      resolveCredential: makeCredentialResolver(plan.runner),
      plan,
    })
  } else {
    const plan = await loadLocalDockerCyclePlan(request.system.cwd, planDigest)
    await runLocalDockerCycle({
      ...common,
      resolveCredential: makeCredentialResolver(plan.runner),
      plan,
      ...(options.dockerExecutable === undefined
        ? {}
        : { dockerExecutable: options.dockerExecutable }),
    })
  }
  const { result, view } = await loadAuthenticatedLocalRunView(
    request.system.cwd,
    runAlias,
    "cycle",
  )
  const failure = cycleRunFailure(result, runner)
  const causes = localRunViewCauses(view)
  if (causes === undefined) return finishedRun(view, failure)
  return refused(
    failure === undefined
      ? unreadableLocalRunViewFailure(causes)
      : {
          ...failure,
          message: `${failure.message} The run view is left out because it cannot be read: ${causes.join("; ")}. \`goppi run show\` refuses it too. For the stored state of the run, use \`goppi run diagnose --run ${runAlias}\`.`,
        },
  )
}

async function storedViewCommand(
  request: ApplicationCommandRequest,
  options: LocalDockerCommandPortOptions,
): Promise<LocalCommandOutcome> {
  if (request.command !== "report" && request.command !== "measure" && request.command !== "gate") {
    throw new LocalCommandInputError("LOCAL_VIEW_COMMAND_INVALID")
  }
  requireExactArgs(request.args, ["--run"])
  const alias = LocalAliasSchema.parse(option(request.args, "--run"))
  const { result, view } = await loadAuthenticatedLocalRunView(
    request.system.cwd,
    alias,
    request.command,
  )
  if (request.command === "gate" && view.schema === "goppi.local_run_view.v7") {
    const parsed = ComparisonViewSchema.safeParse(view)
    if (!parsed.success) {
      const causes = localRunViewCauses(view)
      return refused(unreadableLocalRunViewFailure(causes ?? ["schema: unreadable"]))
    }
    const checkedView = await applyEosaGateCheckToComparisonView(
      request,
      alias,
      result.backend,
      parsed.data,
      options,
    )
    const causes = localRunViewCauses(checkedView)
    return causes === undefined
      ? success(checkedView)
      : refused(unreadableLocalRunViewFailure(causes))
  }
  const causes = localRunViewCauses(view)
  return causes === undefined ? success(view) : refused(unreadableLocalRunViewFailure(causes))
}

async function applyEosaGateCheckToComparisonView(
  request: ApplicationCommandRequest,
  alias: string,
  backend: "native" | "docker",
  view: z.infer<typeof ComparisonViewSchema>,
  options: LocalDockerCommandPortOptions,
) {
  if (backend !== "native") {
    const check: EosaGateCheckView = {
      status: "not_checked",
      cause: "export_unsupported_backend",
      executable: null,
      detail: `backend ${backend}`,
      fix: {
        ko: "eosa 자동 검사는 native 실행의 v4 내보내기에서만 지원돼요. native 실행으로 비교한 뒤 다시 검사해 주세요.",
        en: "Automatic eosa checking requires a native paired run for v4 export. Run the comparison with the native backend and check again.",
      },
      goppi_result: view.result,
      reconciled_result: view.result,
      json_path: null,
    }
    return withEosaGateCheck(view, {
      gate: { conclusion: "rejected", reason: "export_unsupported_backend" },
      quality_exit_code: 3,
      eosa_check: check,
    })
  }
  const report = await runV4EosaCheck({
    projectRoot: request.system.cwd,
    alias,
    own: {
      version: PACKAGE_VERSION,
      result: view.result,
      reason: view.reason,
      stage: view.stage,
      notices: view.notices,
    },
    host: {
      path: request.system.env["PATH"],
      home: request.system.env["HOME"],
      workingDirectory: request.system.cwd,
      ...(options.eosaAccountHome === undefined ? {} : { accountHome: options.eosaAccountHome }),
    },
    signal: options.signal ?? new AbortController().signal,
    ...(options.onEosaWait === undefined ? {} : { onWait: options.onEosaWait }),
  })
  const { outcome, reconciled, jsonPath } = report
  let eosaCheck: EosaGateCheckView
  if (outcome.kind === "export_failed") {
    eosaCheck = {
      status: "not_checked",
      cause: "eosa_export_failed",
      executable: null,
      detail: outcome.code,
      fix: {
        ko: `v4 내보내기에 실패해서 eosa 검사를 실행하지 못했어요(${outcome.code}). 기록 상태를 확인한 뒤 다시 해 주세요.`,
        en: `goppi could not export paired exchange v4 (${outcome.code}), so eosa did not run. Inspect the stored run and try again.`,
      },
      goppi_result: view.result,
      reconciled_result: reconciled.reconciledResult,
      json_path: null,
    }
  } else if (outcome.kind === "not_checked") {
    eosaCheck = {
      status: "not_checked",
      cause: outcome.cause,
      executable: outcome.executable,
      detail: outcome.detail,
      fix: outcome.fix,
      goppi_result: view.result,
      reconciled_result: reconciled.reconciledResult,
      json_path: null,
    }
  } else {
    eosaCheck = {
      status: "checked",
      executable: outcome.executable,
      eosa_status: outcome.answer.status,
      eosa_conclusion: outcome.answer.conclusion,
      eosa_conclusion_reason: outcome.answer.conclusion_reason,
      eosa_reasons: [...outcome.answer.reasons],
      goppi_matched: reconciled.goppiMatched,
      mismatch_fields: [...reconciled.mismatchFields],
      goppi_result: view.result,
      eosa_goppi_result: reconciled.eosaGoppiResult,
      eosa_recomputed_result: reconciled.eosaRecomputedResult,
      reconciled_result: reconciled.reconciledResult,
      json_path: jsonPath as string,
    }
  }
  const gate =
    reconciled.gateConclusion === "human_review_required"
      ? ({ conclusion: "human_review_required", reason: null } as const)
      : ({ conclusion: "rejected", reason: reconciled.gateReason ?? "check_failed" } as const)
  return withEosaGateCheck(view, {
    gate,
    quality_exit_code: reconciled.qualityExitCode,
    eosa_check: eosaCheck,
  })
}

async function inspectPlanImages(
  plan: Awaited<ReturnType<typeof loadLocalDockerCyclePlan>>,
  configuredDockerExecutable: string | undefined,
): Promise<void> {
  await inspectLocalDockerImages(
    plan.case_images === undefined
      ? [plan.runner.image_repo_digest, plan.verifier.image_repo_digest]
      : plan.case_images.flatMap((item) => [
          item.runner_image_repo_digest,
          item.verifier_image_repo_digest,
        ]),
    configuredDockerExecutable,
  )
}

/**
 * The Docker prerequisite `config docker-plan seal` checks: the executable resolves, and each
 * pinned image is present locally under that exact repo digest. Exported so a caller that is
 * about to seal a known plan (`goppi try`) can refuse before it writes anything, with the same
 * failure codes the seal would have reported. Aborting `signal` kills the Docker CLI's process
 * group and fails the inspection; the caller that aborted it reports why.
 */
export async function inspectLocalDockerImages(
  images: readonly string[],
  configuredDockerExecutable: string | undefined,
  signal?: AbortSignal,
): Promise<void> {
  const executable = resolveDockerExecutable(configuredDockerExecutable ?? "docker")
  if (executable === null) throw new LocalDockerPreflightError("DOCKER_EXECUTABLE_UNAVAILABLE")
  for (const image of new Set(images)) {
    const inspection = await runDockerCli({
      executable,
      argv: ["image", "inspect", image, "--format", "{{json .RepoDigests}}"],
      timeoutMs: 10_000,
      outputLimitBytes: 65_536,
      ...(signal === undefined ? {} : { signal }),
    })
    if (inspection.kind === "timeout") {
      throw new LocalDockerPreflightError("DOCKER_IMAGE_INSPECTION_TIMEOUT")
    }
    if (inspection.kind !== "completed" || inspection.exitCode !== 0) {
      throw new LocalDockerPreflightError("DOCKER_IMAGE_INSPECTION_FAILED")
    }
    let repoDigests: unknown
    try {
      repoDigests = inspection.stdout.json()
    } catch {
      throw new LocalDockerPreflightError("DOCKER_IMAGE_IDENTITY_INVALID")
    }
    if (!Array.isArray(repoDigests) || !repoDigests.includes(image)) {
      throw new LocalDockerPreflightError("DOCKER_IMAGE_IDENTITY_INVALID")
    }
  }
}

async function readJsonSpec(projectRoot: string, path: string): Promise<unknown> {
  try {
    return JSON.parse(await readProjectFile(projectRoot, path, { maxBytes: DIRECT_SPEC_MAX_BYTES }))
  } catch (cause) {
    if (cause instanceof SyntaxError) throw new LocalCommandInputError("LOCAL_SPEC_JSON_INVALID")
    throw cause
  }
}

const GATE_FLAG = "--for-self-improvement-gate"
function gateStatement(args: readonly string[], expected: readonly string[]) {
  const index = args.indexOf(GATE_FLAG)
  requireExactArgs(index === -1 ? args : args.toSpliced(index, 1), expected)
  return { forSelfImprovementGate: index !== -1 }
}

function requireExactArgs(
  args: readonly string[],
  expected: readonly string[],
  remediation?: string,
): void {
  const positional = args.filter((argument) => !argument.startsWith("--"))
  const optionNames = args.filter((argument) => argument.startsWith("--"))
  const expectedPositionals = expected.filter((argument) => !argument.startsWith("--"))
  const expectedOptions = expected.filter((argument) => argument.startsWith("--"))
  if (
    positional.length !== expectedPositionals.length + expectedOptions.length ||
    !expectedPositionals.every((value, index) => positional[index] === value) ||
    optionNames.length !== expectedOptions.length ||
    !expectedOptions.every(
      (value) => optionNames.filter((optionName) => optionName === value).length === 1,
    )
  ) {
    throw new LocalCommandInputError("LOCAL_COMMAND_ARGUMENTS_INVALID", remediation)
  }
}

/** The model options that the command line names, with their unchecked values. */
function piModelOptions(args: readonly string[], remediation: string): PiModelOptions {
  return Object.fromEntries(
    PI_MODEL_OPTION_NAMES.filter((name) => args.includes(name)).map((name) => [
      name,
      option(args, name, remediation),
    ]),
  )
}

function option(args: readonly string[], name: string, remediation?: string): string {
  const index = args.indexOf(name)
  const value = index < 0 ? undefined : args[index + 1]
  if (value === undefined || value.startsWith("--")) {
    throw new LocalCommandInputError("LOCAL_COMMAND_ARGUMENTS_INVALID", remediation)
  }
  return value
}

function invalidProfileInput(): LocalCommandInputError {
  return new LocalCommandInputError("LOCAL_COMMAND_INPUT_INVALID", PROFILE_INPUT_REMEDIATION)
}

function success(data: unknown): LocalCommandOutcome {
  return {
    status: "success",
    code: "COMMAND_COMPLETED",
    exit_code: 0,
    data: z.json().parse(data),
  }
}

/** A run that is finished and recorded. With a failure it keeps the record but is no success. */
function finishedRun(
  data: Readonly<Record<string, unknown>>,
  failure: RunFailure | undefined,
): LocalCommandOutcome {
  return failure === undefined ? success(data) : refused({ ...data, ...failure })
}

function refused(data: Readonly<Record<string, unknown>>): LocalCommandOutcome {
  return {
    status: "refused",
    code: "COMMAND_FAILED",
    exit_code: 3,
    data: z.json().parse(data),
  }
}

const RECEIPT_PATH_REMEDIATION =
  "No held-out case was released by this attempt. goppi never repairs, replaces, or removes exposure receipts; resolve the run's file under .goppi/holdout-exposures yourself, then retry the same run alias, or evaluate under a new run alias."
const RECEIPT_SIZE_REMEDIATION =
  "No held-out case was released by this attempt. The held-out set exceeds the receipt's operational bound of 10,000 cases or 8 MiB; this is a resource limit, not a reuse policy."

const CLEANUP_PENDING_REMEDIATION =
  "The stage stopped with owned workload cleanup still pending; reconcile the attempt before retrying the same run alias."

/** A baseline alias runs once, so the shared advice to retry the same alias is wrong for it. */
const BASELINE_CANCELLED_REMEDIATION =
  "No result was stored. Run goppi baseline inspect --run <alias>: if the state is prepared, the approval was not used and execute can run again; otherwise the approval was used and this alias does not run again. Then check the provider's usage record and prepare a new alias with its own approval."
const BASELINE_CANCELLED_REMEDIATIONS: Readonly<Record<string, string | undefined>> = {
  LOCAL_EXECUTION_CANCELLED: `The baseline was cancelled after owned cleanup completed. ${BASELINE_CANCELLED_REMEDIATION}`,
  LOCAL_CANCELLATION_CLEANUP_PENDING: `The baseline was cancelled and owned workload cleanup is still pending: check for a runner or verifier process that still runs. ${BASELINE_CANCELLED_REMEDIATION}`,
}

const APPROVAL_SPEC_REMEDIATION =
  "Review the approval --spec file: preserve its schema and case_ids; provide a real reviewer_id and ISO UTC decided_at; verify every leakage_checklist entry; then change pending to approved. Do not mark unverified checks true merely to proceed."
const PROPOSAL_SPEC_REMEDIATION =
  "Review the listed fields (up to the first eight; others may remain) in the private proposal spec and docs/FIRST_OWN_EVALUATION.md. Preserve generated source bindings; claim strong evidence only when independently reviewed evidence supports it. Import does not apply a change or approve execution."

const TRAJECTORY_INTEGRITY_REMEDIATION =
  "Preserve the stored trajectory records and original integrity key. Inspect the saved run and its attempts; do not edit sealed records, replace the key, or start a new evaluation to hide a binding failure."
const INVENTORY_ENTRY_LIMIT_REMEDIATION =
  "The stored run inventory exceeds the bounded read allowance. Preserve the alias, .goppi records and original key; inspect prior activity and possible charges. Do not delete entries, start a fresh alias as a recovery shortcut, or resume execution by raising the read limit."
const INVENTORY_TIME_LIMIT_REMEDIATION =
  "The stored run inventory exceeded its cooperative read-time allowance. Preserve the alias, .goppi records and original key; inspect prior activity and possible charges before any bounded read-only recovery."
const INVENTORY_BYTE_LIMIT_REMEDIATION =
  "The stored run inventory exceeded a read or record byte ceiling. This cycle may already have spent model budget. Preserve the alias, .goppi records and original key; inspect prior activity and possible charges. Do not delete or truncate evidence, or retry the alias as if no attempt ran. Bounded read-only recovery is separate from execution authority."

const CLAUDE_API_KEY_PLACES =
  "put a Claude Console API key in the variable that the plan names, for this command only, or in the project's .env file (mode 0600)"
const CLAUDE_SUBSCRIPTION_ROUTE =
  "If you have only a claude.ai subscription, make the answers of both sides in your own Claude Code session and score them with goppi assessment paired-grade; see docs/EXTERNAL_PAIRED_ASSESSMENT.md."

const FAILURE_REMEDIATIONS: Readonly<Record<string, string>> = {
  ARM_SCHEDULE_CASES_MISMATCH:
    "The sealed plan holds an arm order for other cases, or another case order, than the approved evalset gives. No session started. Seal the plan again from its authoring file for this approved evalset.",
  ARM_SCHEDULE_TOO_LARGE:
    "The arm order of this plan would have more than 400,000 entries (cases of the three stages times repeats). No plan was sealed. Use fewer repeats or a smaller approved evalset.",
  ...EXTERNAL_PAIRED_REMEDIATIONS,
  CLAUDE_LOGIN_UNSUPPORTED: `Run Claude Code with an API key: ${CLAUDE_API_KEY_PLACES}. Then run goppi config plan profile --agent claude-account --executable <absolute-path> --credential-env <ENV_NAME> --model <model-id>, and use its runner in a new plan with a new run alias. ${CLAUDE_SUBSCRIPTION_ROUTE} No model call started.`,
  CLAUDE_API_KEY_MISSING: `Set the API key: ${CLAUDE_API_KEY_PLACES}. Then run the same command again. ${CLAUDE_SUBSCRIPTION_ROUTE} This command started no model call and used no new execution grant or run alias. Goppi does not use a saved login instead.`,
  CLAUDE_VERSION_UNSUPPORTED: `Goppi runs Claude Code ${CLAUDE_CODE_NATIVE_VERSIONS.join(", ")}. Install one of them in a new folder, so your own Claude Code does not change: npm install --prefix <new-folder> @anthropic-ai/claude-code@${CLAUDE_CODE_NEWEST_NATIVE_VERSION} && node <new-folder>/node_modules/@anthropic-ai/claude-code/install.cjs. Then use <new-folder>/node_modules/.bin/claude as the executable. No model call started.`,
  CLAUDE_VERSION_CHANGED:
    "Put back the executable that the plan names, or make a new plan: run goppi config plan profile --agent claude-account again, then use its runner in a new plan with a new run alias. No model call started.",
  CLAUDE_ACCOUNT_PROBE_FAILED:
    "Run the selected executable with --version. It must finish within 30 seconds and print one line. When it says that the native binary is not installed, npm did not run the install script: run node <install-folder>/node_modules/@anthropic-ai/claude-code/install.cjs. No model call started.",
  EXECUTABLE_TOO_LARGE:
    "Goppi reads the whole executable at each start and keeps a private copy, so it refuses a larger file. Check that the path names the program itself. For Claude Code, use a version from docs/SUPPORT_MATRIX.md. No model call started.",
  AUTHORING_EXCHANGE_GENERATION_RECORD_MISSING:
    "Restore the original private generation record. The draft links to that record, so Goppi cannot export a complete authoring exchange.",
  GENERATION_RECORD_TOO_LARGE:
    "Reduce the model response, then generate again. Goppi did not store this generation record or create a draft.",
  SPLIT_SALT_SUPPLIED: SPLIT_SALT_SUPPLIED_REMEDIATION,
  SPLIT_SALT_RECORD_MISSING:
    "A draft already uses this evalset_id, but goppi keeps no generated split salt for it, so drafting without split_policy.salt would quietly re-split its cases. Nothing was written. Approve the existing draft as it is, or use a new evalset_id for a new split. If .goppi/authoring/private/split-salts/ was removed or moved, restore it to keep the earlier split.",
  SPLIT_ASSIGNMENT_MISMATCH:
    "This evalset_id already binds a different split assignment across its private key, drafts, current reference, or approval result. Nothing was changed. Restore one verified backup state or use a new evalset_id for a new split; do not replace the key or sealed artifacts.",
  SPLIT_ASSIGNMENT_UNVERIFIABLE:
    "Goppi could not read and verify every existing draft, current reference, or approval result for this evalset_id. Nothing was changed. Preserve the private key and stored artifacts, restore the verified files, then retry.",
  PARTITION_INCOMPLETE: `Explore and confirm each need at least one case. Add cases or move confirm_fraction toward 0.5, then draft again. goppi tries up to 64 random salts for a new evalset_id, reuses the salt it keeps for an existing one and never draws another for it, and uses a synthetic fixture's salt as written. ${SPLIT_CHANGE_WARNING}`,
  EXECUTION_RECOVERY_REQUIRED:
    "The Docker create result is still unresolved, so this run has no terminal result; Docker may have started it. Preserve the .goppi journal and the reserved Docker name, and do not start a new alias until the attempt is reconciled. For a run that is not a final evaluation, wait for any command still using it to finish, then rerun the same alias: recovery checks the reserved name and removes a late container without starting it. A final evaluation never recovers an attempt, so rerunning it is refused; inspect the reserved Docker name and the journal instead.",
  LOCAL_EVIDENCE_SOURCE_INVALID:
    "Preserve the original .goppi evidence and local integrity key. A stored approved case, checkpoint, receipt or evidence bundle needed for this method is missing or inconsistent. Restore only verified original artifacts; do not delete records, recreate the key, or start a new run to hide the mismatch.",
  NODE_VERSION_UNSUPPORTED: `Use ${SUPPORTED_NODE_TEXT} to generate a local example; the native and AA plans bind the exact host Node executable. No example files were written.`,
  PAIRED_PLAN_DRAFT_SOURCE_INVALID:
    "Check --proposal, --run and --case. This command accepts only a baseline that ran with the supported Pi version, a proposal that came from this baseline run and case, and a harness that did not change after that run. For a baseline that ran with Claude Code, write the plan as docs/BASELINE_DISCOVERY.md describes. After a new baseline, make a new proposal from it with goppi propose draft --run <new baseline>. If all this is right, a stored source artifact is damaged or missing: restore the original; the draft command does not repair or substitute it.",
  PAIRED_PLAN_DRAFT_OUTPUT_INVALID:
    "Inspect the existing private plan worksheet under .goppi/authoring. Restore its fixed source bindings or use a separately reviewed private copy; Goppi does not overwrite conflicting or unsafe files.",
  PROPOSAL_DRAFT_SOURCE_INVALID:
    "Inspect the authenticated baseline source, exact explore case, verifier result and current harness. Restore original sealed artifacts or choose a valid recorded failure; the draft command does not repair them.",
  PROPOSAL_DRAFT_OUTPUT_INVALID:
    "Inspect the existing private draft under .goppi/authoring. Restore its fixed source binding or use a separately reviewed private copy; Goppi does not overwrite conflicting or unsafe files.",
  PROPOSAL_DRAFT_LIMIT_EXCEEDED:
    "The bounded source, harness or template limit was exceeded. Inspect local artifacts and use a smaller reviewed baseline; no new draft was admitted.",
  PAIRED_TRAJECTORY_AUTHENTICATION_FAILED: TRAJECTORY_INTEGRITY_REMEDIATION,
  PAIRED_TRAJECTORY_ADMISSION_MISMATCH: TRAJECTORY_INTEGRITY_REMEDIATION,
  PAIRED_TRAJECTORY_CAPTURE_CONFLICT: TRAJECTORY_INTEGRITY_REMEDIATION,
  PAIRED_TRAJECTORY_STORAGE_FAILED:
    "Trajectory storage could not be read or published. Preserve the records and original key, then inspect recorded attempts and the storage prerequisite before resuming the same run; earlier model work may already have occurred. Do not automatically start another evaluation.",
  PAIRED_TRAJECTORY_LIMIT_EXCEEDED:
    "The trajectory record or read exceeds its documented bounds. Preserve the evidence and inspect the limit; do not truncate or edit sealed records to make them pass.",
  OFFLINE_ASSESSMENT_INPUT_INVALID:
    "Use goppi assessment prepare with a strict canonical one-case spec, then review its exact private material and complete the declaration before execute. Do not edit authenticated stored evidence to repair an invalid input.",
  OFFLINE_ASSESSMENT_LIMIT_EXCEEDED:
    "Keep the selected answer, case, verifier and resource ceilings within the documented assessment limits before starting a new assessment.",
  OFFLINE_ASSESSMENT_ADMISSION_CAPACITY:
    "Preserve the existing assessment records. The project has admitted the maximum 64 assessment IDs; use assessment show to inspect stored evidence before choosing a new project.",
  OFFLINE_ASSESSMENT_ADMISSION_CONTENTION:
    "Preserve the assessment records and inspect concurrent assessment activity. Admission remained contested after bounded retries; do not start a verifier automatically or delete admission records to force another attempt.",
  OFFLINE_ASSESSMENT_IDENTITY_CONFLICT:
    "This assessment ID already binds different inputs. Use assessment show to inspect stored evidence and a new ID for changed inputs.",
  OFFLINE_ASSESSMENT_ARTIFACT_INVALID:
    "Preserve the assessment files and restore the verified original local artifacts and integrity key; do not delete or regenerate them to retry.",
  REVIEWED_ANSWER_EXPORT_SOURCE_INVALID:
    "Use goppi assessment show to inspect this assessment. If its stored evidence cannot be verified, preserve the reviewed assessment and original local integrity key and restore only verified originals before exporting again.",
  REVIEWED_ANSWER_EXPORT_RESOURCE_UNAVAILABLE:
    "The packaged pinned UME schema resource is missing or invalid. Preserve the assessment and local key; verify or reinstall the exact Goppi package before exporting again.",
  REVIEWED_ANSWER_EXPORT_LIMIT_EXCEEDED:
    "Keep the reviewed assessment and exchange members within their documented bounds; preserve existing evidence and use a separately reviewed source for a new assessment if needed.",
  REVIEWED_ANSWER_EXPORT_OUTPUT_INVALID:
    "Use a fresh normalized absolute --output directory outside the source project under an existing parent. Goppi will not overwrite an existing path; preserve any partial exchange or salt directory an interrupted export left and choose fresh paths for both.",
  REVIEWED_ANSWER_EXPORT_SALT_OUTPUT_INVALID:
    "Use a fresh normalized absolute --source-salt-output directory outside the source project, under an existing parent and different from --output. Goppi writes the private salt there before the exchange and will not overwrite an existing path.",
  REVIEWED_ANSWER_VERIFY_INPUT_INVALID:
    "Use a normalized absolute path to the five-member reviewed exchange directory, with no symbolic links; preserve its original bytes. A historical operator-answer exchange, which has schema.json, is checked with goppi evalset verify-assessment-exchange.",
  REVIEWED_ANSWER_VERIFY_LIMIT_EXCEEDED:
    "Inspect the exchange size and the read deadline. Preserve the original bytes; do not truncate evidence to pass verification.",
  REVIEWED_ANSWER_VERIFY_EXCHANGE_INVALID:
    "The portable exchange closure is inconsistent. Preserve the five original members and obtain an independently reviewed fresh export from the authenticated source.",
  REVIEWED_ANSWER_VERIFY_SOURCE_PAIR_INCOMPLETE:
    "Pass both --source, the separately retained answer, and --source-salt, the private salt directory that assessment export wrote; either alone cannot check the answer. Without both, verify only the exchange closure.",
  REVIEWED_ANSWER_VERIFY_SOURCE_SALT_INVALID:
    "Use the normalized absolute path of the private salt directory that assessment export wrote, holding only its original source-salt.json; preserve its bytes.",
  REVIEWED_ANSWER_VERIFY_SOURCE_SALT_MISMATCH:
    "This salt directory belongs to a different export. Use the salt directory written by the same export as this exchange, and preserve both.",
  REVIEWED_ANSWER_VERIFY_SOURCE_INVALID:
    "Use a normalized absolute path to the separately retained answer: one regular file that does not change while it is read. Preserve its original bytes.",
  REVIEWED_ANSWER_VERIFY_SOURCE_MISMATCH:
    "The retained answer, or its salt file, differs from what this exchange committed to. Preserve both originals and investigate the difference before using the exchange.",
  ASSESSMENT_EXPORT_UNSUPPORTED:
    "Each assessment format has its own exchange: a reviewed answer assessment uses goppi assessment export, and a historical operator-answer assessment uses goppi evalset export-assessment. Use goppi assessment show to see which this assessment is.",
  OFFLINE_ASSESSMENT_PENDING_HUMAN_REVIEW:
    "This assessment is prepared, but human review of the answer has not been recorded and no verifier execution has started. A person must inspect private review material outside the agent transcript and submit the completed declaration with goppi assessment review.",
  OFFLINE_ASSESSMENT_READY_NOT_EXECUTED:
    "The operator review is recorded, but verifier execution has not started. Run goppi assessment execute only if the user's authorization covers the trusted local verifier; otherwise leave the assessment ready.",
  OFFLINE_ASSESSMENT_READ_INCOMPLETE:
    "Preserve the assessment files and retry the read after checking local storage activity. The bounded read or scan ended before stored state could be established; do not rerun a verifier or edit retained records.",
  OFFLINE_ASSESSMENT_ACTIVITY_UNKNOWN:
    "Use assessment show to inspect this assessment. No verifier is retried while prior activity or cleanup remains unresolved; use a new assessment ID for a separately reviewed attempt.",
  OFFLINE_ASSESSMENT_NOT_FOUND:
    "Check the assessment ID and project directory; assessment show does not create or run an assessment.",
  OFFLINE_ASSESSMENT_EXECUTION_UNAVAILABLE:
    "Check the local Node verifier source and native execution prerequisites; no model runner or credential is required.",
  OPERATOR_ANSWER_EXPORT_SOURCE_INVALID:
    "Use assessment show to inspect historical evidence, then export only an authenticated terminal result. Preserve and restore the original assessment artifacts and local integrity key if verification fails.",
  OPERATOR_ANSWER_EXPORT_LIMIT_EXCEEDED:
    "The authenticated historical assessment cannot fit the bounded exchange profile. The exporter does not truncate cases or reinterpret a reviewed assessment as the older exchange format.",
  OPERATOR_ANSWER_EXPORT_OUTPUT_INVALID:
    "Use a fresh normalized absolute output directory with an existing writable parent. Inspect any newly created destination before retrying, and use a different fresh destination; exports are never overwritten or repaired in place.",
  OPERATOR_ANSWER_VERIFY_INPUT_INVALID:
    "Use a normalized absolute exchange directory containing exactly the five exported regular single-link files. Restore the exact original export when files are missing, added, linked, replaced, or changing. A reviewed exchange, which has schemas.json, is checked with goppi assessment verify-exchange.",
  OPERATOR_ANSWER_VERIFY_LIMIT_EXCEEDED:
    "Use an exchange within the fixed file, total-byte, and read-time bounds. The verifier does not truncate or partially accept an oversized exchange.",
  OPERATOR_ANSWER_VERIFY_EXCHANGE_INVALID:
    "Restore the exact exported five-file closure and verify that copy again. An exchange exported with a different pinned common schema cannot be repaired; export it again from the stored assessment. Portable verification does not repair schemas, manifests, digests, coordinates, or assessment semantics.",
  BASELINE_FAILURE_INVALID:
    "The selected baseline case is not an authenticated binary-false explore observation for this unchanged harness. Inspect the baseline export and current harness, then choose the exact run and case ID; missing, passed, scalar, endpoint-failure or stale evidence cannot author this proposal.",
  BASELINE_DISCOVERY_HARNESS_MISSING:
    "Place your current harness in harness/; a prompt-only Pi harness can use harness/system-prompt.md. Keep private expected answers and verifier material outside harness/. Then rerun baseline prepare with the same --spec and --run. Preparation does not authorize or run a model evaluation.",
  BASELINE_DISCOVERY_INPUT_INVALID:
    "Check the baseline plan, approved nonempty explore selection, binary verifier contract, supported runner profile and per-case/rollout budgets. Use goppi evalset inspect --draft <approved-draft> --human to confirm the reviewed selection before preparing again.",
  BASELINE_DISCOVERY_CREDENTIAL_INVALID:
    "Check the selected OpenAI-compatible runner's declared credential environment variable in the execute environment or this project's private mode-0600 .env. Check file permissions and plan-bound provider settings. Use the full key the provider issued: a key shorter than 16 characters is refused. Keep secret values out of plans, grants and diagnostics.",
  PROVIDER_CREDENTIAL_TOO_SHORT:
    "Set the plan's declared credential environment variable to the full key the provider issued. Goppi refuses a key shorter than 16 characters because it cannot reliably find so short a value in a run's output to withhold that output or stop the run. No model was called.",
  BASELINE_DISCOVERY_ALREADY_CONSUMED:
    "The execution grant was already consumed. Use goppi baseline inspect --run <alias> --human to read stored state. Reconcile activity and any prior charges before planning another run; do not retry this alias or fabricate a replacement grant.",
  BASELINE_DISCOVERY_BUSY:
    "An execution claim is already present. Use goppi baseline inspect --run <alias> --human; do not start another execution while activity is unresolved.",
  BASELINE_DISCOVERY_CACHE_MISSING:
    "Rerun goppi baseline prepare with the same --spec and --run to reconstruct the missing v2 cache from its canonical graph. Preparation does not consume a grant or call a model. A partial or corrupted cache is not repaired this way.",
  BASELINE_DISCOVERY_DATA_IDENTITY_REQUIRED:
    "Inspect goppi config identity show --json. For an existing legacy project without a data identity, use goppi config identity enroll --human, then prepare again. Enrollment is not execution approval.",
  BASELINE_DISCOVERY_ARTIFACT_INVALID:
    "Stored baseline evidence or canonical input is missing, inconsistent or corrupt. Preserve the files and restore verified original evidence; do not reinitialize or delete records to retry execution.",
  BASELINE_DISCOVERY_AUTHORITY_INVALID:
    "The local execution authority does not match this workspace. Inspect goppi config identity show --json and the original workspace; do not copy keys or replace authority to reuse an old grant.",
  BASELINE_DISCOVERY_AUTHORIZATION_EXPIRED:
    "The grant has expired. Review the prepared input and remaining execution state before issuing a newly approved grant. Do not merely change timestamps to bypass expiry.",
  BASELINE_DISCOVERY_AUTHORIZATION_INVALID:
    "Review the grant against baseline prepare's exact input binding, alias, validity period and budget. Evaluation-set approval and credential presence do not authorize execution.",
  BASELINE_DISCOVERY_NOT_PREPARED:
    "Use goppi baseline prepare --spec <private-plan.json> --run <alias> --human with an approved explore evaluation set before execution. Preparation does not call a model or create an execution grant.",
  BASELINE_DISCOVERY_IDENTITY_CONFLICT:
    "This alias or its frozen inputs conflict with the requested plan. Preserve existing records and inspect the original preparation; changed inputs require a separately prepared alias and reviewed grant.",

  PROJECT_CONFIG_MISSING:
    "For a new project, run goppi init --target <your-harness-directory> --human, then retry the same cycle. For the synthetic example, use goppi init --target harness --human. Existing authoring and sealed plans are retained. If this project already has recorded runs, restore its original config instead of recreating it.",
  PROJECT_CONFIG_INVALID:
    "Inspect .goppi/config.json with goppi config migrate --check and restore a known-good project configuration before retrying. goppi init does not overwrite or repair an existing invalid config. Do not delete run evidence or regenerate config to bypass its integrity checks.",
  PROJECT_CONFIG_TOO_LARGE:
    "The project config exceeds 64 KiB, so this invocation started no new runner attempt. Restore a known-good .goppi/config.json or remove unnecessary whitespace, then check it with goppi config migrate --check. Keep the original project identity and run evidence; inspect prior activity and possible charges before resuming an existing alias.",
  RUN_ALREADY_RESERVED:
    "This run alias was reserved by another invocation. Inspect goppi run show --run <alias> --human and reconcile activity and possible charges before a human decides whether to resume; do not start a second execution automatically.",
  EXECUTION_BUSY:
    "An attempt this command reached is still held by its recorded owner: a goppi process on this host that is running it or stopped while its cleanup was pending, or a process on another host. It was not started again. Wait for that process to end, then run the same command again. In a long-lived host such as an MCP server or a Pi session the owner can be that host's own process: end it first so that the next command recovers the attempt. An attempt recorded on another host is recovered there.",
  EXECUTION_CONFLICT:
    "An executable or a recorded attempt differs from what this command expects, so the process was not started. If the evaluated CLI or its runtime was updated after the plan was sealed, seal a new plan. If not, and the run is native, a process can have changed Goppi's copy of the executable: while no goppi run is active, remove goppi-<user ID>-executables in TMPDIR, /var/tmp or /tmp (chmod -R u+rwX makes it removable), and run the same command again. Do not change stored records.",
  RUN_DIRECTORY_UNAVAILABLE:
    "Goppi found no directory outside the project in which a native process can start, so the process was not started and its attempt was not reserved. It looked in TMPDIR, /var/tmp and /tmp. The run and the copy of the executable each need a directory that you can write to, on a file system with free space that permits execution (not mounted noexec). The run also needs a short path. Make such a directory and name it in TMPDIR, for example with `mkdir -m 700 /var/tmp/g && export TMPDIR=/var/tmp/g`. Then run the same command again.",
  LOCAL_RUN_INVENTORY_PRESENCE_INVALID:
    "The incomplete run's inventory or prior runner accounting cannot be verified. Preserve .goppi and its original local integrity key, inspect prior activity and possible charges, and do not recreate missing artifacts or resume this alias to bypass the mismatch.",
  LOCAL_RUN_FIXED_PROGRAM_CHANGED:
    "This unfinished run was started by a goppi whose fixed programs (the conformance runner or the isolated JSON producer) differ from this one's, and resuming it would mix the two in one comparison, so nothing was executed. Finish it with the goppi that started it, or evaluate the same plan under a new run alias. Inspect possible prior charges first with goppi run state --run <alias> --human.",
  LOCAL_RUN_FIXED_PROGRAM_EVIDENCE_UNVERIFIED:
    "This saved candidate failure cannot be replayed because its fixed-program evidence does not prove that the harness runner loaded. Version 2 wrote its start marker before import, and missing or unreadable version evidence is also unverified. The stored result is preserved. Inspect the original run and possible charges, then use a new run alias if a fresh evaluation is needed.",
  LOCAL_RUN_INVENTORY_OWNERSHIP_CONFLICT:
    "The run inventory was already claimed by another owner or contains conflicting state. Preserve .goppi and its original key, inspect prior activity and charges, and do not repair or retry this alias automatically.",
  LOCAL_RUN_INVENTORY_PLAN_LIMIT:
    "The planned runner-unit count exceeds the resumable inventory ceiling of 10,000. Reduce the reviewed cases or repeats before sealing a new plan; this invocation did not reserve the alias or start a model attempt.",
  LOCAL_RUN_INVENTORY_BYTE_LIMIT: INVENTORY_BYTE_LIMIT_REMEDIATION,
  LOCAL_RUN_INVENTORY_RECORD_TOO_LARGE: INVENTORY_BYTE_LIMIT_REMEDIATION,
  LOCAL_OBSERVATION_ENTRY_LIMIT: INVENTORY_ENTRY_LIMIT_REMEDIATION,
  LOCAL_OBSERVATION_TIME_LIMIT: INVENTORY_TIME_LIMIT_REMEDIATION,
  LOCAL_RESUME_REPLAY_ENTRY_LIMIT: INVENTORY_ENTRY_LIMIT_REMEDIATION,
  LOCAL_RESUME_REPLAY_TIME_LIMIT: INVENTORY_TIME_LIMIT_REMEDIATION,
  LOCAL_TRANSPORT_WAIT_ENTRY_LIMIT: INVENTORY_ENTRY_LIMIT_REMEDIATION,
  LOCAL_TRANSPORT_WAIT_TIME_LIMIT: INVENTORY_TIME_LIMIT_REMEDIATION,
  LOCAL_TRANSPORT_WAIT_RECORD_LIMIT:
    "A transport-wait record exceeded the private record ceiling. Preserve existing run evidence and possible charges; do not truncate the record or retry a consumed runner attempt.",
  LOCAL_EXECUTION_CANCELLED:
    "Goppi stopped the command and cleaned up. For goppi cycle, the same run alias keeps the finished stages, but it can lose the finished answers of the open stage, make more model calls, and still end as incomplete. For a complete comparison, use a new run alias. For another command, look at the stored state first (goppi baseline inspect or goppi assessment show). A baseline whose execution grant is used cannot run again with the same run alias.",
  LOCAL_CANCELLATION_CLEANUP_PENDING:
    "Owned workload cleanup is still pending; retry after cleanup can be reconciled.",
  HOLDOUT_EXPOSURE_RECEIPT_BLOCKED: RECEIPT_PATH_REMEDIATION,
  HOLDOUT_EXPOSURE_RECEIPT_INVALID: RECEIPT_PATH_REMEDIATION,
  HOLDOUT_EXPOSURE_RECEIPT_CONFLICT:
    "No held-out case was released by this attempt. A receipt with a different identity or material already exists for this run; inspect it, and evaluate under a new run alias because goppi never replaces receipts.",
  HOLDOUT_EXPOSURE_ADMISSION_REQUIRED:
    "Internal wiring defect: a plan-v4 held-out stage started without exposure admission, and no held-out case was released. Report this defect; do not retry around it.",
  HOLDOUT_EXPOSURE_CASE_LIMIT: RECEIPT_SIZE_REMEDIATION,
  HOLDOUT_EXPOSURE_RECEIPT_TOO_LARGE: RECEIPT_SIZE_REMEDIATION,
  VERIFIER_CASE_INPUT_LIMIT:
    "A private case's verifier request is over the verifier input limit even with an empty answer, so no answer to that case can be verified and the stage stopped instead of scoring it. Shorten the case's instruction or verifier body, approve the evalset again, and evaluate under a new run alias.",
  ISOLATED_JSON_METHOD_INVALID:
    "The approved cases do not form one valid isolated JSON evaluation method for Docker. Review the case calls and verifier declarations, then approve a corrected evalset before a new run.",
  ISOLATED_JSON_VERIFIER_PLAN_MISMATCH:
    "The plan's verifier program does not match the fixed compare-json scorer required by the approved cases. Regenerate the plan from the approved evalset before starting a new run.",
  ISOLATED_JSON_EXECUTION_NOT_READY:
    "The isolated JSON stage could not safely continue from its current evidence. Inspect the saved run and original artifacts before retrying the same alias; a receipt-only attempt is not re-executed to invent a result.",
  ISOLATED_EVIDENCE_READ_BUDGET_UNSUPPORTED:
    "The approved stage case counts and planned repeats exceed the bounded evidence read allowance. No new runner attempt started. Prepare a smaller evalset and plan, then use a new run alias; the existing run artifacts remain unchanged.",
  LOCAL_HOLDOUT_EXPOSURE_BINDING_INVALID:
    "The stored result's held-out exposure receipt is missing, altered, or mismatched, so the result cannot be verified. Nothing was re-executed; inspect .goppi/holdout-exposures, and evaluate under a new run alias if a fresh result is needed.",
}

function failureOutcome(cause: unknown, request: ApplicationCommandRequest): LocalCommandOutcome {
  const offlineInputCode =
    cause instanceof OfflineAssessmentError &&
    (cause.code === "OFFLINE_ASSESSMENT_INPUT_INVALID" ||
      cause.code === "OFFLINE_ASSESSMENT_LIMIT_EXCEEDED")
      ? cause.code
      : undefined
  const exchangeInputCode =
    cause instanceof OperatorAnswerExchangeVerifyError &&
    cause.code === "OPERATOR_ANSWER_VERIFY_INPUT_INVALID"
      ? cause.code
      : undefined
  // Every path or file the caller supplied to verify is input; an export bound is not.
  const reviewedInputCode =
    cause instanceof ReviewedAnswerExchangeVerifyError &&
    (cause.code === "REVIEWED_ANSWER_VERIFY_INPUT_INVALID" ||
      cause.code === "REVIEWED_ANSWER_VERIFY_LIMIT_EXCEEDED" ||
      cause.code === "REVIEWED_ANSWER_VERIFY_SOURCE_PAIR_INCOMPLETE" ||
      cause.code === "REVIEWED_ANSWER_VERIFY_SOURCE_SALT_INVALID" ||
      cause.code === "REVIEWED_ANSWER_VERIFY_SOURCE_INVALID")
      ? cause.code
      : undefined
  // The alias names a run that cannot resume; another alias can evaluate the same plan.
  const resumeInputCode = cause instanceof LocalRunFixedProgramChangedError ? cause.code : undefined
  // A curated spec that writes a split salt is input the domain refuses by name.
  const authoringInputCode =
    cause instanceof LocalEvalsetAuthoringError && cause.code === "SPLIT_SALT_SUPPLIED"
      ? cause.code
      : undefined
  const versionRefusalCode =
    cause instanceof DocumentVersionError || cause instanceof PlanPolicyError
      ? cause.code
      : undefined
  const domainInputCode =
    offlineInputCode ??
    exchangeInputCode ??
    reviewedInputCode ??
    resumeInputCode ??
    authoringInputCode ??
    versionRefusalCode
  const inputInvalid =
    cause instanceof LocalCommandInputError ||
    cause instanceof z.ZodError ||
    domainInputCode !== undefined
  const failureCode =
    domainInputCode ?? (inputInvalid ? "LOCAL_COMMAND_INPUT_INVALID" : safeFailureCode(cause))
  const cleanup = safeCleanupState(cause)
  const keySearch = keySearchFailure(failureCode, request.command)
  const fallback =
    request.command === "report" || request.command === "measure" || request.command === "gate"
      ? "Use goppi run list --human to inspect saved aliases, then goppi run show --run <alias> --human to inspect stored evidence. If integrity verification fails, restore the original project artifacts and integrity key; do not reinitialize the project or create a replacement key."
      : "Inspect the referenced local artifact or execution prerequisite, then retry."
  let remediation: string
  if (cause instanceof DocumentVersionError || cause instanceof PlanPolicyError) {
    remediation = cause.remediation
  } else if (cause instanceof NativeAutomationPolicyError) {
    remediation = nativePolicyRemediation(cause.code, request)
  } else if (domainInputCode !== undefined) {
    remediation = FAILURE_REMEDIATIONS[domainInputCode] ?? fallback
  } else if (inputInvalid) {
    remediation =
      cause instanceof LocalCommandInputError && cause.remediation !== undefined
        ? cause.remediation
        : request.command === "baseline" && request.args[0] === "prepare"
          ? BASELINE_PREPARE_INPUT_REMEDIATION
          : request.command === "assessment" && request.args[0] === "author"
            ? "Use the exact goppi assessment author options and project-relative UTF-8 component files. For --source-kind synthetic or git_pr, also supply --source-reference."
            : "Use the exact command syntax and a strict project-relative JSON spec."
  } else if (cleanup === "pending") {
    remediation = CLEANUP_PENDING_REMEDIATION
  } else {
    remediation =
      safeRemediationOverride(cause) ??
      splitSaltRecordRemediation(cause) ??
      (request.command === "baseline" && request.args[0] === "execute"
        ? BASELINE_CANCELLED_REMEDIATIONS[failureCode]
        : undefined) ??
      keySearch?.remediation ??
      FAILURE_REMEDIATIONS[failureCode] ??
      fallback
  }
  const invalidFields =
    cause instanceof LocalCommandInputError
      ? cause.invalidFields
      : cause instanceof LocalProposalImportError && cause.fieldPaths.length > 0
        ? fieldPaths(cause.fieldPaths.map((path) => ({ path })))
        : cause instanceof LocalEvalsetAuthoringError
          ? cause.fieldPaths
          : cause instanceof ExternalPairedError
            ? cause.invalidFields
            : undefined
  return {
    status: "refused",
    code: inputInvalid ? "COMMAND_INPUT_INVALID" : "COMMAND_FAILED",
    exit_code: 3,
    data: {
      failure_code: failureCode,
      ...(cause instanceof DocumentVersionError ||
      cause instanceof PlanPolicyError ||
      cause instanceof ProjectNotFoundError ||
      cause instanceof ClaudeAccountError ||
      cause instanceof PiModelDeclarationError ||
      (cause instanceof NativeMaterialError && cause.code === "EXECUTABLE_TOO_LARGE")
        ? { message: cause.message }
        : keySearch === undefined
          ? {}
          : { message: keySearch.message }),
      ...(cleanup === undefined ? {} : { cleanup }),
      ...(invalidFields === undefined ? {} : { invalid_fields: [...invalidFields] }),
      remediation,
    },
  }
}

/** Names the private split salt record a refusal is about, and how to repair it. */
function splitSaltRecordRemediation(cause: unknown): string | undefined {
  if (
    cause instanceof LocalEvalsetAuthoringError &&
    cause.code === "SPLIT_SALT_RECORD_INVALID" &&
    cause.recordPath !== undefined
  )
    return `The private split salt record kept for this evalset_id is unreadable or does not match it: ${cause.recordPath}. No draft was written, and goppi does not repair or replace the record. Restore the original record to keep the earlier split, or use a new evalset_id for a new split. ${SPLIT_CHANGE_WARNING}`
  // A refusal that names its own repair, such as a parent directory's mode, is answered before this.
  const unreadable = unreadableSplitSaltRecord(cause)
  if (unreadable === undefined) return undefined
  const quoted = shellSingleQuote(unreadable)
  return `The private split salt record kept for this evalset_id is not a private file goppi can read: ${quoted}. It must be a regular file of at most 4 KiB, owned by you, with mode 0600 and no other hard links. If only its mode is wrong, run from the project root: chmod 600 ${quoted}. Otherwise restore the original record; goppi does not repair or replace it. No draft was written. To start a new split instead, use a new evalset_id. ${SPLIT_CHANGE_WARNING}`
}

function nativePolicyRemediation(
  code: NativeAutomationPolicyError["code"],
  request: ApplicationCommandRequest,
): string {
  if (code === "NATIVE_POLICY_MISSING")
    return "The private project policy is missing. Restore the original policy before further native work; inspect prior activity and do not recreate policy or evidence to bypass recorded history."
  if (code === "NATIVE_POLICY_INVALID")
    return "The private project policy is unreadable, unsafe, malformed or too large. Restore a reviewed original policy and inspect prior activity before further native work."
  if (
    request.command === "assessment" ||
    (request.command === "baseline" && request.args[0] === "check-verifier")
  )
    return "This project requires contained automation, but this verifier-only command has no Docker form. Inspect the project policy and prior activity; do not weaken the policy solely to run this command."
  if (request.command === "cycle")
    return "This project requires contained automation. Use a reviewed sealed Docker plan with --docker-plan for a supported cycle."
  return "This native command cannot run while this project requires contained automation. Inspect the project policy and use a supported contained workflow where one exists."
}

/**
 * A cause-specific remediation, e.g. a private-namespace directory refusal that names its
 * path, current mode and the required mode. Only a cause that sets this itself carries one;
 * every other failure keeps the generic per-code or fallback remediation unchanged.
 */
function safeRemediationOverride(cause: unknown): string | undefined {
  if (cause instanceof CodexSkillSetupError || cause instanceof PiModelDeclarationError)
    return cause.remediation
  if (!(cause instanceof Error) || !("context" in cause)) return undefined
  const context = cause.context
  if (typeof context !== "object" || context === null || !("remediation" in context)) {
    return undefined
  }
  const remediation = context.remediation
  return typeof remediation === "string" && remediation.length > 0 ? remediation : undefined
}

/**
 * Owned-workload state carried by a stage error, mirroring the way a cancellation
 * surfaces the same fact through its failure code. Without it a caller cannot tell a
 * stage that stopped after cleanup completed from one that left a workload to reconcile.
 */
function safeCleanupState(cause: unknown): "removed" | "complete" | "pending" | undefined {
  if (!(cause instanceof Error) || !("cleanup" in cause)) return undefined
  const cleanup = cause.cleanup
  return cleanup === "removed" || cleanup === "complete" || cleanup === "pending"
    ? cleanup
    : undefined
}

function safeFailureCode(cause: unknown): string {
  if (
    cause instanceof Error &&
    "code" in cause &&
    typeof cause.code === "string" &&
    /^[A-Z][A-Z0-9_]{2,127}$/.test(cause.code)
  ) {
    return cause.code
  }
  return "LOCAL_COMMAND_FAILED"
}

function projectFile(root: string): string {
  return `${root}/goppi.project.json`
}

class LocalCommandInputError extends ApplicationError {
  readonly remediation: string | undefined
  readonly invalidFields: readonly string[] | undefined

  constructor(localCode: string, remediation?: string, invalidFields?: readonly string[]) {
    super("CLI_USAGE_INVALID", { local_code: localCode })
    this.remediation = remediation
    this.invalidFields = invalidFields
  }
}

class LocalDockerPreflightError extends Error {
  readonly code:
    | "DOCKER_EXECUTABLE_UNAVAILABLE"
    | "DOCKER_IMAGE_INSPECTION_FAILED"
    | "DOCKER_IMAGE_INSPECTION_TIMEOUT"
    | "DOCKER_IMAGE_IDENTITY_INVALID"

  constructor(code: LocalDockerPreflightError["code"]) {
    super(code)
    this.name = "LocalDockerPreflightError"
    this.code = code
  }
}

class LocalPlanSelectorConflictError extends Error {
  readonly code = "LOCAL_PLAN_SELECTOR_CONFLICT"
  constructor() {
    super("Choose exactly one of --plan and --docker-plan")
    this.name = "LocalPlanSelectorConflictError"
  }
}
async function sealNativePlanCommand(
  request: ApplicationCommandRequest,
): Promise<LocalCommandOutcome> {
  const statement = gateStatement(request.args, ["plan", "seal", "--spec"])
  const input = await readJsonSpec(request.system.cwd, option(request.args, "--spec"))
  assertNotRemovedGoppiDocumentWithPolicy(input)
  checkPolicyAuthoring(input, statement)
  assertInputTypesUsable(input)
  let spec: ReturnType<typeof parseLocalNativeCyclePlanAuthoring>
  try {
    spec = parseLocalNativeCyclePlanAuthoring(input)
  } catch (cause) {
    if (cause instanceof z.ZodError)
      throw new LocalCommandInputError(
        "LOCAL_COMMAND_INPUT_INVALID",
        "Complete and review every reported policy field in the private worksheet, then seal it again.",
        planInvalidFieldPaths(cause, input),
      )
    throw cause
  }
  if (spec.runner.profile === "claude_code_2_1_341_native") requireClaudeApiKeyRunner(spec.runner)
  const approvedDraftDigest = await resolveLocalReference(
    request.system.cwd,
    "draft",
    spec.approved_draft,
  )
  const proposalDigest = await resolveLocalReference(request.system.cwd, "proposal", spec.proposal)
  await assertNativeAutomationAllowed(request.system.cwd)
  // Every native plan seals a per-case arm schedule for the approved partition. A wrong model
  // declaration or program is still refused before the approved cases are read.
  assertPiModelDeclaration(spec.runner)
  await validateLocalNativePlanExecutables(spec)
  const scheduledCases = await loadApprovedEvalset(
    projectFile(request.system.cwd),
    approvedDraftDigest,
  )
  const plan = createLocalNativeCyclePlan(spec, {
    ...statement,
    approvedDraftDigest,
    proposalDigest,
    stageCases: developmentStageCaseIds(scheduledCases.partition),
  })
  const { approved } = await validateLocalNativePlanResources(request.system.cwd, plan, {
    approved: scheduledCases,
    executablesChecked: true,
  })
  await storeLocalNativeCyclePlan(request.system.cwd, plan, statement)
  await storeLocalReference(request.system.cwd, "plan", plan.plan_id, plan.content_digest, {
    backend: "native",
  })
  return success({
    schema: "goppi.local_command_output.v1",
    action: "native_plan_seal",
    backend: "native",
    alias: plan.plan_id,
    plan_digest: plan.content_digest,
    arm_order: localPlanArmOrderView(plan),
    model_contacted: false,
    ...sealGuidance(plan, approved, "--plan"),
  })
}

/** Tells the author of a plan what its number of approved cases cannot show. */
function sealGuidance(
  plan: Parameters<typeof sealedComparisonLock>[0],
  approved: Pick<ApprovedEvalsetBundle, "partition">,
  selector: "--plan" | "--docker-plan",
) {
  const locked = sealedComparisonLock(plan)
  if (locked)
    return {
      screen_requires: locked.screen_requires,
      notices: locked.notices,
      planned_exchange_rows: locked.planned_exchange_rows,
      next_command: sealedPlanNextCommand(selector, plan.content_digest, false),
      limitations:
        plan.independence_declared === true
          ? comparisonCaseLimitations(plan)
          : [
              "Independence is not declared. This comparison cannot establish an improvement or non-regression.",
              ...locked.notices.map(
                (notice) =>
                  `With equal results, these held-out cases cannot establish not_worse (${notice}).`,
              ),
            ],
    }
  if (plan.measurement_policy.schema !== "goppi.measurement_policy.v2")
    throw new TypeError("PLAN_POLICY_INVALID")
  const cases = (stage: DevelopmentStage) =>
    orderedDevelopmentStageCaseIds(approved.partition, stage).length
  const limitations = sealedPlanLimitations(
    { ...plan, measurement_policy: plan.measurement_policy },
    {
      held_in: cases("held_in"),
      held_out: cases("held_out"),
    },
  )
  return {
    next_command: sealedPlanNextCommand(selector, plan.content_digest),
    ...(limitations.length === 0 ? {} : { limitations }),
  }
}

function sealedPlanNextCommand(
  selector: "--plan" | "--docker-plan",
  planDigest: string,
  gate = true,
): string {
  const alias = defaultLocalRunAlias(planDigest)
  return `goppi cycle ${selector} ${planDigest} --run ${alias}${gate ? " " + GATE_FLAG : ""}`
}
