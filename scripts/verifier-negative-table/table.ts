/**
 * Turns one vitest JSON report from the companion-test Docker lane into the presentation
 * table.
 *
 * What this module can and cannot establish, stated plainly because the table is a claim
 * about measurement:
 *
 * - It checks the report against itself and against the working tree: the lane file the
 *   report names, the test names, every status, the declared test count against the
 *   assertions actually listed, and timings that a real run could have produced. Those
 *   catch a stale report, a skipped lane, a renamed test and a casually edited report.
 * - It cannot establish that a supplied report came from vitest at all. Nothing in a JSON
 *   file proves its own provenance, and a determined author can satisfy every check here
 *   by hand. Only `--run`, where this tool issues the lane command itself, ties the table
 *   to a run. The rendered Markdown says which of the two happened, so a reader is never
 *   left to assume the stronger one.
 */

import { z } from "zod"
import {
  CATALOG,
  CATALOG_BY_FULL_NAME,
  type CatalogEntry,
  LANE_TEST_PATH,
  NegativeTableError,
} from "./catalog.js"

const AssertionResultSchema = z
  .object({
    fullName: z.string().min(1),
    title: z.string().min(1),
    status: z.string().min(1),
    duration: z.number().optional(),
  })
  .loose()

const FileResultSchema = z
  .object({
    name: z.string().min(1),
    startTime: z.number().optional(),
    endTime: z.number().optional(),
    assertionResults: z.array(AssertionResultSchema),
  })
  .loose()

const VitestJsonReportSchema = z
  .object({
    numTotalTests: z.number().int().nonnegative(),
    startTime: z.number(),
    success: z.boolean(),
    testResults: z.array(FileResultSchema),
  })
  .loose()

export type VitestJsonReport = z.infer<typeof VitestJsonReportSchema>

/** How this tool came by the report, which bounds what the table may claim. */
export type ReportOrigin =
  | Readonly<{
      /** This tool ran the lane itself; `command` is exactly what it issued. */
      kind: "self_run"
      command: string
      reportSha256: string
    }>
  | Readonly<{
      /** The report was handed in. Its origin cannot be verified from its contents. */
      kind: "supplied"
      reportSha256: string
    }>

/** The lane file as the report named it, read from disk at export time. */
export type LaneFile = Readonly<{ path: string; sha256: string }>

export type TableRow = CatalogEntry &
  Readonly<{
    index: number
    /** The status vitest recorded for this test; a row exists only when it is `passed`. */
    laneStatus: string
  }>

export type NegativeTable = Readonly<{
  schema: "goppi.verifier_negative_table.v1"
  source: Readonly<{
    laneFile: string
    laneFileSha256: string
    reportPath: string
    reportSha256: string
    reportOrigin: ReportOrigin["kind"]
    /** The lane command, present only when this tool issued it. */
    laneCommand: string | null
    runStartedAt: string
    generatedAt: string
  }>
  summary: Readonly<{
    total: number
    controls: number
    noVerdict: number
    isolation: number
  }>
  rows: readonly TableRow[]
}>

/** Parses the report text, failing loudly on anything that is not a vitest JSON report. */
export function parseVitestJsonReport(text: string, reportPath: string): VitestJsonReport {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new NegativeTableError(`${reportPath} is not JSON; expected a vitest JSON report`)
  }
  const parsed = VitestJsonReportSchema.safeParse(value)
  if (!parsed.success) {
    throw new NegativeTableError(
      `${reportPath} is not a vitest JSON report (needs numTotalTests, startTime, success and testResults)`,
    )
  }
  return parsed.data
}

/** The one lane result in the report, or a loud failure. */
export function laneResult(
  report: VitestJsonReport,
  reportPath: string,
): z.infer<typeof FileResultSchema> {
  const laneFiles = report.testResults.filter((file) => isLaneFile(file.name))
  const first = laneFiles[0]
  if (first === undefined) {
    throw new NegativeTableError(
      `${reportPath} contains no results for ${LANE_TEST_PATH}; run that lane and export its JSON report`,
    )
  }
  if (laneFiles.length > 1) {
    throw new NegativeTableError(
      `${reportPath} contains ${laneFiles.length} result sets for ${LANE_TEST_PATH}; expected exactly one`,
    )
  }
  const others = report.testResults.filter((file) => !isLaneFile(file.name))
  if (others.length > 0) {
    throw new NegativeTableError(
      `${reportPath} mixes ${others.length} other test file(s) into the lane report; run ${LANE_TEST_PATH} alone`,
    )
  }
  return first
}

