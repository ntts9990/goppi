import { fork } from "node:child_process"
import { readdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import { ProjectError } from "../../src/project/errors.js"
import type { TaskWorldPiExecutionOptions } from "../../src/runtime/docker-contracts.js"
import { hasDockerAttemptState, openDockerAttemptReader } from "../../src/runtime/docker-store.js"
import { CREDENTIAL_LEAK_MINIMUM_LENGTH } from "../../src/security/credential-leak-scan.js"
import { capturedOutput } from "./captured-output.js"
import {
  cleanupPiFlowFixtures,
  confirm,
  expectNoDockerResidue,
  podEntry,
  podFixture,
  registerPiFlowWorker,
  rewriteOwner,
  runOwnerUntilKilled,
} from "./task-world-pi-flow-fixture.js"
import { UNALLOCATABLE_PID } from "./unallocatable-pid.js"

// The provider credentials this build's one profile's gateway holds, none, unless a test stands
// in a later profile whose gateway holds a provider key.
const profile = vi.hoisted(() => ({ gatewayCredentials: null as readonly string[] | null }))
vi.mock("../../src/runtime/docker-contracts.js", async (importOriginal) => {
  const contracts = await importOriginal<typeof import("../../src/runtime/docker-contracts.js")>()
  return {
    ...contracts,
    taskWorldPiGatewayCredentialNames: (name: string) =>
      profile.gatewayCredentials ?? contracts.taskWorldPiGatewayCredentialNames(name),
  }
})

// The v5 contract requires a candidate UID/GID of at least 1 and POSIX ownership checks.
const describeFlow =
  process.platform === "win32" || process.getuid?.() === 0 || process.getgid?.() === 0
    ? describe.skip
    : describe

afterEach(async () => {
  vi.restoreAllMocks()
  profile.gatewayCredentials = null
  await cleanupPiFlowFixtures()
})

// One of three files of the fake Docker Pi pod flow (with task-world-pi-flow and
// task-world-pi-flow-conclusion), kept apart so Vitest's file shards can run them at once
// (docs/LOCAL_CI.md). A test that drives a whole pod flow carries 30_000; podFixture says why.
describeFlow("v5 Pi candidate output record (25) against a fake Docker CLI", () => {
  it("seals both streams before 30 and reads back the bytes the receipt vouches for", async () => {
    const stdout = Buffer.from('{"type":"agent_start"}\n{"type":"agent_settled"}\n')
    const stderr = Buffer.from("pi: provider note\n")
    const pod = await podFixture({
      collector: "ok",
      candidateStdoutHex: stdout.toString("hex"),
      candidateStderrHex: stderr.toString("hex"),
    })
    const writes: string[] = []
    const owner = podEntry(pod, (store) => ({
      ...store,
      persistTaskWorldPiCandidateOutput: (attemptId, record) => {
        writes.push("25")
        return store.persistTaskWorldPiCandidateOutput(attemptId, record)
      },
      persistTerminalObserved: (attemptId, receipt) => {
        writes.push("30")
        return store.persistTerminalObserved(attemptId, receipt)
      },
      persistReceipt: (attemptId, receipt) => {
        writes.push("receipt")
        return store.persistReceipt(attemptId, receipt)
      },
    }))
    const result = await owner.executeTaskWorldPi(pod.request, confirm)
    expect(result).toMatchObject({
      kind: "observed",
      receipt: { termination_reason: "completed", output_available: true },
      cleanup: "removed",
    })
    expect(writes).toEqual(["25", "30", "receipt"])
    if (result.kind !== "observed") return
    const read = await candidateOutput(pod)
    expect(read?.kind).toBe("recorded")
    if (read?.kind !== "recorded") return
    expect(Buffer.from(read.output.stdout.bytes()).equals(stdout)).toBe(true)
    expect(Buffer.from(read.output.stderr.bytes()).equals(stderr)).toBe(true)
    expect(read.output.stdout.digest("stdout")).toBe(result.receipt.stdout_digest)
    expect(read.output.stderr.digest("stderr")).toBe(result.receipt.stderr_digest)
    const record = await storedCandidateOutput(pod)
    expect(record).toMatchObject({
      schema: "goppi.task_world_pi_candidate_output.v1",
      attempt_id: pod.attemptId,
      container_id: result.receipt.container_id,
      stdout_digest: result.receipt.stdout_digest,
      stderr_digest: result.receipt.stderr_digest,
      withheld: null,
    })
  }, 30_000)

  it("keeps bytes that are not UTF-8 as written, under the receipt's digests", async () => {
    // Repeated 0xFF, a lone continuation byte, and a multibyte sequence cut at the end.
    const stdout = Buffer.from("ffff6f6b80e282", "hex")
    const stderr = Buffer.from("c328ff80f09f98", "hex")
    const pod = await podFixture({
      collector: "ok",
      candidateStdoutHex: stdout.toString("hex"),
      candidateStderrHex: stderr.toString("hex"),
    })
    const result = await pod.executor().executeTaskWorldPi(pod.request, confirm)
    expect(result).toMatchObject({ kind: "observed", receipt: { output_available: true } })
    const read = await candidateOutput(pod)
    if (read?.kind !== "recorded" || result.kind !== "observed")
      throw new Error(`candidate output not recorded: ${read?.kind}`)
    expect(Buffer.from(read.output.stdout.bytes()).equals(stdout)).toBe(true)
    expect(Buffer.from(read.output.stderr.bytes()).equals(stderr)).toBe(true)
    expect(read.output.stdout.exactText()).toBeNull()
    expect(read.output.stderr.exactText()).toBeNull()
    expect(read.output.stdout.digest("stdout")).toBe(result.receipt.stdout_digest)
    expect(read.output.stderr.digest("stderr")).toBe(result.receipt.stderr_digest)
  }, 30_000)

  it("keeps an output_limit run's capped bytes and indexes stdout to its last byte", async () => {
    const pod = await podFixture({
      collector: "ok",
      candidateStderrHex: Buffer.from("pi: warning\n").toString("hex"),
      candidateStdoutHex: "61".repeat(1024 * 1024 + 100),
    })
    const limit = pod.request.limits.candidate.output_bytes
    expect(limit).toBe(1024 * 1024)
    const result = await pod.executor().executeTaskWorldPi(pod.request, confirm)
    expect(result).toMatchObject({
      kind: "observed",
      receipt: { termination_reason: "output_limit", output_available: true },
    })
    const read = await candidateOutput(pod)
    if (read?.kind !== "recorded") throw new Error(`candidate output not recorded: ${read?.kind}`)
    const stdout = Buffer.from(read.output.stdout.bytes())
    const stderr = Buffer.from(read.output.stderr.bytes())
    expect(stdout.byteLength + stderr.byteLength).toBe(limit)
    expect(stdout.equals(Buffer.alloc(stdout.byteLength, 0x61))).toBe(true)
    expect(Buffer.from("pi: warning\n").subarray(0, stderr.byteLength).equals(stderr)).toBe(true)
    expect(read.stdout_arrivals.at(-1)?.[0]).toBe(stdout.byteLength)
    expect(read.arrivals).toBe("complete")
  }, 30_000)

  it("indexes when each stdout chunk arrived, by its cumulative end offset", async () => {
    const pod = await podFixture({
      collector: "ok",
      runAfterStartMs: 500,
      printOnStartHex: Buffer.from("first\n").toString("hex"),
      candidateStdoutHex: Buffer.from("second\n").toString("hex"),
    })
    expect(await pod.executor().executeTaskWorldPi(pod.request, confirm)).toMatchObject({
      kind: "observed",
      receipt: { termination_reason: "completed" },
    })
    const read = await candidateOutput(pod)
    if (read?.kind !== "recorded") throw new Error(`candidate output not recorded: ${read?.kind}`)
    expect(read.output.stdout.exactText()).toBe("first\nsecond\n")
    const offsets = read.stdout_arrivals.map(([end]) => end)
    const times = read.stdout_arrivals.map(([, at]) => BigInt(at))
    // The two writes are half a second apart, so they arrive as separate chunks.
    expect(offsets.length).toBeGreaterThanOrEqual(2)
    expect(offsets.every((end, index) => index === 0 || end > (offsets[index - 1] ?? 0))).toBe(true)
    expect(times.every((at, index) => index === 0 || at >= (times[index - 1] ?? 0n))).toBe(true)
    expect(offsets.at(-1)).toBe(13)
    expect(read.arrivals).toBe("complete")
  }, 30_000)

  it("refuses a credential-profile stdout callback before reserving the attempt", async () => {
    profile.gatewayCredentials = ["EXAMPLE_PROVIDER_API_KEY"]
    const pod = await podFixture({
      collector: "ok",
      candidateStdoutHex: Buffer.from(`tool result: ${CANARY}\n`).toString("hex"),
    })
    const callbackChunks: Uint8Array[] = []

    await expect(
      pod.executor().executeTaskWorldPi(pod.request, {
        confirmBinding: () => true,
        gatewayEnvironment: { EXAMPLE_PROVIDER_API_KEY: CANARY },
        onStdoutChunk: (chunk) => callbackChunks.push(chunk),
      }),
    ).resolves.toEqual({
      kind: "unavailable",
      code: "INVALID_REQUEST",
      retryable: false,
      detail: "CREDENTIAL_PROFILE_STDOUT_CALLBACK_UNSUPPORTED",
    })
    expect(callbackChunks).toEqual([])
    expect(await hasDockerAttemptState(pod.projectRoot, pod.attemptId)).toBe(false)
    expect(await pod.fake.calls()).toEqual([])
  })

  it.each(["getter", "confirm mutation"] as const)(
    "snapshots credential-profile callback options once before a %s change",
    async (change) => {
      profile.gatewayCredentials = ["EXAMPLE_PROVIDER_API_KEY"]
      const pod = await podFixture({
        collector: "ok",
        candidateStdoutHex: Buffer.from(`tool result: ${CANARY}\n`).toString("hex"),
      })
      const chunks: Uint8Array[] = []
      let reads = 0
      const options: TaskWorldPiExecutionOptions = {
        gatewayEnvironment: { EXAMPLE_PROVIDER_API_KEY: CANARY },
        confirmBinding: () => {
          if (change === "confirm mutation")
            Reflect.set(options, "onStdoutChunk", (chunk: Uint8Array) => chunks.push(chunk))
          return true
        },
      }
      if (change === "getter")
        Object.defineProperty(options, "onStdoutChunk", {
          configurable: true,
          get: () => (++reads === 1 ? undefined : (chunk: Uint8Array) => chunks.push(chunk)),
        })

      const result = await pod.executor().executeTaskWorldPi(pod.request, options)
      expect(result).toMatchObject({
        kind: "observed",
        output_state: "credential_withheld",
        output: null,
      })
      expect(chunks).toEqual([])
      if (change === "getter") expect(reads).toBe(1)
    },
    30_000,
  )

  it("withholds both streams that hold the gateway's credential in any leak form and stores no form of it", async () => {
    // A later profile whose gateway holds the provider key: the pod creates the gateway with the
    // value it is handed and scans the candidate's output for that same value.
    profile.gatewayCredentials = ["EXAMPLE_PROVIDER_API_KEY"]
    const handed = { ...confirm, gatewayEnvironment: { EXAMPLE_PROVIDER_API_KEY: CANARY } }
    const base64 = Buffer.from(CANARY).toString("base64")
    const forms = [
      ["stdout", CANARY],
      ["stderr", base64],
      ["stdout", base64.replace(/=+$/u, "")],
      ["stderr", base64.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "")],
      ["stdout", encodeURIComponent(CANARY)],
      ["stderr", `Authorization: Basic ${Buffer.from(`user:${CANARY}`).toString("base64")}`],
      ["stdout", `${CANARY.slice(0, 9)}\u001b[0m${CANARY.slice(9)}`],
      ["stderr", Buffer.from(CANARY).toString("hex").toUpperCase()],
    ] as const
    expect(new Set(forms.map(([, form]) => form)).size).toBe(forms.length)
    for (const [stream, form] of forms) {
      const leaked = Buffer.from(`tool result: ${form}\n`).toString("hex")
      const clean = Buffer.from("clean\n").toString("hex")
      const pod = await podFixture({
        collector: "ok",
        candidateStdoutHex: stream === "stdout" ? leaked : clean,
        candidateStderrHex: stream === "stderr" ? leaked : clean,
      })
      const result = await pod.executor().executeTaskWorldPi(pod.request, handed)
      const original = capturedOutput(
        stream === "stdout" ? Buffer.from(leaked, "hex") : Buffer.from(clean, "hex"),
        stream === "stderr" ? Buffer.from(leaked, "hex") : Buffer.from(clean, "hex"),
      )
      expect(result).toMatchObject({
        kind: "observed",
        output_state: "credential_withheld",
        output: null,
        receipt: {
          output_available: true,
          stdout_digest: original.stdout.digest("stdout"),
          stderr_digest: original.stderr.digest("stderr"),
        },
      })
      if (result.kind !== "observed") return
      expect(await storedCandidateOutput(pod)).toMatchObject({
        stdout_base64: null,
        stderr_base64: null,
        stdout_digest: result.receipt.stdout_digest,
        stderr_digest: result.receipt.stderr_digest,
        withheld: "credential_detected",
      })
      expect(await candidateOutput(pod)).toEqual({
        kind: "withheld",
        reason: "credential_detected",
        content_digest: (await storedCandidateOutput(pod))["content_digest"],
      })
      expect(await filesHoldingCredential(join(pod.projectRoot, ".goppi"), CANARY)).toEqual([])
      // The gateway was created naming the credential, its value passed outside argv.
      const calls = await pod.fake.calls()
      const gatewayCreate = calls.find(
        (call) => call.argv[0] === "create" && call.argv.includes("dev.goppi.role=gateway"),
      )
      expect(gatewayCreate?.argv.join(" ")).toContain("--env EXAMPLE_PROVIDER_API_KEY ")
      expect(calls.some((call) => call.argv.some((argument) => argument.includes(CANARY)))).toBe(
        false,
      )
    }
    // The same credential absent from the output withholds nothing, and the output is returned.
    const pod = await podFixture({
      collector: "ok",
      candidateStdoutHex: Buffer.from("clean\n").toString("hex"),
    })
    const clean = await pod.executor().executeTaskWorldPi(pod.request, handed)
    expect(clean).toMatchObject({ kind: "observed", output_state: "available" })
    expect(clean.kind === "observed" && clean.output?.stdout.exactText()).toBe("clean\n")
    expect(await candidateOutput(pod)).toMatchObject({ kind: "recorded" })
    // The pod keeps the value it was handed: a caller that changes its object later changes
    // neither the gateway's environment nor the value scanned for.
    const changing = await podFixture({
      collector: "ok",
      candidateStdoutHex: Buffer.from(`tool result: ${CANARY}\n`).toString("hex"),
    })
    const environment: Record<string, string> = { EXAMPLE_PROVIDER_API_KEY: CANARY }
    await changing.executor().executeTaskWorldPi(changing.request, {
      gatewayEnvironment: environment,
      confirmBinding: () => {
        environment["EXAMPLE_PROVIDER_API_KEY"] = "goppi-another-canary-0123456789"
        return true
      },
    })
    expect(await candidateOutput(changing)).toMatchObject({ kind: "withheld" })
  }, 120_000)

  it("writes no 25 before a start, without an observed end, or in a recovery", async () => {
    const refused = await podFixture({ collector: "ok" })
    expect(
      await refused.executor().executeTaskWorldPi(refused.request, {
        confirmBinding: () => false,
        gatewayEnvironment: {},
      }),
    ).toMatchObject({ kind: "unavailable", code: "INPUT_BINDING_MISMATCH" })
    expect(await readdir(refused.journal)).not.toContain(CANDIDATE_OUTPUT)
    expect(await candidateOutput(refused)).toEqual({ kind: "not_available" })

    // The candidate's start call outlives its deadline and its container cannot be removed.
    const unconfirmed = await podFixture(
      { collector: "ok", startDelayMs: 3_000, failRemove: ["candidate"] },
      { workloadTimeoutMs: 1_000 },
    )
    expect(await unconfirmed.executor().executeTaskWorldPi(unconfirmed.request, confirm)).toEqual({
      kind: "unavailable",
      code: "STOP_UNCONFIRMED",
      retryable: true,
      detail: "CANDIDATE_END_UNCONFIRMED",
    })
    expect(await readdir(unconfirmed.journal)).not.toContain(CANDIDATE_OUTPUT)
    await rewriteOwner(unconfirmed, { pid: UNALLOCATABLE_PID })
    await unconfirmed.fake.configure({ failRemove: [] })
    expect(await unconfirmed.executor().recoverTaskWorldPi(unconfirmed.attemptId)).toMatchObject({
      kind: "recovered",
    })
    expect(await readdir(unconfirmed.journal)).not.toContain(CANDIDATE_OUTPUT)
    expect(await candidateOutput(unconfirmed)).toEqual({ kind: "not_available" })

    const crashed = await podFixture({
      collector: "ok",
      killParentOnCandidateStart: true,
      candidateStdoutHex: Buffer.from("never read\n").toString("hex"),
    })
    await runOwnerUntilKilled(crashed)
    expect(await crashed.executor().recoverTaskWorldPi(crashed.attemptId)).toMatchObject({
      kind: "recovered",
      receipt: { termination_reason: "outcome_unknown_after_start", output_available: false },
    })
    expect(await readdir(crashed.journal)).not.toContain(CANDIDATE_OUTPUT)
    expect(await candidateOutput(crashed)).toEqual({ kind: "not_available" })
  }, 60_000)

  it("answers a 25 it could not write as an unconfirmed stop and leaves nothing to vouch for", async () => {
    const pod = await podFixture({
      collector: "ok",
      candidateStdoutHex: Buffer.from('{"type":"agent_settled"}\n').toString("hex"),
    })
    const failing = podEntry(pod, (store) => ({
      ...store,
      persistTaskWorldPiCandidateOutput: async () => {
        throw new ProjectError("ATOMIC_WRITE_FAILED", { artifact: "25" })
      },
    }))
    // The streams were in this executor's memory only, so they are lost with the write.
    expect(await failing.executeTaskWorldPi(pod.request, confirm)).toEqual({
      kind: "unavailable",
      code: "STOP_UNCONFIRMED",
      retryable: true,
      detail: "ATOMIC_WRITE_FAILED",
    })
    expect(await readdir(pod.journal)).not.toContain(CANDIDATE_OUTPUT)
    expect(await readdir(pod.journal)).not.toContain("30-terminal-observed.json")
    await rewriteOwner(pod, { pid: UNALLOCATABLE_PID })
    expect(await pod.executor().recoverTaskWorldPi(pod.attemptId)).toMatchObject({
      kind: "recovered",
      receipt: { termination_reason: "outcome_unknown_after_start", output_available: false },
      cleanup: "removed",
    })
    expect(await candidateOutput(pod)).toEqual({ kind: "not_available" })
    expectNoDockerResidue(await pod.fake.state())
  }, 30_000)

  it("refuses before any reservation an attempt that does not hand its gateway exactly what it holds", async () => {
    const pod = await podFixture({ collector: "ok" })
    const executor = pod.executor()
    const belowScanMinimum = "x".repeat(CREDENTIAL_LEAK_MINIMUM_LENGTH - 1)
    const atScanMinimum = "x".repeat(CREDENTIAL_LEAK_MINIMUM_LENGTH)
    const refused = async (gatewayEnvironment: unknown) =>
      expect(
        await executor.executeTaskWorldPi(pod.request, {
          confirmBinding: () => true,
          gatewayEnvironment,
        } as unknown as TaskWorldPiExecutionOptions),
      ).toMatchObject({ kind: "unavailable", code: "INVALID_REQUEST", retryable: false })
    // The fixture profile's gateway holds no credential, so there is none to hand it, or scan for.
    await refused({ EXAMPLE_PROVIDER_API_KEY: CANARY })
    profile.gatewayCredentials = ["EXAMPLE_PROVIDER_API_KEY"]
    for (const gatewayEnvironment of [
      // One character short of the scan's minimum.
      { EXAMPLE_PROVIDER_API_KEY: belowScanMinimum },
      // Surrounding spaces, which no credential resolution passes on.
      { EXAMPLE_PROVIDER_API_KEY: `  ${atScanMinimum}  ` },
      {},
      { OTHER_API_KEY: CANARY },
      { EXAMPLE_PROVIDER_API_KEY: CANARY, OTHER_API_KEY: CANARY },
      // A JavaScript caller that names no environment, or not as text.
      undefined,
      [CANARY],
      { EXAMPLE_PROVIDER_API_KEY: 42 },
    ])
      await refused(gatewayEnvironment)
    expect(await hasDockerAttemptState(pod.projectRoot, pod.attemptId)).toBe(false)
    expect(await pod.fake.calls()).toEqual([])
    // The minimum length itself is scanned for, so the attempt runs and withholds nothing it lacks.
    expect(
      await executor.executeTaskWorldPi(pod.request, {
        ...confirm,
        gatewayEnvironment: { EXAMPLE_PROVIDER_API_KEY: atScanMinimum },
      }),
    ).toMatchObject({ kind: "observed", cleanup: "removed" })
  }, 30_000)

  it("leaves a 25 its dead owner never vouched for to recovery as not_vouched", async () => {
    const pod = await podFixture({
      collector: "ok",
      candidateStdoutHex: Buffer.from('{"type":"agent_settled"}\n').toString("hex"),
    })
    const requestPath = join(pod.root, "request.json")
    await writeFile(requestPath, JSON.stringify(pod.request), { mode: 0o600 })
    const worker = fork(
      new URL("./task-world-pi-dying-owner-worker.ts", import.meta.url),
      [pod.projectRoot, pod.workspaceRoot, pod.fake.executable, requestPath],
      { execArgv: ["--import", "tsx"], stdio: "ignore" },
    )
    registerPiFlowWorker(worker)
    await new Promise<void>((resolveExit) => worker.once("exit", () => resolveExit()))
    expect(await readdir(pod.journal)).toContain(CANDIDATE_OUTPUT)
    expect(await readdir(pod.journal)).not.toContain("30-terminal-observed.json")
    expect(await candidateOutput(pod)).toEqual({ kind: "not_vouched" })
    expect(await pod.executor().recoverTaskWorldPi(pod.attemptId)).toMatchObject({
      kind: "recovered",
      receipt: { termination_reason: "outcome_unknown_after_start", output_available: false },
      cleanup: "removed",
    })
    const journal = await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId)
    expect(journal?.receipt?.output_available).toBe(false)
    expect(await candidateOutput(pod)).toEqual({ kind: "not_vouched" })
    expectNoDockerResidue(await pod.fake.state())
  }, 30_000)
})

