import { constants, type Stats } from "node:fs"
import {
  chmod,
  type FileHandle,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rmdir,
  unlink,
} from "node:fs/promises"
import { isAbsolute, join, relative, resolve } from "node:path"
import { setTimeout as pause } from "node:timers/promises"
import { fileURLToPath } from "node:url"

import { z } from "zod"

import { shellSingleQuote } from "../project/display-text.js"
import { observeUserPrivateGroupId } from "../security/user-private-group.js"

const SKILL_PATH = ".agents/skills/goppi-assessment/SKILL.md" as const
const SKILL_DIRECTORIES = [".agents", ".agents/skills", ".agents/skills/goppi-assessment"] as const
const STAGING_PREFIX = ".goppi-assessment.install-"
// UUID-only staging from earlier drafts has no owner identity. It may still be active, so
// fail closed rather than deleting it as an orphan during a concurrent upgrade.
const STAGING_NAME =
  /^\.goppi-assessment\.install-([1-9][0-9]{0,9})-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/u
const PUBLICATION_WAIT_MS = 5_000
const GROUP_WRITE = 0o020
const OTHER_WRITE = 0o002
const ALLOWED_TARGET_MODES = new Set([0o600, 0o644])

export const CodexSkillSetupResultSchema = z
  .object({
    schema: z.literal("goppi.codex_skill_setup.v1"),
    action: z.enum(["install", "remove"]),
    outcome: z.enum(["installed", "existing_identical", "removed", "absent"]),
    path: z.literal(SKILL_PATH),
    codex_discovery: z.literal("not_verified"),
    next_invocation: z.literal("$goppi-assessment").nullable(),
    verifier_process_starts: z.literal(0),
    model_or_provider_calls: z.literal(0),
  })
  .strict()
  .readonly()
  .superRefine((result, context) => {
    const installed = result.outcome === "installed" || result.outcome === "existing_identical"
    if ((result.next_invocation !== null) !== installed) {
      context.addIssue({ code: "custom", path: ["next_invocation"], message: "invalid outcome" })
    }
    if (result.action === "install" && !installed) {
      context.addIssue({ code: "custom", path: ["outcome"], message: "invalid install outcome" })
    }
    if (result.action === "remove" && result.outcome !== "removed" && result.outcome !== "absent") {
      context.addIssue({ code: "custom", path: ["outcome"], message: "invalid remove outcome" })
    }
  })

export type CodexSkillSetupResult = z.infer<typeof CodexSkillSetupResultSchema>

export type CodexSkillSetupErrorCode =
  | "CODEX_SKILL_SETUP_CONFLICT"
  | "CODEX_SKILL_SETUP_PATH_UNSAFE"
  | "CODEX_SKILL_SETUP_ASSET_INVALID"
  | "CODEX_SKILL_SETUP_IO_FAILED"

const REMEDIATIONS: Readonly<Record<CodexSkillSetupErrorCode, string>> = {
  CODEX_SKILL_SETUP_CONFLICT:
    "Inspect the existing skill or staging file. Confirm no setup process is active before removing an orphan staging file, then retry.",
  CODEX_SKILL_SETUP_PATH_UNSAFE:
    "Use a current-user-owned project path without symbolic links, unsafe permissions, or linked target files.",
  CODEX_SKILL_SETUP_ASSET_INVALID:
    "Reinstall Goppi from a package containing the bundled Codex skill asset and retry.",
  CODEX_SKILL_SETUP_IO_FAILED: "Resolve the local filesystem error and retry the setup command.",
}

export class CodexSkillSetupError extends Error {
  readonly name = "CodexSkillSetupError"
  readonly remediation: string

  constructor(
    readonly code: CodexSkillSetupErrorCode,
    options?: ErrorOptions,
    remediation: string = REMEDIATIONS[code],
  ) {
    super(code, options)
    this.remediation = remediation
  }
}

export type CodexSkillSetupTestHooks = Readonly<{
  afterStagingPrepared?: (stagingPath: string) => void | Promise<void>
  afterTargetLinked?: (stagingPath: string, targetPath: string) => void | Promise<void>
  afterConcurrentTargetRead?: () => void | Promise<void>
  afterRecoverableStagingRead?: (stagingPath: string) => void | Promise<void>
  /** Replaces the observation of this account's user private group from the local account files. */
  observeUserPrivateGroupId?: () => Promise<number | undefined>
}>

