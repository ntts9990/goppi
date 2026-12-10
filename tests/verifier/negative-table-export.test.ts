import { execFileSync, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { afterEach, describe, expect, it } from "vitest"

import {
  assertCatalogMatchesSource,
  CATALOG,
  LANE_TEST_PATH,
  NegativeTableError,
} from "../../scripts/verifier-negative-table/catalog.js"
import {
  createLaneCommand,
  describeLaneCommand,
  runLaneCommand,
} from "../../scripts/verifier-negative-table/lane.js"
import {
  assertInternallyConsistent,
  buildRows,
  buildTable,
  laneFilePath,
  parseVitestJsonReport,
  type ReportOrigin,
  renderJson,
  renderMarkdown,
} from "../../scripts/verifier-negative-table/table.js"

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url))
const script = join(repositoryRoot, "scripts/export-verifier-negative-table.ts")
const loader = import.meta.resolve("tsx")
const laneFile = join(repositoryRoot, LANE_TEST_PATH)
const GENERATED_AT = "2026-09-15T00:00:00.000Z"
const RUN_START = Date.UTC(2026, 8, 15, 8, 14, 17)
const FILE_START = RUN_START + 251
const TEST_DURATION_MS = 1000
const FILE_END = FILE_START + TEST_DURATION_MS * 14 + 400
const SUPPLIED: ReportOrigin = { kind: "supplied", reportSha256: "f".repeat(64) }
const LANE_STUB = { path: laneFile, sha256: "a".repeat(64) }

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("negative table catalog", () => {
  it("names only tests the Docker lane still declares", async () => {
    const source = await readFile(laneFile, "utf8")

    expect(() => assertCatalogMatchesSource(source)).not.toThrow()
    expect(CATALOG).toHaveLength(14)
  })

  it("refuses a lane source that renamed a catalogued test", async () => {
    const source = await readFile(laneFile, "utf8")
    const renamed = source.replace(
      JSON.stringify(catalogTitle(2)),
      JSON.stringify("something else entirely"),
    )

    expect(() => assertCatalogMatchesSource(renamed)).toThrow(NegativeTableError)
    expect(() => assertCatalogMatchesSource(renamed)).toThrow(/no longer declares 1/u)
  })

  it("says only what the lane asserts about the runner image", () => {
    // The lane asserts `.git` is absent from BOTH images, and that the pinned tests and
    // support files are absent from the runner while present in the verifier.
    const row = CATALOG[10]

    expect(row?.kind).toBe("isolation")
    expect(row?.goppiVerdict).toContain("두 이미지 모두에 없음")
    expect(row?.goppiVerdict).not.toMatch(/셋 다/u)
  })

  it("keeps reason codes that only a source comment mentions out of the outcome column", () => {
    const imageUnavailable = CATALOG[6]
    const pinnedDigest = CATALOG[9]

    expect(imageUnavailable?.goppiVerdict).toContain("IMAGE_UNAVAILABLE")
    expect(imageUnavailable?.goppiVerdict).not.toContain("verifier_infra")
    expect(imageUnavailable?.mechanism).toContain("verifier_infra")
    expect(pinnedDigest?.goppiVerdict).not.toContain("PINNED_TEST_DIGEST")
    expect(pinnedDigest?.mechanism).toContain("PINNED_TEST_DIGEST")
  })
})

