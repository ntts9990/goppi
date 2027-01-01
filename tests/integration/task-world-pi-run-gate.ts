import { createHash, randomBytes } from "node:crypto"
import { constants } from "node:fs"
import { type FileHandle, lstat, mkdir, mkdtemp, open, readdir, rename, rm } from "node:fs/promises"
import { join } from "node:path"

import { exactUtf8 } from "../../src/content-addressing/exact-utf8.js"
import { HOST_TEMPORARY_ROOT } from "../support/host-temporary-root.mjs"
import {
  isPiCallerSettlement,
  type PiCallerSettlement,
  type PiRunCallers,
} from "./task-world-pi-run-callers.js"

const NONCE = /^[a-f0-9]{32}$/u
const ID = /^[a-f0-9]{64}$/u
const MAX_LEASE_BYTES = 16 * 1024
const MAX_LEASES = 4096
const POLL_MS = 25
const MAX_OBSERVER_SUMMARY_BYTES = 2048
const OBSERVER_SUMMARY = "observer-summary.json"

export type PiRunGate = Readonly<{
  root: string
  openPath: string
  closedPath: string
  epoch: string
}>

const issuedGates = new WeakSet<PiRunGate>()
const gateCallers = new WeakMap<PiRunGate, PiRunCallers>()

function assertIssuedGate(gate: PiRunGate): void {
  if (!issuedGates.has(gate)) throw new Error("PI_FIXTURE_GATE_UNISSUED")
}

/** Authorize this gate with the one registry that owns its callers. */
export function bindPiRunGateCallers(gate: PiRunGate, registry: PiRunCallers): void {
  assertIssuedGate(gate)
  const bound = gateCallers.get(gate)
  if (bound !== undefined && bound !== registry) throw new Error("PI_FIXTURE_CALLER_GATE_MISMATCH")
  registry.bindGate(gate.root)
  gateCallers.set(gate, registry)
}

function hasCallerSettlement(gate: PiRunGate, settlement: unknown): boolean {
  assertIssuedGate(gate)
  const registry = gateCallers.get(gate)
  return registry !== undefined && isPiCallerSettlement(settlement, gate.root, registry)
}

export type PiRunLease = Readonly<{
  nonce: string
  argv: readonly string[]
  state: "partial" | "active" | "observer_started" | "terminal"
  attachedId: string | null
  observer?: Readonly<{ argvDigest: string; until: string }>
}>

const OBSERVER_FORMAT = "{{json .}}"
const CANONICAL_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u

/** Exactly the product's 19-token, read-only container-events watcher. */
export function piRunObserverArgs(
  argv: readonly string[],
): Readonly<{ containerId: string; argvDigest: string; until: string }> | null {
  if (
    argv.length !== 19 ||
    argv[0] !== "events" ||
    argv[1] !== "--since" ||
    argv[3] !== "--until" ||
    argv[5] !== "--filter" ||
    argv[7] !== "--filter" ||
    argv[8] !== "event=create" ||
    argv[9] !== "--filter" ||
    argv[10] !== "event=start" ||
    argv[11] !== "--filter" ||
    argv[12] !== "event=oom" ||
    argv[13] !== "--filter" ||
    argv[14] !== "event=die" ||
    argv[15] !== "--filter" ||
    argv[16] !== "event=destroy" ||
    argv[17] !== "--format" ||
    argv[18] !== OBSERVER_FORMAT
  )
    return null
  const since = argv[2]
  const until = argv[4]
  const container = argv[6]
  if (
    since === undefined ||
    until === undefined ||
    container === undefined ||
    !CANONICAL_TIME.test(since) ||
    !CANONICAL_TIME.test(until) ||
    !/^container=[a-f0-9]{64}$/u.test(container)
  )
    return null
  const start = Date.parse(since)
  const end = Date.parse(until)
  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    new Date(start).toISOString() !== since ||
    new Date(end).toISOString() !== until ||
    start < Date.UTC(2020, 0, 1) ||
    end >= Date.UTC(2100, 0, 1) ||
    end <= start ||
    end - start > 3_600_000
  )
    return null
  return {
    containerId: container.slice("container=".length),
    argvDigest: createHash("sha256").update(JSON.stringify(argv)).digest("hex"),
    until,
  }
}

export type PiRunDeadline = Readonly<{
  /** Monotonic absolute deadline, including reserved unwind time. */
  expiresAt: number
  now: () => number
  remainingMs: () => number
}>

