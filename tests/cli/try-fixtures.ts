/**
 * Shared by the `goppi try` tests: captured output, a fake Docker CLI beside the working
 * directory, a command service that runs the real steps and answers `cycle` and `report` with a
 * canned completed run, and the process helpers the signal and rerun tests need.
 */

import { spawnSync } from "node:child_process"
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, afterEach, expect } from "vitest"

import type { ApplicationCommandRequest } from "../../src/application/command-contracts.js"
import { refuseLiveCommand } from "../../src/application/live-command.js"
import {
  createLocalDockerCommandPort,
  inspectLocalDockerImages,
} from "../../src/application/live-execution/command.js"
import type { LocalCommandOutcome, LocalCommandPort } from "../../src/application/local-command.js"
import { createApplicationCommandService } from "../../src/application/orchestration/command-service.js"
import {
  refuseSyntheticExampleCredential,
  type SyntheticExampleServiceOptions,
} from "../../src/cli/synthetic-example.js"
import { runTry, type TryDependencies } from "../../src/cli/try.js"

export type Capture = { stdout: string; stderr: string }

export function capture(): Capture {
  return { stdout: "", stderr: "" }
}

export function context(
  output: Capture,
  cwd: string,
  env: Record<string, string | undefined> = {},
) {
  return {
    cwd,
    env: { GOPPI_DOCKER_EXECUTABLE: dockerFor(cwd), ...env },
    stdout: (text: string) => {
      output.stdout += text
    },
    stderr: (text: string) => {
      output.stderr += text
    },
  }
}

const ownedDirectories = new Set<string>()

export async function directory(): Promise<string> {
  const cwd = await mkdtemp(join(tmpdir(), "goppi-try-test-"))
  ownedDirectories.add(cwd)
  return cwd
}

/**
 * A stand-in Docker CLI that answers `image inspect <image>` with that image's repo digest, which
 * is all `goppi try`'s preflight and `config docker-plan seal` ask of Docker. It lives beside the
 * working directory so the directory tests can still see what was written into it.
 */
export function dockerFor(cwd: string): string {
  return join(cwd, "..", `${cwd.split("/").at(-1)}-docker`)
}

export function fakeDocker(
  cwd: string,
  { createService }: Pick<TryDependencies, "createService"> = {
    createService: () => {
      throw new Error("this test does not reach the run")
    },
  },
): TryDependencies {
  const docker = dockerFor(cwd)
  const ready = writeFakeDocker(docker)
  return {
    createService,
    inspectDocker: async (images, executable) => {
      await ready
      await inspectLocalDockerImages(images, executable)
    },
  }
}

/** For tests of post-preflight behavior; the real preflight remains covered separately. */
export function fakeDockerWithPreparedPreflight(
  cwd: string,
  service?: Pick<TryDependencies, "createService">,
): TryDependencies {
  const dependencies = fakeDocker(cwd, service)
  return {
    ...dependencies,
    inspectDocker: async () => {
      await writeFakeDocker(dockerFor(cwd))
    },
  }
}

/**
 * Each fake Docker CLI is written once. Two runs in one working directory share its path, and
 * writing it again while the other run executes it would truncate the script under that run.
 */
const fakeDockers = new Map<string, Promise<void>>()

async function cleanupOwnedDirectories(): Promise<void> {
  const failures: unknown[] = []
  for (const cwd of ownedDirectories) {
    const docker = dockerFor(cwd)
    const pending = fakeDockers.get(docker)
    if (pending !== undefined) {
      try {
        await pending
      } catch (cause) {
        failures.push(cause)
      }
    }
    const removed = await Promise.allSettled([
      rm(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }),
      rm(docker, { force: true }),
    ])
    if (removed.every((result) => result.status === "fulfilled")) {
      ownedDirectories.delete(cwd)
      fakeDockers.delete(docker)
    }
    for (const result of removed) {
      if (result.status === "rejected") failures.push(result.reason)
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, "try fixture cleanup failed")
}

afterEach(cleanupOwnedDirectories)
afterAll(cleanupOwnedDirectories)

function writeFakeDocker(path: string): Promise<void> {
  let written = fakeDockers.get(path)
  if (written === undefined) {
    written = (async () => {
      await writeFile(path, `#!/bin/sh\nprintf '["%s"]\\n' "$3"\n`)
      await chmod(path, 0o700)
    })()
    fakeDockers.set(path, written)
  }
  return written
}

/** The fake Docker's preflight, with `during` run while it is inspecting the image. */
export function slowPreflight(
  cwd: string,
  during: () => Promise<void>,
  service: Pick<TryDependencies, "createService"> = recordingService(),
): TryDependencies {
  const docker = fakeDocker(cwd, service)
  return {
    ...docker,
    inspectDocker: async (images, executable, signal) => {
      await during()
      await docker.inspectDocker?.(images, executable, signal)
    },
  }
}

/** Runs the default goppi try in `cwd` to completion, as the run a later one finds there. */
export async function completedTry(
  cwd: string,
  dependencies = fakeDocker(cwd, recordingService()),
): Promise<void> {
  const output = capture()
  const exitCode = await runTry(["--json"], context(output, cwd), dependencies)
  // A refusal's JSON names its failure code and remediation, which the exit code alone does not.
  expect(exitCode, output.stdout).toBe(0)
}

