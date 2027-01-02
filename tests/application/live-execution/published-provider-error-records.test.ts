import { createHash, randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { loadRunSummarySource } from "../../../scripts/run-summary-table/load.js"
import { buildRunSummaryTable, renderMarkdown } from "../../../scripts/run-summary-table/table.js"
import { renderApplicationCommand } from "../../../src/application/command-presentation.js"
import { runLocalNativeCycle } from "../../../src/application/live-execution/cycle.js"
import {
  type LocalNativeExecutor,
  sealNativeProcessReceipt,
  validateAnyNativeProcessRequest,
} from "../../../src/runtime/native-contracts.js"
import { capturedOutput } from "../../runtime/captured-output.js"
import {
  commandOutput,
  filesWithProviderText,
  providerTextIn,
  QUOTED_KEY,
  quotedKeyMessage,
} from "../../support/provider-text-scan.js"
import { runStoredCommand } from "./fake-provider-project.js"
import { preparePairedTrajectoryCycleFixture } from "./paired-trajectory-fixture.js"

const RUN = ["--run", "stored-paired"]
const roots: string[] = []

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

/** Writes a project as the published version left it. `capture.ts` beside the file made it. */
async function publishedProject(version: string) {
  const fixture = JSON.parse(
    await readFile(
      new URL(`../../fixtures/provider-error-records/goppi-${version}.json`, import.meta.url),
      "utf8",
    ),
  ) as { producer: unknown; files: Record<string, string> }
  expect(fixture.producer).toEqual({ package: "@ntts9990/goppi", version })
  const work = await mkdtemp(join(tmpdir(), "goppi-published-provider-errors-"))
  roots.push(work)
  const root = join(work, "project")
  for (const [path, text] of Object.entries(fixture.files)) {
    await mkdir(dirname(join(root, path)), { recursive: true, mode: 0o700 })
    await writeFile(join(root, path), text, { mode: 0o600 })
  }
  return { work, root, files: Object.entries(fixture.files) }
}

describe.each(["0.0.3", "0.0.5"])("a run that the published Goppi %s stored", (version) => {
  it("refuses the removed measurement_policy.v1 run with VERSION_NOT_READ and never leaks provider text", async () => {
    const { work, root, files } = await publishedProject(version)
    // The old records do hold the text, in the result and in each of the two runner observations.
    expect((await filesWithProviderText(root)).found).toHaveLength(3)

    const reportResult = await runStoredCommand(root, "report", RUN)
    expect(reportResult).toMatchObject({
      status: "refused",
      exit_code: 3,
      data: {
        failure_code: "VERSION_NOT_READ",
        remediation: "Read the run with goppi 0.0.6. For a new test, write a new plan.",
      },
    })
    const exported = join(work, "exported")
    const exportResult = await runStoredCommand(root, "run", [
      "export-paired",
      ...RUN,
      "--output",
      exported,
    ])
    expect(exportResult).toMatchObject({
      status: "refused",
      exit_code: 3,
      data: { failure_code: "VERSION_NOT_READ" },
    })
    const outputs = [
      { text: JSON.stringify(reportResult) + renderApplicationCommand(reportResult) },
      { text: JSON.stringify(exportResult) + renderApplicationCommand(exportResult) },
      await commandOutput(root, "run", ["show", ...RUN, "--include-attempts"]),
      await commandOutput(root, "run", ["show", ...RUN]),
      await commandOutput(root, "run", ["state", ...RUN]),
      await commandOutput(root, "run", ["diagnose", ...RUN]),
    ]
    expect(outputs.map((output) => output.text).flatMap(providerTextIn)).toEqual([])

    // Refusing an older record does not rewrite it.
    for (const [path, text] of files) expect(await readFile(join(root, path), "utf8")).toBe(text)
  })
})

describe("a v2-policy run whose stored runner records failed with provider errors", () => {
  it("shows the kind and the status code of its provider errors, and never their text", async () => {
    const work = await mkdtemp(join(tmpdir(), "goppi-v2-provider-errors-"))
    roots.push(work)
    const root = join(work, "project")
    await mkdir(root, { recursive: true, mode: 0o700 })
    const paired = await preparePairedTrajectoryCycleFixture(root, {
      exploreCases: 1,
      confirmCases: 1,
      repeats: 1,
    })
    const providerMessages = [
      `401 Unauthorized: ${quotedKeyMessage(QUOTED_KEY.masked)}`,
      "400 Bad Request: PROVIDER_TEXT_CANARY model rejected",
    ] as const
    let runnerIndex = 0
    const errorExecutor: LocalNativeExecutor = {
      execute: async (raw, options) => {
        const checked = validateAnyNativeProcessRequest(raw)
        if (!checked.ok) return { kind: "unavailable", code: checked.code, retryable: false }
        const req = checked.request
        const errorText = providerMessages[runnerIndex] ?? providerMessages[0]
        runnerIndex += 1
        const errorMessage = {
          role: "assistant",
          api: "openai-completions",
          provider: "openai_compatible",
          model: "example-model-1",
          stopReason: "error",
          errorMessage: errorText,
          timestamp: 1,
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          content: [],
        }
        const stdout = `${[
          { type: "session", version: 3, id: "err-session", timestamp: "now", cwd: "/fixture" },
          { type: "agent_start" },
          { type: "turn_start" },
          { type: "message_start", message: { role: "assistant" } },
          { type: "message_end", message: errorMessage },
          { type: "turn_end", message: errorMessage, toolResults: [] },
          { type: "agent_end", messages: [errorMessage], willRetry: false },
          { type: "agent_settled" },
        ]
          .map((event) => JSON.stringify(event))
          .join("\n")}\n`
        options?.onStdoutChunk?.(new TextEncoder().encode(stdout), String(1_000 + runnerIndex))
        const digest = (value: string) =>
          `sha256:${createHash("sha256").update(value).digest("hex")}`
        return {
          kind: "observed",
          process: { kind: "completed", exitCode: 0, stdout, stderr: "" },
          output: capturedOutput(stdout),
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
            observed_start_token: "fixture-provider-error",
            termination_reason: "completed",
            exit_code: 0,
            exit_signal: null,
            output_available: true,
            stdout: { bytes: Buffer.byteLength(stdout), digest: digest(stdout), truncated: false },
            stderr: { bytes: 0, digest: digest(""), truncated: false },
            observed_started_at: "2026-10-18T00:00:00.000Z",
            observed_finished_at: "2026-10-18T00:00:01.000Z",
            duration_ms: 1_000,
          }),
        }
      },
      recover: paired.executor.recover,
    }
    await runLocalNativeCycle({
      forSelfImprovementGate: true,
      projectRoot: root,
      plan: paired.plan,
      runAlias: "stored-paired",
      resolveCredential: paired.resolveCredential,
      nativeExecutor: errorExecutor,
      transportWait: { probe: async () => true, sleep: async () => undefined },
    })

    const show = await commandOutput(root, "run", ["show", ...RUN, "--include-attempts"])
    expect(show.data).toMatchObject({
      attempt_diagnostics: {
        provider_errors: [
          { kind: "authentication", status_code: 401, attempts: 1 },
          { kind: "request_rejected", status_code: 400, attempts: 1 },
        ],
      },
    })
    expect(show.text).toContain("(authentication, status code 401)")
    expect(show.text).toContain("(request_rejected, status code 400)")

    const exported = join(work, "exported")
    const reportV2 = await runStoredCommand(root, "report", RUN)
    const exportV2 = await runStoredCommand(root, "run", [
      "export-paired",
      ...RUN,
      "--output",
      exported,
    ])
    expect(exportV2.status).toBe("success")
    const outputs = [
      show,
      await commandOutput(root, "run", ["show", ...RUN]),
      await commandOutput(root, "run", ["state", ...RUN]),
      await commandOutput(root, "run", ["diagnose", ...RUN]),
      { text: JSON.stringify(reportV2) + renderApplicationCommand(reportV2) },
      { text: JSON.stringify(exportV2) + renderApplicationCommand(exportV2) },
    ]
    const table = renderMarkdown(
      buildRunSummaryTable(
        await loadRunSummarySource({
          projectRoot: root,
          alias: "stored-paired",
          generatedAt: "2026-12-22T00:00:00.000Z",
        }),
      ),
    )
    expect([table, ...outputs.map((output) => output.text)].flatMap(providerTextIn)).toEqual([])
    const written = await filesWithProviderText(exported)
    expect(written.scanned).toBeGreaterThan(0)
    expect(written.found).toEqual([])
  })
})
