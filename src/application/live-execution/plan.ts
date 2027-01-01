import { z } from "zod"

import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../../contracts/common.js"
import { HarnessPathSchema } from "../../contracts/harness-path.js"
import { LocalAliasSchema } from "../../contracts/local-alias.js"
import { PiDeclaredModelSchema } from "../../contracts/pi-declared-model.js"
import {
  OPENAI_COMPATIBLE_PROVIDER,
  OpenAiCompatibleEndpointSchema,
  PiModelIdSchema,
  PiProviderIdSchema,
  ProviderCredentialEnvNameSchema,
} from "../../contracts/pi-provider.js"
import {
  ComparisonGatePayloadSchema,
  ComparisonGateSchema,
  sealGateClaimPolicy,
} from "../../evidence/gate-claim-policy.js"
import {
  assertNotRemovedGoppiDocumentWithPolicy,
  COMPARISON_POLICY_SCHEMA_V2,
  COMPARISON_POLICY_SCHEMA_V3,
} from "../../measurement/document-version.js"
import {
  calculateMeasurementPolicyDigest,
  MeasurementPolicySchema,
} from "../../measurement/policy.js"
import { type ReadProjectFileOptions, readProjectFile } from "../../project/artifacts.js"
import { DOCKER_LIMIT_CEILINGS } from "../../runtime/docker-contracts.js"
import {
  ArmScheduleError,
  ArmScheduleSchema,
  type ArmScheduleStageCases,
  calculateArmScheduleSeed,
  createArmSchedule,
} from "./arm-schedule.js"
import type { LocalDockerCycleCaseImage } from "./case-images.js"
import {
  acceptsPlanThinkingLevel,
  assertPiModelDeclaration,
  BUILT_IN_LEVEL_MESSAGE,
  PI_THINKING_LEVELS,
} from "./pi-declared-model.js"
import {
  PI_0_84_4_PROFILE_DESCRIPTOR,
  PI_1_3_0_PROFILE_DESCRIPTOR,
  PI_1_8_0_PROFILE_DESCRIPTOR,
} from "./pi-profile-descriptor.js"
import {
  AuthoringMeasurementPolicySchema,
  checkComparisonLock,
  checkPolicyAuthoring,
  type GateStatement,
  normalizeComparisonDeclaration,
  storePlanLock,
  validatePlanPolicy,
} from "./plan-policy.js"

export type { LocalDockerCycleCaseImage } from "./case-images.js"

/**
 * Seconds a run waits for the provider endpoint to answer again after a transport failure,
 * measured per outage: the budget starts again at every successful probe.
 *
 * A disconnected link can fail fresh attempts immediately, so counting failures alone can end
 * a run during a temporary outage. Waiting turns a drop into wall time instead.
 * Thirty minutes allows a temporary outage to recover while ensuring that a
 * link which is genuinely gone stops the run rather than holding it open overnight.
 * Kept for plans sealed before the budget became declarable, whose bytes must not change.
 */
export const PI_DEFAULT_TRANSPORT_WAIT_SECONDS = 1_800

/**
 * Transport failures in a row, across attempts that each began with a successful connectivity
 * probe, before the run closes. The secondary guard behind {@link PI_DEFAULT_TRANSPORT_WAIT_SECONDS}.
 *
 * Waiting answers "the link is gone". It cannot answer "the link is up and the requests still
 * fail", which is what a streak means once every attempt is preceded by a probe that connected:
 * TLS refused, the provider erroring, a captive portal answering the port. Waiting for that
 * returns immediately and the run would walk the whole case list producing empty attempts, so
 * a short streak ends it instead.
 * Kept for plans sealed before the limit became declarable, whose bytes must not change.
 */
export const PI_DEFAULT_MAX_CONSECUTIVE_TRANSPORT_FAILURES = 3

/**
 * Transport failures in the whole run, however they are spread, before the run closes.
 *
 * The streak limit never sees a link that alternates -- one attempt through, one dropped --
 * yet each dropped attempt is one whose real spend may be unreported: the provider can bill a
 * request whose stream then breaks. Capping the count caps how far the reported cost total, a
 * lower bound, can fall below the real one. Eight permits a bounded number of intermittent
 * failures before the link is treated as unable to carry the run.
 * Kept for plans sealed before the limit became declarable, whose bytes must not change.
 */