export function refusingDocker(): TryDependencies {
  return {
    createService: () => {
      throw new Error("a usage error must not reach the run")
    },
    inspectDocker: async () => {
      throw new Error("a usage error must not reach Docker")
    },
  }
}

/**
 * The real command service for every step but `cycle` and `report`, which need a Docker run; those
 * answer with a canned completed run so the output can be checked without one. `after` runs once
 * each command has finished and before goppi try sees its result.
 */
export function recordingService(
  overrides: Partial<Record<"cycle" | "report", LocalCommandOutcome>> = {},
  after: (request: ApplicationCommandRequest) => void | Promise<void> = () => {},
  alterLocalOutput?: (
    request: ApplicationCommandRequest,
    outcome: LocalCommandOutcome,
  ) => LocalCommandOutcome,
) {
  const requests: ApplicationCommandRequest[] = []
  const options: SyntheticExampleServiceOptions[] = []
  const createService = (serviceOptions: SyntheticExampleServiceOptions) => {
    options.push(serviceOptions)
    const real = examplePort(serviceOptions)
    const port: LocalCommandPort = async (request) => {
      if (request.command === "cycle") return overrides.cycle ?? runView("cycle")
      if (request.command === "report") return overrides.report ?? runView("report")
      const outcome = await real(request)
      return alterLocalOutput?.(request, outcome) ?? outcome
    }
    const service = createApplicationCommandService({
      executeLiveCommand: refuseLiveCommand,
      executeLocalCommand: port,
    })
    return async (request: ApplicationCommandRequest) => {
      requests.push(request)
      const result = await service(request)
      await after(request)
      return result
    }
  }
  return { requests, options, createService }
}

/** The real local command port, as `goppi try` builds it: no credential, the given Docker CLI. */
export function examplePort(options: SyntheticExampleServiceOptions): LocalCommandPort {
  return createLocalDockerCommandPort({
    resolveCredential: refuseSyntheticExampleCredential,
    ...(options.dockerExecutable === undefined
      ? {}
      : { dockerExecutable: options.dockerExecutable }),
  })
}

export function refused(
  failureCode: string,
  remediation = "Inspect the Docker daemon.",
): LocalCommandOutcome {
  return {
    status: "refused",
    code: "COMMAND_FAILED",
    exit_code: 3,
    data: { failure_code: failureCode, remediation },
  }
}

/** Puts the approval back to the unfilled template `goppi init example` writes. */
export function templateApproval(text: string): string {
  const approval = JSON.parse(text)
  return `${JSON.stringify({
    ...approval,
    reviewer_id: "TODO",
    decided_at: "TODO",
    leakage_checklist: {
      no_solution_diffs: false,
      no_hidden_verifier_in_authoring: false,
      split_fixed_before_candidate_results: false,
      private_confirm_separated: false,
    },
  })}\n`
}

export function runView(
  action: "cycle" | "report",
  overrides: Readonly<Record<string, unknown>> = {},
): LocalCommandOutcome {
  return {
    status: "success",
    code: "COMMAND_COMPLETED",
    exit_code: 0,
    data: {
      schema: "goppi.local_run_view.v1",
      action,
      run_id: `sha256:${"a".repeat(64)}`,
      run_alias: "try-1",
      command_completed: true,
      classification: "improvement_observed",
      quality_exit_code: 4,
      profile: "synthetic_conformance",
      observed_change: "better",
      accounting: {
        paired: 36,
        missing: 0,
        effects: [{ estimate: 1 }],
        cost: { status: "not_measured" },
        duration: { status: "measured", milliseconds: 1200 },
      },
      limitations: [
        "Synthetic conformance only; this is not model efficacy or customer ROI evidence.",
      ],
      next_action: "Run goppi report --run try-1 --human.",
      ...(action === "report" ? { markdown: "# canned report\n" } : {}),
      ...overrides,
    },
  }
}

/** The pid of a process that has already exited. */
export function deadPid(): number {
  const child = spawnSync(process.execPath, ["-e", ""])
  if (child.pid === undefined) throw new Error("no child pid")
  return child.pid
}

export function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export async function waitForPidOrCompletion<T>(
  path: string,
  completion: Promise<T>,
): Promise<
  | Readonly<{ kind: "started"; pid: number }>
  | Readonly<{ kind: "completed"; result: T }>
  | Readonly<{ kind: "rejected"; reason: unknown }>
  | Readonly<{ kind: "timed_out"; timeoutMs: number }>
> {
  const timeoutMs = 15_000
  let stopped = false
  let timeout: ReturnType<typeof setTimeout> | undefined
  const marker = (async () => {
    while (!stopped) {
      const text = await readFile(path, "utf8").catch(() => "")
      if (text.trim().length > 0) {
        return { kind: "started", pid: Number(text.trim()) } as const
      }
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    return undefined
  })()
  const settled = completion.then(
    (result) => ({ kind: "completed", result }) as const,
    (reason: unknown) => ({ kind: "rejected", reason }) as const,
  )
  const deadline = new Promise<Readonly<{ kind: "timed_out"; timeoutMs: number }>>((resolve) => {
    timeout = setTimeout(() => resolve({ kind: "timed_out", timeoutMs }), timeoutMs)
  })

  try {
    const observed = await Promise.race([marker, settled, deadline])
    if (observed === undefined) throw new Error("the PID marker wait stopped without a result")
    return observed
  } finally {
    stopped = true
    if (timeout !== undefined) clearTimeout(timeout)
  }
}
