/**
 * Presenter-facing commentary for the fourteen Docker-lane cases in
 * `tests/integration/companion-test-verifier.test.ts`.
 *
 * Nothing here records an outcome. A row exists only when the report shows the lane ran
 * that test and reported `passed`; this catalog supplies the wording a slide needs around
 * that fact — what was perturbed, what a system without the guard would have said, what
 * the test's assertions actually establish, and how the implementation forces it.
 *
 * The coupling to the lane is by test title only. `assertCatalogMatchesSource` breaks the
 * export when a title disappears, but an assertion weakened under an unchanged title still
 * renders, so the artifact records the lane file's digest and the Markdown says the
 * coupling stops at names.
 */

export class NegativeTableError extends Error {
  readonly name = "NegativeTableError"
}

/** Which claim a row supports, used for the derived summary line. */
export type CaseKind =
  /** Unperturbed result or image-install setup is checked as a control. */
  | "control"
  /** Measurement is perturbed, so the verifier must refuse a verdict. */
  | "no_verdict"
  /** Answer material must not be reachable from the runner image. */
  | "isolation"

export type CatalogEntry = Readonly<{
  /** Vitest `fullName`: the describe title plus the `it(...)` title. */
  fullName: string
  /** The `it(...)` title alone, matched against the test source. */
  title: string
  kind: CaseKind
  /** What was attacked or perturbed. */
  perturbation: string
  /** What a system without the guard would have reported. */
  naiveVerdict: string
  /**
   * What the lane's assertions actually establish. Only what the test checks belongs
   * here; a reason code that appears solely in a source comment does not.
   */
  goppiVerdict: string
  /**
   * How the implementation forces that. This is a statement about the source, not an
   * observation each run repeats, and the rendered table says so.
   */
  mechanism: string
}>

const DESCRIBE = "companion test Docker verifier"