export const PI_DEFAULT_MAX_TRANSPORT_FAILURES = 8

/**
 * Wall-clock seconds a run may spend waiting for the endpoint across all of its outages.
 *
 * The per-outage budget starts again at every successful probe, which is what lets a run
 * survive many drops, but it also means a link that flaps -- down, up for one attempt, down
 * again -- could add a full budget per attempt. Four hours is eight full per-outage budgets
 * and bounds the waiting a run can add on top of its own duration.
 * Kept for plans sealed before the ceiling became declarable, whose bytes must not change.
 */
export const PI_DEFAULT_TRANSPORT_WAIT_TOTAL_SECONDS = 14_400
const ImageSchema = z.string().regex(/^[^\s@]+@sha256:[a-f0-9]{64}$/)
const CaseImagesSchema = z
  .array(
    z
      .object({
        case_id: z.string().min(1),
        runner_image_repo_digest: ImageSchema,
        verifier_image_repo_digest: ImageSchema,
      })
      .strict()
      .readonly(),
  )
  .min(1)
  .readonly()
  .superRefine((images, context) => {
    if (new Set(images.map((image) => image.case_id)).size !== images.length)
      context.addIssue({ code: "custom", message: "case image IDs must be unique" })
  })
const ExecutableSchema = z.string().regex(/^\/(?:[^\0\r\n/]+\/)*[^\0\r\n/]+$/)
const OrdinaryEnvironmentSchema = z.array(z.literal("CI")).max(1).readonly().default([])
const PiRunnerFields = {
  image_repo_digest: ImageSchema,
  executable: z.literal("/bin/sh").default("/bin/sh"),
  network: z.literal("bridge"),
  /**
   * Optional only so that plans sealed before a provider had to be declared stay readable as
   * evidence. Every newly authored plan requires it, and a plan without one never executes
   * (`PROVIDER_UNDECLARED`).
   */
  provider: PiProviderIdSchema.optional(),
  model: PiModelIdSchema,
  endpoint: OpenAiCompatibleEndpointSchema.optional(),
  // Optional and never defaulted so stored plan bytes remain reproducible.
  thinking_level: z.enum(PI_THINKING_LEVELS).optional(),
  transport_wait_seconds: z.number().int().min(0).max(86_400).optional(),
  max_consecutive_transport_failures: z.number().int().min(1).max(100).optional(),
  max_transport_failures: z.number().int().min(1).max(1_000).optional(),
  transport_wait_total_seconds: z.number().int().min(0).max(604_800).optional(),
  ordinary_environment_names: OrdinaryEnvironmentSchema,
  credential_environment_names: z.tuple([ProviderCredentialEnvNameSchema]).readonly(),
  pi_resources: z
    .object({
      extension_entrypoints: z.array(HarnessPathSchema).readonly().default([]),
    })
    .strict()
    .readonly()
    .default({ extension_entrypoints: [] }),
} as const

/** Optional and never defaulted: a plan sealed before the user could declare a model has none. */
const DeclaredModelField = { declared_model: PiDeclaredModelSchema.optional() } as const