/** The absolute lane path the report names, for the caller to read and digest. */
export function laneFilePath(report: VitestJsonReport, reportPath: string): string {
  return laneResult(report, reportPath).name
}

const FUTURE_SKEW_MS = 5 * 60_000
const EARLIEST_PLAUSIBLE_START_MS = Date.UTC(2020, 0, 1)
/** Per-test durations are sampled independently of the file clock and can round past it. */
const DURATION_OVERRUN_TOLERANCE = 1.05
const DURATION_OVERRUN_FLOOR_MS = 50

/**
 * Rejects a report whose own numbers disagree: a declared test count that does not match
 * the assertions listed, or timings no run could have produced. This catches an edited or
 * hand-assembled report; it does not and cannot prove the report came from vitest.
 */
export function assertInternallyConsistent(
  report: VitestJsonReport,
  reportPath: string,
  now: number,
): void {
  const listed = report.testResults.reduce((total, file) => total + file.assertionResults.length, 0)
  if (report.numTotalTests !== listed) {
    throw new NegativeTableError(
      `${reportPath} declares numTotalTests ${report.numTotalTests} but lists ${listed} test result(s)`,
    )
  }
  if (!Number.isFinite(report.startTime) || report.startTime < EARLIEST_PLAUSIBLE_START_MS) {
    throw new NegativeTableError(
      `${reportPath} has an implausible run startTime ${report.startTime}`,
    )
  }
  if (report.startTime > now + FUTURE_SKEW_MS) {
    throw new NegativeTableError(`${reportPath} claims a run that starts in the future`)
  }

  const file = laneResult(report, reportPath)
  const { startTime, endTime } = file
  if (startTime === undefined || endTime === undefined) {
    throw new NegativeTableError(
      `${reportPath} omits startTime/endTime for ${LANE_TEST_PATH}; a vitest run always records them`,
    )
  }
  if (!(endTime > startTime)) {
    throw new NegativeTableError(
      `${reportPath} ends ${LANE_TEST_PATH} at or before it started (${startTime} -> ${endTime})`,
    )
  }
  if (startTime < report.startTime) {
    throw new NegativeTableError(
      `${reportPath} starts ${LANE_TEST_PATH} before the run it belongs to`,
    )
  }
  const missing = file.assertionResults.filter(
    (assertion) => !(typeof assertion.duration === "number" && assertion.duration > 0),
  )
  const firstMissing = missing[0]
  if (firstMissing !== undefined) {
    throw new NegativeTableError(
      `${reportPath} gives "${firstMissing.fullName}" no positive duration; a test that ran always has one`,
    )
  }
  const total = file.assertionResults.reduce((sum, assertion) => sum + (assertion.duration ?? 0), 0)
  const wall = endTime - startTime
  if (total > wall * DURATION_OVERRUN_TOLERANCE + DURATION_OVERRUN_FLOOR_MS) {
    throw new NegativeTableError(
      `${reportPath} spends ${Math.round(total)} ms of test time inside a ${Math.round(wall)} ms file run`,
    )
  }
}

/**
 * Builds the rows, or throws. The checks are deliberately unforgiving: this table is a
 * claim about what the verifier did, and every way the lane could have not-run must be
 * louder than a missing row.
 */
