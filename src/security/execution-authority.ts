import { createHash } from "node:crypto"
import { type FileHandle, lstat, realpath } from "node:fs/promises"
import { tmpdir } from "node:os"
import { isAbsolute, posix, relative, resolve } from "node:path"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { openNonBlockingNoFollow } from "../project/file-descriptors.js"
import { SecurityError } from "./errors.js"

export type ExecutionOperation = "runner" | "verifier" | "fixture"

export type ExecutionAuthorityRequest = Readonly<{
  readonly operation: ExecutionOperation
  readonly runId: string
  readonly root: string
  readonly cwdRelativePath: string
  readonly executable: string
  readonly argv: readonly string[]
  readonly input: string
  readonly configDigest: string
  readonly protectedRelativePaths: readonly string[]
  readonly expiresAtUnixMs: number
}>

export type ExecutionAuthorityBinding = Readonly<{
  readonly operation: ExecutionOperation
  readonly runId: string
  readonly root: string
  readonly cwdRelativePath: string
  readonly executableRealpath: string
  readonly executableDigest: string
  readonly executableDevice: number
  readonly executableInode: number
  readonly executableMode: number
  readonly executableSize: number
  readonly argvDigest: string
  readonly inputDigest: string
  readonly configDigest: string
  readonly protectedRelativePaths: readonly string[]
  readonly expiresAtUnixMs: number
}>

declare const executionAuthorityBrand: unique symbol
export type ExecutionAuthority = Readonly<{
  readonly kind: "trusted_fixture"
  readonly binding: ExecutionAuthorityBinding
  readonly [executionAuthorityBrand]: true
}>

type AuthorityState = { consumed: boolean }
const authorityStates = new WeakMap<object, AuthorityState>()

export type ExecutionAuthorityClaimResult =
  | Readonly<{
      readonly status: "consumed"
      readonly authority: ExecutionAuthority
      readonly binding: ExecutionAuthorityBinding
    }>
  | Readonly<{ readonly status: "already_consumed" }>
  | Readonly<{ readonly status: "rejected" }>

export type ExecutionAuthorityValidationResult =
  | Readonly<{
      readonly status: "available"
      readonly authority: ExecutionAuthority
      readonly binding: ExecutionAuthorityBinding
    }>
  | Readonly<{ readonly status: "already_consumed" }>
  | Readonly<{ readonly status: "rejected" }>

export type ExecutionAuthorityClaimHooksForInternalUse = Readonly<{
  readonly afterValidation?: () => Promise<void>
}>

export async function createTrustedFixtureAuthority(
  request: ExecutionAuthorityRequest,
): Promise<ExecutionAuthority> {
  await validateTrustedFixtureRoot(request.root)
  if ((await realpath(request.executable)) !== (await realpath(process.execPath))) {
    throw new SecurityError("UNTRUSTED_FIXTURE_EXECUTABLE", request.executable)
  }
  if (request.protectedRelativePaths.length > 0) {
    throw new SecurityError("PROTECTED_PATH_ACCESS", request.protectedRelativePaths.join(","))
  }
  const binding = await bindExecutionRequest(request)
  const now = Date.now()
  if (
    !Number.isSafeInteger(binding.expiresAtUnixMs) ||
    binding.expiresAtUnixMs <= now ||
    binding.expiresAtUnixMs > now + 60_000
  ) {
    throw new SecurityError("INVALID_EXECUTION_EXPIRY", String(binding.expiresAtUnixMs))
  }
  const authority = Object.freeze({
    kind: "trusted_fixture",
    binding,
  }) as ExecutionAuthority
  authorityStates.set(authority, { consumed: false })
  return authority
}

export async function validateTrustedFixtureRoot(rootInput: string): Promise<string> {
  const root = await realpath(rootInput)
  const temporaryRoot = await realpath(tmpdir())
  assertStrictDescendant(temporaryRoot, root)
  return root
}

export async function consumeExecutionAuthority(
  authority: unknown,
  request: ExecutionAuthorityRequest,
): Promise<ExecutionAuthority | null> {
  const result = await claimExecutionAuthorityForInternalUse(authority, request)
  return result.status === "consumed" ? result.authority : null
}

export async function claimExecutionAuthorityForInternalUse(
  authority: unknown,
  request: ExecutionAuthorityRequest,
  hooks: ExecutionAuthorityClaimHooksForInternalUse = {},
): Promise<ExecutionAuthorityClaimResult> {
  const validation = await validateExecutionAuthorityForInternalUse(authority, request)
  if (validation.status !== "available") return validation
  await hooks.afterValidation?.()
  const validatedAuthority = validation.authority
  const state = authorityStates.get(validatedAuthority)
  if (state === undefined) return { status: "rejected" }
  if (state.consumed) return { status: "already_consumed" }
  if (Date.now() >= validatedAuthority.binding.expiresAtUnixMs) return { status: "rejected" }
  state.consumed = true
  return { status: "consumed", authority: validatedAuthority, binding: validation.binding }
}

export async function validateExecutionAuthorityForInternalUse(
  authority: unknown,
  request: ExecutionAuthorityRequest,
): Promise<ExecutionAuthorityValidationResult> {
  if (!isAuthorityObject(authority)) return { status: "rejected" }
  const state = authorityStates.get(authority)
  if (state === undefined) return { status: "rejected" }
  if (state.consumed) return { status: "already_consumed" }
  if (Date.now() >= authority.binding.expiresAtUnixMs) return { status: "rejected" }
  let expected: ExecutionAuthorityBinding
  try {
    expected = await bindExecutionRequest(request)
  } catch {
    return { status: "rejected" }
  }
  if (canonicalJson(authority.binding) !== canonicalJson(expected)) return { status: "rejected" }
  if (state.consumed) return { status: "already_consumed" }
  if (Date.now() >= authority.binding.expiresAtUnixMs) return { status: "rejected" }
  return { status: "available", authority, binding: authority.binding }
}

