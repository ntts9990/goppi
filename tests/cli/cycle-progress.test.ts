import { EventEmitter } from "node:events"
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"
import { initializeProject } from "../../src/application/init.js"
import { refuseLiveCommand } from "../../src/application/live-command.js"
import type { LocalExecutionProgressEvent } from "../../src/application/live-execution/cancellation.js"
import { createLocalDockerCommandPort } from "../../src/application/live-execution/command.js"
import {
  createLocalDockerCyclePlan,
  storeLocalDockerCyclePlan,
} from "../../src/application/live-execution/plan.js"
import {
  resolveLocalReference,
  storeLocalReference,
} from "../../src/application/live-execution/references.js"
import { createApplicationCommandService } from "../../src/application/orchestration/command-service.js"
import {
  createCycleProgressReporter,
  createStderrAvailability,
} from "../../src/cli/cycle-progress.js"
import { runCli } from "../../src/cli/run.js"
import { withLocalExecutionSignalHandlers } from "../../src/cli/signal-cancellation.js"
import { developmentStageCaseIds } from "../../src/evalset/stage-partition.js"
import { loadApprovedEvalset } from "../../src/evalset/storage.js"
import {
  type DockerProcessRequest,
  type LocalDockerExecutor,
  sealDockerProcessReceipt,
  validateDockerProcessRequest,
} from "../../src/runtime/docker-contracts.js"
import { capturedOutput } from "../runtime/captured-output.js"
import { exampleDeclaredModel } from "../support/provider-selection.js"

const PLAN_IMAGE = "node@sha256:ba849c60be29959425b8734d57b8b4b7d56f98edd9504c9af091d5281095a71e"
const CREDENTIAL = "cycle-progress-key-0123456789"
/** A whole cycle takes a few seconds; the CLI-level test runs it twice. */
const CYCLE_TIMEOUT_MS = 60_000

/**
 * The cycle builds its own Docker executor. Swapping the factory is the one seam that lets a
 * whole cycle run through the CLI with a scripted runner, as `tests/application/live-execution/transport-cycle.test.ts`
 * does; every other piece is the real one. Declared at module top level, as `vi.mock` requires.
 */
const scripted = vi.hoisted(() => ({ executor: undefined as LocalDockerExecutor | undefined }))
vi.mock("../../src/runtime/docker-executor.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/runtime/docker-executor.js")>()
  return {
    ...original,
    createLocalDockerExecutor: (
      ...args: Parameters<typeof original.createLocalDockerExecutor>
    ): LocalDockerExecutor => scripted.executor ?? original.createLocalDockerExecutor(...args),
  }
})

