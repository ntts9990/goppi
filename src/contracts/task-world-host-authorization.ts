import { createHmac, timingSafeEqual } from "node:crypto"

import { z } from "zod"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import {
  DOCKER_CONTEXT_NAME_MAX_LENGTH,
  DOCKER_ENGINE_ID_MAX_LENGTH,
  isDockerDaemonIdentifier,
} from "./docker-daemon-binding.js"
import {
  TaskWorldExecutionAuthorizationIdSchema,
  TaskWorldPiAttemptIdSchema,
} from "./task-world-execution.js"

/**
 * The one-use scope of a task-world execution authorization: one verified operator UID on one host
 * and one Docker daemon, across all project paths. Each authorization leaves two irreversible
 * records in that account's host state, one per uniqueness key: the grant's `authorization_id`
 * and the sealed `(policy_digest, attempt_id)`. Neither record carries a credential, and neither
 * grants dispatch authority by itself.
 */
const RECORD_DOMAIN = "goppi:task-world-host-authorization:v1"
const KEY_DOMAIN = "goppi:task-world-host-authorization-key:v1"
const BINDING_DOMAIN = "goppi:task-world-host-authorization-binding:v1"
/** The host-state HMAC key is 256 bits. */
export const TASK_WORLD_HOST_KEY_BYTES = 32

const Digest = z.string().regex(/^sha256:[a-f0-9]{64}$/u)
const Mac = z.string().regex(/^hmac-sha256:[a-f0-9]{64}$/u)
const OPERATOR_UID_MAX = 4_294_967_294
const HOST_IDENTITY_MAX_LENGTH = 255
// One line of text: the daemon identifiers' grammar (docker-daemon-binding.ts), for each bound.
const BindingText = (max: number) =>
  z.string().refine((value) => isDockerDaemonIdentifier(value, max))
/** The host name an authorization binds: one line of 1 to 255 characters. */
export const TaskWorldHostIdentitySchema = BindingText(HOST_IDENTITY_MAX_LENGTH)

const BindingShape = {
  operator_uid: z.number().int().min(0).max(OPERATOR_UID_MAX),
  host_identity: TaskWorldHostIdentitySchema,
  docker_context_name: BindingText(DOCKER_CONTEXT_NAME_MAX_LENGTH),
  docker_engine_id: BindingText(DOCKER_ENGINE_ID_MAX_LENGTH),
}
const SubjectShape = {
  authorization_id: TaskWorldExecutionAuthorizationIdSchema,
  grant_digest: Digest,
  policy_digest: Digest,
  attempt_id: TaskWorldPiAttemptIdSchema,
}
/** The operator account, host and Docker daemon an authorization is bound to. */
export const TaskWorldHostBindingSchema = z.object(BindingShape).strict().readonly()
export type TaskWorldHostBinding = z.infer<typeof TaskWorldHostBindingSchema>
/** The grant and sealed policy attempt one authorization consumes. */
export const TaskWorldHostAuthorizationSubjectSchema = z.object(SubjectShape).strict().readonly()
export type TaskWorldHostAuthorizationSubject = z.infer<
  typeof TaskWorldHostAuthorizationSubjectSchema
>

export const TaskWorldHostAuthorizationKeyKindSchema = z.enum([
  "authorization_id",
  "policy_attempt",
])
export type TaskWorldHostAuthorizationKeyKind = z.infer<
  typeof TaskWorldHostAuthorizationKeyKindSchema
>

const RecordObject = z
  .object({
    schema: z.literal("goppi.task_world_host_authorization.v1"),
    key_kind: TaskWorldHostAuthorizationKeyKindSchema,
    key_digest: Digest,
    cross_key_digest: Digest,
    ...BindingShape,
    ...SubjectShape,
    // Fixed width, as `Date.toISOString` writes it, so the record's size has a schema maximum.
    acquired_at: z.string().datetime({ precision: 3 }),
    host_binding_mac: Mac,
    content_digest: Digest,
  })
  .strict()
