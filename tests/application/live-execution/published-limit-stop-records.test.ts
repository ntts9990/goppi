import { createHash, randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import {
  type ApplicationCommandRequest,
  sealApplicationCommandResult,
} from "../../../src/application/command-contracts.js"
import { renderApplicationCommand } from "../../../src/application/command-presentation.js"
import { runLocalNativeCycle } from "../../../src/application/live-execution/cycle.js"
import {
  type LocalNativeExecutor,
  sealNativeProcessReceipt,
  validateAnyNativeProcessRequest,
} from "../../../src/runtime/native-contracts.js"
import { capturedOutput } from "../../runtime/captured-output.js"
import { runStoredCommand } from "./fake-provider-project.js"
import { preparePairedTrajectoryCycleFixture } from "./paired-trajectory-fixture.js"

let root: string
let v2PairedRoot: string

/** The capture script beside `goppi-0.0.5-compatible-endpoint` made these records. */
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "goppi-published-limit-stops-"))
  const fixture = JSON.parse(
    await readFile(
      new URL("../../fixtures/stdout-limit-records/goppi-0.0.5.json", import.meta.url),
      "utf8",
    ),
  ) as { producer: unknown; files: Record<string, string> }
  expect(fixture.producer).toEqual({ package: "@ntts9990/goppi", version: "0.0.5" })
  for (const [path, text] of Object.entries(fixture.files)) {
    await mkdir(dirname(join(root, path)), { recursive: true, mode: 0o700 })
    await writeFile(join(root, path), text, { mode: 0o600 })
  }
  await writeFile(join(root, "unused-grant.json"), "{}", { mode: 0o600 })

  v2PairedRoot = await mkdtemp(join(tmpdir(), "goppi-v2-limit-stops-"))
  const paired = await preparePairedTrajectoryCycleFixture(v2PairedRoot, {
    exploreCases: 2,
    confirmCases: 1,
    repeats: 2,
  })
  const firstArm = paired.plan.arm_schedule.stages.find(({ stage }) => stage === "same_batch")
    ?.repeats[0]?.first_arms[0]
  if (firstArm === undefined) throw new Error("expected a first arm for the same_batch fixture")
  let firstSnapshot: string | undefined
  const stdoutLimitExecutor: LocalNativeExecutor = {
    execute: async (raw, options) => {
      const checked = validateAnyNativeProcessRequest(raw)
      if (!checked.ok) return { kind: "unavailable", code: checked.code, retryable: false }
      const req = checked.request
      if (req.operation === "runner") {
        firstSnapshot ??= req.harness_snapshot.source_digest
        const isFirstSnapshot = req.harness_snapshot.source_digest === firstSnapshot
        const isBaseline = firstArm === "baseline" ? isFirstSnapshot : !isFirstSnapshot
        if (isBaseline) {
          const digest = (value: string) =>
            `sha256:${createHash("sha256").update(value).digest("hex")}`
          return {
            kind: "observed",
            process: { kind: "output_limit", exitCode: null, stdout: "", stderr: "" },
            output: capturedOutput(""),
            cleanup: "complete",
            receipt: sealNativeProcessReceipt({
              schema: "goppi.native_process_receipt.v1",
              backend: "native",
              evidence_class: "trusted_local_operator_observation",
              attempt_id: req.attempt_id,
              request_digest: checked.requestDigest,
              executable_digest: req.executable.content_digest,
              executable_source: "verified_host_system_path",
              profile_identity_digest: req.profile_identity_digest,
              snapshot_digest: req.harness_snapshot.source_digest,
              platform: process.platform === "linux" ? "linux" : "darwin",
              architecture: process.arch,
              process_instance_id: randomUUID(),
              observed_pid: 1,
              observed_pgid: 1,
              observed_start_token: "fixture-limit",
              termination_reason: "output_limit",
              exit_code: null,
              exit_signal: null,
              output_available: true,
              stdout: { bytes: 65536, digest: digest(""), truncated: true },
              stderr: { bytes: 0, digest: digest(""), truncated: false },
              observed_started_at: "2026-10-18T00:00:00.000Z",
              observed_finished_at: "2026-10-18T00:00:01.000Z",
              duration_ms: 1_000,
            }),
          }
        }
      }
      return paired.executor.execute(raw, options)
    },
    recover: paired.executor.recover,
  }
  await runLocalNativeCycle({
    forSelfImprovementGate: true,
    projectRoot: v2PairedRoot,
    plan: paired.plan,
    runAlias: "stored-paired",
    pauseAfterStage: "same_batch",
    resolveCredential: paired.resolveCredential,
    nativeExecutor: stdoutLimitExecutor,
  })
})