describe("negative table mapping", () => {
  it("derives one row per lane result, in catalog order", () => {
    const table = buildTable({
      report: parse(passingReport()),
      reportPath: "report.json",
      generatedAt: GENERATED_AT,
      origin: SUPPLIED,
      laneFile: LANE_STUB,
    })

    expect(table.rows.map((row) => row.fullName)).toEqual(CATALOG.map((entry) => entry.fullName))
    expect(table.rows.map((row) => row.index)).toEqual(
      Array.from({ length: 14 }, (_, index) => index + 1),
    )
    expect(table.rows.every((row) => row.laneStatus === "passed")).toBe(true)
    expect(table.summary).toEqual({ total: 14, controls: 4, noVerdict: 9, isolation: 1 })
    expect(table.source.laneFile).toBe(laneFile)
    expect(table.source.runStartedAt).toBe(new Date(RUN_START).toISOString())
  })

  it("orders rows by the catalog even when vitest reported them shuffled", () => {
    const report = parse(
      withAssertions(passingReport(), [...assertionsOf(passingReport())].reverse()),
    )

    expect(buildRows(report, "report.json").map((row) => row.fullName)).toEqual(
      CATALOG.map((entry) => entry.fullName),
    )
  })

  it("reports the lane path the report named, for the caller to check on disk", () => {
    expect(laneFilePath(parse(passingReport()), "report.json")).toBe(laneFile)
  })

  it("renders a Markdown table whose rows carry the presenter columns", () => {
    const markdown = renderMarkdown(table())

    const rows = markdown.split("\n").filter((line) => /^\| \d+ \| /u.test(line))
    expect(rows).toHaveLength(14)
    expect(markdown).toContain(
      "| # | 교란 | 순진한 채점기 | 이 lane이 확인한 것 | 구현상 장치 | lane |",
    )
    for (const row of table().rows) expect(markdown).toContain(row.mechanism)
    // Every cell stays on its own row, so prose can never split or add a column.
    for (const line of rows) expect(line.split(/(?<!\\)\|/u)).toHaveLength(8)
  })
})

