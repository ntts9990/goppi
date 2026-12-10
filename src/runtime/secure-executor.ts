import type { HardFailure } from "../contracts/common.js"
import type { IsolationAuthorityDecision } from "../security/capabilities.js"
import type { SecurityError } from "../security/errors.js"
import {
  type ExecutionOperation,
  validateTrustedFixtureRoot,
} from "../security/execution-authority.js"
import { resolveContainedPath } from "../security/guards.js"
import type { ProcessRequest, ProcessResult } from "./process-executor.js"
import type { NormalizedProcessReceipt } from "./receipt.js"

export type SecureProcessRequest = Omit<ProcessRequest, "cwd"> &
  Readonly<{
    readonly root: string
    readonly cwdRelativePath: string
    readonly harnessRelativePath: string
    readonly protectedRelativePaths: readonly string[]
    readonly executionMode: "live" | "trusted_fixture"
    readonly operation: ExecutionOperation
    readonly runId: string
    readonly configDigest: string
    readonly authorityExpiresAtUnixMs: number
    readonly authority: unknown
  }>

type SecureExecution = Readonly<{
  readonly process: ProcessResult
  readonly receipt: NormalizedProcessReceipt
}>

export type SecureProcessResult =
  | Extract<IsolationAuthorityDecision, { readonly kind: "refused" }>
  | Readonly<{ readonly kind: "refused"; readonly code: "INVALID_EXECUTION_AUTHORITY" }>
  | Readonly<{
      readonly kind: "rejected"
      readonly reason: "hard_failure"
      readonly hardFailure: HardFailure
    }>
  | Readonly<{
      readonly kind: "rejected"
      readonly reason: "unsafe_path"
      readonly code: SecurityError["code"]
    }>
  | (Readonly<{ readonly kind: "executed" }> & SecureExecution)
  | (Readonly<{ readonly kind: "hard_failure"; readonly hardFailures: readonly HardFailure[] }> &
      SecureExecution)

/**
 * Trusted boundary for process execution.
 *
 * Callers may supply private stdin to this port. Implementations must therefore be selected
 * from an isolation backend that is trusted to protect that material and execute the requested
 * program. The default production fixture port remains fail-closed until such a backend exists.
 */
export type TrustedExecutionPort = (
  request: Omit<
    SecureProcessRequest,
    | "authority"
    | "authorityExpiresAtUnixMs"
    | "configDigest"
    | "cwdRelativePath"
    | "executionMode"
    | "harnessRelativePath"
    | "operation"
    | "protectedRelativePaths"
    | "root"
    | "runId"
  >,
) => Promise<SecureProcessResult>

export type TrustedFixtureExecutionContext = Readonly<{
  readonly operation: ExecutionOperation
  readonly runId: string
  readonly configDigest: string
  readonly root: string
  readonly cwdRelativePath: string
  readonly harnessRelativePath: string
}>

export async function createTrustedFixtureExecutionPort(
  context: TrustedFixtureExecutionContext,
): Promise<TrustedExecutionPort> {
  await validateTrustedFixtureExecutionContext(context)
  let used = false
  return async () => {
    if (used) return { kind: "refused", code: "INVALID_EXECUTION_AUTHORITY" }
    used = true
    return { kind: "refused", code: "ISOLATED_EXECUTION_UNAVAILABLE" }
  }
}

export async function validateTrustedFixtureExecutionContext(
  context: Pick<TrustedFixtureExecutionContext, "cwdRelativePath" | "harnessRelativePath" | "root">,
): Promise<void> {
  await validateTrustedFixtureRoot(context.root)
  await resolveContainedPath(context.root, context.cwdRelativePath)
  await resolveContainedPath(context.root, context.harnessRelativePath)
}

export async function executeSecureProcess(
  request: SecureProcessRequest,
): Promise<SecureProcessResult> {
  if (isIsolationRefusal(request.authority)) return request.authority
  if (!isTrustedFixtureAuthority(request.authority)) {
    return { kind: "refused", code: "INVALID_EXECUTION_AUTHORITY" }
  }
  return { kind: "refused", code: "ISOLATED_EXECUTION_UNAVAILABLE" }
}

function isIsolationRefusal(
  authority: unknown,
): authority is Extract<IsolationAuthorityDecision, { readonly kind: "refused" }> {
  return (
    typeof authority === "object" &&
    authority !== null &&
    "kind" in authority &&
    authority.kind === "refused" &&
    "code" in authority &&
    authority.code === "ISOLATED_EXECUTION_UNAVAILABLE"
  )
}

function isTrustedFixtureAuthority(authority: unknown): boolean {
  return (
    typeof authority === "object" &&
    authority !== null &&
    "kind" in authority &&
    authority.kind === "trusted_fixture"
  )
}
