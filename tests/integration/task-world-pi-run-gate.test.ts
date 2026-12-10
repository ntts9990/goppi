import { spawn } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import {
  appendFile,
  chmod,
  link,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import { runDockerCli } from "../../src/runtime/docker-cli.js"
import { PiRunCallers } from "./task-world-pi-run-callers.js"
import {
  attachedId,
  bindPiRunGateCallers,
  closePiRunGate,
  createPiRunGate,
  disposePiRunGate,
  piRunDeadline,
  piRunObserverArgs,
  piRunWrapperScript,
  readPiRunLeases,
  waitPiRunLeases,
} from "./task-world-pi-run-gate.js"

const cleanupPaths: string[] = []
const callerRegistries = new WeakMap<Awaited<ReturnType<typeof createPiRunGate>>, PiRunCallers>()
afterEach(async () => {
  for (const path of cleanupPaths.splice(0)) await rm(path, { recursive: true, force: true })
})

async function setup(pausePhase?: "pre_log" | "pre_spawn" | "post_spawn_pre_marker") {
  const root = await mkdtemp(join(tmpdir(), "goppi-pi-gate-test-"))
  const gate = await createPiRunGate()
  const registry = new PiRunCallers(gate.root)
  bindPiRunGateCallers(gate, registry)
  callerRegistries.set(gate, registry)
  cleanupPaths.push(root, gate.root, `${gate.root}.observer-summary.json`)
  const marker = join(root, "docker-called")
  const release = join(root, "release")
  const log = join(root, "calls")
  const hook = join(root, "hook")
  const pauseEntered = join(root, "pause-entered")
  const pauseRelease = join(root, "pause-release")
  const docker = join(root, "fake-docker.mjs")
  await writeFile(
    docker,
    [
      `#!${process.execPath}`,
      'import { existsSync, writeFileSync } from "node:fs"',
      `writeFileSync(${JSON.stringify(marker)}, JSON.stringify(process.argv.slice(2)))`,
      `while (!existsSync(${JSON.stringify(release)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)`,
    ].join("\n"),
    { mode: 0o700 },
  )
  await chmod(docker, 0o700)
  const wrapper = join(root, `wrapper-${gate.epoch}.mjs`)
  await writeFile(
    wrapper,
    piRunWrapperScript(
      gate,
      log,
      hook,
      docker,
      pausePhase === undefined
        ? undefined
        : { phase: pausePhase, enteredPath: pauseEntered, releasePath: pauseRelease },
    ),
    { mode: 0o700 },
  )
  await chmod(wrapper, 0o700)
  return {
    root,
    gate,
    registry,
    marker,
    release,
    log,
    hook,
    docker,
    wrapper,
    pauseEntered,
    pauseRelease,
  }
}

async function callerProof(gate: Awaited<ReturnType<typeof createPiRunGate>>) {
  const registry = callerRegistries.get(gate)
  if (registry === undefined) throw new Error("TEST_CALLER_REGISTRY_MISSING")
  return registry.closeAndSettle(piRunDeadline(10_000))
}

function v1LeaseBytes(
  gate: Awaited<ReturnType<typeof createPiRunGate>>,
  nonce: string,
  argv: readonly unknown[],
  options: Readonly<{ schema?: string; digest?: string; reordered?: boolean }> = {},
): string {
  const base = {
    schema: options.schema ?? "goppi.test_pi_wrapper_lease.v1",
    epoch: gate.epoch,
    nonce,
    argv,
  }
  const digest = createHash("sha256").update(JSON.stringify(base)).digest("hex")
  const header = options.reordered
    ? { nonce, schema: base.schema, epoch: gate.epoch, argv, digest }
    : { ...base, digest: options.digest ?? digest }
  return `${JSON.stringify(header)}\nactive\nterminal\n`
}

async function writeV1Lease(
  gate: Awaited<ReturnType<typeof createPiRunGate>>,
  argv: readonly unknown[],
  options: Readonly<{ schema?: string; digest?: string; reordered?: boolean }> = {},
) {
  const nonce = randomBytes(16).toString("hex")
  const path = join(gate.openPath, `${nonce}.lease`)
  const bytes = v1LeaseBytes(gate, nonce, argv, options)
  await writeFile(path, bytes, { mode: 0o600 })
  return { path, bytes }
}

async function afterFirstLeaseRead(path: string, action: () => Promise<void>) {
  const handle = await open(path)
  const prototype = Object.getPrototypeOf(handle) as typeof handle
  const originalRead = handle.read
  await handle.close()
  return vi.spyOn(prototype, "read").mockImplementationOnce(async function (
    this: Awaited<ReturnType<typeof open>>,
    ...args
  ) {
    const result = await originalRead.apply(this, args)
    await action()
    return result
  })
}

async function afterLeaseStat(path: string, statNumber: number, action: () => Promise<void>) {
  const handle = await open(path)
  const prototype = Object.getPrototypeOf(handle) as typeof handle
  const originalStat = handle.stat
  await handle.close()
  let stats = 0
  return vi.spyOn(prototype, "stat").mockImplementation(async function (
    this: Awaited<ReturnType<typeof open>>,
    ...args
  ) {
    const result = await originalStat.apply(this, args)
    if (++stats === statNumber) await action()
    return result
  })
}

function observerArgv(id = "a".repeat(64)): string[] {
  return [
    "events",
    "--since",
    "2026-11-26T00:00:00.000Z",
    "--until",
    "2026-11-26T00:01:00.000Z",
    "--filter",
    `container=${id}`,
    "--filter",
    "event=create",
    "--filter",
    "event=start",
    "--filter",
    "event=oom",
    "--filter",
    "event=die",
    "--filter",
    "event=destroy",
    "--format",
    "{{json .}}",
  ]
}

function childExit(child: ReturnType<typeof spawn>): Promise<number | null> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(child.exitCode)
  return new Promise((resolve, reject) => {
    child.once("error", reject)
    child.once("exit", (code) => resolve(code))
  })
}