function validatePiRunnerOptionals(
  runner: Readonly<Record<string, unknown>>,
  context: z.RefinementCtx,
): void {
  const optionalFields = [
    ["endpoint", "endpoint must be omitted entirely rather than set to undefined"],
    ["thinking_level", "thinking level must be omitted entirely rather than set to undefined"],
    ["declared_model", "declared model must be omitted entirely rather than set to undefined"],
    [
      "transport_wait_seconds",
      "transport wait budget must be omitted entirely rather than set to undefined",
    ],
    [
      "max_consecutive_transport_failures",
      "transport failure limit must be omitted entirely rather than set to undefined",
    ],
    [
      "max_transport_failures",
      "transport failure total must be omitted entirely rather than set to undefined",
    ],
    [
      "transport_wait_total_seconds",
      "transport wait ceiling must be omitted entirely rather than set to undefined",
    ],
  ] as const
  for (const [field, message] of optionalFields) {
    if (field in runner && runner[field] === undefined) {
      context.addIssue({ code: "custom", message, path: [field] })
    }
  }
  if (runner["provider"] === OPENAI_COMPATIBLE_PROVIDER && runner["endpoint"] === undefined) {
    context.addIssue({
      code: "custom",
      message: "openai_compatible requires an explicit HTTPS endpoint",
      path: ["endpoint"],
    })
  }
  if (
    runner["provider"] !== undefined &&
    runner["endpoint"] !== undefined &&
    runner["provider"] !== OPENAI_COMPATIBLE_PROVIDER
  ) {
    context.addIssue({
      code: "custom",
      message:
        "endpoint is declared only for openai_compatible; a built-in Pi provider uses its own",
      path: ["endpoint"],
    })
  }
  const { provider, thinking_level: level } = runner
  if (
    typeof level === "string" &&
    !acceptsPlanThinkingLevel(typeof provider === "string" ? provider : undefined, level)
  )
    context.addIssue({ code: "custom", message: BUILT_IN_LEVEL_MESSAGE, path: ["thinking_level"] })
  if (runner["declared_model"] !== undefined && runner["provider"] !== OPENAI_COMPATIBLE_PROVIDER) {
    context.addIssue({
      code: "custom",
      message: "a model is declared only for openai_compatible; Pi knows its built-in models",
      path: ["declared_model"],
    })
  }
}

/** Historical Docker evidence remains readable, but upgraded Goppi cannot author or execute it. */
export const LegacyPiDockerRunnerSchema = z
  .object({
    ...PiRunnerFields,
    profile: z.literal(PI_0_84_4_PROFILE_DESCRIPTOR.runnerProfile),
  })
  .strict()
  .readonly()
  .superRefine(validatePiRunnerOptionals)

/** Pi 1.3 Docker records remain readable but cannot be authored for new work. */
export const HistoricalPi13DockerRunnerSchema = z
  .object({
    ...PiRunnerFields,
    profile: z.literal(PI_1_3_0_PROFILE_DESCRIPTOR.runnerProfile),
  })
  .strict()
  .readonly()
  .superRefine(validatePiRunnerOptionals)

/** Pi 1.8.0 Docker records remain readable; a plan without a declared provider never executes. */
export const PiDockerRunnerSchema = z
  .object({
    ...PiRunnerFields,
    ...DeclaredModelField,
    profile: z.literal(PI_1_8_0_PROFILE_DESCRIPTOR.runnerProfile),
  })
  .strict()
  .readonly()
  .superRefine(validatePiRunnerOptionals)

/** Selected Docker runtime for every newly authored plan: an explicitly declared provider. */
export const PiDockerAuthoringRunnerSchema = z
  .object({
    ...PiRunnerFields,
    ...DeclaredModelField,
    profile: z.literal(PI_1_8_0_PROFILE_DESCRIPTOR.runnerProfile),
    provider: PiProviderIdSchema,
  })
  .strict()
  .readonly()
  .superRefine(validatePiRunnerOptionals)
const ConformanceRunnerSchema = z
  .object({
    profile: z.literal("deterministic_node_conformance"),
    image_repo_digest: ImageSchema,
    executable: z.literal("/usr/local/bin/node").default("/usr/local/bin/node"),
    network: z.literal("none"),
    ordinary_environment_names: OrdinaryEnvironmentSchema,
    credential_environment_names: z.tuple([]).readonly(),
  })
  .strict()
  .readonly()

export const LocalDockerRunnerSchema = z.discriminatedUnion("profile", [
  LegacyPiDockerRunnerSchema,
  HistoricalPi13DockerRunnerSchema,
  PiDockerRunnerSchema,
  ConformanceRunnerSchema,
])
export const LocalDockerAuthoringRunnerSchema = z.discriminatedUnion("profile", [
  PiDockerAuthoringRunnerSchema,
  ConformanceRunnerSchema,
])