export const TaskWorldHostAuthorizationSchema = RecordObject.readonly()
export type TaskWorldHostAuthorization = z.infer<typeof TaskWorldHostAuthorizationSchema>

export type TaskWorldHostAuthorizationKey = Readonly<{
  key_kind: TaskWorldHostAuthorizationKeyKind
  key_digest: string
}>

/**
 * Why the stored authorization state cannot be trusted. Every cause refuses dispatch; restart may
 * observe it again but never repairs it into another dispatch.
 *
 * - `host_state_unsafe`: the account home or a host-state directory is a symbolic link, owned by
 *   another user, writable by its group or others, or not a directory.
 * - `key_unavailable`: the host key is damaged, or missing while records survive.
 * - `record_invalid`: a record is unreadable, oversized, not canonical, fails its schema, digest or
 *   key, or its host-binding MAC does not verify under this host key.
 * - `publication_residue`: a publication temporary of this record or key stands beside it that the
 *   private file owner refuses once no writer is left to wait for: it is in neither crash shape (a
 *   link elsewhere, a third link, not private). A dead writer's temporary at one link (nothing was
 *   published from it) or at two links with the final file (a second name for it) is read past;
 *   the next publication into that directory removes it, and a directory never published into
 *   again keeps it. Nothing is repaired into an acquisition.
 * - `publication_unsettled`: the state of this record or key could not be confirmed within the
 *   store's wait limit (about 10 seconds of rescanning), so it was not judged: a temporary whose
 *   writer's PID names a process (one not yet finished at one link before its hard link or at two
 *   links paired with its own target before unlink, or the number now belongs to another process)
 *   stood beside it until the store stopped waiting. A scan that has not settled is never evidence
 *   of residue, nor of a second run: nothing is known to be damaged, and only a reader that
 *   consumes nothing, or one whose host records then show the grant unused, runs again. Separately,
 *   one scan stops at its own 30-second time limit; in the rare case where a host stalls past it,
 *   unresolved residue can also be reported as `publication_unsettled` until a later scan
 *   completes.
 * - `record_partial`: only one of the two records exists.
 * - `record_conflict`: a record belongs to another grant or policy attempt, or the two records
 *   come from different acquisitions.
 * - `host_binding_mismatch`: a record names another operator UID, host or Docker daemon.
 * - `publication_failed`: a record could not be published and none is observed.
 */
export const TaskWorldHostAuthorizationUnknownCauseSchema = z.enum([
  "host_state_unsafe",
  "key_unavailable",
  "record_invalid",
  "publication_residue",
  "publication_unsettled",
  "record_partial",
  "record_conflict",
  "host_binding_mismatch",
  "publication_failed",
])
export type TaskWorldHostAuthorizationUnknownCause = z.infer<
  typeof TaskWorldHostAuthorizationUnknownCauseSchema
>

/**
 * One judgment of the two records. Only `acquired`, when this caller created both, carries their
 * digests as its receipt; `already_consumed` reports a completed earlier acquisition and never
 * authorizes dispatch. `location`, when known, is the account-home-relative path a person should
 * inspect; it names no secret.
 */
export type TaskWorldHostAuthorizationDecision =
  | Readonly<{ state: "not_consumed" | "already_consumed" }>
  | Readonly<{ state: "acquired"; record_digests: readonly [string, string] }>
  | Readonly<{
      state: "authorization_state_unknown"
      cause: TaskWorldHostAuthorizationUnknownCause
      location?: string
    }>

/** What the store observed at one key's record path, in `taskWorldHostAuthorizationKeys` order. */
export type TaskWorldHostAuthorizationSlot =
  | Readonly<{ state: "absent" }>
  | Readonly<{ state: "unreadable" }>
  | Readonly<{ state: "residue"; location: string }>
  | Readonly<{ state: "unsettled"; location: string }>
  | Readonly<{ state: "present"; value: unknown; created: boolean }>