export async function verifyExecutionAuthorityTarget(
  authority: ExecutionAuthority,
): Promise<boolean> {
  try {
    const target = await describeExecutable(authority.binding.executableRealpath)
    return (
      target.realpath === authority.binding.executableRealpath &&
      target.digest === authority.binding.executableDigest &&
      target.device === authority.binding.executableDevice &&
      target.inode === authority.binding.executableInode &&
      target.mode === authority.binding.executableMode &&
      target.size === authority.binding.executableSize &&
      target.realpath === (await realpath(process.execPath))
    )
  } catch {
    return false
  }
}

async function bindExecutionRequest(
  request: ExecutionAuthorityRequest,
): Promise<ExecutionAuthorityBinding> {
  const root = await realpath(request.root)
  const cwdRelativePath = normalizeContainedRelativePath(request.cwdRelativePath)
  assertContained(root, resolve(root, cwdRelativePath))
  const executable = await describeExecutable(request.executable)
  const protectedRelativePaths = Object.freeze(
    [...new Set(request.protectedRelativePaths.map(normalizeContainedRelativePath))].sort(),
  )
  return Object.freeze({
    operation: request.operation,
    runId: request.runId,
    root,
    cwdRelativePath,
    executableRealpath: executable.realpath,
    executableDigest: executable.digest,
    executableDevice: executable.device,
    executableInode: executable.inode,
    executableMode: executable.mode,
    executableSize: executable.size,
    argvDigest: digest("argv", canonicalJson(request.argv)),
    inputDigest: digest("input", request.input),
    configDigest: request.configDigest,
    protectedRelativePaths,
    expiresAtUnixMs: request.expiresAtUnixMs,
  })
}

async function describeExecutable(path: string): Promise<
  Readonly<{
    readonly realpath: string
    readonly digest: string
    readonly device: number
    readonly inode: number
    readonly mode: number
    readonly size: number
  }>
> {
  const resolved = await realpath(path)
  const handle = await openNonBlockingNoFollow(resolved)
  try {
    const before = await handle.stat()
    if (!before.isFile()) throw new SecurityError("EXECUTION_TARGET_UNSTABLE", resolved)
    const digest = await digestExpectedBytes(handle, before.size, resolved)
    const [after, current] = await Promise.all([handle.stat(), lstat(resolved)])
    if (
      !sameExecutableMetadata(before, after) ||
      !sameExecutableMetadata(after, current) ||
      current.isSymbolicLink()
    ) {
      throw new SecurityError("EXECUTION_TARGET_UNSTABLE", resolved)
    }
    return {
      realpath: resolved,
      digest,
      device: after.dev,
      inode: after.ino,
      mode: after.mode,
      size: after.size,
    }
  } finally {
    await handle.close()
  }
}

async function digestExpectedBytes(
  handle: FileHandle,
  expectedBytes: number,
  path: string,
): Promise<string> {
  const hash = createHash("sha256")
  let bytesRead = 0
  while (bytesRead <= expectedBytes) {
    const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, expectedBytes + 1 - bytesRead))
    const read = await handle.read(chunk, 0, chunk.length, bytesRead)
    if (read.bytesRead === 0) break
    hash.update(chunk.subarray(0, read.bytesRead))
    bytesRead += read.bytesRead
  }
  if (bytesRead !== expectedBytes) throw new SecurityError("EXECUTION_TARGET_UNSTABLE", path)
  return `sha256:${hash.digest("hex")}`
}

function sameExecutableMetadata(
  before: Readonly<{ dev: number; ino: number; mode: number; size: number; mtimeMs: number }>,
  after: Readonly<{ dev: number; ino: number; mode: number; size: number; mtimeMs: number }>,
): boolean {
  return (
    before.dev === after.dev &&
    before.ino === after.ino &&
    before.mode === after.mode &&
    before.size === after.size &&
    before.mtimeMs === after.mtimeMs
  )
}

function digest(kind: string, value: string): string {
  return calculateLengthPrefixedSha256(["goppi:execution-authority:v1", kind, value])
}

function normalizeContainedRelativePath(value: string): string {
  const slashNormalized = value
    .replaceAll("\\", "/")
    .replace(/\/{2,}/gu, "/")
    .replace(/^(?:\.\/)+/u, "")
  if (slashNormalized.split("/").includes("..")) {
    throw new SecurityError("PATH_ESCAPE", value)
  }
  const normalized = posix.normalize(slashNormalized).replace(/\/+$/u, "")
  if (
    normalized === "" ||
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.includes("/../") ||
    isAbsolute(normalized)
  ) {
    throw new SecurityError("PATH_ESCAPE", value)
  }
  return normalized
}

function assertStrictDescendant(parent: string, child: string): void {
  const path = relative(parent, child)
  if (path === "" || path.startsWith("..") || isAbsolute(path)) {
    throw new SecurityError("UNTRUSTED_FIXTURE_ROOT", child)
  }
}

function assertContained(root: string, child: string): void {
  const path = relative(root, child)
  if (path.startsWith("..") || isAbsolute(path)) throw new SecurityError("PATH_ESCAPE", child)
}

function isAuthorityObject(value: unknown): value is ExecutionAuthority {
  return (
    typeof value === "object" &&
    value !== null &&
    "kind" in value &&
    value.kind === "trusted_fixture"
  )
}