export function buildRows(report: VitestJsonReport, reportPath: string): readonly TableRow[] {
  const assertions = laneResult(report, reportPath).assertionResults
  if (assertions.length !== CATALOG.length) {
    throw new NegativeTableError(
      `${reportPath} reports ${assertions.length} test(s) for ${LANE_TEST_PATH}; the table describes ${CATALOG.length}`,
    )
  }

  const seen = new Map<string, string>()
  for (const assertion of assertions) {
    const entry = CATALOG_BY_FULL_NAME.get(assertion.fullName)
    if (entry === undefined) {
      throw new NegativeTableError(
        `${reportPath} reports an uncatalogued test "${assertion.fullName}"; update scripts/verifier-negative-table/catalog.ts`,
      )
    }
    if (assertion.title !== entry.title) {
      throw new NegativeTableError(
        `${reportPath} reports a title inconsistent with "${assertion.fullName}"`,
      )
    }
    if (seen.has(assertion.fullName)) {
      throw new NegativeTableError(`${reportPath} reports "${assertion.fullName}" more than once`)
    }
    seen.set(assertion.fullName, assertion.status)
    if (assertion.status !== "passed") {
      throw new NegativeTableError(
        `${reportPath} reports "${assertion.fullName}" as ${assertion.status}, not passed; ` +
          `a ${assertion.status} lane proves nothing, so no table is written`,
      )
    }
  }

  if (!report.success) {
    throw new NegativeTableError(
      `${reportPath} records an unsuccessful vitest run; the lane must be green before it is quoted`,
    )
  }
  // Order the rows by the catalog, not by vitest's execution order, so the slide is stable.
  return CATALOG.map((entry, index) => {
    const laneStatus = seen.get(entry.fullName)
    if (laneStatus === undefined) {
      throw new NegativeTableError(`${reportPath} omits "${entry.fullName}"`)
    }
    return { ...entry, index: index + 1, laneStatus }
  })
}

export function buildTable(options: {
  readonly report: VitestJsonReport
  readonly reportPath: string
  readonly generatedAt: string
  readonly origin: ReportOrigin
  readonly laneFile: LaneFile
}): NegativeTable {
  const rows = buildRows(options.report, options.reportPath)
  return {
    schema: "goppi.verifier_negative_table.v1",
    source: {
      laneFile: options.laneFile.path,
      laneFileSha256: options.laneFile.sha256,
      reportPath: options.reportPath,
      reportSha256: options.origin.reportSha256,
      reportOrigin: options.origin.kind,
      laneCommand: options.origin.kind === "self_run" ? options.origin.command : null,
      runStartedAt: new Date(options.report.startTime).toISOString(),
      generatedAt: options.generatedAt,
    },
    summary: {
      total: rows.length,
      controls: rows.filter((row) => row.kind === "control").length,
      noVerdict: rows.filter((row) => row.kind === "no_verdict").length,
      isolation: rows.filter((row) => row.kind === "isolation").length,
    },
    rows,
  }
}

const HEADERS = [
  "#",
  "교란",
  "순진한 채점기",
  "이 lane이 확인한 것",
  "구현상 장치",
  "lane",
] as const

export function renderMarkdown(table: NegativeTable): string {
  return [
    "# 채점기 부정 시험 표",
    "",
    `측정이 흔들리면 판정하지 않는다. 대조군 ${table.summary.controls}건은 명시적 오답의 false, ` +
      `정상 답의 판정 보류, 사례별 설치·두 번째 그룹 동작을 확인한다. 교란 ${table.summary.noVerdict}건은 모두 판정 없이 끝났고, ` +
      `격리 ${table.summary.isolation}건은 채점 자료가 runner 이미지에 없음을 보인다.`,
    "",
    ...caveatSection(),
    "",
    `| ${HEADERS.join(" | ")} |`,
    `| ${HEADERS.map(() => "---").join(" | ")} |`,
    ...table.rows.map(renderRow),
    "",
    ...readingNotes(),
    "",
    ...provenanceSection(table),
    "",
  ].join("\n")
}

export function renderJson(table: NegativeTable): string {
  return `${JSON.stringify(table, null, 2)}\n`
}

function renderRow(row: TableRow): string {
  return `| ${[
    String(row.index),
    row.perturbation,
    row.naiveVerdict,
    row.goppiVerdict,
    row.mechanism,
    row.laneStatus,
  ]
    .map(escapeCell)
    .join(" | ")} |`
}