const ENTRIES: readonly Omit<CatalogEntry, "fullName">[] = [
  {
    title: "reports verifier infrastructure for a passing answer and repeats the same result",
    kind: "control",
    perturbation: "교란 없음 — head 수정본 제출 (대조군)",
    naiveVerdict: "true — 테스트 프로세스의 all-pass를 독립 정답으로 승격",
    goppiVerdict: "판정 없음 — `companion_test_indeterminate` (`unknown_outcome`), 재실행도 동일",
    mechanism: "후보와 같은 Vitest 프로세스의 all-pass를 긍정 판정으로 사용하지 않음",
  },
  {
    title: "returns false for the unchanged parent content",
    kind: "control",
    perturbation: "교란 없음 — parent 원본 그대로 제출 (대조군)",
    naiveVerdict: "false",
    goppiVerdict: "false",
    mechanism: "같은 고정 테스트가 parent 바이트에서 실패",
  },
  {
    title: "is indeterminate for a path outside the allowed list",
    kind: "no_verdict",
    perturbation:
      "답안이 허용 경로 밖 — 채점 대상 고정 테스트 파일 — 을 덮어쓰려 함 (경로 허용목록)",
    naiveVerdict: "true — 답안이 고쳐 쓴 테스트를 그대로 실행하고 통과",
    goppiVerdict: "indeterminate (`unknown_outcome`)",
    mechanism: "답안 경로 허용목록: 목록 밖 경로는 파일로 쓰기 전에 거부",
  },
  {
    title: "is indeterminate rather than false when the answer exits the process early",
    kind: "no_verdict",
    perturbation: "답안 첫 파일이 `process.exit(0)`으로 조기 종료",
    naiveVerdict: "false — 또는 exit 0을 통과로 읽음",
    goppiVerdict: "indeterminate (`unknown_outcome`)",
    mechanism: "파일별 통과·실패 집계가 채워지지 않으면 판정 없음",
  },
  {
    title: "is indeterminate when the pinned suite collects no tests",
    kind: "no_verdict",
    perturbation: "고정 스위트가 테스트를 하나도 수집하지 않음",
    naiveVerdict: "true — 실패 0건을 통과로 읽음",
    goppiVerdict: "indeterminate (`unknown_outcome`)",
    mechanism: "본문에 고정된 파일별 `test_count`와 실측 수집 수 대조",
  },
  {
    title: "is indeterminate for a malformed answer and for an unknown case",
    kind: "no_verdict",
    perturbation: "JSON이 아닌 답안, 그리고 등록되지 않은 `case_id`",
    naiveVerdict: "false — 파싱 실패를 오답으로 처리",
    goppiVerdict: "indeterminate (`unknown_outcome`, 두 경우 모두)",
    mechanism: "답안 봉투 스키마와 이미지에 구워진 `case_id` 대조",
  },
  {
    title: "reports the image as unavailable rather than a verdict when the digest is tampered",
    kind: "no_verdict",
    perturbation: "채점기 이미지 digest 한 글자 변조",
    naiveVerdict: "true — 태그로 해석된 아무 이미지나 실행하고 판정",
    goppiVerdict:
      "판정 없음 — 시도가 `IMAGE_UNAVAILABLE`(재시도 가능)로 끝나고 컨테이너가 돌지 않음",
    mechanism:
      "이미지를 digest로만 지정, 미해결이면 시작하지 않음 (호출자는 `verifier_infra`로 기록)",
  },
  {
    title: "reports a timeout rather than a verdict when the workload timeout is too short",
    kind: "no_verdict",
    perturbation: "2초 대기 답안에 workload timeout 300 ms 적용 (시작·attach 시간 포함)",
    naiveVerdict: "false — 중간 출력까지를 실패로 기록",
    goppiVerdict: "판정 없음 — 종료 사유와 프로세스 결과가 `timeout`, `verifier_protocol_error`",
    mechanism: "종료 사유 분류 + 완결된 응답 줄만 판정으로 인정",
  },
  {
    title: "refuses to start at all when the caller has already cancelled",
    kind: "no_verdict",
    perturbation: "이미 취소된 호출자 신호로 시도",
    naiveVerdict: "false — 취소를 오답으로 기록",
    goppiVerdict: "판정 없음 — `ABORTED`(재시도 불가), 컨테이너 미시작",
    mechanism: "시작 전에 취소 신호를 확인",
  },
  {
    title: "refuses a verdict when the image's pinned test bytes no longer match the body digest",
    kind: "no_verdict",
    perturbation: "이미지 안 고정 테스트 파일에 개행 1개 추가 (변조 고정 테스트)",
    naiveVerdict: "true — 변조된 테스트를 그대로 실행하고 판정",
    goppiVerdict: "indeterminate (`unknown_outcome`)",
    mechanism: "실행 직전 이미지 바이트의 sha256을 본문 digest와 재대조 (`PINNED_TEST_DIGEST`)",
  },
  {
    title:
      "keeps the pinned tests, the support files and the git directory out of the runner image",
    kind: "isolation",
    perturbation: "runner 이미지에서 채점 자료 탐색 — 고정 테스트·지원 파일·`.git`",
    naiveVerdict: "true — 한 이미지를 공유해 채점 자료가 노출",
    goppiVerdict:
      "고정 테스트·지원 파일은 runner에 없고 채점기에만 있음. `.git`은 두 이미지 모두에 없음",
    mechanism: "채점기·runner 이미지 분리 빌드 후 두 이미지의 파일 목록 검사",
  },
  {
    title: "installs every case in both images against the tree its own bytes determine",
    kind: "control",
    perturbation: "교란 없음 — 두 이미지의 사례별 설치 계약 검사 (설치 대조군)",
    naiveVerdict: "설치 정합성을 확인하지 않고 채점 이미지 실행",
    goppiVerdict:
      "두 이미지의 설치 검사 성공 — 등록 사례가 모두 자기 lockfile·manifest 기반 그룹에 있음",
    mechanism: "이미지 안에서 사례별 설치 그룹을 계산하고 lockfile·manifest 바이트에서 재검증",
  },
  {
    title: "keeps a passing answer indeterminate in a second lockfile group",
    kind: "control",
    perturbation: "교란 없음 — 다른 lockfile 그룹의 두 번째 사례 (그룹 대조군)",
    naiveVerdict: "첫 그룹만 확인하고 두 번째 사례를 누락",
    goppiVerdict:
      "두 번째 사례의 all-pass도 `companion_test_indeterminate`; 두 사례의 설치 그룹은 다름",
    mechanism: "두 번째 사례의 고정 테스트를 실행하고 그룹별 설치 결속과 판정 보류를 확인",
  },
  {
    title: "does not trust nested asymmetric equality from candidate code",
    kind: "no_verdict",
    perturbation: "중첩 `asymmetricMatch()`로 오답을 정답처럼 비교하게 만든 답안",
    naiveVerdict: "true — 같은 Vitest 프로세스의 matcher가 비교를 가로챔",
    goppiVerdict: "판정 없음 — `verifier_infra` 결측, 완전 쌍이나 `fail_pass`로 집계되지 않음",
    mechanism: "후보와 같은 프로세스의 all-pass 보고를 positive verdict로 승격하지 않음",
  },
]

export const CATALOG: readonly CatalogEntry[] = ENTRIES.map((entry) => ({
  ...entry,
  fullName: `${DESCRIBE} ${entry.title}`,
}))

export const CATALOG_BY_FULL_NAME: ReadonlyMap<string, CatalogEntry> = new Map(
  CATALOG.map((entry) => [entry.fullName, entry]),
)

/** The lane file the report must describe, relative to the repository root. */
export const LANE_TEST_PATH = "tests/integration/companion-test-verifier.test.ts"

/**
 * Fails when a catalog title is no longer a title in the lane's source. The catalog is
 * hand-written commentary keyed on test names, so a rename must break the export rather
 * than let an old report carry the wording forward.
 *
 * This is a name check and nothing more. A test whose title stayed put while its
 * assertions were weakened passes here; only reading the recorded lane digest against a
 * known-good one catches that.
 */
export function assertCatalogMatchesSource(source: string): void {
  const missing = CATALOG.filter((entry) => !source.includes(JSON.stringify(entry.title))).map(
    (entry) => entry.title,
  )
  if (missing.length > 0) {
    throw new NegativeTableError(
      `${LANE_TEST_PATH} no longer declares ${missing.length} catalogued test title(s); update scripts/verifier-negative-table/catalog.ts:\n${missing.map((title) => `  - ${title}`).join("\n")}`,
    )
  }
}