export type CodexSkillSetupInput = Readonly<{
  projectRoot: string
  assetUrl: URL
  action: "install" | "remove"
  testHooks?: CodexSkillSetupTestHooks
}>

type DirectoryIdentity = Readonly<Pick<Stats, "dev" | "ino">>
/**
 * Which directories may be installed through, observed once per setup: the verified project root,
 * for naming a refused directory, and the GID whose group write lets in no one but this account.
 */
type DirectoryPolicy = Readonly<{ root: string; privateGroupId: number | undefined }>
type ReconciledTarget = "absent" | "identical"

const rootOperations = new Map<string, Promise<void>>()

export async function executeCodexSkillSetup(
  input: CodexSkillSetupInput,
): Promise<CodexSkillSetupResult> {
  const lockKey = resolve(input.projectRoot)
  return withRootLock(lockKey, async () => {
    try {
      return await executeUnlocked(input)
    } catch (cause) {
      if (cause instanceof CodexSkillSetupError) throw cause
      throw new CodexSkillSetupError("CODEX_SKILL_SETUP_IO_FAILED", { cause })
    }
  })
}

async function executeUnlocked(input: CodexSkillSetupInput): Promise<CodexSkillSetupResult> {
  const expectedBytes = await readAsset(input.assetUrl)
  const policy = await verifyProjectRoot(
    input.projectRoot,
    input.testHooks?.observeUserPrivateGroupId ?? observeUserPrivateGroupId,
  )
  const root = policy.root
  if (input.action === "remove") return removeSkill(policy, expectedBytes)

  const skillDirectory = await ensureSkillDirectories(policy)
  const target = join(root, SKILL_PATH)
  const reconciled = await reconcileInterruptedPublication(
    policy,
    skillDirectory,
    target,
    expectedBytes,
    input.testHooks?.afterConcurrentTargetRead,
    input.testHooks?.afterRecoverableStagingRead,
  )
  if (reconciled === "identical") return result("install", "existing_identical")
  const skillDirectoryIdentity = await verifySafeDirectory(policy, skillDirectory)

  const staging = join(
    skillDirectory,
    `${STAGING_PREFIX}${process.pid}-${crypto.randomUUID().toLowerCase()}.tmp`,
  )
  await prepareStaging(staging, expectedBytes)
  await input.testHooks?.afterStagingPrepared?.(staging)
  await assertDirectoryIdentity(policy, skillDirectory, skillDirectoryIdentity)
  try {
    await link(staging, target)
  } catch (cause) {
    if (!isErrno(cause, "EEXIST")) throw cause
    await unlinkOwnedUnpublishedStaging(staging, expectedBytes)
    const raced = await reconcileInterruptedPublication(
      policy,
      skillDirectory,
      target,
      expectedBytes,
      input.testHooks?.afterConcurrentTargetRead,
      input.testHooks?.afterRecoverableStagingRead,
    )
    if (raced !== "identical") {
      throw new CodexSkillSetupError("CODEX_SKILL_SETUP_CONFLICT")
    }
    return result("install", "existing_identical")
  }
  await input.testHooks?.afterTargetLinked?.(staging, target)
  await assertDirectoryIdentity(policy, skillDirectory, skillDirectoryIdentity)
  await unlink(staging)
  await assertDirectoryIdentity(policy, skillDirectory, skillDirectoryIdentity)
  await verifyTarget(target, expectedBytes, 1)
  return result("install", "installed")
}

async function removeSkill(
  policy: DirectoryPolicy,
  expectedBytes: Buffer,
): Promise<CodexSkillSetupResult> {
  const skillDirectory = await findSkillDirectory(policy)
  if (skillDirectory === undefined) return result("remove", "absent")
  const target = join(policy.root, SKILL_PATH)
  const targetStats = await optionalLstat(target)
  if (targetStats === undefined) return result("remove", "absent")
  await verifyTarget(target, expectedBytes, 1, targetStats)
  await unlink(target)
  await removeSkillDirectoryIfEmpty(policy, skillDirectory)
  return result("remove", "removed")
}

