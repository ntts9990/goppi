import { type ChildProcess, fork } from "node:child_process"
import { randomUUID } from "node:crypto"
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises"
import { homedir, userInfo } from "node:os"
import { basename, dirname, join, relative } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { taskWorldExecutionGrantV2BindingMessage } from "../../src/contracts/task-world-execution-v2.js"
import {
  taskWorldHostAuthorizationKeys,
  taskWorldHostPolicyAttemptKey,
} from "../../src/contracts/task-world-host-authorization.js"
import {
  openTaskWorldHostAuthorizationStore,
  resolveTaskWorldHostAuthorizationRoot,
  type TaskWorldHostAuthorizationObservation,
  type TaskWorldHostAuthorizationRequest,
  type TaskWorldHostAuthorizationResult,
} from "../../src/runtime/task-world-host-authorization-store.js"
import { HOST_TEMPORARY_ROOT } from "../support/host-temporary-root.mjs"
import { UNALLOCATABLE_PID } from "./unallocatable-pid.js"

const WORKER = new URL("./task-world-host-authorization-worker.ts", import.meta.url)
const EUID = process.geteuid?.() ?? 0
const DAEMON = { context_name: "desktop-linux", engine_id: "engine-a" }
const POLICY = `sha256:${"e".repeat(64)}`
const ATTEMPT = `pi-${"f".repeat(32)}`
const LEAF = [".local", "state", "goppi", "authorizations"]
const homes = new Set<string>()
const workers = new Set<ChildProcess>()
// The store's ownership and mode checks are POSIX.
const describePosix = process.platform === "win32" ? describe.skip : describe

afterEach(async () => {
  for (const worker of workers) if (worker.exitCode === null) worker.kill("SIGKILL")
  workers.clear()
  for (const home of homes) await rm(home, { recursive: true, force: true })
  homes.clear()
})

async function newHome(): Promise<string> {
  const home = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-host-auth-"))
  homes.add(home)
  return home
}

function openStore(
  home: string,
  overrides: Partial<TaskWorldHostAuthorizationObservation> = {},
): ReturnType<typeof openTaskWorldHostAuthorizationStore> {
  return openTaskWorldHostAuthorizationStore({
    platform: "linux",
    account: () => ({ uid: EUID, homedir: home }),
    hostIdentity: "host-a",
    now: () => new Date("2026-11-18T00:00:00.000Z"),
    ...overrides,
  })
}

function grant(
  hex: string,
  overrides: Partial<TaskWorldHostAuthorizationRequest> = {},
): TaskWorldHostAuthorizationRequest {
  return {
    daemon: DAEMON,
    authorizationId: `grant-${hex.repeat(32)}`,
    grantDigest: `sha256:${hex.repeat(64)}`,
    policyDigest: POLICY,
    attemptId: ATTEMPT,
    ...overrides,
  }
}

const leaf = (home: string) => join(home, ...LEAF)
const keyFile = (home: string) => join(leaf(home), "key", "host-binding.key")
const unknown = (cause: string, location?: string) => ({
  state: "authorization_state_unknown",
  cause,
  ...(location === undefined ? {} : { location }),
})
/** The publication temporary a process that died mid-write leaves beside `target`. */
const crashTemporary = (target: string) =>
  join(dirname(target), `.${basename(target)}.${UNALLOCATABLE_PID}.${randomUUID()}.tmp`)
/**
 * The temporary of a publication another process is still making beside `target`: its PID names a
 * live process (this one) that the private file owner here never registered, so every scan beside
 * it waits for that writer, as for any other process, until its pass budget runs out.
 */
const inFlightTemporary = (target: string) =>
  join(dirname(target), `.${basename(target)}.${process.pid}.${randomUUID()}.tmp`)

/** Creates the host-state directories down to `directory` (leaf-relative), each mode 0700. */
async function privateHostDirectory(home: string, directory: string): Promise<string> {
  const path = join(leaf(home), directory)
  await mkdir(path, { recursive: true, mode: 0o700 })
  for (let at = path; at !== home; at = dirname(at)) await chmod(at, 0o700)
  return path
}

/**
 * A fake monotonic clock for the store's wait on another publication: each sleep advances it by
 * `step` and runs `onSleep` first, so a test decides when that publication finishes.
 */
function settleClock(step: number, onSleep: (sleeps: number) => Promise<void> = async () => {}) {
  let now = 0
  const sleeps: number[] = []
  return {
    sleeps,
    publicationSettle: {
      monotonicNow: () => now,
      sleep: async (ms: number) => {
        sleeps.push(ms)
        await onSleep(sleeps.length)
        now += step
      },
    },
  }
}

async function recordPaths(home: string): Promise<string[]> {
  const records = join(leaf(home), "records")
  const paths: string[] = []
  for (const bucket of await readdir(records))
    for (const key of await readdir(join(records, bucket)))
      for (const name of await readdir(join(records, bucket, key)))
        paths.push(join(records, bucket, key, name))
  return paths.sort()
}

/** Where the store keeps one key's record, from the contract's key derivation. */
function recordFile(home: string, request: TaskWorldHostAuthorizationRequest, slot: 0 | 1): string {
  const keys = taskWorldHostAuthorizationKeys({
    authorization_id: request.authorizationId,
    grant_digest: request.grantDigest,
    policy_digest: request.policyDigest,
    attempt_id: request.attemptId,
  })
  const hex = keys[slot].key_digest.slice("sha256:".length)
  return join(leaf(home), "records", hex.slice(0, 2), hex, "record.json")
}

function message(worker: ChildProcess, type: string): Promise<TaskWorldHostAuthorizationResult> {
  return new Promise((resolve, reject) => {
    const onExit = (code: number | null, signal: string | null) =>
      reject(new Error(`worker exited (${code ?? signal}) before ${type}`))
    worker.on("message", (value: { type: string; result: TaskWorldHostAuthorizationResult }) => {
      if (value.type !== type) return
      worker.off("exit", onExit)
      resolve(value.result)
    })
    worker.once("exit", onExit)
  })
}

