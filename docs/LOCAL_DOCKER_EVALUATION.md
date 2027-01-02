# 로컬 Docker 평가

처음 사용하는 경우 [설치부터 결과까지의 안내](QUICKSTART.md)를 먼저 읽으세요. 이 문서는
명시적으로 선택하는 Docker 경로의 설정·계획·정책을 다루는 상세 참조입니다. 기본 실행은
Docker 설치가 필요 없는 [native 경로](LOCAL_NATIVE_EVALUATION.md)입니다.

`goppi world check-docker --help`는 별도의 모델 없는 코딩 작업공간 Docker 배선
진단이다. 이미 존재하는 두 개의 분리된 절대 디렉터리(시도 영수증 저장소와
작업공간 루트), 로컬에 준비된 정확한 이미지 RepoDigest, 과거 수정 커밋과
설명, 기준 파일 하나와 새 파일 경로를 받는다. Goppi가 기준 tree를 만들고
두 파일 변화와 Docker 시도를 연결해 JSON 또는 `--human`으로 보여 주며,
`world show-attempt`는 저장된 시도를 읽기 전용으로 확인한다. 이 명령은
AI·수용 시험을 실행하거나 최종 결과를 봉인하지 않는다. 아래의 승인된
평가셋 Docker 실행과도 별개의 진단이다.

명시적으로 승인한 평가셋과 가져온 proposal을 별도 Linux 컨테이너에서 실행하고, 독립 검증기와
기존 측정·판정·보고서 경로에 연결한다. 개발 기준은 Node **26.15.1**, 지원 범위는 **24.x**와 **26.15.1 이상의 26.x**다.
macOS에서는 실행 중인 Docker Desktop, Linux에서는 로컬 Docker Engine을 사용한다. Docker CLI는 `docker create --pull`을 지원하는 20.10 이상이어야 하며, 버전은 `docker version --format '{{.Client.Version}}'`로 확인한다. 네이티브 Windows는 지원하지 않는다. WSL2의 Docker Desktop 통합이나 내부 Docker Engine은 가능한 호환 경로지만, 실제 Windows 호스트에서 이 실행 흐름을 검증하지 않았다.

`companion-test-vitest-v1`은 후보 JavaScript와 테스트가 같은 프로세스에서 실행된다.
명시적으로 실패한 테스트는 실패로 기록하지만, 모두 통과했다는 결과는 독립적인 정답
판정으로 사용할 수 없어 `companion_test_indeterminate`로 남긴다. 긍정 판정이 필요한
코드 과제에는 승인된 사례의 빈 인자 JS export가 JSON 한 값을 반환하는 **격리 JSON 방법**을
사용할 수 있다. 이 방법은 후보 출력과 결정적 `compare-json-v1` 채점을 별도 Docker 실행으로
분리하며, 같은 평가셋의 모든 사례가 해당 호출 계약을 사용해야 한다. 저작 명세의 각 사례에는
`candidate_call`로 `schema`(`goppi.candidate_json_call.v1`), `src/` 아래 JavaScript 파일인
`module_path`, `export_name`, 빈 `arguments`만 쓴다. 결과는 합성 경계 검증의 범위에 한정되고
실제 사용자 과제의 성능 향상을 입증하지 않는다.

새 `compare-json-v1` 사례는 JSON 문자열 키와 값에 NFC를 적용한 뒤 비교한다. NFC 적용 뒤 같은
키가 두 개면 JSON 답을 `answer_malformed`로 거부한다. 기대값 JSON에 그런 키가 두 개면 검증기
생성 단계에서 `JSON_DUPLICATE_KEY`로 거부한다. 기존 봉인 계획은 저장된 프로그램의 판정 방식을
유지한다. 원본 파일의 바이트는 바꾸지 않는다.

이 방법의 새 평가셋을 `evalset draft`로 작성하면 Goppi는 Node CSPRNG로 256비트 nonce를 두 가지
만든다. 하나는 `compare-json-v1`의 비공개 기대값 본문에, 다른 하나는 사례마다의 후보 호출에 넣어
비공개로 저장하고, 공개 평가셋에는 본문과 호출 대신 digest만 둔다. 같은 정확한 기대값 본문을 다시
작성할 때는 기존 비공개 commitment를 재사용한다. 호출 nonce는 사례 자료(지시문·기대값 본문·호출)마다
`.goppi/authoring/private/candidate-call-commitments/`에 기록하고, 그 기록이 남아 있는 동안 같은 자료를
다시 작성하면 재사용한다. 그래서 같은 명세를 다시 draft해도 digest가 그대로이고, 라벨만 바꾼 사본도
held-out 노출 기록과 일치한다. 기록을 잃거나 사람이 nonce를 직접 써서 작성한 평가셋을 다시 draft하면
새 nonce를 받으므로, 같은 자료라도 이전 노출 기록과 일치하지 않는다. 이 기록을 손으로 만들거나 고치거나
다른 프로젝트에서 복사하지 않는다. 같은 사용자가 둔 기록은 그대로 채택된다. 같은 export를 부르더라도
지시문이나 기대값이 다른 사례는 서로 다른 호출 nonce를 받는다. 남는 같음 관계도 있다. 지시문·기대값
본문·호출이 모두 같은 사례끼리는 공개 호출 digest가 같고, 기대값 본문이 같은 사례끼리는 공개
`verifier_digest`가 같다.
`docker-plan seal`은 승인된 탐색 사례에 맞춰 Goppi가 생성한 예전 JSON 채점 프로그램을
현재 프로그램으로 맞춘다. 사용자가 별도 채점 프로그램을 지정하면 자동 교체하지 않고 거부한다.
nonce는 사용자 설정 항목이 아니다. `candidate_call`에 `commitment_nonce`를 쓰면 `evalset draft`가
아무것도 쓰지 않은 채 거부하고, 그런 호출을 `invalid_fields`로 최대 8개까지 알린다. nonce는 후보
하네스·공개 결과·계획·명령 출력에 넣지 않는다.
이 보호는 새로 작성한 격리 JSON 방법의 공개 digest 추측을 어렵게 하는 범위에 한정된다.
기존 키 없는 digest, 이 동작 전에 사람이 nonce를 직접 써서 작성한 평가셋의 호출 digest, 다른 사용자
정의 검증기의 비밀성, 악의적인 로컬 호스트로부터의 격리는 보장하지 않는다. nonce를 직접 쓴 평가셋도
그대로 읽고 실행한다. 보호가 필요하면 `commitment_nonce`를 지운 명세로 다시 draft하고 다시
승인한다. 저작 원본과 `.goppi/authoring/private/`은 후보가 읽을 수 없도록 분리한다.

Docker 실행의 출력은 프로세스가 쓴 바이트 그대로 다룬다. POSIX와 Docker는 stdout·stderr를 바이트
스트림으로 넘기고, 출력 한도도 바이트로 센다. 모든 receipt의 `stdout_digest`·`stderr_digest`는 그
바이트를 해시하므로 UTF-8 출력이면 이전과 같은 값이다. 실행 결과는 호출자에게 텍스트 보기 없이 포획
바이트로 넘어가고, 텍스트는 정확한 UTF-8일 때만 얻는다. 그래서 runner 답과 verifier·채점 응답이
UTF-8이 아니면 그 역할의 실패로 끝난다. 격리 채점기와 local verifier는 `verifier_process_failure`이고
재개해도 같다. 스스로 끝난(종료 코드 0) conformance runner의 답은 에이전트의 답 실패
(`agent_answer`/`answer_not_utf8`)로, 그 arm의 `false`가 된다. conformance runner가 stderr에 표지를
쓴 뒤, 즉 후보 코드가 시작한 뒤 그 코드가 고른 0이 아닌 종료 코드나 결함 신호(SIGILL·SIGTRAP·SIGABRT·
SIGBUS·SIGFPE·SIGSEGV·SIGSYS)의 종료 상태 128+n으로 끝나면 후보의 실패(`agent_answer`/
`candidate_code_failed`)다. runner는 컨테이너 PID 1이라 커널이 핸들러 없는 KILL 아닌 신호를 막으므로, 결함
상태는 후보 코드 자신의 결함에서만 나온다. 129~192의 다른 상태(특히 137)와 OOM 보고 없는
137(`killed_cause_unknown`)은 바깥에서 왔을 수 있으므로 `infra`이고, 표지 뒤 OOM 보고는 `agent_budget`이다.
goppi는 Docker CLI의 stderr를 컨테이너의 stderr와 함께 받으므로, CLI 경고가 표지보다 먼저 찍히면 그
시도의 귀속은 꺼지고(`infra`) 진단도 남지 않는다. credential 검사는 프로세스가 쓴 바이트를
그대로 탐색한다. 격리 JSON 방법의 후보 출력은 receipt가 보증한 바이트에서 읽는다. 64 KiB 후보 출력
상한 안에서 UTF-8 JSON이 아닌 출력은 그 바이트(base64)를 실패 증거로 남겨 receipt와 바이트로 대조한다.
빈 출력(JSON으로 쓸 수 없는 반환값, 쓰기 전에 상태 0으로 끝난 프로세스, 프로세스를 붙잡는 다른 핸들 없이
끝나지 않는 promise)도 JSON이 아니므로 같은 실패이며, 그 빈 바이트는 receipt의 stdout digest가 묶는다.
쓰기 전에 0이 아닌 상태로 끝나면 `infra`이고, 프로세스를 계속 붙잡는 핸들(예: interval)이 있으면 시간
초과다.
상한을 넘는 출력도 후보의 것이므로(고정 producer는 후보 반환값의 JSON만 그대로 쓴다) 역시
`agent_answer`/`candidate_output_invalid`이다. 이때 증거는 바이트 없이 크기와 SHA-256만 남긴다. receipt에는
바이트 수가 없고 receipt의 stdout digest는 바이트에 도메인을 붙인 다른 digest이므로, 이 둘은 receipt와
대조할 수 없다. goppi가 관측할 때 봉인한 기록으로만 남는다. 이 변경 전에 UTF-8이 아닌 출력으로
기록된 격리 JSON 실패 증거는 receipt가 대체 문자 텍스트를 해시했으므로, 재개와 보기가 그 기록을
거부한다.

변경 제안 없이 같은 하네스의 두 실행을 비교하는 설치된 CLI 경로는
[로컬 A/A 한 쌍 실행](LOCAL_AA_PAIR.md)에 있다. 현재 conformance 전용이며 통계적 독립성이나
검교정 합격을 발급하지 않는다.

## 비용 없는 전체 실행 예제

여러 Git 사례를 한 실행에 넣을 때는 사례별 이미지 매핑을 사용해 sibling case 파일 노출을 줄인다.
소스 체크아웃에서 아래처럼 별도 image pair를 만든다.

```sh
node docker/goppi-cases/build-isolated.cjs <manifest.json> <frozen-source-clone> goppi-isolated \
  > case-images.json
```

빌더는 단일 사례 manifest마다 기존 `docker/goppi-cases/build-and-inspect.sh`를 실행하고, 반환된
RepoDigest를 검사해 runner/verifier image의 `/cases`에 대상 사례만 있는지 확인한다. 성공하면 첫 사례의
`runner_image_repo_digest`, `verifier_image_repo_digest`와
`{case_id, runner_image_repo_digest, verifier_image_repo_digest}` 배열인 `case_images`를 출력한다.
새 docker-plan authoring spec의 루트에 `case_images`를 넣고, 기존 전역 runner/verifier digest에는 첫
사례의 값을 둔다. 전역 digest는 호환 값이며 mapped execution은 항상 사례별 digest를 고른다. 매핑은
confirm 사례를 포함한 승인 evalset 전체를 정확히 포함해야 하고, 알 수 없거나 누락되거나 중복된 ID는
실행 전에 거부된다. `case_images`는 digest binding이지 격리 증명서가 아니다. 물리적 확인은 빌더의 image
probe에 한정되고, 네트워크 egress와 companion verifier의 same-UID 한계는 별도로 남는다.

패키지를 설치한 빈 프로젝트에서 아래 명령을 실행한다. 저장소에서 개발 중이라면 `pnpm build` 후
`goppi` 대신 `node /절대경로/goppi/dist/cli.mjs`를 사용할 수 있다.

```sh
docker pull node:24-bookworm-slim@sha256:ba849c60be29959425b8734d57b8b4b7d56f98edd9504c9af091d5281095a71e
goppi init --target harness --human
goppi init example --scenario better --human
goppi evalset draft --spec .goppi/examples/local/better/evalset-authoring.json --human
```

`.goppi/examples/local/better/evalset-approval.json`에는 전체 case ID가 미리 채워진다.
평가셋과 분할을 검토한 뒤 `reviewer_id`, ISO UTC 형식의 `decided_at`, 네 가지 leakage checklist를
작성한다. 생성된 템플릿의 `TODO`와 `false`는 승인으로 인정하지 않는다.

```sh
goppi evalset approve --draft synthetic-local-better-v1 --spec .goppi/examples/local/better/evalset-approval.json --human
goppi propose import --spec .goppi/examples/local/better/proposal-import.json --human
goppi config docker-plan seal --spec .goppi/examples/local/better/docker-plan-authoring.json --for-self-improvement-gate --human
goppi cycle --docker-plan synthetic-local-better-proposal-v1-plan --run demo-1 --for-self-improvement-gate --human
goppi report --run demo-1 --human
goppi measure --run demo-1 --human
goppi gate --run demo-1 --human
```

예제는 24개 합성 산술 사례를 12개 explore / 12개 confirm으로 미리 분할한다. 세 단계의 baseline·candidate
실행은 총 72회이고, 각 실행 결과는 별도 검증기에서 확인한다. explore를 두 단계에서 사용하므로
보고서의 36개 stage pair는 고유 사례 36개를 뜻하지 않는다. 이 실행은 제품의 동작 검증용이며 모델 성능이나
고객 성과의 근거가 아니다.