function result(
  action: "install" | "remove",
  outcome: "installed" | "existing_identical" | "removed" | "absent",
): CodexSkillSetupResult {
  return CodexSkillSetupResultSchema.parse({
    schema: "goppi.codex_skill_setup.v1",
    action,
    outcome,
    path: SKILL_PATH,
    codex_discovery: "not_verified",
    next_invocation:
      outcome === "installed" || outcome === "existing_identical" ? "$goppi-assessment" : null,
    verifier_process_starts: 0,
    model_or_provider_calls: 0,
  })
}

async function readAsset(assetUrl: URL): Promise<Buffer> {
  let handle: FileHandle | undefined
  try {
    if (!(assetUrl instanceof URL) || assetUrl.protocol !== "file:") {
      throw new Error("asset URL must use file protocol")
    }
    const assetPath = fileURLToPath(assetUrl)
    handle = await open(assetPath, constants.O_RDONLY | constants.O_NOFOLLOW)
    const before = await handle.stat()
    if (!before.isFile()) throw new Error("asset is not a regular file")
    const bytes = await handle.readFile()
    const after = await handle.stat()
    if (
      bytes.length === 0 ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      bytes.length !== after.size
    ) {
      throw new Error("asset changed while being read")
    }
    return bytes
  } catch (cause) {
    throw new CodexSkillSetupError("CODEX_SKILL_SETUP_ASSET_INVALID", { cause })
  } finally {
    await handle?.close()
  }
}

async function verifyProjectRoot(
  projectRoot: string,
  observePrivateGroup: () => Promise<number | undefined>,
): Promise<DirectoryPolicy> {
  if (
    typeof projectRoot !== "string" ||
    projectRoot.length === 0 ||
    projectRoot.includes("\0") ||
    !isAbsolute(projectRoot) ||
    resolve(projectRoot) !== projectRoot
  ) {
    throw new CodexSkillSetupError("CODEX_SKILL_SETUP_PATH_UNSAFE")
  }
  const policy = { root: projectRoot, privateGroupId: await observePrivateGroup() }
  try {
    await verifySafeDirectory(policy, projectRoot)
  } catch (cause) {
    if (isErrno(cause, "ENOENT")) {
      throw new CodexSkillSetupError("CODEX_SKILL_SETUP_PATH_UNSAFE", { cause })
    }
    throw cause
  }
  return policy
}

async function ensureSkillDirectories(policy: DirectoryPolicy): Promise<string> {
  let parent = policy.root
  let parentIdentity = await verifySafeDirectory(policy, parent)
  for (const relativePath of SKILL_DIRECTORIES) {
    const directory = join(policy.root, relativePath)
    try {
      // The mode is explicit, so no umask can add group or other write to a created directory.
      await mkdir(directory, { mode: 0o755 })
    } catch (cause) {
      if (!isErrno(cause, "EEXIST")) throw cause
    }
    await assertDirectoryIdentity(policy, parent, parentIdentity)
    parent = directory
    parentIdentity = await verifySafeDirectory(policy, directory)
  }
  return parent
}

async function findSkillDirectory(policy: DirectoryPolicy): Promise<string | undefined> {
  let parent = policy.root
  let parentIdentity = await verifySafeDirectory(policy, parent)
  for (const relativePath of SKILL_DIRECTORIES) {
    const directory = join(policy.root, relativePath)
    const identity = await verifyOptionalSafeDirectory(policy, directory)
    await assertDirectoryIdentity(policy, parent, parentIdentity)
    if (identity === undefined) return undefined
    parent = directory
    parentIdentity = identity
  }
  return parent
}