const ResourcesSchema = z
  .object({
    workload_timeout_ms: z.number().int().positive().max(DOCKER_LIMIT_CEILINGS.workload_timeout_ms),
    docker_cli_timeout_ms: z
      .number()
      .int()
      .positive()
      .max(DOCKER_LIMIT_CEILINGS.docker_cli_timeout_ms),
    output_bytes: z.number().int().positive().max(DOCKER_LIMIT_CEILINGS.output_bytes),
    memory_bytes: z.number().int().positive().max(DOCKER_LIMIT_CEILINGS.memory_bytes),
    cpu_count: z.number().positive().max(DOCKER_LIMIT_CEILINGS.cpu_count),
    pids: z.number().int().positive().max(DOCKER_LIMIT_CEILINGS.pids),
    tmpfs_bytes: z.number().int().positive().max(DOCKER_LIMIT_CEILINGS.tmpfs_bytes),
    work_tmpfs_bytes: z.number().int().positive().max(DOCKER_LIMIT_CEILINGS.tmpfs_bytes),
  })
  .strict()
  .readonly()

const AuthoringBaseSchema = z
  .object({
    plan_id: LocalAliasSchema,
    approved_draft: z.string().min(1),
    proposal: z.string().min(1),
    case_images: CaseImagesSchema.optional(),
    runner: LocalDockerAuthoringRunnerSchema,
    verifier: z
      .object({
        image_repo_digest: ImageSchema,
        executable: ExecutableSchema,
        argv: z
          .array(
            z
              .string()
              .max(1_048_576)
              .refine((value) => !value.includes("\0")),
          )
          .max(4096)
          .readonly(),
        protocol: z.literal("json_stdio_v2"),
        network: z.literal("none"),
      })
      .strict()
      .readonly(),
    resources: ResourcesSchema,
    repeats: z.number().int().min(1).max(100),
    measurement_policy: AuthoringMeasurementPolicySchema,
    independence_declared: z.boolean().nullish(),
    gate_policy: ComparisonGatePayloadSchema,
  })
  .strict()

/** Opt-in held-out exposure receipts; the only accepted mode is project-local receipts. */
const HoldoutExposurePlanSchema = z
  .object({ mode: z.literal("local_receipt_v1") })
  .strict()
  .readonly()

/** The authoring version that seals a per-case arm order. */
export const SCHEDULED_DOCKER_PLAN_AUTHORING_SCHEMA = "goppi.local_docker_cycle_plan_authoring.v5"

/**
 * The version whose sealed plan carries `arm_schedule`: the two sessions of a case run one after
 * the other and the sealed schedule decides which arm starts. The author writes no order; held-out
 * exposure receipts are optional.
 */
export const LocalDockerCyclePlanAuthoringSchema = AuthoringBaseSchema.extend({
  schema: z.literal(SCHEDULED_DOCKER_PLAN_AUTHORING_SCHEMA),
  holdout_exposure: HoldoutExposurePlanSchema.optional(),
})
  .transform((plan) => normalizeComparisonDeclaration(plan))
  .readonly()
  .superRefine((plan, context) => {
    validatePlanPolicy(plan, context)
    validateHoldoutExposureDeclaration(plan, context)
    validateCaseImageDeclaration(plan, context)
  })
export type LocalDockerCyclePlanAuthoring = z.infer<typeof LocalDockerCyclePlanAuthoringSchema>

const SealedPayloadBaseSchema = AuthoringBaseSchema.extend({
  approved_draft: DigestSchema,
  proposal: DigestSchema,
  runner: LocalDockerRunnerSchema,
  measurement_policy: MeasurementPolicySchema,
  gate_policy: ComparisonGateSchema,
  measurement_policy_digest: DigestSchema,
  gate_policy_digest: DigestSchema,
}).strict()

/** Everything a v5 plan seals except its schedule: the content the schedule seed is taken from. */
const ScheduledContentSchema = SealedPayloadBaseSchema.extend({
  schema: z.literal("goppi.local_docker_cycle_plan.v5"),
  holdout_exposure: HoldoutExposurePlanSchema.optional(),
})

const ScheduledSealedPayloadSchema = ScheduledContentSchema.extend({
  arm_schedule: ArmScheduleSchema,
})

export const LocalDockerCyclePlanV5Schema = ScheduledSealedPayloadSchema.extend({
  content_digest: DigestSchema,
})
  .strict()
  .readonly()
  .superRefine((plan, context) => {
    validatePlanPolicy(plan, context)
    validateHoldoutExposureDeclaration(plan, context)
    validateArmScheduleBinding(plan, context)
    validatePlanIdentity(plan, context)
  })

