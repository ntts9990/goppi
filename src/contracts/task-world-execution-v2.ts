import { z } from "zod"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { GLM_CODING_PLAN_CREDENTIAL_NAME, GLM_CODING_PLAN_URL } from "./pi-provider.js"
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
 * The live execution records: a policy, and the grant and claim v2 of its one attempt on the Z.ai
 * Coding Plan. They share the v1 fields whose meaning is unchanged and never widen a v1 record:
 * a fixture policy, grant or claim stays v1 and can never satisfy a live decision. Names ending in
 * `V2` (the grant decision, `taskWorldExecutionV2BoundHere`) cover the live generation: a policy
 * of either version with its grant and claim v2.
 *
 * Versions: a sealed live policy never widens what its version declares, since a grant authorizes
 * exactly what its policy names. A policy v2 declares one model, `glm-5.3`; when that model was
 * retired (2026-11-23), the declaration itself changed, so a new policy is v3, which declares its
 * model as one of `TASK_WORLD_LIVE_MODELS`, an append-only list. Appending a model is an additive
 * change a strict consumer must accept (an earlier build refuses the newer model's records); a
 * change to the provider, endpoint, network, egress, candidate identity or program template is a
 * new version. The v6 request is derived from its policy and bound to it, so it carries the
 * policy's model without a version of its own. A policy v2 stays readable and verifiable, but no
 * attempt starts under a retired model.
 *
 * A live policy and grant are bound to one operator UID, host and Docker daemon by a MAC under that
 * account's host key (`task-world-host-authorization.ts`). Each MAC covers the domain-separated
 * digest of every other field of its record except the MAC and the content digest; the binding is
 * one of those fields. The key never enters this module: sealing and verifying go through the host
 * authorization store, and the decision below receives only a verifier.
 */
const POLICY_V2_DOMAIN = "goppi:task-world-execution-policy:v2"
const POLICY_V3_DOMAIN = "goppi:task-world-execution-policy:v3"
const GRANT_DOMAIN = "goppi:task-world-execution-grant:v2"
const CLAIM_DOMAIN = "goppi:task-world-execution-claim:v2"
const POLICY_V2_BINDING_DOMAIN = "goppi:task-world-execution-policy-host-binding:v2"
const POLICY_V3_BINDING_DOMAIN = "goppi:task-world-execution-policy-host-binding:v3"
const GRANT_BINDING_DOMAIN = "goppi:task-world-execution-grant-host-binding:v2"

/**
 * Every model a live policy v3 may name, oldest first and append-only; the last is the live model.
 * A new policy names the live model and `task run` starts no other. This list is the only place
 * Goppi names a live model: a model switch appends one entry here, and the model must also be in
 * the pinned Pi image's catalog (`docker/pi-1.5.0/verify-model-catalog.mjs`). A policy naming an
 * earlier model stays readable and verifiable, but never runs.
 */
export const TASK_WORLD_LIVE_MODELS = ["glm-5.3-flash"] as const
export type TaskWorldLiveModel = (typeof TASK_WORLD_LIVE_MODELS)[number]
export const TASK_WORLD_LIVE_MODEL: TaskWorldLiveModel =
  TASK_WORLD_LIVE_MODELS.at(-1) ?? TASK_WORLD_LIVE_MODELS[0]
/** The one model a policy v2 names, frozen with that version and retired. */
const TASK_WORLD_LIVE_POLICY_V2_MODEL = "glm-5.3"
/** Every model a stored live policy can name: the retired v2 one and the live models. */
export const TASK_WORLD_LIVE_POLICY_MODELS = [
  TASK_WORLD_LIVE_POLICY_V2_MODEL,
  ...TASK_WORLD_LIVE_MODELS,
] as const
export type TaskWorldLivePolicyModel = (typeof TASK_WORLD_LIVE_POLICY_MODELS)[number]

/** Whether a value is a model some stored live policy names, current or retired. */
export function isTaskWorldLivePolicyModel(value: unknown): value is TaskWorldLivePolicyModel {
  return TASK_WORLD_LIVE_POLICY_MODELS.some((model) => model === value)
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
/** The one authority the live egress relay admits. */
export const TASK_WORLD_LIVE_EGRESS_AUTHORITY = "api.z.ai:443"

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

/** The live policy fields every version shares; each version declares its model. */
const LIVE_POLICY_FIELDS = {
  ...TASK_WORLD_EXECUTION_POLICY_SHARED_FIELDS,
  provider: z.literal("zai_coding_plan"),
  endpoint: z.literal(GLM_CODING_PLAN_URL),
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
  egress_authority: z.literal(TASK_WORLD_LIVE_EGRESS_AUTHORITY),
  gateway_credential_name: z.literal(GLM_CODING_PLAN_CREDENTIAL_NAME),
  gateway_source_digest: Digest,
  relay_source_digest: Digest,
  host_binding: TaskWorldHostBindingSchema,
  host_binding_mac: Mac,
} as const

/** Frozen: the records live policies were sealed as until the `glm-5.3` retirement. */
const PolicyV2Object = z
  .object({
    schema: z.literal("goppi.task_world_execution_policy.v2"),
    ...LIVE_POLICY_FIELDS,
    model: z.literal(TASK_WORLD_LIVE_POLICY_V2_MODEL),
  })
  .strict()
export const TaskWorldExecutionPolicyV2Schema = PolicyV2Object.readonly()
export type TaskWorldExecutionPolicyV2 = z.infer<typeof TaskWorldExecutionPolicyV2Schema>

/** The live policy a new preparation seals: one of the live models, the v2 fields otherwise. */
const PolicyV3Object = z
  .object({
    schema: z.literal("goppi.task_world_execution_policy.v3"),
    ...LIVE_POLICY_FIELDS,
    model: z.enum(TASK_WORLD_LIVE_MODELS),
  })
  .strict()
export const TaskWorldExecutionPolicyV3Schema = PolicyV3Object.readonly()
export type TaskWorldExecutionPolicyV3 = z.infer<typeof TaskWorldExecutionPolicyV3Schema>

/** A stored live policy: a frozen v2 or a v3. */
export type TaskWorldLiveExecutionPolicy = TaskWorldExecutionPolicyV2 | TaskWorldExecutionPolicyV3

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
export type TaskWorldExecutionPolicyV2Body = Omit<
  TaskWorldExecutionPolicyV2,
  "host_binding_mac" | "content_digest"
>
export type TaskWorldExecutionPolicyV3Body = Omit<
  TaskWorldExecutionPolicyV3,
  "host_binding_mac" | "content_digest"
>
export type TaskWorldLiveExecutionPolicyBody =
  | TaskWorldExecutionPolicyV2Body
  | TaskWorldExecutionPolicyV3Body
export type TaskWorldExecutionGrantV2Body = Omit<
  TaskWorldExecutionGrantV2,
  "host_binding_mac" | "content_digest"
>

/** The message a policy v2's host-binding MAC covers. */
export function taskWorldExecutionPolicyV2BindingMessage(
  policy: TaskWorldExecutionPolicyV2Body,
): string {
  return bindingMessage(PolicyV2Object, POLICY_V2_BINDING_DOMAIN, policy)
}

/** The message a live policy's host-binding MAC covers, in its own version's domain. */
export function taskWorldLiveExecutionPolicyBindingMessage(
  policy: TaskWorldLiveExecutionPolicyBody,
): string {
  return policy.schema === "goppi.task_world_execution_policy.v2"
    ? taskWorldExecutionPolicyV2BindingMessage(policy)
    : bindingMessage(PolicyV3Object, POLICY_V3_BINDING_DOMAIN, policy)
}

/** The message a grant's host-binding MAC covers; its body names the policy digest. */
export function taskWorldExecutionGrantV2BindingMessage(
  grant: TaskWorldExecutionGrantV2Body,
): string {
  return bindingMessage(GrantObject, GRANT_BINDING_DOMAIN, grant)
}

export function sealTaskWorldExecutionPolicyV3(input: unknown): TaskWorldExecutionPolicyV3 {
  return verifyTaskWorldExecutionPolicyV3(
    sealTaskWorldExecutionRecord(PolicyV3Object, POLICY_V3_DOMAIN, input),
  )
}

/**
 * Schema, digest and write rosters. The MAC is checked only by the decision, under the host key.
 * The bound operator can never be the candidate. A v2 record is only ever read: none is sealed.
 */
export function verifyTaskWorldExecutionPolicyV2(input: unknown): TaskWorldExecutionPolicyV2 {
  return verifyLivePolicy(PolicyV2Object, POLICY_V2_DOMAIN, input)
}

export function verifyTaskWorldExecutionPolicyV3(input: unknown): TaskWorldExecutionPolicyV3 {
  return verifyLivePolicy(PolicyV3Object, POLICY_V3_DOMAIN, input)
}

/** A stored live policy of either version, judged by the schema it names. */
export function verifyTaskWorldLiveExecutionPolicy(input: unknown): TaskWorldLiveExecutionPolicy {
  const schema = typeof input === "object" && input !== null && "schema" in input && input.schema
  return schema === "goppi.task_world_execution_policy.v2"
    ? verifyTaskWorldExecutionPolicyV2(input)
    : verifyTaskWorldExecutionPolicyV3(input)
}

/**
 * Whether a live policy names a model `task run` no longer starts: a policy v2 always, a v3 one
 * once a later model was appended. It stays readable and verifiable; only a new task can run.
 */
export function taskWorldLivePolicyModelRetired(
  policy: Pick<TaskWorldLiveExecutionPolicy, "model">,
): boolean {
  return policy.model !== TASK_WORLD_LIVE_MODEL
}

function verifyLivePolicy<T extends typeof PolicyV2Object | typeof PolicyV3Object>(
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
 * and its MAC verifies under this account's host key: the one place it was sealed, where its
 * attempt can be claimed and its host records are kept.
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

/**
 * Every reason the live grant decision refuses. It reuses the v1 grant vocabulary where the meaning
 * is the same; `host_binding_mismatch` means the observed operator UID, host or Docker daemon
 * differs from the binding, or a MAC does not verify under this account's host key;
 * `policy_model_retired` means the policy names a model no build starts any more.
 */
export type TaskWorldExecutionGrantV2Refusal =
  | TaskWorldExecutionGrantRefusal
  | "candidate_identity_unsupported"
  | "host_binding_mismatch"
  | "policy_model_retired"

/**
 * The one live grant decision: binding to the policy, the candidate is not the operator, the
 * observed binding, both MACs, then an earlier grant or claim and the window, and last a retired
 * model. `verifyHostBindingMac` comes from the host authorization store; this decision never holds
 * the key. It performs no I/O.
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
  // The grant names the policy's binding (above), so its check adds only its own MAC.
  if (
    !taskWorldExecutionV2BoundHere(policy, observed, input.verifyHostBindingMac) ||
    !taskWorldExecutionV2BoundHere(grant, observed, input.verifyHostBindingMac)
  )
    return "host_binding_mismatch"
  // A stored grant or claim, or the grant's window, keeps its own reason; a retired model is last.
  return (
    taskWorldExecutionGrantStateRefusal(input) ??
    (taskWorldLivePolicyModelRetired(policy) ? "policy_model_retired" : null)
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
