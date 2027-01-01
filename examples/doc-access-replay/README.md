# CASE-004 · A를 막아도 B는 읽을 수 있을까?

도서관에서 지도책 A의 열람 권한만 회수한다. A를 담은 요약과 캐시, A와 소식지 B를
함께 요약한 결과도 차단해야 한다. B만 담은 요약과 캐시는 계속 읽을 수 있어야 한다.
묶음 전체를 무효화하는 기준판과 참조한 문서만 확인하는 후보를 비교한다.

## 오프라인 재실행

저장소 루트에서 `.nvmrc`의 Node와 pnpm 9.15.9로 `pnpm install --frozen-lockfile --ignore-scripts`,
`pnpm run build`를 먼저 마친다. 별도로 설치한 Eosa의 `eosa pair-binary --help`가
같은 셸에서 동작해야 한다. 확인한 소스는 Goppi `59ca9f24`, Eosa `73fac177`이다.
실행기는 PATH에 있는 Eosa를 쓰므로 패키지 버전만으로 같은 커밋임을 알 수 없다.
검증에 쓴 Eosa를 별도로 준비하려면 Python 3.13과 uv가 있는 셸에서 다음을 한 번 실행한다.

```sh
work=$(mktemp -d)
git clone https://github.com/ntts9990/eosa.git "$work/eosa"
git -C "$work/eosa" checkout --detach 73fac1773b45842f9fe6824c979cb84cb7b8da13
UV_PROJECT_ENVIRONMENT="$work/venv" uv sync --project "$work/eosa" --locked --no-dev --python 3.13
export PATH="$work/venv/bin:$PATH"
```

준비 후에는 인터넷, 모델 키, Docker, 실제 문서 없이 아래 한 명령으로 다시 실행한다.

```sh
node examples/doc-access-replay/run.mjs
```

두 CLI의 JSON을 대조한 뒤 예제가 출력하는 내용이다.

```text
Goppi | 108 observed, external_submission, prompt_only
Repeat 0 | baseline 25/27 → candidate 27/27
Repeat 1 | baseline 25/27 → candidate 27/27
A | both block all 5 revoked reads (403), including mixed summaries and caches
B | source stays available, summary and cache change from stale (409) to 200 and 200 hit
Eosa | repeat 0: 27 pairs, 2 improved, 25 both passed, 0 regressed, 0 both failed
Repeat 1 | 54 observations excluded from primary comparison
not_measured / ASSUMPTIONS_DECLARED_FALSE | no effect, interval or p-value
Product acceptance on hold | human review required
```

## 무엇을 검증했나

- [합성 사례](scenario.mjs)는 회수 직후 8개 읽기를 모의하고, 초기 읽기·다른 사용자·
  재부여·옛 캐시 등 19개 조건은 고정된 대조 응답을 쓴다. 두 커밋 ID도 예시 값이다.
  두 판 모두 매번 A 관련 5건을 차단한다. 달라진 두 건은 B 요약과 캐시의 과잉 차단이다.
- [실행기](run.mjs)는 정책을 미리 기록하고 Goppi의 `assessment paired-seal`로 계획을
  고정한다. `paired-submit`으로 응답 108개를 제출한 뒤 `paired-grade`로 마감하고
  `paired-show`로 확인한다. 로컬 CommonJS 검사가 응답 문자열 전체를 비교한다.
  판·조건·반복별로 채점과 교환 기록을 대조하며 누락이나 중복은 오류로 끝난다.
- Eosa의 `pair-binary`는 `paired-show --json`의 `data.pair_binary_input_path`에 있는
  파일을 그대로 받는다. 반복 0의 27쌍만 주 비교에 쓰며, 반복 1은 별도로 집계한다.
  각각 관측 54개 중 성공 52개, 실패 2개다. 같은 묶음의 조건들이므로 독립성과
  부호 반전 불변성을 모두 거짓으로 선언했다. 전환 수만 보고하고 통계 추론은 보류한다.
- Goppi는 HTTP 응답이나 정규화의 진실성을 확인하지 않는다. 정답은 예제에 공개돼 있다.
  Eosa도 출처나 가정을 검증하지 않는다. 종료 코드 0은 이 예제의 일치만 뜻한다.
  실제 권한 회수, 동시 읽기, 배포 안전성은 별도 검증과 사람 검토가 필요하며 제품 인수는 보류한다.
  실행기는 종료 시 자신이 만든 임시 프로젝트를 지운다.

## 회귀 검사

`pnpm exec vitest run tests/cli/doc-access-replay.test.mjs`로 누락, 중복, 잘못된 대응,
A 노출과 B 과잉 차단을 검사한다. 이 명령만으로는 두 CLI 연결을 확인할 수 없다.
예제 변경을 검증할 때는 아래 명령으로 두 CLI를 함께 실행한다. Eosa가 없으면 실패한다.

```sh
GOPPI_DOC_ACCESS_E2E=1 pnpm exec vitest run tests/cli/doc-access-replay.test.mjs
```