/** The screening limits this table must not let a reader forget. */
function caveatSection(): readonly string[] {
  return [
    "## 먼저 읽을 것 — 이 표가 주장하지 않는 것",
    "",
    "- 이 경로는 **선별(screening) 전용**이다. confirmation은 꺼져 있고 모든 결과에 " +
      "`human_review: required`가 붙는다. goppi는 병합·배포 승인의 주체가 아니다.",
    "- 채점기는 **후보 코드를 테스트 러너와 같은 프로세스에서** 실행한다. 후보 코드가 " +
      "`expect.extend`로 matcher를 덮어써 모든 단언을 `passed`로 만드는 위조는 실제로 재현된 적이 있다. " +
      "카나리아 spec과 setup 파일 두 tripwire가 이를 노리지만 **경계가 아니라 tripwire**다. " +
      "위조 비용을 올릴 뿐, in-process 채점기를 위변조 불가로 만들지 않는다.",
    "- **아래 위조 행은 matcher 수준 공격을 실제 Docker에서 재현한다.** 위조 답과 정상 답의 " +
      "all-pass를 모두 판정 보류로 낮춘다. 이는 legacy 방법의 독립 정답 확인 근거가 아니다.",
  ]
}

function readingNotes(): readonly string[] {
  return [
    "## 열 읽는 법",
    "",
    "- `이 lane이 확인한 것`은 해당 시험이 실제로 단언하는 결과만 적는다.",
    "- `구현상 장치`는 소스가 그렇게 되어 있다는 설명이고, 각 실행이 따로 관측한 값이 아니다.",
  ]
}

function provenanceSection(table: NegativeTable): readonly string[] {
  const shared = [
    `- lane: ${codeSpan(table.source.laneFile)}`,
    `- lane 파일 sha256: \`${table.source.laneFileSha256}\` (표를 만들 때 디스크에서 읽은 바이트. ` +
      "보고서가 그 바이트로 실행됐음을 증명하지는 않는다)",
    `- 보고서: ${codeSpan(table.source.reportPath)}`,
    `- 보고서 sha256: \`${table.source.reportSha256}\``,
    `- 실행 시작: ${table.source.runStartedAt}`,
    `- 표 생성: ${table.source.generatedAt}`,
  ]
  if (table.source.reportOrigin === "self_run") {
    const command = table.source.laneCommand ?? ""
    const fence = codeFence(command)
    return [
      "## 출처 — 이 도구가 직접 실행",
      "",
      "이 표는 아래 명령을 이 도구가 직접 실행해 받은 vitest JSON 보고서에서 파생됐다.",
      "",
      fence,
      command,
      fence,
      "",
      ...shared,
    ]
  }
  return [
    "## 출처 — 건네받은 보고서 (실행 주체 미검증)",
    "",
    "이 표는 **건네받은** vitest JSON 보고서에서 파생됐다. 이 도구는 그 파일이 정말 vitest 실행으로 " +
      `만들어졌는지 검증하지 못한다. 확인한 것은 파일 내부의 일관성뿐이다: 시험 이름 ${table.summary.total}개가 lane 소스와 ` +
      "일치하고, 전부 `passed`이며, 선언된 시험 수와 나열된 결과 수가 같고, 시각과 소요 시간이 실제 " +
      "실행으로 가능한 범위에 있다는 것. 실행 사실 자체를 보이려면 `--run`으로 이 도구가 lane을 " +
      "직접 돌려야 한다.",
    "",
    ...shared,
  ]
}

function codeSpan(value: string): string {
  const text = value.replace(/[\r\n]+/gu, " ")
  const fence = "`".repeat(longestBacktickRun(text) + 1)
  const padding = /^[` ]|[` ]$/u.test(text) ? " " : ""
  return `${fence}${padding}${text}${padding}${fence}`
}

function codeFence(value: string): string {
  return "`".repeat(Math.max(3, longestBacktickRun(value) + 1))
}

function longestBacktickRun(value: string): number {
  let longest = 0
  for (const match of value.matchAll(/`+/gu)) longest = Math.max(longest, match[0].length)
  return longest
}

function isLaneFile(name: string): boolean {
  const normalized = name.replaceAll("\\", "/")
  return normalized.endsWith(`/${LANE_TEST_PATH}`) || normalized === LANE_TEST_PATH
}

/** Keeps a cell on one Markdown row; no catalog text contains a newline, but a pipe would break the table. */
function escapeCell(value: string): string {
  return value.replaceAll("|", "\\|").replaceAll("\n", " ")
}