describe("cycle progress reporter events", () => {
  it.each([
    ["preparing", { phase: "preparing" }, "goppi cycle: preparing"],
    [
      "stage_started",
      { phase: "stage_started", stage: "same_batch", run_id: "run-abc" },
      "goppi cycle: same-batch stage started (run run-abc)",
    ],
    [
      "stage_completed",
      { phase: "stage_completed", stage: "held_in", run_id: "run-abc" },
      "goppi cycle: held-in stage completed (run run-abc)",
    ],
    [
      "transport_wait connected",
      {
        phase: "transport_wait",
        stage: "held_out",
        run_id: "run-abc",
        attempt_id: "attempt-1",
        outcome: "connected",
        probes: 3,
        waited_seconds: 45,
        budget_seconds: 300,
      },
      "goppi cycle: connectivity restored (held-out stage, run run-abc, attempt attempt-1, 45s / 300s, 3 probes)",
    ],
    [
      "transport_wait budget_exhausted",
      {
        phase: "transport_wait",
        stage: "held_out",
        run_id: "run-abc",
        attempt_id: "attempt-1",
        outcome: "budget_exhausted",
        probes: 6,
        waited_seconds: 300,
        budget_seconds: 300,
      },
      "goppi cycle: connectivity wait exhausted (held-out stage, run run-abc, attempt attempt-1, 300s / 300s, 6 probes)",
    ],
    [
      "transport_wait waiting (first)",
      {
        phase: "transport_wait",
        stage: "held_out",
        run_id: "run-abc",
        attempt_id: "attempt-1",
        outcome: "waiting",
        probes: 1,
        waited_seconds: 0,
        budget_seconds: 300,
      },
      "goppi cycle: waiting for connectivity (held-out stage, run run-abc, attempt attempt-1, 0s / 300s, 1 probe)",
    ],
  ] as const)("prints one line for %s when stderr is a terminal", (_name, event, expected) => {
    let written = ""
    const onProgress = createCycleProgressReporter({
      write: (text) => {
        written += text
      },
      enabled: true,
      now: () => 0,
    })

    onProgress(event as LocalExecutionProgressEvent)

    expect(written).toBe(`${expected}\n`)
  })

  it("throttles waiting to at most one line per 60 seconds, using the injected monotonic clock", () => {
    let written = ""
    let clock = 0
    const onProgress = createCycleProgressReporter({
      write: (text) => {
        written += text
      },
      enabled: true,
      now: () => clock,
    })
    const waiting = (waited: number, attemptId = "attempt-1") =>
      ({
        phase: "transport_wait",
        stage: "held_out",
        run_id: "run-abc",
        attempt_id: attemptId,
        outcome: "waiting",
        probes: 1,
        waited_seconds: waited,
        budget_seconds: 300,
      }) as const

    onProgress(waiting(0)) // t=0s: first line, always printed
    clock += 30_000
    onProgress(waiting(30)) // t=30s: inside the 60s window, suppressed
    clock += 29_000
    onProgress(waiting(59)) // t=59s: still inside the window, suppressed
    clock += 1_000
    onProgress(waiting(60)) // t=60s: window elapsed, printed
    clock += 61_000
    onProgress(waiting(121)) // well past the window, printed

    const lines = written.split("\n").filter((line) => line.length > 0)
    expect(lines).toHaveLength(3)
    expect(lines[0]).toContain("0s / 300s")
    expect(lines[1]).toContain("60s / 300s")
    expect(lines[2]).toContain("121s / 300s")
  })

  it("never throttles connected or budget_exhausted, even inside the window", () => {
    let written = ""
    const onProgress = createCycleProgressReporter({
      write: (text) => {
        written += text
      },
      enabled: true,
      now: () => 0,
    })
    onProgress({
      phase: "transport_wait",
      stage: "held_out",
      run_id: "run-abc",
      attempt_id: "attempt-1",
      outcome: "waiting",
      probes: 1,
      waited_seconds: 0,
      budget_seconds: 300,
    })
    written = ""

    onProgress({
      phase: "transport_wait",
      stage: "held_out",
      run_id: "run-abc",
      attempt_id: "attempt-1",
      outcome: "connected",
      probes: 2,
      waited_seconds: 1,
      budget_seconds: 300,
    })
    expect(written).toContain("connectivity restored")
  })

  it("resets the throttle on connected/budget_exhausted, so a fresh outage shows within the window (L1)", () => {
    let written = ""
    let clock = 0
    const onProgress = createCycleProgressReporter({
      write: (text) => {
        written += text
      },
      enabled: true,
      now: () => clock,
    })
    const event = (
      outcome: "waiting" | "connected" | "budget_exhausted",
      waited: number,
      attemptId: string,
    ) =>
      ({
        phase: "transport_wait",
        stage: "held_out",
        run_id: "run-abc",
        attempt_id: attemptId,
        outcome,
        probes: 1,
        waited_seconds: waited,
        budget_seconds: 300,
      }) as const

    onProgress(event("waiting", 0, "A")) // first ever, prints
    clock += 5_000
    onProgress(event("connected", 5, "A")) // ends A's wait, resets the throttle
    clock += 10_000 // only 10s after A's own last "waiting" line
    written = ""
    onProgress(event("waiting", 0, "B")) // a new outage: must not inherit A's window
    expect(written).toContain("waiting for connectivity")
    expect(written).toContain("attempt B")

    clock += 5_000
    written = ""
    onProgress(event("budget_exhausted", 15, "B")) // ends B's wait, resets the throttle again
    expect(written).toContain("connectivity wait exhausted")

    clock += 10_000 // only 10s after B's own last "waiting" line
    written = ""
    onProgress(event("waiting", 0, "C")) // another new outage right after budget_exhausted
    expect(written).toContain("waiting for connectivity")
    expect(written).toContain("attempt C")
  })

  it("does not go silent when the injected clock moves backward (L2 guard)", () => {
    let written = ""
    let clock = 1_000_000
    const onProgress = createCycleProgressReporter({
      write: (text) => {
        written += text
      },
      enabled: true,
      now: () => clock,
    })
    onProgress({
      phase: "transport_wait",
      stage: "held_out",
      run_id: "run-abc",
      attempt_id: "attempt-1",
      outcome: "waiting",
      probes: 1,
      waited_seconds: 0,
      budget_seconds: 300,
    })
    // The clock steps back by an hour (an NTP correction, a DST fold) well within what would
    // otherwise still be the throttle window measured forward from the first line.
    clock -= 3_600_000
    written = ""
    onProgress({
      phase: "transport_wait",
      stage: "held_out",
      run_id: "run-abc",
      attempt_id: "attempt-1",
      outcome: "waiting",
      probes: 1,
      waited_seconds: 1,
      budget_seconds: 300,
    })
    expect(written).toContain("waiting for connectivity")
  })

  it("writes nothing when the stream is not a terminal", () => {
    let written = ""
    const onProgress = createCycleProgressReporter({
      write: (text) => {
        written += text
      },
      enabled: false,
      now: () => 0,
    })

    for (const event of [
      { phase: "preparing" },
      { phase: "stage_started", stage: "same_batch", run_id: "run-abc" },
      { phase: "stage_completed", stage: "same_batch", run_id: "run-abc" },
      {
        phase: "transport_wait",
        stage: "held_out",
        run_id: "run-abc",
        attempt_id: "attempt-1",
        outcome: "connected",
        probes: 1,
        waited_seconds: 1,
        budget_seconds: 300,
      },
    ] as const) {
      onProgress(event as LocalExecutionProgressEvent)
    }

    expect(written).toBe("")
    expect(written.length).toBe(0)
  })

  it("escapes control characters carried in run_id and attempt_id", () => {
    let written = ""
    const onProgress = createCycleProgressReporter({
      write: (text) => {
        written += text
      },
      enabled: true,
      now: () => 0,
    })

    onProgress({
      phase: "stage_started",
      stage: "same_batch",
      // A control character (BEL) that must not move the cursor or forge a line.
      run_id: "run-\u0007-abc",
    })
    onProgress({
      phase: "transport_wait",
      stage: "held_out",
      run_id: "run-abc",
      attempt_id: "attempt-\u001b[31m-1",
      outcome: "connected",
      probes: 1,
      waited_seconds: 1,
      budget_seconds: 300,
    })

    expect(written).not.toContain("\u0007")
    expect(written).not.toContain("\u001b")
    expect(written).toContain("\\u0007")
    expect(written).toContain("\\u001b")
    // Every line is still exactly one line: no embedded raw newline or carriage return.
    const lines = written.split("\n").filter((line) => line.length > 0)
    expect(lines).toHaveLength(2)
  })
})

