import { isAbsolute, posix } from "node:path"
import { z } from "zod"
import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../contracts/common.js"
import type {
  LocalProcessExecutor,
  LocalProcessObservation,
  LocalProcessRecoveryResult,
} from "./local-process-contracts.js"
import type { ProcessResult } from "./process-executor.js"

const text = z
  .string()
  .max(1024 * 1024)
  .refine((value) => value.isWellFormed() && !value.includes("\0"))
// v2 verifier requests can contain a bounded answer and its private evaluation material.
// The per-request byte check below still enforces the caller's max_bytes.
const v2StdinText = z
  .string()
  .max(20 * 1024 * 1024)
  .refine((value) => value.isWellFormed() && !value.includes("\0"))
const positive = (max: number) => z.number().int().positive().max(max)
const reserved = /^(?:DOCKER_|NODE_|NPM_|YARN_|PNPM_|BUN_|DENO_|LD_|DYLD_|GOPPI_)/
const reservedNames = new Set(["HOME", "HOSTNAME", "PATH", "SHELL", "TMP", "TEMP", "TMPDIR"])

/** The most bytes a native request may let either stream of its process write. */
export const NATIVE_STREAM_LIMIT_MAX_BYTES = 64 * 1024 * 1024

export function isNativeEnvironmentName(value: string): boolean {
  return (
    /^[A-Za-z_][A-Za-z0-9_]*$/.test(value) && !reserved.test(value) && !reservedNames.has(value)
  )
}
export const NativeAttemptIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/)
export const NativeHarnessSnapshotBindSchema = z
  .object({
    source_leaf_relative: z
      .string()
      .regex(/^\.goppi\/workspaces\/[a-f0-9]{64}\/(?:baseline|candidate)$/),
    source_digest: DigestSchema,
  })
  .strict()
  .readonly()
export const NativeHarnessSnapshotBindV2Schema = z
  .object({
    schema: z.literal("goppi.native_harness_snapshot_bind.v2"),
    source_leaf_relative: z.string().regex(/^\.goppi\/cache\/workspaces-v2\/[a-f0-9]{64}$/),
    source_digest: DigestSchema,
    graph_digest: DigestSchema,
    materialization_binding_digest: DigestSchema,
    data_identity_digest: DigestSchema,
  })
  .strict()
  .readonly()
  .superRefine((value, context) => {
    if (value.source_leaf_relative !== `.goppi/cache/workspaces-v2/${value.source_digest.slice(7)}`)
      context.addIssue({
        code: "custom",
        path: ["source_leaf_relative"],
        message: "cache path must be derived from source digest",
      })
  })
export const AnyNativeHarnessSnapshotBindSchema = z.union([
  NativeHarnessSnapshotBindSchema,
  NativeHarnessSnapshotBindV2Schema,
])
export const NativeProcessRequestSchema = z
  .object({
    schema: z.literal("goppi.native_process_request.v1"),
    attempt_id: NativeAttemptIdSchema,
    operation: z.enum(["runner", "verifier", "conformance"]),
    profile_identity_digest: DigestSchema,
    executable: z
      .object({ path: text.refine(isAbsolute), content_digest: DigestSchema })
      .strict()
      .readonly(),
    argv: z.array(text).max(4096).readonly(),
    harness_snapshot: NativeHarnessSnapshotBindSchema,
    working_directory_relative: z
      .string()
      .max(4096)
      .refine(
        (value) =>
          value.length > 0 &&
          !value.includes("\\") &&
          !value.includes("\0") &&
          value === posix.normalize(value) &&
          !value.startsWith("/") &&
          !value.split("/").includes(".."),
      ),
    stdin: z
      .object({ content: text, max_bytes: positive(64 * 1024 * 1024) })
      .strict()
      .readonly(),
    environment: z
      .record(z.string().refine(isNativeEnvironmentName), text)
      .refine((value) => Object.keys(value).length <= 256)
      .readonly(),
    private_environment_names: z
      .array(z.string().refine(isNativeEnvironmentName))
      .max(256)
      .readonly(),
    limits: z
      .object({
        workload_timeout_ms: positive(86_400_000),
        termination_grace_ms: z.number().int().nonnegative().max(10_000),
        stdout_bytes: positive(NATIVE_STREAM_LIMIT_MAX_BYTES),
        stderr_bytes: positive(NATIVE_STREAM_LIMIT_MAX_BYTES),
      })
      .strict()
      .readonly(),
  })
  .strict()
  .readonly()
  .superRefine((value, context) => {
    if (
      value.private_environment_names.some(
        (name, index) =>
          name in value.environment ||
          (index > 0 && name <= (value.private_environment_names[index - 1] ?? "")),
      )
    )
      context.addIssue({
        code: "custom",
        path: ["private_environment_names"],
        message: "private names must be sorted, unique and distinct",
      })
  })
