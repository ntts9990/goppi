import { EventEmitter } from "node:events"
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import { refuseLiveCommand } from "../../src/application/live-command.js"
import { createLocalCommandPort } from "../../src/application/live-execution/command.js"
import { createApplicationCommandService } from "../../src/application/orchestration/command-service.js"
import { runCli } from "../../src/cli/run.js"
import {
  localCliExitCode,
  withLocalExecutionSignalHandlers,
} from "../../src/cli/signal-cancellation.js"
import { createSyntheticExampleCommandService } from "../../src/cli/synthetic-example.js"
import { runTry } from "../../src/cli/try.js"
import { PACKAGE_VERSION } from "../../src/package-info.js"
import { capabilities } from "../support/fake-eosa.js"

const roots: string[] = []

async function makeRoot(prefix = "goppi-try-gate-eosa-"): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)))
  roots.push(dir)
  return dir
}

afterEach(async () => {
  while (roots.length > 0) {
    const dir = roots.pop() as string
    await rm(dir, { recursive: true, force: true })
  }
})

type DynamicFakeEosaOptions = Readonly<{
  version?: string
  capabilitiesStdout?: string
  capabilitiesExitCode?: number
  overrideAnswer?: (
    manifestSha256: string,
    manifest: { files: readonly { path: string; sha256: string }[] },
    recorded: {
      producer: { version: string }
      result: string
      reason: string
      stage: string
    },
    version: string,
  ) => Record<string, unknown>
  ignoreSigtermAndHang?: boolean
}>

/**
 * Writes a fake `eosa` that reads the real exported v4 manifest and `paired/result.json`
 * so `checkWithInstalledEosa` sees exact matching hashes and files.
 */
async function writeDynamicFakeEosa(
  directory: string,
  options: DynamicFakeEosaOptions = {},
): Promise<string> {
  await mkdir(directory, { recursive: true })
  const version = options.version ?? PACKAGE_VERSION
  const caps = options.capabilitiesStdout ?? capabilities()
  const capsExit = options.capabilitiesExitCode ?? 0
  const overrideSource = options.overrideAnswer ? options.overrideAnswer.toString() : "null"
  const script = join(directory, "eosa")
  await writeFile(
    script,
    `#!${process.execPath}
const fs = require("node:fs")
const path = require("node:path")
const { spawn } = require("node:child_process")
const argv = process.argv.slice(2)
if (argv[0] === "--version") {
  process.stdout.write(${JSON.stringify(`eosa ${version}\n`)})
  process.exit(0)
}
if (argv[0] === "capabilities") {
  process.stdout.write(${JSON.stringify(caps)})
  process.exit(${capsExit})
}
if (${JSON.stringify(options.ignoreSigtermAndHang === true)}) {
  process.on("SIGTERM", () => {})
  const child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: "inherit" })
  fs.writeFileSync(__dirname + "/child.pid", String(child.pid))
  setInterval(() => {}, 1000)
} else {
  const exchangeDir = argv[argv.indexOf("--exchange") + 1]
  const expectedSha = argv[argv.indexOf("--expected-manifest-sha256") + 1]
  const manifest = JSON.parse(fs.readFileSync(path.join(exchangeDir, "manifest.json"), "utf8"))
  const recorded = JSON.parse(fs.readFileSync(path.join(exchangeDir, "paired", "result.json"), "utf8"))
  const files = manifest.files.map((item) => ({
    path: item.path,
    sha256: item.sha256.startsWith("sha256:") ? item.sha256.slice(7) : item.sha256,
  }))
  const accepted = recorded.result === "better" || recorded.result === "not_worse"
  const base = {
    schema: "eosa.result_check.v1",
    checker: { name: "eosa", version: ${JSON.stringify(version)} },
    status: "passed",
    reasons: [],
    differences: [],
    goppi: {
      version: recorded.producer.version,
      result: recorded.result,
      reason: recorded.reason,
      stage: recorded.stage,
    },
    recomputed: {
      result: recorded.result,
      reason: recorded.reason,
      stage: recorded.stage,
      notices: recorded.notices ?? [],
    },
    conclusion: accepted ? "human_review_required" : "rejected",
    conclusion_reason: accepted ? null : "result_not_accepted",
    manifest: { sha256: expectedSha, reference: "matched" },
    files,
    human_review: "required",
    merge_authorized: false,
  }
  const override = ${overrideSource}
  const answer = override ? override(expectedSha, manifest, recorded, ${JSON.stringify(version)}) : base
  process.stdout.write(JSON.stringify(answer) + "\\n")
  process.exit(0)
}
`,
  )
  await chmod(script, 0o755)
  return script
}

