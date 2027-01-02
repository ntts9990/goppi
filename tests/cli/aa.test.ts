import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { LocalExecutionCancellationError } from "../../src/application/live-execution/cancellation.js"
import {
  executeLocalAaCommand,
  LocalAaCommandInputError,
} from "../../src/application/local-aa/command.js"
import { LocalAaError } from "../../src/application/local-aa/errors.js"
import { runAa } from "../../src/cli/aa.js"

vi.mock("../../src/application/local-aa/command.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/application/local-aa/command.js")>()),
  executeLocalAaCommand: vi.fn(),
}))

const SUMMARY_BYTES =
  '{"aa_run_id":"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","alias":"golden","artifacts":{"completion":".goppi/aa-pairs/golden/completed.json","enrollment":".goppi/aa-pairs/golden/enrollment.json","plan":".goppi/aa-pairs/golden/plan.json","result":".goppi/aa-pairs/golden/result.json"},"complete_pairs":1,"completion_digest":"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","descriptive_interval":{"estimate":0,"high":0,"level":0.95,"low":0},"execution_assurance":{"assurance_scope":"single_project_same_harness_execution","confirmation_authorized":false,"distinct_runner_container_ids":2,"distinct_verifier_container_ids":2,"empirical_aa_calibration":false,"evidence_class":"trusted_local_operator_observation","merge_authorized":false,"operator_independence":"not_established","process_separation":"observed","profile":"conformance_only","revert_authorized":false,"same_harness_bytes":true,"scorer_independence":"not_established","started_runner_attempts":2,"started_verifier_attempts":2,"statistical_independence":"not_established"},"limitations":["conformance_only_not_model_calibration","local_integrity_not_external_attestation","statistical_independence_not_established","total_final_artifact_erasure_not_detectable"],"missing_pairs":0,"paired_counts":{"fail_fail":0,"fail_pass":0,"pass_fail":0,"pass_pass":1},"planned_pairs":1,"result_digest":"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","schema":"goppi.local_aa_pair_summary.v1","status":"complete","target_improvement":{"minimum_meaningful_improvement":0.1,"minimum_pairs":1,"read":"fail"},"terminal_reason":"completed"}\n'
const SUMMARY = JSON.parse(SUMMARY_BYTES) as Awaited<ReturnType<typeof executeLocalAaCommand>>
const ENVELOPE_BYTES = `{"data":${SUMMARY_BYTES.slice(0, -1)},"schema":"goppi.local_aa_command_result.v1","status":"success"}\n`
const HUMAN_BYTES =
  "A/A conformance: complete (1/1 pairs).\nSame harness on both arms; this does not measure model improvement.\nPrivate data access: unknown. The record does not show whether the evaluated program could read the hidden answers and the signing key. Read this as possible. Look for copied private data in the answers before you rely on this result.\n"
const HELP_BYTES =
  "goppi aa --plan <project-relative-private.json> --run <safe-alias> --for-self-improvement-gate [--json|--human|--json-envelope]\ngoppi aa --run <safe-alias> --finalize-existing-result [--json|--human|--json-envelope]\nRuns same-harness A/A conformance with native processes by default. This checks execution conformance and does not measure model improvement.\n"
const INPUT_REFUSAL_BYTES =
  '{"code":"LOCAL_AA_INPUT_INVALID","schema":"goppi.local_aa_command_result.v1","status":"refused"}\n'
const COMMAND_FAILED_BYTES =
  '{"code":"LOCAL_AA_COMMAND_FAILED","schema":"goppi.local_aa_command_result.v1","status":"refused"}\n'
const COMMAND_ARGS = [
  "--plan",
  ".goppi/private.json",
  "--run",
  "golden",
  "--for-self-improvement-gate",
] as const
const execute = vi.mocked(executeLocalAaCommand)

beforeEach(() => {
  execute.mockReset()
  execute.mockResolvedValue(SUMMARY)
})

afterEach(() => {
  vi.restoreAllMocks()
})

async function invoke(args: readonly string[]) {
  const output: string[] = []
  const exit = await runAa(args, { cwd: "/project", stdout: (text) => output.push(text) })
  return { exit, bytes: output.join("") }
}