/**
 * Both uniqueness keys, domain-separated, in the lexicographic order every acquirer publishes them.
 */
export function taskWorldHostAuthorizationKeys(
  subject: TaskWorldHostAuthorizationSubject,
): readonly [TaskWorldHostAuthorizationKey, TaskWorldHostAuthorizationKey] {
  const keys: TaskWorldHostAuthorizationKey[] = [
    {
      key_kind: "authorization_id",
      key_digest: calculateLengthPrefixedSha256([
        KEY_DOMAIN,
        "authorization_id",
        subject.authorization_id,
      ]),
    },
    taskWorldHostPolicyAttemptKey(subject),
  ]
  keys.sort((left, right) => (left.key_digest < right.key_digest ? -1 : 1))
  return [keys[0] as TaskWorldHostAuthorizationKey, keys[1] as TaskWorldHostAuthorizationKey]
}

/**
 * The uniqueness key of one sealed policy attempt, whichever grant consumes it: a reader that knows
 * only the policy can find the record that names that grant.
 */
export function taskWorldHostPolicyAttemptKey(
  subject: Pick<TaskWorldHostAuthorizationSubject, "policy_digest" | "attempt_id">,
): TaskWorldHostAuthorizationKey {
  return {
    key_kind: "policy_attempt",
    key_digest: calculateLengthPrefixedSha256([
      KEY_DOMAIN,
      "policy_attempt",
      subject.policy_digest,
      subject.attempt_id,
    ]),
  }
}

/**
 * HMAC-SHA256 under the host key over the binding and the subject it authorizes, and nothing else.
 * A record's `key_kind`, `acquired_at` and `content_digest` are outside the MAC: the content digest
 * is unkeyed, so an edit that recomputes it is caught only because the two records of a pair must
 * agree, never by the MAC.
 */
export function taskWorldHostBindingMac(
  key: Uint8Array,
  binding: TaskWorldHostBinding,
  subject: TaskWorldHostAuthorizationSubject,
): string {
  return taskWorldHostKeyMac(key, recordMessage(binding, subject))
}

/** Compares the MAC in constant time; a malformed MAC never matches. */
export function taskWorldHostBindingMacMatches(
  key: Uint8Array,
  binding: TaskWorldHostBinding,
  subject: TaskWorldHostAuthorizationSubject,
  mac: string,
): boolean {
  return taskWorldHostKeyMacMatches(key, recordMessage(binding, subject), mac)
}

/**
 * HMAC-SHA256 under the host key over one message: a domain-separated SHA-256 digest that its
 * contract defines. Every host-keyed MAC, a record's or a sealed policy's or grant's, is this one.
 */
export function taskWorldHostKeyMac(key: Uint8Array, message: string): string {
  if (key.byteLength !== TASK_WORLD_HOST_KEY_BYTES)
    throw new TypeError("TASK_WORLD_HOST_KEY_INVALID")
  if (!Digest.safeParse(message).success) throw new TypeError("TASK_WORLD_HOST_MAC_MESSAGE_INVALID")
  return `hmac-sha256:${createHmac("sha256", key).update(message, "utf8").digest("hex")}`
}

/** Compares a host-keyed MAC in constant time; a malformed MAC never matches. */
export function taskWorldHostKeyMacMatches(key: Uint8Array, message: string, mac: string): boolean {
  const expected = Buffer.from(taskWorldHostKeyMac(key, message), "utf8")
  const actual = Buffer.from(mac, "utf8")
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}

function recordMessage(
  binding: TaskWorldHostBinding,
  subject: TaskWorldHostAuthorizationSubject,
): string {
  return calculateLengthPrefixedSha256([
    BINDING_DOMAIN,
    canonicalJson({ ...bindingOf(binding), ...subjectOf(subject) }),
  ])
}

const ReceiptObject = z
  .object({ authorization_id_record_digest: Digest, policy_attempt_record_digest: Digest })
  .strict()