function exited(worker: ChildProcess): Promise<string | null> {
  return new Promise((resolve) => {
    if (worker.exitCode !== null || worker.signalCode !== null) resolve(worker.signalCode)
    else worker.once("exit", (_code, signal) => resolve(signal))
  })
}

function spawnWorker(
  home: string,
  mode: "run" | "crash_after_first",
  request: TaskWorldHostAuthorizationRequest,
): ChildProcess {
  const worker = fork(WORKER, [home, mode, JSON.stringify(request)], {
    execArgv: ["--import", "tsx"],
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  })
  workers.add(worker)
  return worker
}

/** Starts every acquirer, waits until all are ready, then releases them together. */
async function race(
  home: string,
  requests: readonly TaskWorldHostAuthorizationRequest[],
): Promise<TaskWorldHostAuthorizationResult[]> {
  const started = requests.map((request) => spawnWorker(home, "run", request))
  await Promise.all(started.map((worker) => message(worker, "ready")))
  const results = started.map((worker) => message(worker, "result"))
  for (const worker of started) worker.send({ type: "go" })
  return Promise.all(results)
}

describePosix("task-world host authorization store", () => {
  it("acquires both records once and never authorizes the same grant again", async () => {
    const home = await newHome()
    const store = openStore(home)
    const acquired = await store.acquire(grant("a"))
    expect(acquired).toMatchObject({ state: "acquired" })

    expect((await lstat(leaf(home))).mode & 0o777).toBe(0o700)
    const keyPath = keyFile(home)
    expect((await lstat(keyPath)).mode & 0o777).toBe(0o600)
    const key = (await readFile(keyPath, "utf8")).trim()
    expect(key).toMatch(/^[a-f0-9]{64}$/u)
    const paths = await recordPaths(home)
    expect(paths).toHaveLength(2)
    const before = await Promise.all(
      paths.map(async (path) => ({
        bytes: await readFile(path, "utf8"),
        ino: (await lstat(path)).ino,
        mode: (await lstat(path)).mode & 0o777,
      })),
    )
    for (const record of before) {
      expect(record.mode).toBe(0o600)
      expect(record.bytes).not.toContain(key)
    }

    expect(await store.acquire(grant("a"))).toEqual({ state: "already_consumed" })
    expect(await openStore(home).inspect(grant("a"))).toEqual({ state: "already_consumed" })
    const after = await Promise.all(
      paths.map(async (path) => ({
        bytes: await readFile(path, "utf8"),
        ino: (await lstat(path)).ino,
        mode: (await lstat(path)).mode & 0o777,
      })),
    )
    expect(after).toEqual(before)
  })

  it("inspects without creating host state", async () => {
    const home = await newHome()
    expect(await openStore(home).inspect(grant("a"))).toEqual({ state: "not_consumed" })
    expect(await readdir(home)).toEqual([])
    await openStore(home).acquire(grant("a"))
    expect(
      await openStore(home).inspect(grant("b", { policyDigest: `sha256:${"d".repeat(64)}` })),
    ).toEqual({ state: "not_consumed" })
    expect(await recordPaths(home)).toHaveLength(2)
  })

  it("refuses another grant for the same policy attempt and a reused grant ID for another policy", async () => {
    const home = await newHome()
    const store = openStore(home)
    expect(await store.acquire(grant("a"))).toMatchObject({ state: "acquired" })
    expect(await store.acquire(grant("b"))).toEqual(unknown("record_conflict"))
    expect(await store.acquire(grant("a", { policyDigest: `sha256:${"d".repeat(64)}` }))).toEqual(
      unknown("record_conflict"),
    )
    expect(await store.acquire(grant("a", { grantDigest: `sha256:${"9".repeat(64)}` }))).toEqual(
      unknown("record_conflict"),
    )
    expect(await store.inspect(grant("a"))).toMatchObject({ state: "already_consumed" })
  })

  it("lets one of several processes acquire a policy attempt that copied projects share", async () => {
    const home = await newHome()
    const results = await race(
      home,
      ["a", "b", "c", "d"].map((hex) => grant(hex)),
    )
    expect(results.filter(({ state }) => state === "acquired")).toHaveLength(1)
    for (const result of results.filter(({ state }) => state !== "acquired"))
      expect(result).toEqual(unknown("record_conflict"))
  }, 60_000)

  it("lets one of several processes acquire one grant", async () => {
    const home = await newHome()
    const results = await race(home, [grant("a"), grant("a"), grant("a")])
    expect(results.filter(({ state }) => state === "acquired")).toHaveLength(1)
    for (const result of results.filter(({ state }) => state !== "acquired"))
      expect([{ state: "already_consumed" }, unknown("record_partial")]).toContainEqual(result)
  }, 60_000)

  it("leaves a grant consumed and refused after a crash between its two records", async () => {
    const home = await newHome()
    const worker = spawnWorker(home, "crash_after_first", grant("a"))
    await message(worker, "ready")
    worker.send({ type: "go" })
    expect(await exited(worker)).toBe("SIGKILL")
    expect(await recordPaths(home)).toHaveLength(1)

    const store = openStore(home)
    for (let attempt = 0; attempt < 2; attempt += 1)
      expect(await store.acquire(grant("a"))).toEqual(unknown("record_partial"))
    expect(await store.inspect(grant("a"))).toEqual(unknown("record_partial"))
    expect(await recordPaths(home)).toHaveLength(1)
  }, 60_000)

  it.each([
    ["damaged JSON", (path: string) => writeFile(path, "{\n")],
    ["another schema", (path: string) => writeFile(path, '{"schema":"other"}\n')],
    ["an oversized record", (path: string) => writeFile(path, `${" ".repeat(12_000)}\n`)],
    ["a record readable by others", (path: string) => chmod(path, 0o644)],
    [
      "a symbolic link",
      async (path: string, home: string) => {
        const moved = join(home, "moved.json")
        await rename(path, moved)
        await symlink(moved, path)
      },
    ],
  ])("refuses %s as unknown state, never as a fresh authorization", async (_name, damage) => {
    const home = await newHome()
    const store = openStore(home)
    await store.acquire(grant("a"))
    const [first] = await recordPaths(home)
    await damage(first as string, home)
    expect(await store.acquire(grant("a"))).toEqual(unknown("record_invalid"))
    expect(await store.inspect(grant("a"))).toEqual(unknown("record_invalid"))
  })

  it("refuses unsafe host state from the account home downward", async () => {
    const linked = await newHome()
    await mkdir(join(linked, "elsewhere"), { mode: 0o700 })
    await symlink(join(linked, "elsewhere"), join(linked, ".local"))
    expect(await openStore(linked).acquire(grant("a"))).toEqual(
      unknown("host_state_unsafe", ".local"),
    )
    expect(await readdir(join(linked, "elsewhere"))).toEqual([])

    const shared = await newHome()
    await mkdir(join(shared, ".local"), { mode: 0o700 })
    // Ubuntu's default umask 002 leaves a ~/.local like this.
    await chmod(join(shared, ".local"), 0o775)
    expect(await openStore(shared).acquire(grant("a"))).toEqual(
      unknown("host_state_unsafe", ".local"),
    )
    // A readable but not writable ancestor is the usual Linux ~/.local and is accepted.
    await chmod(join(shared, ".local"), 0o755)
    expect(await openStore(shared).acquire(grant("a"))).toMatchObject({ state: "acquired" })
    await chmod(leaf(shared), 0o770)
    const leafUnsafe = unknown("host_state_unsafe", LEAF.join("/"))
    expect(await openStore(shared).acquire(grant("a"))).toEqual(leafUnsafe)
    expect(await openStore(shared).inspect(grant("a"))).toEqual(leafUnsafe)

    const home = await newHome()
    await chmod(home, 0o770)
    expect(await openStore(home).acquire(grant("a"))).toEqual(unknown("host_state_unsafe", "."))
  })

  it.skipIf(EUID === 0)("refuses an account home another user owns", async () => {
    // The file system root is owned by root; the walk refuses before creating anything.
    expect(await openStore("/").acquire(grant("a"))).toEqual(unknown("host_state_unsafe", "."))
    expect(await openStore("/").inspect(grant("a"))).toEqual(unknown("host_state_unsafe", "."))
  })

  it("never mints a replacement key while records survive", async () => {
    const home = await newHome()
    await openStore(home).acquire(grant("a"))
    const keyPath = keyFile(home)
    const keyUnavailable = unknown(
      "key_unavailable",
      [...LEAF, "key", "host-binding.key"].join("/"),
    )
    await unlink(keyPath)
    expect(
      await openStore(home).acquire(grant("b", { policyDigest: `sha256:${"d".repeat(64)}` })),
    ).toEqual(keyUnavailable)
    expect(await openStore(home).inspect(grant("a"))).toEqual(keyUnavailable)
    await expect(lstat(keyPath)).rejects.toMatchObject({ code: "ENOENT" })

    for (const damage of [
      (path: string) => writeFile(path, "ab\n"),
      (path: string) => chmod(path, 0o644),
    ]) {
      const damaged = await newHome()
      await openStore(damaged).acquire(grant("a"))
      const damagedKey = keyFile(damaged)
      await damage(damagedKey)
      const before = await readFile(damagedKey)
      expect(await openStore(damaged).acquire(grant("a"))).toEqual(keyUnavailable)
      expect(await readFile(damagedKey)).toEqual(before)
    }
  })

  it("refuses records observed under another operator UID, host or Docker daemon", async () => {
    const home = await newHome()
    await openStore(home).acquire(grant("a"))
    expect(
      await openStore(home).acquire(grant("a", { daemon: { ...DAEMON, engine_id: "engine-b" } })),
    ).toEqual(unknown("host_binding_mismatch"))
    expect(await openStore(home, { hostIdentity: "renamed" }).acquire(grant("a"))).toEqual(
      unknown("host_binding_mismatch"),
    )
    expect(
      await openStore(home, { account: () => ({ uid: EUID + 1, homedir: home }) }).acquire(
        grant("a"),
      ),
    ).toEqual(unknown("host_binding_mismatch"))
  })

  it("refuses records copied from another account's host state under its host key", async () => {
    const source = await newHome()
    await openStore(source).acquire(grant("a"))
    const target = await newHome()
    await openStore(target).acquire(grant("c", { policyDigest: `sha256:${"d".repeat(64)}` }))
    for (const path of await recordPaths(source)) {
      const copy = join(leaf(target), relative(leaf(source), path))
      await mkdir(dirname(copy), { recursive: true, mode: 0o700 })
      await writeFile(copy, await readFile(path), { flag: "wx", mode: 0o600 })
    }
    expect(await openStore(target).acquire(grant("a"))).toEqual(unknown("record_invalid"))
  })

  it("derives the root from the OS account record, not HOME or XDG_STATE_HOME", () => {
    const before = resolveTaskWorldHostAuthorizationRoot()
    const saved = { HOME: process.env["HOME"], XDG_STATE_HOME: process.env["XDG_STATE_HOME"] }
    let during: ReturnType<typeof resolveTaskWorldHostAuthorizationRoot>
    try {
      process.env["HOME"] = join(HOST_TEMPORARY_ROOT, "goppi-fake-home")
      process.env["XDG_STATE_HOME"] = join(HOST_TEMPORARY_ROOT, "goppi-fake-state")
      // A $HOME-reading derivation would now see the fake home.
      expect(homedir()).toBe(process.env["HOME"])
      during = resolveTaskWorldHostAuthorizationRoot()
    } finally {
      for (const [name, value] of Object.entries(saved))
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
    }
    expect(during).toEqual(before)
    const account = userInfo()
    expect(before).toEqual({
      state: "supported",
      operator_uid: account.uid,
      account_home: account.homedir,
      segments:
        process.platform === "darwin"
          ? ["Library", "Application Support", "Goppi", "authorizations"]
          : LEAF,
      path: join(
        account.homedir,
        ...(process.platform === "darwin"
          ? ["Library", "Application Support", "Goppi", "authorizations"]
          : LEAF),
      ),
    })
  })

  it("refuses an unsupported platform or host name without touching the account home", async () => {
    const home = await newHome()
    for (const overrides of [
      { platform: "win32" as const },
      { hostIdentity: "" },
      { hostIdentity: "h".repeat(256) },
    ]) {
      const store = openStore(home, overrides)
      expect(await store.acquire(grant("a"))).toEqual({ state: "unsupported_host" })
      expect(await store.inspect(grant("a"))).toEqual({ state: "unsupported_host" })
    }
    expect(await readdir(home)).toEqual([])
    await expect(
      openStore(home).acquire(grant("a", { authorizationId: "grant-x" })),
    ).rejects.toThrow("TASK_WORLD_HOST_AUTHORIZATION_REQUEST_INVALID")
  })

  it("lets processes acquiring unrelated grants on a fresh host share one minted key", async () => {
    const home = await newHome()
    const results = await race(
      home,
      ["1", "2", "3", "4", "5", "6"].map((hex) =>
        grant(hex, { attemptId: `pi-${hex.repeat(32)}` }),
      ),
    )
    expect(results.map(({ state }) => state)).toEqual(Array(6).fill("acquired"))
    expect(await readdir(dirname(keyFile(home)))).toEqual(["host-binding.key"])
  }, 60_000)

  it("waits out a first key publication slower than one scan and acquires under that key", async () => {
    const home = await newHome()
    await privateHostDirectory(home, "key")
    // Another process's first key, fsynced but not yet linked when this acquisition starts.
    const minted = `${"7".repeat(64)}\n`
    const temporary = inFlightTemporary(keyFile(home))
    await writeFile(temporary, minted, { mode: 0o600 })
    const clock = settleClock(1, async (sleeps) => {
      if (sleeps !== 1) return
      await link(temporary, keyFile(home))
      await unlink(temporary)
    })
    const store = openStore(home, { publicationSettle: clock.publicationSettle })
    expect(await store.acquire(grant("a"))).toMatchObject({ state: "acquired" })
    // Its read ran out of scan passes before the writer finished, and was read again, not judged.
    expect(clock.sleeps.length).toBeGreaterThan(0)
    expect(await readdir(dirname(keyFile(home)))).toEqual(["host-binding.key"])
    expect(await readFile(keyFile(home), "utf8")).toBe(minted)
    // Both records are sealed under that one key: a store reading it judges them consumed.
    expect(await openStore(home).inspect(grant("a"))).toEqual({ state: "already_consumed" })
  })

  it("names a key publication that never settles unsettled, never residue, and mints nothing", async () => {
    const home = await newHome()
    await privateHostDirectory(home, "key")
    const temporary = inFlightTemporary(keyFile(home))
    await writeFile(temporary, "", { mode: 0o600 })
    const clock = settleClock(2_500)
    const store = openStore(home, { publicationSettle: clock.publicationSettle })
    const unsettled = unknown("publication_unsettled", [...LEAF, "key"].join("/"))
    expect(await store.acquire(grant("a"))).toEqual(unsettled)
    expect(await store.sealGrantBinding(GRANT_BODY)).toEqual(unsettled)
    // Each call reads again with doubling backoff until its 10-second bound, then answers.
    expect(clock.sleeps).toEqual([10, 20, 40, 80, 10, 20, 40, 80])
    expect(await readdir(dirname(keyFile(home)))).toEqual([basename(temporary)])
    await expect(lstat(join(leaf(home), "records"))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("names a record publication that never settles unsettled, never residue", async () => {
    const home = await newHome()
    const store = openStore(home)
    await store.acquire(grant("c", { attemptId: `pi-${"c".repeat(32)}` }))
    const request = grant("a")
    const policyKey = taskWorldHostPolicyAttemptKey({
      policy_digest: request.policyDigest,
      attempt_id: request.attemptId,
    }).key_digest.slice("sha256:".length)
    const directory = await privateHostDirectory(
      home,
      join("records", policyKey.slice(0, 2), policyKey),
    )
    const temporary = inFlightTemporary(join(directory, "record.json"))
    await writeFile(temporary, "", { mode: 0o600 })
    const waiting = openStore(home, { publicationSettle: settleClock(5_000).publicationSettle })
    const unsettled = unknown("publication_unsettled", relative(home, directory))
    expect(await waiting.inspect(request)).toEqual(unsettled)
    expect(await waiting.inspectPolicyAttempt(request)).toEqual(unsettled)
    expect(await waiting.acquire(request)).toEqual(unsettled)
    expect(await readdir(directory)).toEqual([basename(temporary)])
  })

  it("waits out a two-link record publication slower than one scan and sees already_consumed or record_partial", async () => {
    // Complete pair: slot 0 is already linked to record.json, live writer has not unlinked yet.
    const home = await newHome()
    const request = grant("a")
    await openStore(home).acquire(request)
    const first = recordFile(home, request, 0)
    const beforeIno = (await lstat(first)).ino
    const beforeBytes = await readFile(first, "utf8")
    const temporary = inFlightTemporary(first)
    await link(first, temporary)
    const clock = settleClock(1, async (sleeps) => {
      if (sleeps === 1) await unlink(temporary)
    })
    const waiting = openStore(home, { publicationSettle: clock.publicationSettle })
    expect(await waiting.acquire(request)).toEqual({ state: "already_consumed" })
    expect(clock.sleeps.length).toBeGreaterThan(0)
    expect((await lstat(first)).nlink).toBe(1)
    expect((await lstat(first)).ino).toBe(beforeIno)
    expect(await readFile(first, "utf8")).toBe(beforeBytes)

    // Complete pair with slot 1 held at two links: inspect and acquire both see already_consumed.
    const second = recordFile(home, request, 1)
    const secondTemporary = inFlightTemporary(second)
    await link(second, secondTemporary)
    const secondClock = settleClock(1, async (sleeps) => {
      if (sleeps === 1) await unlink(secondTemporary)
    })
    const secondWaiting = openStore(home, { publicationSettle: secondClock.publicationSettle })
    expect(await secondWaiting.inspect(request)).toEqual({ state: "already_consumed" })
    expect(secondClock.sleeps.length).toBeGreaterThan(0)
    expect(await openStore(home).acquire(request)).toEqual({ state: "already_consumed" })

    // Partial pair: slot 0 is at two links and slot 1 does not exist yet. Waiting out slot 0
    // observes record_partial and never writes slot 1 or authorizes again.
    const partialHome = await newHome()
    await openStore(partialHome).acquire(request)
    const partialFirst = recordFile(partialHome, request, 0)
    await unlink(recordFile(partialHome, request, 1))
    const partialTemporary = inFlightTemporary(partialFirst)
    await link(partialFirst, partialTemporary)
    const partialClock = settleClock(1, async (sleeps) => {
      if (sleeps === 1) await unlink(partialTemporary)
    })
    const partialWaiting = openStore(partialHome, {
      publicationSettle: partialClock.publicationSettle,
    })
    expect(await partialWaiting.acquire(request)).toEqual(unknown("record_partial"))
    expect(partialClock.sleeps.length).toBeGreaterThan(0)
    expect(await recordPaths(partialHome)).toEqual([partialFirst])
  })

  it("names a two-link record publication that never settles unsettled, never residue or invalid, and never double-acquires", async () => {
    const home = await newHome()
    const request = grant("a")
    await openStore(home).acquire(request)
    const policyKey = taskWorldHostPolicyAttemptKey({
      policy_digest: request.policyDigest,
      attempt_id: request.attemptId,
    }).key_digest
    const keys = taskWorldHostAuthorizationKeys({
      authorization_id: request.authorizationId,
      grant_digest: request.grantDigest,
      policy_digest: request.policyDigest,
      attempt_id: request.attemptId,
    })
    const policySlot = keys[0].key_digest === policyKey ? 0 : 1
    const policyRecord = recordFile(home, request, policySlot)
    const temporary = inFlightTemporary(policyRecord)
    await link(policyRecord, temporary)

    const waiting = openStore(home, { publicationSettle: settleClock(5_000).publicationSettle })
    const unsettled = unknown("publication_unsettled", relative(home, dirname(policyRecord)))
    expect(await waiting.inspect(request)).toEqual(unsettled)
    expect(await waiting.inspectPolicyAttempt(request)).toEqual(unsettled)
    expect(await waiting.acquire(request)).toEqual(unsettled)
    expect((await lstat(temporary)).nlink).toBe(2)

    // Even when only slot 0 exists (slot 1 absent), an unsettled two-link slot 0 never falls
    // through to not_consumed or acquired and never writes slot 1.
    const partialHome = await newHome()
    await openStore(partialHome).acquire(request)
    const partialFirst = recordFile(partialHome, request, 0)
    await unlink(recordFile(partialHome, request, 1))
    const partialTemporary = inFlightTemporary(partialFirst)
    await link(partialFirst, partialTemporary)
    const partialWaiting = openStore(partialHome, {
      publicationSettle: settleClock(5_000).publicationSettle,
    })
    const partialUnsettled = unknown(
      "publication_unsettled",
      relative(partialHome, dirname(partialFirst)),
    )
    expect(await partialWaiting.inspect(request)).toEqual(partialUnsettled)
    expect(await partialWaiting.acquire(request)).toEqual(partialUnsettled)
    expect((await recordPaths(partialHome)).sort()).toEqual([partialFirst, partialTemporary].sort())
  })

  it("waits out a two-link host key publication slower than one scan and names one that never settles unsettled", async () => {
    const home = await newHome()
    await openStore(home).sealGrantBinding(GRANT_BODY)
    const keyPath = keyFile(home)
    const minted = await readFile(keyPath, "utf8")
    const temporary = inFlightTemporary(keyPath)
    await link(keyPath, temporary)
    const clock = settleClock(1, async (sleeps) => {
      if (sleeps === 1) await unlink(temporary)
    })
    expect(
      await openStore(home, { publicationSettle: clock.publicationSettle }).acquire(grant("a")),
    ).toMatchObject({ state: "acquired" })
    expect(clock.sleeps.length).toBeGreaterThan(0)
    expect(await readFile(keyPath, "utf8")).toBe(minted)

    const stuckTemporary = inFlightTemporary(keyPath)
    await link(keyPath, stuckTemporary)
    const waiting = openStore(home, { publicationSettle: settleClock(5_000).publicationSettle })
    const unsettled = unknown("publication_unsettled", [...LEAF, "key"].join("/"))
    expect(await waiting.inspect(grant("a"))).toEqual(unsettled)
    expect(await waiting.sealGrantBinding(GRANT_BODY)).toEqual(unsettled)
    expect((await lstat(stuckTemporary)).nlink).toBe(2)
  })

  it("still refuses a live temporary linked elsewhere as residue and an extra hard link on a record as invalid", async () => {
    const home = await newHome()
    const request = grant("a")
    await openStore(home).acquire(request)
    const first = recordFile(home, request, 0)
    const temporary = inFlightTemporary(first)
    await writeFile(temporary, "elsewhere", { mode: 0o600 })
    const elsewhere = join(dirname(first), "elsewhere")
    await link(temporary, elsewhere)
    const waiting = openStore(home, { publicationSettle: settleClock(5_000).publicationSettle })
    const residue = unknown("publication_residue", relative(home, dirname(first)))
    expect(await waiting.inspect(request)).toEqual(residue)
    expect(await waiting.acquire(request)).toEqual(residue)
    await unlink(temporary)
    await unlink(elsewhere)

    // A second hard link on record.json with no matching publication temporary stays record_invalid.
    const extraLink = join(dirname(first), "extra-link")
    await link(first, extraLink)
    expect(await waiting.inspect(request)).toEqual(unknown("record_invalid"))
    expect(await waiting.acquire(request)).toEqual(unknown("record_invalid"))
  })

  it("waits out a peer's two-link second slot during acquire without double-acquiring or returning record_invalid", async () => {
    const requestA = grant("a")
    const policyKey = taskWorldHostPolicyAttemptKey({
      policy_digest: requestA.policyDigest,
      attempt_id: requestA.attemptId,
    }).key_digest
    // Pick a competing grant on the same policy attempt whose slot 0 is authorization_id so slot 1
    // is the shared policy_attempt record.
    let requestB: TaskWorldHostAuthorizationRequest | undefined
    for (let index = 0; requestB === undefined && index < 256; index += 1) {
      const hex = index.toString(16).padStart(2, "0")
      const candidate = grant("b", {
        authorizationId: `grant-${hex.repeat(16)}`,
        grantDigest: `sha256:${hex.repeat(32)}`,
      })
      const keys = taskWorldHostAuthorizationKeys({
        authorization_id: candidate.authorizationId,
        grant_digest: candidate.grantDigest,
        policy_digest: candidate.policyDigest,
        attempt_id: candidate.attemptId,
      })
      if (keys[1].key_digest === policyKey) requestB = candidate
    }
    if (requestB === undefined) throw new Error("no competing grant with policy_attempt at slot 1")

    // Case 1: peer wins the shared slot 1 and unlinks after our first scan exhausts -> record_conflict.
    const settledHome = await newHome()
    await openStore(settledHome).sealGrantBinding(GRANT_BODY)
    let temporary: string | undefined
    const settledClock = settleClock(1, async (sleeps) => {
      if (sleeps === 1 && temporary !== undefined) await unlink(temporary)
    })
    const settledStore = openStore(settledHome, {
      publicationSettle: settledClock.publicationSettle,
      afterFirstRecord: async () => {
        expect(await openStore(settledHome).acquire(requestA)).toMatchObject({ state: "acquired" })
        const shared = recordFile(settledHome, requestB, 1)
        temporary = inFlightTemporary(shared)
        await link(shared, temporary)
      },
    })
    expect(await settledStore.acquire(requestB)).toEqual(unknown("record_conflict"))
    expect(settledClock.sleeps.length).toBeGreaterThan(0)
    expect(await openStore(settledHome).inspect(requestA)).toEqual({ state: "already_consumed" })

    // Case 2: peer wins the shared slot 1 and never unlinks within the retry bound -> publication_unsettled.
    const stuckHome = await newHome()
    await openStore(stuckHome).sealGrantBinding(GRANT_BODY)
    let stuckDirectory: string | undefined
    const stuckStore = openStore(stuckHome, {
      publicationSettle: settleClock(5_000).publicationSettle,
      afterFirstRecord: async () => {
        expect(await openStore(stuckHome).acquire(requestA)).toMatchObject({ state: "acquired" })
        const shared = recordFile(stuckHome, requestB, 1)
        stuckDirectory = dirname(shared)
        await link(shared, inFlightTemporary(shared))
      },
    })
    expect(await stuckStore.acquire(requestB)).toEqual(
      unknown("publication_unsettled", relative(stuckHome, stuckDirectory as string)),
    )
  })

  it("keeps a record whose binding fields are at their schema maximum readable", async () => {
    const home = await newHome()
    const store = openStore(home, { hostIdentity: "\u0001".repeat(255) })
    const request = grant("a", {
      daemon: { context_name: "\u0001".repeat(512), engine_id: "\u0001".repeat(1024) },
    })
    expect(await store.acquire(request)).toMatchObject({ state: "acquired" })
    expect(await store.acquire(request)).toEqual({ state: "already_consumed" })
  })

  it("confines crash residue to the record or key it was writing", async () => {
    const home = await newHome()
    const store = openStore(home)
    const first = grant("a")
    await store.acquire(first)
    // Residue named for other targets, beside this grant's records and the key.
    const firstRecord = recordFile(home, first, 0)
    for (const directory of [
      leaf(home),
      join(leaf(home), "records"),
      dirname(dirname(firstRecord)),
    ])
      await writeFile(crashTemporary(join(directory, "deadbeef.json")), "x", { mode: 0o600 })
    expect(await store.inspect(first)).toEqual({ state: "already_consumed" })
    // Another grant with a record in that fan-out directory still acquires.
    const bucket = dirname(dirname(firstRecord))
    let neighbour: TaskWorldHostAuthorizationRequest | undefined
    for (let index = 0; neighbour === undefined && index < 100_000; index += 1) {
      const id = index.toString(16).padStart(32, "0")
      const candidate = grant("b", {
        authorizationId: `grant-${id}`,
        grantDigest: `sha256:${id}${id}`,
        attemptId: `pi-${id}`,
      })
      if (
        [0, 1].some(
          (slot) => dirname(dirname(recordFile(home, candidate, slot as 0 | 1))) === bucket,
        )
      )
        neighbour = candidate
    }
    if (neighbour === undefined) throw new Error("no neighbouring grant found")
    expect(await store.acquire(neighbour)).toMatchObject({ state: "acquired" })
  })

  it("reads past a record's own crash residue, and the acquisition that publishes there removes it", async () => {
    const home = await newHome()
    const store = openStore(home)
    const request = grant("a")
    const target = recordFile(home, request, 0)
    await store.acquire(grant("c", { attemptId: `pi-${"c".repeat(32)}` }))
    await mkdir(dirname(target), { recursive: true, mode: 0o700 })
    // Died before its link: one link and no final record, so nothing was acquired.
    const temporary = crashTemporary(target)
    await writeFile(temporary, "x", { mode: 0o600 })
    expect(await store.inspect(request)).toEqual({ state: "not_consumed" })
    expect(await readdir(dirname(target))).toEqual([basename(temporary)])
    expect(await store.acquire(request)).toMatchObject({ state: "acquired" })
    expect(await readdir(dirname(target))).toEqual([basename(target)])

    // Died between link and unlink: a second name for a final record, still consumed.
    for (const slot of [0, 1] as const) {
      const record = recordFile(home, request, slot)
      const second = crashTemporary(record)
      await link(record, second)
      expect(await store.inspect(request)).toEqual({ state: "already_consumed" })
      expect(await store.acquire(request)).toEqual({ state: "already_consumed" })
      expect((await lstat(second)).nlink).toBe(2)
      await unlink(second)
    }
  })

  it("never authorizes over a first record whose pair died before its link", async () => {
    const home = await newHome()
    const store = openStore(home)
    const request = grant("a")
    await store.acquire(request)
    const second = recordFile(home, request, 1)
    await unlink(second)
    const temporary = crashTemporary(second)
    await writeFile(temporary, "x", { mode: 0o600 })
    const partial = unknown("record_partial")
    expect(await store.inspect(request)).toEqual(partial)
    expect(await store.acquire(request)).toEqual(partial)
    expect(await readdir(dirname(second))).toEqual([basename(temporary)])
    // With the temporary gone the pair is still one record short, never a fresh acquisition.
    await unlink(temporary)
    expect(await store.inspect(request)).toEqual(partial)
    expect(await store.acquire(request)).toEqual(partial)
  })

  it("reads a record past a dead writer's one-link temporary beside it", async () => {
    const home = await newHome()
    const store = openStore(home)
    const request = grant("a")
    await store.acquire(request)
    const record = recordFile(home, request, 0)
    // A losing acquisition whose link met this record, killed before its unlink.
    const temporary = crashTemporary(record)
    await writeFile(temporary, "x", { mode: 0o600 })
    expect(await store.inspect(request)).toEqual({ state: "already_consumed" })
    expect(await store.acquire(request)).toEqual({ state: "already_consumed" })
    expect((await readdir(dirname(record))).sort()).toEqual(
      [basename(record), basename(temporary)].sort(),
    )
  })

  it("still reports residue that is neither crash shape beside a record", async () => {
    const home = await newHome()
    const store = openStore(home)
    const request = grant("a")
    await store.acquire(request)
    const record = recordFile(home, request, 0)
    // Others may read it, so no private writer left it.
    const temporary = crashTemporary(record)
    await writeFile(temporary, "x", { mode: 0o600 })
    await chmod(temporary, 0o644)
    const residue = unknown("publication_residue", relative(home, dirname(record)))
    expect(await store.inspect(request)).toEqual(residue)
    expect(await store.acquire(request)).toEqual(residue)
    expect((await readdir(dirname(record))).sort()).toEqual(
      [basename(record), basename(temporary)].sort(),
    )
  })

  it("names a damaged record beside a dead writer's temporary invalid, not residue", async () => {
    const home = await newHome()
    const store = openStore(home)
    const request = grant("a")
    await store.acquire(request)
    const record = recordFile(home, request, 0)
    await writeFile(crashTemporary(record), "x", { mode: 0o600 })
    await chmod(record, 0o644)
    expect(await store.inspect(request)).toEqual(unknown("record_invalid"))
  })

  it("mints the host key past a dead minter's temporary that never linked", async () => {
    const home = await newHome()
    await mkdir(dirname(keyFile(home)), { recursive: true, mode: 0o700 })
    for (const segment of [".local", ".local/state", ".local/state/goppi"])
      await chmod(join(home, segment), 0o700)
    const temporary = crashTemporary(keyFile(home))
    await writeFile(temporary, "", { mode: 0o600 })
    expect(await openStore(home).inspect(grant("a"))).toEqual({ state: "not_consumed" })
    expect(await readdir(dirname(keyFile(home)))).toEqual([basename(temporary)])
    expect(await openStore(home).acquire(grant("a"))).toMatchObject({ state: "acquired" })
    expect(await readdir(dirname(keyFile(home)))).toEqual([basename(keyFile(home))])
  })

  it("reads the host key past a dead minter's one-link temporary beside it", async () => {
    const home = await newHome()
    const store = openStore(home)
    await store.acquire(grant("a"))
    // A minter whose link met this key, killed before its unlink.
    const temporary = crashTemporary(keyFile(home))
    await writeFile(temporary, "", { mode: 0o600 })
    const other = grant("c", { attemptId: `pi-${"c".repeat(32)}` })
    expect(await store.acquire(other)).toMatchObject({ state: "acquired" })
    expect((await readdir(dirname(keyFile(home)))).sort()).toEqual(
      [basename(keyFile(home)), basename(temporary)].sort(),
    )
  })

  it("reports the host key's residue that is neither crash shape instead of minting beside it", async () => {
    const home = await newHome()
    const store = openStore(home)
    await store.acquire(grant("a"))
    const temporary = crashTemporary(keyFile(home))
    await writeFile(temporary, "", { mode: 0o600 })
    await chmod(temporary, 0o644)
    const residue = unknown("publication_residue", [...LEAF, "key"].join("/"))
    expect(await store.acquire(grant("b"))).toEqual(residue)
    expect((await readdir(dirname(keyFile(home)))).sort()).toEqual(
      [basename(keyFile(home)), basename(temporary)].sort(),
    )
  })

  it("names a key directory others can read as unsafe host state, not an unavailable key", async () => {
    const keyDirectory = unknown("host_state_unsafe", [...LEAF, "key"].join("/"))
    const fresh = await newHome()
    await mkdir(dirname(keyFile(fresh)), { recursive: true, mode: 0o700 })
    for (const segment of [".local", ".local/state", ".local/state/goppi", LEAF.join("/")])
      await chmod(join(fresh, segment), 0o700)
    await chmod(dirname(keyFile(fresh)), 0o755)
    expect(await openStore(fresh).acquire(grant("a"))).toEqual(keyDirectory)
    expect(await openStore(fresh).sealGrantBinding(GRANT_BODY)).toEqual(keyDirectory)
    await expect(lstat(keyFile(fresh))).rejects.toMatchObject({ code: "ENOENT" })

    const minted = await newHome()
    await openStore(minted).acquire(grant("a"))
    await chmod(dirname(keyFile(minted)), 0o755)
    expect(await openStore(minted).inspect(grant("a"))).toEqual(keyDirectory)
    expect(await openStore(minted).verifyBinding()).toEqual(keyDirectory)
  })
})

/** A live grant body this store's observation binds; the store seals only such bodies. */
const GRANT_BODY = {
  schema: "goppi.task_world_execution_grant.v2",
  task_id: `task-${"b".repeat(32)}`,
  attempt_id: ATTEMPT,
  policy_digest: POLICY,
  authorization_id: `grant-${"a".repeat(32)}`,
  authorized_by: "operator-declared",
  authorized_at: "2026-11-18T00:00:00.000Z",
  expires_at: "2026-11-18T01:00:00.000Z",
  max_gateway_requests: 4,
  max_reported_cost_usd: 0.25,
  provenance: "operator_declared_unverified",
  accepts_unverified_local_review: true,
  reported_cost_is_not_provider_billing_cap: true,
  host_binding: {
    operator_uid: EUID,
    host_identity: "host-a",
    docker_context_name: DAEMON.context_name,
    docker_engine_id: DAEMON.engine_id,
  },
} as const
const MESSAGE = taskWorldExecutionGrantV2BindingMessage(GRANT_BODY)

describePosix("task-world host binding seal", () => {
  it("observes this account, host and pinned daemon without touching a file", async () => {
    const home = await newHome()
    expect(openStore(home).observeBinding(DAEMON)).toEqual({
      state: "observed",
      binding: {
        operator_uid: EUID,
        host_identity: "host-a",
        docker_context_name: DAEMON.context_name,
        docker_engine_id: DAEMON.engine_id,
      },
    })
    expect(openStore(home, { platform: "win32" }).observeBinding(DAEMON)).toEqual({
      state: "unsupported_host",
    })
    expect(() => openStore(home).observeBinding({ ...DAEMON, engine_id: "a\nb" })).toThrow(
      "TASK_WORLD_HOST_AUTHORIZATION_REQUEST_INVALID",
    )
    expect(await readdir(home)).toEqual([])
  })

  it("verifies only what this account's host key sealed and never mints a key to verify", async () => {
    const home = await newHome()
    const unsealed = await openStore(home).verifyBinding()
    expect(unsealed).toMatchObject({ state: "ready" })
    if (unsealed.state === "ready")
      expect(unsealed.verify(MESSAGE, `hmac-sha256:${"0".repeat(64)}`)).toBe(false)
    expect(await readdir(home)).toEqual([])

    const sealed = await openStore(home).sealGrantBinding(GRANT_BODY)
    expect(sealed).toMatchObject({ state: "sealed" })
    if (sealed.state !== "sealed") return
    expect(await openStore(home).sealGrantBinding(GRANT_BODY)).toEqual(sealed)
    const key = (await readFile(keyFile(home), "utf8")).trim()
    expect(sealed.host_binding_mac).not.toContain(key)
    const verifier = await openStore(home).verifyBinding()
    if (verifier.state !== "ready") throw new Error("verifier unavailable")
    expect(verifier.verify(MESSAGE, sealed.host_binding_mac)).toBe(true)
    expect(verifier.verify(`sha256:${"8".repeat(64)}`, sealed.host_binding_mac)).toBe(false)
    expect(verifier.verify(MESSAGE, "hmac-sha256:short")).toBe(false)

    // Another account's host state seals under its own key.
    const other = await openStore(await newHome()).sealGrantBinding(GRANT_BODY)
    expect(other).toMatchObject({ state: "sealed" })
    if (other.state === "sealed")
      expect(verifier.verify(MESSAGE, other.host_binding_mac)).toBe(false)
  })

  it("seals only a live body that binds this operator and host", async () => {
    const home = await newHome()
    for (const host_binding of [
      { ...GRANT_BODY.host_binding, operator_uid: EUID + 1 },
      { ...GRANT_BODY.host_binding, host_identity: "renamed" },
    ])
      await expect(
        openStore(home).sealGrantBinding({ ...GRANT_BODY, host_binding }),
      ).rejects.toThrow("TASK_WORLD_HOST_BINDING_NOT_OBSERVED")
    expect(await readdir(home)).toEqual([])
    // The bound daemon is the body's own: another daemon is another binding, not a refusal here.
    const sealed = await openStore(home).sealGrantBinding({
      ...GRANT_BODY,
      host_binding: { ...GRANT_BODY.host_binding, docker_engine_id: "engine-b" },
    })
    expect(sealed).toMatchObject({ state: "sealed" })
    expect(await openStore(home, { platform: "win32" }).sealGrantBinding(GRANT_BODY)).toEqual({
      state: "unsupported_host",
    })
  })

  it("refuses to verify under a damaged or missing key while records survive", async () => {
    const home = await newHome()
    await openStore(home).acquire(grant("a"))
    await writeFile(keyFile(home), "ab\n")
    const keyUnavailable = unknown(
      "key_unavailable",
      [...LEAF, "key", "host-binding.key"].join("/"),
    )
    expect(await openStore(home).verifyBinding()).toEqual(keyUnavailable)
    expect(await openStore(home).sealGrantBinding(GRANT_BODY)).toEqual(keyUnavailable)
    await unlink(keyFile(home))
    expect(await openStore(home).verifyBinding()).toEqual(keyUnavailable)
    expect(await openStore(home).sealGrantBinding(GRANT_BODY)).toEqual(keyUnavailable)
  })
})
