import { createHash } from "node:crypto"
import { EventEmitter } from "node:events"
import { chmod, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"
import {
  executeBaselineDiscovery,
  prepareBaselineDiscovery,
} from "../../src/application/baseline-discovery/service.js"
import { refuseLiveCommand } from "../../src/application/live-command.js"
import {
  type BaselineProgressEvent,
  createLocalCommandPort,
} from "../../src/application/live-execution/command.js"
import { createApplicationCommandService } from "../../src/application/orchestration/command-service.js"
import { createBaselineProgressReporter } from "../../src/cli/baseline-progress.js"
import { createStderrAvailability } from "../../src/cli/cycle-progress.js"
import { runCli } from "../../src/cli/run.js"
import {
  localCliExitCode,
  withLocalExecutionSignalHandlers,
} from "../../src/cli/signal-cancellation.js"
import {
  type AnyNativeProcessRequest,
  calculateAnyNativeRequestDigest,
  type LocalNativeExecutor,
  sealNativeProcessReceipt,
} from "../../src/runtime/native-contracts.js"
import {
  baselineGrant,
  baselinePlan,
  completedObservation,
  prepareDeterministicBaseline,
} from "../application/baseline-discovery-fixture.js"
import { capturedOutput } from "../runtime/captured-output.js"

const scripted = vi.hoisted(() => ({ executor: undefined as LocalNativeExecutor | undefined }))
vi.mock("../../src/runtime/native-executor.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/runtime/native-executor.js")>()
  return {
    ...original,
    createLocalNativeExecutor: (
      ...args: Parameters<typeof original.createLocalNativeExecutor>
    ): LocalNativeExecutor => scripted.executor ?? original.createLocalNativeExecutor(...args),
  }
})