async function waitForFile(path: string): Promise<void> {
  const deadline = performance.now() + 5_000
  while (performance.now() < deadline) {
    try {
      await readFile(path)
      return
    } catch {
      /* Producer has not reached the controlled point. */
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 10))
  }
  throw new Error("controlled producer did not start")
}

describe("test-only Pi wrapper epoch gate", () => {
  it("reads an existing 15981-byte terminal v1 gateway-create lease without changing its bytes", async () => {
    const f = await setup()
    const source = `SOURCE_SENTINEL_${"x".repeat(14_171 - "SOURCE_SENTINEL_".length)}`
    const labels = Array.from({ length: 19 }, (_, index) => [
      "--label",
      `dev.goppi.fixture.${index}=value`,
    ]).flat()
    const argv = [
      "create",
      "--name",
      "goppi-gateway",
      "--network",
      "none",
      ...labels,
      "goppi-gateway@sha256:fixture",
      "node",
      "-e",
      source,
    ]
    expect(argv).toHaveLength(47)
    expect(source).toHaveLength(14_171)
    const nonce = randomBytes(16).toString("hex")
    const initial = v1LeaseBytes(f.gate, nonce, argv)
    const padding = 15_981 - Buffer.byteLength(initial)
    expect(padding).toBeGreaterThanOrEqual(0)
    argv[6] = `${argv[6] ?? ""}${"p".repeat(padding)}`
    const bytes = v1LeaseBytes(f.gate, nonce, argv)
    expect(Buffer.byteLength(bytes)).toBe(15_981)
    const path = join(f.gate.openPath, `${nonce}.lease`)
    await writeFile(path, bytes, { mode: 0o600 })
    const originalHash = createHash("sha256")
      .update(await readFile(path))
      .digest("hex")
    const token = await callerProof(f.gate)
    await closePiRunGate(f.gate, token)
    const closedPath = join(f.gate.closedPath, `${nonce}.lease`)
    const leases = await readPiRunLeases(f.gate)
    expect(leases).toMatchObject([{ state: "terminal", attachedId: null }])
    expect(leases[0]?.argv).toHaveLength(47)
    expect(leases[0]?.argv.at(-1)?.length).toBe(14_171)
    expect(await waitPiRunLeases(f.gate, "all", piRunDeadline(10_000), token)).toHaveLength(1)
    expect(
      createHash("sha256")
        .update(await readFile(closedPath))
        .digest("hex"),
    ).toBe(originalHash)
    await disposePiRunGate(f.gate, token)
    await expect(readFile(`${f.gate.root}.observer-summary.json`)).rejects.toThrow()
  })

  it.each([16_384, 16_385] as const)(
    "enforces the v1 whole-file boundary at %i bytes",
    async (size) => {
      const f = await setup()
      const nonce = randomBytes(16).toString("hex")
      const argv = ["create", "image", ""]
      argv[2] = "x".repeat(size - Buffer.byteLength(v1LeaseBytes(f.gate, nonce, argv)))
      const bytes = v1LeaseBytes(f.gate, nonce, argv)
      expect(Buffer.byteLength(bytes)).toBe(size)
      await writeFile(join(f.gate.openPath, `${nonce}.lease`), bytes, { mode: 0o600 })
      await closePiRunGate(f.gate, await callerProof(f.gate))
      if (size === 16_384) {
        expect(await readPiRunLeases(f.gate)).toMatchObject([{ state: "terminal", argv }])
      } else {
        await expect(readPiRunLeases(f.gate)).rejects.toThrow("PI_FIXTURE_LEASE_INVALID")
      }
    },
  )

  it("rejects a lease with a permissive file mode", async () => {
    const f = await setup()
    const { path } = await writeV1Lease(f.gate, ["create", "image"])
    await closePiRunGate(f.gate, await callerProof(f.gate))
    await chmod(join(f.gate.closedPath, basename(path)), 0o644)
    await expect(readPiRunLeases(f.gate)).rejects.toThrow("PI_FIXTURE_LEASE_INVALID")
  })

  it("rejects a lease whose opened descriptor reports another owner", async () => {
    const f = await setup()
    const { path } = await writeV1Lease(f.gate, ["create", "image"])
    await closePiRunGate(f.gate, await callerProof(f.gate))
    const handle = await open(join(f.gate.closedPath, basename(path)))
    const stat = await handle.stat()
    const prototype = Object.getPrototypeOf(handle) as typeof handle
    await handle.close()
    const owner = Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
      uid: stat.uid + 1,
    }) as typeof stat
    const spy = vi.spyOn(prototype, "stat").mockResolvedValueOnce(owner)
    try {
      await expect(readPiRunLeases(f.gate)).rejects.toThrow("PI_FIXTURE_LEASE_INVALID")
    } finally {
      spy.mockRestore()
    }
  })

  it("rejects invalid UTF-8 even in an otherwise partial lease", async () => {
    const f = await setup()
    const nonce = randomBytes(16).toString("hex")
    await writeFile(join(f.gate.openPath, `${nonce}.lease`), Buffer.from([0xff]), { mode: 0o600 })
    await closePiRunGate(f.gate, await callerProof(f.gate))
    await expect(readPiRunLeases(f.gate)).rejects.toThrow("PI_FIXTURE_LEASE_INVALID")
  })

  it("rejects an oversized append while its descriptor is read", async () => {
    const f = await setup()
    const { path } = await writeV1Lease(f.gate, ["create", "image"])
    await closePiRunGate(f.gate, await callerProof(f.gate))
    const closedPath = join(f.gate.closedPath, basename(path))
    const spy = await afterFirstLeaseRead(closedPath, () =>
      appendFile(closedPath, "x".repeat(32_768)),
    )
    try {
      await expect(waitPiRunLeases(f.gate, "all", piRunDeadline(10_000))).rejects.toThrow(
        "PI_FIXTURE_LEASE_OVERSIZED",
      )
    } finally {
      spy.mockRestore()
    }
  })

  it("accepts only a stable append-only terminal snapshot within the wait deadline", async () => {
    const f = await setup()
    const { path, bytes } = await writeV1Lease(f.gate, ["create", "image"])
    await writeFile(path, bytes.slice(0, -"terminal\n".length), { mode: 0o600 })
    await closePiRunGate(f.gate, await callerProof(f.gate))
    const closedPath = join(f.gate.closedPath, basename(path))
    const spy = await afterLeaseStat(closedPath, 3, () => appendFile(closedPath, "terminal\n"))
    try {
      expect(await waitPiRunLeases(f.gate, "all", piRunDeadline(10_000))).toMatchObject([
        { state: "terminal", argv: ["create", "image"] },
      ])
    } finally {
      spy.mockRestore()
    }
  })

  it("rejects a valid-digest same-length header rewrite plus terminal append before its first read", async () => {
    const f = await setup()
    const { path, bytes } = await writeV1Lease(f.gate, ["create", "image"])
    await writeFile(path, bytes.slice(0, -"terminal\n".length), { mode: 0o600 })
    await closePiRunGate(f.gate, await callerProof(f.gate))
    const closedPath = join(f.gate.closedPath, basename(path))
    const nonce = basename(path, ".lease")
    const forged = v1LeaseBytes(f.gate, nonce, ["craete", "image"])
    expect(forged.length).toBe(bytes.length)
    const spy = await afterLeaseStat(closedPath, 1, () =>
      writeFile(closedPath, forged, { flag: "r+" }),
    )
    try {
      await expect(waitPiRunLeases(f.gate, "all", piRunDeadline(10_000))).rejects.toThrow(
        "PI_FIXTURE_LEASE_REPLACED",
      )
      expect(await readFile(closedPath, "utf8")).toBe(forged)
    } finally {
      spy.mockRestore()
    }
  })

  it("waits through a partial append until the marker is complete", async () => {
    const f = await setup()
    const { path, bytes } = await writeV1Lease(f.gate, ["create", "image"])
    await writeFile(path, bytes.slice(0, -"terminal\n".length), { mode: 0o600 })
    await closePiRunGate(f.gate, await callerProof(f.gate))
    const closedPath = join(f.gate.closedPath, basename(path))
    const handle = await open(closedPath)
    const prototype = Object.getPrototypeOf(handle) as typeof handle
    const originalStat = handle.stat
    await handle.close()
    let stats = 0
    const spy = vi.spyOn(prototype, "stat").mockImplementation(async function (
      this: Awaited<ReturnType<typeof open>>,
      ...args
    ) {
      stats += 1
      if (stats === 3) await appendFile(closedPath, "term")
      if (stats === 4) await appendFile(closedPath, "inal\n")
      return originalStat.apply(this, args)
    })
    try {
      expect(await waitPiRunLeases(f.gate, "all", piRunDeadline(10_000))).toMatchObject([
        { state: "terminal" },
      ])
      expect(stats).toBeGreaterThanOrEqual(5)
    } finally {
      spy.mockRestore()
    }
  })

  it.each(["rewrite", "truncate", "replace"] as const)(
    "rejects a %s during an apparent append without retrying it",
    async (problem) => {
      const f = await setup()
      const { path, bytes } = await writeV1Lease(f.gate, ["create", "image"])
      await writeFile(path, bytes.slice(0, -"terminal\n".length), { mode: 0o600 })
      await closePiRunGate(f.gate, await callerProof(f.gate))
      const closedPath = join(f.gate.closedPath, basename(path))
      const spy = await afterFirstLeaseRead(closedPath, async () => {
        if (problem === "rewrite") {
          const changed = bytes.replace("create", "craete").slice(0, -"terminal\n".length)
          await writeFile(closedPath, changed, { flag: "r+" })
          await appendFile(closedPath, "terminal\n")
        } else if (problem === "truncate") {
          await truncate(closedPath, bytes.length - "terminal\n".length - 1)
        } else {
          const replacement = join(f.root, "replacement.lease")
          await writeFile(replacement, bytes, { mode: 0o600 })
          await rename(replacement, closedPath)
        }
      })
      try {
        await expect(waitPiRunLeases(f.gate, "all", piRunDeadline(10_000))).rejects.toThrow(
          "PI_FIXTURE_LEASE_REPLACED",
        )
        await expect(readdir(f.gate.closedPath)).resolves.toHaveLength(1)
      } finally {
        spy.mockRestore()
      }
    },
  )

  it("rejects an in-place same-size rewrite between stable reads", async () => {
    const f = await setup()
    const { path, bytes } = await writeV1Lease(f.gate, ["create", "image"])
    await closePiRunGate(f.gate, await callerProof(f.gate))
    const closedPath = join(f.gate.closedPath, basename(path))
    const spy = await afterFirstLeaseRead(closedPath, () =>
      writeFile(closedPath, bytes.replace("create", "craete"), { flag: "r+" }),
    )
    try {
      await expect(waitPiRunLeases(f.gate, "all", piRunDeadline(10_000))).rejects.toThrow(
        "PI_FIXTURE_LEASE_REPLACED",
      )
    } finally {
      spy.mockRestore()
    }
  })

  it("rejects a malformed appended state before retrying", async () => {
    const f = await setup()
    const { path, bytes } = await writeV1Lease(f.gate, ["create", "image"])
    await writeFile(path, bytes.slice(0, -"terminal\n".length), { mode: 0o600 })
    await closePiRunGate(f.gate, await callerProof(f.gate))
    const closedPath = join(f.gate.closedPath, basename(path))
    const spy = await afterLeaseStat(closedPath, 3, () => appendFile(closedPath, "forged\n"))
    try {
      await expect(waitPiRunLeases(f.gate, "all", piRunDeadline(10_000))).rejects.toThrow(
        "PI_FIXTURE_LEASE_INVALID",
      )
    } finally {
      spy.mockRestore()
    }
  })

  it("exhausts the wait deadline on an incomplete marker and retains the gate", async () => {
    const f = await setup()
    const { path, bytes } = await writeV1Lease(f.gate, ["create", "image"])
    await writeFile(path, bytes.slice(0, -"terminal\n".length), { mode: 0o600 })
    await closePiRunGate(f.gate, await callerProof(f.gate))
    const closedPath = join(f.gate.closedPath, basename(path))
    const sentinel = join(f.gate.root, "attempt-sentinel")
    await writeFile(sentinel, "retained")
    const spy = await afterLeaseStat(closedPath, 3, () => appendFile(closedPath, "term"))
    try {
      let tick = 0
      await expect(
        waitPiRunLeases(
          f.gate,
          "all",
          piRunDeadline(5_010, () => (tick += 20)),
        ),
      ).rejects.toThrow("PI_FIXTURE_QUIESCENCE_UNPROVEN")
      expect(await readFile(sentinel, "utf8")).toBe("retained")
      expect(await readdir(f.gate.closedPath)).toEqual([basename(path)])
    } finally {
      spy.mockRestore()
    }
  })

  it.each([
    "oversized",
    "too_many_args",
    "wrong_digest",
    "key_order",
    "nonstring",
    "schema",
  ] as const)("rejects a v1 lease with %s while retaining the gate", async (problem) => {
    const f = await setup()
    const argv: unknown[] = problem === "too_many_args" ? Array(257).fill("x") : ["create", "image"]
    if (problem === "oversized") argv.push("x".repeat(17_000))
    if (problem === "nonstring") argv.push(42)
    const options = {
      ...(problem === "wrong_digest" ? { digest: "0".repeat(64) } : {}),
      ...(problem === "key_order" ? { reordered: true } : {}),
      ...(problem === "schema" ? { schema: "goppi.test_pi_wrapper_lease.v2" } : {}),
    }
    await writeV1Lease(f.gate, argv, options)
    const token = await callerProof(f.gate)
    await closePiRunGate(f.gate, token)
    await expect(readPiRunLeases(f.gate)).rejects.toThrow()
    await expect(disposePiRunGate(f.gate, token)).rejects.toThrow()
    await expect(readdir(f.gate.closedPath)).resolves.toHaveLength(1)
  })

  it.each(["attached", "observer"] as const)(
    "keeps a near-match %s v1 lease ordinary and terminal",
    async (kind) => {
      const f = await setup()
      const argv = kind === "attached" ? ["start", "--attach", "a".repeat(63)] : observerArgv()
      if (kind === "observer") argv[18] = "{{json .Id}}"
      await writeV1Lease(f.gate, argv)
      const token = await callerProof(f.gate)
      await closePiRunGate(f.gate, token)
      const leases = await readPiRunLeases(f.gate)
      expect(leases).toMatchObject([{ state: "terminal", attachedId: null }])
      expect(leases[0]?.observer).toBeUndefined()
      expect(await waitPiRunLeases(f.gate, "all", piRunDeadline(10_000), token)).toHaveLength(1)
      await disposePiRunGate(f.gate, token)
    },
  )
  it("admits only the exact bounded 19-token events observer grammar", () => {
    const valid = observerArgv()
    expect(piRunObserverArgs(valid)).toMatchObject({ containerId: "a".repeat(64) })
    const changes: string[][] = [
      [...valid, "--extra"],
      valid.slice(0, -1),
      valid.map((token, index) => (index === 0 ? "event" : token)),
      valid.map((token, index) => (index === 2 ? "2026-11-26T00:00:00Z" : token)),
      valid.map((token, index) => (index === 4 ? "2026-11-26T02:01:00.000Z" : token)),
      valid.map((token, index) => (index === 4 ? (valid[2] ?? "") : token)),
      valid.map((token, index) => (index === 6 ? `container=${"A".repeat(64)}` : token)),
      valid.map((token, index) => (index === 6 ? `container=${"a".repeat(12)}` : token)),
      valid.map((token, index) => (index === 10 ? "event=destroy" : token)),
      valid.map((token, index) => (index === 18 ? "{{json .Id}}" : token)),
    ]
    for (const argv of changes) expect(piRunObserverArgs(argv)).toBeNull()
  })

  it("keeps an exact observer active before its post-spawn marker", async () => {
    const f = await setup()
    const nonce = randomBytes(16).toString("hex")
    const argv = observerArgv()
    const base = { schema: "goppi.test_pi_wrapper_lease.v1", epoch: f.gate.epoch, nonce, argv }
    const digest = createHash("sha256").update(JSON.stringify(base)).digest("hex")
    await writeFile(
      join(f.gate.openPath, `${nonce}.lease`),
      `${JSON.stringify({ ...base, digest })}\nactive\n`,
      { mode: 0o600 },
    )
    const token = await callerProof(f.gate)
    await closePiRunGate(f.gate, token)
    let tick = 0
    await expect(
      waitPiRunLeases(
        f.gate,
        "ordinary",
        piRunDeadline(5_010, () => (tick += 20)),
        token,
      ),
    ).rejects.toThrow("QUIESCENCE_UNPROVEN")
    await expect(disposePiRunGate(f.gate, token)).rejects.toThrow("GATE_ACTIVE")
  })

  it("permits post-spawn observer residue only after caller settlement and retains a redacted snapshot", async () => {
    const f = await setup()
    const argv = observerArgv()
    const registry = f.registry
    const hold = Promise.withResolvers<void>()
    void registry.run(() => hold.promise)
    const child = spawn(f.wrapper, argv, { stdio: "ignore" })
    await waitForFile(f.marker)
    const settlement = registry.closeAndSettle(piRunDeadline(10_000))
    expect(() => registry.run(async () => undefined)).toThrow("ADMISSION_CLOSED")
    hold.resolve()
    const token = await settlement
    await closePiRunGate(f.gate, token)
    const leases = await readPiRunLeases(f.gate)
    expect(leases).toMatchObject([{ state: "observer_started", attachedId: null }])
    expect(await readFile(f.log, "utf8")).toBe(`${JSON.stringify(argv)}\n`)
    let tick = 0
    await expect(
      waitPiRunLeases(
        f.gate,
        "ordinary",
        piRunDeadline(5_010, () => (tick += 20)),
      ),
    ).rejects.toThrow("QUIESCENCE_UNPROVEN")
    const hostile = await new PiRunCallers(f.gate.root).closeAndSettle(piRunDeadline(10_000))
    expect(() => bindPiRunGateCallers(f.gate, new PiRunCallers(f.gate.root))).toThrow(
      "CALLER_GATE_MISMATCH",
    )
    let hostileTick = 0
    await expect(
      waitPiRunLeases(
        f.gate,
        "ordinary",
        piRunDeadline(5_010, () => (hostileTick += 20)),
        hostile,
      ),
    ).rejects.toThrow("QUIESCENCE_UNPROVEN")
    await expect(disposePiRunGate(f.gate, hostile)).rejects.toThrow("CALLER_SETTLEMENT_UNPROVEN")
    expect(await waitPiRunLeases(f.gate, "ordinary", piRunDeadline(10_000), token)).toMatchObject([
      { state: "observer_started" },
    ])
    await disposePiRunGate(f.gate, token)
    const summary = await readFile(`${f.gate.root}.observer-summary.json`, "utf8")
    expect(summary).toContain("bounded_read_only_observer_residue_not_process_absence")
    expect(summary).not.toContain("a".repeat(64))
    expect(summary).not.toContain(f.root)
    await mkdir(f.gate.root, { mode: 0o700 })
    await writeFile(join(f.gate.root, "sentinel"), "unchanged")
    await writeFile(join(f.root, "sentinel"), "unchanged")
    await writeFile(f.release, "go")
    expect(await childExit(child)).toBe(0)
    expect(await readdir(f.gate.root)).toEqual(["sentinel"])
    expect(await readFile(join(f.gate.root, "sentinel"), "utf8")).toBe("unchanged")
    expect(await readFile(join(f.root, "sentinel"), "utf8")).toBe("unchanged")
    expect(await readFile(`${f.gate.root}.observer-summary.json`, "utf8")).toBe(summary)
  })

  it("disposes an observer lease after a stable observer_started-to-terminal append", async () => {
    const f = await setup()
    const { path, bytes } = await writeV1Lease(f.gate, observerArgv())
    await writeFile(path, bytes.slice(0, -"terminal\n".length), { mode: 0o600 })
    const token = await callerProof(f.gate)
    await closePiRunGate(f.gate, token)
    const closedPath = join(f.gate.closedPath, basename(path))
    const spy = await afterLeaseStat(closedPath, 3, () => appendFile(closedPath, "terminal\n"))
    try {
      await disposePiRunGate(f.gate, token)
      expect(await readFile(`${f.gate.root}.observer-summary.json`, "utf8")).toContain(
        '"disposition":"all_observers_terminal"',
      )
      await expect(readdir(f.gate.root)).rejects.toThrow()
    } finally {
      spy.mockRestore()
    }
  })

  it("retains the gate when disposal exhausts its stable-snapshot deadline", async () => {
    const f = await setup()
    const { path, bytes } = await writeV1Lease(f.gate, observerArgv())
    await writeFile(path, bytes.slice(0, -"terminal\n".length), { mode: 0o600 })
    const token = await callerProof(f.gate)
    await closePiRunGate(f.gate, token)
    const closedPath = join(f.gate.closedPath, basename(path))
    const append = await afterLeaseStat(closedPath, 3, () => appendFile(closedPath, "term"))
    let tick = 0
    const clock = vi.spyOn(performance, "now").mockImplementation(() => (tick += 1_000))
    try {
      await expect(disposePiRunGate(f.gate, token)).rejects.toThrow(
        "PI_FIXTURE_QUIESCENCE_UNPROVEN",
      )
      expect(await readFile(closedPath, "utf8")).toBe(`${bytes.slice(0, -"terminal\n".length)}term`)
      await expect(readdir(f.gate.closedPath)).resolves.toEqual([basename(path)])
      await expect(readFile(`${f.gate.root}.observer-summary.json`)).rejects.toThrow()
    } finally {
      clock.mockRestore()
      append.mockRestore()
    }
  })

  it.each([
    ["rewrite", "PI_FIXTURE_LEASE_REPLACED"],
    ["truncate", "PI_FIXTURE_LEASE_REPLACED"],
    ["malformed", "PI_FIXTURE_LEASE_INVALID"],
    ["oversized", "PI_FIXTURE_LEASE_OVERSIZED"],
  ] as const)(
    "rejects a %s observer lease during disposal and retains the gate",
    async (problem, error) => {
      const f = await setup()
      const { path, bytes } = await writeV1Lease(f.gate, observerArgv())
      await writeFile(path, bytes.slice(0, -"terminal\n".length), { mode: 0o600 })
      const token = await callerProof(f.gate)
      await closePiRunGate(f.gate, token)
      const closedPath = join(f.gate.closedPath, basename(path))
      const spy = await afterLeaseStat(closedPath, 3, async () => {
        if (problem === "rewrite") {
          const nonce = basename(path, ".lease")
          await writeFile(closedPath, v1LeaseBytes(f.gate, nonce, observerArgv("b".repeat(64))), {
            flag: "r+",
          })
        } else if (problem === "truncate") {
          await truncate(closedPath, bytes.length - "terminal\n".length - 1)
        } else if (problem === "malformed") {
          await appendFile(closedPath, "forged\n")
        } else {
          await appendFile(closedPath, "x".repeat(32_768))
        }
      })
      try {
        await expect(disposePiRunGate(f.gate, token)).rejects.toThrow(error)
        await expect(readdir(f.gate.closedPath)).resolves.toEqual([basename(path)])
        await expect(readFile(`${f.gate.root}.observer-summary.json`)).rejects.toThrow()
      } finally {
        spy.mockRestore()
      }
    },
  )

  it.each(["oversized", "foreign", "symlink", "mode", "hardlink", "directory"] as const)(
    "retains the gate when an existing observer summary is %s",
    async (problem) => {
      const f = await setup()
      await writeFile(f.release, "go")
      const child = spawn(f.wrapper, observerArgv(), { stdio: "ignore" })
      expect(await childExit(child)).toBe(0)
      const token = await callerProof(f.gate)
      await closePiRunGate(f.gate, token)
      const summaryPath = `${f.gate.root}.observer-summary.json`
      if (problem === "symlink") await symlink(f.wrapper, summaryPath)
      else if (problem === "hardlink") await link(f.wrapper, summaryPath)
      else if (problem === "directory") await mkdir(summaryPath)
      else if (problem === "oversized")
        await writeFile(summaryPath, "x".repeat(4096), { mode: 0o600 })
      else await writeFile(summaryPath, "foreign", { mode: problem === "mode" ? 0o644 : 0o600 })
      await expect(disposePiRunGate(f.gate, token)).rejects.toThrow()
      await expect(readdir(f.gate.closedPath)).resolves.toHaveLength(1)
    },
  )

  it("treats an observer argv near miss as ordinary until its child is terminal", async () => {
    const f = await setup()
    const argv = observerArgv()
    argv[18] = "{{json .Id}}"
    const child = spawn(f.wrapper, argv, { stdio: "ignore" })
    await waitForFile(f.marker)
    const token = await callerProof(f.gate)
    await closePiRunGate(f.gate, token)
    const leases = await readPiRunLeases(f.gate)
    expect(leases).toMatchObject([{ state: "active" }])
    expect(leases[0]?.observer).toBeUndefined()
    let tick = 0
    await expect(
      waitPiRunLeases(
        f.gate,
        "ordinary",
        piRunDeadline(5_010, () => (tick += 20)),
        token,
      ),
    ).rejects.toThrow("QUIESCENCE_UNPROVEN")
    await writeFile(f.release, "go")
    expect(await childExit(child)).toBe(0)
    expect(await waitPiRunLeases(f.gate, "ordinary", piRunDeadline(10_000), token)).toMatchObject([
      { state: "terminal" },
    ])
  })

  it("keeps the truthful post-spawn marker when real runDockerCli abort SIGKILLs the wrapper", async () => {
    const f = await setup()
    const registry = f.registry
    const argv = observerArgv()
    const operation = registry.run((signal) =>
      runDockerCli({
        executable: f.wrapper,
        argv,
        timeoutMs: 10_000,
        outputLimitBytes: 1024,
        signal,
      }),
    )
    await waitForFile(f.marker)
    const token = await registry.closeAndSettle(piRunDeadline(10_000))
    expect((await operation).kind).toBe("aborted")
    await closePiRunGate(f.gate, token)
    expect(await readPiRunLeases(f.gate)).toMatchObject([{ state: "observer_started" }])
    expect(await waitPiRunLeases(f.gate, "ordinary", piRunDeadline(10_000), token)).toMatchObject([
      { state: "observer_started" },
    ])
    await disposePiRunGate(f.gate, token)
    const summary = await readFile(`${f.gate.root}.observer-summary.json`, "utf8")
    expect(summary).toContain("bounded_read_only_observer_residue_not_process_absence")
  })

  it("refuses a registration after atomic close before log or Docker", async () => {
    const f = await setup()
    await closePiRunGate(f.gate, await callerProof(f.gate))
    const child = spawn(f.wrapper, observerArgv(), { stdio: "ignore" })
    expect(await childExit(child)).not.toBe(0)
    await expect(readFile(f.marker)).rejects.toThrow()
    await expect(readFile(f.log)).rejects.toThrow()
    expect(await readPiRunLeases(f.gate)).toEqual([])
  })

  it("requires an opaque caller settlement before a gate may close", async () => {
    const f = await setup()
    await expect(
      closePiRunGate(f.gate, {} as Awaited<ReturnType<typeof callerProof>>),
    ).rejects.toThrow("CALLER_SETTLEMENT_UNPROVEN")
    const other = await new PiRunCallers("another-root").closeAndSettle(piRunDeadline(10_000))
    await expect(closePiRunGate(f.gate, other)).rejects.toThrow("CALLER_SETTLEMENT_UNPROVEN")
    const hostile = await new PiRunCallers(f.gate.root).closeAndSettle(piRunDeadline(10_000))
    await expect(closePiRunGate(f.gate, hostile)).rejects.toThrow("CALLER_SETTLEMENT_UNPROVEN")
    await expect(disposePiRunGate(f.gate, hostile)).rejects.toThrow("CALLER_SETTLEMENT_UNPROVEN")
    await expect(readdir(f.gate.openPath)).resolves.toEqual([])
  })

  it("rejects a spread-cloned gate at every authority boundary, including observer exemption", async () => {
    const f = await setup()
    const clone = { ...f.gate }
    const foreignRegistry = new PiRunCallers(clone.root)
    expect(Object.isFrozen(f.gate)).toBe(true)
    expect(() => bindPiRunGateCallers(clone, foreignRegistry)).toThrow("GATE_UNISSUED")
    expect(() => piRunWrapperScript(clone, f.log, f.hook, f.docker)).toThrow("GATE_UNISSUED")
    const foreignToken = await foreignRegistry.closeAndSettle(piRunDeadline(10_000))
    await expect(closePiRunGate(clone, foreignToken)).rejects.toThrow("GATE_UNISSUED")
    await expect(readdir(f.gate.openPath)).resolves.toEqual([])

    const child = spawn(f.wrapper, observerArgv(), { stdio: "ignore" })
    try {
      await waitForFile(f.marker)
      const genuineToken = await callerProof(f.gate)
      await closePiRunGate(f.gate, genuineToken)
      expect(await readPiRunLeases(f.gate)).toMatchObject([{ state: "observer_started" }])
      await expect(readPiRunLeases(clone)).rejects.toThrow("GATE_UNISSUED")
      await expect(
        waitPiRunLeases(clone, "ordinary", piRunDeadline(10_000), foreignToken),
      ).rejects.toThrow("GATE_UNISSUED")
      await expect(disposePiRunGate(clone, foreignToken)).rejects.toThrow("GATE_UNISSUED")
      expect(
        await waitPiRunLeases(f.gate, "ordinary", piRunDeadline(10_000), genuineToken),
      ).toMatchObject([{ state: "observer_started" }])
      await expect(readdir(f.gate.closedPath)).resolves.toHaveLength(1)
    } finally {
      await writeFile(f.release, "go")
      await childExit(child)
    }
  })

  it.each(["pre_log", "pre_spawn", "post_spawn_pre_marker"] as const)(
    "keeps an exact observer blocking when gate closes at %s",
    async (phase) => {
      const f = await setup(phase)
      const child = spawn(f.wrapper, observerArgv(), { stdio: "ignore" })
      try {
        await waitForFile(f.pauseEntered)
        const token = await callerProof(f.gate)
        await closePiRunGate(f.gate, token)
        expect(await readPiRunLeases(f.gate)).toMatchObject([{ state: "active" }])
        let tick = 0
        await expect(
          waitPiRunLeases(
            f.gate,
            "ordinary",
            piRunDeadline(5_010, () => (tick += 20)),
            token,
          ),
        ).rejects.toThrow("QUIESCENCE_UNPROVEN")
        await writeFile(f.pauseRelease, "go")
        expect(
          await waitPiRunLeases(f.gate, "ordinary", piRunDeadline(10_000), token),
        ).toMatchObject([{ state: "observer_started" }])
      } finally {
        await writeFile(f.pauseRelease, "go")
        await writeFile(f.release, "go")
      }
      expect(await childExit(child)).toBe(0)
    },
  )

  it("drains an ordinary producer only after its held Docker child reaches terminal", async () => {
    const f = await setup()
    const child = spawn(f.wrapper, ["image", "inspect", "held-image"], { stdio: "ignore" })
    await waitForFile(f.marker)
    await closePiRunGate(f.gate, await callerProof(f.gate))
    expect(await readPiRunLeases(f.gate)).toMatchObject([
      { state: "active", attachedId: null, argv: ["image", "inspect", "held-image"] },
    ])
    let settled = false
    const drained = waitPiRunLeases(f.gate, "ordinary", piRunDeadline(10_000)).then((leases) => {
      settled = true
      return leases
    })
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 75))
      expect(settled).toBe(false)
    } finally {
      await writeFile(f.release, "go")
    }
    expect(await childExit(child)).toBe(0)
    expect(await drained).toMatchObject([{ state: "terminal", attachedId: null }])
  })

  it("keeps a registered attached start active across close until the child settles", async () => {
    const f = await setup()
    const id = "a".repeat(64)
    const child = spawn(f.wrapper, ["start", "--attach", id], { stdio: "ignore" })
    await waitForFile(f.marker)
    await closePiRunGate(f.gate, await callerProof(f.gate))
    await closePiRunGate(f.gate, await callerProof(f.gate)) // A failed cleanup retries the same closed epoch.
    const active = await waitPiRunLeases(f.gate, "ordinary", piRunDeadline(10_000))
    expect(active).toMatchObject([{ state: "active", attachedId: id }])
    await writeFile(f.release, "go")
    expect(await childExit(child)).toBe(0)
    expect(await waitPiRunLeases(f.gate, "all", piRunDeadline(10_000))).toMatchObject([
      { state: "terminal", attachedId: id },
    ])
  })

  it("retains the active attached lease after its Node parent is killed", async () => {
    const f = await setup()
    const id = "b".repeat(64)
    await writeFile(f.hook, JSON.stringify({ kill_on: "attached_start" }))
    const parent = join(f.root, "parent.mjs")
    await writeFile(
      parent,
      [
        'import { spawn } from "node:child_process"',
        `spawn(${JSON.stringify(f.wrapper)}, ${JSON.stringify(["start", "--attach", id])}, { stdio: "ignore" })`,
        "setInterval(() => {}, 1000)",
      ].join("\n"),
    )
    const owner = spawn(process.execPath, [parent], { stdio: "ignore" })
    await waitForFile(f.marker)
    expect(await childExit(owner)).toBeNull()
    await closePiRunGate(f.gate, await callerProof(f.gate))
    expect(await waitPiRunLeases(f.gate, "ordinary", piRunDeadline(10_000))).toMatchObject([
      { state: "active", attachedId: id },
    ])
    await writeFile(f.release, "go")
    expect(await waitPiRunLeases(f.gate, "all", piRunDeadline(10_000))).toMatchObject([
      { state: "terminal", attachedId: id },
    ])
  })

  it("settles an attached start killed with its process group only once its container is removed", async () => {
    const f = await setup()
    const id = "c".repeat(64)
    // The product's Docker CLI abort kills the attached start's whole process group.
    const child = spawn(f.wrapper, ["start", "--attach", id], { stdio: "ignore", detached: true })
    await waitForFile(f.marker)
    if (child.pid === undefined) throw new Error("wrapper did not start")
    process.kill(-child.pid, "SIGKILL")
    expect(await childExit(child)).toBeNull()
    await closePiRunGate(f.gate, await callerProof(f.gate))
    await expect(waitPiRunLeases(f.gate, "all", piRunDeadline(1_000))).rejects.toThrow(
      "PI_FIXTURE_QUIESCENCE_UNPROVEN",
    )
    expect(
      await waitPiRunLeases(f.gate, "all", piRunDeadline(10_000), undefined, new Set([id])),
    ).toMatchObject([{ state: "active", attachedId: id }])
    const token = await callerProof(f.gate)
    await expect(disposePiRunGate(f.gate, token)).rejects.toThrow("GATE_ACTIVE")
    await disposePiRunGate(f.gate, token, new Set([id]))
  })

  it("rejects the old snapshot wrapper while a new epoch wrapper can register", async () => {
    const f = await setup()
    await closePiRunGate(f.gate, await callerProof(f.gate))
    const old = spawn(f.wrapper, ["image", "inspect", "x"], { stdio: "ignore" })
    expect(await childExit(old)).not.toBe(0)
    const next = await createPiRunGate()
    const nextRegistry = new PiRunCallers(next.root)
    bindPiRunGateCallers(next, nextRegistry)
    callerRegistries.set(next, nextRegistry)
    cleanupPaths.push(next.root, `${next.root}.observer-summary.json`)
    const wrapper = join(f.root, `wrapper-${next.epoch}.mjs`)
    await writeFile(wrapper, piRunWrapperScript(next, f.log, f.hook, f.docker), { mode: 0o700 })
    await chmod(wrapper, 0o700)
    await writeFile(f.release, "go")
    const fresh = spawn(wrapper, ["image", "inspect", "x"], { stdio: "ignore" })
    expect(await childExit(fresh)).toBe(0)
    await closePiRunGate(next, await callerProof(next))
    expect(await readPiRunLeases(next)).toMatchObject([{ state: "terminal" }])
  })

  it("refuses a pre-existing closed path instead of replacing its leases", async () => {
    const f = await setup()
    await mkdir(f.gate.closedPath)
    await expect(closePiRunGate(f.gate, await callerProof(f.gate))).rejects.toThrow("DOUBLE_EPOCH")
  })

  it("rejects a closed gate directory with an invalid private mode", async () => {
    const f = await setup()
    await closePiRunGate(f.gate, await callerProof(f.gate))
    await chmod(f.gate.closedPath, 0o755)
    await expect(readPiRunLeases(f.gate)).rejects.toThrow("GATE_INVALID")
  })

  it.each(["partial", "malformed", "foreign", "symlink", "hardlink", "oversized", "duplicate"])(
    "fails closed on %s lease evidence",
    async (problem) => {
      const f = await setup()
      const nonce = randomBytes(16).toString("hex")
      const path = join(f.gate.openPath, `${nonce}.lease`)
      if (problem === "symlink") await symlink(f.wrapper, path)
      else if (problem === "hardlink") await link(f.wrapper, path)
      else if (problem === "foreign") await writeFile(join(f.gate.openPath, "foreign"), "x")
      else if (problem === "oversized") await writeFile(path, "x".repeat(20_000), { mode: 0o600 })
      else if (problem === "duplicate")
        await writeFile(path, `${JSON.stringify({ nonce: "different" })}\nactive\n`, {
          mode: 0o600,
        })
      else if (problem === "malformed") await writeFile(path, "bad\nactive\n", { mode: 0o600 })
      else await writeFile(path, "incomplete", { mode: 0o600 })
      await closePiRunGate(f.gate, await callerProof(f.gate))
      if (problem === "partial") {
        let tick = 0
        await expect(
          waitPiRunLeases(
            f.gate,
            "all",
            piRunDeadline(5_010, () => (tick += 20)),
          ),
        ).rejects.toThrow("QUIESCENCE_UNPROVEN")
      } else await expect(readPiRunLeases(f.gate)).rejects.toThrow()
    },
  )

  it("classifies only exact full-ID attached forms as phase-two leases", () => {
    const id = "c".repeat(64)
    expect(attachedId(["start", "--attach", id])).toBe(id)
    expect(attachedId(["start", "--attach", "--interactive", id])).toBe(id)
    for (const argv of [
      ["create", id],
      ["start", "--attach", id.slice(0, 12)],
      ["start", "--attach", "--foo", id],
    ])
      expect(attachedId(argv)).toBeNull()
  })
})
