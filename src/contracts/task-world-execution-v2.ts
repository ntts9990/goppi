import { z } from "zod"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import {
  OPENAI_COMPATIBLE_PROVIDER,
  OpenAiCompatibleEndpointSchema,
  PiModelIdSchema,
  ProviderCredentialEnvNameSchema,
  ProviderEgressAuthoritySchema,
  parseOpenAiCompatibleEndpoint,
} from "./pi-provider.js"
import {
  sealTaskWorldExecutionRecord,
  TASK_WORLD_EXECUTION_CLAIM_SHARED_FIELDS,
  TASK_WORLD_EXECUTION_GRANT_SHARED_FIELDS,
  TASK_WORLD_EXECUTION_POLICY_SHARED_FIELDS,
  type TaskWorldExecutionGrantRefusal,
  taskWorldExecutionGrantMatchesPolicy,
  taskWorldExecutionGrantStateRefusal,
  verifyTaskWorldExecutionRecord,
  verifyTaskWorldExecutionWriteRoster,
} from "./task-world-execution.js"
import {
  TaskWorldHostAuthorizationReceiptSchema,
  type TaskWorldHostBinding,
  TaskWorldHostBindingSchema,
} from "./task-world-host-authorization.js"

/**
 * Live execution records. New policies use an operator-declared HTTPS endpoint. Stored 0.0.3
 * policies retain their original strict schemas and digest domains for read and recovery only.
 *
 * No provider endpoint, model or credential environment variable is hardcoded or defaulted: every
 * live policy seals the exact `provider`, `endpoint`, `egress_authority`, `model` and
 * `gateway_credential_name` the operator declared, and binds them to the operator UID, host and
 * Docker daemon under the account's host key (`task-world-host-authorization.ts`).
 */
const POLICY_V2_DOMAIN = "goppi:task-world-execution-policy:v2"
const POLICY_V3_DOMAIN = "goppi:task-world-execution-policy:v3"
const POLICY_V4_DOMAIN = "goppi:task-world-execution-policy:v4"
const GRANT_DOMAIN = "goppi:task-world-execution-grant:v2"
const CLAIM_DOMAIN = "goppi:task-world-execution-claim:v2"
const POLICY_V2_BINDING_DOMAIN = "goppi:task-world-execution-policy-host-binding:v2"
const POLICY_V3_BINDING_DOMAIN = "goppi:task-world-execution-policy-host-binding:v3"
const POLICY_V4_BINDING_DOMAIN = "goppi:task-world-execution-policy-host-binding:v4"
const GRANT_BINDING_DOMAIN = "goppi:task-world-execution-grant-host-binding:v2"

/** Frozen values in stored 0.0.3 policies; no new policy or execution selects them. */
export const TASK_WORLD_LEGACY_LIVE = Object.freeze({
  provider: "zai_coding_plan",
  endpoint: "https://api.z.ai/api/coding/paas/v4",
  egressAuthority: "api.z.ai:443",
  credentialName: "ZAI_API_KEY",
  v2Model: "glm-5.3",
  v3Model: "glm-5.3-flash",
} as const)

/** Any bounded model identifier selected explicitly by the operator. */
export type TaskWorldLivePolicyModel = string

/** Whether a value is a valid model identifier for a task-world policy. */
export function isTaskWorldLivePolicyModel(value: unknown): value is TaskWorldLivePolicyModel {
  return PiModelIdSchema.safeParse(value).success
}

/**
 * The dedicated numeric identity of a live candidate, never the operator's: the owner of the
 * Docker-owned tmpfs workspace volume the candidate edits.
 */
export const TASK_WORLD_LIVE_CANDIDATE_UID = 61_000
export const TASK_WORLD_LIVE_CANDIDATE_GID = 61_000

/**
 * The live candidate workspace's limits: the initial roster seeded into the volume, and what the
 * candidate may hold while it runs.
 */