afterAll(async () => {
  await rm(root, { recursive: true, force: true })
  await rm(v2PairedRoot, { recursive: true, force: true })
})

async function humanText(
  projectRoot: string,
  command: ApplicationCommandRequest["command"],
  args: readonly string[],
) {
  return renderApplicationCommand(await runStoredCommand(projectRoot, command, args))
}

const BASELINE = ["--run", "stored-baseline"]
const PAIRED = ["--run", "stored-paired"]

describe("runs in which the stdout limit stopped a correct answer", () => {
  it("refuses the published 0.0.5 paired run whose plan uses removed measurement_policy.v1", async () => {
    const gated = await runStoredCommand(root, "gate", PAIRED)
    expect(gated).toMatchObject({
      status: "refused",
      exit_code: 3,
      data: {
        failure_code: "VERSION_NOT_READ",
        remediation: "Read the run with goppi 0.0.6. For a new test, write a new plan.",
      },
    })
  })

  it.each<[string, "paired" | "baseline", ApplicationCommandRequest["command"], string[], string]>([
    ["run show", "paired", "run", ["show", ...PAIRED], "baseline 1 attempt, candidate 0 attempts"],
    ["gate", "paired", "gate", PAIRED, "baseline 1 attempt, candidate 0 attempts"],
    ["report", "paired", "report", PAIRED, "baseline 1 attempt, candidate 0 attempts"],
    ["baseline inspect", "baseline", "baseline", ["inspect", ...BASELINE], "2 attempts"],
    // A completed alias returns its stored result, so `execute` shows old records too.
    [
      "baseline execute",
      "baseline",
      "baseline",
      ["execute", ...BASELINE, "--authorization", "unused-grant.json"],
      "2 attempts",
    ],
  ])("say so in goppi %s", async (_name, target, command, args, attempts) => {
    const text = await humanText(target === "paired" ? v2PairedRoot : root, command, args)
    // This version did not count images, so the screen does not say that there were none.
    expect(text).not.toMatch(/image/iu)
    expect(text).toContain(
      `Stopped by the stdout limit: ${attempts}. The limit is resources.stdout_bytes in the plan (65536 bytes).`,
    )
    expect(text).toContain("Goppi stopped these attempts before the end and counts them as failed,")
  })

  it.each([
    ["better", true],
    ["worse", true],
    ["unchanged", true],
    ["incomplete", false],
    ["not_measured", false],
  ] as const)(
    "warn about the comparison for the observed change %s: %s, without a comparison result",
    async (observedChange, warns) => {
      const shown = await runStoredCommand(v2PairedRoot, "gate", PAIRED)
      const none = { checked: 4, not_checked: 0, stopped_before_answer: 0, output_limit: 0 }
      const rest = { before_output_limit: 0, limit_unknown: 0, other_cut_responses: 0 }
      const data = {
        ...(shown.data as Readonly<Record<string, unknown>>),
        observed_change: observedChange,
        comparison_result: "not_available",
        comparison_result_reason: "stage_closed",
        cut_answers: {
          baseline: { ...none, ...rest, output_limit: 4 },
          candidate: { ...none, ...rest },
        },
      }
      const { content_digest: _digest, ...result } = shown
      const text = renderApplicationCommand(sealApplicationCommandResult({ ...result, data }))
      expect(text).toContain("Cut answers: baseline 4 of 4, candidate 0 of 4.")
      expect(text.includes("Caution: the baseline has more cut answers.")).toBe(warns)
      expect(text.includes("They can change the comparison result.")).toBe(warns)
    },
  )
})