async function reconcileInterruptedPublication(
  policy: DirectoryPolicy,
  skillDirectory: string,
  target: string,
  expectedBytes: Buffer,
  afterConcurrentTargetRead?: () => void | Promise<void>,
  afterRecoverableStagingRead?: (stagingPath: string) => void | Promise<void>,
): Promise<ReconciledTarget> {
  const started = performance.now()
  for (;;) {
    const directoryIdentity = await verifySafeDirectory(policy, skillDirectory)
    const stagingNames = (await readdir(skillDirectory)).filter((name) =>
      name.startsWith(STAGING_PREFIX),
    )
    await assertDirectoryIdentity(policy, skillDirectory, directoryIdentity)
    if (stagingNames.length > 64 || stagingNames.some((name) => !STAGING_NAME.test(name))) {
      throw new CodexSkillSetupError("CODEX_SKILL_SETUP_CONFLICT")
    }
    const stale = stagingNames.filter((name) => !stagingOwnerIsLive(name))
    if (stale.length > 1) throw new CodexSkillSetupError("CODEX_SKILL_SETUP_CONFLICT")
    const targetStats = await optionalLstat(target)
    const staging = stale[0]
    if (staging === undefined) {
      if (targetStats === undefined) return "absent"
      if (targetStats.nlink === 1) {
        await verifyTarget(target, expectedBytes, 1, targetStats)
        return "identical"
      }
      if (targetStats.nlink !== 2 || stagingNames.length === 0)
        throw new CodexSkillSetupError("CODEX_SKILL_SETUP_PATH_UNSAFE")
      await verifyTarget(target, expectedBytes, 2, targetStats, afterConcurrentTargetRead)
      if (performance.now() - started > PUBLICATION_WAIT_MS)
        throw new CodexSkillSetupError("CODEX_SKILL_SETUP_CONFLICT")
      await pause(20)
      continue
    }

    const stagingPath = join(skillDirectory, staging)
    let unlinkedByThisCall = false
    try {
      const stagingStats = await verifyRecoveryEntry(stagingPath, expectedBytes)
      await afterRecoverableStagingRead?.(stagingPath)
      if (targetStats === undefined) {
        if (stagingStats.nlink !== 1) {
          throw new CodexSkillSetupError("CODEX_SKILL_SETUP_CONFLICT")
        }
        await unlink(stagingPath)
        unlinkedByThisCall = true
        await assertDirectoryIdentity(policy, skillDirectory, directoryIdentity)
        return "absent"
      }

      await verifyRecoveryEntry(target, expectedBytes, targetStats)
      if (
        stagingStats.dev !== targetStats.dev ||
        stagingStats.ino !== targetStats.ino ||
        stagingStats.nlink !== 2 ||
        targetStats.nlink !== 2
      ) {
        throw new CodexSkillSetupError("CODEX_SKILL_SETUP_CONFLICT")
      }
      await unlink(stagingPath)
      unlinkedByThisCall = true
      await assertDirectoryIdentity(policy, skillDirectory, directoryIdentity)
      await verifyTarget(target, expectedBytes, 1)
      return "identical"
    } catch (cause) {
      const expectedRace =
        isErrno(cause, "ENOENT") ||
        (cause instanceof CodexSkillSetupError && cause.code === "CODEX_SKILL_SETUP_PATH_UNSAFE")
      if (unlinkedByThisCall || !expectedRace || (await optionalLstat(stagingPath)) !== undefined)
        throw cause
      if (targetStats !== undefined) {
        const settled = await optionalLstat(target)
        if (
          settled === undefined ||
          settled.nlink !== 1 ||
          !sameFileExceptLinks(targetStats, settled)
        )
          throw cause
        await verifyTarget(target, expectedBytes, 1, settled)
        return "identical"
      }
      if (performance.now() - started > PUBLICATION_WAIT_MS) throw cause
      await pause(20)
    }
  }
}