export const TASK_WORLD_LIVE_WORKSPACE_LIMITS = Object.freeze({
  initial_bytes: 67_108_864,
  initial_entries: 5_000,
  runtime_bytes: 134_217_728,
  runtime_entries: 10_000,
} as const)

/**
 * The reported cost a live policy or grant declares, as the policy and grant output and the task
 * result name it. No live attempt measures reported cost, so the declaration bounds nothing; the
 * policy's limits are what an attempt enforces. `not_measured` is the token a run's result uses for
 * the same fact.
 */
export const TaskWorldDeclaredReportedCostSchema = z
  .object({
    max_reported_cost_usd: TASK_WORLD_EXECUTION_POLICY_SHARED_FIELDS.max_reported_cost_usd,
    measurement: z.literal("not_measured"),
    reported_cost_is_not_provider_billing_cap: z.literal(true),
  })
  .strict()
  .readonly()
export type TaskWorldDeclaredReportedCost = z.infer<typeof TaskWorldDeclaredReportedCostSchema>

export function taskWorldDeclaredReportedCost(max: number): TaskWorldDeclaredReportedCost {
  return {
    max_reported_cost_usd: max,
    measurement: "not_measured",
    reported_cost_is_not_provider_billing_cap: true,
  }
}

const Digest = z.string().regex(/^sha256:[a-f0-9]{64}$/u)
const Mac = z.string().regex(/^hmac-sha256:[a-f0-9]{64}$/u)

/** Fields with the same meaning in every stored live policy. */
const LIVE_POLICY_BASE_FIELDS = {
  ...TASK_WORLD_EXECUTION_POLICY_SHARED_FIELDS,
  candidate_uid: z.literal(TASK_WORLD_LIVE_CANDIDATE_UID),
  candidate_gid: z.literal(TASK_WORLD_LIVE_CANDIDATE_GID),
  workspace_layout: z.literal("docker_tmpfs_volume_v1"),
  workspace_limits: z
    .object({
      initial_bytes: z.literal(TASK_WORLD_LIVE_WORKSPACE_LIMITS.initial_bytes),
      initial_entries: z.literal(TASK_WORLD_LIVE_WORKSPACE_LIMITS.initial_entries),
      runtime_bytes: z.literal(TASK_WORLD_LIVE_WORKSPACE_LIMITS.runtime_bytes),
      runtime_entries: z.literal(TASK_WORLD_LIVE_WORKSPACE_LIMITS.runtime_entries),
    })
    .strict()
    .readonly(),
  network_profile: z.literal("internal_gateway_connect_relay_v1"),
  gateway_source_digest: Digest,
  relay_source_digest: Digest,
  host_binding: TaskWorldHostBindingSchema,
  host_binding_mac: Mac,
} as const

const LEGACY_POLICY_FIELDS = {
  ...LIVE_POLICY_BASE_FIELDS,
  provider: z.literal(TASK_WORLD_LEGACY_LIVE.provider),
  endpoint: z.literal(TASK_WORLD_LEGACY_LIVE.endpoint),
  egress_authority: z.literal(TASK_WORLD_LEGACY_LIVE.egressAuthority),
  gateway_credential_name: z.literal(TASK_WORLD_LEGACY_LIVE.credentialName),
} as const

const LIVE_POLICY_FIELDS = {
  ...LIVE_POLICY_BASE_FIELDS,
  provider: z.literal(OPENAI_COMPATIBLE_PROVIDER),
  endpoint: OpenAiCompatibleEndpointSchema,
  egress_authority: ProviderEgressAuthoritySchema,
  gateway_credential_name: ProviderCredentialEnvNameSchema,
} as const

const PolicyV2Object = z
  .object({
    schema: z.literal("goppi.task_world_execution_policy.v2"),
    ...LEGACY_POLICY_FIELDS,
    model: z.literal(TASK_WORLD_LEGACY_LIVE.v2Model),
  })
  .strict()
export const TaskWorldExecutionPolicyV2Schema = PolicyV2Object.readonly()
export type TaskWorldExecutionPolicyV2 = z.infer<typeof TaskWorldExecutionPolicyV2Schema>