봉인 출력에는 `Limitation:` 줄이 하나 나온다. 오류가 아니다. held-out 사례가 12개뿐이라서 나오는 알림이고,
뜻은 [측정 프로필](MEASUREMENT_PROFILES.md#too-few-approved-cases)에 있다.

`better`는 중간 단계의 관측 개선과 `screened` 상태를 보여준다. 기본 confirmation이 비활성화되어 있으므로
봉인된 cycle 분류는 `indeterminate`다. 실행 view는 이 결과를 `improvement_observed`(개선 관찰됨, 미확정)로
보여 준다. 명령의 성공 종료와 후보 품질 판정은 별도다.

| 결과 | 의미 | `gate` 프로세스 종료 코드 |
| --- | --- | ---: |
| `screened` / `confirmed` | 해당 단계의 필수 근거가 충족됨 | 0 |
| `indeterminate` / `incomplete` | 필수 근거 또는 완전한 실행 결과가 부족함 | 2 |
| `rejected` | 판정 정책에서 거부됨. reason과 실행 제한을 함께 확인 | 3 |
| `improvement_observed` | 개선 관찰됨, 미확정. held-in 선별을 통과했고, 봉인된 held-in 주장이 개선 규칙을 충족했으며, 마지막 평가 단계의 관측 차이가 양수임 | 4 |

view의 `comparison_result`는 `better`, `unchanged`, `worse`, `not_available` 가운데 하나다. 각
단계의 쌍 개수와 held-in 선별 결과로 정하며, 최종 판정이 아니다.

- `better`와 `worse`는 같은 개선 규칙 하나로 정한다. held-in 단계가 선별을 통과했고, 규칙도 넘었고,
  마지막 평가 단계의 관측 차이가 양수이면 `better`다.
- 두 팔을 서로 바꿔 넣었을 때 held-in이나 마지막 평가 단계 가운데 하나라도 같은 규칙을 넘으면
  `worse`다. 다른 단계가 좋은 쪽이어도, 실행이 중간에 멈춘 상태여도 `worse`다. 판정과 종료 코드는
  봉인된 정책이 정하므로 `worse`인 실행의 종료 코드가 2나 0일 수 있다. 0이면 사람용 출력에 `Decision:`
  줄이 나와, 판정은 `screened`이고 비교 결과는 판정이 아니라고 알려 준다.
- `worse`가 아니면서 봉인 분류가 `screened`(중간에 멈춘 실행)나 `confirmed`이면, 관측 차이가 양수여도
  `not_available`이다. 이때는 봉인 분류를 읽는다. 근거가 빠졌거나 단계가 닫힌 실행도 `not_available`이다.
- 나머지는 `unchanged`다. 좋은 쪽이나 나쁜 쪽으로 관찰됐지만 규칙을 넘지 못한 실행, held-in이 규칙은
  넘었지만 선별을 통과하지 못한 실행, held-in은 규칙을 넘었는데 held-out의 방향이 반대인 실행, 짝이
  계획의 `minimum_pairs`보다 적어서 규칙을 넘을 수 없는 실행이 여기에 들어간다.
  `comparison_result_reason`이 그 이유를 보여 준다. `unchanged`는 차이가 없다는 증명이 아니다.
- 봉인 분류 `rejected`는 `worse`가 아니다. 하락 없이 개선 주장만 실패한 후보도 `rejected`가 된다.
- 이 검사는 Eosa의 하락 확인과 다른 검사다. Eosa는 내보낸 기록에서 자기 방법으로 하락을 확인한다.
- 필수 조건 실패(hard failure)는 별도 사실이다. view의 `hard_failures`에 들어가고, 사람용 출력에서는
  비교 결과 옆의 `Required conditions:` 줄에 나온다. 이 실패는 그 단계를 닫으므로 비교 결과는
  `not_available`이다. 비교 결과는 이 거부를 바꾸지 않는다.

이유 코드 전체 표는 [Report schema](REPORT_SCHEMA.md#comparison-result)에 있다.

JSON command result의 `success/0`은 명령 완료를 뜻한다. 다만 `cycle`은 실행을 마치고 결과를 저장했어도 두 쪽
모두 결과가 나온 사례가 하나도 없으면 `refused/3`과 `RUN_MEASURED_NOTHING`으로 끝난다. `gate`의 실제 프로세스 종료 코드는
`data.quality_exit_code`를 따른다. 실행 view를 읽지 못하면 `gate`, `report`, `measure`, `cycle`, `run show`가 모두
3으로 끝나고 까닭을 보여 준다. 이때 JSON 출력은 `status: "refused"`와
`data.failure_code: "LOCAL_RUN_VIEW_UNREADABLE"`이고, 판정이 들어 있지 않다. 저장된 실행은 그대로 두고 goppi의
결함으로 알려야 한다. 새로 실행해도 똑같이 실패할 수 있고 비용이 들 수 있다. 자세한 내용은
[Report schema](REPORT_SCHEMA.md#a-run-view-that-goppi-cannot-read)에 있다.
자동 merge·apply·revert 권한은 발급하지 않는다.

다른 빈 프로젝트에서 `--scenario worse`, `unchanged`, `incomplete`로 각각 회귀, 효과 없음,
실행 누락을 확인할 수 있다. `incomplete`의 후보 runner는 한 사례에서 자기 프로세스를 끝낸다.
native에서는 SIGKILL로 끝나고, 그 신호가 거부되면 `abort()`의 신호로 끝난다. native에서는 0이 아닌
종료 코드가 모두 후보 자신의 종료로 세어지므로 신호로만 끝낸다. 컨테이너에서는 runner가 PID 1이라
커널이 자기에게 보낸 SIGKILL을 버리므로, 그 상태값인 137로 스스로 끝낸다. 이때 Docker의 OOM 보고가
없어 `killed_cause_unknown`이 된다. goppi는 이 종료를 바깥에서 보낸 것과 구별할 수 없으므로 후보의
실패로 세지 않고, 그 사례를 결측(`infra`)으로 남긴다. 기존 하네스를 다른 시나리오로 덮어쓰지 않는다.

## 프로젝트별 개선 기준 선언

실행 전 프로젝트 설정이 없으면 `PROJECT_CONFIG_MISSING`, JSON·스키마·digest가 잘못됐으면
`PROJECT_CONFIG_INVALID`로 거부한다. 새 프로젝트는 명시적으로 초기화하고, 기존 실행 기록이 있는
프로젝트는 원래 설정을 복원한다. 자동 초기화·덮어쓰기는 하지 않는다.
[첫 실행의 복구 안내](QUICKSTART.md#중단재조회실제-프로젝트로-이동)를 참고한다.

새 선언 방식의 완전한 예제는 `goppi init example --scenario policy-better --human`으로 만든다.
생성된 docker-plan-authoring.json은 plan v5와 measurement policy v2를 사용한다. 평가셋 승인·proposal
가져오기·계획 봉인·실행 순서는 위 예제와 같고, 경로와 alias의 `better`를 `policy-better`로 바꾼다.

정책의 `primary_metric`은 현재 독립 verifier의 이진 과제 성공률만 지원한다. `fixed_horizon`에
`minimum_meaningful_improvement`, `non_inferiority_margin`, `alpha`, `minimum_pairs`를 직접 선언한다.
개선폭과 margin은 **성공률의 절대 차이**다. 예를 들어 0.05는 5% 상대 개선이 아니라 5%p 차이다.
예제의 개선폭 0.05, NI margin 0.1, alpha 0.05, 12쌍은 합성 동작 검증용 값이며 고객 기준이나
충분한 표본 수의 권고가 아니다. 실제 프로젝트의 값은 파서가 자동으로 채우지 않는다.

held-in에서는 paired score interval의 하한이 선언한 최소 개선폭을 **엄격히 초과**해야 통과한다.
held-out에서는 하한이 음의 NI margin을 초과하는지 별도로 본다. alpha는 0과 0.5 사이이고,
컴퓨터에서 신뢰수준을 구분할 수 없는 극단적인 값은 봉인 전에 거부한다. 이는 명목 신뢰구간 규칙이며,
유한 표본의 오탐률·검정력·평가셋 대표성이나 confirmation을 보증하지 않는다.
짝이 적으면 실제 차이가 기준에 못 미쳐도 alpha보다 자주 통과할 수 있다. goppi는 사례를 한
모집단에서 무작위로 뽑았다고 보고 가장 큰 확률을 계산한다. 이 값이 alpha보다 크면 계획 봉인 출력과
실행 결과의 `Limitation` 줄이 짝 수와 함께 알린다. 봉인할 때는 몇 짝으로 끝날지 모른다. 그래서
`minimum_pairs`부터 승인한 held-in 사례 수까지 모두 계산해 가장 큰 값을 알린다. 200짝까지만 계산하고,
그보다 많으면 계산하지 않았다고 알린다. 고정한 사례를 반복해서 실행하면 실제 확률이 이 값보다 높을 수
있다. 이유와 짝 수를 고르는 방법은 [측정 프로필](MEASUREMENT_PROFILES.md#worst-case-pass-probability)에
있다.

봉인 출력은 승인한 사례가 모자랄 때도 알린다. 계획을 막지 않고 종료 코드도 0이다.

- **통과할 수 없는 기준:** 승인한 사례가 `minimum_pairs`보다 적은 기준은 어떤 결과가 나와도 통과하지
  못한다.
- **모두 같게 나온 결과:** held-out 짝의 두 결과가 모두 같아도 작은 하락은 배제하지 못한다. alpha 0.05에서
  허용 폭 0.05, 0.10, 0.20에는 held-out 사례가 각각 52개, 25개, 11개 필요하다.

이 숫자는 goppi의 규칙으로 계산한 값이다. Eosa는 다른 규칙을 쓰므로 필요한 숫자도 다르다. 자세한 설명은
[Too few approved cases](MEASUREMENT_PROFILES.md#too-few-approved-cases)에 있다.

CLI·보고서는 적용한 metric·개선폭·margin·alpha·method와 policy digest를 표시한다.
비용과 시간은 관측 집계로 남고, 이 버전에서 1차 판정 지표로 선택할 수 없다.

| 계획 | 정책 | 반복 수 | 상태 |
| --- | --- | --- | --- |
| v1 | 기존 policy v1, mid-p 방향성 screen | 1 | 제거됨 (`VERSION_NOT_READ`) |
| v2 | 기존 policy v1 | 2–100 | 제거됨 (`VERSION_NOT_READ`) |
| v3 | 명시적 policy v2, 고정 순서(baseline 먼저) | 1–100 | 제거됨 (`VERSION_NOT_READ`) |
| v4 | v3 + held-out 노출 영수증, 고정 순서(baseline 먼저) | 1–100 | 제거됨 (`VERSION_NOT_READ`) |
| v5 | 관문 전용 policy v2 또는 비교용 policy v3 + 사례별 arm 순서 봉인, held-out 노출 영수증은 선택 | 1–100 | 지원 |

## 두 arm의 실행 순서 봉인

authoring schema `goppi.local_docker_cycle_plan_authoring.v5`로 봉인한 계획에는 `arm_schedule`
필드가 있다. 현재 지원하는 모든 Docker 계획(`v5`)과 native 계획(`v2`)에서 `goppi cycle`은 한 사례의
두 세션(arm마다 runner 세션 하나)을 이어서 실행하고, 봉인된 일정이 먼저 시작하는 arm을 정한다.
단계(`same_batch`, `held_in`, `held_out`)와 반복마다 사례의 절반은 baseline이 먼저, 절반은
candidate가 먼저 시작한다. 사례 수가 홀수면 한 arm이 한 사례를 더 먼저 시작하고, 그 단계의 다음
반복에서는 다른 arm이 그 한 사례를 받는다. 사례의 순서는 바뀌지 않는다. verifier는 그 단계와 반복의
모든 세션이 끝난 뒤에 실행한다. baseline의 verifier가 먼저, candidate의 verifier가 그다음이다.
`v5`는 `holdout_exposure`를 선택해서 넣을 수 있다. native 계획은 authoring schema
`goppi.local_native_cycle_plan_authoring.v2`에서 같은 방식으로 동작한다.

작성자는 순서도 seed도 쓰지 않는다. goppi가 계획의 나머지 내용과 승인된 평가셋의 사례로 일정을
계산한다. 난수는 쓰지 않는다. 그래서 같은 authoring 파일, 같은 승인 draft, 같은 proposal은 항상 같은
계획과 같은 계획 digest를 만든다. `arm_schedule`이나 seed를 쓴 authoring 파일은 거부한다.

일반 비교는 Docker v5 계획에 [정책 v3](MEASUREMENT_PROFILES.md#comparison-policy-v3)를 넣어 봉인한다.
정책 v3는 관문 옵션 없이 봉인하고 예산 확인 뒤 `goppi cycle --docker-plan <alias> --run <run> --human`으로
실행·재개한다. `goppi run show --run <run> --human`과 `goppi report --run <run> --human`은
원본을 확인하고 비교 결과·이유와 다음 행동을 표시한다. v4 내보내기는 native 실행만 받는다.
 아래 정책 v2 예제는 자기 개선 관문 전용이며
봉인과 실행 모두 `--for-self-improvement-gate`로 용도를 밝힌다.
`goppi init example`도 Docker `v5`와 native `v2` authoring 파일을 만든다.

```json
{
  "schema": "goppi.local_docker_cycle_plan_authoring.v5"
}
```

위 코드는 **schema 필드만** 보여준다.

### 이전 고정 순서 계획은 더 이상 읽지 않는다

고정 순서 계획(`goppi.local_docker_cycle_plan.v1`–`.v4`,
`goppi.local_docker_cycle_plan_authoring.v1`–`.v4`, `goppi.local_native_cycle_plan.v1`,
`goppi.local_native_cycle_plan_authoring.v1`)은 제거되어 `VERSION_NOT_READ`(종료 코드 3)로 거부된다.
옛 실행 기록은 goppi 0.0.6으로 읽고, 새 시험은 Docker `v5`(native `v2`)로 새 계획을 작성해 새 run
alias로 실행한다.

`goppi aa`와 `goppi baseline`은 이 일정을 쓰지 않는다.

### 순서를 볼 수 있는 곳

- **봉인된 계획.** `.goppi/docker-plans/<64자>.json`(native: `.goppi/native-plans/`)에
  `arm_schedule`이 있다. 방법 이름, seed, 그리고 단계마다 실행 순서대로의 사례 ID와 반복마다 각
  사례의 첫 arm이 들어 있다.
- **봉인 출력.** `goppi config docker-plan seal`은 JSON에 `arm_order`를 넣고, `--human`에서는 아래
  줄들을 보여 준다.
- **`goppi run show`와 `goppi report`.** JSON에 `arm_order`를 넣고 사람에게는 아래 줄들을 보여 준다.
  보고서에서는 `Planned arm order` 절에 있다.

```text
Planned arm order: the two sessions of a case run one after the other, and the sealed schedule names the arm that starts (balanced_first_arm_per_case_v1, seed sha256:<64 characters>). Half of the cases of each stage and repeat start with each arm; with an odd number one arm starts one case more.
Planned order, held_in, repeat 0: baseline first in 2 cases ("case-b", "case-c"); candidate first in 2 cases ("case-a", "case-d").
Stored start times: 4 of 4 session pairs with a stored session started in the planned order; 0 started in the other order; 0 have no two start times to compare. A session pair is one case in one stage and repeat.
```

이 줄들은 계획에서 읽은 것이라서 "planned"(계획된 순서)라고 쓴다. `Stored start times` 줄은 계획과
저장된 runner 세션의 시작 시각(`observation.receipt.observed_started_at`)을 비교한다. 세는 단위는
세션 짝(session pair)이다. 한 사례를 단계와 반복마다 한 번씩 센다. 짝의 두 세션 중 하나가 저장되지
않았거나, 관측된 시작 시각이 없거나, 두 시작 시각이 같으면 그 짝은 "no two start times"로 센다. "the
other order"가 0보다 크면 저장된 시각이 계획과 맞지 않는다는 뜻이다. 결과를 쓰기 전에 시도 기록을
읽는다.

이 출력의 항목 수에는 한도가 있다. `arm_order`는 단계마다 사례 수(`cases`)와 반복 수(`repeats_total`)를
적고, 처음 반복 3개에서 각 arm으로 시작하는 사례 수를 적는다. 사례 ID는 `same_batch`와
`held_in`에서만, 사례가 100개 이하일 때만 적는다. `held_out`의 사례 ID는 보여 주지 않는다. candidate를
고치는 일에 쓰면 안 되기 때문이다. 사람용 글은 한 목록에서 사례 ID를 8개까지 보여 준다. 전체 표는 항상 봉인된
계획에 있고, 사람용 글은 빠진 것이 있으면 그렇게 알려 준다. 그래서 계획 파일에는 held-out 사례의 ID가
있다. 승인된 평가셋처럼 비공개로 두고, candidate를 고치는 에이전트에게 주지 않는다.

실행 결과(`goppi.local_run_result.v4`), paired exchange(v1, v2, v3)와 공통 통계 입력은 순서를 저장하지
않고, 형식도 바뀌지 않았다. 이들은 계획을 digest로 가리킨다. exchange를 읽는 쪽에서 순서가 필요하면
봉인된 계획을 읽어야 한다. 그 계획에는 held-out 사례의 ID도 있다.

보고서의 `endpoint failures`는 모든 단계와 반복의 합이다. 그래서 느린 사례 하나가 두 번 이상 세어질
수 있다.

### 이 순서가 고르게 하는 것과 그렇지 않은 것

- 두 사례 사이에서 달라지는 조건은 두 arm에 똑같이 영향을 준다. 한 사례의 두 세션이 바로 이어서
  실행되기 때문이다.
- 한 사례 안에서 달라지는 조건이나 한 사례의 두 번째 세션이 받는 이점(첫 세션이 남긴 캐시)은 그
  사례에서 한 arm에 영향을 준다. 사례의 절반씩이 각 arm으로 시작하므로 두 arm은 같은 수의 사례에서
  이 영향을 받는다. 사례 전체에서 고르게 나뉠 뿐, 한 사례에서 없어지는 것은 아니다.
- 사례 수가 홀수면 반복마다 한 arm이 한 사례를 더 먼저 시작한다. 사례가 하나이고 반복이 한 번이면 한
  arm이 먼저 시작하고, 고르게 나뉘는 것은 없다.
- verifier는 항상 baseline 것을 먼저 실행한다. verifier는 로컬 프로그램이고 공급자를 부르지 않는다.
- 고르게 나뉘는 것은 계획한 사례다. 완전한 결과가 없는 짝이 있으면(세션이 transport 수준에서
  실패했거나, 이어서 실행할 때 저장된 답을 쓸 수 없는 경우) 남은 짝은 한 arm으로 더 자주 시작할 수
  있다. `arm_schedule`이 있는 계획에 결측이 있으면 run view와 report의 한계(limitations)에 이것을
  적는다.
- 느린 공급자가 한 사례의 두 세션을 모두 시간 한도에서 멈출 수 있다. 그 사례는 두 arm 모두 실패다. 어느
  arm에도 유리하지 않지만 차이도 보여 주지 못한다. 이런 사례가 많으면 진짜 개선을 찾지 못할 수 있다. 이
  순서는 이것을 고치지 못한다.
- 이 순서가 사례들을 서로 독립으로 만들지는 않는다. 이웃한 사례의 결과가 함께 움직이면(예: 한 과제의
  변형들) 어떤 순서에서도 규칙이 `better`나 `worse`를 너무 자주 낼 수 있다.
- 고르게 나뉘는 것은 사례의 수이고 난이도가 아니다. seed가 낼 수 있는 모든 순서의 평균에서는 어느 arm도
  유리하지 않다. 그러나 두 번째 세션의 이점이 매우 크고 사례의 난이도가 크게 다르면, 한 가지 순서는 한
  arm에 유리할 수 있다.
- 순서의 영향이 얼마나 큰지는 측정하지 않았다. 판정과 구간은 이 영향을 반영하지 않는다.
- 작성자가 authoring 파일의 자유 필드(예: `plan_id`)를 바꾸고 다시 봉인하면 seed와 순서가 달라진다.
  그래서 작성자는 여러 순서 중에서 고를 수 있다. 어느 순서든 절반씩이다. 한 arm의 모든 사례를 먼저
  실행하는 순서는 없다. 그렇다고 이 선택이 해롭지 않은 것은 아니다. 어느 사례가 어려운지 알고 두 번째
  세션의 이점이 매우 크면, 똑같은 두 버전이 `better`로 나오는 순서를 찾아낼 수 있다. goppi는 이것을 알 수
  없고 어떤 출력에도 나오지 않는다. 이 선택이 문제가 되는 경우에는 결과가 생기기 전에 계획 digest를
  기록해 두고, 계획을 여러 번 봉인했다면 이유를 묻는다.
  계산한 예이고 측정한 값이 아니다. 사례 12개 가운데 6개는 95%, 6개는 5% 통과하고, 두 버전이 똑같고,
  `goppi.measurement_policy.v2`의 개선 규칙에서 alpha는 0.05, 최소 개선폭은 0.05다. 가장 유리한 순서에서
  거짓 `better`는 두 번째 세션의 이점이 0.2면 2%, 0.5면 27%, 두 번째 세션이 늘 통과하면 90%다. 100%를
  넘는 통과율은 100%로 자른다. 사례의 난이도 차이가 더 작으면 뒤의 두 값은 작아진다. 규칙이 바뀌면 이
  숫자를 다시 계산한다.
- 한 계획이 봉인할 수 있는 첫 arm 항목은 400,000개까지다(세 단계의 사례 수 × 반복 수). 더 큰 설계는
  계획을 쓰기 전에 `ARM_SCHEDULE_TOO_LARGE`로 거부한다.

### 중단과 이어서 실행

한 세션이 단계를 멈추면(rollout 예산, 알 수 없는 비용, transport 한도) 그 뒤의 세션은 시작하지 않고
단계를 닫는다. 이 순서에서는 그때 두 arm 모두 끝나지 않은 상태다. 멈추지 않은 arm의 끝난 세션은
다른 arm보다 하나 많거나 같다.

그다음 goppi는 두 arm에서 이미 끝난 세션을 채점한다. 채점은 로컬 verifier만 실행한다. 새 세션을
시작하지 않고, 한 세션을 두 번 채점하지 않는다. run view와 report는 `Stopped stage` 아래에 두 arm의
수를 보여 주고, 이 수가 비교가 아니라고 적는다. 두 세션이 모두 채점된 사례가 있어도 마찬가지다. 그런
사례는 계획한 사례의 일부일 뿐이다. gate와 측정은 이 수를 읽지 않으므로 멈춘
단계는 개선을 내지 않는다. 시작하지 않은 세션은 `stopped_stage_grades`에 행이 없고, view는 그것을
`missing`으로 센다. Docker의 격리 JSON 증거에서는 끝나지 않은 arm의 끝난 세션을 채점하지 않는다.
스스로 실패한 세션만 행을 가진다.

goppi는 채점하기 전에 멈춤을 먼저 저장한다. 한 arm을 채점하는 동안 신호나 채점기 오류가 오면 다른 arm의
채점도 끝난다. 그 뒤로 verifier를 시작하지 않고, 이미 나온 판정은 남기며, `grading_ended_by`에 원인을
적는다.

모든 세션이 끝난 뒤에 verifier 프로세스가 단계를 멈출 수도 있다. baseline에서 verifier를 띄울 수
없으면 candidate의 verifier도 시작하지 않으며, candidate의 끝난 세션에는 채점 결과가 없다.
candidate에서 verifier를 띄울 수 없으면 baseline은 이미 모두 채점된 상태다.

이어서 실행하면 같은 봉인된 순서를 쓴다. 저장된 세션은 다시 시작하지 않는다. 그래서 저장된 세션의
시작 시각은 그대로이고, `Stored start times` 줄은 여전히 계획과 맞는다. 이어서 실행할 때의 나머지
규칙은 이전 계획과 같다. 완성된 단계는 그대로 다시 쓴다. 끝나지 않은 단계에서 완료되어 저장된
세션은 답이 저장되어 있지 않으므로 결측으로 세고, 그런 세션의 수를 실행의 한계로 적는다. 이런
세션의 짝을 잃으므로 결측 짝에 관한 한계도 함께 적는다. 시간 한도나 출력 한도에서 멈춘 저장된 세션은 그대로
실패로 남는다. 그런 사례의 두 세션 사이에서 실행이 끊겼다면, 이어서 실행할 때 두 번째 세션이 돌고 그 짝을
센다. 이 짝은 두 번째로 돈 arm에만 유리할 수 있다. 끊긴 횟수마다 많아야 한 짝이다. 격리 JSON 증거를 쓰는 Docker 계획은 저장해 둔 답을 복원한다.

실행을 시작하기 전에 goppi는 일정의 사례 ID를 승인된 평가셋과 비교한다. 다르면
`ARM_SCHEDULE_CASES_MISMATCH`로 거부하고 세션을 하나도 시작하지 않는다.

### `balanced_first_arm_per_case_v1`의 정의

나중에 방법을 바꾸면 새 이름을 쓴다. 이 이름의 계획은 이 순서를 유지한다.

`H(parts)`는 parts를 차례로 넣은 SHA-256이다. 각 part는 UTF-8 바이트 수(십진수), 콜론, 그 바이트의
순서로 쓴다. 결과는 `sha256:`과 소문자 16진수 64자다.

1. **Seed.** `seed = H(["goppi:arm-schedule-seed:v1", J])`. `J`는 봉인된 계획에서 `arm_schedule`과
   `content_digest`를 뺀 것의 canonical JSON이다. 저장된 계획의 나머지 필드가 모두 들어간다.
   `approved_draft`와 `proposal`은 해석된 digest이고, 봉인이 넣는 기본값도 포함한다. canonical
   JSON은 각 객체의 키를 코드 단위 순서로 정렬하고, 공백이 없으며, 숫자와 문자열은
   `JSON.stringify`가 쓰는 대로 쓴다. 계획 digest가 쓰는 형식과 같다.
2. **Key.** 단계 `s`, 반복 번호 `r`(십진수, 0부터), 그 단계의 사례 ID `c`마다
   `key = H(["goppi:arm-schedule-case:v1", seed, s, r, c])`. 사례를 key의 문자열 순서로 놓는다. key가
   같으면 실행 순서를 유지한다.
3. **개수.** 사례가 `n`개일 때 `k`개가 baseline으로 시작한다. `n`이 짝수면 `k = n / 2`. `n`이 홀수면
   `H(["goppi:arm-schedule-odd:v1", seed, s])`의 마지막 16진수 숫자를 `b`라고 한다. `b + r`이 짝수면
   `k = (n + 1) / 2`, 홀수면 `k = (n - 1) / 2`.
4. **결과.** key가 가장 작은 `k`개 사례가 baseline으로 시작한다. 나머지는 candidate로 시작한다.

한 단계의 사례 ID와 실행 순서는 승인된 평가셋에서 온다. `same_batch`와 `held_in`은 explore 사례,
`held_out`은 confirm 사례다.

계획 안의 모양:

```json
{
  "arm_schedule": {
    "schema": "goppi.arm_schedule.v1",
    "method": "balanced_first_arm_per_case_v1",
    "seed": "sha256:<64 characters>",
    "stages": [
      {
        "stage": "held_in",
        "case_ids": ["case-a", "case-b", "case-c", "case-d"],
        "repeats": [
          { "repeat_index": 0, "first_arms": ["candidate", "baseline", "baseline", "candidate"] }
        ]
      }
    ]
  }
}
```

실제 계획에는 세 단계가 `same_batch`, `held_in`, `held_out` 순서로 있다. goppi는 계획을 읽을 때
seed와 표 전체를 다시 계산한다. seed나 표가 다르면, 계획 digest를 다시 계산해 넣었더라도 그 계획을
거부한다.

### 계산 예

직접 계산해 볼 수 있도록 계획 내용 대신 짧은 글을 쓴 예다. `J`를 `{"example":"arm order"}`(23바이트)
라고 한다.

```sh
printf '%s' '26:goppi:arm-schedule-seed:v123:{"example":"arm order"}' | shasum -a 256
```

seed는 `sha256:cf66906248239b85f26bc6494307a2ea509ec924af64b0b8df0cb97a57292bc6`(71자)다.
`held_in`, 반복 0에서 `case-a`의 key:

```sh
printf '%s' '26:goppi:arm-schedule-case:v171:sha256:cf66906248239b85f26bc6494307a2ea509ec924af64b0b8df0cb97a57292bc67:held_in1:06:case-a' | shasum -a 256
```

사례가 `case-a`, `case-b`, `case-c`, `case-d`인 `held_in`(짝수: `k = 2`):

| 반복 | `case-a`의 key | `case-b` | `case-c` | `case-d` | baseline 먼저 | 실행 순서대로의 첫 arm |
| ---: | --- | --- | --- | --- | --- | --- |
| 0 | `cf9d6afb…` | `76aa8b59…` | `87dc9ed7…` | `aa4e35d9…` | `case-b`, `case-c` | candidate, baseline, baseline, candidate |
| 1 | `f131bf30…` | `f66df0b6…` | `6d2305b1…` | `cf35acb4…` | `case-c`, `case-d` | candidate, candidate, baseline, baseline |

사례가 `case-e`, `case-f`, `case-g`인 `held_out`(홀수).
`H(["goppi:arm-schedule-odd:v1", seed, "held_out"])`은 `2`로 끝나므로 `b = 2`다.

```sh
printf '%s' '25:goppi:arm-schedule-odd:v171:sha256:cf66906248239b85f26bc6494307a2ea509ec924af64b0b8df0cb97a57292bc68:held_out' | shasum -a 256
```

| 반복 | `b + r` | `k` | `case-e`의 key | `case-f` | `case-g` | baseline 먼저 | 실행 순서대로의 첫 arm |
| ---: | ---: | ---: | --- | --- | --- | --- | --- |
| 0 | 2 | 2 | `6abbecf7…` | `6313a39b…` | `3a33ac63…` | `case-g`, `case-f` | candidate, baseline, baseline |
| 1 | 3 | 1 | `7674f948…` | `8b0a1361…` | `c4af8620…` | `case-e` | baseline, candidate, candidate |

## 같은 과제를 반복 실행하기

기본 예제는 한 번 실행한다. 반복 실행은 현재 Docker authoring 형식(`v5`)과
계획의 `repeats`로 지정한다. 아래는 관문 전용 정책 v2 예제다. 일반 비교에는 정책 v3를 사용한다. 옛 `goppi.local_docker_cycle_plan_authoring.v1`–`.v4`와
`goppi.measurement_policy.v1`은 제거되어 `VERSION_NOT_READ`로 거부된다.
기존 authoring JSON의 나머지 필드를 유지하고 다음 값을 함께 변경한 뒤 봉인한다.

```json
{
  "schema": "goppi.local_docker_cycle_plan_authoring.v5",
  "repeats": 2,
  "measurement_policy": {
    "schema": "goppi.measurement_policy.v2",
    "expected_repeats": 2
  }
}
```

위 코드는 **변경할 필드만** 보여준다. 기존 measurement policy의 다른 필드를 삭제하지 않는다.
2–100회가 허용되며 계획과 측정 정책의 횟수가 같아야 한다. 최대 100회는 자원 보호 한도이며,
통계적으로 권장하는 반복 수가 아니다. 반복 횟수는 봉인된 실행 식별자에 포함된다.

proposal을 가져오기 전에 `rollout_budget.max_runs`도 계획한 전체 실행을 수용하도록 정한다.
필요한 runner 수는 `(same_batch 사례 수 + held_in 사례 수 + held_out 사례 수) × 2개 비교군 × 반복 수`다.
explore는 앞의 두 단계에서 각각 실행하므로 두 번 센다. 기본 better 예제의 2회 반복에는 runner 144회와
최대 verifier 144회가 필요하다. 부족한 예산은 cycle이 Docker executor나 모델 자격 증명을 사용하기 전에
거부한다. 봉인한 proposal을 수정하는 대신 새 proposal과 새 실행 alias를 사용한다.

통계 추론에는 항상 **repeat 0의 과제별 결과만** 사용한다. 나머지 반복은 전체 실행·결측 집계에 포함되며,
repeat 0의 누락을 다른 반복으로 대체하지 않는다. 추가 반복이 일치해도 A/A 검증이나 confirmation을
충족한 것은 아니다. 보고서는 1차 쌍과 전체 반복 쌍, runner·verifier 횟수를 구분한다.

각 반복은 별도 출처 실행 ID와 컨테이너 시도를 갖는다. 기존 v1 검증 결과 형식을 유지하고, v2 측정·확인
기록이 순서와 각 반복의 digest를 연결한다. 같은 alias의 재생과 measure/gate/report는 인증된 결과뿐 아니라
참조된 검증·측정 파일도 다시 확인한다. 참조가 없거나 변조되면 실패하며, 이를 새 실행으로 대체하지 않는다.

단계 전체가 봉인되기 전에 프로세스가 중단되면, 이미 실행된 컨테이너라도 메모리에만 있던 원문 출력은
복원할 수 없다. 이때 같은 시도를 다시 실행하지 않고 결측으로 남긴다. 따라서 뒤쪽 반복 중 중단되어도
아직 단계 산출물로 봉인되지 않은 앞쪽 반복의 결과가 결측이 될 수 있다. 완성된 단계와 최종 결과는
인증된 산출물로 재사용한다.

## 실행 순서와 그 한계

현재 지원하는 모든 계획은 사례별 arm 순서(`arm_schedule`)를 봉인한다. 자세한 균형과 한계는
[이 순서가 고르게 하는 것과 그렇지 않은 것](#이-순서가-고르게-하는-것과-그렇지-않은-것)을 본다.
이전 버전의 고정 순서 계획은 더 이상 읽지 않으며 `VERSION_NOT_READ`로 거부된다.

### 시작 시각 확인과 재실행

- **시작 시각을 본다.** `.goppi/runs/<run id>/docker-observations/`의 시도 기록마다 arm
  (`observation.variant`), 사례(`observation.case_id`)와 시작 시각
  (`observation.receipt.observed_started_at`)이 있다. 실패가 공급자 장애, 사용 한도, 긴 연결 대기와
  겹쳤는지 본다. 이 파일은 읽기만 한다. 관측된 시작 시각이 없는 시도는 값이 `null`이다.
  run id는 `goppi run show`와 `goppi report`가 `sha256:`과 64자로 보여 준다. 폴더 이름은 `sha256:`을 뺀
  64자다.
- **다른 시각에 비교를 다시 실행한다.** 새 run alias를 쓴다. 다시 실행하면 비용이 다시 든다. 두 실행의
  결론이 다르면 어느 쪽도 개선의 근거로 쓰지 않는다.
- **순서만 다른 A/A 두 번을 비교한다.** [`goppi aa`](LOCAL_AA_PAIR.md)는 같은 하네스를 두 arm으로
  실행하고, 계획의 `arm_order`로 두 순서를 모두 받는다. 순서마다 한 번씩 실행하면 이 환경에서 순서의
  큰 영향을 볼 수 있다. 한 번씩의 실행으로는 작은 영향과 우연을 구분하지 못한다. 이 버전의
  `goppi aa`는 모델을 부르지 않는 `deterministic_node_conformance` runner만 지원한다. 그래서 모델
  공급자의 시간 변화는 이 방법으로 볼 수 없다.

### baseline의 실패한 실행은 candidate를 좋아 보이게 한다

runner 실행이 에이전트 실패로 끝나면 goppi는 그 단위를 어느 arm에서나 실패(0)로 센다. 에이전트 실패는
시간 한도(`agent_timeout`), turn·출력·비용 한도(`agent_budget`), 받아들일 답이 없음(`agent_answer`)이다.
baseline arm에서 이런 실패가 생기면 그 사례의 baseline은 0이다. 그 사례에서 candidate가 성공하면 개선으로
센다. 환경 실패(`infra`, `verifier_infra`, 전송 실패)는 0이 아니라 결측이다.

실패 한 건이 결론을 바꿀 수 있다. 다음은 `policy-better` 예제의 값으로 계산한 예다. 조건은 12쌍, 개선폭
0.05, alpha 0.05이고, held-in에서 `target_improvement`가 실패하면 `rejected`다.

| held-in 결과 | 구간의 하한 | held-in 분류 |
| --- | ---: | --- |
| candidate만 성공 5, baseline만 성공 1, 둘 다 성공 6 | −0.003 | `rejected` |
| 위와 같고, 둘 다 성공한 사례 하나에서 baseline 실행이 시간 한도에 닿음 | 0.060 | `screened` |

candidate는 두 행에서 같다. 다른 값의 정책에서는 숫자가 다르다.

봉인한 순서에서는 긴 공급자 지연이 두 arm에 나뉘지만, baseline에서 생긴 실패 한 건이 결론을 바꿀 수
있는 것은 같다.

`goppi report`는 에이전트 실패의 수를 arm별로 보여 준다.

```text
- Missing units: 0 (baseline 0, candidate 0); endpoint failures: 1 (baseline 1, candidate 0)
```

`endpoint failures`의 baseline 수가 0보다 크면 다음을 한다.

1. 원인을 확인하기 전에는 그 결과를 개선의 근거로 쓰지 않는다.
2. 실패한 사례를 찾는다. 위 시도 기록에서 `observation.variant`가 `baseline`이고
   `observation.operation`이 `runner`인 기록을 본다. 시간 한도로 끝난 기록은
   `observation.receipt.termination_reason`이 `timeout`이다. 사유별 수는
   `.goppi/runs/<run id>/local-result.json`에, 측정한 단계마다 있다. 위치는
   `cycle.stage_artifacts[].measurement_receipt.accounting.endpoint_failures.by_reason`이다. 이 수는
   두 arm의 합이다. `goppi run show --include-attempts`의 사유별 수는 native 실행에만 나온다.
3. 원인을 가른다. baseline 하네스가 그 사례에서 실제로 한도를 넘으면 0으로 세는 것이 맞다. 공급자가
   느렸거나 이 컴퓨터가 바빴다면 그 실패는 baseline의 성능이 아니다.
4. 원인이 환경이거나 알 수 없으면 새 run alias로 비교를 다시 실행한다. 두 실행의 결론이 다르면 어느
   쪽도 개선의 근거로 쓰지 않는다. 다시 실행해도 같은 사례에서 baseline이 실패하고 환경에서 원인을 찾지
   못하면, 그 실패를 baseline의 결과로 본다.

## held-out 노출 영수증 (선택 기능)

plan `v5`는 다음 필드를 선택적으로 더해 held-out 노출 영수증을 켠다. 이 필드를 생략하면 영수증을
읽거나 쓰지 않는다. 옛 `v1`–`v4` 계획은 제거되어 `VERSION_NOT_READ`로 거부된다.

```json
{
  "schema": "goppi.local_docker_cycle_plan_authoring.v5",
  "holdout_exposure": { "mode": "local_receipt_v1" }
}
```

held-out 단계에서 검증된 private 사례를 runner·verifier·모델 자격 증명·Docker 요청에 넘기기 **전에**
`.goppi/holdout-exposures/<run-id>/receipt.json`에 불변 영수증을 먼저 기록하고 동기화한다. 게시에 실패하면
어떤 held-out 사례도 공개하지 않고 시도도 시작하지 않는다. 영수증에는 공개 case ID와 사례별 keyed fingerprint,
digest, 영구 한계 문구만 저장한다. private instruction·verifier body 원문은 저장하지 않는다.

fingerprint는 로컬 무결성 키로 계산한 HMAC이며, 입력은 private instruction·verifier body·outcome의
정확한 바이트다. 격리 JSON 사례에서는 verifier body 대신 nonce를 뺀 기대값 본문을 쓰고, 호출 nonce가 든
후보 호출 digest를 더한다. case ID·평가셋·출처·verifier 라벨과 순서, run, plan은 입력에서 제외한다. 따라서
라벨만 바꾼 동일한 자료는 일치하고, 한 글자라도 고치거나 의미가 같도록 다시 쓴 자료는 일치하지 않는다.
격리 JSON 사례는 호출 nonce 기록이 남아 있을 때만 다시 작성한 자료가 일치한다.
실행 식별자에는 plan과 run alias가 들어가므로, 같은 계획이라도 alias가 다르면 서로 다른 노출로 기록된다.

영수증을 게시할 때 다른 실행의 영수증을 제한된 범위에서 한 번 훑고, 인증된 참조를 정렬된 스냅숏으로 고정한다.
이 탐색은 원자적이지 않다. 동시에 진행된 실행이나 goppi 밖에서의 노출은 빠질 수 있다.

| 한도 | 값 | 초과 시 |
| --- | --- | --- |
| 탐색 항목 | 5,000개 | `entry_limit` |
| 탐색 시간 | 5초 | `time_limit` |
| 고정 참조 | 500개 | `receipt_limit` |
| 탐색 읽기량 | 56 MiB | `read_budget` |

탐색 읽기량은 64 MiB에서 영수증 최대 크기 8 MiB를 뺀 값이다. 조회는 자기 영수증과 고정한 참조를 한 번의
64 MiB 예산으로 다시 읽으므로, 게시 때 고정한 참조는 조회에서도 항상 다시 읽을 수 있다. `.`으로 시작하는
운영체제 메타데이터(`.DS_Store` 등)는 실행 디렉터리가 될 수 없으므로 탐색에서 무시한다.
실행 이름 형식이 아닌 항목은 `invalid_entry`, 없거나 파일시스템 안전 검사로 읽을 수 없는 영수증은
`unavailable_receipt`, 읽었지만 형식·digest·인증·실행 식별자가 맞지 않는 영수증은 `invalid_receipt`로
기록한다. 이유가 하나라도 있으면 `scan_incomplete`다. `scan_complete`는 제한된 탐색이 오류 없이 끝났다는
뜻일 뿐 전체 노출 이력을 뜻하지 않는다. 다른 실행의 손상은 지식을 줄일 뿐 새 실행을 막지 않는다.

완료된 plan-v5(held-out 노출 영수증 opt-in) 실행은 `goppi.local_run_result.v4`로 영수증을 결속하고, `cycle`·`measure`·`gate`·`report`와
`goppi run show`, MCP, Pi는 정책 v2에서 `goppi.local_run_view.v6`을, 정책 v3에서 `goppi.local_run_view.v7`을 표시한다. `evidence_scope`는 로컬 결과
HMAC 확인과 단계별 원본 결속·미확인 범위를 따로 보여준다. 첫 긍정 결속은 비반복 결정적 Docker의
`same_batch`·`held_in` 격리 JSON 원본에 한정하며, 검증기 정확성이나 독립 생산자 인증을 뜻하지 않는다.
`holdout_exposure`에는 영수증 digest,
전체 `scan_status`, 게시 때 기록한 `admission_reason_codes`와 조회 때 참조를 다시 확인하며 생긴
`verification_reason_codes`, held-out 사례 수, 고정·검증한 참조 수, 과거 실행과 정확히 겹친 사례 수와 과거
실행 수, case ID순 최대 100행의 중첩 목록과 `detail_truncated`가 들어간다. 요약은 호출 표면과 무관한 전용
읽기 예산을 쓰므로 CLI·run show·MCP·Pi가 같은 값을 보여준다. 조회는 영수증에 고정된 참조만 다시 읽으므로
나중에 추가된 영수증이 과거 보고서를 바꾸지 않는다. 고정한 과거 영수증이 사라지거나 변조되면 해당 참조만
미확인으로 강등하고(`scan_incomplete`), 다른 참조가 증명한 중첩은 유지한다. 확인하지 못한 부분을 중첩 없음으로
해석하지 않는다.

같은 alias 재시도는 자기 영수증을 먼저 확인해 이력 탐색이나 쓰기 없이 재사용한다. 같은 실행의 동시 게시는
하나의 파일만 남기며, 정체성과 자료가 같은 승자만 채택한다. 게시 뒤 취소나 중단이 일어나면 영수증은 잠재 노출로
남는다. goppi는 영수증을 수정·교체·삭제·복구하지 않는다.

| 실패 코드 | 의미와 조치 |
| --- | --- |
| `HOLDOUT_EXPOSURE_RECEIPT_BLOCKED` / `HOLDOUT_EXPOSURE_RECEIPT_INVALID` | 현재 실행의 영수증 경로를 쓸 수 없다. 공개 전 중단했다. 운영자가 파일을 직접 정리한 뒤 같은 alias로 재시도한다. |
| `HOLDOUT_EXPOSURE_RECEIPT_CONFLICT` | 다른 정체성·자료의 영수증이 이미 있다. 공개 전 중단했다. |
| `HOLDOUT_EXPOSURE_CASE_LIMIT` / `HOLDOUT_EXPOSURE_RECEIPT_TOO_LARGE` | held-out 10,000개 또는 영수증 8 MiB 운영 한도를 넘었다. 재사용 정책이 아니라 자원 한도다. |
| `LOCAL_HOLDOUT_EXPOSURE_BINDING_INVALID` | 저장된 결과의 영수증이 없거나 변조·불일치했다. 결과를 검증할 수 없으며 다시 실행하지 않는다. |

이 기능은 영구적으로 **best-effort 프로젝트 로컬 기록**이다. 동시·비추적 노출이 빠질 수 있고, 다른 프로젝트나
복사본, goppi 밖의 노출과 의미상 같은 변형은 보이지 않는다. 영수증은 공개가 **가능했던** 시점을 기록하며
workload가 실제로 자료를 읽었는지는 측정하지 않는다. freshness와 실행 간 독립성은 확립하지 않는다. 관문의
`selection_validity`(재지 않음)는 후보의 사전 선언만 읽는다. `catastrophe_absence`(재지 않음)는 기록된 실패만 읽는다. 재사용 한도, confirmation, merge·revert
권한을 추가하지 않으며, 모든 JSON·사람용 출력·보고서가 이 한계를 함께 표시한다.

fingerprint와 인증 태그는 `.goppi/local-integrity/`의 키에 묶인다. 키를 잃으면 기존 영수증을 검증할 수 없고
`invalid_receipt`로 강등된다. 결과를 보존할 때 이 디렉터리도 함께 백업한다. 격리 JSON 사례의 fingerprint는
호출 nonce에도 묶인다. 이미 draft한 평가셋은 비공개 평가셋 자료에 든 nonce 사본을 쓴다. 같은 자료를 다시
draft해 이전 노출과 맞추려면 `.goppi/authoring/private/candidate-call-commitments/`의 기록이 필요하므로 이
디렉터리도 함께 보존하고 백업한다.

## Pi에서 사용하기

이전 호스트 검증 대상은 **Pi 1.8.0 / Node 26.14.0**(또는 24.20.0)이었다. 26.14.0은 하한을 올리기 전의 기록이며 지금은 지원하지 않는다. 기존 Pi 0.84.4·1.3.0의 기준 실행 기록은 읽을 수 있지만 새 실행이나
재개에는 사용하지 않는다. goppi 저장소에서 빌드한 뒤, 평가할 프로젝트를
작업 디렉터리로 하여 확장을 로드한다. 아래 경로는 실제 goppi 저장소의 절대 경로로 바꾼다.

```sh
fnm exec --using 26.15.1 pnpm run build
pi -e /절대경로/goppi/dist/extension.mjs
```

Pi의 프로젝트 신뢰 설정이 적용된다. goppi는 신뢰 여부를 알 수 없거나 허용되지 않은 프로젝트에서는
프로젝트 파일과 모델 자격 증명에 접근하지 않는다. 평가셋 승인·proposal 가져오기·계획 봉인은 위 CLI
절차로 준비한다. Pi에서는 다음 여섯 명령을 사용할 수 있다.

```text
/goppi-init --target harness
/goppi-doctor
/goppi-evaluate --docker-plan synthetic-local-policy-better-proposal-v1-plan --for-self-improvement-gate --run pi-demo-1
/goppi-report --run pi-demo-1
/goppi-runs
/goppi-cancel --run pi-demo-1
```

`/goppi-init example --scenario policy-better`로 합성 예제 파일을 만들 수도 있다. 평가 명령은 진행 상태를
표시하고, 완료 결과를 Pi 대화에 남긴다. 보고서는 CLI와 같은 기준·효과·결측·다음 행동을 보여준다.
보고서 조회는 모델 호출과 새 Docker 실행을 만들지 않는다. 새 Pi 세션에서도 같은 프로젝트와 alias로
저장된 결과를 확인할 수 있다.

취소 범위는 현재 Pi 활성화 인스턴스와 프로젝트에서 시작한 실행이다. 취소 요청 뒤 컨테이너 종료와
기록 저장을 기다린다. 정리가 남으면 `LOCAL_CANCELLATION_CLEANUP_PENDING`을 표시하며 취소 완료로
표시하지 않는다. Pi 정상 종료·확장 reload도 진행 중인 평가의 취소와 정리를 기다린다. 이미 봉인했거나
게시가 시작된 산출물을 되돌린다는 뜻은 아니다.

취소된 단계와 최종 결과는 완료 결과로 봉인하지 않는다. 같은 alias로 다시 평가하면 이전의 완료된 단계와
terminal receipt를 재사용하고, 복원할 수 없는 출력은 결측으로 보존한다. 모든 과제를 새로 평가하려면
새 alias를 사용한다. 중단된 실행의 결과가 없을 때 조회 대신 재개가 필요한 이유다.

공백이 있는 인자는 따옴표로 묶을 수 있다. 인자는 literal로 전달되며 환경변수·명령·glob을 확장하지 않는다.
이 경로는 모델에게 평가 실행이나 채택 결정을 자동 위임하지 않고, 결과 메시지도 새 모델 turn을 시작하지 않는다.

Docker 경로의 실제 호스트 검증은 `pnpm run test:e2e:pi-host:docker`로 재현한다. 임시 소비자에 goppi 패키지와 Pi 1.8.0을
설치하고, 실제 Pi resource loader와 session command dispatch를 통해 합성 평가·조회·취소·재개·종료를
실행한다. 로컬 Docker가 필요하며 유료 모델 호출은 하지 않는다. 기본 native 호스트 검증은
`pnpm run test:e2e:pi-host`이며 Docker가 필요하지 않다. 합성 quickstart의 Docker 검증은
`pnpm run test:e2e:preview:docker`로 실행한다.

## 실제 Pi / GLM 구성

Pi 런타임은 패키지에 포함된 다음 스크립트로 준비한다.

```sh
bash /설치경로/goppi/docker/pi-1.8.0/build-and-inspect.sh
```

격리된 작은 빌드 context에서 Node 24와 Pi **1.8.0**을 lockfile로 설치하고 실제로 조회 가능한 RepoDigest를 출력한다.
로컬 빌드의 RepoDigest를 기록하는 이미지 저장소가 필요하다. GitHub 호스트 러너의 Linux 검사는
공식 Docker setup action을 고정해 containerd 이미지 저장소를 켠 뒤 빌드한다. 개발 저장소의 셀프 호스트 러너는
호스트가 미리 켜 둔 저장소를 확인만 한다.
설정 방법은 [Docker의 GitHub Actions 안내](https://docs.docker.com/build/ci/github-actions/multi-platform/)와
[containerd 이미지 저장소 문서](https://docs.docker.com/engine/storage/containerd/)를 참고한다.
RepoDigest가 없을 때 image ID로 대신하여 검증을 통과시키지 않는다.
그 출력값을 계획의 `runner.image_repo_digest`에 사용한다. 로컬에서 생성된 이미지 digest를 다른 머신의
이미지라고 가정하지 않는다. verifier image는 별도로 고정한다.

Pi 계획의 runner 필드는 다음 형태다.

```json
{
  "profile": "pi_1_8_0",
  "image_repo_digest": "실제 빌드에서 출력된 repository@sha256:digest",
  "executable": "/bin/sh",
  "network": "bridge",
  "provider": "openai_compatible",
  "endpoint": "https://api.example-provider.test/v1",
  "model": "example-model-1",
  "thinking_level": "high",
  "declared_model": {
    "schema": "goppi.pi_declared_model.v1",
    "token_prices_usd_per_million": {
      "input": 0.6,
      "output": 2.2,
      "cache_read": 0.6,
      "cache_write": 0.6
    },
    "reasoning_request_field": "reasoning_effort"
  },
  "ordinary_environment_names": [],
  "credential_environment_names": ["EXAMPLE_API_KEY"],
  "pi_resources": { "extension_entrypoints": [] }
}
```

예제 계획의 `resources`는 모델을 부르지 않는 합성 예제에 맞춘 값이므로 실제 모델에는 그대로 쓰지 않는다.
Pi는 스트리밍 조각마다 약 330바이트를 출력하므로 `output_bytes`를 65536에서 최댓값인 67108864로 올리고,
20000(20초)인 `workload_timeout_ms`도 과제에 맞게 늘린다. 시도의 시간 제한은 `workload_timeout_ms`와 사례의
`timeout_ms` 가운데 작은 값이다. 출력이나 시간이 한도를 넘으면 답이 맞아도 그 시도는 에이전트의 실패로 센다.

위의 공급자·endpoint·모델·가격·자격 증명 변수는 자리 표시자다. 실제 사용할 OpenAI 호환 API의
문서와 자기 계정에 맞는 값으로 교체한다. Goppi는 현재 쓰는 에이전트 세션의 설정을 자동 상속하지 않는다.

`declared_model`에는 사용자가 확인한 토큰 가격을 적는다. Goppi는 이 가격으로 비용을 계산하고 상한에서
실행을 멈춘다. 가격을 적는 규칙과 거부 조건은
[토큰 가격과 추론 수준](BASELINE_DISCOVERY.md#토큰-가격과-추론-수준)에 있다. 기준 실행, native 짝 비교와
Docker 짝 비교에 같은 규칙을 적용한다.

`thinking_level`은 선택 필드이며 `none`·`minimal`·`low`·`medium`·`high`·`xhigh`·`max`를 받는다. 공급자별 지원
수준은 선택한 API에서 따로 확인해야 한다. Chat Completions로 수준을 보내려면 `reasoning_request_field`도 적는다.
두 칸이 모두 있어야 요청에 `reasoning_effort`가 들어간다. `declared_model`에 `"request_api": "responses"`를 적으면
Responses API를 쓴다. 이때는 `reasoning_request_field` 없이 `thinking_level`만 적는다. `thinking_level`이 없으면 Goppi는 추론 수준을 보내지 않고, 보고서에
"not sent"로 적는다. 값은 계획 digest에 묶이므로 실행 도중 바꿀 수 없다.

모델이 출력 한도를 `max_completion_tokens` 칸으로만 받으면 `declared_model`에
`"output_limit_request_field": "max_completion_tokens"`를 적는다. 이 칸이 없으면 `max_tokens`로 보낸다.

공급자의 문서가 이 모델이 그림을 받는다고 적었으면 `declared_model`에 `"input_types": ["text", "image"]`를
적는다. 이 칸이 없으면 모델에게 글만 보낸다. native 실행과 같은 Pi 설정을 쓴다. 다만 Docker 실행의
에이전트는 하네스의 파일만 받고, 하네스에는 글 파일만 넣을 수 있다. 그래서 이 컴퓨터의 그림을 열 수 없다. 자세한 설명은
[모델에게 그림 보내기](FIRST_OWN_EVALUATION.md#send-images-to-the-model)에 있다.

0.0.5까지의 OpenAI 호환 실행은 `thinking_level`을 적은 계획에서도 추론 수준을 보내지 않았다. OpenRouter가
아니면 비용은 0으로 저장했다. 이 비교 실행은 지금 버전이 거부하므로 0.0.6으로 읽는다. 0.0.6의 보고서는 그
추론 수준을 "not sent"로 보여 준다. 0으로 저장한 비용은
"not measured"로 보여 주고, 비용을 모르는 시도의 수(`unknown cost`)를 함께 적는다. 일부 시도의 비용만 알면 그 합을 "at least"로 적는다.

사고 수준은 비교의 교란 변수가 아니라 선언해야 할 동작점이다. 두 비교군이 같은 프로필을 공유하기
때문이다. 다만 시도 시간을 크게 좌우한다. `max`처럼 긴 reasoning 출력을 만드는 설정은
`resources.workload_timeout_ms` 안에 과제를 끝내지 못할 수 있다. 사례 난이도에 맞는 수준을 고르고
timeout과 함께 보고한다.

프로젝트의 private `.env`에 계획의 `credential_environment_names`가 명시한 이름으로 키를 저장하고 권한을
`0600`으로 유지한다. 프로세스 환경의 명시적 키가 우선한다.
키를 JSON spec이나 argv에 넣지 않는다. 실행 시에만 선택된 키를 컨테이너로 전달한다.
runner 컨테이너는 그 키를 환경으로 받고 bridge 네트워크를 쓰므로, 평가받는 모델은 키를 읽어 다른
곳으로 보낼 수 있다. 누출 검사는 Goppi가 저장하는 출력만 본다. 저장할 출력에 키가 원문이나
[실행과 격리의 경계](https://github.com/ntts9990/goppi/blob/main/docs/EXECUTION_BOUNDARIES.ko.md#native와-docker의-신뢰-경계)가
적은 인코딩으로 보이면 그 출력을 남기기 전에 `CREDENTIAL_LEAK_DETECTED`로 멈춘다. 16자보다 짧은
값은 평범한 글과 구별해 찾을 수 없으므로, 그런 키는 모델을 부르기 전에 `PROVIDER_CREDENTIAL_TOO_SHORT`로
거부한다. provider가 발급한 키 전체를 쓴다.

하네스는 `harness/` 아래에 둔다. system prompt와 memory Markdown은 명시적인 prompt 파일로,
`skills/**/SKILL.md`는 명시적인 skill로 로드한다. tool·middleware·subagent는 `pi_resources.extension_entrypoints`에
Pi 호환 진입점을 지정한다. 이 컴포넌트의 나머지 파일은 진입점이 사용하는 읽기 전용 지원 자료이며
자동 실행하지 않는다. 표현할 수 없는 resource는 실행 전에 진단한다.

확장은 Pi 프로세스 안에서 돈다. Pi 1.8.0 CLI는 json 모드에서 `process.stdout.write`(와 이를 쓰는
`console.log`)를 stderr로 돌린다. 그러나 stdout을 물려받은 자식 프로세스나 fd 1에 직접 쓴 바이트는
막지 못하므로, 확장의 진단은 stderr로 쓰고 자식 프로세스에 stdout을 물려주지 않는다. 확장은 같은 프로세스에 있으므로 Pi의 이벤트
(답·사용량·단계)를 다시 쓰거나 위조할 수 있고, 위의 키와 네트워크도 가진다. 단계 한도, 사례·rollout
비용 한도, 기록된 사용량은 모두 그 이벤트에서 나온다. 확장이 키로 직접 부른 모델 호출은 거기에
나타나지 않는다. 하네스 자체를 묶는 것은 Pi 밖의 한도(Docker 시간·출력·CPU·메모리·PID)뿐이다.
goppi는 확장이 쓴 줄을 Pi가 쓴 줄과 가를 수 없다. 그래서 판독기가 거부한 스트림은 `infra` 결측이다.
결측이 된 단위의 영향을 묶는 것은 계획의 사례 결측률 한도와 held-out 단계의 결측 민감도(최악값 대입,
팔 사이 결측률 차이 한도)뿐이다. 평가기 공격 시험 묶음은 이를 본질적 한계로 기록한다.

Pi가 설정 디렉터리에 잠금·상태 파일을 쓰므로, 봉인된 비밀 없는 models/settings만 새 컨테이너 내부
scratch로 복사해 digest를 다시 확인한다. case별 출력 토큰 설정, retry 비활성화, turn 제한과
Docker 시간·출력·CPU·메모리·PID 제한을 적용한다. 앞의 셋은 Pi 안의 설정과 이벤트에 기대므로 같은
프로세스의 확장은 묶지 못한다(위 문단). 컨테이너는 모든 버전에서
`docker create --pull never`로 만든다. Docker의 기본값 `--pull missing`은 daemon에 없는 이미지를
CLI 설정의 레지스트리 자격증명으로 받아 오므로, 실행기가 확인한 이미지가 create 전에 지워지면
네트워크 연결과 자격증명 사용이 생긴다([Docker CLI 참조](https://docs.docker.com/reference/cli/docker/container/create/),
2026-11-15 확인). `never`이면 그런 create는 받지 않고 실패한다. 시도는 컨테이너와 출력 없이 v1·v2는
`transport_failed`, v3·v4는 `interrupted_before_start`로 기록되고, 정리 기록은 회수가 남긴다.
`--pull`은 Docker CLI 20.10에서 생겼다([20.10.0 릴리스 노트](https://docs.docker.com/engine/release-notes/20.10/)의
docker/cli#1498, 2026-11-15 확인). 그보다 오래된 CLI에서는 모든 create가 `unknown flag: --pull`로
실패하고 시도는 시작하지 않은 채 기록되며, 이 Docker 오류 문구는 기록에 남지 않는다. 시도가 매번
컨테이너 없이 끝나면 `docker version --format '{{.Client.Version}}'`로 CLI 버전부터 확인한다.
v1·v2에서 create가 분명한 daemon 거부 없이 실패하거나 컨테이너 ID를 돌려주지 않으면, Goppi는 예약된
이름을 inspect해 그 예약과 맞고 아직 시작하지 않은 컨테이너만 이어받는다. create는 다시 보내지 않고
이름만 몇 번 더 확인한다. 그래도 컨테이너를 찾지 못하면 daemon이 그 create를 받았는지 알 수 없으므로 receipt를 쓰지 않고
`DOCKER_UNAVAILABLE`(detail `DOCKER_CREATE_UNRESOLVED`, 재시도 가능)로 답한다. 같은 시도는 새로 만들지 않고
회수가 예약된 이름을 다시 확인한다. 로컬 Docker cycle의 runner·verifier 시도가 지나는 paired 실행 경계는
이 상태를 arm의 부분 중단으로 봉인하지 않고 `EXECUTION_RECOVERY_REQUIRED`로 멈춘다. 이때는 `.goppi`
저널과 예약된 Docker 이름을 보존하고, 그 시도가 정리되기 전에는 새 alias를 시작하지 않는다. final 평가가
아니면 같은 alias를 다시 실행해 회수한다. final 평가는 시도를 회수하지 않으므로 다시 실행하면 거부되고,
예약된 이름과 저널을 직접 확인해야 한다.
시도 하나는 Docker가 보고하는 컨테이너 `start` 사건부터 `resources.workload_timeout_ms`
동안 실행된다. Docker의
start CLI는 시작과 종료 시점을 알려 주지 않으므로, 실행기는 컨테이너 생성 시각부터 그 컨테이너의 사건을
구독하고(`docker events --since`) 한도를 직접 집행하고 판정한다. Docker가 `create`
사건을 `resources.docker_cli_timeout_ms`(C) 안에 재생해 준 뒤에만 시작을 보내고,
`start` 사건이 오면 작업 한도를 자기 단조 시계로 세며, `die` 사건이 오면 한도를 해제한다. 실행은
한도가 `die` 사건과 호출자·출력 소비자의 중단보다 먼저 울렸을 때만 `timeout`이다. 그래서
`timeout`은 사건 전달에 드는 몇 ms만큼 작업 한도보다 짧을 수 있다. Docker Desktop 실측
120회에서 `start` 사건은 작업의 첫 출력 뒤 중앙값 2.2ms, 최대 18.3ms에 도착했고 먼저 온 적은
없었다. 한도가 멈춘 실행은 이 지연과 kill만큼 한도를 넘어 실행될 수 있다. kill이 성공하면 최대 C이고,
실패하면 아래 끝 관측 절차의 상한을 따른다. 시작을 기다리는 시간은 C와
`resources.workload_timeout_ms` 중 큰 값이다. Docker Desktop이 바인드 마운트
컨테이너의 시작을 붙잡는 시간은 작업 한도가 아니라 이 시작 대기에 들어간다. 그 보류는 측정 120회에서 최대
4.2초, 이전 측정에서 6.85초와 7.9초, 설치본 e2e에서 30.10초였고, 50.8초 붙잡힌 다른 시작
뒤에서 17.1초를 기다린 일도 있었다. 그래서 바인드 마운트를 쓰는 실제 Docker 시험은 C를 이 꼬리에
여유를 더한 값으로 잡는다(`tests/integration/real-docker-limits.ts`). 시작
사건이 시간 안에 오지 않거나 감시자가 사건 전에 끝나면 실행을 바로 멈춘다. Docker가 시작하지 않았다는
증명(시작을 보내지 않았거나, 감시자가 시작 없이 제거를 봤거나, Docker가 시작 실패를 보고함)이 있을 때만
`start_failed`이고, 그 밖에는 시작했을 수 있는 작업이 한도를 받지 못했으므로
`transport_failed`다. 시작 의도 기록 `20`은 생성 뒤의 inspect(v3·v4는 마운트
검사까지)와 사건 구독 확인 뒤, start 직전에 쓴다. 만든 컨테이너는 Docker가 여전히 이 시도의
것(이름·이미지·라벨)이고 아직 시작하지 않았다고 보고할 때만 시작한다. Docker가 다른 것이나 이미 시작된
것으로 보고하면 시작하지 않는다. v1·v2는 `CONTAINER_IDENTITY_MISMATCH`(재시도 없음)로
답하고, 이 시도의 컨테이너가 실행 중이면 kill해 회수에 맡긴다. Docker가 이미 시작 시각을
보고한 v1 시도의 회수는 결과를 알 수 없는 `outcome_unknown_after_start`로 기록한다. receipt에는
관측한 시작 시각을 남기고 출력은 이용할 수 없다고 기록한다. Goppi는 이 시도에 start·events 호출이나
시작 의도 기록 `20`을 보내지 않는다. v3·v4는 마운트
검사가 `MOUNT_POLICY_MISMATCH`(재시도 없음)로 답한다. v4에서 이 시도의 컨테이너가
이미 실행됐다는 Docker 증거가 있으면 끝과 제거를 확인한 뒤 출력 불가·관측 시작 시각과 함께
`outcome_unknown_after_start`로 기록한다. 새 v4 시도 profile
`task_world_attempt_run_observation.v2`는 실행 관측 기록 `22`도 남기고,
새 검교정 profile `task_world_calibration_pre_mount_closure.v1`은 `22` 없이 남긴다.
첫 공개 후보 writer는 새 v4 예약을 처음부터 bound-v2의 위 profile로 봉인한다.
예전 저널의 profile은 제자리에서 바꾸지 않으며, 시작 전 마운트 검사가 없는 예전 저널에서
Docker의 시작 증거가 발견되면 끝을 확인하고도 terminal 영수증은 게시하지 않는다.
격리 검교정이 이 historical 거부를 관측하면 해당 control의 기존 `40`–`46` 파일 칸에
`repair_required`를 봉인한다. 이후 읽기와 과제 화면은 `repair_evidence`를 안내하며,
이 기록은 판정이나 Docker 영수증이 아니다. 끝 확인 뒤 기록 전 중단된 경우에는 다시
회수할 때까지 잠시 `retry_calibration`일 수 있으므로 예전 프로세스의 저널 접근을 차단해야 한다.
시작하지 않았다는 완전한 증거가 있을 때만
`interrupted_before_start`이며, 끝을 확인할 수 없으면 결론을 기록하지 않는다. 형식이 깨진 답은 모든 버전에서
`CONTAINER_IDENTITY_MISMATCH`이고, inspect가 실패하거나 컨테이너가 없는 v1·v2
실행은 시작을 보내지 않고 `start_failed`로 기록된다. 감시자가 생성 이벤트를 보내기 전에 끝나거나 C 안에
보내지 않아도 같다. Docker가 시작했다고 보고하지 않아 `start_failed`로 끝나는 v1·v2 시도는 종료 기록 앞에
`27-unstarted-cause.json`(`goppi.docker_unstarted_cause.v1`)을 남긴다. 시작했을 수 있어
`transport_failed`로 끝나는 시도에는 남기지 않는다. 이 기록은 멈춘 단계(`look`,
`event_watch`, `attached_start`)와 이유, 그리고 코드만 담는다: 감시자가 시작 전에 보고한 이벤트,
실패한 Docker CLI 호출의 끝(`cli_end`)과 종료 코드, inspect의 unavailable 코드나 실행 실패 코드.
Docker의 stderr나 메시지 원문은 남기지 않는다. 이 기록은 시도를 설명할 뿐이므로 쓰지 못해도 관측한
종료와 영수증은 그대로 기록되고 판정도 바뀌지 않는다. 그때는 같은 단계·이유와 쓰기 실패 코드를
`28-unstarted-cause-unrecorded.json`(`goppi.docker_unstarted_cause_unrecorded.v1`)에 따로 남기며, 이것도
쓰지 못하면 표시 없이 종료만 기록한다. attach 시작 호출 하나는 이
대기와 작업 한도의 합을 넘지 않으며, 그 뒤 컨테이너를 멈추는 Docker 호출은 각각 최대 C가
걸린다. 감시자는 Docker 시각의 `--until`(컨테이너 생성 시각에 시작 대기, 작업 한도, 그 앞뒤
Docker 호출들의 C, 아래의 늦은 OOM 보고 대기 2초를 더한 값)에 스스로 끝나므로, 실행기가 죽어 남은
감시자도 그 뒤까지 살지 않는다.
결론은 컨테이너가 멈춘 것을 관측했거나 Docker가 제거를 확인한 뒤에만 기록한다. attach가 스스로 끝나지
않았으면 먼저 kill하고, inspect에서 아직 실행 중이면(attach가 끝난 뒤 Docker가 늦게 처리한
시작 등) 한 번 kill하며, 그래도 실행 중이거나 inspect할 수 없으면
`docker rm --force`로 제거한 뒤 다시 본다. 그래서 끝을 관측한 시도 하나의 지출 창은 시작
대기 + 작업 한도 + 논리 Docker 호출의 상한까지다. 새 결속 시도에서 논리 호출 하나는 Engine ID
사전 확인, 실제 호출, 사후 확인을 각각 C 안에 수행하므로 최대 3C로 센다. 예를 들어
kill·inspect·kill·inspect·제거 실패·inspect 여섯 호출은 최대 18C다. 끝을
관측하지 못하면 결론 없이 `DOCKER_UNAVAILABLE`(detail
`WORKLOAD_END_UNCONFIRMED`)로 답하고 마지막으로 한 번 더 kill한 뒤 컨테이너를 회수에
맡긴다. 그 kill마저 실패한 시도와 실행기가 사라진 시도의 지출은 회수 전까지 상한이 없다. 시작 대기 안에
시작되지 않은 컨테이너는 Docker가 이미 받은 시작을 늦게 처리할 수 있으므로 결론 전에 제거한다(moby는
제거가 시작된 컨테이너를 시작하지 않는다). start CLI를 죽여도 12번 중 5번은 8–1,084ms 뒤
시작했다(2026-11-14 측정). 이런 늦은 시작은 제거의 `destroy`보다 앞선 `start` 사건으로
남으므로, 감시자는 끝을 관측할 때까지 열어 둔다. 그래서 다음 inspect에서 보인 늦은 시작도, 마지막
inspect와 제거 사이에 Docker가 처리한 시작도 `start_failed`가 아니라
`transport_failed`로 기록된다. 이 receipt에는 Docker가 보고하지 않은 시작 시각이
없으므로, 시작 시각으로 시작한 실행을 세는 판독(로컬 A/A 보증)은 이를 시작하지 않은 실행으로 센다(보수적).
실행기가 보내지 않은 SIGKILL의 종료 상태 137(containerd는 신호로 끝난 프로세스를 128+신호 번호로
보고한다)로 끝난 프로세스는 Docker가 OOM 종료를 보고할 때만 `oom`이다. moby는 containerd의 OOM
사건을 종료 처리와 따로, 때로는 그 뒤에 처리할 때만 보고하고, 컨테이너가 이미 제거됐으면 버린다
(`daemon/monitor.go`). 그때 moby 24 이상은 `State.OOMKilled`를 정하고 `oom` 사건을 남기며, 23
이하는 종료 뒤에 처리한 사건이면 `oom` 사건만 남긴다. 그래서 v1–v4 실행기는 `oom` 사건도 구독하고,
이렇게 멈춘 컨테이너를 최대 2초 두어 그 컨테이너의 `oom` 사건을 보고로 받는다(사건이 오면 바로 끝낸다).
감시자가 없는 v5·v6 Pi 후보는 2초를 다 기다린다. 사건이 없으면 한 번 더 inspect해 같은 실행(시작
시각이 같음)의 `State.OOMKilled`만 더한 뒤 제거한다. 실행기는 컨테이너를 한 번만 시작하므로 그
컨테이너의 사건은 그 실행의 것이다. 그래도 설명되지 않은 강제 종료는 `completed`가 아니라
`killed_cause_unknown`이다. 원인은 Docker가 보고를 잃었거나 늦은 OOM 종료, 호스트의 다른 프로세스,
작업 자신의 종료 상태 137 가운데 무엇인지 모른다. 2초는 측정이 아니라 정한 상한이다. 137이 아닌 종료
상태로 끝난 프로세스는 기다리지 않으므로, 첫 inspect 뒤에 온 OOM 보고는 반영되지 않는다(알려진 한계).
2026-11-23 CI 45161293865 1차 시도의 AWS 러너(커널 7.0.0-1016-aws)에서는 실제 메모리 초과가
`completed`, 종료 코드 137, `oom_killed: false`로 기록됐다. 이 사유의 receipt도 Docker가 보고한
종료 코드와 출력을 그대로 담는다. 원인은 컨테이너를 돌리는 기계의 커널 로그(Linux는 `journalctl -k`나
`dmesg`)에서 OOM 종료를, 그리고 컨테이너를 멈춘 다른 클라이언트를 확인해 찾는다. 메모리가 더 필요한
작업은 `resources.memory_bytes`를 올린 새 run이 필요하다.
실행 사실을 저널에 따로 기록하는 일은 후속(E4a-1b)이다. 시작되지 않은 시도는 출력이 없는
`start_failed`로 기록되어 비용을 알 수 없으므로, 그 run은 이후 유료 시도를 시작하지 않는다.
새 시도는 자원을 만들기 전에 현재 Docker context 이름과 Engine ID를 하나의 `00-reserved.json`에
기록한다. 이후 이미지 조회, 컨테이너·볼륨 조회와 변경, readiness·logs·ledger 회수는 기록한 context로
실행하며 각 호출 전후 Engine ID가 같은지 확인한다. context가 다른 Engine으로 바뀌거나 ID를 확인할 수
없으면 `DOCKER_UNAVAILABLE`로 남기고, 그 응답으로 receipt나 cleanup·missing 기록을 새로 쓰지 않는다.
기록 전에 거부된 잘못된 요청과 pre-abort는 Docker journal namespace도 만들지 않는다. Engine 확인과
실제 Docker 동작 사이의 endpoint 교체를 여러 CLI 호출만으로 원자적으로 막을 수는 없으므로 로컬
Docker 설정과 daemon 운영자는 여전히 신뢰 경계다. 이 결속 전에 만든 역사 journal은 그대로 읽지만,
daemon 결속이 없는 미정착 시도를 Docker로 자동 정착하거나 다른 daemon에 입양하지 않는다. 호스트 이름이 바뀐 뒤
시작한 프로세스는 이전 이름으로 기록된 시도를 다른 호스트의 것으로 보고 읽기만 한다. Pi의 token 설정은
요청당 제한이며, 보고된 비용은 Pi의 추정치다. 적절한 case budget과 proposal의
전체 `max_runs` / `max_cost_usd`를 사전에 지정한다. 이 값은 독립적인 공급자 청구 상한을 보증하지
않는다.

고정 bootstrap은 승인된 UTF-8 instruction의 끝 공백과 줄바꿈을
보존해 전달한다. literal NUL이 든 instruction은 승인·실행 전에 거부한다. Pi positional transport는 `@`로 시작하는
instruction과 131071 UTF-8 byte를 넘는 instruction을 실행 전에 거부한다. `@`는 Pi의 파일 인자 문법이며
이 제한은 작업 내용을 다른 입력으로 바꾸지 않기 위한 것이다. 종료 코드가 0이어도 최종
`stopReason:error`는 인프라 실패로 기록하며 성공이나 비용 0으로 바꾸지 않는다.

v5·v6 Pi pod의 `docker create`가 컨테이너 ID 없이 끝나고 그 이름으로도 소유한 컨테이너가 없으면,
실행기는 `DOCKER_UNAVAILABLE`이나 `RESOURCE_OWNERSHIP_MISMATCH`에 거부 분류를 detail로 붙인다:
`<역할>_CREATE_<분류>`. 역할은 `GATEWAY`, `RELAY`, `CANDIDATE`이고, 분류는 daemon 응답에서 고른
닫힌 값(`BIND_SOURCE_MISSING`, `IMAGE_MISSING`, `NAME_CONFLICT`, `NETWORK_MISSING`,
`VOLUME_MISSING`, `DAEMON_UNREACHABLE`, `PERMISSION_DENIED`, `RESOURCES_EXHAUSTED`,
`REQUEST_INVALID`)이나 CLI가 끝난 방식(`TIMEOUT`, `ABORTED`, `OUTPUT_LIMIT`, `CLI_UNAVAILABLE`, `DAEMON_CHANGED`,
`OUTPUT_INVALID`)이다. 어느 것에도 맞지 않는 거부는 `REFUSED`다. daemon 메시지 원문은 경로, 이미지
참조, 컨테이너 이름을 담을 수 있어 남기지 않는다. 이 detail은 시도 결과의 `executor_detail`로
나온다. 시작 전 거부라 receipt는 그대로 `interrupted_before_start`다. v5 pod가 결론을 아직 마치지
못해 재시도 가능한 답을 낼 때는 전처럼 거부 코드를 detail로 남긴다.

## 재실행과 복구

- 같은 `--run demo-1`과 같은 실행 입력은 저장된 결과를 재사용한다. 새 실제 실행은 `--run demo-2`처럼
  새 이름으로 요청한다.
- draft·proposal·plan alias는 편의상 최신 봉인 artifact를 가리킬 수 있다. **run alias는 고정**되어 있다.
  같은 run 이름으로 모델·정책·하네스·이미지가 달라진 실행을 요청하면 충돌한다.
- `report`, `measure`, `gate`는 인증된 저장 결과만 읽는다. Docker나 모델 키가 없어도 결과를 조회한다.
- 한 run alias는 한 goppi 프로세스만 실행한다. 이 호스트의 다른 goppi 프로세스가 같은 alias를 아직
  실행 중이면 cycle은 준비·예약·시도를 시작하기 전에 `LOCAL_EVALUATION_ALREADY_RUNNING`으로 거부한다.
  그 프로세스가 끝난 뒤 같은 명령을 다시 실행한다. 새 alias로 시작하면 평가를 다시 돌리고 다시 비용을
  쓴다. 다른 호스트에 기록된 claim과 강제 종료 뒤의 이어받기는
  [운영 안내서](OPERATIONS_RUNBOOK.md#one-goppi-process-per-alias)에 있다.
- 중단된 실행은 같은 명령으로 복구한다. 이미 시작된 모호한 시도를 자동으로 다시 돌리지 않는다.
  단, 미완료 Pi 실행에서 runner 시도 상태는 남았는데 대응하는 인증 관측이 없으면 과거 사용량을
  복원할 수 없어 같은 alias의 새 유료 시도 전에 거부한다. 빈 시도 디렉터리만 남은 경우는
  시작된 시도의 근거로 세지 않는다. 원래 `.goppi/` 자료와 키를 보존하고 과거 비용을 조사한다.
  시도 기록이 저장된 runner 시도는 다시 실행하지 않고 저장된 기록으로 그 단위를 정한다. 다시 실행하면
  저장된 receipt를 재현할 수 없어 저장소가 `LOCAL_OBSERVATION_CONFLICT`로 거부하기 때문이다. 전송 실패로
  기록된 시도는 그대로 전송 실패(`infra` 결측)이고, 정상 종료했던 시도는 답이 저장되지 않으므로 다시
  채점할 수 없어 `infra` 결측이 된다. 즉 **재개는 실행을 끝까지 봉인하지만, 중단 전에 완료된 그 단계의
  단위는 결측으로 잃는다**. 잃는 몫은 결과에 따라 다르다. 저장된 timeout·출력 한도는 채점된 `false`로
  남고, 완료된 시도(통과든 실패든)와 단계 한도·비용 초과 중단은 결측이 되므로 재개된 단위는 중립적인
  표본이 아니다. 각 단계에서 두 arm은 사례마다 번갈아 돌며([실행 순서와 그 한계](#실행-순서와-그-한계))
  모든 runner가 끝난 뒤에 verifier가 돌므로, 도중에 충돌하면 이미 완료된 세션들이 이렇게 다시 기록된다. 그런 단위는 run 결과에
  `resume_replays`로 봉인되고 run view의 limitation과 요약 표 결측 절이 그 수를 적는다. 중단된 단계에
  완료된 단위가 몇 개 이상이었다면 재개하지 말고 새 run alias로 다시 돌린다. 재개는 시도 수·비용·전송 실패 총수·이미 쓴 대기 시간(도중에 끊긴 대기
  포함)을 저장된 기록에서 다시 세고, 연속 전송 실패 수는 저장된 시도를 처음 실행된 순서대로 지나가며
  다시 쌓는다. 진행 중이던 대기는 이어받지 않는다 — 운영자가 이미 개입했고, 링크가 아직 죽어 있으면 첫 새
  시도가 다시 실패하고 기다린다.
  단계가 일찍 멈추면(비용 미확인, rollout 예산 소진, 전송 실패 한도, runner 사용 불가 등) 그 단계에서
  이미 끝난 세션은 채점된다. 이 채점은 로컬 verifier만 실행하고 새 세션을 시작하지 않는다. 단계는 전과
  같이 닫히고 실행 분류와 종료 코드는 바뀌지 않는다. 채점된 세션이 있거나 채점이 도중에 끝났으면 결과의 선택 필드
  `stopped_stage_grades`에 세션별 행이 봉인되고, run view의 `stopped_stage`가 멈춘 이유, 다음에 할 일,
  arm별 수를 보여 준다. 모든 계획이 arm 순서를 봉인(`arm_schedule`)해 두 arm이 번갈아 돌므로, 멈춤이
  발생하면 두 arm 모두 끝나지 않은 채로 수가 채워질 수 있다. 비교가
  아니며 gate·측정·report 판정은 이 필드를 읽지 않는다. `goppi run export-paired`도 내보내지 않는다.
  예외가 있다. Docker isolated JSON 채점에서는 arm을 통째로 채점하고 감사하므로, 멈춘 arm의 끝난 세션은
  채점하지 않는다. 이때 행에는 이미 끝난 arm의 판정과 멈춘 arm에서 스스로 실패한 세션만 남는다.
  goppi는 채점을 시작하기 전에 멈춘 단계를 디스크에서 먼저 닫는다. 채점 중에 취소 신호가 오거나, verifier가
  오류를 내거나, verifier 프로세스를 잃으면 채점만 끝난다. 결과는 그때까지의 판정과 이유
  (`grading_ended_by`)를 담아 봉인되고, 판정을 받지 못한 세션은 `missing`으로 센다. 신호로 끝난 명령의
  종료 코드는 결과가 봉인돼도 130이나 143이다. 자격증명 유출이 발견되면 결과 없이 끝난다.
  행은 결과를 봉인할 때까지 메모리에만 있다. 그 사이에 프로세스가 강제로 종료되면 같은 alias로 다시 부른
  명령은 새 세션을 시작하지 않고, 이 필드 없이 멈춘 결과를 봉인한다. 0.0.6 이하는 이 필드가 있는 결과를
  거부한다. `run show`와 `run list`에는 `run_result_invalid`가, `gate`와 `cycle`에는
  `LOCAL_COMMAND_INPUT_INVALID`가 나온다. 기록이 망가진 것이 아니다. 그 기록은 0.0.7부터 읽는다.
  원문 출력은 저장하지 않으므로, 출력이 사라진 경우 누락이나 불완전 상태가 남을 수 있다.
  이미 인증된 사용량은 유지한다. 유료 시도의 사용량을 확인할 수 없으면 후속 유료 호출을 중단하고
  불완전 상태로 보고하며, 이를 관측된 예산 초과나 비용 0으로 바꾸지 않는다.
- 답을 내지 못하고 끝난 시도는 무엇이 끝냈든 `message_end`까지 도달한
  assistant 메시지의 사용량 합을 그 시도의 비용으로 기록한다. 이 값은 **하한**이다. 종료 시점에 전송
  중이던 메시지는 `message_end`를 남기지 않아 통째로 빠진다. 빠진 몫은 그 메시지 하나의 청구 사용량
  전체, 즉 input token과 cache read·write에 더해 최대 `max_tokens`만큼의 output이며 output만이 아니다.
  실행 전체로 보면 중단된 시도마다 그만큼씩, 최대 `max_runner_attempts`개의 전송 중 메시지만큼 적게
  잡힌다. 비용이 기록되어도 그 시도를 성공으로 바꾸지 않는다. 다만 어느 칸에 세는지는 끝난 방식에
  따라 다르다. workload timeout과 turn 한도는 `endpoint_failures.by_reason.agent_timeout`·`agent_budget`
  으로 세고, 컨테이너가 스스로 0으로 끝나고 스트림도 끝까지 읽혔는데 마지막 assistant 메시지에 텍스트가
  없으면 `agent_answer`(`no_answer`)로 센다. 이때 그 메시지는 `stop`이나 `length`로 끝나고 출력 토큰을
  보고해야 한다(Pi는 reasoning 토큰을 출력에 포함한다). 출력이 0인 빈 메시지는 모델 턴이 있었다는
  근거가 아니므로 `infra`로 남는다. 같은 조건에서 마지막 텍스트가 답안 한도(1,048,576 byte)를 넘으면
  `agent_answer`(`answer_byte_limit`)로 센다. 그 밖의 실패는 `missing.by_reason.infra`로 센다. 읽을 수 없는
  스트림과 스스로 끝나지 않은 컨테이너는 기존 처분을 그대로 받는다(timeout → `agent_timeout`, 출력
  한도·단계 한도 중단 → `agent_budget`, 그 밖에는 `infra`). 여기서 workload timeout은 Docker의 `start`
  사건으로 시작한 한도가 `die` 사건보다 먼저 울려 실행을 멈춘 경우다. 시작 대기 안에 그 사건이 없어 멈춘
  시도는 Docker가 시작하지 않았다는 증명이 있으면 `start_failed`, 없으면 `transport_failed`로 기록되어 둘 다
  `infra`로 센다.

  verifier 요청을 만들기 전에 크기도 확인한다. 이스케이프된 답이 요청을 verifier 입력 한도
  (1,048,576 byte)보다 크게 만들고 빈 답으로는 한도 안에 들면, 답이 너무 큰 것이므로 verifier를 실행하지
  않고 `agent_answer`(`answer_byte_limit`)로 센다. 두 arm의 variant id 중 긴 쪽으로 요청 크기를 재므로
  이 경계는 두 arm에서 같은 byte다. 빈 답으로도 한도를 넘으면 그 사례는 어떤 답도 채점할
  수 없는 설정 결함이므로, 단위를 채점하거나 결측으로 넘기지 않고 `VERIFIER_CASE_INPUT_LIMIT`로 단계를
  멈춘다.

  청구 대상은 workload timeout과 turn 한도만이 아니다. 컨테이너가 정상 종료했는데 스트림 해석이
  실패한 경우도 같은 규칙을 받는다. 공급자 요청 하나가 실패하면 Pi는 마지막 턴에 `stopReason: "error"`인
  `message_end`를 남기고 `agent_end`까지 낸 뒤 컨테이너가 0으로 끝나므로, 컨테이너 수준에서는
  `completed`로 보이고 해석 단계에서만 `infra`로 드러난다. 이 경로에서는 정상 진행 뒤에도 사용량을
  알 수 없을 수 있다. 청구 여부는 끝난 방식이 아니라 완료된 메시지 유무로 정한다.

  이때 `stopReason`이 `error`나 `aborted`인 `message_end`는 완료된 메시지로 세지 않는다. 그 메시지의
  usage는 전부 0으로 오지만 공급자는 input과 부분 output을 청구하므로, 0을 관측값으로 받아들이면
  비용을 모르는 시도에 확신에 찬 0을 기록하게 된다. 그래서 그런 메시지는 합계에도 판단 근거에도
  넣지 않는다. 사용량을 인정할 만한 assistant 메시지가 하나도 없는 시도는 둘로 갈린다.

  마지막 assistant 메시지가 `stopReason: "error"`로 끝났고 완료된 메시지가 하나도 없으면 전송 단계
  실패(`agent_transport`)다. 공급자 요청 자체가 청구 가능한 응답에 닿지 못한 것이므로 비용은 미상이되
  하한이 0이다. 그래서 사용량 대신 "토큰 0·0 USD 하한, 사유 transport_error"를 공급자 오류의 종류와 HTTP
  상태 코드(`provider_error`), 완료 메시지 0개라는 사실과 함께 시도 기록에 남기고, 실행은 계속한다.
  공급자가 보낸 문구는 API key의 일부를 담을 수 있어 남기지 않는다. 0.0.5와 그 전 판이 만든 기록에는 그
  문구가 남아 있다. 공유하기 전에 볼 파일은
  [운영 안내서](OPERATIONS_RUNBOOK.md#provider-errors-in-stored-records)에 적었다.
  이런 시도는 사용량을 보고하지 않으므로 run 합계는 그대로 하한으로 읽힌다. 컨테이너가 스스로 끝났다면
  종료 코드가 0이 아니어도 같은 판정을 받는다. 특정 Pi 버전의 종료 코드를 계약으로 가정하지 않는다.
  timeout·출력 한도·제어기 중단처럼 런타임이 멈춘 컨테이너는 그 멈춤이 오류 문구의 설명이므로 이 판정을
  받지 않고 기존 경로를 탄다.

  이 단위는 endpoint 실패가 아니라 **`missing.by_reason.infra`**로 센다. timeout·turn 한도는 시험 대상
  에이전트가 느리거나 비쌌다는 뜻이라 그 arm의 `false`가 맞지만, 끊긴 링크는 환경이 원인이다. 세션은
  하나씩 차례로 실행되므로 끊긴 시각은 그때 돌던 세션의 arm과 겹친다. 봉인된 순서에서도 짧은 장애는 한
  arm만 맞을 수 있다. 이를 `false`로 채점하면 네트워크가
  비교에 표를 던진다. 결측이므로 complete-case 추론에서 빠지고 기존 missingness sensitivity와
  `maximum_case_drop_rate`가 다루며, 어느 arm에도 채점되지 않는다. 요약 표의 결측 절은 `infra` 결측 중
  몇 건이 전송 실패였는지 시도 기록의 `unknown_cost`에서 세어 따로 적는다. 이 규칙은 전송 실패만
  다룬다. 공급자가 느려서 생긴 timeout은 그때 실행되던 arm의 `false`로 남는다
  ([실행 순서와 그 한계](#실행-순서와-그-한계)).

  그다음 시도를 바로 시작하지 않고 엔드포인트가 다시 응답하기를 기다린다. probe는 호스트 프로세스에서
  계획에 명시한 endpoint의 host:port로 TCP 연결만 열어보는 것이고 요청 본문도 자격증명도 보내지 않는다. 즉시 한 번,
  실패하면 15·30·60·120·300초로 물러나며 마지막 간격을 반복한다. 불안정한 휴대폰 핫스팟 같은 링크는
  몇 분씩 끊길 수 있고, 링크가 없으면 새 시도가 즉시 죽을 수 있다. 기다리지 않고 실패를 세면 네트워크가
  스스로 복구할 끊김에 run이 끝난다. 대기에는 예산 두 개가 걸린다.

  - **끊김 1회 예산** `runner.transport_wait_seconds`(생략 시 1800). probe가 성공하면 다시 가득 찬다.
    그래서 스무 번 끊기는 링크도 run을 끝내지 않고, 한 번의 끊김이 이 예산을 다 쓰도록 돌아오지 않을
    때만 실행을 `partial`로 닫는다. 0은 "한 번만 probe하고 포기"다.
  - **run 전체 상한** `runner.transport_wait_total_seconds`(생략 시 14400, 4시간). 다시 차지 않는다.
    끊겼다 한 시도만큼 살아나기를 반복하는 링크는 끊김 1회 예산만으로는 시도마다 30분을 더할 수 있으므로,
    모든 대기의 벽시계 합이 이 상한에 닿으면 실행을 닫는다. 각 대기는 두 예산 중 작은 쪽을 받는다.

  예산은 잠든 시간의 합이 아니라 벽시계 마감이다. 캡티브 포털처럼 연결이 timeout(10초)까지 매달리는
  probe도 예산을 쓰므로 sleep이 그만큼 줄고, 마감을 넘길 수 있는 것은 마지막 probe 하나(최대 그 timeout)
  뿐이다. 대기는 probe마다 같은 attempt 파일을 덮어써 저장하므로 대기 도중 충돌하거나 취소되어도 그때까지의
  probe가 `waiting` 상태로 남는다. 시작·probe·종료는 진행 채널(`transport_wait` 이벤트)로도 나가므로
  운영자는 대기가 쌓이는 것을 실행 중에 본다. 대기는 시작 시각·probe 하나하나·벽시계 소요·복귀 여부까지
  run 결과에 봉인되어 요약 표의 "연결 대기" 절에 나오고, 봉인 시 모든 대기가 전송 실패로 기록된 시도를
  한 번씩만 가리키는지 확인한다(대기 기록이 가리키는 시도 기록이 지워졌거나 대기가 덧붙었으면 거부).
  봉인 전에 대기 파일 하나를 지우는 것은 잡지 못한다 — 마지막 시도나 정지 직전의 실패처럼 대기 없이
  끝나는 전송 실패가 정상적으로 있기 때문이다.

  기다림이 답하지 못하는 경우와 기다림이 가리는 비용은 두 계수가 맡는다. 두 멈춤은 limitation 문구가
  서로, 그리고 대기 소진·run 전체 상한 멈춤과 다르다.

  - `runner.max_consecutive_transport_failures`(생략 시 3): 링크는 살아 있는데 요청만 계속 실패하는
    상태(TLS 거부, 공급자 오류, 443을 받아주는 캡티브 포털)에서는 probe가 즉시 성공해 대기가 0초로 끝나므로
    예산이 보호하지 못한다. 이만큼 연속 실패하면 닫는다. 공급자에 도달한 시도가 나오면 0으로 돌아간다.
  - `runner.max_transport_failures`(생략 시 8): 성공과 실패가 번갈아 나오는 링크는 연속 카운터에 걸리지
    않지만, 전송 실패 하나하나가 실제 청구가 보고되지 않았을 수 있는 시도다(요청이 청구된 뒤 스트림만
    끊길 수 있다). 그래서 run 전체의 전송 실패 수를 따로 세고 이 수에 닿으면 닫는다. 이 수는 초기화되지
    않는다. 보고되는 비용 합계는 계속 하한이며, 최악 비용을 가정해 청구하지는 않는다.

  대기는 이미 멈추기로 된 실행 앞에서는 하지 않는다. 시도 수·비용 예산이 다 찼거나, 비용 미상이거나,
  위 두 계수에 닿았으면 새 시도가 거부될 것이므로 잠들지 않고 곧바로 그 사유로 닫는다.

  기다림이 보호하는 것은 남은 run이지 끊긴 그 단위가 아니다. runner attempt id는 run·단계·arm·사례에서
  결정되므로 같은 단위를 다시 시도하면 같은 id가 되고, 현재 설계에는 쓸 수 있는 단위별 재시도가 없다
  (`exhausted_retries`는 disposition 어휘에만 있고 로컬 Docker 경로에서 생성되지 않는다). 그 단위는
  `infra` 결측으로 남는다. 핫스팟이 끊기면 벽시계 시간과 그 단위 하나를 잃을 뿐, 조용한 0은 아니다.

  계획에 토큰 가격이 적혀 있고 하네스에 Pi 확장(`pi_resources.extension_entrypoints`)이 없는 Pi 실행에서,
  첫 번째 요청이 열린 채 시간 제한(`timeout`)에 닿으면 goppi는 Pi가 요청 전에 온전히 출력한 메시지의
  UTF-8 바이트 수 × 가장 비싼 입력 단가 + `max_tokens` × 출력 단가로 최대 비용(`unknown_cost.kind: "open_request"`,
  `at_most`)을 계산한다. 이 값은 보고된 비용 합계에 더하지 않고 따로 세며, `보고된 비용 + 계산한 최대 비용 합 +
  다음 세션의 max_cost_usd`가 승인된 예산 안에 들 때만(정확히 같아도 허용) 다음 세션을 시작한다. 예산을 넘으면
  `cost_unknown`으로 닫는다. 같은 run alias로 재개할 때도 저장된 `open_request`의 `at_most`를 다시 읽어 예산에
  반영한다. 이 방법에는 두 가지 한계가 있다. 뒤의 세션이 자기 사례의 `max_cost_usd`를 넘게 쓰면 전체 비용이
  예산을 넘을 수 있고, goppi는 공급자가 `max_tokens`를 지키며 보이지 않는 입력을 크게 더하지 않는다고 본다.

  Claude Code(모든 경우), 계획에 가격이 없는 Pi(OpenRouter), Pi 확장이 있는 하네스, 첫 요청에 이미지 등 텍스트 외
  콘텐츠가 포함된 경우, 출력 크기 한도(`output_limit`),
  스트림이 아예 없거나 끊겨 해석되지 않는 시도는 최대 비용을 계산할 수 없으므로 기존대로 곧바로 후속 유료 호출을
  중단하고 실행을 `cost_unknown`으로 닫는다.
  사용량과 `open_request` 최대 비용이 모두 없는 시도가 저장된 실행을 같은 run alias로 복구하면(예: 프로세스
  강제 종료 뒤 복구된 영수증), 그 시도는 비용 미상으로 읽혀 첫 새 유료 시도 앞에서 실행이
  불완전 상태로 닫힌다. 그런 실행은 새 run alias로 다시 돌린다.
- `.goppi/local-integrity/`는 로컬 결과 인증용 키와 식별자를 보관한다. 모델 키와 별개다. 키를 잃으면
  기존 결과에 맞춰 새 키를 만들지 않는다. 결과를 보존할 때 해당 private 디렉터리도 함께 백업한다.

## 격리와 보장 범위

하네스 snapshot 하나만 `/goppi/harness`에 읽기 전용으로 제공하고, `/work`와 scratch는 제한된 tmpfs를 쓴다.
UID 65532, read-only root, capability 제거, no-new-privileges를 적용한다. verifier는 별도 컨테이너에서
network none으로 실행하며 모델 키·하네스 mount·프로젝트·Docker socket을 받지 않는다.

호스트, 운영자와 Docker daemon을 신뢰하는 로컬 실행 모델이다. 선택된 모델 키는 Pi workload에
제공되며 bridge network는 도메인별 egress 제한이 아니다. 독립 원격 인증이나 악의적인 호스트에 대한
실행 바이트 증명은 제공하지 않는다. private verifier body와 원문 답변은 public receipt·보고서에 저장하지 않는다.

현재 보장 범위는 이 문서의 격리·비용·복구 제한과 [지원 범위](SUPPORT_MATRIX.md)에 적힌 플랫폼
계약으로 제한된다.
