import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  checkWithInstalledEosa,
  EOSA_CHECK_LIMITS,
  EOSA_NOT_CHECKED_FIXES,
  type EosaCheckRequest,
  reconcileEosaCheck,
  runV4EosaCheck,
  worseComparisonResult,
} from "../../src/application/eosa-check.js"
import {
  answer,
  capabilities,
  changedManifest,
  type FakeSteps,
  FORMAT,
  failedAnswer,
  MANIFEST,
  RESULT_FILE,
  writeFakeEosa,
} from "../support/fake-eosa.js"

let root: string
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "goppi-eosa-check-")))
  await mkdir(join(root, "work"))
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

async function check(steps: FakeSteps | null, change: Partial<EosaCheckRequest> = {}) {
  if (steps !== null) await writeFakeEosa(join(root, "bin"), steps)
  return checkWithInstalledEosa({
    host: {
      path: join(root, "bin"),
      home: join(root, "home"),
      workingDirectory: join(root, "work"),
      // Isolate test temp dirs from an unrelated `.git` above `tmpdir()` (such as `/tmp/.git`),
      // while keeping project-level `eosa_location_not_trusted` checks active under `work/`.
      accountHome: join(root, "home"),
    },
    goppiVersion: "0.0.7",
    signal: new AbortController().signal,
    exchange: {
      directory: join(root, "exchange"),
      format: FORMAT,
      manifestSha256: MANIFEST,
      files: new Map([["paired/result.json", RESULT_FILE]]),
    },
    ...change,
  })
}