/**
 * M1: a closed terminal or broken pipe fails a later `stream.write()` asynchronously, delivered
 * as an `error` event -- not a thrown exception a `try`/`catch` around the write could ever see.
 * Node's own rule for an EventEmitter is that an `error` event emitted with no listener attached
 * throws (crashing the process, for a real stream); attaching one turns the same emission into an
 * ordinary event. `EventEmitter#emit` runs listeners synchronously, so asserting `toThrow()` /
 * `not.toThrow()` around the same `emit()` call, with and without `createStderrAvailability`
 * installed first, is a faithful proxy for the real, asynchronous failure -- it exercises the
 * exact same Node mechanism (see `src/cli/cycle-progress.ts`'s own doc for why this can only be
 * fixed with a listener, not a `write()` callback).
 */
describe("standard-error availability guard (M1)", () => {
  const stderrError = () => Object.assign(new Error("stderr broke"), { code: "EIO" })

  it("before the guard: an unhandled stream error crashes (Node's default for EventEmitter)", () => {
    const stream = new EventEmitter()
    expect(() => stream.emit("error", stderrError())).toThrow()
  })

  it("after the guard: the same emission no longer throws, and availability flips to false", () => {
    const stream = new EventEmitter()
    const isAvailable = createStderrAvailability(stream)
    expect(isAvailable()).toBe(true)

    expect(() => stream.emit("error", stderrError())).not.toThrow()

    expect(isAvailable()).toBe(false)
  })

  it("keeps the cycle's onProgress path running after the stream breaks mid-cycle", () => {
    const stream = new EventEmitter()
    const isAvailable = createStderrAvailability(stream)
    let written = ""
    const onProgress = createCycleProgressReporter({
      write: (text) => {
        if (isAvailable()) written += text
      },
      enabled: true,
      now: () => 0,
    })

    onProgress({ phase: "preparing" })
    expect(written).toContain("goppi cycle: preparing")

    // The terminal closes mid-run (the pty-based repro: ptyharness2.py against emit-plain.mts
    // crashes with an uncaught EIO before this guard existed, and stays up after it).
    stream.emit("error", stderrError())
    written = ""

    expect(() =>
      onProgress({ phase: "stage_started", stage: "same_batch", run_id: "run-after-break" }),
    ).not.toThrow()
    expect(written).toBe("")
  })
})