export const NativeProcessRequestV2Schema = z
  .object({
    schema: z.literal("goppi.native_process_request.v2"),
    attempt_id: NativeAttemptIdSchema,
    operation: z.enum(["runner", "verifier", "conformance"]),
    profile_identity_digest: DigestSchema,
    executable: z
      .object({ path: text.refine(isAbsolute), content_digest: DigestSchema })
      .strict()
      .readonly(),
    argv: z.array(text).max(4096).readonly(),
    harness_snapshot: NativeHarnessSnapshotBindV2Schema,
    working_directory_relative: z
      .string()
      .max(4096)
      .refine(
        (value) =>
          value.length > 0 &&
          !value.includes("\\") &&
          !value.includes("\0") &&
          value === posix.normalize(value) &&
          !value.startsWith("/") &&
          !value.split("/").includes(".."),
      ),
    stdin: z
      .object({ content: v2StdinText, max_bytes: positive(64 * 1024 * 1024) })
      .strict()
      .readonly(),
    environment: z
      .record(z.string().refine(isNativeEnvironmentName), text)
      .refine((value) => Object.keys(value).length <= 256)
      .readonly(),
    private_environment_names: z
      .array(z.string().refine(isNativeEnvironmentName))
      .max(256)
      .readonly(),
    limits: z
      .object({
        workload_timeout_ms: positive(86_400_000),
        termination_grace_ms: z.number().int().nonnegative().max(10_000),
        stdout_bytes: positive(NATIVE_STREAM_LIMIT_MAX_BYTES),
        stderr_bytes: positive(NATIVE_STREAM_LIMIT_MAX_BYTES),
      })
      .strict()
      .readonly(),
  })
  .strict()
  .readonly()
  .superRefine(validatePrivateEnvironmentNames)
export const AnyNativeProcessRequestSchema = z.discriminatedUnion("schema", [
  NativeProcessRequestSchema,
  NativeProcessRequestV2Schema,
])
export type NativeProcessRequestV1 = z.infer<typeof NativeProcessRequestSchema>
export type NativeProcessRequest = NativeProcessRequestV1
export type NativeProcessRequestV2 = z.infer<typeof NativeProcessRequestV2Schema>
export type AnyNativeProcessRequest = z.infer<typeof AnyNativeProcessRequestSchema>
export type NativeHarnessSnapshotBind = z.infer<typeof NativeHarnessSnapshotBindSchema>
export type NativeHarnessSnapshotBindV2 = z.infer<typeof NativeHarnessSnapshotBindV2Schema>
export type AnyNativeHarnessSnapshotBind = z.infer<typeof AnyNativeHarnessSnapshotBindSchema>
export type NativeSnapshotValidator = (
  projectRoot: string,
  bind: NativeHarnessSnapshotBind,
) => Promise<Readonly<{ sourcePath: string }>>
export type AnyNativeSnapshotValidator = (
  projectRoot: string,
  bind: AnyNativeHarnessSnapshotBind,
) => Promise<Readonly<{ sourcePath: string }>>
export type NativeErrorCode =
  | "INVALID_REQUEST"
  | "INPUT_LIMIT"
  | "NATIVE_PLATFORM_UNSUPPORTED"
  | "EXECUTABLE_IDENTITY_MISMATCH"
  | "ATTEMPT_CONFLICT"
  | "ATTEMPT_IN_PROGRESS"
  | "STATE_TOO_LARGE"
  | "STORAGE_FAILED"
  | "ABORTED"
  | "PRIVATE_ENVIRONMENT_INVALID"
  | "EXECUTABLE_LOCATION_DEPENDENT"
  | "RUN_DIRECTORY_UNAVAILABLE"