async function runLocalCli(
  argv: readonly string[],
  projectRoot: string,
  env: Record<string, string | undefined>,
  options: Readonly<{
    eosaAccountHome?: string
    signalSource?: EventEmitter
  }> = {},
) {
  let stdout = ""
  let stderr = ""
  const controller = new AbortController()
  const port = createLocalCommandPort({
    signal: controller.signal,
    ...(options.eosaAccountHome === undefined ? {} : { eosaAccountHome: options.eosaAccountHome }),
  })
  const service = createApplicationCommandService({
    executeLiveCommand: refuseLiveCommand,
    executeLocalCommand: withLocalExecutionSignalHandlers(
      port,
      controller,
      options.signalSource ?? new EventEmitter(),
    ),
  })
  const exit = await runCli(
    argv,
    {
      cwd: projectRoot,
      env,
      platform: process.platform,
      nodeVersion: process.versions.node,
      stdout: (text) => {
        stdout += text
      },
      stderr: (text) => {
        stderr += text
      },
    },
    service,
  )
  return { exitCode: localCliExitCode(controller.signal, exit), stdout, stderr }
}

async function runGateCli(
  projectRoot: string,
  alias: string,
  env: Record<string, string | undefined>,
  options: Readonly<{
    format?: "--human" | "--json"
    eosaAccountHome?: string
    signalSource?: EventEmitter
  }> = {},
) {
  return runLocalCli(
    ["gate", "--run", alias, options.format ?? "--human"],
    projectRoot,
    env,
    options,
  )
}

/**
 * Each test makes a whole `goppi try` run. The better scenario starts 144 supervised processes
 * and asks for about 4,500 fsyncs, so the time follows the disk and the load of the host: on one
 * host the slowest test took 60 s with its temporary directory in memory, 90 s on a quiet disk and
 * 172 s on a busy one (December 2026). The limit is three times the slowest time, rounded up.
 */
const REAL_TRY_TIMEOUT_MS = 540_000