describe("cycle progress through the CLI", () => {
  const roots = new Set<string>()

  afterEach(async () => {
    scripted.executor = undefined
    for (const root of roots) await rm(root, { recursive: true, force: true })
    roots.clear()
  })

  it(
    "keeps --json standard output byte-identical (aside from the run identity that differs by alias) whether progress is on or off, and shows lines on standard error only when it is a terminal",
    async () => {
      // One project, two aliases: each `cycle` call is a first execution of its own alias, never
      // a replay of an already-stored run, which would return before any stage event fires
      // (`runLocalDockerCycle` short-circuits a stored result -- `../../src/application/live-execution/cycle.ts`).
      const project = await piProject()
      const off = await runCycleOnce(project, "cli-progress-off", { isTTY: false })
      const on = await runCycleOnce(project, "cli-progress-on", { isTTY: true })

      // A cycle that compared nothing exits with 3, so this one has to compare cases.
      expect(JSON.parse(off.stdout).data.accounting.paired).toBeGreaterThan(0)
      expect(off.exitCode).toBe(0)
      expect(on.exitCode).toBe(0)
      expect(off.stdout.endsWith("\n")).toBe(true)
      expect(off.stdout.trim().split("\n")).toHaveLength(1)
      expect(on.stdout.trim().split("\n")).toHaveLength(1)
      expect(off.stderr).toBe("")
      expect(on.stderr).toBe("")
      expect(normalizeRunIdentity(on.stdout)).toEqual(normalizeRunIdentity(off.stdout))

      // Progress showed on standard error only for the run built with a TTY.
      expect(on.progress).not.toBe("")
      expect(on.progress).toContain("goppi cycle: preparing")
      expect(on.progress).toContain("started (run ")
      expect(on.progress).toContain("completed (run ")
      expect(off.progress).toBe("")
    },
    CYCLE_TIMEOUT_MS,
  )

  /** Run-bound identity digests differ between aliases; the remaining facts must stay identical
   * whether progress is printed or not. */
  function normalizeRunIdentity(stdout: string): unknown {
    // The next action names the alias in a command.
    const parsed = JSON.parse(stdout.replaceAll(/cli-progress-(?:on|off)/g, "<alias>")) as {
      data: Record<string, unknown>
      content_digest: unknown
    }
    const { run_id: _runId, run_alias: _runAlias, ...data } = parsed.data
    const scope = data["evidence_scope"] as {
      subject: Record<string, unknown>
      stages: readonly Record<string, unknown>[]
    }
    return {
      ...parsed,
      data: {
        ...data,
        evidence_scope: {
          ...scope,
          subject: {
            ...scope.subject,
            run_id: "<normalized>",
            reservation_digest: "<normalized>",
            cycle_digest: "<normalized>",
            result_payload_digest: "<normalized>",
          },
          stages: scope.stages.map((stage) => ({
            ...stage,
            artifact_digest: "<normalized>",
          })),
        },
      },
      content_digest: "<normalized>",
    }
  }

  /** Runs `cycle --json` once against `project` under `runAlias`, with a scripted Docker
   * executor and a progress reporter writing to a captured stream, and returns standard output,
   * standard error, the exit code and what the reporter wrote. */
  async function runCycleOnce(
    project: Awaited<ReturnType<typeof piProject>>,
    runAlias: string,
    input: Readonly<{ isTTY: boolean }>,
  ): Promise<{
    exitCode: number
    stdout: string
    stderr: string
    progress: string
  }> {
    scripted.executor = scriptedRunner().executor
    let progress = ""
    const controller = new AbortController()
    const executeLocalCommand = createLocalDockerCommandPort({
      signal: controller.signal,
      resolveCredential: async () => ({ EXAMPLE_PROVIDER_API_KEY: CREDENTIAL }),
      dockerExecutable: project.docker,
      onProgress: createCycleProgressReporter({
        write: (text) => {
          progress += text
        },
        enabled: input.isTTY,
        now: () => performance.now(),
      }),
    })
    const execute = createApplicationCommandService({
      executeLiveCommand: refuseLiveCommand,
      executeLocalCommand: withLocalExecutionSignalHandlers(executeLocalCommand, controller),
    })
    const output = { stdout: "", stderr: "" }
    const exitCode = await runCli(
      [
        "cycle",
        "--docker-plan",
        project.plan.plan_id,
        "--for-self-improvement-gate",
        "--run",
        runAlias,
        "--json",
      ],
      {
        cwd: project.root,
        env: {},
        platform: process.platform,
        nodeVersion: "24.20.0",
        stdout: (text) => {
          output.stdout += text
        },
        stderr: (text) => {
          output.stderr += text
        },
      },
      execute,
    )
    return {
      exitCode,
      stdout: output.stdout,
      stderr: output.stderr,
      progress,
    }
  }

  async function piProject() {
    const root = await mkdtemp(join(tmpdir(), "goppi-cycle-progress-"))
    roots.add(root)
    await mkdir(join(root, "harness"))
    await initializeProject(root, "./harness")
    const docker = join(root, "fake-docker.sh")
    await writeFile(docker, `#!/bin/sh\nprintf '%s\\n' '["${PLAN_IMAGE}"]'\n`, "utf8")
    await chmod(docker, 0o700)
    const execute = createLocalDockerCommandPort({
      resolveCredential: async () => ({ EXAMPLE_PROVIDER_API_KEY: CREDENTIAL }),
      dockerExecutable: docker,
    })
    const command = (name: "init" | "evalset" | "propose" | "config", args: string[]) =>
      execute({
        schema: "goppi.command_request.v1",
        command: name,
        args,
        format: "json",
        host: { kind: "cli", trusted: true, has_ui: false },
        system: { cwd: root, env: {}, node_version: "24.20.0", platform: process.platform },
      })
    const initialized = await command("init", ["example", "--scenario", "better"])
    const paths = (
      initialized.data as {
        paths: {
          evalset_authoring: string
          evalset_approval: string
          proposal_import: string
          docker_plan_authoring: string
        }
      }
    ).paths
    await command("evalset", ["draft", "--spec", paths.evalset_authoring])
    const evalset = JSON.parse(await readFile(join(root, paths.evalset_authoring), "utf8"))
    const approval = JSON.parse(await readFile(join(root, paths.evalset_approval), "utf8"))
    await writeFile(
      join(root, paths.evalset_approval),
      JSON.stringify({
        ...approval,
        reviewer_id: "cycle-progress-reviewer-v1",
        decided_at: "2026-09-27T00:00:00Z",
        leakage_checklist: {
          no_solution_diffs: true,
          no_hidden_verifier_in_authoring: true,
          split_fixed_before_candidate_results: true,
          private_confirm_separated: true,
        },
        case_ids: evalset.cases.map((evalCase: { case_id: string }) => evalCase.case_id),
      }),
      "utf8",
    )
    await command("evalset", [
      "approve",
      "--draft",
      "synthetic-local-better-v1",
      "--spec",
      paths.evalset_approval,
    ])
    await command("propose", ["import", "--spec", paths.proposal_import])
    const authoring = JSON.parse(await readFile(join(root, paths.docker_plan_authoring), "utf8"))
    const spec = {
      ...authoring,
      runner: {
        profile: "pi_1_8_0",
        image_repo_digest: PLAN_IMAGE,
        network: "bridge",
        provider: "openai_compatible",
        endpoint: "https://models.example.com/v1",
        model: "example-model-1",
        credential_environment_names: ["EXAMPLE_PROVIDER_API_KEY"],
        pi_resources: { extension_entrypoints: ["harness/tools/task-runner.mjs"] },
        // The example gives each case a cost limit of 0, which only a free model can keep.
        declared_model: exampleDeclaredModel({
          prices: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
        }),
      },
    }
    const approvedDraftDigest = await resolveLocalReference(root, "draft", spec.approved_draft)
    const approved = await loadApprovedEvalset(
      join(root, "goppi.project.json"),
      approvedDraftDigest,
    )
    const plan = createLocalDockerCyclePlan(spec, {
      forSelfImprovementGate: true,
      approvedDraftDigest,
      proposalDigest: await resolveLocalReference(root, "proposal", spec.proposal),
      stageCases: developmentStageCaseIds(approved.partition),
    })
    const stored = await storeLocalDockerCyclePlan(root, plan, { forSelfImprovementGate: true })
    await storeLocalReference(root, "plan", stored.plan_id, stored.content_digest)
    return { root, docker, plan: stored }
  }

  /** A Docker executor that plays a clean, single-turn Pi run: no transport failures, no
   * outages -- exactly enough for `cycle` to complete once so its stage events fire. */
  function scriptedRunner() {
    let verifierAttempts = 0
    const runnerAttemptIds: string[] = []
    const executor: LocalDockerExecutor = {
      execute: async (request, options) => {
        const validated = validateDockerProcessRequest(request)
        if (!validated.ok) throw new Error(validated.code)
        if (request.operation === "verifier") {
          verifierAttempts += 1
          return completed(request, validated.requestDigest, verifierResponse(request))
        }
        runnerAttemptIds.push(request.attempt_id)
        const stdout = settledStdout()
        options?.onStdoutChunk?.(new TextEncoder().encode(stdout), "1000")
        return completed(request, validated.requestDigest, stdout)
      },
      recover: async () => ({ kind: "unavailable", code: "STORAGE_FAILED", retryable: true }),
    }
    return {
      executor,
      runnerAttemptIds,
      get verifierAttempts() {
        return verifierAttempts
      },
    }
  }

  function completed(
    request: DockerProcessRequest,
    requestDigest: string,
    stdout: string,
  ): Awaited<ReturnType<LocalDockerExecutor["execute"]>> {
    const at = (seconds: number) => new Date(Date.UTC(2026, 8, 27) + seconds * 1_000).toISOString()
    return {
      kind: "observed",
      process: { kind: "completed", exitCode: 0 },
      output: capturedOutput(stdout),
      cleanup: "removed",
      receipt: sealDockerProcessReceipt({
        schema: "goppi.docker_process_receipt.v1",
        evidence_class: "trusted_local_operator_observation",
        attempt_id: request.attempt_id,
        request_digest: requestDigest,
        image_repo_digest: request.image_repo_digest,
        image_id: `sha256:${"a".repeat(64)}`,
        platform: "linux",
        architecture: "amd64",
        container_id: null,
        termination_reason: "completed",
        exit_code: 0,
        oom_killed: false,
        output_available: true,
        stdout_digest: `sha256:${"a".repeat(64)}`,
        stderr_digest: `sha256:${"a".repeat(64)}`,
        observed_started_at: at(0),
        observed_finished_at: at(1),
        duration_ms: 1_000,
      }),
    }
  }

  function verifierResponse(request: DockerProcessRequest): string {
    const protocol = JSON.parse(request.stdin.content)
    return JSON.stringify({
      schema: "goppi.verifier_response.v2",
      case_id: protocol.expected.case_id,
      run_id: protocol.expected.run_id,
      variant_id: protocol.expected.variant_id,
      config_hash: protocol.expected.config_hash,
      trace_digest: protocol.expected.trace_digest,
      verifier: protocol.expected.verifier,
      verifier_runtime_digest: protocol.expected.verifier_runtime_digest,
      outcome: { kind: "binary", value: true },
    })
  }

  function settledStdout(): string {
    const message = {
      role: "assistant",
      content: [{ type: "text", text: "a settled answer" }],
      api: "openai-completions",
      provider: "openai_compatible",
      model: "example-model-1",
      usage: {
        input: 11,
        output: 7,
        cacheRead: 0,
        cacheWrite: 0,
        cacheWrite1h: 0,
        reasoning: 0,
        totalTokens: 18,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 },
      },
      stopReason: "stop",
      timestamp: 0,
    }
    return `${[
      { type: "session", version: 3, id: "session", timestamp: "now", cwd: "/work" },
      { type: "agent_start" },
      { type: "turn_start" },
      { type: "message_start", message: { role: "assistant" } },
      { type: "message_end", message },
      { type: "turn_end", message, toolResults: [] },
      { type: "agent_end", messages: [], willRetry: false },
      { type: "agent_settled" },
    ]
      .map((event) => JSON.stringify(event))
      .join("\n")}\n`
  }
})