describe("installed A/A command", () => {
  it("prints exact help without taking terminal signals", async () => {
    const on = vi.spyOn(process, "on")
    expect(await invoke(["--help"])).toEqual({ exit: 0, bytes: HELP_BYTES })
    expect(on).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })

  it.each([
    ["default", [], SUMMARY_BYTES],
    ["json", ["--json"], SUMMARY_BYTES],
    ["human", ["--human"], HUMAN_BYTES],
    ["envelope", ["--json-envelope"], ENVELOPE_BYTES],
  ] as const)("preserves exact %s success bytes", async (_label, format, bytes) => {
    expect(await invoke([...COMMAND_ARGS, ...format])).toEqual({ exit: 0, bytes })
    expect(execute).toHaveBeenCalledWith({
      projectRoot: "/project",
      args: COMMAND_ARGS,
      signal: expect.any(AbortSignal),
    })
  })

  it.each([
    ["default", [], INPUT_REFUSAL_BYTES],
    ["json", ["--json"], INPUT_REFUSAL_BYTES],
    ["envelope", ["--json-envelope"], INPUT_REFUSAL_BYTES],
    ["human", ["--human"], "A/A conformance refused: LOCAL_AA_INPUT_INVALID.\n"],
  ] as const)("preserves exact %s input-refusal bytes", async (_label, format, bytes) => {
    execute.mockRejectedValue(new LocalAaCommandInputError())
    expect(await invoke(["--plan", "../private-secret", "--run", "golden", ...format])).toEqual({
      exit: 3,
      bytes,
    })
    expect(bytes).not.toContain("private-secret")
  })

  it.each([
    ["json first", ["--json", "--human"], INPUT_REFUSAL_BYTES],
    ["human first", ["--human", "--json"], "A/A conformance refused: LOCAL_AA_INPUT_INVALID.\n"],
  ] as const)("keeps first-format refusal for multiple flags: %s", async (_label, flags, bytes) => {
    expect(await invoke([...COMMAND_ARGS, ...flags])).toEqual({ exit: 3, bytes })
    expect(execute).not.toHaveBeenCalled()
  })

  it("tells a person what to do when the pair's runner program changed", async () => {
    execute.mockRejectedValue(new LocalAaError("LOCAL_AA_RUNNER_PROGRAM_CHANGED"))
    const human = await invoke([...COMMAND_ARGS, "--human"])
    expect(human.exit).toBe(3)
    expect(human.bytes).toContain("A/A conformance refused: LOCAL_AA_RUNNER_PROGRAM_CHANGED.\n")
    expect(human.bytes).toContain("or start a new A/A alias.")
    // The JSON forms keep their exact code-only shape.
    expect(await invoke([...COMMAND_ARGS, "--json"])).toEqual({
      exit: 3,
      bytes:
        '{"code":"LOCAL_AA_RUNNER_PROGRAM_CHANGED","schema":"goppi.local_aa_command_result.v1","status":"refused"}\n',
    })
  })

  it.each([
    [new LocalAaError("LOCAL_AA_BUSY"), "LOCAL_AA_BUSY"],
    [new LocalExecutionCancellationError("LOCAL_EXECUTION_CANCELLED"), "LOCAL_EXECUTION_CANCELLED"],
  ] as const)("preserves a known sanitized code %s", async (failure, code) => {
    execute.mockRejectedValue(failure)
    expect(await invoke(COMMAND_ARGS)).toEqual({
      exit: 3,
      bytes: `{"code":"${code}","schema":"goppi.local_aa_command_result.v1","status":"refused"}\n`,
    })
  })

  it("maps an unknown failure without exposing its message or stack", async () => {
    execute.mockRejectedValue(new Error("PRIVATE_CANARY"))
    expect(await invoke(COMMAND_ARGS)).toEqual({ exit: 3, bytes: COMMAND_FAILED_BYTES })
  })

  it.each([
    ["SIGINT", "SIGTERM", 130],
    ["SIGTERM", "SIGINT", 143],
  ] as const)(
    "prints the result, keeps the first %s, and removes both listeners",
    async (first, second, exit) => {
      const listeners = new Map<"SIGINT" | "SIGTERM", () => void>()
      const removed: ["SIGINT" | "SIGTERM", () => void][] = []
      vi.spyOn(process, "on").mockImplementation(((signal: string, listener: () => void) => {
        if (signal === "SIGINT" || signal === "SIGTERM") listeners.set(signal, listener)
        return process
      }) as typeof process.on)
      vi.spyOn(process, "off").mockImplementation(((signal: string, listener: () => void) => {
        if (signal === "SIGINT" || signal === "SIGTERM") removed.push([signal, listener])
        return process
      }) as typeof process.off)
      let resolveCommand!: (summary: typeof SUMMARY) => void
      execute.mockImplementation(
        () => new Promise((resolve) => (resolveCommand = resolve as typeof resolveCommand)),
      )

      const pending = invoke(COMMAND_ARGS)
      expect([...listeners.keys()].sort()).toEqual(["SIGINT", "SIGTERM"])
      listeners.get(first)?.()
      listeners.get(second)?.()
      resolveCommand(SUMMARY)

      expect(await pending).toEqual({ exit, bytes: SUMMARY_BYTES })
      expect(removed).toEqual([
        ["SIGINT", listeners.get("SIGINT")],
        ["SIGTERM", listeners.get("SIGTERM")],
      ])
      expect(execute.mock.calls[0]?.[0].signal?.reason).toBe(first)
    },
  )

  it.each([
    ["SIGINT", "SIGTERM", 130],
    ["SIGTERM", "SIGINT", 143],
  ] as const)(
    "keeps %s exit precedence when the pending command refuses cancellation",
    async (first, second, exit) => {
      const listeners = new Map<"SIGINT" | "SIGTERM", () => void>()
      const removed: ["SIGINT" | "SIGTERM", () => void][] = []
      vi.spyOn(process, "on").mockImplementation(((signal: string, listener: () => void) => {
        if (signal === "SIGINT" || signal === "SIGTERM") listeners.set(signal, listener)
        return process
      }) as typeof process.on)
      vi.spyOn(process, "off").mockImplementation(((signal: string, listener: () => void) => {
        if (signal === "SIGINT" || signal === "SIGTERM") removed.push([signal, listener])
        return process
      }) as typeof process.off)
      let rejectCommand!: (failure: LocalExecutionCancellationError) => void
      execute.mockImplementation(() => new Promise((_resolve, reject) => (rejectCommand = reject)))

      const pending = invoke(COMMAND_ARGS)
      expect([...listeners.keys()].sort()).toEqual(["SIGINT", "SIGTERM"])
      listeners.get(first)?.()
      listeners.get(second)?.()
      rejectCommand(new LocalExecutionCancellationError("LOCAL_EXECUTION_CANCELLED"))

      expect(await pending).toEqual({
        exit,
        bytes:
          '{"code":"LOCAL_EXECUTION_CANCELLED","schema":"goppi.local_aa_command_result.v1","status":"refused"}\n',
      })
      expect(removed).toEqual([
        ["SIGINT", listeners.get("SIGINT")],
        ["SIGTERM", listeners.get("SIGTERM")],
      ])
      expect(execute.mock.calls[0]?.[0].signal?.reason).toBe(first)
    },
  )
})