describe("negative table caveats and provenance", () => {
  it("names the limits the pilot documentation records", () => {
    const markdown = renderMarkdown(table())

    expect(markdown).toContain("명시적 오답의 false, 정상 답의 판정 보류")
    expect(markdown).toContain("두 번째 사례의 all-pass도 `companion_test_indeterminate`")
    expect(markdown).toContain("선별(screening) 전용")
    expect(markdown).toContain("human_review: required")
    expect(markdown).toContain("경계가 아니라 tripwire")
    expect(markdown).toContain("위조 행은 matcher 수준 공격을 실제 Docker에서 재현")
    expect(markdown).toContain("위조 답과 정상 답의 all-pass를 모두 판정 보류")
  })

  it("separates what the lane asserted from what the source merely implements", () => {
    const markdown = renderMarkdown(table())

    expect(markdown).toContain("`구현상 장치`는 소스가 그렇게 되어 있다는 설명이고")
  })

  it("says a supplied report's origin is unverified, and prints both digests", () => {
    const markdown = renderMarkdown(table({ kind: "supplied", reportSha256: "b".repeat(64) }))

    expect(markdown).toContain("건네받은 보고서 (실행 주체 미검증)")
    expect(markdown).toContain("정말 vitest 실행으로")
    expect(markdown).toContain("b".repeat(64))
    expect(markdown).toContain(LANE_STUB.sha256)
    // The lane digest must not be sold as proof the run used those bytes.
    expect(markdown).toContain("증명하지는 않는다")
  })

  it("names the command when it ran the lane itself", () => {
    const markdown = renderMarkdown(
      table({
        kind: "self_run",
        command: "GOPPI_DOCKER_TESTS=1 /usr/bin/node vitest.mjs run",
        reportSha256: "c".repeat(64),
      }),
    )

    expect(markdown).toContain("이 도구가 직접 실행")
    expect(markdown).toContain("GOPPI_DOCKER_TESTS=1 /usr/bin/node vitest.mjs run")
    expect(markdown).not.toContain("미검증")
  })

  it("prints the lane path from the report, not a hardcoded constant", () => {
    const elsewhere = `/somewhere/else/${LANE_TEST_PATH}`
    const markdown = renderMarkdown(
      buildTable({
        report: parse(withLaneName(passingReport(), elsewhere)),
        reportPath: "report.json",
        generatedAt: GENERATED_AT,
        origin: SUPPLIED,
        laneFile: { path: elsewhere, sha256: LANE_STUB.sha256 },
      }),
    )

    expect(markdown).toContain(elsewhere)
  })

  it("keeps hostile path text inside one provenance code span", () => {
    const hostile = "report-`\n## FORGED SECTION\n"
    const built = buildTable({
      report: parse(passingReport()),
      reportPath: hostile,
      generatedAt: GENERATED_AT,
      origin: SUPPLIED,
      laneFile: { path: `${hostile}${LANE_TEST_PATH}`, sha256: LANE_STUB.sha256 },
    })
    const rendered = renderMarkdown(built)
    expect(rendered.split("\n").some((line) => line === "## FORGED SECTION")).toBe(false)
    expect(rendered).toMatch(/- 보고서: ``[^\n]*report-` ## FORGED SECTION[^\n]*``/u)
    expect(rendered).toMatch(/- lane: ``[^\n]*report-` ## FORGED SECTION[^\n]*``/u)
    expect(JSON.parse(renderJson(built)).source.reportPath).toBe(hostile)
  })

  it("uses a fence longer than backticks in the exact self-run command", () => {
    const command = "node 'one'\n```\n## FORGED SECTION\n```\nnode 'two'"
    const rendered = renderMarkdown(
      table({ kind: "self_run", command, reportSha256: "c".repeat(64) }),
    )
    expect(rendered).toContain(`\n\`\`\`\`\n${command}\n\`\`\`\`\n`)
  })
})

describe("negative table internal consistency", () => {
  it("accepts the shape a real vitest run produces", () => {
    expect(() =>
      assertInternallyConsistent(parse(passingReport()), "report.json", Date.now()),
    ).not.toThrow()
  })

  it("rejects a declared test count that disagrees with the results listed", () => {
    // Passing assertions must not conceal a contradictory declared test count.
    const report = parse({ ...passingReport(), numTotalTests: 0 })

    expect(() => assertInternallyConsistent(report, "report.json", Date.now())).toThrow(
      /declares numTotalTests 0 but lists 14/u,
    )
  })

  it("rejects a run whose start time is impossible", () => {
    const stale = parse({ ...passingReport(), startTime: 0 })
    const future = parse(passingReport())

    expect(() => assertInternallyConsistent(stale, "report.json", Date.now())).toThrow(
      /implausible run startTime/u,
    )
    expect(() => assertInternallyConsistent(future, "report.json", RUN_START - 86_400_000)).toThrow(
      /starts in the future/u,
    )
  })

  it("rejects a lane file with no wall clock of its own", () => {
    const base = passingReport()
    const withoutTimes = parse({
      ...base,
      testResults: [{ name: laneFile, assertionResults: assertionsOf(base) }],
    })
    const backwards = parse(withFileTimes(base, FILE_START, FILE_START))

    expect(() => assertInternallyConsistent(withoutTimes, "report.json", Date.now())).toThrow(
      /omits startTime\/endTime/u,
    )
    expect(() => assertInternallyConsistent(backwards, "report.json", Date.now())).toThrow(
      /at or before it started/u,
    )
  })

  it("rejects a lane that claims to start before the run containing it", () => {
    const report = parse(withFileTimes(passingReport(), RUN_START - 1, FILE_END))

    expect(() => assertInternallyConsistent(report, "report.json", Date.now())).toThrow(
      /before the run it belongs to/u,
    )
  })

  it("rejects tests that record no time spent", () => {
    const zeroed = assertionsOf(passingReport()).map((assertion) => ({
      ...assertion,
      duration: 0,
    }))
    const report = parse(withAssertions(passingReport(), zeroed))

    expect(() => assertInternallyConsistent(report, "report.json", Date.now())).toThrow(
      /no positive duration/u,
    )
  })

  it("rejects more test time than the file run could hold", () => {
    const stretched = assertionsOf(passingReport()).map((assertion) => ({
      ...assertion,
      duration: TEST_DURATION_MS * 10,
    }))
    const report = parse(withAssertions(passingReport(), stretched))

    expect(() => assertInternallyConsistent(report, "report.json", Date.now())).toThrow(
      /of test time inside a/u,
    )
  })

  it("tolerates per-test durations that round just past the file clock", () => {
    // Per-test duration rounding can make the sum slightly exceed the file wall time.
    const nudged = assertionsOf(passingReport()).map((assertion) => ({
      ...assertion,
      duration: (FILE_END - FILE_START) / 14 + 0.05,
    }))
    const report = parse(withAssertions(passingReport(), nudged))

    expect(() => assertInternallyConsistent(report, "report.json", Date.now())).not.toThrow()
  })
})

describe("negative table refusals", () => {
  it("rejects text that is not a vitest JSON report", () => {
    expect(() => parseVitestJsonReport("not json", "report.json")).toThrow(/is not JSON/u)
    expect(() => parseVitestJsonReport(JSON.stringify({ ok: true }), "report.json")).toThrow(
      /is not a vitest JSON report/u,
    )
  })

  it("rejects a lane that was skipped rather than run", () => {
    // Running this lane without GOPPI_DOCKER_TESTS produces
    // exactly this: fourteen skipped tests and `success: true`. A green-looking report of a
    // lane that never reached Docker must not render a table.
    const report = parse(passingReport("skipped"))

    expect(() => buildRows(report, "report.json")).toThrow(NegativeTableError)
    expect(() => buildRows(report, "report.json")).toThrow(/as skipped, not passed/u)
  })

  it("rejects a lane with a failed test", () => {
    const failed = assertionsOf(passingReport()).map((assertion, index) =>
      index === 4 ? { ...assertion, status: "failed" } : assertion,
    )
    const report = parse({ ...withAssertions(passingReport(), failed), success: false })

    expect(() => buildRows(report, "report.json")).toThrow(/as failed, not passed/u)
  })

  it("rejects an all-passed report that vitest still marked unsuccessful", () => {
    const report = parse({ ...passingReport(), success: false })

    expect(() => buildRows(report, "report.json")).toThrow(/unsuccessful vitest run/u)
  })

  it("rejects a report with one test too few", () => {
    const report = parse(
      withAssertions(passingReport(), assertionsOf(passingReport()).slice(0, 13)),
    )

    expect(() => buildRows(report, "report.json")).toThrow(/reports 13 test\(s\)/u)
    expect(() => buildRows(report, "report.json")).toThrow(/the table describes 14/u)
  })

  it("refuses a historical eleven-row report against the current fourteen-test lane", () => {
    const oldReport = parse({
      ...withAssertions(passingReport(), assertionsOf(passingReport()).slice(0, 11)),
      numTotalTests: 11,
    })
    expect(() => assertInternallyConsistent(oldReport, "old-report.json", Date.now())).not.toThrow()
    expect(() => buildRows(oldReport, "old-report.json")).toThrow(
      /reports 11 test\(s\).*describes 14/u,
    )
  })

  it("rejects a report with one test too many", () => {
    const extra: Assertion = {
      ancestorTitles: ["companion test Docker verifier"],
      fullName: "companion test Docker verifier extra",
      title: "extra",
      status: "passed",
      duration: TEST_DURATION_MS,
      failureMessages: [],
    }
    const report = parse(withAssertions(passingReport(), [...assertionsOf(passingReport()), extra]))

    expect(() => buildRows(report, "report.json")).toThrow(/reports 15 test\(s\)/u)
  })

  it("rejects a report whose test names the catalog does not describe", () => {
    const renamed = assertionsOf(passingReport()).map((assertion, index) =>
      index === 0
        ? { ...assertion, fullName: "companion test Docker verifier does something new" }
        : assertion,
    )
    const report = parse(withAssertions(passingReport(), renamed))

    expect(() => buildRows(report, "report.json")).toThrow(/uncatalogued test/u)
  })

  it("rejects a report whose full name and title disagree", () => {
    const mismatched = assertionsOf(passingReport()).map((assertion, index) =>
      index === 0 ? { ...assertion, title: "different title" } : assertion,
    )
    expect(() =>
      buildRows(parse(withAssertions(passingReport(), mismatched)), "report.json"),
    ).toThrow(/title inconsistent/u)
  })

  it("rejects a report that names the same test twice", () => {
    const duplicated = assertionsOf(passingReport()).map((assertion, index) =>
      index === 1
        ? { ...assertion, fullName: catalogFullName(0), title: catalogTitle(0) }
        : assertion,
    )
    const report = parse(withAssertions(passingReport(), duplicated))

    expect(() => buildRows(report, "report.json")).toThrow(/more than once/u)
  })

  it("rejects a report for some other test file", () => {
    const report = parse(withLaneName(passingReport(), "/repo/tests/verifier/protocol.test.ts"))

    expect(() => buildRows(report, "report.json")).toThrow(/contains no results for/u)
  })

  it("rejects a whole-suite report that buried the lane among other files", () => {
    const base = passingReport()
    const report = parse({
      ...base,
      testResults: [
        ...base.testResults,
        { name: "/repo/tests/verifier/protocol.test.ts", status: "passed", assertionResults: [] },
      ],
    })

    expect(() => buildRows(report, "report.json")).toThrow(/mixes 1 other test file/u)
  })
})

describe("negative table lane command", () => {
  it("uses the synthetic lane when the fixture is absent and refuses explicit empty values", () => {
    const defaultCommand = createLaneCommand({
      repositoryRoot: "/repo",
      reportPath: "/out/report.json",
      fixturePath: undefined,
      nodeExecutable: "/usr/bin/node",
    })
    expect(defaultCommand.env).toEqual({ GOPPI_DOCKER_TESTS: "1" })
    expect(describeLaneCommand(defaultCommand)).toBe(
      `env -u GOPPI_CASES_FIXTURE GOPPI_DOCKER_TESTS=1 /usr/bin/node /repo/node_modules/vitest/vitest.mjs run ${LANE_TEST_PATH} --maxWorkers=1 --reporter=json --outputFile=/out/report.json`,
    )
    for (const fixturePath of ["", "   "]) {
      expect(() =>
        createLaneCommand({
          repositoryRoot: "/repo",
          reportPath: "/out/report.json",
          fixturePath,
          nodeExecutable: "/usr/bin/node",
        }),
      ).toThrow(/GOPPI_CASES_FIXTURE/u)
    }
  })

  it("scrubs an inherited fixture for the synthetic command and keeps explicit paths", async () => {
    const root = await temporaryRoot()
    const previous = Reflect.get(process.env, "GOPPI_CASES_FIXTURE") as string | undefined
    Reflect.set(process.env, "GOPPI_CASES_FIXTURE", "/ambient/should-not-leak.json")
    try {
      const marker = join(root, "fixture-env.txt")
      await runLaneCommand(
        {
          executable: process.execPath,
          argv: [
            "-e",
            "require('node:fs').writeFileSync(process.argv[1], process.env.GOPPI_CASES_FIXTURE ?? 'absent')",
            marker,
          ],
          env: { GOPPI_DOCKER_TESTS: "1" },
        },
        { cwd: root },
      )
      expect(await readFile(marker, "utf8")).toBe("absent")
      const explicit = createLaneCommand({
        repositoryRoot: "/repo",
        reportPath: "/out/report.json",
        fixturePath: "/fixtures/cases.json",
        nodeExecutable: process.execPath,
      })
      expect(Reflect.get(explicit.env, "GOPPI_CASES_FIXTURE")).toBe("/fixtures/cases.json")
      await runLaneCommand(
        {
          executable: process.execPath,
          argv: [
            "-e",
            "require('node:fs').writeFileSync(process.argv[1], process.env.GOPPI_CASES_FIXTURE ?? 'absent')",
            marker,
          ],
          env: explicit.env,
        },
        { cwd: root },
      )
      expect(await readFile(marker, "utf8")).toBe("/fixtures/cases.json")
    } finally {
      if (previous === undefined) Reflect.deleteProperty(process.env, "GOPPI_CASES_FIXTURE")
      else Reflect.set(process.env, "GOPPI_CASES_FIXTURE", previous)
    }
  })

  it("describes a shell-safe command that reproduces the actual fixture and argv", async () => {
    const root = await temporaryRoot()
    const marker = join(root, "command marker.json")
    const executable = process.execPath
    const script =
      "require('node:fs').writeFileSync(process.argv[1], JSON.stringify({fixture:process.env.GOPPI_CASES_FIXTURE ?? null,args:process.argv.slice(2)}))"
    const explicit = {
      executable,
      argv: ["-e", script, marker, "space arg", "it's;safe"],
      env: { GOPPI_DOCKER_TESTS: "1", GOPPI_CASES_FIXTURE: "/fixtures/it's ;case.json" },
    }
    execFileSync("/bin/sh", ["-c", describeLaneCommand(explicit)], { cwd: root })
    expect(JSON.parse(await readFile(marker, "utf8"))).toEqual({
      fixture: "/fixtures/it's ;case.json",
      args: ["space arg", "it's;safe"],
    })
    const synthetic = { ...explicit, env: { GOPPI_DOCKER_TESTS: "1" } }
    execFileSync("/bin/sh", ["-c", describeLaneCommand(synthetic)], {
      cwd: root,
      env: { ...process.env, GOPPI_CASES_FIXTURE: "/ambient/ignored.json" },
    })
    expect(JSON.parse(await readFile(marker, "utf8"))).toEqual({
      fixture: null,
      args: ["space arg", "it's;safe"],
    })
  })

  it("runs only the lane file, single worker, JSON reporter, with both gating variables", () => {
    const command = createLaneCommand({
      repositoryRoot: "/repo",
      reportPath: "/out/report.json",
      fixturePath: "/fixtures/cases.json",
      nodeExecutable: "/usr/bin/node",
    })

    expect(command.executable).toBe("/usr/bin/node")
    expect(command.argv).toEqual([
      "/repo/node_modules/vitest/vitest.mjs",
      "run",
      LANE_TEST_PATH,
      "--maxWorkers=1",
      "--reporter=json",
      "--outputFile=/out/report.json",
    ])
    expect(command.env).toEqual({
      GOPPI_DOCKER_TESTS: "1",
      GOPPI_CASES_FIXTURE: "/fixtures/cases.json",
    })
    expect(describeLaneCommand(command)).toBe(
      "GOPPI_CASES_FIXTURE=/fixtures/cases.json GOPPI_DOCKER_TESTS=1 /usr/bin/node " +
        `/repo/node_modules/vitest/vitest.mjs run ${LANE_TEST_PATH} --maxWorkers=1 --reporter=json --outputFile=/out/report.json`,
    )
  })

  it("resolves on a zero exit and throws on a non-zero one", async () => {
    const root = await temporaryRoot()

    await expect(
      runLaneCommand(
        { executable: process.execPath, argv: ["-e", "process.exit(0)"], env: {} },
        { cwd: root },
      ),
    ).resolves.toBeUndefined()
    await expect(
      runLaneCommand(
        { executable: process.execPath, argv: ["-e", "process.exit(3)"], env: {} },
        { cwd: root },
      ),
    ).rejects.toThrow(/exited with code 3/u)
  })
})

describe("negative table command", () => {
  it("removes this attempt's outputs when JSON publication fails and preserves inputs", async () => {
    const root = await temporaryRoot()
    const reportPath = join(root, "lane-report.json")
    const report = JSON.stringify(passingReport())
    const blocked = join(root, "verifier-negative-table.json")
    await writeFile(reportPath, report)
    await mkdir(blocked)
    await writeFile(join(blocked, "sentinel.txt"), "keep directory contents")
    await writeFile(join(root, "unrelated.txt"), "keep unrelated file")

    const result = await invoke(["--report", reportPath, "--out-dir", root])

    expect(result.code).toBe(1)
    expect(result.stdout).toBe("")
    expect(result.stderr).toMatch(/EISDIR|EPERM|EACCES/u)
    expect((await readdir(root)).sort()).toEqual([
      "lane-report.json",
      "unrelated.txt",
      "verifier-negative-table.json",
    ])
    expect(await readFile(reportPath, "utf8")).toBe(report)
    expect(await readFile(join(blocked, "sentinel.txt"), "utf8")).toBe("keep directory contents")
    expect(await readFile(join(root, "unrelated.txt"), "utf8")).toBe("keep unrelated file")
  })

  it("preserves prior exports when a new report fails validation", async () => {
    const root = await temporaryRoot()
    const reportPath = join(root, "lane-report.json")
    const report = JSON.stringify(passingReport("skipped"))
    const markdown = join(root, "verifier-negative-table.md")
    const json = join(root, "verifier-negative-table.json")
    await writeFile(reportPath, report)
    await writeFile(markdown, "previous Markdown")
    await writeFile(json, "previous JSON")

    const result = await invoke(["--report", reportPath, "--out-dir", root])

    expect(result.code).toBe(1)
    expect(result.stdout).toBe("")
    expect(await readFile(markdown, "utf8")).toBe("previous Markdown")
    expect(await readFile(json, "utf8")).toBe("previous JSON")
    expect(await readFile(reportPath, "utf8")).toBe(report)
    expect((await readdir(root)).sort()).toEqual([
      "lane-report.json",
      "verifier-negative-table.json",
      "verifier-negative-table.md",
    ])
  })

  it.each([false, true])(
    "writes both artifacts with prior exports present: %s",
    async (existing) => {
      const root = await temporaryRoot()
      const text = JSON.stringify(passingReport())
      const reportPath = join(root, "lane.json")
      await writeFile(reportPath, text, "utf8")
      if (existing) {
        await writeFile(join(root, "verifier-negative-table.md"), "previous Markdown")
        await writeFile(join(root, "verifier-negative-table.json"), "previous JSON")
      }

      const result = await invoke(["--report", reportPath, "--out-dir", root])

      expect(result.code).toBe(0)
      const markdown = await readFile(join(root, "verifier-negative-table.md"), "utf8")
      const json: unknown = JSON.parse(
        await readFile(join(root, "verifier-negative-table.json"), "utf8"),
      )
      expect(markdown.split("\n").filter((line) => /^\| \d+ \| /u.test(line))).toHaveLength(14)
      expect(json).toMatchObject({
        schema: "goppi.verifier_negative_table.v1",
        summary: { total: 14, controls: 4, noVerdict: 9, isolation: 1 },
        source: {
          reportPath,
          laneFile,
          reportOrigin: "supplied",
          reportSha256: createHash("sha256").update(text, "utf8").digest("hex"),
          laneFileSha256: createHash("sha256")
            .update(await readFile(laneFile, "utf8"), "utf8")
            .digest("hex"),
          laneCommand: null,
        },
      })
      expect(result.stdout).toContain("report origin: supplied")
    },
  )

  it("refuses a forged report with an inconsistent test count and missing lane path", async () => {
    const root = await temporaryRoot()
    const reportPath = join(root, "forged.json")
    // Passing assertions, a lane path under a directory that does not exist, and numTotalTests zero.
    await writeFile(
      reportPath,
      JSON.stringify({
        ...withLaneName(passingReport(), `/no/such/directory/${LANE_TEST_PATH}`),
        numTotalTests: 0,
      }),
      "utf8",
    )

    const result = await invoke(["--report", reportPath, "--out-dir", root])

    expect(result.code).toBe(1)
    expect(result.stderr).toMatch(/declares numTotalTests 0 but lists 14/u)
    await expect(readFile(join(root, "verifier-negative-table.md"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it("refuses a report naming a lane file that is not on disk", async () => {
    const root = await temporaryRoot()
    const reportPath = join(root, "absent-lane.json")
    await writeFile(
      reportPath,
      JSON.stringify(withLaneName(passingReport(), `/no/such/directory/${LANE_TEST_PATH}`)),
      "utf8",
    )

    const result = await invoke(["--report", reportPath, "--out-dir", root])

    expect(result.code).toBe(1)
    expect(result.stderr).toMatch(/no such file exists here/u)
    await expect(readFile(join(root, "verifier-negative-table.md"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it("fails loudly and writes nothing when the report is missing", async () => {
    const root = await temporaryRoot()

    const result = await invoke(["--report", join(root, "absent.json"), "--out-dir", root])

    expect(result.code).toBe(1)
    expect(result.stderr).toMatch(/cannot read .*absent\.json/u)
    await expect(readFile(join(root, "verifier-negative-table.md"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it("fails loudly and writes nothing when the lane was skipped", async () => {
    const root = await temporaryRoot()
    const reportPath = join(root, "lane.json")
    await writeFile(reportPath, JSON.stringify(passingReport("skipped")), "utf8")

    const result = await invoke(["--report", reportPath, "--out-dir", root])

    expect(result.code).toBe(1)
    expect(result.stderr).toMatch(/no positive duration|not passed/u)
    await expect(
      readFile(join(root, "verifier-negative-table.json"), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("refuses invalid arguments", async () => {
    const root = await temporaryRoot()

    for (const args of [[], ["--report"], ["--run", "--report", "x"], ["--bogus"]]) {
      const result = await invoke([...args, "--out-dir", root])

      expect(result.code).toBe(1)
      expect(result.stderr).toMatch(/invalid arguments/u)
    }
  })
})

type Assertion = Readonly<{
  ancestorTitles: readonly string[]
  fullName: string
  title: string
  status: string
  duration?: number
  failureMessages: readonly string[]
}>
type FileResult = Readonly<{
  name: string
  status?: string
  startTime?: number
  endTime?: number
  assertionResults: readonly Assertion[]
}>
type Report = Readonly<{
  numTotalTests: number
  startTime: number
  success: boolean
  testResults: readonly FileResult[]
}>

/** A report shaped exactly like vitest 4's JSON reporter output for this lane. */
function passingReport(status = "passed"): Report {
  return {
    numTotalTests: CATALOG.length,
    startTime: RUN_START,
    success: true,
    testResults: [
      {
        name: laneFile,
        status: "passed",
        startTime: FILE_START,
        endTime: FILE_END,
        assertionResults: CATALOG.map((entry) => ({
          ancestorTitles: ["companion test Docker verifier"],
          fullName: entry.fullName,
          title: entry.title,
          status,
          ...(status === "passed" ? { duration: TEST_DURATION_MS } : {}),
          failureMessages: [],
        })),
      },
    ],
  }
}

function table(origin: ReportOrigin = SUPPLIED) {
  return buildTable({
    report: parse(passingReport()),
    reportPath: "report.json",
    generatedAt: GENERATED_AT,
    origin,
    laneFile: LANE_STUB,
  })
}

function parse(report: Report) {
  return parseVitestJsonReport(JSON.stringify(report), "report.json")
}

function laneResultOf(report: Report): FileResult {
  const first = report.testResults[0]
  if (first === undefined) throw new Error("fixture must carry one lane result")
  return first
}

function assertionsOf(report: Report): readonly Assertion[] {
  return laneResultOf(report).assertionResults
}

function withAssertions(report: Report, assertionResults: readonly Assertion[]): Report {
  return { ...report, testResults: [{ ...laneResultOf(report), assertionResults }] }
}

function withLaneName(report: Report, name: string): Report {
  return { ...report, testResults: [{ ...laneResultOf(report), name }] }
}

function withFileTimes(report: Report, startTime: number, endTime: number): Report {
  return { ...report, testResults: [{ ...laneResultOf(report), startTime, endTime }] }
}

function catalogEntry(index: number) {
  const entry = CATALOG[index]
  if (entry === undefined) throw new Error(`catalog has no entry ${index}`)
  return entry
}

function catalogTitle(index: number): string {
  return catalogEntry(index).title
}

function catalogFullName(index: number): string {
  return catalogEntry(index).fullName
}

async function temporaryRoot() {
  const root = await mkdtemp(join(tmpdir(), "goppi-negative-table-"))
  roots.push(root)
  return root
}

async function invoke(args: readonly string[]) {
  const child = spawn(process.execPath, ["--import", loader, script, ...args], {
    cwd: repositoryRoot,
    stdio: ["ignore", "pipe", "pipe"],
  })
  let stdout = ""
  let stderr = ""
  child.stdout.setEncoding("utf8")
  child.stderr.setEncoding("utf8")
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk
  })
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk
  })
  const [code] = (await once(child, "close")) as [number | null, NodeJS.Signals | null]
  return { code, stdout, stderr }
}