export function piRunDeadline(
  durationMs: number,
  now: () => number = () => performance.now(),
): PiRunDeadline {
  const expiresAt = now() + durationMs
  return {
    expiresAt,
    now,
    remainingMs: () => {
      const remaining = Math.floor(expiresAt - now())
      if (remaining < 5_000) throw new Error("PI_FIXTURE_QUIESCENCE_UNPROVEN")
      return remaining - 5_000
    },
  }
}

export async function createPiRunGate(): Promise<PiRunGate> {
  const root = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-pi-gate-"))
  const epoch = randomBytes(16).toString("hex")
  const openPath = join(root, `${epoch}.open`)
  await mkdir(openPath, { mode: 0o700 })
  const gate = Object.freeze({ root, openPath, closedPath: join(root, `${epoch}.closed`), epoch })
  issuedGates.add(gate)
  return gate
}

export async function closePiRunGate(
  gate: PiRunGate,
  settlement: PiCallerSettlement,
): Promise<void> {
  assertIssuedGate(gate)
  if (!hasCallerSettlement(gate, settlement))
    throw new Error("PI_FIXTURE_CALLER_SETTLEMENT_UNPROVEN")
  try {
    await lstat(gate.closedPath)
    try {
      await lstat(gate.openPath)
      throw new Error("PI_FIXTURE_GATE_DOUBLE_EPOCH")
    } catch (error) {
      if (!isMissing(error)) throw error
    }
  } catch (error) {
    if (!isMissing(error)) throw error
  }
  try {
    await rename(gate.openPath, gate.closedPath)
  } catch (error) {
    if (!isMissing(error)) throw error
    const closed = await lstat(gate.closedPath)
    if (!closed.isDirectory() || closed.isSymbolicLink()) throw new Error("PI_FIXTURE_GATE_INVALID")
  }
  const handle = await open(gate.root, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/**
 * Only call after every lease is terminal and final project-scope absence has been proved; an
 * attached start in `removedAttached` counts as settled, as in `waitPiRunLeases`.
 *
 * Returns the summary of the observers, or null when there was none. Its file is in the gate's
 * folder, so a disposal that fails keeps it for a retry and a finished one leaves nothing behind.
 */
export async function disposePiRunGate(
  gate: PiRunGate,
  settlement: PiCallerSettlement,
  removedAttached: ReadonlySet<string> = new Set(),
): Promise<string | null> {
  assertIssuedGate(gate)
  if (!hasCallerSettlement(gate, settlement))
    throw new Error("PI_FIXTURE_CALLER_SETTLEMENT_UNPROVEN")
  const deadline = piRunDeadline(10_000)
  let leases: readonly PiRunLease[]
  while (true) {
    leases = await readPiRunLeases(gate, deadline)
    if (leases.every((lease) => lease.state !== "partial")) break
    const remaining = deadline.remainingMs()
    await new Promise<void>((resolve) => setTimeout(resolve, Math.min(POLL_MS, remaining)))
  }
  if (
    leases.some(
      (lease) =>
        lease.state !== "terminal" &&
        !(lease.state === "observer_started" && hasCallerSettlement(gate, settlement)) &&
        !removedAttachedStart(lease, removedAttached),
    )
  )
    throw new Error("PI_FIXTURE_GATE_ACTIVE")
  const observers = leases.flatMap((lease) =>
    lease.observer === undefined ? [] : [lease.observer],
  )
  let content: string | null = null
  if (observers.length > 0) {
    const summary = {
      schema: "goppi.test_pi_observer_residue.v1",
      count: observers.length,
      active_count: leases.filter((lease) => lease.state === "observer_started").length,
      until_min: observers.map((item) => item.until).sort()[0] ?? null,
      until_max:
        observers
          .map((item) => item.until)
          .sort()
          .at(-1) ?? null,
      argv_digest_sha256: createHash("sha256")
        .update(
          observers
            .map((item) => item.argvDigest)
            .sort()
            .join("\n"),
        )
        .digest("hex"),
      disposition: leases.some((lease) => lease.state === "observer_started")
        ? "bounded_read_only_observer_residue_not_process_absence"
        : "all_observers_terminal",
    }
    const summaryPath = join(gate.root, OBSERVER_SUMMARY)
    content = `${JSON.stringify(summary)}\n`
    if (Buffer.byteLength(content) > MAX_OBSERVER_SUMMARY_BYTES)
      throw new Error("PI_FIXTURE_OBSERVER_SUMMARY_INVALID")
    try {
      const handle = await open(
        summaryPath,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
        0o600,
      )
      try {
        await handle.writeFile(content)
        await handle.sync()
      } finally {
        await handle.close()
      }
    } catch (error) {
      if (!isExisting(error)) throw error
      const existing = await open(
        summaryPath,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      )
      try {
        const stat = await existing.stat()
        if (
          !stat.isFile() ||
          stat.nlink !== 1 ||
          (stat.mode & 0o777) !== 0o600 ||
          (process.getuid !== undefined && stat.uid !== process.getuid()) ||
          stat.size < 1 ||
          stat.size > MAX_OBSERVER_SUMMARY_BYTES
        )
          throw new Error("PI_FIXTURE_OBSERVER_SUMMARY_INVALID")
        const bytes = Buffer.alloc(MAX_OBSERVER_SUMMARY_BYTES + 1)
        const { bytesRead } = await existing.read(bytes, 0, bytes.length, 0)
        if (bytesRead !== stat.size) throw new Error("PI_FIXTURE_OBSERVER_SUMMARY_INVALID")
        const text = bytes.subarray(0, bytesRead).toString("utf8")
        let previous: unknown
        try {
          previous = JSON.parse(text)
        } catch {
          previous = null
        }
        if (
          !isRecord(previous) ||
          previous["schema"] !== summary.schema ||
          Object.keys(previous).join(",") !== Object.keys(summary).join(",") ||
          previous["count"] !== summary.count ||
          typeof previous["active_count"] !== "number" ||
          previous["active_count"] < summary.active_count ||
          previous["active_count"] > summary.count ||
          previous["until_min"] !== summary.until_min ||
          previous["until_max"] !== summary.until_max ||
          previous["argv_digest_sha256"] !== summary.argv_digest_sha256 ||
          previous["disposition"] !==
            (previous["active_count"] > 0
              ? "bounded_read_only_observer_residue_not_process_absence"
              : "all_observers_terminal") ||
          text !== `${JSON.stringify(previous)}\n`
        )
          throw new Error("PI_FIXTURE_OBSERVER_SUMMARY_INVALID")
      } finally {
        await existing.close()
      }
    }
    const parent = await open(gate.root, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      await parent.sync()
    } finally {
      await parent.close()
    }
  }
  await rm(gate.root, { recursive: true })
  return content
}

async function boundedLeaseBytes(handle: FileHandle): Promise<Buffer> {
  const bytes = Buffer.alloc(MAX_LEASE_BYTES + 1)
  let length = 0
  while (length < bytes.length) {
    const result = await handle.read(bytes, length, bytes.length - length, length)
    if (result.bytesRead === 0) break
    length += result.bytesRead
  }
  return bytes.subarray(0, length)
}

function isValidAppendPrefix(bytes: Buffer, epoch: string, nonce: string): boolean {
  const raw = exactUtf8(bytes)
  if (raw === null) return false
  const headerEnd = raw.indexOf("\n")
  if (headerEnd < 0) return false
  let argv: string[]
  try {
    argv = parseHeader(raw.slice(0, headerEnd), epoch, nonce).argv
  } catch {
    return false
  }
  const state = raw.slice(headerEnd + 1)
  const possible = ["active\n", "active\nterminal\n"]
  if (piRunObserverArgs(argv) !== null)
    possible.push("active\nobserver_started\n", "active\nobserver_started\nterminal\n")
  return possible.some((complete) => complete.startsWith(state))
}

async function readStableLease(
  handle: FileHandle,
  path: string,
  epoch: string,
  nonce: string,
  deadline?: PiRunDeadline,
): Promise<string> {
  const opened = await handle.stat()
  if (
    !opened.isFile() ||
    opened.nlink !== 1 ||
    (opened.mode & 0o777) !== 0o600 ||
    (process.getuid !== undefined && opened.uid !== process.getuid()) ||
    opened.size > MAX_LEASE_BYTES
  )
    throw new Error("PI_FIXTURE_LEASE_INVALID")
  let before = opened
  let previous: Buffer | null = null
  while (true) {
    if (previous !== null) deadline?.remainingMs()
    const bytes = await boundedLeaseBytes(handle)
    const after = await handle.stat()
    const current = await lstat(path)
    if (
      after.dev !== opened.dev ||
      after.ino !== opened.ino ||
      after.uid !== opened.uid ||
      after.mode !== opened.mode ||
      after.nlink !== 1 ||
      !after.isFile() ||
      current.dev !== opened.dev ||
      current.ino !== opened.ino ||
      current.uid !== opened.uid ||
      current.mode !== opened.mode ||
      current.nlink !== 1 ||
      !current.isFile() ||
      current.size < after.size ||
      after.size < before.size ||
      bytes.length < before.size ||
      bytes.length > current.size ||
      (previous !== null &&
        (bytes.length < previous.length || !bytes.subarray(0, previous.length).equals(previous)))
    )
      throw new Error("PI_FIXTURE_LEASE_REPLACED")
    if (
      after.size > MAX_LEASE_BYTES ||
      current.size > MAX_LEASE_BYTES ||
      bytes.length > MAX_LEASE_BYTES
    )
      throw new Error("PI_FIXTURE_LEASE_OVERSIZED")
    if (current.size > before.size) {
      // The first read has no trusted bytes against which to verify an append.
      if (deadline === undefined || previous === null) throw new Error("PI_FIXTURE_LEASE_REPLACED")
      if (!isValidAppendPrefix(bytes, epoch, nonce)) throw new Error("PI_FIXTURE_LEASE_INVALID")
      previous = bytes
      before = current
      const remaining = deadline.remainingMs()
      await new Promise<void>((resolve) => setTimeout(resolve, Math.min(POLL_MS, remaining)))
      continue
    }
    if (
      bytes.length !== current.size ||
      after.mtimeMs !== before.mtimeMs ||
      after.ctimeMs !== before.ctimeMs ||
      current.mtimeMs !== after.mtimeMs ||
      current.ctimeMs !== after.ctimeMs
    )
      throw new Error("PI_FIXTURE_LEASE_REPLACED")
    if (previous !== null) {
      deadline?.remainingMs()
      const decoded = exactUtf8(bytes)
      if (decoded === null) throw new Error("PI_FIXTURE_LEASE_INVALID")
      return decoded
    }
    previous = bytes
    before = current
  }
}

export async function readPiRunLeases(
  gate: PiRunGate,
  deadline?: PiRunDeadline,
): Promise<readonly PiRunLease[]> {
  assertIssuedGate(gate)
  const directory = await lstat(gate.closedPath)
  if (
    !directory.isDirectory() ||
    directory.isSymbolicLink() ||
    (directory.mode & 0o777) !== 0o700 ||
    (process.getuid !== undefined && directory.uid !== process.getuid())
  )
    throw new Error("PI_FIXTURE_GATE_INVALID")
  const entries = await readdir(gate.closedPath)
  if (entries.length > MAX_LEASES) throw new Error("PI_FIXTURE_LEASE_COUNT_UNBOUNDED")
  const leases: PiRunLease[] = []
  for (const entry of entries) {
    if (!NONCE.test(entry.slice(0, -6)) || !entry.endsWith(".lease"))
      throw new Error("PI_FIXTURE_LEASE_FOREIGN")
    const nonce = entry.slice(0, -6)
    const path = join(gate.closedPath, entry)
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    let raw: string
    try {
      raw = await readStableLease(handle, path, gate.epoch, nonce, deadline)
    } finally {
      await handle.close()
    }
    if (raw === "" || !raw.endsWith("\n")) {
      leases.push({ nonce, argv: [], state: "partial", attachedId: null })
      continue
    }
    const lines = raw.slice(0, -1).split("\n")
    if (lines.length === 1) {
      leases.push({ nonce, argv: [], state: "partial", attachedId: null })
      continue
    }
    if (lines.length !== 2 && lines.length !== 3 && lines.length !== 4)
      throw new Error("PI_FIXTURE_LEASE_INVALID")
    const header = parseHeader(lines[0] ?? "", gate.epoch, nonce)
    const observer = piRunObserverArgs(header.argv)
    const marker = lines[2] === "observer_started"
    if (
      lines[1] !== "active" ||
      (lines.length === 3 && lines[2] !== "terminal" && !(marker && observer !== null)) ||
      (lines.length === 4 && !(marker && observer !== null && lines[3] === "terminal"))
    )
      throw new Error("PI_FIXTURE_LEASE_INVALID")
    leases.push({
      nonce,
      argv: header.argv,
      state:
        lines.length === 4 || (lines.length === 3 && lines[2] === "terminal")
          ? "terminal"
          : marker
            ? "observer_started"
            : "active",
      attachedId: attachedId(header.argv),
      ...(observer === null
        ? {}
        : { observer: { argvDigest: observer.argvDigest, until: observer.until } }),
    })
  }
  return leases
}

/**
 * `removedAttached` names attached starts whose exact container the cleanup has proven removed.
 * The product ends such a start by killing its CLI's process group, the wrapper with it, so its
 * lease never reads terminal; a start of a removed container can no longer change Docker.
 */
export async function waitPiRunLeases(
  gate: PiRunGate,
  phase: "ordinary" | "all",
  deadline: PiRunDeadline,
  settlement?: PiCallerSettlement,
  removedAttached: ReadonlySet<string> = new Set(),
): Promise<readonly PiRunLease[]> {
  assertIssuedGate(gate)
  while (true) {
    const leases = await readPiRunLeases(gate, deadline)
    const pending = leases.filter(
      (lease) =>
        lease.state !== "terminal" &&
        !(lease.state === "observer_started" && hasCallerSettlement(gate, settlement)) &&
        (phase === "all" || lease.attachedId === null) &&
        !removedAttachedStart(lease, removedAttached),
    )
    if (pending.length === 0) return leases
    deadline.remainingMs()
    await new Promise<void>((resolve) => setTimeout(resolve, POLL_MS))
  }
}

function removedAttachedStart(lease: PiRunLease, removedAttached: ReadonlySet<string>): boolean {
  return (
    lease.state === "active" && lease.attachedId !== null && removedAttached.has(lease.attachedId)
  )
}

export function attachedId(argv: readonly string[]): string | null {
  if (
    (argv.length === 3 &&
      argv[0] === "start" &&
      argv[1] === "--attach" &&
      ID.test(argv[2] ?? "")) ||
    (argv.length === 4 &&
      argv[0] === "start" &&
      argv[1] === "--attach" &&
      argv[2] === "--interactive" &&
      ID.test(argv[3] ?? ""))
  )
    return argv.at(-1) ?? null
  return null
}

/** Standalone Node script: the lease is durable before hooks, logging, or Docker spawning. */
export function piRunWrapperScript(
  gate: PiRunGate,
  log: string,
  hook: string,
  dockerExecutable: string,
  testPause?: Readonly<{
    phase: "pre_log" | "pre_spawn" | "post_spawn_pre_marker"
    enteredPath: string
    releasePath: string
  }>,
): string {
  assertIssuedGate(gate)
  const pauseAt = (phase: NonNullable<typeof testPause>["phase"]): string[] =>
    testPause?.phase === phase
      ? [
          `writeFileSync(${JSON.stringify(testPause.enteredPath)}, "entered")`,
          `while (!existsSync(${JSON.stringify(testPause.releasePath)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)`,
        ]
      : []
  return [
    `#!${process.execPath}`,
    'import { appendFileSync, closeSync, constants, existsSync, fsyncSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs"',
    'import { randomBytes, createHash } from "node:crypto"',
    'import { spawn, spawnSync } from "node:child_process"',
    'import { join } from "node:path"',
    "const argv = process.argv.slice(2)",
    `const epoch = ${JSON.stringify(gate.epoch)}`,
    `const openPath = ${JSON.stringify(gate.openPath)}`,
    'const nonce = randomBytes(16).toString("hex")',
    'const base = { schema: "goppi.test_pi_wrapper_lease.v1", epoch, nonce, argv }',
    'const digest = createHash("sha256").update(JSON.stringify(base)).digest("hex")',
    'const path = join(openPath, nonce + ".lease")',
    "const dirFd = openSync(openPath, constants.O_RDONLY | constants.O_NOFOLLOW)",
    "try {",
    "const fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600)",
    "try {",
    '  writeFileSync(fd, JSON.stringify({ ...base, digest }) + "\\n")',
    "  fsyncSync(fd)",
    '  writeFileSync(fd, "active\\n")',
    "  fsyncSync(fd)",
    "  fsyncSync(dirFd)",
    ...pauseAt("pre_log"),
    "  let status = 1",
    "  try {",
    `    const logFd = openSync(${JSON.stringify(log)}, constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600)`,
    '    try { writeFileSync(logFd, JSON.stringify(argv) + "\\n"); fsyncSync(logFd) } finally { closeSync(logFd) }',
    "    const canonicalTime = (value) => /^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value",
    "    const since = argv[2], until = argv[4], container = argv[6]",
    '    const observer = argv.length === 19 && argv[0] === "events" && argv[1] === "--since" && argv[3] === "--until" && argv[5] === "--filter" && argv[7] === "--filter" && argv[8] === "event=create" && argv[9] === "--filter" && argv[10] === "event=start" && argv[11] === "--filter" && argv[12] === "event=oom" && argv[13] === "--filter" && argv[14] === "event=die" && argv[15] === "--filter" && argv[16] === "event=destroy" && argv[17] === "--format" && argv[18] === "{{json .}}" && canonicalTime(since) && canonicalTime(until) && /^container=[a-f0-9]{64}$/.test(container) && Date.parse(since) >= Date.UTC(2020, 0, 1) && Date.parse(until) < Date.UTC(2100, 0, 1) && Date.parse(until) > Date.parse(since) && Date.parse(until) - Date.parse(since) <= 3600000',
    "    if (observer) {",
    ...pauseAt("pre_spawn"),
    `      const child = spawn(${JSON.stringify(dockerExecutable)}, Object.freeze([...argv]), { stdio: "inherit", env: process.env, shell: false })`,
    "      status = await new Promise((resolve) => {",
    "        let markerFailed = false",
    '        child.once("spawn", () => {',
    ...pauseAt("post_spawn_pre_marker"),
    '          try { writeFileSync(fd, "observer_started\\n"); fsyncSync(fd) }',
    '          catch { markerFailed = true; child.kill("SIGKILL") }',
    "        })",
    '        child.once("error", () => { markerFailed = true })',
    '        child.once("close", (code) => resolve(markerFailed ? 1 : (code ?? 1)))',
    "      })",
    "    } else {",
    "    let target = null",
    `    try { target = JSON.parse(readFileSync(${JSON.stringify(hook)}, "utf8")).target } catch {}`,
    "    if (target && argv[0] === 'volume' && argv[1] === 'create') appendFileSync(target, '// changed\\n')",
    "    let killOn = null",
    `    try { killOn = JSON.parse(readFileSync(${JSON.stringify(hook)}, "utf8")).kill_on } catch {}`,
    "    if (killOn === 'container_rm' && argv[0] === 'container' && argv[1] === 'rm') {",
    `      let fired = false; try { renameSync(${JSON.stringify(hook)}, ${JSON.stringify(`${hook}.fired`)}); fired = true } catch {}`,
    "      if (fired) { process.kill(process.ppid, 'SIGKILL'); status = 1 }",
    "      else status = 1",
    "    } else {",
    "      if (killOn === 'attached_start' && argv[0] === 'start' && argv.includes('--attach')) {",
    `        let fired = false; try { renameSync(${JSON.stringify(hook)}, ${JSON.stringify(`${hook}.fired`)}); fired = true } catch {}`,
    "        if (fired) process.kill(process.ppid, 'SIGKILL')",
    "      }",
    `      const result = spawnSync(${JSON.stringify(dockerExecutable)}, argv, { stdio: "inherit", env: process.env })`,
    "      if (result.error) throw result.error",
    "      status = result.status ?? 1",
    "    }",
    "    }",
    "  } finally {",
    '    writeFileSync(fd, "terminal\\n")',
    "    fsyncSync(fd)",
    "  }",
    "  process.exitCode = status",
    "} finally { closeSync(fd) }",
    "} finally { closeSync(dirFd) }",
    "",
  ].join("\n")
}

function parseHeader(raw: string, epoch: string, nonce: string): { argv: string[] } {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    throw new Error("PI_FIXTURE_LEASE_INVALID")
  }
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    Object.keys(value).join(",") !== "schema,epoch,nonce,argv,digest"
  )
    throw new Error("PI_FIXTURE_LEASE_INVALID")
  const header = value as Record<string, unknown>
  const argv = header["argv"]
  if (
    header["schema"] !== "goppi.test_pi_wrapper_lease.v1" ||
    header["epoch"] !== epoch ||
    header["nonce"] !== nonce ||
    !Array.isArray(argv) ||
    argv.length > 256 ||
    // Existing v1 gateway-create evidence can contain a long source argument.
    // Keep this read under the whole-file 16 KiB cap; a v2 format and
    // incident recovery are separate work.
    !argv.every((item) => typeof item === "string")
  )
    throw new Error("PI_FIXTURE_LEASE_INVALID")
  const base = { schema: header["schema"], epoch, nonce, argv }
  const digest = createHash("sha256").update(JSON.stringify(base)).digest("hex")
  if (header["digest"] !== digest || raw !== JSON.stringify({ ...base, digest }))
    throw new Error("PI_FIXTURE_LEASE_INVALID")
  return { argv }
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT"
}

function isExisting(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST"
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