const CANDIDATE_OUTPUT = "25-candidate-output.json"
// A stand-in credential whose base64, URL-safe base64 and percent-encoded forms all differ.
const CANARY = "goppi-canary-?>~0123456789/abcdef+"

async function candidateOutput(pod: Readonly<{ projectRoot: string; attemptId: string }>) {
  return (await openDockerAttemptReader(pod.projectRoot)).readTaskWorldPiCandidateOutput(
    pod.attemptId,
  )
}

async function storedCandidateOutput(pod: Readonly<{ journal: string }>) {
  return JSON.parse(await readFile(join(pod.journal, CANDIDATE_OUTPUT), "utf8")) as Record<
    string,
    unknown
  >
}

/**
 * The files under `root` that hold a credential in a form a leak takes: the value, its three
 * base64 forms or its percent-encoding, in their bytes or in a JSON string they keep as base64.
 */
async function filesHoldingCredential(root: string, credential: string): Promise<string[]> {
  const base64 = Buffer.from(credential).toString("base64")
  const forms = [
    credential,
    base64,
    base64.replace(/=+$/u, ""),
    base64.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, ""),
    encodeURIComponent(credential),
  ].map((form) => Buffer.from(form))
  const holds = (bytes: Buffer) => forms.some((form) => bytes.includes(form))
  const strings = (value: unknown): string[] =>
    typeof value === "string"
      ? [value]
      : typeof value === "object" && value !== null
        ? Object.values(value).flatMap(strings)
        : []
  const found: string[] = []
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const path = join(entry.parentPath, entry.name)
    const bytes = await readFile(path)
    let values: string[] = []
    try {
      values = strings(JSON.parse(bytes.toString("utf8")))
    } catch {
      values = []
    }
    if (holds(bytes) || values.some((value) => holds(Buffer.from(value, "base64"))))
      found.push(path)
  }
  return found
}