const calls = async () =>
  (await readFile(join(root, "bin", "calls.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map(
      (line) =>
        JSON.parse(line) as { argv: string[]; cwd: string; env: Readonly<Record<string, string>> },
    )
const json = (change: Readonly<Record<string, unknown>>) => JSON.stringify(answer(change))

describe("checkWithInstalledEosa", () => {
  it("returns the answer of eosa for this record", async () => {
    const outcome = await check({})
    expect(outcome).toMatchObject({
      kind: "checked",
      executable: join(root, "bin", "eosa"),
      answer: { status: "passed", conclusion: "human_review_required" },
    })
    expect((await calls()).map(({ argv }) => argv)).toEqual([
      ["--version"],
      ["capabilities", "--schema-version", "v2", "--json"],
      [
        "check-result",
        "--exchange",
        join(root, "exchange"),
        "--expected-manifest-sha256",
        MANIFEST,
        "--json",
      ],
    ])
  })

  it("takes the answer of an eosa that also names its installed code", async () => {
    const version = { stdout: "eosa 0.0.7 (code 2a3984060cf0)\n" }
    expect(await check({ version })).toMatchObject({ kind: "checked" })
    const other = { stdout: "eosa 0.0.8 (code 2a3984060cf0)\n" }
    expect(await check({ version: other })).toMatchObject({ cause: "eosa_answer_unreadable" })
  })

  it("keeps the conclusion of eosa when it rejects the record", async () => {
    const rejected = json({
      conclusion: "rejected",
      conclusion_reason: "required_condition_not_met",
    })
    expect(await check({ check: { stdout: rejected } })).toMatchObject({
      kind: "checked",
      answer: { conclusion: "rejected", conclusion_reason: "required_condition_not_met" },
    })
  })

  const other = "c".repeat(64)
  it("says that the record changed, and not that the answer is for another one", async () => {
    const changedFile = failedAnswer(["record_digest_mismatch"], {
      differences: [
        { field: "files/paired/result.json", recorded: RESULT_FILE, calculated: other },
      ],
    })
    for (const changed of [changedManifest(other), changedFile])
      expect(await check({ check: { stdout: JSON.stringify(changed) } })).toEqual({
        kind: "checked",
        executable: join(root, "bin", "eosa"),
        answer: changed,
      })
  })

  it("names an eosa that is not installed", async () => {
    expect(await check(null)).toEqual({
      kind: "not_checked",
      cause: "eosa_not_found",
      fix: EOSA_NOT_CHECKED_FIXES.eosa_not_found,
      step: null,
      executable: null,
      detail: null,
    })
  })

  const oldArguments =
    '{"code":"USAGE_ERROR","reason":"INVALID_ARGUMENTS_SEE_HELP","schema":"evidence_error.v2"}'
  const good = json({})
  const refusal = (reason: string): FakeSteps => ({
    check: {
      stdout: "",
      stderr: `${JSON.stringify({ reason, schema: "evidence_error.v2" })}\n`,
      exitCode: 2,
    },
  })
  const cases: readonly (readonly [
    string,
    FakeSteps,
    Readonly<{ cause: string; step: string; detail?: string | null }>,
  ])[] = [
    [
      "another major or minor version",
      { version: { stdout: "eosa 0.1.0\n" } },
      { cause: "eosa_version_differs", step: "version", detail: "goppi 0.0.7, eosa 0.1.0" },
    ],
    [
      "a program that is not eosa",
      { version: { stdout: "hello\n" } },
      { cause: "eosa_answer_unreadable", step: "version" },
    ],
    [
      "an eosa without the command",
      { capabilities: { stdout: capabilities({}, "audit-trajectory") } },
      { cause: "eosa_format_not_supported", step: "capabilities", detail: "eosa 0.0.7" },
    ],
    [
      "an eosa without the list",
      { capabilities: { stdout: "", stderr: oldArguments, exitCode: 2 } },
      { cause: "eosa_format_not_supported", step: "capabilities" },
    ],
    [
      "a broken list",
      { capabilities: { stdout: "{" } },
      { cause: "eosa_answer_unreadable", step: "capabilities" },
    ],
    [
      "a signal after a good answer",
      { check: { stdout: good, signal: "SIGKILL" } },
      { cause: "eosa_ended_by_signal", step: "check", detail: "SIGKILL" },
    ],
    [
      "too much output",
      { check: { bytes: 300_000 } },
      { cause: "eosa_output_too_large", step: "check" },
    ],
    [
      "a broken answer",
      { check: { stdout: good.slice(0, -5) } },
      { cause: "eosa_answer_unreadable", step: "check" },
    ],
    [
      "an empty answer with exit code 0",
      { check: { stdout: "" } },
      { cause: "eosa_answer_unreadable", step: "check" },
    ],
    [
      "an answer of another eosa",
      { check: { stdout: json({ checker: { name: "eosa", version: "0.0.8" } }) } },
      { cause: "eosa_answer_unreadable", step: "check" },
    ],
    [
      "a record that eosa cannot check",
      refusal("RECORD_NOT_READABLE"),
      { cause: "eosa_refused", step: "check", detail: "RECORD_NOT_READABLE" },
    ],
    [
      "a refusal with an unknown name",
      refusal("VERSION_NOT_READ_YET"),
      { cause: "eosa_refused", step: "check", detail: "VERSION_NOT_READ_YET" },
    ],
    [
      "a record in a version that eosa does not read",
      refusal("VERSION_NOT_READ"),
      {
        cause: "eosa_format_not_supported",
        step: "check",
        detail: "eosa 0.0.7, VERSION_NOT_READ",
      },
    ],
    [
      "a record that has no result",
      refusal("RECORD_HAS_NO_RESULT"),
      { cause: "eosa_record_has_no_result", step: "check", detail: "RECORD_HAS_NO_RESULT" },
    ],
    [
      "an answer that got no hash",
      { check: { stdout: json({ manifest: { sha256: MANIFEST, reference: "not_given" } }) } },
      { cause: "eosa_answer_unreadable", step: "check" },
    ],
    [
      "a different manifest with the same hash",
      { check: { stdout: JSON.stringify(changedManifest(MANIFEST)) } },
      { cause: "eosa_answer_unreadable", step: "check" },
    ],
    [
      "a good answer with exit code 2",
      { check: { stdout: good, exitCode: 2 } },
      { cause: "eosa_failed", step: "check", detail: "exit code 2" },
    ],
    [
      "a good answer with another exit code",
      { check: { stdout: good, exitCode: 1 } },
      { cause: "eosa_failed", step: "check", detail: "exit code 1" },
    ],
    [
      "a reason with an unknown exit code",
      {
        check: {
          stdout: "",
          stderr: '{"reason":"CAPTURE_ROOT_READ_FAILED","schema":"evidence_error.v2"}\n',
          exitCode: 3,
        },
      },
      { cause: "eosa_failed", step: "check", detail: "exit code 3" },
    ],
    [
      "a failed start of Python",
      { version: { stdout: "eosa 0.0.7\n", exitCode: 1 } },
      { cause: "eosa_failed", step: "version", detail: "exit code 1" },
    ],
    [
      "a failed list",
      { capabilities: { stdout: capabilities(), exitCode: 1 } },
      { cause: "eosa_failed", step: "capabilities" },
    ],
  ]
  it.each(cases)("does not count %s as a check", async (_label, steps, expected) => {
    const outcome = await check(steps, { limits: { outputBytes: 200_000 } })
    expect(outcome).toMatchObject({
      kind: "not_checked",
      executable: join(root, "bin", "eosa"),
      ...expected,
    })
  })

  it.each([
    ["another manifest", { manifest: { sha256: other, reference: "matched" } }],
    ["another file content", { files: [{ path: "paired/result.json", sha256: other }] }],
    ["no files", { files: [] }],
    [
      "one more file",
      {
        files: [
          { path: "paired/result.json", sha256: RESULT_FILE },
          { path: "paired/other.json", sha256: other },
        ],
      },
    ],
    [
      "a file named twice",
      {
        files: [
          { path: "paired/result.json", sha256: other },
          { path: "paired/result.json", sha256: RESULT_FILE },
        ],
      },
    ],
    [
      "the manifest in the list",
      {
        files: [
          { path: "paired/result.json", sha256: RESULT_FILE },
          { path: "manifest.json", sha256: MANIFEST },
        ],
      },
    ],
  ])("does not take an answer with %s", async (_label, change) => {
    expect(await check({ check: { stdout: json(change) } })).toMatchObject({
      kind: "not_checked",
      cause: "eosa_answer_for_other_record",
      step: "check",
    })
  })

  it("ends a silent eosa and the programs it started", async () => {
    const outcome = await check({ check: { hang: true } }, { limits: { checkMs: 4_000 } })
    expect(outcome).toMatchObject({ cause: "eosa_timed_out", step: "check" })
    const child = Number(await readFile(join(root, "bin", "child.pid"), "utf8"))
    await vi.waitFor(() => expect(() => process.kill(child, 0)).toThrow(), 5_000)
  })

  it("stops when the caller cancels", async () => {
    const cancel = new AbortController()
    const outcome = check({ version: { hang: true } }, { signal: cancel.signal })
    const child = await vi.waitFor(
      async () => Number(await readFile(join(root, "bin", "child.pid"), "utf8")),
      10_000,
    )
    cancel.abort()
    expect(await outcome).toMatchObject({ cause: "cancelled", step: "version" })
    await vi.waitFor(() => expect(() => process.kill(child, 0)).toThrow(), 5_000)
    expect(await check({}, { signal: AbortSignal.abort() })).toMatchObject({ cause: "cancelled" })
  })

  it("tells the caller what it waits for, only when a step is slow", async () => {
    const waits: string[] = []
    const outcome = await check(
      { check: { delayMs: 3_000 } },
      {
        onWait: ({ step, text }) => waits.push(`${step}: ${text.en}`),
        limits: { noticeMs: 2_000 },
      },
    )
    expect(outcome.kind).toBe("checked")
    expect(waits).toEqual([
      "check: eosa is checking the record. A large record can take more than one minute.",
    ])
  })

  it("goes on when the notice of a wait fails", async () => {
    const onWait = vi.fn(() => {
      throw new Error("closed terminal")
    })
    const outcome = await check({ check: { delayMs: 300 } }, { onWait, limits: { noticeMs: 1 } })
    expect(outcome.kind).toBe("checked")
    expect(onWait).toHaveBeenCalled()
  })

  it("waits longer than the first start on a Mac and than eosa needs for a large record", () => {
    expect(EOSA_CHECK_LIMITS.startMs).toBeGreaterThanOrEqual(60_000)
    expect(EOSA_CHECK_LIMITS.checkMs).toBeGreaterThanOrEqual(120_000)
  })

  it("gives eosa no key, no Python setting and not the working directory", async () => {
    for (const [name, value] of [
      ["ANTHROPIC_API_KEY", "secret"],
      ["OPENAI_API_KEY", "secret"],
      ["HTTPS_PROXY", "http://127.0.0.1:1"],
      ["PYTHONPATH", root],
      ["PYTHONSTARTUP", join(root, "x.py")],
      ["LD_PRELOAD", ""],
      ["NODE_OPTIONS", ""],
    ] as const)
      vi.stubEnv(name, value)
    expect((await check({})).kind).toBe("checked")
    for (const { cwd, env } of await calls()) {
      expect(cwd).toBe("/")
      // macOS adds this one to every process itself.
      const { __CF_USER_TEXT_ENCODING: _macos, ...given } = env
      expect(given).toEqual({
        HOME: join(root, "home"),
        LANG: "C",
        LC_ALL: "C",
        PATH: "/usr/bin:/bin",
        PYTHONSAFEPATH: "1",
        PYTHONUTF8: "1",
      })
    }
  })

  it("does not run an eosa that is in the exchange", async () => {
    await writeFakeEosa(join(root, "exchange", "bin"))
    const outcome = await check(null, {
      host: {
        path: join(root, "exchange", "bin"),
        home: join(root, "home"),
        workingDirectory: join(root, "work"),
        accountHome: join(root, "home"),
      },
    })
    expect(outcome).toMatchObject({
      cause: "eosa_location_not_trusted",
      step: null,
      detail: join(root, "exchange", "bin", "eosa"),
    })
  })

  it("still refuses an eosa inside a project repository when isolated from host tmp/.git", async () => {
    await mkdir(join(root, "work", ".git"), { recursive: true })
    await writeFakeEosa(join(root, "work", "tools"))
    const outcome = await check(null, {
      host: {
        path: join(root, "work", "tools"),
        home: join(root, "home"),
        workingDirectory: join(root, "work"),
        accountHome: join(root, "home"),
      },
    })
    expect(outcome).toMatchObject({
      kind: "not_checked",
      cause: "eosa_location_not_trusted",
      step: null,
      detail: join(root, "work", "tools", "eosa"),
    })
  })

  it("refuses a relative exchange directory", async () => {
    await expect(
      check(null, {
        exchange: {
          directory: "relative/exchange",
          format: FORMAT,
          manifestSha256: MANIFEST,
          files: new Map([["paired/result.json", RESULT_FILE]]),
        },
      }),
    ).rejects.toThrow(new TypeError("EOSA_EXCHANGE_DIRECTORY_NOT_ABSOLUTE"))
  })

  it("escapes control characters in detail", async () => {
    const weirdDir = join(root, "work", "bad\u001b[31m\r\n")
    await writeFakeEosa(weirdDir)
    const outcome = await check(null, {
      host: {
        path: weirdDir,
        home: join(root, "home"),
        workingDirectory: join(root, "work"),
        accountHome: join(root, "home"),
      },
    })
    expect(outcome.kind).toBe("not_checked")
    if (outcome.kind !== "not_checked") throw new Error("expected not_checked")
    expect(outcome.detail).not.toContain("\u001b")
    expect(outcome.detail).not.toContain("\r")
    expect(outcome.detail).not.toContain("\n")
    expect(outcome.detail).toContain("\\x1b")
    expect(outcome.detail).toContain("\\x0d")
    expect(outcome.detail).toContain("\\x0a")
  })

  it("kills a SIGTERM-ignoring eosa and its child on timeout and abort", async () => {
    const bin = join(root, "sigterm-ignore-bin")
    await mkdir(bin, { recursive: true })
    const script = join(bin, "eosa")
    await writeFile(
      script,
      `#!${process.execPath}
const { writeFileSync } = require("node:fs")
const { spawn } = require("node:child_process")
process.on("SIGTERM", () => {})
const child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: "inherit" })
writeFileSync(__dirname + "/child.pid", String(child.pid))
setInterval(() => {}, 1000)
`,
    )
    await chmod(script, 0o755)
    const cancel = new AbortController()
    const pending = check(null, {
      host: {
        path: bin,
        home: join(root, "home"),
        workingDirectory: join(root, "work"),
        accountHome: join(root, "home"),
      },
      signal: cancel.signal,
    })
    const child = await vi.waitFor(
      async () => Number(await readFile(join(bin, "child.pid"), "utf8")),
      10_000,
    )
    cancel.abort("SIGHUP")
    expect(await pending).toMatchObject({
      kind: "not_checked",
      cause: "cancelled",
      step: "version",
    })
    await vi.waitFor(() => expect(() => process.kill(child, 0)).toThrow(), 5_000)
  })

  it("reports the selected older executable when an older eosa sits earlier on PATH", async () => {
    const oldBin = join(root, "old-bin")
    const newBin = join(root, "new-bin")
    await writeFakeEosa(oldBin, { version: { stdout: "eosa 0.1.0\n" } })
    await writeFakeEosa(newBin, { version: { stdout: "eosa 0.0.7\n" } })
    const outcome = await check(null, {
      host: {
        path: [oldBin, newBin].join(delimiter),
        home: join(root, "home"),
        workingDirectory: join(root, "work"),
        accountHome: join(root, "home"),
      },
    })
    expect(outcome).toMatchObject({
      kind: "not_checked",
      cause: "eosa_version_differs",
      executable: join(oldBin, "eosa"),
      detail: "goppi 0.0.7, eosa 0.1.0",
    })
  })

  it("gives chmod guidance when a home .local/bin directory is world-writable (0777)", async () => {
    const localBin = join(root, "home", ".local", "bin")
    await writeFakeEosa(localBin)
    await chmod(localBin, 0o777)
    try {
      const outcome = await check(null, {
        host: {
          path: "",
          home: join(root, "home"),
          workingDirectory: join(root, "work"),
          accountHome: join(root, "home"),
        },
      })
      expect(outcome.kind).toBe("not_checked")
      if (outcome.kind !== "not_checked") throw new Error("expected not_checked")
      expect(outcome.cause).toBe("eosa_location_not_trusted")
      expect(outcome.fix.en).toContain("chmod")
      expect(outcome.fix.en).toContain(localBin)
      expect(outcome.fix.ko).toContain("chmod")
      expect(outcome.fix.ko).toContain(localBin)
    } finally {
      await chmod(localBin, 0o755)
    }
  })

  it("reconciles goppi own result against eosa goppi and recomputed fields, keeping the worse side", async () => {
    const ownBetter = {
      version: "0.0.7",
      result: "better" as const,
      reason: "threshold_met",
      stage: "held_in" as const,
      notices: [] as readonly string[],
    }
    const ownWorse = {
      version: "0.0.7",
      result: "worse" as const,
      reason: "decline_confirmed",
      stage: "held_in" as const,
      notices: [] as readonly string[],
    }

    // Matching passed human_review_required -> exit 4
    const agreed = await check({})
    expect(reconcileEosaCheck(ownBetter, agreed)).toMatchObject({
      reconciledResult: "better",
      gateConclusion: "human_review_required",
      gateReason: null,
      qualityExitCode: 4,
      goppiMatched: true,
    })

    // Notices mismatch: goppi [] vs eosa recomputed ["depends_on_stopped_baseline"] -> exit 3 (never 4!)
    const eosaExtraNotice = await check({
      check: {
        stdout: json({
          recomputed: {
            result: "better",
            reason: "threshold_met",
            stage: "held_in",
            notices: ["depends_on_stopped_baseline"],
          },
        }),
      },
    })
    expect(reconcileEosaCheck(ownBetter, eosaExtraNotice)).toMatchObject({
      reconciledResult: "better",
      gateConclusion: "rejected",
      gateReason: "goppi_result_mismatch",
      qualityExitCode: 3,
      goppiMatched: false,
      mismatchFields: ["notices"],
    })

    // Notices mismatch: goppi ["order_not_kept"] vs eosa recomputed [] -> exit 3 (never 4!)
    expect(reconcileEosaCheck({ ...ownBetter, notices: ["order_not_kept"] }, agreed)).toMatchObject(
      {
        reconciledResult: "better",
        gateConclusion: "rejected",
        gateReason: "goppi_result_mismatch",
        qualityExitCode: 3,
        goppiMatched: false,
        mismatchFields: ["notices"],
      },
    )

    // Same notices in different order (with duplicates) -> passes with exit 4
    const reorderedNotices = await check({
      check: {
        stdout: json({
          recomputed: {
            result: "better",
            reason: "threshold_met",
            stage: "held_in",
            notices: ["weak_baseline", "order_not_kept"],
          },
        }),
      },
    })
    expect(
      reconcileEosaCheck(
        { ...ownBetter, notices: ["order_not_kept", "weak_baseline", "order_not_kept"] },
        reorderedNotices,
      ),
    ).toMatchObject({
      reconciledResult: "better",
      gateConclusion: "human_review_required",
      gateReason: null,
      qualityExitCode: 4,
      goppiMatched: true,
      mismatchFields: [],
    })

    // Own is worse, but eosa claims better + human_review_required -> shows worse, rejects (exit 3)
    expect(reconcileEosaCheck(ownWorse, agreed)).toMatchObject({
      reconciledResult: "worse",
      gateConclusion: "rejected",
      gateReason: "goppi_result_mismatch",
      qualityExitCode: 3,
      goppiMatched: false,
      mismatchFields: ["result", "reason"],
    })

    // Own is better, but eosa reports worse -> shows worse, rejects (exit 3)
    const eosaWorse = await check({
      check: {
        stdout: json({
          goppi: {
            version: "0.0.7",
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
        }),
      },
    })
    expect(reconcileEosaCheck(ownBetter, eosaWorse)).toMatchObject({
      reconciledResult: "worse",
      gateConclusion: "rejected",
      gateReason: "goppi_result_mismatch",
      qualityExitCode: 3,
      goppiMatched: false,
    })

    // Checked + failed with goppi: null (record_pin_mismatch) -> gateReason is check_failed (exit 3), not goppi_result_mismatch
    const diff = await check({ check: { stdout: JSON.stringify(changedManifest(other)) } })
    expect(reconcileEosaCheck(ownBetter, diff)).toMatchObject({
      gateConclusion: "rejected",
      gateReason: "check_failed",
      qualityExitCode: 3,
      goppiMatched: false,
      mismatchFields: [],
    })

    // Not checked -> rejects (exit 3)
    const missing = await check(null, {
      host: {
        path: join(root, "empty-bin"),
        home: join(root, "home"),
        workingDirectory: join(root, "work"),
        accountHome: join(root, "home"),
      },
    })
    expect(reconcileEosaCheck(ownBetter, missing)).toMatchObject({
      reconciledResult: "better",
      gateConclusion: "rejected",
      gateReason: "eosa_not_found",
      qualityExitCode: 3,
    })
  })

  it("rejects checked + passed + goppiMatched + better|not_worse when conclusion is rejected (required_condition_not_met)", async () => {
    for (const [result, reason] of [
      ["better", "improvement_met"],
      ["not_worse", "margin_met"],
    ] as const) {
      const own = {
        version: "0.0.7",
        result,
        reason,
        stage: "held_in" as const,
        notices: [] as readonly string[],
      }
      const outcome = await check({
        check: {
          stdout: json({
            status: "passed",
            reasons: [],
            differences: [],
            goppi: { version: "0.0.7", result, reason, stage: "held_in" },
            recomputed: { result, reason, stage: "held_in", notices: [] },
            conclusion: "rejected",
            conclusion_reason: "required_condition_not_met",
          }),
        },
      })
      expect(outcome.kind).toBe("checked")
      expect(reconcileEosaCheck(own, outcome)).toMatchObject({
        reconciledResult: result,
        gateConclusion: "rejected",
        gateReason: "required_condition_not_met",
        qualityExitCode: 3,
        goppiMatched: true,
        mismatchFields: [],
      })
    }
  })

  it("covers every reconcileEosaCheck conclusion table cell and worseComparisonResult 6-rank total order", async () => {
    // not_worse + passed + human_review_required -> exit 4
    const ownNotWorse = {
      version: "0.0.7",
      result: "not_worse" as const,
      reason: "margin_met",
      stage: "held_out" as const,
      notices: [] as readonly string[],
    }
    const notWorseOk = await check({
      check: {
        stdout: json({
          status: "passed",
          goppi: { version: "0.0.7", result: "not_worse", reason: "margin_met", stage: "held_out" },
          recomputed: {
            result: "not_worse",
            reason: "margin_met",
            stage: "held_out",
            notices: [],
          },
          conclusion: "human_review_required",
          conclusion_reason: null,
        }),
      },
    })
    expect(reconcileEosaCheck(ownNotWorse, notWorseOk)).toMatchObject({
      reconciledResult: "not_worse",
      gateConclusion: "human_review_required",
      gateReason: null,
      qualityExitCode: 4,
      goppiMatched: true,
    })

    // unchanged / inconclusive / not_available -> always rejected (exit 3)
    for (const [result, reason] of [
      ["unchanged", "improvement_not_met"],
      ["inconclusive", "minimum_pairs_not_met"],
      ["not_available", "stage_not_evaluated"],
    ] as const) {
      const own = {
        version: "0.0.7",
        result,
        reason,
        stage: "held_in" as const,
        notices: [] as readonly string[],
      }
      const outcome = await check({
        check: {
          stdout: json({
            status: "passed",
            goppi: { version: "0.0.7", result, reason, stage: "held_in" },
            recomputed: { result, reason, stage: "held_in", notices: [] },
            conclusion: "rejected",
            conclusion_reason: "result_not_accepted",
          }),
        },
      })
      expect(outcome.kind).toBe("checked")
      expect(reconcileEosaCheck(own, outcome)).toMatchObject({
        reconciledResult: result,
        gateConclusion: "rejected",
        gateReason: "result_not_accepted",
        qualityExitCode: 3,
        goppiMatched: true,
      })
    }

    // 6-rank total order: worse < not_available < inconclusive < unchanged < not_worse < better
    const order = [
      "worse",
      "not_available",
      "inconclusive",
      "unchanged",
      "not_worse",
      "better",
    ] as const
    for (let i = 0; i < order.length; i += 1) {
      const left = order[i] as (typeof order)[number]
      expect(worseComparisonResult(left, null)).toBe(left)
      expect(worseComparisonResult(left, undefined)).toBe(left)
      for (let j = 0; j < order.length; j += 1) {
        const right = order[j] as (typeof order)[number]
        const expected = order[Math.min(i, j)]
        expect(worseComparisonResult(left, right)).toBe(expected)
      }
    }
    expect(worseComparisonResult("better", "unknown_future_label")).toBe("not_available")
    expect(worseComparisonResult("worse", "unknown_future_label")).toBe("worse")
  })

  it("refuses path-escaping aliases in runV4EosaCheck before touching the filesystem", async () => {
    for (const badAlias of ["../escape", "sub/dir", ""]) {
      await expect(
        runV4EosaCheck({
          projectRoot: join(root, "work"),
          alias: badAlias,
          own: {
            version: "0.0.7",
            result: "better",
            reason: "improvement_met",
            stage: "held_in",
            notices: [],
          },
          host: {
            path: "",
            home: join(root, "home"),
            workingDirectory: join(root, "work"),
            accountHome: join(root, "home"),
          },
          signal: new AbortController().signal,
        }),
      ).rejects.toThrow()
    }
  })

  it("names the command of pipx wherever a person must update eosa", () => {
    const { eosa_format_not_supported, eosa_output_too_large } = EOSA_NOT_CHECKED_FIXES
    for (const { ko, en } of [eosa_format_not_supported, eosa_output_too_large])
      for (const text of [ko, en]) {
        expect(text).toContain("`uv tool install eosa@latest`")
        expect(text).toContain("`pipx upgrade eosa`")
      }
  })

  it("has one line for each cause in the two languages", () => {
    for (const fix of Object.values(EOSA_NOT_CHECKED_FIXES)) {
      expect(fix.ko).toMatch(/^[^\n]*[가-힣][^\n]*\.$/u)
      expect(fix.en).toMatch(/^[ -~]+\.$/u)
    }
  })
})