export const LocalDockerCyclePlanSchema = LocalDockerCyclePlanV5Schema
export type LocalDockerCyclePlan = z.infer<typeof LocalDockerCyclePlanSchema>
export type LocalDockerCyclePlanV5 = LocalDockerCyclePlan

/** Plans whose held-out release must be preceded by a durable exposure receipt. */
export function requiresHoldoutExposureReceipt(
  plan: LocalDockerCyclePlan,
): plan is LocalDockerCyclePlan & Readonly<{ holdout_exposure: { mode: "local_receipt_v1" } }> {
  return plan.holdout_exposure !== undefined
}

/** Plans that seal project-declared evaluation criteria (measurement policy v2). */
export function declaresEvaluationCriteria(
  plan: LocalDockerCyclePlan,
): plan is LocalDockerCyclePlan {
  return plan.measurement_policy.schema === COMPARISON_POLICY_SCHEMA_V2
}

const PLAN_DIGEST_DOMAINS = {
  "goppi.local_docker_cycle_plan.v5": "goppi:local-docker-cycle-plan:v5",
} as const satisfies Readonly<Record<LocalDockerCyclePlan["schema"], string>>

/**
 * The caller resolves and verifies approval, proposal and image availability before publication.
 * Every Docker plan seals an arm schedule from the case IDs of each stage, in the run order of the
 * approved partition, and from the other plan content.
 */
export function createLocalDockerCyclePlan(
  input: unknown,
  resolved: GateStatement & {
    readonly approvedDraftDigest: string
    readonly proposalDigest: string
    readonly stageCases?: ArmScheduleStageCases
  },
): LocalDockerCyclePlan {
  assertDockerPlanDocumentVersions(input)
  checkPolicyAuthoring(input, resolved)
  const authoring = LocalDockerCyclePlanAuthoringSchema.parse(input)
  assertPiModelDeclaration(authoring.runner)
  if (resolved.stageCases === undefined) throw new ArmScheduleError("ARM_SCHEDULE_CASES_REQUIRED")
  checkComparisonLock(authoring, resolved.stageCases)
  const policy = sealGateClaimPolicy(
    authoring.gate_policy,
    authoring.measurement_policy.schema === COMPARISON_POLICY_SCHEMA_V3,
  )
  const unscheduled = {
    ...authoring,
    schema: "goppi.local_docker_cycle_plan.v5" as const,
    approved_draft: resolved.approvedDraftDigest,
    proposal: resolved.proposalDigest,
    gate_policy: policy,
    measurement_policy_digest: calculateMeasurementPolicyDigest(authoring.measurement_policy),
    gate_policy_digest: policy.content_digest,
  }
  // The seed covers the plan as it is stored, defaults included, so parse before hashing.
  const content = ScheduledContentSchema.parse(unscheduled)
  const payload = ScheduledSealedPayloadSchema.parse({
    ...content,
    arm_schedule: createArmSchedule({
      seed: calculateArmScheduleSeed(content),
      repeats: authoring.repeats,
      stageCases: resolved.stageCases,
    }),
  })
  return LocalDockerCyclePlanSchema.parse({ ...payload, content_digest: planDigest(payload) })
}

export async function storeLocalDockerCyclePlan(
  root: string,
  input: unknown,
  statement: GateStatement = {},
): Promise<LocalDockerCyclePlan> {
  assertDockerPlanDocumentVersions(input)
  const plan = LocalDockerCyclePlanSchema.parse(input)
  await storePlanLock(root, planPath(plan.content_digest), plan, statement)
  return plan
}

export async function loadLocalDockerCyclePlan(
  root: string,
  digest: string,
  options: ReadProjectFileOptions = {},
): Promise<LocalDockerCyclePlan> {
  const raw: unknown = JSON.parse(await readProjectFile(root, planPath(digest), options))
  assertDockerPlanDocumentVersions(raw)
  const plan = LocalDockerCyclePlanSchema.parse(raw)
  if (plan.content_digest !== digest) throw new TypeError("DOCKER_PLAN_DIGEST_MISMATCH")
  return plan
}