const LegacyPolicyV3Object = z
  .object({
    schema: z.literal("goppi.task_world_execution_policy.v3"),
    ...LEGACY_POLICY_FIELDS,
    model: z.literal(TASK_WORLD_LEGACY_LIVE.v3Model),
  })
  .strict()
export type TaskWorldLegacyExecutionPolicyV3 = z.infer<typeof LegacyPolicyV3Object>

/** New provider-neutral policies use their own strict schema and both v4 domains. */
const PolicyV4Object = z
  .object({
    schema: z.literal("goppi.task_world_execution_policy.v4"),
    ...LIVE_POLICY_FIELDS,
    model: PiModelIdSchema,
  })
  .strict()
export const TaskWorldExecutionPolicyV4Schema = PolicyV4Object.readonly()
export type TaskWorldExecutionPolicyV4 = z.infer<typeof TaskWorldExecutionPolicyV4Schema>

/** A stored live policy; only the provider-neutral v4 form has a writer. */
export type TaskWorldLiveExecutionPolicy =
  | TaskWorldExecutionPolicyV2
  | TaskWorldLegacyExecutionPolicyV3
  | TaskWorldExecutionPolicyV4

const GrantObject = z
  .object({
    schema: z.literal("goppi.task_world_execution_grant.v2"),
    ...TASK_WORLD_EXECUTION_GRANT_SHARED_FIELDS,
    host_binding: TaskWorldHostBindingSchema,
    host_binding_mac: Mac,
  })
  .strict()
export const TaskWorldExecutionGrantV2Schema = GrantObject.readonly()
export type TaskWorldExecutionGrantV2 = z.infer<typeof TaskWorldExecutionGrantV2Schema>

const ClaimObject = z
  .object({
    schema: z.literal("goppi.task_world_execution_claim.v2"),
    ...TASK_WORLD_EXECUTION_CLAIM_SHARED_FIELDS,
    host_authorization: TaskWorldHostAuthorizationReceiptSchema,
  })
  .strict()
/** A project claim of a live grant, citing the two host records its acquisition created. */
export const TaskWorldExecutionClaimV2Schema = ClaimObject.readonly()
export type TaskWorldExecutionClaimV2 = z.infer<typeof TaskWorldExecutionClaimV2Schema>

/** A live record before its host-binding MAC and content digest. */
export type TaskWorldExecutionPolicyV4Body = Omit<
  TaskWorldExecutionPolicyV4,
  "host_binding_mac" | "content_digest"
>
export type TaskWorldExecutionPolicyV2Body = Omit<
  TaskWorldExecutionPolicyV2,
  "host_binding_mac" | "content_digest"
>
export type TaskWorldLegacyExecutionPolicyV3Body = Omit<
  TaskWorldLegacyExecutionPolicyV3,
  "host_binding_mac" | "content_digest"
>
export type TaskWorldLiveExecutionPolicyBody =
  | TaskWorldExecutionPolicyV2Body
  | TaskWorldLegacyExecutionPolicyV3Body
  | TaskWorldExecutionPolicyV4Body
export type TaskWorldExecutionGrantV2Body = Omit<
  TaskWorldExecutionGrantV2,
  "host_binding_mac" | "content_digest"
>

/** The message a live policy's host-binding MAC covers. */
export function taskWorldLiveExecutionPolicyBindingMessage(
  policy: TaskWorldLiveExecutionPolicyBody,
): string {
  if (policy.schema === "goppi.task_world_execution_policy.v2")
    return bindingMessage(PolicyV2Object, POLICY_V2_BINDING_DOMAIN, policy)
  return policy.schema === "goppi.task_world_execution_policy.v3"
    ? bindingMessage(LegacyPolicyV3Object, POLICY_V3_BINDING_DOMAIN, policy)
    : bindingMessage(PolicyV4Object, POLICY_V4_BINDING_DOMAIN, policy)
}