describe("baseline progress reporter events", () => {
  it.each([
    [
      "case_running",
      { phase: "case_running", alias: "base-1", case_id: "aa-case-001", index: 1, total: 3 },
      "goppi baseline: [1/3] running aa-case-001",
    ],
    [
      "grading_started with stop_cause (singular)",
      {
        phase: "grading_started",
        alias: "base-1",
        finished_cases: 1,
        planned_cases: 3,
        stop_cause: "rollout_budget",
      },
      "goppi baseline: stopped early (rollout_budget); grading 1 finished case",
    ],
    [
      "grading_started with stop_cause (plural)",
      {
        phase: "grading_started",
        alias: "base-1",
        finished_cases: 2,
        planned_cases: 5,
        stop_cause: "cost_unknown",
      },
      "goppi baseline: stopped early (cost_unknown); grading 2 finished cases",
    ],
    [
      "grading_started with stop_cause and zero finished cases",
      {
        phase: "grading_started",
        alias: "base-1",
        finished_cases: 0,
        planned_cases: 3,
        stop_cause: "runner_unavailable",
      },
      "goppi baseline: stopped early (runner_unavailable); no finished cases to grade",
    ],
    [
      "grading_started without stop_cause",
      {
        phase: "grading_started",
        alias: "base-1",
        finished_cases: 3,
        planned_cases: 3,
      },
      "goppi baseline: grading 3 finished cases",
    ],
    [
      "case_grading",
      { phase: "case_grading", alias: "base-1", case_id: "aa-case-005", index: 2, total: 3 },
      "goppi baseline: [2/3] grading aa-case-005",
    ],
    [
      "transport_wait waiting",
      {
        phase: "transport_wait",
        alias: "base-1",
        run_id: "run-abc",
        attempt_id: "attempt-1",
        outcome: "waiting",
        probes: 1,
        waited_seconds: 0,
        budget_seconds: 300,
      },
      "goppi baseline: waiting for connectivity (alias base-1, run run-abc, attempt attempt-1, 0s / 300s, 1 probe)",
    ],
    [
      "transport_wait connected",
      {
        phase: "transport_wait",
        alias: "base-1",
        run_id: "run-abc",
        attempt_id: "attempt-1",
        outcome: "connected",
        probes: 3,
        waited_seconds: 45,
        budget_seconds: 300,
      },
      "goppi baseline: connectivity restored (alias base-1, run run-abc, attempt attempt-1, 45s / 300s, 3 probes)",
    ],
    [
      "transport_wait budget_exhausted",
      {
        phase: "transport_wait",
        alias: "base-1",
        run_id: "run-abc",
        attempt_id: "attempt-1",
        outcome: "budget_exhausted",
        probes: 6,
        waited_seconds: 300,
        budget_seconds: 300,
      },
      "goppi baseline: connectivity wait exhausted (alias base-1, run run-abc, attempt attempt-1, 300s / 300s, 6 probes)",
    ],
  ] as const)(
    "prints one newline-terminated line for %s when enabled",
    (_name, event, expected) => {
      let written = ""
      const report = createBaselineProgressReporter({
        write: (text) => {
          written += text
        },
        enabled: true,
        now: () => 0,
      })

      report(event as BaselineProgressEvent)

      expect(written).toBe(`${expected}\n`)
      expect(written).not.toContain("\r")
      expect(written).not.toContain("\u001b")
    },
  )

  it("writes 0 bytes when disabled", () => {
    let written = ""
    const report = createBaselineProgressReporter({
      write: (text) => {
        written += text
      },
      enabled: false,
      now: () => 0,
    })

    for (const event of [
      { phase: "case_running", alias: "base-1", case_id: "case-1", index: 1, total: 2 },
      {
        phase: "grading_started",
        alias: "base-1",
        finished_cases: 1,
        planned_cases: 2,
        stop_cause: "rollout_budget",
      },
      { phase: "case_grading", alias: "base-1", case_id: "case-1", index: 1, total: 1 },
      {
        phase: "transport_wait",
        alias: "base-1",
        run_id: "run-1",
        attempt_id: "att-1",
        outcome: "waiting",
        probes: 1,
        waited_seconds: 0,
        budget_seconds: 300,
      },
    ] as const) {
      report(event as BaselineProgressEvent)
    }

    expect(written).toBe("")
    expect(written.length).toBe(0)
  })

  it("throttles transport_wait waiting to 60s on a monotonic clock, resets on terminal outcome, and guards backward clock jumps", () => {
    let written = ""
    let clock = 1_000_000
    const report = createBaselineProgressReporter({
      write: (text) => {
        written += text
      },
      enabled: true,
      now: () => clock,
    })
    const waitEvent = (
      outcome: "waiting" | "connected" | "budget_exhausted",
      waited: number,
      attemptId = "attempt-1",
    ): BaselineProgressEvent => ({
      phase: "transport_wait",
      alias: "base-1",
      run_id: "run-abc",
      attempt_id: attemptId,
      outcome,
      probes: 1,
      waited_seconds: waited,
      budget_seconds: 300,
    })

    report(waitEvent("waiting", 0))
    clock += 30_000
    report(waitEvent("waiting", 30))
    clock += 29_000
    report(waitEvent("waiting", 59))
    clock += 1_000
    report(waitEvent("waiting", 60))

    let lines = written.split("\n").filter((line) => line.length > 0)
    expect(lines).toHaveLength(2)
    expect(lines[0]).toContain("0s / 300s")
    expect(lines[1]).toContain("60s / 300s")

    // Backward clock jump must not suppress the next waiting event.
    written = ""
    clock -= 3_600_000
    report(waitEvent("waiting", 65))
    expect(written).toContain("65s / 300s")

    // Connected resets the throttle window so a fresh outage prints immediately.
    clock += 5_000
    written = ""
    report(waitEvent("connected", 70, "attempt-1"))
    expect(written).toContain("connectivity restored")

    clock += 5_000
    written = ""
    report(waitEvent("waiting", 0, "attempt-2"))
    expect(written).toContain("attempt attempt-2")

    // budget_exhausted also resets the throttle window.
    clock += 5_000
    written = ""
    report(waitEvent("budget_exhausted", 5, "attempt-2"))
    expect(written).toContain("connectivity wait exhausted")

    clock += 5_000
    written = ""
    report(waitEvent("waiting", 0, "attempt-3"))
    lines = written.split("\n").filter((line) => line.length > 0)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain("attempt attempt-3")
  })

  it("escapes control characters in alias, case_id, run_id, and attempt_id", () => {
    let written = ""
    const report = createBaselineProgressReporter({
      write: (text) => {
        written += text
      },
      enabled: true,
      now: () => 0,
    })

    report({
      phase: "case_running",
      alias: "base-\u0007-1",
      case_id: "case-\u001b[31m\r\n-1",
      index: 1,
      total: 1,
    })
    report({
      phase: "transport_wait",
      alias: "alias-\u0007\n",
      run_id: "run-\r\u001b[2J",
      attempt_id: "att-\u0000\t",
      outcome: "connected",
      probes: 1,
      waited_seconds: 1,
      budget_seconds: 60,
    })

    expect(written).not.toContain("\u0007")
    expect(written).not.toContain("\u001b")
    expect(written).not.toContain("\r")
    expect(written).not.toContain("\u0000")
    expect(written).toContain("\\u001b[31m\\u000d\\u000a-1")
    expect(written).toContain("alias alias-\\u0007\\u000a")
    expect(written).toContain("run run-\\u000d\\u001b[2J")
    expect(written).toContain("attempt att-\\u0000\\u0009")
    const lines = written.split("\n").filter((line) => line.length > 0)
    expect(lines).toHaveLength(2)
  })
})