/** The two records one acquisition created, named by their key, as a project claim cites them. */
export const TaskWorldHostAuthorizationReceiptSchema = ReceiptObject.readonly()
export type TaskWorldHostAuthorizationReceipt = z.infer<
  typeof TaskWorldHostAuthorizationReceiptSchema
>

/** The receipt of an `acquired` decision, whose digests are in key order, for this subject. */
export function taskWorldHostAuthorizationReceipt(
  subject: TaskWorldHostAuthorizationSubject,
  recordDigests: readonly [string, string],
): TaskWorldHostAuthorizationReceipt {
  const keys = taskWorldHostAuthorizationKeys(subject)
  const digest = (kind: TaskWorldHostAuthorizationKeyKind) =>
    recordDigests[keys.findIndex(({ key_kind }) => key_kind === kind)]
  return TaskWorldHostAuthorizationReceiptSchema.parse({
    authorization_id_record_digest: digest("authorization_id"),
    policy_attempt_record_digest: digest("policy_attempt"),
  })
}

/** The two records of one acquisition, in key order, each naming the other's key. */
export function createTaskWorldHostAuthorizationRecords(
  key: Uint8Array,
  bindingInput: TaskWorldHostBinding,
  subjectInput: TaskWorldHostAuthorizationSubject,
  acquiredAt: Date,
): readonly [TaskWorldHostAuthorization, TaskWorldHostAuthorization] {
  const binding = TaskWorldHostBindingSchema.parse(bindingInput)
  const subject = TaskWorldHostAuthorizationSubjectSchema.parse(subjectInput)
  const [first, second] = taskWorldHostAuthorizationKeys(subject)
  const host_binding_mac = taskWorldHostBindingMac(key, binding, subject)
  const record = (self: TaskWorldHostAuthorizationKey, other: TaskWorldHostAuthorizationKey) =>
    sealTaskWorldHostAuthorization({
      schema: "goppi.task_world_host_authorization.v1",
      key_kind: self.key_kind,
      key_digest: self.key_digest,
      cross_key_digest: other.key_digest,
      ...binding,
      ...subject,
      acquired_at: acquiredAt.toISOString(),
      host_binding_mac,
    })
  return [record(first, second), record(second, first)]
}

export function sealTaskWorldHostAuthorization(input: unknown): TaskWorldHostAuthorization {
  const payload = RecordObject.omit({ content_digest: true }).parse(input)
  return verifyTaskWorldHostAuthorization({
    ...payload,
    content_digest: calculateLengthPrefixedSha256([RECORD_DOMAIN, canonicalJson(payload)]),
  })
}

/** Schema, content digest, and both keys derived from the record's own subject. */
export function verifyTaskWorldHostAuthorization(input: unknown): TaskWorldHostAuthorization {
  const value = TaskWorldHostAuthorizationSchema.parse(input)
  const { content_digest: actual, ...payload } = value
  if (actual !== calculateLengthPrefixedSha256([RECORD_DOMAIN, canonicalJson(payload)]))
    throw new TypeError("TASK_WORLD_HOST_AUTHORIZATION_DIGEST_INVALID")
  const keys = taskWorldHostAuthorizationKeys(value)
  const self = keys.find(({ key_kind }) => key_kind === value.key_kind)
  const other = keys.find(({ key_kind }) => key_kind !== value.key_kind)
  if (self?.key_digest !== value.key_digest || other?.key_digest !== value.cross_key_digest)
    throw new TypeError("TASK_WORLD_HOST_AUTHORIZATION_KEY_INVALID")
  return value
}

/**
 * The one decision over both key slots: damaged state first, then another subject, then another
 * binding, then one-of-two, and only then a complete pair. It performs no I/O.
 */