/** The message a grant's host-binding MAC covers; its body names the policy digest. */
export function taskWorldExecutionGrantV2BindingMessage(
  grant: TaskWorldExecutionGrantV2Body,
): string {
  return bindingMessage(GrantObject, GRANT_BINDING_DOMAIN, grant)
}

export function sealTaskWorldExecutionPolicyV4(input: unknown): TaskWorldExecutionPolicyV4 {
  return verifyTaskWorldExecutionPolicyV4(
    sealTaskWorldExecutionRecord(PolicyV4Object, POLICY_V4_DOMAIN, input),
  )
}

/** Historical readers never seal a new legacy policy. */
export function verifyTaskWorldExecutionPolicyV2(input: unknown): TaskWorldExecutionPolicyV2 {
  return verifyHistoricalPolicy(PolicyV2Object, POLICY_V2_DOMAIN, input)
}

export function verifyTaskWorldLegacyExecutionPolicyV3(
  input: unknown,
): TaskWorldLegacyExecutionPolicyV3 {
  return verifyHistoricalPolicy(LegacyPolicyV3Object, POLICY_V3_DOMAIN, input)
}

function verifyHistoricalPolicy<T extends typeof PolicyV2Object | typeof LegacyPolicyV3Object>(
  schema: T,
  domain: string,
  input: unknown,
): z.infer<T> {
  const value = verifyTaskWorldExecutionWriteRoster(
    verifyTaskWorldExecutionRecord(schema, domain, input),
  )
  if (value.host_binding.operator_uid === value.candidate_uid)
    throw new TypeError("TASK_WORLD_EXECUTION_CANDIDATE_IDENTITY_INVALID")
  return value
}

/**
 * Schema, digest, write rosters, endpoint-to-egress-authority match, and candidate identity.
 * The MAC is checked only by the decision, under the host key.
 */
export function verifyTaskWorldExecutionPolicyV4(input: unknown): TaskWorldExecutionPolicyV4 {
  const value = verifyTaskWorldExecutionWriteRoster(
    verifyTaskWorldExecutionRecord(PolicyV4Object, POLICY_V4_DOMAIN, input),
  )
  if (value.host_binding.operator_uid === value.candidate_uid)
    throw new TypeError("TASK_WORLD_EXECUTION_CANDIDATE_IDENTITY_INVALID")
  const parsed = parseOpenAiCompatibleEndpoint(value.endpoint)
  if (parsed.authority !== value.egress_authority)
    throw new TypeError("TASK_WORLD_EXECUTION_EGRESS_MISMATCH")
  return value
}

/** Verifies a stored live policy. */
export function verifyTaskWorldLiveExecutionPolicy(input: unknown): TaskWorldLiveExecutionPolicy {
  const record = typeof input === "object" && input !== null ? input : null
  if (record !== null && "schema" in record) {
    if (record.schema === "goppi.task_world_execution_policy.v2")
      return verifyTaskWorldExecutionPolicyV2(input)
    if (record.schema === "goppi.task_world_execution_policy.v3")
      return verifyTaskWorldLegacyExecutionPolicyV3(input)
  }
  return verifyTaskWorldExecutionPolicyV4(input)
}

export function taskWorldLivePolicyRetired(policy: TaskWorldLiveExecutionPolicy): boolean {
  return policy.schema !== "goppi.task_world_execution_policy.v4"
}

export function sealTaskWorldExecutionGrantV2(input: unknown): TaskWorldExecutionGrantV2 {
  return verifyTaskWorldExecutionGrantV2(
    sealTaskWorldExecutionRecord(GrantObject, GRANT_DOMAIN, input),
  )
}

export function verifyTaskWorldExecutionGrantV2(input: unknown): TaskWorldExecutionGrantV2 {
  return verifyTaskWorldExecutionRecord(GrantObject, GRANT_DOMAIN, input)
}

export function sealTaskWorldExecutionClaimV2(input: unknown): TaskWorldExecutionClaimV2 {
  return verifyTaskWorldExecutionClaimV2(
    sealTaskWorldExecutionRecord(ClaimObject, CLAIM_DOMAIN, input),
  )
}