describe("baseline execute progress through the CLI", () => {
  const roots = new Set<string>()

  afterEach(async () => {
    scripted.executor = undefined
    for (const root of roots) await rm(root, { recursive: true, force: true })
    roots.clear()
  })

  it("shows per-case progress only for --human on a TTY, while keeping --human redirected, --json TTY/redirected, and default JSON TTY at 0 stderr bytes with identical stdout", async () => {
    const base = await prepareDeterministicBaseline("seed-baseline", { exploreCases: 3 })
    roots.add(base.fixture.root)
    const cases = base.preparation.approved.explore_case_ids

    const humanTty = await runBaselineAlias(base.fixture, "human-tty", {
      flags: ["--human"],
      isTTY: true,
    })
    const humanPipe = await runBaselineAlias(base.fixture, "human-pipe", {
      flags: ["--human"],
      isTTY: false,
    })
    const jsonTty = await runBaselineAlias(base.fixture, "json-tty", {
      flags: ["--json"],
      isTTY: true,
    })
    const jsonPipe = await runBaselineAlias(base.fixture, "json-pipe", {
      flags: ["--json"],
      isTTY: false,
    })
    const defaultJsonTty = await runBaselineAlias(base.fixture, "default-json-tty", {
      flags: [],
      isTTY: true,
    })

    expect(humanTty.exitCode).toBe(0)
    expect(humanPipe.exitCode).toBe(0)
    expect(jsonTty.exitCode).toBe(0)
    expect(jsonPipe.exitCode).toBe(0)
    expect(defaultJsonTty.exitCode).toBe(0)

    // --human on TTY emits running + grading lines in exact order, newline-terminated, no ANSI/CR.
    expect(humanTty.progress).toBe(
      [
        `goppi baseline: [1/3] running ${cases[0]}`,
        `goppi baseline: [2/3] running ${cases[1]}`,
        `goppi baseline: [3/3] running ${cases[2]}`,
        `goppi baseline: [1/3] grading ${cases[0]}`,
        `goppi baseline: [2/3] grading ${cases[1]}`,
        `goppi baseline: [3/3] grading ${cases[2]}`,
        "",
      ].join("\n"),
    )
    expect(humanTty.stderr).toBe("")
    expect(normalizeHumanOutput(humanTty.stdout, "human-tty")).toBe(
      normalizeHumanOutput(humanPipe.stdout, "human-pipe"),
    )

    // --human redirected, --json TTY, --json redirected, and default JSON TTY all emit 0 stderr bytes.
    expect(humanPipe.progress).toBe("")
    expect(humanPipe.stderr).toBe("")
    expect(jsonTty.progress).toBe("")
    expect(jsonTty.stderr).toBe("")
    expect(jsonPipe.progress).toBe("")
    expect(jsonPipe.stderr).toBe("")
    expect(defaultJsonTty.progress).toBe("")
    expect(defaultJsonTty.stderr).toBe("")

    // All three JSON stdout outputs are single-line and semantically byte-identical.
    for (const run of [jsonTty, jsonPipe, defaultJsonTty]) {
      expect(run.stdout.endsWith("\n")).toBe(true)
      expect(run.stdout.trim().split("\n")).toHaveLength(1)
    }
    expect(normalizeJsonOutput(jsonTty.stdout, "json-tty")).toEqual(
      normalizeJsonOutput(jsonPipe.stdout, "json-pipe"),
    )
    expect(normalizeJsonOutput(defaultJsonTty.stdout, "default-json-tty")).toEqual(
      normalizeJsonOutput(jsonPipe.stdout, "json-pipe"),
    )
  })

  it("emits 0 progress bytes on pre-dispatch refusals, conflicting flags, and idempotent reruns of a completed alias", async () => {
    const base = await prepareDeterministicBaseline("refusal-seed", { exploreCases: 3 })
    roots.add(base.fixture.root)

    // Expired grant refusal on --human TTY -> 0 progress bytes.
    const expired = await runBaselineAlias(base.fixture, "expired-run", {
      flags: ["--human"],
      isTTY: true,
      grantOverrides: {
        authorized_at: "2020-01-01T00:00:00.000Z",
        expires_at: "2020-01-02T00:00:00.000Z",
      },
    })
    expect(expired.exitCode).toBe(3)
    expect(expired.progress).toBe("")

    // Conflicting --human --json flags on TTY -> CLI_USAGE_INVALID, 0 progress bytes.
    const conflict = await runBaselineAlias(base.fixture, "conflict-run", {
      flags: ["--human", "--json"],
      isTTY: true,
    })
    expect(conflict.exitCode).toBe(3)
    expect(conflict.progress).toBe("")

    // `-- --human` after separator -> rejected by exact args, 0 progress bytes.
    const dashDash = await runBaselineAlias(base.fixture, "dash-dash-run", {
      flags: ["--", "--human"],
      isTTY: true,
    })
    expect(dashDash.exitCode).toBe(3)
    expect(dashDash.progress).toBe("")

    // Completed alias rerun on --human TTY -> 0 progress bytes on second execution.
    const first = await runBaselineAlias(base.fixture, "rerun-completed", {
      flags: ["--human"],
      isTTY: true,
    })
    expect(first.exitCode).toBe(0)
    expect(first.progress).not.toBe("")

    const rerun = await invokeBaselineCli({
      root: base.fixture.root,
      alias: "rerun-completed",
      grantRelativePath: first.grantRelativePath,
      flags: ["--human"],
      isTTY: true,
    })
    expect(rerun.exitCode).toBe(0)
    expect(rerun.progress).toBe("")
    expect(rerun.stderr).toBe("")
    expect(rerun.stdout).toBe(first.stdout)
  })

  it("prints only started cases, stopped early notice, and finished grading on early stop (budget 1/3)", async () => {
    const base = await prepareDeterministicBaseline("early-stop-seed", { exploreCases: 3 })
    roots.add(base.fixture.root)
    const cases = base.preparation.approved.explore_case_ids

    const tty = await runBaselineAlias(base.fixture, "early-stop-tty", {
      flags: ["--human"],
      isTTY: true,
      maxFreshAttempts: 1,
    })
    const pipe = await runBaselineAlias(base.fixture, "early-stop-pipe", {
      flags: ["--human"],
      isTTY: false,
      maxFreshAttempts: 1,
    })

    expect(tty.exitCode).toBe(0)
    expect(pipe.exitCode).toBe(0)
    expect(tty.progress).toBe(
      [
        `goppi baseline: [1/3] running ${cases[0]}`,
        "goppi baseline: stopped early (rollout_budget); grading 1 finished case",
        `goppi baseline: [1/1] grading ${cases[0]}`,
        "",
      ].join("\n"),
    )
    expect(tty.progress).not.toContain("[2/3]")
    expect(tty.progress).not.toContain("[3/3]")
    expect(pipe.progress).toBe("")
    expect(normalizeHumanOutput(tty.stdout, "early-stop-tty")).toBe(
      normalizeHumanOutput(pipe.stdout, "early-stop-pipe"),
    )
  })

  it("stops cleanly on SIGINT mid-runner with exit code 130 and no later case or grading lines", async () => {
    const base = await prepareDeterministicBaseline("sigint-seed", { exploreCases: 3 })
    roots.add(base.fixture.root)
    const cases = base.preparation.approved.explore_case_ids

    const controller = new AbortController()
    let runnerCalls = 0
    const interrupted = await runBaselineAlias(base.fixture, "sigint-run", {
      flags: ["--human"],
      isTTY: true,
      controller,
      executor: createScriptedExecutor({
        onRunner: (request) => {
          runnerCalls += 1
          if (runnerCalls === 2) {
            controller.abort("SIGINT")
            return { kind: "unavailable", code: "ABORTED", retryable: false }
          }
          return completedObservation(request, "ok-answer")
        },
      }),
    })

    expect(interrupted.exitCode).toBe(130)
    expect(interrupted.progress).toBe(
      [
        `goppi baseline: [1/3] running ${cases[0]}`,
        `goppi baseline: [2/3] running ${cases[1]}`,
        "",
      ].join("\n"),
    )
    expect(interrupted.progress).not.toContain("[3/3]")
    expect(interrupted.progress).not.toContain("grading")
  })

  it("skips verifier progress for failed runner cases and sizes grading total to settled answers", async () => {
    const base = await prepareDeterministicBaseline("runner-fail-seed", { exploreCases: 3 })
    roots.add(base.fixture.root)
    const cases = base.preparation.approved.explore_case_ids

    let runnerCalls = 0
    const run = await runBaselineAlias(base.fixture, "runner-fail-run", {
      flags: ["--human"],
      isTTY: true,
      executor: createScriptedExecutor({
        onRunner: (request) => {
          runnerCalls += 1
          if (runnerCalls === 2) return failedRunnerObservation(request)
          return completedObservation(request, "ok-answer")
        },
      }),
    })

    expect(run.exitCode).toBe(0)
    expect(run.progress).toBe(
      [
        `goppi baseline: [1/3] running ${cases[0]}`,
        `goppi baseline: [2/3] running ${cases[1]}`,
        `goppi baseline: [3/3] running ${cases[2]}`,
        `goppi baseline: [1/2] grading ${cases[0]}`,
        `goppi baseline: [2/2] grading ${cases[2]}`,
        "",
      ].join("\n"),
    )
    expect(run.progress).not.toContain(`grading ${cases[1]}`)
  })

  it("stops emitting grading lines when verifier becomes unavailable mid-grading", async () => {
    const base = await prepareDeterministicBaseline("verifier-fail-seed", { exploreCases: 3 })
    roots.add(base.fixture.root)
    const cases = base.preparation.approved.explore_case_ids

    let verifierCalls = 0
    const run = await runBaselineAlias(base.fixture, "verifier-fail-run", {
      flags: ["--human"],
      isTTY: true,
      executor: createScriptedExecutor({
        onVerifier: (request) => {
          verifierCalls += 1
          if (verifierCalls === 2) {
            return { kind: "unavailable", code: "STORAGE_FAILED", retryable: false }
          }
          return completedObservation(request, verifierResponse(request))
        },
      }),
    })

    expect(run.exitCode).toBe(0)
    expect(run.progress).toBe(
      [
        `goppi baseline: [1/3] running ${cases[0]}`,
        `goppi baseline: [2/3] running ${cases[1]}`,
        `goppi baseline: [3/3] running ${cases[2]}`,
        `goppi baseline: [1/3] grading ${cases[0]}`,
        `goppi baseline: [2/3] grading ${cases[1]}`,
        "",
      ].join("\n"),
    )
    expect(run.progress).not.toContain(`[3/3] grading ${cases[2]}`)
  })

  it("survives closed stderr (EPIPE) and a throwing onProgress callback without affecting execution or sealed results", async () => {
    const base = await prepareDeterministicBaseline("resilience-seed", { exploreCases: 3 })
    roots.add(base.fixture.root)

    // Closed stderr (EPIPE) via createStderrAvailability.
    const fakeStderr = new EventEmitter()
    const isAvailable = createStderrAvailability(fakeStderr)
    let brokenProgress = ""
    let writeCount = 0
    const brokenStreamRun = await runBaselineAlias(base.fixture, "broken-stderr", {
      flags: ["--human"],
      isTTY: true,
      onBaselineProgress: createBaselineProgressReporter({
        write: (text) => {
          if (!isAvailable()) return
          writeCount += 1
          brokenProgress += text
          if (writeCount === 1) {
            fakeStderr.emit("error", Object.assign(new Error("broken pipe"), { code: "EPIPE" }))
          }
        },
        enabled: true,
        now: () => 0,
      }),
    })

    expect(brokenStreamRun.exitCode).toBe(0)
    expect(brokenProgress.split("\n").filter((line) => line.length > 0)).toHaveLength(1)
    expect(brokenStreamRun.stdout).toContain("Baseline complete:")

    // Throwing onProgress callback must be swallowed without altering execution or result.
    const throwingRun = await runBaselineAlias(base.fixture, "throwing-progress", {
      flags: ["--human"],
      isTTY: true,
      onBaselineProgress: () => {
        throw new Error("reporter exploded")
      },
    })
    expect(throwingRun.exitCode).toBe(0)
    expect(normalizeHumanOutput(throwingRun.stdout, "throwing-progress")).toBe(
      normalizeHumanOutput(brokenStreamRun.stdout, "broken-stderr"),
    )

    // Direct service-level check: throwing onProgress also leaves executeBaselineDiscovery intact.
    const directPrep = await prepareBaselineDiscovery({
      projectRoot: base.fixture.root,
      alias: "direct-throwing",
      plan: baselinePlan(base.fixture, "direct-throwing"),
    })
    scripted.executor = createScriptedExecutor()
    const directResult = await executeBaselineDiscovery({
      projectRoot: base.fixture.root,
      alias: "direct-throwing",
      authorization: baselineGrant(
        "direct-throwing",
        directPrep.input_binding_digest,
        directPrep.approved.explore_case_ids.length,
        0,
      ),
      now: new Date("2026-10-11T01:00:00.000Z"),
      onProgress: () => {
        throw new Error("boom")
      },
    })
    expect(directResult.status).toBe("complete")
    expect(directResult.observed_cases).toBe(3)
  })

  async function runBaselineAlias(
    fixture: Awaited<ReturnType<typeof prepareDeterministicBaseline>>["fixture"],
    alias: string,
    options: Readonly<{
      flags: readonly string[]
      isTTY: boolean
      maxFreshAttempts?: number
      grantOverrides?: Readonly<Partial<ReturnType<typeof baselineGrant>>>
      executor?: LocalNativeExecutor
      controller?: AbortController
      onBaselineProgress?: (event: BaselineProgressEvent) => void
    }>,
  ) {
    const preparation = await prepareBaselineDiscovery({
      projectRoot: fixture.root,
      alias,
      plan: baselinePlan(fixture, alias),
    })
    const nowMs = Date.now()
    const grant = {
      ...baselineGrant(
        alias,
        preparation.input_binding_digest,
        options.maxFreshAttempts ?? preparation.approved.explore_case_ids.length,
        0,
      ),
      authorized_at: new Date(nowMs - 60_000).toISOString(),
      expires_at: new Date(nowMs + 3_600_000).toISOString(),
      ...options.grantOverrides,
    }
    const grantRelativePath = `.goppi/authoring/${alias}.grant.json`
    const grantFullPath = join(fixture.root, grantRelativePath)
    await writeFile(grantFullPath, JSON.stringify(grant, null, 2), "utf8")
    await chmod(grantFullPath, 0o600)

    const result = await invokeBaselineCli({
      root: fixture.root,
      alias,
      grantRelativePath,
      flags: options.flags,
      isTTY: options.isTTY,
      ...(options.executor === undefined ? {} : { executor: options.executor }),
      ...(options.controller === undefined ? {} : { controller: options.controller }),
      ...(options.onBaselineProgress === undefined
        ? {}
        : { onBaselineProgress: options.onBaselineProgress }),
    })
    return { ...result, grantRelativePath }
  }

  async function invokeBaselineCli(input: {
    root: string
    alias: string
    grantRelativePath: string
    flags: readonly string[]
    isTTY: boolean
    executor?: LocalNativeExecutor
    controller?: AbortController
    onBaselineProgress?: (event: BaselineProgressEvent) => void
  }) {
    scripted.executor = input.executor ?? createScriptedExecutor()
    let progress = ""
    const controller = input.controller ?? new AbortController()
    const executeLocalCommand = createLocalCommandPort({
      signal: controller.signal,
      onBaselineProgress:
        input.onBaselineProgress ??
        createBaselineProgressReporter({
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
    const rawExitCode = await runCli(
      [
        "baseline",
        "execute",
        "--run",
        input.alias,
        "--authorization",
        input.grantRelativePath,
        ...input.flags,
      ],
      {
        cwd: input.root,
        env: {},
        platform: process.platform,
        nodeVersion: "26.15.1",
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
      exitCode: localCliExitCode(controller.signal, rawExitCode),
      stdout: output.stdout,
      stderr: output.stderr,
      progress,
    }
  }
})

function createScriptedExecutor(
  hooks: Readonly<{
    onRunner?: (
      request: AnyNativeProcessRequest,
    ) =>
      | ReturnType<LocalNativeExecutor["execute"]>
      | Awaited<ReturnType<LocalNativeExecutor["execute"]>>
    onVerifier?: (
      request: AnyNativeProcessRequest,
    ) =>
      | ReturnType<LocalNativeExecutor["execute"]>
      | Awaited<ReturnType<LocalNativeExecutor["execute"]>>
  }> = {},
): LocalNativeExecutor {
  return {
    execute: async (request) => {
      if (request.operation === "verifier") {
        if (hooks.onVerifier !== undefined) return hooks.onVerifier(request)
        return completedObservation(request, verifierResponse(request))
      }
      if (hooks.onRunner !== undefined) return hooks.onRunner(request)
      return completedObservation(request, "ok-answer")
    },
    recover: async () => ({ kind: "unavailable", code: "STORAGE_FAILED", retryable: true }),
  }
}

function verifierResponse(request: AnyNativeProcessRequest): string {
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

function failedRunnerObservation(request: AnyNativeProcessRequest) {
  const digest = (value: string) =>
    `sha256:${createHash("sha256").update(value, "utf8").digest("hex")}`
  return {
    kind: "observed" as const,
    process: { kind: "completed" as const, exitCode: 1, stdout: "", stderr: "runner failed" },
    output: capturedOutput("", "runner failed"),
    cleanup: "complete" as const,
    receipt: sealNativeProcessReceipt({
      schema: "goppi.native_process_receipt.v1",
      backend: "native",
      evidence_class: "trusted_local_operator_observation",
      attempt_id: request.attempt_id,
      request_digest: calculateAnyNativeRequestDigest(request),
      executable_digest: request.executable.content_digest,
      executable_source: "verified_host_system_path",
      profile_identity_digest: request.profile_identity_digest,
      snapshot_digest: request.harness_snapshot.source_digest,
      platform: process.platform === "darwin" ? "darwin" : "linux",
      architecture: process.arch,
      process_instance_id: null,
      observed_pid: null,
      observed_pgid: null,
      observed_start_token: null,
      termination_reason: "completed",
      exit_code: 1,
      exit_signal: null,
      output_available: true,
      stdout: { bytes: 0, digest: digest(""), truncated: false },
      stderr: {
        bytes: Buffer.byteLength("runner failed"),
        digest: digest("runner failed"),
        truncated: false,
      },
      observed_started_at: "2026-10-11T01:00:00.000Z",
      observed_finished_at: "2026-10-11T01:00:01.000Z",
      duration_ms: 1_000,
    }),
  }
}

function normalizeHumanOutput(stdout: string, alias: string): string {
  return stdout.replaceAll(alias, "<alias>").replaceAll(/sha256:[a-f0-9]{64}/g, "sha256:<digest>")
}

function normalizeJsonOutput(stdout: string, alias: string): unknown {
  return JSON.parse(
    stdout.replaceAll(alias, "<alias>").replaceAll(/sha256:[a-f0-9]{64}/g, "sha256:<digest>"),
  )
}