export const NativeExecutableSourceSchema = z.enum([
  "private_content_snapshot",
  "verified_host_system_path",
])
export type NativeExecutableSource = z.infer<typeof NativeExecutableSourceSchema>
export type NativeTerminalReason =
  | "completed"
  | "timeout"
  | "aborted"
  | "output_limit"
  | "stdin_error"
  | "start_failed"
  | "signaled"
  | "outcome_unknown_after_start"
const streamSchema = z
  .object({
    bytes: z.number().int().nonnegative(),
    digest: DigestSchema.nullable(),
    truncated: z.boolean(),
  })
  .strict()
  .readonly()
const nullablePid = positive(Number.MAX_SAFE_INTEGER).nullable()
const receiptPayloadObject = z
  .object({
    schema: z.literal("goppi.native_process_receipt.v1"),
    backend: z.literal("native"),
    evidence_class: z.literal("trusted_local_operator_observation"),
    attempt_id: NativeAttemptIdSchema,
    request_digest: DigestSchema,
    executable_digest: DigestSchema,
    executable_source: NativeExecutableSourceSchema,
    profile_identity_digest: DigestSchema,
    snapshot_digest: DigestSchema,
    platform: z.enum(["darwin", "linux"]),
    architecture: z.string().min(1),
    process_instance_id: z.string().uuid().nullable(),
    observed_pid: nullablePid,
    observed_pgid: nullablePid,
    observed_start_token: z.string().nullable(),
    termination_reason: z.enum([
      "completed",
      "timeout",
      "aborted",
      "output_limit",
      "stdin_error",
      "start_failed",
      "signaled",
      "outcome_unknown_after_start",
    ]),
    exit_code: z.number().int().nullable(),
    exit_signal: z.string().nullable(),
    output_available: z.boolean(),
    stdout: streamSchema,
    stderr: streamSchema,
    observed_started_at: z.string().datetime().nullable(),
    observed_finished_at: z.string().datetime(),
    duration_ms: z.number().nonnegative().nullable(),
  })
  .strict()
const receiptPayloadV2Object = receiptPayloadObject.extend({
  schema: z.literal("goppi.native_process_receipt.v2"),
  library_closure_digest: DigestSchema,
})
export const NativeProcessReceiptPayloadSchema = z.union([
  receiptPayloadObject.readonly(),
  receiptPayloadV2Object.readonly(),
])
export const NativeProcessReceiptSchema = z
  .union([
    receiptPayloadObject.extend({ content_digest: DigestSchema }).strict(),
    receiptPayloadV2Object.extend({ content_digest: DigestSchema }).strict(),
  ])
  .superRefine((value, context) => {
    const { content_digest, ...payload } = value
    if (content_digest !== receiptDigest(payload))
      context.addIssue({
        code: "custom",
        path: ["content_digest"],
        message: "receipt digest mismatch",
      })
    if ((value.termination_reason === "completed") !== (value.exit_code !== null))
      context.addIssue({ code: "custom", path: ["exit_code"], message: "terminal exit mismatch" })
    if (value.output_available !== (value.stdout.digest !== null && value.stderr.digest !== null))
      context.addIssue({
        code: "custom",
        path: ["output_available"],
        message: "stream availability mismatch",
      })
  })
export type NativeProcessReceipt = z.infer<typeof NativeProcessReceiptSchema>
/**
 * A native observation still carries the lossy `ProcessResult` text view beside its captured bytes,
 * for the offline assessment verifier that reads it; exact-or-absent native evidence reading is
 * deferred to C3. Every other reader takes the bytes.
 */