export function verifyTaskWorldExecutionClaimV2(input: unknown): TaskWorldExecutionClaimV2 {
  return verifyTaskWorldExecutionRecord(ClaimObject, CLAIM_DOMAIN, input)
}

/** A live grant names this policy attempt and limits, as a v1 grant does, under its binding. */
export function taskWorldExecutionGrantV2MatchesPolicy(
  policy: TaskWorldLiveExecutionPolicy,
  grant: TaskWorldExecutionGrantV2,
): boolean {
  return (
    taskWorldExecutionGrantMatchesPolicy(policy, grant) &&
    sameBinding(grant.host_binding, policy.host_binding)
  )
}

/**
 * Whether a sealed live policy or grant names this observed operator UID, host and Docker daemon
 * and its MAC verifies under this account's host key.
 */
export function taskWorldExecutionV2BoundHere(
  record: TaskWorldLiveExecutionPolicy | TaskWorldExecutionGrantV2,
  observed: TaskWorldHostBinding,
  verifyHostBindingMac: (message: string, mac: string) => boolean,
): boolean {
  return (
    sameBinding(observed, record.host_binding) &&
    verifyHostBindingMac(
      record.schema === "goppi.task_world_execution_grant.v2"
        ? taskWorldExecutionGrantV2BindingMessage(record)
        : taskWorldLiveExecutionPolicyBindingMessage(record),
      record.host_binding_mac,
    )
  )
}

/** Every reason the live grant decision refuses. */
export type TaskWorldExecutionGrantV2Refusal =
  | TaskWorldExecutionGrantRefusal
  | "candidate_identity_unsupported"
  | "host_binding_mismatch"
  | "policy_model_retired"

/**
 * The one live grant decision: binding to the policy, the candidate is not the operator, the
 * observed binding, both MACs, then an earlier grant or claim and the window. It performs no I/O.
 */
export function checkTaskWorldExecutionGrantV2(
  input: Readonly<{
    policy: TaskWorldLiveExecutionPolicy
    grant: TaskWorldExecutionGrantV2
    observed: TaskWorldHostBinding
    verifyHostBindingMac: (message: string, mac: string) => boolean
    storedGrant: TaskWorldExecutionGrantV2 | null
    storedClaim: TaskWorldExecutionClaimV2 | null
    nowMs: number
  }>,
): TaskWorldExecutionGrantV2Refusal | null {
  const { policy, grant, observed } = input
  if (!taskWorldExecutionGrantV2MatchesPolicy(policy, grant)) return "grant_invalid"
  if (observed.operator_uid === policy.candidate_uid) return "candidate_identity_unsupported"
  if (
    !taskWorldExecutionV2BoundHere(policy, observed, input.verifyHostBindingMac) ||
    !taskWorldExecutionV2BoundHere(grant, observed, input.verifyHostBindingMac)
  )
    return "host_binding_mismatch"
  return (
    taskWorldExecutionGrantStateRefusal(input) ??
    (taskWorldLivePolicyRetired(policy) ? "policy_model_retired" : null)
  )
}

/** A sealed record's MAC and content digest are not part of its body. */
function bindingMessage<T extends z.ZodObject<z.ZodRawShape>>(
  schema: T,
  domain: string,
  input: Readonly<Record<string, unknown>>,
): string {
  const { host_binding_mac: _mac, content_digest: _digest, ...fields } = input
  const body = schema.omit({ host_binding_mac: true, content_digest: true }).parse(fields)
  return calculateLengthPrefixedSha256([domain, canonicalJson(body)])
}

function sameBinding(left: TaskWorldHostBinding, right: TaskWorldHostBinding): boolean {
  return (
    left.operator_uid === right.operator_uid &&
    left.host_identity === right.host_identity &&
    left.docker_context_name === right.docker_context_name &&
    left.docker_engine_id === right.docker_engine_id
  )
}
