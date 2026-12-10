import type { ArchitectureMetricsReport, SummaryKey } from "./report.js"

type Row = Readonly<{
  number: number
  label: string
  keys: readonly SummaryKey[]
  /** Defaults to the keys' values joined by " · "; any null key renders as "—". */
  cell?: () => string
  /** The cell renders its own missing values. */
  ownsNulls?: true
  /** Measured outside this command. */
  note?: string
}>

/** One column of the checkpoint structure-metric table; row numbers are the r13 §6 numbers. */
export function renderMetricsTable(report: ArchitectureMetricsReport): string {
  const s = report.summary
  const n = (key: SummaryKey) => formatNumber(s[key])
  const share = (key: SummaryKey) => percent(s[key], s.source_lines, 1)
  const rows: readonly Row[] = [
    { number: 1, label: "소스 파일 · 줄", keys: ["source_files", "source_lines"] },
    { number: 2, label: "배치 미분류", keys: ["unmapped_files"] },
    {
      number: 3,
      label: `목표 ${report.target_module_graph.modules}모듈 런타임 SCC`,
      keys: ["target_runtime_sccs"],
    },
    {
      number: 4,
      label: "목표 모듈 간 런타임 간선(+dynamic)",
      keys: ["cross_module_runtime_edges", "cross_module_dynamic_edges"],
      cell: () =>
        `${n("cross_module_runtime_edges")} (dynamic ${n("cross_module_dynamic_edges")} 포함)`,
    },
    { number: 5, label: "종류 위반 · stale", keys: ["kind_violations", "stale_frozen_edges"] },
    {
      number: 6,
      label: "동결 간선(호스트→core·기능·capability)",
      keys: ["frozen_edges"],
      cell: () =>
        n("frozen_edges") +
        parenthesized(
          report.frozen_edges_by_kind?.map(
            ({ source_kind, target_kind, edges }) => `${source_kind}→${target_kind} ${edges}`,
          ),
        ),
    },
    { number: 7, label: "기능→기능 간선", keys: ["feature_to_feature_edges"] },
    {
      number: 8,
      label: "orchestration(assembly)→기능 간선",
      keys: ["orchestration_to_feature_edges"],
    },
    {
      number: 9,
      label: "capability 노출/전체",
      keys: ["capability_exposed_files", "capability_files"],
      cell: () =>
        `${n("capability_exposed_files")}/${n("capability_files")}` +
        parenthesized(
          report.module_exposure
            ?.filter(({ kind }) => kind === "capability")
            .map(({ module, exposed_files, files }) => `${module} ${exposed_files}/${files}`),
        ),
    },
    {
      number: 10,
      label: "폴더 묶음 SCC · 기능 간(진단)",
      keys: ["folder_scc_modules", "feature_to_feature_runtime_imports"],
    },
    { number: 11, label: "800줄 이상 파일 수 · 줄", keys: ["large_files", "large_file_lines"] },
    { number: 12, label: "hotspot 사분면", keys: ["hotspot_files"] },
    {
      number: 13,
      label: "함수 200줄 이상 · 복잡도 50 이상",
      keys: ["long_functions", "complex_functions"],
    },
    {
      number: 14,
      label: "지정 함수 줄·복잡도",
      keys: ["designated_function_lines", "designated_function_complexity"],
      // Each function shows even when a missing or repeated function voids the sums.
      ownsNulls: true,
      cell: () =>
        report.functions.designated
          .map(({ id, matches }) => {
            const values = matches.map(({ lines, complexity }) => `${lines}·${complexity}`)
            return `${id.slice(id.lastIndexOf("#") + 1)} ${values.length === 0 ? "—" : values.join("/")}`
          })
          .join(" · "),
    },
    {
      number: 15,
      label: "`process.kill` 지점 · `.goppi/` 리터럴 파일",
      keys: ["process_kill_sites", "goppi_path_files"],
    },
    {
      number: 16,
      label: "hub 접촉 커밋의 평균 변경 소스 파일(그 밖)",
      keys: [
        "hub_commit_source_files",
        "hub_commits",
        "other_commit_source_files",
        "other_commits",
        "hub_commit_source_files_mean",
        "other_commit_source_files_mean",
      ],
      // The integer sums and counts are the value; the rounded means only help reading.
      cell: () =>
        `${n("hub_commit_source_files")}/${n("hub_commits")} ≈ ${s.hub_commit_source_files_mean?.toFixed(2)}` +
        ` (${n("other_commit_source_files")}/${n("other_commits")} ≈ ${s.other_commit_source_files_mean?.toFixed(2)})`,
    },
    {
      number: 17,
      label: "변경당 모듈 수 중앙값 · p90 · 3개 이상 비율",
      keys: [
        "modules_per_change_median",
        "modules_per_change_p90",
        "changes_with_3_or_more_modules",
        "change_window_changes",
      ],
      cell: () =>
        `최근 ${n("change_window_changes")}건 ${n("modules_per_change_median")} · ` +
        `${n("modules_per_change_p90")} · ` +
        percent(s.changes_with_3_or_more_modules, s.change_window_changes, 0),
    },
    {
      number: 18,
      label: "runtime · live-execution 비중",
      keys: ["runtime_lines", "live_execution_lines"],
      cell: () => `${share("runtime_lines")} · ${share("live_execution_lines")}`,
    },
    { number: 19, label: "마찰 숫자 키 기록률", keys: [], note: "리뷰: 커밋 본문" },
    { number: 20, label: "실제 과제 효과 기록", keys: [], note: "리뷰: §8 S1 양식" },
    {
      number: 21,
      label: "형식 전용 포함 목표 SCC",
      keys: ["type_inclusive_target_sccs"],
      cell: () =>
        n("type_inclusive_target_sccs") +
        parenthesized(report.type_inclusive_target_graph?.sccs.map((members) => members.join("·"))),
    },
    {
      number: 22,
      label: "빌드 진입점에서 닿지 않는 파일 · 줄",
      keys: ["unreachable_files", "unreachable_lines"],
      cell: () =>
        `${n("unreachable_files")} · ${n("unreachable_lines")} (${share("unreachable_lines")})`,
    },
    {
      number: 23,
      label: "쓰이지 않는 export(죽은 코드) · 시험만 import(공개 SDK)",
      keys: ["unused_exports", "dead_exports", "test_only_exports", "test_only_public_sdk_exports"],
      cell: () =>
        `${n("unused_exports")}(${n("dead_exports")}) · ` +
        `${n("test_only_exports")}(${n("test_only_public_sdk_exports")})`,
    },
    {
      number: 24,
      label: "2판 이상 계열 · 옛 판 · 옛 판 중 생성",
      keys: [
        "multi_version_schema_families",
        "older_schema_versions",
        "older_schema_versions_written",
      ],
    },
    { number: 25, label: "정확 · 정규화 복제 비율", keys: [], note: "이 명령 밖: 기준선 §6.1" },
    {
      number: 26,
      label: "full 시험 시간 합 · 상위 5파일 비중",
      keys: [],
      note: "이 명령 밖: full 로그",
    },
  ]
  const column =
    report.git === null
      ? "source-root"
      : `${report.git.commit.slice(0, 7)}${report.git.worktree_clean ? "" : " (작업 트리 변경 있음)"}`
  const cell = (row: Row) => {
    if (row.note !== undefined) return `— (${row.note})`
    if (row.ownsNulls !== true && row.keys.some((key) => s[key] === null)) return "—"
    return row.cell?.() ?? row.keys.map(n).join(" · ")
  }
  return [
    `| # | 지표 | 키 | ${column} |`,
    "| ---: | --- | --- | --- |",
    ...rows.map((row) => {
      const keys = row.keys.length === 0 ? "—" : row.keys.map((key) => `\`${key}\``).join(" · ")
      return `| ${row.number} | ${row.label} | ${keys} | ${cell(row)} |`
    }),
    "",
  ].join("\n")
}

function parenthesized(parts: readonly string[] | undefined): string {
  return parts === undefined || parts.length === 0 ? "" : ` (${parts.join(" · ")})`
}

function formatNumber(value: number | null): string {
  if (value === null) return "—"
  const [whole = "", fraction] = String(value).split(".")
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/gu, ",")
  return fraction === undefined ? grouped : `${grouped}.${fraction}`
}

function percent(part: number | null, whole: number | null, digits: number): string {
  if (part === null || whole === null || whole === 0) return "—"
  return `${((100 * part) / whole).toFixed(digits)}%`
}