export type NativeProcessObservation = LocalProcessObservation<
  NativeProcessReceipt,
  NativeErrorCode,
  ProcessResult
>
export type NativeRecoveryResult = LocalProcessRecoveryResult<NativeProcessReceipt, NativeErrorCode>
export type LocalNativeExecutor = LocalProcessExecutor<
  NativeProcessRequest,
  NativeProcessReceipt,
  NativeErrorCode,
  ProcessResult
>
export type AnyLocalNativeExecutor = LocalProcessExecutor<
  AnyNativeProcessRequest,
  NativeProcessReceipt,
  NativeErrorCode,
  ProcessResult
>
export function calculateNativeRequestDigest(request: NativeProcessRequest): string {
  return calculateLengthPrefixedSha256(["goppi:native-process-request:v1", canonicalJson(request)])
}
export function calculateAnyNativeRequestDigest(request: AnyNativeProcessRequest): string {
  return request.schema === "goppi.native_process_request.v1"
    ? calculateNativeRequestDigest(request)
    : calculateLengthPrefixedSha256(["goppi:native-process-request:v2", canonicalJson(request)])
}
export function validateNativeProcessRequest(
  input: unknown,
):
  | Readonly<{ ok: true; request: NativeProcessRequest; requestDigest: string }>
  | Readonly<{ ok: false; code: "INVALID_REQUEST" | "INPUT_LIMIT" }> {
  const parsed = NativeProcessRequestSchema.safeParse(input)
  if (!parsed.success) return { ok: false, code: "INVALID_REQUEST" }
  if (Buffer.byteLength(parsed.data.stdin.content) > parsed.data.stdin.max_bytes)
    return { ok: false, code: "INPUT_LIMIT" }
  return {
    ok: true,
    request: parsed.data,
    requestDigest: calculateNativeRequestDigest(parsed.data),
  }
}
export function validateAnyNativeProcessRequest(
  input: unknown,
):
  | Readonly<{ ok: true; request: AnyNativeProcessRequest; requestDigest: string }>
  | Readonly<{ ok: false; code: "INVALID_REQUEST" | "INPUT_LIMIT" }> {
  const parsed = AnyNativeProcessRequestSchema.safeParse(input)
  if (!parsed.success) return { ok: false, code: "INVALID_REQUEST" }
  if (Buffer.byteLength(parsed.data.stdin.content) > parsed.data.stdin.max_bytes)
    return { ok: false, code: "INPUT_LIMIT" }
  return {
    ok: true,
    request: parsed.data,
    requestDigest: calculateAnyNativeRequestDigest(parsed.data),
  }
}
export function sealNativeProcessReceipt(input: unknown): NativeProcessReceipt {
  const payload = NativeProcessReceiptPayloadSchema.parse(input)
  return NativeProcessReceiptSchema.parse({ ...payload, content_digest: receiptDigest(payload) })
}
export function verifyNativeProcessReceipt(input: unknown): NativeProcessReceipt {
  return NativeProcessReceiptSchema.parse(input)
}
function receiptDigest(payload: z.infer<typeof NativeProcessReceiptPayloadSchema>): string {
  return calculateLengthPrefixedSha256([
    payload.schema === "goppi.native_process_receipt.v1"
      ? "goppi:native-process-receipt:v1"
      : "goppi:native-process-receipt:v2",
    canonicalJson(payload),
  ])
}

function validatePrivateEnvironmentNames(
  value: Readonly<{
    environment: Readonly<Record<string, string>>
    private_environment_names: readonly string[]
  }>,
  context: z.core.$RefinementCtx,
): void {
  if (
    value.private_environment_names.some(
      (name, index) =>
        name in value.environment ||
        (index > 0 && name <= (value.private_environment_names[index - 1] ?? "")),
    )
  )
    context.addIssue({
      code: "custom",
      path: ["private_environment_names"],
      message: "private names must be sorted, unique and distinct",
      input: value,
    })
}