function stagingOwnerIsLive(name: string): boolean {
  const match = STAGING_NAME.exec(name)
  const pid = Number(match?.[1])
  if (!Number.isSafeInteger(pid) || pid > 2_147_483_647)
    throw new CodexSkillSetupError("CODEX_SKILL_SETUP_CONFLICT")
  // The in-process root lock means any earlier staging from this process is abandoned.
  // Another live PID is only a liveness hint, not proof of ownership; never delete its stage.
  if (pid === process.pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (cause) {
    if (isErrno(cause, "ESRCH")) return false
    if (isErrno(cause, "EPERM")) return true
    throw cause
  }
}

async function prepareStaging(staging: string, expectedBytes: Buffer): Promise<void> {
  let handle: FileHandle | undefined
  try {
    handle = await open(staging, "wx", 0o600)
    await handle.writeFile(expectedBytes)
    await handle.sync()
  } finally {
    await handle?.close()
  }
  await verifyRegularFile(staging, expectedBytes, 0o600, 1)
  await chmod(staging, 0o644)
  await verifyRegularFile(staging, expectedBytes, 0o644, 1)
}

async function unlinkOwnedUnpublishedStaging(
  staging: string,
  expectedBytes: Buffer,
): Promise<void> {
  await verifyRegularFile(staging, expectedBytes, 0o644, 1)
  await unlink(staging)
}

async function verifyRecoveryEntry(
  path: string,
  expectedBytes: Buffer,
  knownStats?: Stats,
): Promise<Stats> {
  const stats = knownStats ?? (await requiredLstat(path))
  assertSafeRegularFile(stats)
  if ((stats.mode & 0o7777) !== 0o644) {
    throw new CodexSkillSetupError("CODEX_SKILL_SETUP_CONFLICT")
  }
  await assertExactBytes(path, expectedBytes, stats)
  return stats
}

async function verifyTarget(
  target: string,
  expectedBytes: Buffer,
  expectedLinks: 1 | 2,
  knownStats?: Stats,
  afterRead?: () => void | Promise<void>,
): Promise<Stats> {
  const stats = knownStats ?? (await requiredLstat(target))
  assertSafeRegularFile(stats)
  if (!ALLOWED_TARGET_MODES.has(stats.mode & 0o7777) || stats.nlink !== expectedLinks) {
    throw new CodexSkillSetupError("CODEX_SKILL_SETUP_PATH_UNSAFE")
  }
  try {
    await assertExactBytes(target, expectedBytes, stats, afterRead)
  } catch (cause) {
    if (
      expectedLinks !== 2 ||
      !(cause instanceof CodexSkillSetupError) ||
      cause.code !== "CODEX_SKILL_SETUP_PATH_UNSAFE"
    )
      throw cause
    const settled = await requiredLstat(target)
    if (settled.nlink !== 1 || !sameFileExceptLinks(stats, settled)) throw cause
    // Another installer may remove its staging hard link after our first stat.
    // Re-read the same target under the final one-link rule; other changes still fail.
    return verifyTarget(target, expectedBytes, 1, settled)
  }
  return stats
}

function sameFileExceptLinks(before: Stats, after: Stats): boolean {
  return (
    before.dev === after.dev &&
    before.ino === after.ino &&
    before.uid === after.uid &&
    before.mode === after.mode &&
    before.size === after.size
  )
}

async function verifyRegularFile(
  path: string,
  expectedBytes: Buffer,
  expectedMode: 0o600 | 0o644,
  expectedLinks: 1 | 2,
): Promise<Stats> {
  const stats = await requiredLstat(path)
  assertSafeRegularFile(stats)
  if ((stats.mode & 0o7777) !== expectedMode || stats.nlink !== expectedLinks) {
    throw new CodexSkillSetupError("CODEX_SKILL_SETUP_PATH_UNSAFE")
  }
  await assertExactBytes(path, expectedBytes, stats)
  return stats
}

async function assertExactBytes(
  path: string,
  expectedBytes: Buffer,
  before: Stats,
  afterRead?: () => void | Promise<void>,
): Promise<void> {
  let actual: Buffer
  try {
    actual = await readFile(path, { flag: constants.O_RDONLY | constants.O_NOFOLLOW })
  } catch (cause) {
    if (isErrno(cause, "ELOOP")) {
      throw new CodexSkillSetupError("CODEX_SKILL_SETUP_PATH_UNSAFE", { cause })
    }
    throw cause
  }
  await afterRead?.()
  const after = await requiredLstat(path)
  if (
    before.dev !== after.dev ||
    before.ino !== after.ino ||
    before.uid !== after.uid ||
    before.mode !== after.mode ||
    before.nlink !== after.nlink ||
    before.size !== after.size
  ) {
    throw new CodexSkillSetupError("CODEX_SKILL_SETUP_PATH_UNSAFE")
  }
  if (!actual.equals(expectedBytes)) {
    throw new CodexSkillSetupError("CODEX_SKILL_SETUP_CONFLICT")
  }
}

function assertSafeRegularFile(stats: Stats): void {
  if (!stats.isFile() || stats.isSymbolicLink() || stats.uid !== currentUid()) {
    throw new CodexSkillSetupError("CODEX_SKILL_SETUP_PATH_UNSAFE")
  }
}

async function verifySafeDirectory(
  policy: DirectoryPolicy,
  path: string,
): Promise<DirectoryIdentity> {
  return assertSafeDirectory(policy, path, await requiredLstat(path))
}

async function verifyOptionalSafeDirectory(
  policy: DirectoryPolicy,
  path: string,
): Promise<DirectoryIdentity | undefined> {
  const stats = await optionalLstat(path)
  return stats === undefined ? undefined : assertSafeDirectory(policy, path, stats)
}

/**
 * A directory this account owns that no other account can write: no other write, and group write
 * only when the group is this account's user private group (login.defs USERGROUPS_ENAB), whose
 * accounts pam_umask gives umask 002. Named POSIX ACL entries are not read.
 */
function assertSafeDirectory(
  policy: DirectoryPolicy,
  path: string,
  stats: Stats,
): DirectoryIdentity {
  if (!stats.isDirectory() || stats.isSymbolicLink() || stats.uid !== currentUid()) {
    throw new CodexSkillSetupError("CODEX_SKILL_SETUP_PATH_UNSAFE")
  }
  const privateGroup = policy.privateGroupId !== undefined && stats.gid === policy.privateGroupId
  if ((stats.mode & OTHER_WRITE) !== 0 || ((stats.mode & GROUP_WRITE) !== 0 && !privateGroup)) {
    throw writableDirectoryError(relative(policy.root, path) || ".", stats.mode)
  }
  return { dev: stats.dev, ino: stats.ino }
}

/** Names the project-relative directory and the mode that refused it, with a fix to run as written. */
function writableDirectoryError(relativePath: string, mode: number): CodexSkillSetupError {
  const quoted = shellSingleQuote(relativePath)
  const found = (mode & 0o777).toString(8).padStart(4, "0")
  return new CodexSkillSetupError(
    "CODEX_SKILL_SETUP_PATH_UNSAFE",
    undefined,
    `${quoted} can be written by its group or by other users (mode ${found}), so goppi setup codex does not install through it. Group write is accepted only for your user private group: you are not root, your UID equals your GID, and /etc/group names that group after you with no other member. From the project root, run: chmod go-w ${quoted}`,
  )
}

async function assertDirectoryIdentity(
  policy: DirectoryPolicy,
  path: string,
  expected: DirectoryIdentity,
): Promise<void> {
  const actual = await verifySafeDirectory(policy, path)
  if (actual.dev !== expected.dev || actual.ino !== expected.ino) {
    throw new CodexSkillSetupError("CODEX_SKILL_SETUP_PATH_UNSAFE")
  }
}

async function removeSkillDirectoryIfEmpty(
  policy: DirectoryPolicy,
  skillDirectory: string,
): Promise<void> {
  const identity = await verifySafeDirectory(policy, skillDirectory)
  if ((await readdir(skillDirectory)).length !== 0) return
  await assertDirectoryIdentity(policy, skillDirectory, identity)
  try {
    await rmdir(skillDirectory)
  } catch (cause) {
    if (!isErrno(cause, "ENOTEMPTY") && !isErrno(cause, "EEXIST")) throw cause
  }
}

async function requiredLstat(path: string): Promise<Stats> {
  try {
    return await lstat(path)
  } catch (cause) {
    if (isErrno(cause, "ELOOP")) {
      throw new CodexSkillSetupError("CODEX_SKILL_SETUP_PATH_UNSAFE", { cause })
    }
    throw cause
  }
}

async function optionalLstat(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path)
  } catch (cause) {
    if (isErrno(cause, "ENOENT")) return undefined
    throw cause
  }
}

function currentUid(): number {
  if (typeof process.getuid !== "function") {
    throw new CodexSkillSetupError("CODEX_SKILL_SETUP_PATH_UNSAFE")
  }
  return process.getuid()
}

function isErrno(cause: unknown, code: string): boolean {
  return (cause as NodeJS.ErrnoException | undefined)?.code === code
}

async function withRootLock<Result>(
  key: string,
  operation: () => Promise<Result>,
): Promise<Result> {
  const previous = rootOperations.get(key) ?? Promise.resolve()
  let release: (() => void) | undefined
  const current = new Promise<void>((resolveLock) => {
    release = resolveLock
  })
  rootOperations.set(key, current)
  await previous.catch(() => undefined)
  try {
    return await operation()
  } finally {
    release?.()
    if (rootOperations.get(key) === current) rootOperations.delete(key)
  }
}