export function judgeTaskWorldHostAuthorization(
  input: Readonly<{
    key: Uint8Array
    observed: TaskWorldHostBinding
    subject: TaskWorldHostAuthorizationSubject
    slots: readonly [TaskWorldHostAuthorizationSlot, TaskWorldHostAuthorizationSlot]
  }>,
): TaskWorldHostAuthorizationDecision {
  const keys = taskWorldHostAuthorizationKeys(input.subject)
  const records: TaskWorldHostAuthorization[] = []
  for (const [index, slot] of input.slots.entries()) {
    if (slot.state === "absent") continue
    if (slot.state === "unreadable") return unknown("record_invalid")
    if (slot.state === "residue" || slot.state === "unsettled")
      return {
        state: "authorization_state_unknown",
        cause: slot.state === "residue" ? "publication_residue" : "publication_unsettled",
        location: slot.location,
      }
    let record: TaskWorldHostAuthorization
    try {
      record = verifyTaskWorldHostAuthorization(slot.value)
    } catch {
      return unknown("record_invalid")
    }
    if (
      record.key_digest !== keys[index]?.key_digest ||
      !taskWorldHostBindingMacMatches(input.key, record, record, record.host_binding_mac)
    )
      return unknown("record_invalid")
    records.push(record)
  }
  const subject = canonicalJson(subjectOf(input.subject))
  if (records.some((record) => canonicalJson(subjectOf(record)) !== subject))
    return unknown("record_conflict")
  const binding = canonicalJson(bindingOf(input.observed))
  if (records.some((record) => canonicalJson(bindingOf(record)) !== binding))
    return unknown("host_binding_mismatch")
  const [first, second] = records
  if (first === undefined) return { state: "not_consumed" }
  if (second === undefined) return unknown("record_partial")
  if (first.acquired_at !== second.acquired_at) return unknown("record_conflict")
  if (!input.slots.every((slot) => slot.state === "present" && slot.created))
    return { state: "already_consumed" }
  return { state: "acquired", record_digests: [first.content_digest, second.content_digest] }
}

function unknown(
  cause: TaskWorldHostAuthorizationUnknownCause,
): TaskWorldHostAuthorizationDecision {
  return { state: "authorization_state_unknown", cause }
}

function bindingOf(value: TaskWorldHostBinding): TaskWorldHostBinding {
  return {
    operator_uid: value.operator_uid,
    host_identity: value.host_identity,
    docker_context_name: value.docker_context_name,
    docker_engine_id: value.docker_engine_id,
  }
}

function subjectOf(value: TaskWorldHostAuthorizationSubject): TaskWorldHostAuthorizationSubject {
  return {
    authorization_id: value.authorization_id,
    grant_digest: value.grant_digest,
    policy_digest: value.policy_digest,
    attempt_id: value.attempt_id,
  }
}

/**
 * The largest record this contract can serialize, derived from the schema: every binding text at
 * its maximum length in the six-byte JSON escape of a control character, the largest UID, and the
 * fixed-width identifiers and timestamp. A reader may refuse anything larger without refusing a
 * record a writer could make.
 */
export const TASK_WORLD_HOST_AUTHORIZATION_MAX_BYTES = Math.max(
  ...createTaskWorldHostAuthorizationRecords(
    new Uint8Array(TASK_WORLD_HOST_KEY_BYTES),
    {
      operator_uid: OPERATOR_UID_MAX,
      host_identity: "\u0001".repeat(HOST_IDENTITY_MAX_LENGTH),
      docker_context_name: "\u0001".repeat(DOCKER_CONTEXT_NAME_MAX_LENGTH),
      docker_engine_id: "\u0001".repeat(DOCKER_ENGINE_ID_MAX_LENGTH),
    },
    {
      authorization_id: `grant-${"0".repeat(32)}`,
      grant_digest: `sha256:${"0".repeat(64)}`,
      policy_digest: `sha256:${"0".repeat(64)}`,
      attempt_id: `pi-${"0".repeat(32)}`,
    },
    new Date(0),
  ).map((record) => Buffer.byteLength(`${canonicalJson(record)}\n`, "utf8")),
)