export function assertDockerPlanDocumentVersions(document: unknown): void {
  assertNotRemovedGoppiDocumentWithPolicy(document)
}

function planPath(digest: string): string {
  return `.goppi/docker-plans/${DigestSchema.parse(digest).slice("sha256:".length)}.json`
}

function planDigest(payload: Readonly<{ schema: LocalDockerCyclePlan["schema"] }>): string {
  return calculateLengthPrefixedSha256([
    PLAN_DIGEST_DOMAINS[payload.schema],
    canonicalJson(payload),
  ])
}

function validateHoldoutExposureDeclaration(
  plan: Readonly<{ holdout_exposure?: unknown }>,
  context: z.RefinementCtx,
): void {
  if ("holdout_exposure" in plan && plan.holdout_exposure === undefined)
    context.addIssue({
      code: "custom",
      message: "holdout exposure must be omitted entirely rather than set to undefined",
      path: ["holdout_exposure"],
    })
}

/** The sealed seed must follow from the other plan content, and the table must cover each repeat. */
function validateArmScheduleBinding(
  plan: z.output<typeof ScheduledSealedPayloadSchema> & Readonly<{ content_digest: string }>,
  context: z.RefinementCtx,
): void {
  const { content_digest: _digest, arm_schedule: schedule, ...content } = plan
  let seed: string | undefined
  try {
    seed = calculateArmScheduleSeed(content)
  } catch {
    seed = undefined
  }
  if (
    seed === undefined ||
    schedule.seed !== seed ||
    schedule.stages.some((stage) => stage.repeats.length !== plan.repeats)
  )
    context.addIssue({
      code: "custom",
      message: "arm schedule does not follow from the plan content",
      path: ["arm_schedule"],
    })
}

function validateCaseImageDeclaration(
  plan: {
    readonly measurement_policy: { readonly schema: string }
    readonly case_images?: readonly LocalDockerCycleCaseImage[] | undefined
    readonly runner: { readonly image_repo_digest: string }
    readonly verifier: { readonly image_repo_digest: string }
  },
  context: z.RefinementCtx,
): void {
  if ("case_images" in plan && plan.case_images === undefined) {
    context.addIssue({
      code: "custom",
      message: "case images must be omitted entirely",
      path: ["case_images"],
    })
    return
  }
  if (
    plan.measurement_policy.schema === COMPARISON_POLICY_SCHEMA_V2 &&
    (plan.case_images?.length ?? 0) > 200
  )
    context.addIssue({
      code: "custom",
      message: "A v2 gate allows at most 200 case images",
      path: ["case_images"],
    })
  const first = plan.case_images?.[0]
  if (
    first !== undefined &&
    (plan.runner.image_repo_digest !== first.runner_image_repo_digest ||
      plan.verifier.image_repo_digest !== first.verifier_image_repo_digest)
  ) {
    context.addIssue({
      code: "custom",
      message: "global images must match first case binding",
      path: ["case_images"],
    })
  }
}

/** The plan digest, or undefined when the payload cannot be canonically encoded at all. */
function canonicalPlanDigest(
  payload: Readonly<{ schema: LocalDockerCyclePlan["schema"] }>,
): string | undefined {
  try {
    return planDigest(payload)
  } catch {
    return undefined
  }
}

function validatePlanIdentity(
  plan: z.output<typeof ScheduledSealedPayloadSchema> & Readonly<{ content_digest: string }>,
  context: z.RefinementCtx,
): void {
  validateCaseImageDeclaration(plan, context)
  const { content_digest, ...payload } = plan
  // A payload the canonical encoder refuses has no digest at all, so it cannot match one.
  // Reporting that as an ordinary validation issue keeps `safeParse` from throwing.
  const expected = canonicalPlanDigest(payload)
  if (
    expected === undefined ||
    content_digest !== expected ||
    plan.measurement_policy_digest !== calculateMeasurementPolicyDigest(plan.measurement_policy) ||
    plan.gate_policy_digest !== plan.gate_policy.content_digest
  )
    context.addIssue({ code: "custom", message: "local Docker plan identity or policy mismatch" })
}