describe("goppi try and goppi gate with installed eosa (v3 comparison)", {
  timeout: REAL_TRY_TIMEOUT_MS,
}, () => {
  it("runs v3 try end-to-end with installed eosa, saves JSON to a file, and passes gate with exit 4", async () => {
    const root = await makeRoot()
    const home = join(root, "home")
    const bin = join(root, "bin")
    const work = join(root, "work")
    await mkdir(home, { recursive: true })
    await mkdir(work, { recursive: true })
    const eosaPath = await writeDynamicFakeEosa(bin)

    let tryStdout = ""
    let tryStderr = ""
    const tryExit = await runTry(
      ["--human"],
      {
        cwd: work,
        env: { HOME: home, PATH: [bin, process.env["PATH"]].join(delimiter) },
        stdout: (text) => {
          tryStdout += text
        },
        stderr: (text) => {
          tryStderr += text
        },
      },
      {
        createService: createSyntheticExampleCommandService,
        eosaAccountHome: home,
      },
    )

    expect(tryExit, tryStderr).toBe(0)
    expect(tryStdout).toContain("Result: better; gate human_review_required; eosa checked")
    expect(tryStdout).toContain("Reason:")
    expect(tryStdout).toContain("Next:")
    const savedJsonPath = join(work, "goppi-try", ".goppi", "eosa-checks", "try-1.json")
    expect(tryStdout).toContain(`Eosa JSON: ${savedJsonPath}`)
    // Must not dump raw eosa JSON onto stdout
    expect(tryStdout).not.toContain('"eosa.result_check.v1"')
    expect(tryStdout).not.toContain('"manifest":{"sha256"')

    const saved = JSON.parse(await readFile(savedJsonPath, "utf8"))
    expect(saved).toMatchObject({
      schema: "eosa.result_check.v1",
      status: "passed",
      conclusion: "human_review_required",
      merge_authorized: false,
    })

    // Run goppi report on the same v3 run (even after try saved eosa-checks/try-1.json):
    // report is uninspected and never emits check_failed human copy, while preserving JSON contract
    const projectRoot = join(work, "goppi-try")
    const betterReportHuman = await runLocalCli(
      ["report", "--run", "try-1", "--human"],
      projectRoot,
      { HOME: home, PATH: [bin, process.env["PATH"]].join(delimiter) },
      { eosaAccountHome: home },
    )
    expect(betterReportHuman.exitCode).toBe(0)
    expect(betterReportHuman.stdout).toContain("Gate not checked (eosa check uninspected).")
    expect(betterReportHuman.stdout).toContain(
      "Eosa check: uninspected (not run by this command; prior eosa checks are not loaded). No pass or approval is implied; merge is not authorized. Run goppi gate --run try-1 to check with eosa.",
    )
    expect(betterReportHuman.stdout).not.toContain("Gate refused (check_failed)")
    expect(betterReportHuman.stdout).not.toContain("No Eosa check is recorded")

    const betterReportJson = await runLocalCli(
      ["report", "--run", "try-1", "--json"],
      projectRoot,
      { HOME: home, PATH: [bin, process.env["PATH"]].join(delimiter) },
      { eosaAccountHome: home },
    )
    expect(betterReportJson.exitCode).toBe(0)
    const betterReportPayload = JSON.parse(betterReportJson.stdout)
    expect(betterReportPayload).toMatchObject({
      status: "success",
      code: "COMMAND_COMPLETED",
      exit_code: 0,
      human_review: "required",
      merge_authorized: false,
      data: {
        schema: "goppi.local_run_view.v7",
        action: "report",
        result: "better",
        quality_exit_code: 3,
        gate: { conclusion: "refused", reason: "check_failed" },
      },
    })
    expect(betterReportPayload.data.eosa_check).toBeUndefined()
    expect(betterReportPayload.data.markdown).toContain(
      "Gate not checked (eosa check uninspected).",
    )
    expect(betterReportPayload.data.markdown).not.toContain("Gate refused (check_failed)")

    // Run goppi gate directly on the same v3 run -> exit 4 (human_review_required, merge_authorized: false)
    const gated = await runGateCli(
      projectRoot,
      "try-1",
      { HOME: home, PATH: [bin, process.env["PATH"]].join(delimiter) },
      { format: "--human", eosaAccountHome: home },
    )
    expect(gated.exitCode).toBe(4)
    expect(gated.stdout).toContain("Gate human_review_required (eosa checked, exit 4)")
    expect(gated.stdout).toContain(`Selected eosa: ${eosaPath}`)
    expect(gated.stdout).toContain(`Eosa JSON: ${savedJsonPath}`)
    expect(gated.stdout).not.toContain("Eosa check: uninspected")
    expect(gated.stdout).not.toContain('"eosa.result_check.v1"')

    const gatedJson = await runGateCli(
      projectRoot,
      "try-1",
      { HOME: home, PATH: [bin, process.env["PATH"]].join(delimiter) },
      { format: "--json", eosaAccountHome: home },
    )
    expect(gatedJson.exitCode).toBe(4)
    expect(JSON.parse(gatedJson.stdout)).toMatchObject({
      status: "success",
      code: "COMMAND_COMPLETED",
      exit_code: 0,
      human_review: "required",
      merge_authorized: false,
      data: {
        result: "better",
        quality_exit_code: 4,
        gate: { conclusion: "human_review_required", reason: null },
        eosa_check: {
          status: "checked",
          eosa_status: "passed",
          eosa_conclusion: "human_review_required",
          eosa_conclusion_reason: null,
          goppi_matched: true,
        },
      },
    })

    // Missing eosa -> gate refuses (exit 3)
    const missingGate = await runGateCli(
      projectRoot,
      "try-1",
      { HOME: join(root, "empty-home"), PATH: "/nonexistent" },
      { format: "--human", eosaAccountHome: home },
    )
    expect(missingGate.exitCode).toBe(3)
    expect(missingGate.stdout).toContain("Gate rejected (eosa not checked: eosa_not_found, exit 3)")
    expect(missingGate.stdout).toContain("Eosa check: not checked (eosa_not_found).")
    expect(missingGate.stdout).toContain("uv tool install eosa@latest")
    expect(missingGate.stdout).not.toContain("Eosa check: uninspected")

    const missingGateJson = await runGateCli(
      projectRoot,
      "try-1",
      { HOME: join(root, "empty-home"), PATH: "/nonexistent" },
      { format: "--json", eosaAccountHome: home },
    )
    expect(missingGateJson.exitCode).toBe(3)
    expect(JSON.parse(missingGateJson.stdout)).toMatchObject({
      status: "success",
      code: "COMMAND_COMPLETED",
      exit_code: 0,
      human_review: "required",
      merge_authorized: false,
      data: {
        quality_exit_code: 3,
        gate: { conclusion: "rejected", reason: "eosa_not_found" },
        eosa_check: { status: "not_checked", cause: "eosa_not_found", json_path: null },
      },
    })

    // Old eosa earlier on PATH hiding newer valid eosa -> refuses (exit 3) and prints selected executable
    const oldBin = join(root, "old-bin")
    const oldEosaPath = await writeDynamicFakeEosa(oldBin, { version: "0.1.0" })
    const oldGate = await runGateCli(
      projectRoot,
      "try-1",
      { HOME: home, PATH: [oldBin, bin].join(delimiter) },
      { format: "--human", eosaAccountHome: home },
    )
    expect(oldGate.exitCode).toBe(3)
    expect(oldGate.stdout).toContain("eosa_version_differs")
    expect(oldGate.stdout).toContain(`Selected eosa: ${oldEosaPath}`)

    // World-writable home .local/bin directory (0777) -> refuses (exit 3) and includes chmod guidance
    const openHome = join(root, "open-home")
    const openLocalBin = join(openHome, ".local", "bin")
    await writeDynamicFakeEosa(openLocalBin)
    await chmod(openLocalBin, 0o777)
    try {
      const openGate = await runGateCli(
        projectRoot,
        "try-1",
        { HOME: openHome, PATH: "/nonexistent" },
        { format: "--human", eosaAccountHome: openHome },
      )
      expect(openGate.exitCode).toBe(3)
      expect(openGate.stdout).toContain("eosa_location_not_trusted")
      expect(openGate.stdout).toContain("chmod")
      expect(openGate.stdout).toContain(openLocalBin)
    } finally {
      await chmod(openLocalBin, 0o755)
    }

    // Checked + rejected (manifest reference different / tampered) -> gate rejects (exit 3)
    const tamperedBin = join(root, "tampered-bin")
    await writeDynamicFakeEosa(tamperedBin, {
      overrideAnswer: (_sha, _manifest, _recorded, version) => ({
        schema: "eosa.result_check.v1",
        checker: { name: "eosa", version },
        status: "failed",
        reasons: ["record_pin_mismatch"],
        differences: [],
        goppi: null,
        recomputed: null,
        conclusion: "rejected",
        conclusion_reason: "check_failed",
        manifest: { sha256: "f".repeat(64), reference: "different" },
        files: [],
        human_review: "required",
        merge_authorized: false,
      }),
    })
    const tamperedGate = await runGateCli(
      projectRoot,
      "try-1",
      { HOME: home, PATH: tamperedBin },
      { format: "--human", eosaAccountHome: home },
    )
    expect(tamperedGate.exitCode).toBe(3)
    expect(tamperedGate.stdout).toContain("Gate rejected (check_failed; eosa checked, exit 3)")
    expect(tamperedGate.stdout).toContain(
      "Eosa check: failed (conclusion: rejected, reason: check_failed).",
    )
    expect(tamperedGate.stdout).toContain("Eosa reasons: record_pin_mismatch")
    expect(tamperedGate.stdout).not.toContain("Eosa mismatch on goppi")
    expect(tamperedGate.stdout).not.toContain("Eosa check: uninspected")

    const tamperedGateJson = await runGateCli(
      projectRoot,
      "try-1",
      { HOME: home, PATH: tamperedBin },
      { format: "--json", eosaAccountHome: home },
    )
    expect(tamperedGateJson.exitCode).toBe(3)
    expect(JSON.parse(tamperedGateJson.stdout)).toMatchObject({
      status: "success",
      code: "COMMAND_COMPLETED",
      exit_code: 0,
      human_review: "required",
      merge_authorized: false,
      data: {
        quality_exit_code: 3,
        gate: { conclusion: "rejected", reason: "check_failed" },
        eosa_check: {
          status: "checked",
          eosa_status: "failed",
          eosa_conclusion: "rejected",
          eosa_conclusion_reason: "check_failed",
          eosa_reasons: ["record_pin_mismatch"],
          goppi_matched: false,
        },
      },
    })

    // Re-running goppi try --human against the same tampered eosa must show check_failed + record_pin_mismatch, never "mismatch on  ("
    let tamperedTryStdout = ""
    const tamperedTryExit = await runTry(
      ["--human"],
      {
        cwd: work,
        env: { HOME: home, PATH: tamperedBin },
        stdout: (text) => {
          tamperedTryStdout += text
        },
        stderr: () => {},
      },
      {
        createService: createSyntheticExampleCommandService,
        eosaAccountHome: home,
      },
    )
    expect(tamperedTryExit).toBe(0)
    expect(tamperedTryStdout).toContain("Result: better; gate rejected; eosa checked")
    expect(tamperedTryStdout).toContain("check_failed")
    expect(tamperedTryStdout).toContain("record_pin_mismatch")
    expect(tamperedTryStdout).toContain(`Eosa JSON: ${savedJsonPath}`)
    expect(tamperedTryStdout).not.toContain("mismatch on")

    // Checked + passed + goppiMatched + better + conclusion: rejected (required_condition_not_met) -> gate rejects (exit 3)
    const reqNotMetBin = join(root, "req-not-met-bin")
    await writeDynamicFakeEosa(reqNotMetBin, {
      overrideAnswer: (sha, manifest, recorded, version) => ({
        schema: "eosa.result_check.v1",
        checker: { name: "eosa", version },
        status: "passed",
        reasons: [],
        differences: [],
        goppi: {
          version: recorded.producer.version,
          result: recorded.result,
          reason: recorded.reason,
          stage: recorded.stage,
        },
        recomputed: {
          result: recorded.result,
          reason: recorded.reason,
          stage: recorded.stage,
          notices: [],
        },
        conclusion: "rejected",
        conclusion_reason: "required_condition_not_met",
        manifest: { sha256: sha, reference: "matched" },
        files: manifest.files.map((item) => ({
          path: item.path,
          sha256: item.sha256.startsWith("sha256:") ? item.sha256.slice(7) : item.sha256,
        })),
        human_review: "required",
        merge_authorized: false,
      }),
    })
    const reqNotMetGate = await runGateCli(
      projectRoot,
      "try-1",
      { HOME: home, PATH: reqNotMetBin },
      { format: "--json", eosaAccountHome: home },
    )
    expect(reqNotMetGate.exitCode).toBe(3)
    expect(JSON.parse(reqNotMetGate.stdout).data).toMatchObject({
      result: "better",
      quality_exit_code: 3,
      gate: { conclusion: "rejected", reason: "required_condition_not_met" },
      eosa_check: {
        status: "checked",
        eosa_status: "passed",
        eosa_conclusion: "rejected",
        eosa_conclusion_reason: "required_condition_not_met",
        goppi_matched: true,
      },
    })

    // Checked + eosa recomputed.notices disagrees with goppi view.notices -> rejects (exit 3), never 4!
    const noticeMismatchBin = join(root, "notice-mismatch-bin")
    await writeDynamicFakeEosa(noticeMismatchBin, {
      overrideAnswer: (sha, manifest, recorded, version) => ({
        schema: "eosa.result_check.v1",
        checker: { name: "eosa", version },
        status: "passed",
        reasons: [],
        differences: [],
        goppi: {
          version: recorded.producer.version,
          result: recorded.result,
          reason: recorded.reason,
          stage: recorded.stage,
        },
        recomputed: {
          result: recorded.result,
          reason: recorded.reason,
          stage: recorded.stage,
          notices: ["depends_on_stopped_baseline"],
        },
        conclusion: "human_review_required",
        conclusion_reason: null,
        manifest: { sha256: sha, reference: "matched" },
        files: manifest.files.map((item) => ({
          path: item.path,
          sha256: item.sha256.startsWith("sha256:") ? item.sha256.slice(7) : item.sha256,
        })),
        human_review: "required",
        merge_authorized: false,
      }),
    })
    const noticeMismatchGate = await runGateCli(
      projectRoot,
      "try-1",
      { HOME: home, PATH: noticeMismatchBin },
      { format: "--json", eosaAccountHome: home },
    )
    expect(noticeMismatchGate.exitCode).toBe(3)
    expect(JSON.parse(noticeMismatchGate.stdout).data).toMatchObject({
      quality_exit_code: 3,
      gate: { conclusion: "rejected", reason: "goppi_result_mismatch" },
      eosa_check: {
        status: "checked",
        goppi_matched: false,
        mismatch_fields: ["notices"],
      },
    })

    // Checked + eosa disagrees with goppi's own result (eosa says worse) -> shows worse, rejects (exit 3)
    const worseEosaBin = join(root, "worse-eosa-bin")
    await writeDynamicFakeEosa(worseEosaBin, {
      overrideAnswer: (sha, manifest, _recorded, version) => ({
        schema: "eosa.result_check.v1",
        checker: { name: "eosa", version },
        status: "passed",
        reasons: [],
        differences: [],
        goppi: {
          version,
          result: "worse",
          reason: "decline_confirmed",
          stage: "held_in",
        },
        recomputed: {
          result: "worse",
          reason: "decline_confirmed",
          stage: "held_in",
          notices: [],
        },
        conclusion: "rejected",
        conclusion_reason: "result_not_accepted",
        manifest: { sha256: sha, reference: "matched" },
        files: manifest.files.map((item) => ({
          path: item.path,
          sha256: item.sha256.startsWith("sha256:") ? item.sha256.slice(7) : item.sha256,
        })),
        human_review: "required",
        merge_authorized: false,
      }),
    })
    const mismatchGate = await runGateCli(
      projectRoot,
      "try-1",
      { HOME: home, PATH: worseEosaBin },
      { format: "--json", eosaAccountHome: home },
    )
    expect(mismatchGate.exitCode).toBe(3)
    const mismatchPayload = JSON.parse(mismatchGate.stdout)
    expect(mismatchPayload.data).toMatchObject({
      result: "worse",
      classification: "worse",
      quality_exit_code: 3,
      gate: { conclusion: "rejected", reason: "goppi_result_mismatch" },
      eosa_check: {
        status: "checked",
        goppi_matched: false,
        goppi_result: "better",
        reconciled_result: "worse",
      },
    })

    // SIGHUP while eosa hangs (ignoring SIGTERM) -> kills child eosa and exits 129
    const hangBin = join(root, "hang-bin")
    await writeDynamicFakeEosa(hangBin, { ignoreSigtermAndHang: true })
    const signalSource = new EventEmitter()
    const pendingGate = runGateCli(
      projectRoot,
      "try-1",
      { HOME: home, PATH: hangBin },
      { format: "--human", eosaAccountHome: home, signalSource },
    )
    const childPid = await vi.waitFor(
      async () => Number(await readFile(join(hangBin, "child.pid"), "utf8")),
      10_000,
    )
    signalSource.emit("SIGHUP")
    const hungResult = await pendingGate
    expect(hungResult.exitCode).toBe(129)
    await vi.waitFor(() => expect(() => process.kill(childPid, 0)).toThrow(), 5_000)
  })

  it("rejects worse scenario in both try and gate, even if a faulty eosa claims human_review_required", async () => {
    const root = await makeRoot()
    const home = join(root, "home")
    const bin = join(root, "bin")
    const work = join(root, "work")
    await mkdir(home, { recursive: true })
    await mkdir(work, { recursive: true })
    await writeDynamicFakeEosa(bin)

    let tryStdout = ""
    const tryExit = await runTry(
      ["--scenario", "worse", "--human"],
      {
        cwd: work,
        env: { HOME: home, PATH: [bin, process.env["PATH"]].join(delimiter) },
        stdout: (text) => {
          tryStdout += text
        },
        stderr: () => {},
      },
      {
        createService: createSyntheticExampleCommandService,
        eosaAccountHome: home,
      },
    )
    expect(tryExit).toBe(0)
    expect(tryStdout).toContain("Result: worse; gate rejected; eosa checked")
    expect(tryStdout).toContain("Eosa JSON:")

    const projectRoot = join(work, "goppi-try")
    // Standalone report and run show on worse run -> uninspected (exit 0), never Gate refused (check_failed)
    const worseReportHuman = await runLocalCli(
      ["report", "--run", "try-1", "--human"],
      projectRoot,
      { HOME: home, PATH: bin },
      { eosaAccountHome: home },
    )
    expect(worseReportHuman.exitCode).toBe(0)
    expect(worseReportHuman.stdout).toContain(
      "worse (decline_confirmed, held_in). The decline exceeds the locked threshold even when blanks favor the candidate. Gate not checked (eosa check uninspected). held_in failed target_improvement",
    )
    expect(worseReportHuman.stdout).toContain(
      "Eosa check: uninspected (not run by this command; prior eosa checks are not loaded). No pass or approval is implied; merge is not authorized. Run goppi gate --run try-1 to check with eosa.",
    )
    expect(worseReportHuman.stdout).not.toContain("Gate refused (check_failed)")
    expect(worseReportHuman.stdout).not.toContain("No Eosa check is recorded")

    const worseRunShowHuman = await runLocalCli(
      ["run", "show", "--run", "try-1", "--human"],
      projectRoot,
      { HOME: home, PATH: bin },
      { eosaAccountHome: home },
    )
    expect(worseRunShowHuman.exitCode).toBe(0)
    expect(worseRunShowHuman.stdout).toContain("Gate not checked (eosa check uninspected).")
    expect(worseRunShowHuman.stdout).not.toContain("Gate refused (check_failed)")

    const worseReportJson = await runLocalCli(
      ["report", "--run", "try-1", "--json"],
      projectRoot,
      { HOME: home, PATH: bin },
      { eosaAccountHome: home },
    )
    expect(worseReportJson.exitCode).toBe(0)
    const worseReportPayload = JSON.parse(worseReportJson.stdout)
    expect(worseReportPayload).toMatchObject({
      status: "success",
      code: "COMMAND_COMPLETED",
      exit_code: 0,
      human_review: "required",
      merge_authorized: false,
      data: {
        schema: "goppi.local_run_view.v7",
        action: "report",
        result: "worse",
        quality_exit_code: 3,
        gate: { conclusion: "refused", reason: "check_failed" },
      },
    })
    expect(worseReportPayload.data.eosa_check).toBeUndefined()

    const gate = await runGateCli(
      projectRoot,
      "try-1",
      { HOME: home, PATH: bin },
      { format: "--human", eosaAccountHome: home },
    )
    expect(gate.exitCode).toBe(3)
    expect(gate.stdout).toContain("worse (decline_confirmed, held_in).")
    expect(gate.stdout).toContain("Gate rejected (result_not_accepted; eosa checked, exit 3).")
    expect(gate.stdout).toContain("held_in failed target_improvement")
    expect(gate.stdout).toContain(
      "Eosa check: passed (conclusion: rejected, reason: result_not_accepted).",
    )
    expect(gate.stdout).not.toContain("Eosa check: uninspected")

    const gateJson = await runGateCli(
      projectRoot,
      "try-1",
      { HOME: home, PATH: bin },
      { format: "--json", eosaAccountHome: home },
    )
    expect(gateJson.exitCode).toBe(3)
    expect(JSON.parse(gateJson.stdout)).toMatchObject({
      status: "success",
      code: "COMMAND_COMPLETED",
      exit_code: 0,
      human_review: "required",
      merge_authorized: false,
      data: {
        result: "worse",
        classification: "worse",
        quality_exit_code: 3,
        gate: { conclusion: "rejected", reason: "result_not_accepted" },
        eosa_check: {
          status: "checked",
          eosa_status: "passed",
          eosa_conclusion: "rejected",
          eosa_conclusion_reason: "result_not_accepted",
          goppi_matched: true,
        },
      },
    })

    // Corrupting or emptying the unauthenticated saved eosa-checks file does not crash report or imply pass
    await writeFile(join(projectRoot, ".goppi", "eosa-checks", "try-1.json"), "", "utf8")
    const worseReportWithEmptyEosaFile = await runLocalCli(
      ["report", "--run", "try-1", "--human"],
      projectRoot,
      { HOME: home, PATH: bin },
      { eosaAccountHome: home },
    )
    expect(worseReportWithEmptyEosaFile.exitCode).toBe(0)
    expect(worseReportWithEmptyEosaFile.stdout).toContain(
      "Gate not checked (eosa check uninspected).",
    )
    expect(worseReportWithEmptyEosaFile.stdout).not.toContain("Gate refused (check_failed)")

    // Faulty/lying eosa claims better + human_review_required on a worse run -> MUST still show worse & exit 3!
    const lyingBin = join(root, "lying-bin")
    await writeDynamicFakeEosa(lyingBin, {
      overrideAnswer: (sha, manifest, _recorded, version) => ({
        schema: "eosa.result_check.v1",
        checker: { name: "eosa", version },
        status: "passed",
        reasons: [],
        differences: [],
        goppi: {
          version,
          result: "better",
          reason: "improvement_met",
          stage: "held_out",
        },
        recomputed: {
          result: "better",
          reason: "improvement_met",
          stage: "held_out",
          notices: [],
        },
        conclusion: "human_review_required",
        conclusion_reason: null,
        manifest: { sha256: sha, reference: "matched" },
        files: manifest.files.map((item) => ({
          path: item.path,
          sha256: item.sha256.startsWith("sha256:") ? item.sha256.slice(7) : item.sha256,
        })),
        human_review: "required",
        merge_authorized: false,
      }),
    })
    const lyingGate = await runGateCli(
      projectRoot,
      "try-1",
      { HOME: home, PATH: lyingBin },
      { format: "--json", eosaAccountHome: home },
    )
    expect(lyingGate.exitCode).toBe(3)
    expect(JSON.parse(lyingGate.stdout).data).toMatchObject({
      result: "worse",
      classification: "worse",
      quality_exit_code: 3,
      gate: { conclusion: "rejected", reason: "goppi_result_mismatch" },
      eosa_check: {
        status: "checked",
        goppi_matched: false,
        goppi_result: "worse",
        eosa_recomputed_result: "better",
        reconciled_result: "worse",
      },
    })
  })

  it("gives the same next action for an unchanged result in try, gate, report and run show", async () => {
    const root = await makeRoot()
    const [home, bin, work] = [join(root, "home"), join(root, "bin"), join(root, "work")]
    await mkdir(home, { recursive: true })
    await mkdir(work, { recursive: true })
    await writeDynamicFakeEosa(bin)
    const advice =
      "This test did not establish an improvement above the threshold. Its 12 held_in cases can be too few for this. This does not mean that the two versions are the same. To test again, seal a new plan with more independent cases and the same threshold. The result can stay the same. Do not add cases to this test after its result, because that breaks the locked error limit."

    let tried = ""
    const environment = { HOME: home, PATH: [bin, process.env["PATH"]].join(delimiter) }
    await runTry(
      ["--scenario", "unchanged", "--human"],
      {
        cwd: work,
        env: environment,
        stdout: (text) => {
          tried += text
        },
        stderr: () => {},
      },
      { createService: createSyntheticExampleCommandService, eosaAccountHome: home },
    )
    const projectRoot = join(work, "goppi-try")
    const read = (argv: readonly string[], env: Record<string, string | undefined> = environment) =>
      runLocalCli(argv, projectRoot, env, { eosaAccountHome: home })
    const checked = `Next: ${advice} The saved eosa JSON has the check.\n`
    expect(tried).toContain(checked)
    const [gate, report, show, absent] = await Promise.all([
      read(["gate", "--run", "try-1", "--human"]),
      read(["report", "--run", "try-1", "--human"]),
      read(["run", "show", "--run", "try-1", "--human"]),
      read(["gate", "--run", "try-1", "--json"], { HOME: home, PATH: "/nonexistent" }),
    ])
    expect(gate.stdout).toContain(checked)
    for (const { stdout } of [report, show]) expect(stdout).toContain(`Next: ${advice}\n`)
    expect(absent.exitCode).toBe(3)
    const { data } = JSON.parse(absent.stdout)
    expect(data).toMatchObject({ result: "unchanged", reason: "improvement_not_met" })
    expect(data.next_action).toBe(`${data.eosa_check.fix.en} ${advice}`)
  })

  it("reports not_checked honestly in goppi try when eosa is absent", async () => {
    const root = await makeRoot()
    const work = join(root, "work")
    await mkdir(work, { recursive: true })

    // eosa not installed
    let stdout = ""
    const exit = await runTry(
      ["--dir", "no-eosa", "--human"],
      {
        cwd: work,
        env: { HOME: join(root, "empty-home"), PATH: "/nonexistent" },
        stdout: (text) => {
          stdout += text
        },
        stderr: () => {},
      },
      {
        createService: createSyntheticExampleCommandService,
        eosaAccountHome: join(root, "empty-home"),
      },
    )
    expect(exit).toBe(0)
    expect(stdout).toContain("Result: better; gate rejected; eosa not checked (eosa_not_found)")
    expect(stdout).toContain("uv tool install eosa@latest")
    expect(stdout).not.toContain("Eosa JSON:")
  })

  it("keeps policy-better on v2/v6 without running eosa", async () => {
    const root = await makeRoot()
    const work = join(root, "work")
    await mkdir(work, { recursive: true })

    let v2Stdout = ""
    const v2Exit = await runTry(
      ["--dir", "v2-gate", "--scenario", "policy-better", "--json"],
      {
        cwd: work,
        env: { HOME: join(root, "empty-home"), PATH: "/nonexistent" },
        stdout: (text) => {
          v2Stdout += text
        },
        stderr: () => {},
      },
      {
        createService: createSyntheticExampleCommandService,
      },
    )
    expect(v2Exit).toBe(0)
    const v2Result = JSON.parse(v2Stdout)
    expect(v2Result.report.data.schema).toBe("goppi.local_run_view.v6")
    expect(v2Result.gate).toBeUndefined()
    expect(v2Result.eosa_check).toBeUndefined()

    const v2Gate = await runGateCli(
      join(work, "v2-gate"),
      "try-1",
      { HOME: join(root, "empty-home"), PATH: "/nonexistent" },
      { format: "--json" },
    )
    expect(v2Gate.exitCode).toBe(4)
    expect(JSON.parse(v2Gate.stdout).data.schema).toBe("goppi.local_run_view.v6")
  })
})
