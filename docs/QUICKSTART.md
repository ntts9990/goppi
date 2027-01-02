# 첫 실행: 하네스 변경을 비교하고 결과 읽기

Goppi는 실제 실패를 찾거나 하네스 변경 전후를 같은 조건에서 실행하고, 사람이 검토할 근거를
모으는 도구입니다. 실제 사용에는 **버전 관리되는 평가셋과 독립 검증기**가 필요합니다.
이 안내에서는 그런 자산을 준비하기 전에 합성 산술 예제로 실행 흐름과 보고서 읽는 법을 익힙니다.
예제가 실제 Pi 모델을 개선하거나 모델 성능을 검증하는 것은 아닙니다.

목적에 따라 다음 경로를 선택하세요.

| 하고 싶은 일 | 시작 경로 | 만들어지는 근거 |
| --- | --- | --- |
| 설치와 저장 흐름을 비용 없이 확인 | 아래 `goppi try --human` | 합성 paired 결과. 실제 성능 근거가 아님 |
| 후보를 만들기 전에 실제 실패를 찾기 | [첫 실제 평가](FIRST_OWN_EVALUATION.md)의 baseline-first 경로 | 승인된 explore 기준선 관측. 후보 효과가 아님 |
| 이미 있는 하네스 변경을 검증 | [native paired 평가](LOCAL_NATIVE_EVALUATION.md) | 기준선·후보의 같은 조건 비교와 결측 |
| 다른 AI 에이전트나 분석기에 결과 전달 | `goppi run export-baseline` | 승인 범위가 결속된 consumer-neutral 기준선 export |

Pi 1.8.0은 명시한 OpenAI 호환 엔드포인트로 새 paired cycle과 기준선을 실행합니다.
Claude Code로도 native 기준선과 paired 실행을 할 수 있습니다. Claude 경로에는 Goppi가 시험한
[Claude Code 버전](SUPPORT_MATRIX.md#claude-code-versions)과 API 키가 필요합니다.
`claude.ai` 로그인은 아직 지원하지 않습니다.
구 Claude preview의 기준 실행 기록은 읽을 수 있습니다. 구 preview의 새 호출은 거부합니다.
`0.0.x` 버전은 과거 버전과의 호환성을 유지하지 않습니다. [버전과 호환성](../README.ko.md#버전과-호환성)을 참고하세요.
CLI와 MCP를 사용하는 다른 AI 클라이언트는 저장 근거를 읽을 수 있지만, 그 사실만으로 해당
클라이언트가 평가 runner로 검증된 것은 아닙니다.

## 가장 빠른 시작: goppi try

npm에 게시된 `@ntts9990/goppi` `0.0.7`을 설치하고 합성 예제를 실행합니다. Node.js 24.x 또는
26.15.1 이상의 26.x가 필요하며, 모델 키는 필요하지 않습니다. 설치할 Node.js 조건은 아래 [준비물](#사용할-패키지와-준비물)을
확인하세요.

```sh
npm install -g @ntts9990/goppi@0.0.7
goppi try --human
```

`goppi try`는 합성 비교(`measurement_policy.v3`) 실행, v4 내보내기, 설치된 `eosa check-result` 검사까지 한 명령으로 수행하고, 결론 한 줄·까닭·다음 행동과 저장된 `eosa` JSON 파일 경로(`.goppi/eosa-checks/try-1.json`)를 보여 줍니다. `eosa`가 없으면 `eosa not checked`와 설치 안내를 표시하고, 앞 두 자리 버전이 다르면 검사하지 않고 까닭과 실제로 찾은 `eosa` 경로를 알립니다. `goppi gate`는 `eosa` 미설치·버전 불일치·검사 실패·거부·불일치에서 모두 종료 코드 3으로 거부하며, 양측이 일치하고 `human_review_required`일 때만 종료 코드 4를 반환합니다(병합 권한은 발급하지 않음). 전체 보고서는 완료 후 출력된 `goppi report` 명령으로 확인합니다. 기존 자기 개선 관문 예제(`measurement_policy.v2`)는 `--scenario policy-better`로 실행할 수 있습니다.

- 현재 디렉터리 아래의 새 `goppi-try/`에서 합성 예제를 만들고 실행합니다. 기존 파일과 심볼릭 링크는 거부합니다. `--dir`, `--scenario`, `--run`으로 대상과 실행 이름을 바꿀 수 있습니다.
- Node 24.x 또는 26.15.1 이상의 26.x의 native 프로세스로 실행하며 모델 API 키 없이 사용할 수 있습니다. 이 예제에는 Pi가 필요하지 않습니다.
- 방금 만든 합성 예제에 한해 기계적으로 승인합니다. 사람의 누출 검토나 실제 모델 개선 근거가 아닙니다. 템플릿을 변경하면 `EXAMPLE_TEMPLATE_CHANGED`로 거부합니다. 실제 평가셋은 아래 3단계에서 직접 검토하고 승인하세요.
- 완료된 같은 alias는 저장 결과를 재사용합니다. 중단되거나 누락된 결과를 성공으로 채우지 않습니다. 새 실행은 `goppi try --run try-2 --human`을 사용합니다.
- 실행 중 `SIGINT`/`SIGTERM`의 셸 종료 코드는 130/143입니다. 강제 종료 후에는 기록을 검증하고 모호한 시도를 다시 실행하지 않습니다. 임시 파일·잠금 오류는 안내된 복구 경로를 따르세요.
- native는 사용자 권한의 호스트 파일·네트워크 접근을 허용합니다. 시간·출력 한도와 소유 프로세스 그룹 정리만 제공합니다. 메모리·CPU·PID·네트워크 격리가 필요하면 [Docker 경로](LOCAL_DOCKER_EVALUATION.md)를 선택합니다. 자세한 한계는 [native 실행 계약](LOCAL_NATIVE_EVALUATION.md)에 있습니다.
- native 프로세스는 프로젝트 밖에서 시작합니다. 그래도 절대 경로로 프로젝트를 열 수 있습니다. 그러면 비공개 평가 자료와 서명 키를 읽을 수 있습니다. [native 프로세스가 도는 곳](https://github.com/ntts9990/goppi/blob/main/docs/EXECUTION_BOUNDARIES.ko.md#native-프로세스가-도는-곳)을 확인하세요.
- `.goppi/` 폴더에는 서명 키와 숨긴 사례가 있습니다. Goppi는 `.goppi/.gitignore`를 만들어 이 폴더가 `git add .`에 들어가지 않게 합니다. 0.0.6 이하를 Git 저장소 안에서 쓴다면 첫 커밋 전에 `.gitignore`에 `.goppi/` 줄을 추가하세요.

에이전트가 `goppi try --json`을 호출하면 결과의 `next_command_working_directory`에서
`next_commands`를 실행하고, 절대경로 `documentation`을 열 수 있습니다. 후속 명령은
방금 실행한 Node 진입점을 사용하므로 소스 빌드에도 전역 `goppi` 설치가 필요하지 않습니다.
이 안내는 합성 결과 조회만을 위한 것이며 실제 평가나 모델 지출의 승인이 아닙니다.

소스 체크아웃에서는 Node 26의 **26.15.1 이상**(개발 기준은 `.nvmrc`의 26.15.1) 또는 Node 24의 **24.11.0 이상**과
pnpm **9.15.9**로 먼저 빌드하고, 설치한 `goppi` 대신 빌드한 진입점을 실행합니다.

```sh
git clone https://github.com/ntts9990/goppi.git
cd goppi
pnpm install --frozen-lockfile --ignore-scripts
pnpm run build
node dist/cli.mjs try --human
```

## 사용할 패키지와 준비물

이 안내는 npm에 게시된 `@ntts9990/goppi` **`0.0.7`**을 기준으로 합니다. 다른 버전을 설치했다면
그 패키지에 포함된 문서를 따르세요.

- macOS 또는 Linux, Node.js **24.x 또는 26.15.1 이상의 26.x**, npm. 0.0.6부터 26.15.1보다 낮은 26.x는 `NODE_VERSION_UNSUPPORTED`로 거부합니다. 26.15.1은 `JSON.parse()`의 CVE-2026-143945를 고친 버전입니다. 설치본은 Node 24의 **24.20.0**과 하한 **24.0.0**에서 확인했습니다. 26.14.0에서 확인한 기록은 하한을 올리기 전의 것이며 지금은 지원하지 않습니다. WSL2는 아직 검증하지 않은 호환 경로이며 native Windows는 지원하지 않습니다.
- 0.0.5는 macOS Homebrew Node 지원을 추가했습니다. Apple silicon Mac의 Homebrew Node 26.15.1에서 `goppi try`가 통과했습니다. 26.15.0에서 시험한 기록은 하한을 올리기 전의 것입니다. 지금은 Homebrew Node도 26.15.1 이상이어야 합니다. Goppi는 상대 경로 엔진 라이브러리를 비공개 스냅샷에 복사합니다. `goppi doctor --human`으로 라이브러리 고정 가능 여부를 확인하세요. 0.0.4 기록에는 이 변경이 없습니다. 다른 Homebrew 빌드는 검사하지 않았습니다.
- 패키지 의존성 설치를 위한 인터넷 연결·디스크 여유.
- 예제에는 Pi나 모델 API 키가 필요하지 않습니다. 직접 만든 평가를 Pi로 실행하려면 [Pi를 설치](#pi-설치)하세요.

모델 API 호출 없이 로컬 프로세스로 24개 합성 사례를 실행합니다. runner와 verifier를 각각 최대 72회 사용하며 실행 시간은 장비에 따라 달라집니다.

```sh
node --version
```

Node가 24.x이거나 26.15.1 이상의 26.x인지 확인하세요. 실제 프로젝트의 준비 상태는 `goppi doctor --human`과 [native 실행 안내](LOCAL_NATIVE_EVALUATION.md)를 참고하세요.

### Pi 설치

`0.0.6`부터 Goppi 설치에는 Pi와 AI 공급자 SDK가 들어 있지 않습니다. native Pi 평가는 사용자가
설치한 Pi를 사용합니다. Goppi는 Pi `1.8.0`만 지원합니다. 합성 예제, 저장된 기록 읽기, Claude Code
평가와 Docker 평가에는 이 설치가 필요하지 않습니다.

Pi를 설치하고 Goppi가 그 Pi를 찾는지 확인합니다. 두 번째 명령은 모델을 호출하지 않습니다.

```sh
npm install -g --ignore-scripts @earendil-works/pi-coding-agent@1.8.0
goppi config plan profile --human
```

평소에 다른 버전의 Pi를 쓴다면 `1.8.0`을 별도 폴더에 설치하고 그 `pi` 명령을 지정합니다.
평가할 프로젝트 밖의 폴더에서 다음 명령을 실행합니다.

```sh
npm install --prefix "$PWD/goppi-pi" --ignore-scripts @earendil-works/pi-coding-agent@1.8.0
export GOPPI_PI_EXECUTABLE="$PWD/goppi-pi/node_modules/.bin/pi"
goppi config plan profile --human
```

Goppi는 다음 순서로 Pi `1.8.0`을 찾습니다. 찾는 동안 Pi를 실행하지 않습니다.

1. `GOPPI_PI_EXECUTABLE`이 가리키는 `pi` 명령. 이 값이 있으면 다른 곳에서 찾지 않습니다.
2. Goppi와 같은 npm 폴더에 설치된 Pi.
3. `PATH`에 있는 `pi` 명령.

쓸 수 있는 Pi가 없으면 명령은 종료 코드 `3`으로 끝납니다. 표준 오류의 첫 줄은 `ERROR: <코드>`이고,
다음 줄이 고칠 방법을 알려 줍니다. `--json`을 쓰면 표준 오류에 같은 코드와 방법을
`goppi.cli_error.v2` 형식으로 씁니다.

| 코드 | 뜻 |
| --- | --- |
| `NATIVE_PI_NOT_FOUND` | Pi를 찾지 못했습니다. |
| `NATIVE_PI_VERSION_UNSUPPORTED` | 찾은 Pi의 버전이 `1.8.0`이 아닙니다. |
| `NATIVE_PI_INSTALLATION_INVALID` | Pi `1.8.0` 설치에 필요한 패키지가 없거나, 버전이 다르거나, 파일이 없거나 손상되었거나, Goppi가 확인할 수 없는 파일이 있습니다. |
| `NATIVE_PI_RUNTIME_CHANGED` | Goppi가 읽는 동안 Pi 파일이 바뀌었습니다. |

pnpm은 두 프로젝트에 설치한 같은 Pi 패키지를 하드 링크로 연결할 수 있습니다. Goppi 명령이 Pi를 읽는 동안
다른 프로젝트에 그 패키지를 설치하면, Goppi는 파일을 다시 읽고 내용이 같으면 계속합니다. 약 1초 안에 한
번도 변경 없이 읽지 못하면 명령은 `NATIVE_PI_RUNTIME_CHANGED`로 멈춥니다. 설치가 끝난 뒤 명령을 다시
실행하세요. 이 일을 막으려면 위 명령처럼 npm으로 Pi를 설치하세요. npm은 파일을 복사합니다.

## 1. 빈 디렉터리에 패키지 설치

기존 하네스나 작업 디렉터리에 설치하지 않습니다. `npm init` 전 새 디렉터리 안에 있는지 확인하세요.

```sh
mkdir goppi-preview-consumer
cd goppi-preview-consumer
pwd
npm init -y
npm install --ignore-scripts --no-audit --no-fund @ntts9990/goppi@0.0.7
export PATH="$PWD/node_modules/.bin:$PATH"
mkdir example-project
cd example-project
```

이후 명령은 같은 터미널과 `example-project`에서 실행합니다. `goppi`를 찾을 수 없다면 위 `PATH`
설정을 한 디렉터리를 확인하세요. 설치를 위해 전역 패키지나 원본 저장소의 `dist`를 참조하지 않습니다.
관리자가 아직 게시하지 않은 후보 tarball과 SHA-256을 따로 준 경우에만, `shasum -a 256`(Linux는
`sha256sum`)으로 값을 대조한 뒤 패키지 이름 대신 그 tarball의 절대 경로로 설치합니다.

설치한 패키지를 `goppi --version`으로 확인합니다. 이 안내의 예상 출력은
`@ntts9990/goppi 0.0.7`이고, 뒤에 `(code 7172dc1addd1)`처럼
[설치된 코드의 번호](PAIRED_EXPORT.md#installed-code-number)가 붙습니다. 0.0.6까지는 번호가 없습니다. 이 명령은 프로젝트 초기화나 Docker 실행을 하지 않습니다.

```sh
goppi --version
```

## 2. 예제와 검토할 평가셋 만들기

```sh
goppi init --target harness --human
goppi init example --scenario better --human
goppi evalset draft --spec .goppi/examples/local/better/evalset-authoring.json --human
```

성공하면 `synthetic-local-better-v1` alias와 `Cases: 24`가 표시됩니다. `better`는 의도적으로
개선된 답안을 만드는 **예제 시나리오 이름**이지, 실제 하네스에 대한 평가 결과가 아닙니다.

## 3. 승인 템플릿 검토 — 자동으로 통과시키지 않기

다음 두 파일을 편집기에서 읽습니다.

- `.goppi/examples/local/better/evalset-authoring.json`: 합성 사례, 고정 분할과 데이터의 용도.
- `.goppi/examples/local/better/evalset-approval.json`: 승인할 사례 목록과 네 가지 확인 항목.

승인 파일의 `case_ids`와 `schema`는 유지합니다. 다음 항목은 **검토한 내용에 맞게 직접** 작성합니다.

| 필드 | 작성 기준 |
| --- | --- |
| `reviewer_id` | 이번 검토를 식별할 본인의 이름 또는 팀 내 식별자. `TODO`를 남기지 않습니다. |
| `decided_at` | 실제 검토 시각의 ISO UTC 문자열. 터미널의 `date -u +%Y-%m-%dT%H:%M:%SZ`로 확인할 수 있습니다. |
| `no_solution_diffs` | 평가 입력에 정답 변경 diff를 넣지 않았는지 확인합니다. |
| `no_hidden_verifier_in_authoring` | 비공개 검증 자료가 후보 작성에 노출되지 않도록 분리되는지 확인합니다. 호스트가 보유하는 verifier 자료가 아예 없다는 뜻은 아닙니다. |
| `split_fixed_before_candidate_results` | 후보 결과를 보고 분할을 고른 것이 아닌지 확인합니다. |
| `private_confirm_separated` | confirm 자료와 explore 자료의 구분을 확인합니다. 이것만으로 독립성·유효한 confirmation이 증명되지는 않습니다. |

네 확인 항목은 `leakage_checklist` 객체 안에 있습니다. 확인하지 못한 항목을 실행 편의를 위해
`true`로 바꾸지 마세요. **이 합성 예제의 검토를 실제 프로젝트의 승인으로 재사용하지 않습니다.**
원본 템플릿 그대로 승인하면 `LOCAL_COMMAND_INPUT_INVALID`로 거부됩니다. 현재 버전은
`reviewer_id`, ISO UTC `decided_at`, `leakage_checklist`를 검토하라는 안내를 함께 표시합니다.
입력값 자체는 메시지에 표시하지 않습니다. JSON 문법·명령 형식 오류는 일반 안내로 구분되며,
형식은 맞지만 승인 사례 목록이 초안과 다르면 `CASE_LIST_MISMATCH`가 유지됩니다.
코드를 우회하거나 확인하지 않은 항목을 단순히 `true`로 바꿔 진행하지 않습니다.

```sh
goppi evalset approve --draft synthetic-local-better-v1 --spec .goppi/examples/local/better/evalset-approval.json --human
```

승인이 성공한 뒤에만 다음 단계로 갑니다. 승인 자료는 로컬 기록이며, 외부 독립 인증이 아닙니다.

## 4. 비교할 변경과 실행 계획 고정

이 합성 예제는 자기 개선 관문을 연습합니다. 정책 v2는 이 관문에서만 쓰므로 봉인과 실행 모두
`--for-self-improvement-gate`로 용도를 밝힙니다. `goppi try`는 합성 예제에서 두 단계를 대신합니다.
일반 비교는 [정책 v3](MEASUREMENT_PROFILES.md#comparison-policy-v3)를 `--for-self-improvement-gate` 없이
봉인·실행·재개하며, 비교 결과(`goppi.local_run_view.v7`)는 `goppi run show`와 `goppi report`에서 읽습니다.

```sh
goppi propose import --spec .goppi/examples/local/better/proposal-import.json --human
goppi config plan seal --spec .goppi/examples/local/better/native-plan-authoring.json --for-self-improvement-gate --human
```

각 명령의 `success`와 봉인된 계획 alias를 확인합니다. 아직 모델 호출이나 평가 실행을 시작한 것은
아닙니다. 예제 파일을 수정한 경우 원래 결과와 같다고 가정하지 마세요.

봉인 화면에는 `Limitation:` 줄이 하나 나옵니다. 오류가 아니라 미리 알리는 한계입니다. 이 예제의 held-out
사례는 12개입니다. 두 버전의 결과가 모두 같으면 이 수로는 “나빠지지 않음” 기준을 통과할 수 없습니다.
자세한 설명은 [Too few approved cases](MEASUREMENT_PROFILES.md#too-few-approved-cases)에 있습니다.

## 5. 실행하고 결과 읽기

```sh
goppi cycle --plan synthetic-local-better-proposal-v1-native-plan --run preview-1 --for-self-improvement-gate --human
goppi report --run preview-1 --human
goppi gate --run preview-1 --human
```

순서대로 한 명령씩 실행합니다. 마지막 `gate`는 이 예제에서 **종료 코드 4**가 예상됩니다.
쉘에서 모든 명령을 `&&`로 연결하거나 모든 0이 아닌 종료를 설치 실패로 처리하지 마세요.

| 보이는 값 | 읽는 법 |
| --- | --- |
| `observed_change: better` | 이번 합성 실행에서 후보 쪽 결과가 더 나았습니다. |
| `classification: improvement_observed` | 개선 관찰됨, 미확정입니다. held-in 단계가 선별을 통과했고, 봉인된 held-in 주장이 개선 규칙을 충족했고, 마지막 평가 단계의 관측 차이도 양수입니다. 이 예제는 confirmation을 끈 상태라 확정은 아닙니다. |
| `comparison_result: better` | 비교 결과이며 최종 판정이 아닙니다. held-in이 선별을 통과하고 개선 규칙을 넘었고 마지막 평가 단계의 차이도 양수이면 `better`, held-in이나 마지막 평가 단계가 두 팔을 바꿔 넣었을 때 같은 규칙을 넘으면 `worse`, 나머지는 `unchanged`입니다. 근거가 빠졌거나, 단계가 닫혔거나, `worse`가 아니면서 판정이 `screened`(중간에 멈춘 실행)나 `confirmed`이면 `not_available`입니다. `unchanged`는 차이가 없다는 증명이 아닙니다. |
| 36 paired / 0 missing | 세 단계의 비교 쌍입니다. 고유 사례 36개가 아닙니다. |
| `Both failed`, `Both passed`, `Fail to pass`, `Pass to fail` | 단계마다 끝난 쌍을 넷으로 나눈 수입니다. 차례로 둘 다 불합격, 둘 다 합격, 후보만 합격, 기준만 합격입니다. 차이가 0인 까닭을 알려 줍니다. |
| `human_review: required` | 결과·한계와 변경을 사람이 검토해야 합니다. |
| merge/revert authority `false` | 이 결과가 병합·되돌리기 권한을 발급하지 않습니다. |
| 비용 `not_measured` | 계측 값이 없습니다. 일반적으로 비용 0이라는 뜻이 아닙니다. 이 합성 경로는 모델을 호출하지 않습니다. |

`Next:` 안내에 따라 `goppi report --run preview-1 --human`을 읽고, 관찰된 개선을 사람이 검토합니다.
이 결과는 확정이 아니며 병합 권한을 발급하지 않습니다. 평가 설계를 바꿀 때는 새 입력과 계획을
봉인하고 새 run alias를 사용합니다. 이미 봉인된 정책을 제자리에서 수정하거나 임의의 확인 근거를 추가해 판정을 바꾸는
흐름은 아닙니다.

[실제 합성 결과와 해설](PREVIEW_EXAMPLE.md)에서 관측·판정·다음 행동을 비교해 보세요.
처음 실행을 끝낸 뒤에는 “무엇을 비교했고, 무엇은 아직 모르는지, 누가 다음 결정을 하는지”를
본인의 말로 설명할 수 있는지 확인합니다.

## 중단·재조회·실제 프로젝트로 이동

초기화를 생략해 `cycle`에서 `PROJECT_CONFIG_MISSING`이 나오면, **새 예제 프로젝트**에서는
`goppi init --target harness --human`을 실행하고 같은 cycle을 다시 시도합니다. 이미 기록된 실행이
있는 프로젝트에서 설정을 잃었다면 새 설정을 만들지 말고 원래 `.goppi/config.json`을 복원합니다.
설정 digest도 실행 정체성에 포함되기 때문입니다.

`PROJECT_CONFIG_INVALID`는 설정 JSON·스키마·digest를 확인해야 한다는 뜻입니다.
`goppi config migrate --check`로 상태를 확인하고 검증된 원래 설정을 복원하세요. `init`은 기존의
손상된 설정을 덮어쓰거나 고치지 않습니다. 권한·심볼릭 링크 오류는 별도의 경로 오류로 유지되며,
이때 파일 삭제나 보호 규칙 우회로 진행하지 않습니다. 이 거부에서는 실행을 예약하거나 모델을
호출하지 않습니다.

runner 또는 verifier가 사용 가능한 실행 결과를 남기지 못했다면 executable 정체성, native 시도 기록, 파일 권한과 저장소 상태를 확인합니다. 원인을 해결한 뒤 **새 run alias**로
실행합니다. 평가된 단계가 없다면 `0 paired / 0 missing`은 평가 완료나 누락 없는 실행을 뜻하지
않습니다. 이 집계는 평가된 단계만 포함하며, 그 전에 일부 시도가 실행됐을 수 있습니다.

native `cycle` 실행 중 CLI가 `SIGINT` 또는 `SIGTERM`을 받으면 기존 취소 경로로 정리를
시도하고 그 결과를 출력합니다. 일반적인 터미널의 `Ctrl-C`는 `SIGINT`를 보냅니다. 첫 신호에 따른
셸 종료 코드는 각각 **130 / 143**이며, JSON 명령 결과의 거부 `exit_code: 3`과 구분합니다.
`LOCAL_EXECUTION_CANCELLED`는 이 취소 시도에 남은 정리가 없음을, `LOCAL_CANCELLATION_CLEANUP_PENDING`은
소유 프로세스 그룹 정리가 아직 확인되지 않았음을 나타냅니다. 후자에서는 같은 실행 별칭의 복구 안내를
따르고 정리 완료를 가정하지 않습니다. 반복 신호는 진행 중인 취소 요청을 중복 실행하지 않습니다.
완료 경계에서 신호를 받았다면 결과가 이미 저장됐을 수 있습니다. 셸 종료 코드만으로 실행 결과를
추정하지 말고 아래의 `run show`와 `report`로 저장된 상태를 확인합니다.

직접 CLI 프로세스에 보낸 신호의 처리는 검증 대상이며, 모든 터미널의 전경 프로세스 그룹 동작을
검증했다는 뜻은 아닙니다. `SIGKILL`이나 비정상 종료는 정리를 기다릴 수 없으므로 다음 호출의
복구가 필요할 수 있습니다. 중단된 실행은 완전한 결과와 다를 수 있습니다.
같은 alias로 재시도하면 저장 상태를 확인·복구하며, 누락된 결과를 성공으로 채우지 않습니다.
완료 후 아래 명령은 저장된 결과를 읽습니다. 같은 alias의 완료된 cycle은 저장 결과를 재사용합니다.

```sh
goppi run show --run preview-1 --human
goppi report --run preview-1 --human
```

저장된 실행 이름을 찾으려면 `goppi run list --human`을 사용합니다. `run show`가 없는 alias라고
표시하면 목록에서 이름을 확인하세요. `report`·`measure`·`gate` 조회만 실패한 경우에도 목록과
`goppi run show --run <alias> --human`으로 저장 근거를 살펴볼 수 있습니다. 무결성 검증에 실패했다면
원래 프로젝트 파일과 무결성 키를 복원해야 하며, 프로젝트를 재초기화하거나 대체 키를 만들지 않습니다.
`run show --human`은 **Evidence locations to inspect**에 프로젝트 기준 상대 경로를,
**Command authority**에 사람 검토 필수와 병합·되돌리기 불허를 각각 보여줍니다.
표시된 경로는 살펴볼 위치일 뿐 파일의 유효성이나 실행 출처를 증명하지 않습니다.
`evidence_scope`의 결과 인증은 **이 로컬 조회에서 무결성 키로 결과를 확인했다**는 뜻입니다.
단계의 원본 결속은 지원되는 격리 Docker 실행에서만 별도로 확인되며, `unavailable`과
`not_captured`는 실패 점수나 0건이 아닙니다. 어떤 상태도 검증기의 정답성이나 독립 생산자
인증을 대신하지 않습니다.

실행이 `incomplete`로 끝났거나 실행 오류가 보이면 오류 코드·단계·native 실행 기록를 확인하세요. `.goppi`의 기록을
부분 삭제하거나 변경해 성공처럼 만들지 마세요. 정리할 때는 필요한 결과를 먼저 보존하고, 이번에
만든 예제 디렉터리만 직접 삭제합니다. 기존 프로젝트에는 이 정리 절차를 적용하지 않습니다.

실제 에이전트로 옮길 때는 자신의 평가셋·독립 verifier·승인·호출 예산을 준비한 뒤
[첫 실제 평가 순서](FIRST_OWN_EVALUATION.md)에서 먼저 기준선을 관측하세요. 실제 실패를
찾으려면 합성 paired-cycle 예제 plan 대신 OpenAI 호환 HTTPS 엔드포인트와 모델을 명시한 Pi 기준선
plan을 작성해야 합니다. 이미 열린 Claude Code 세션의 평가 명세는 `goppi evalset draft --spec`로
전달할 수 있습니다. 이 경로는 Goppi 모델을 추가로 호출하지 않습니다. Pi 기준선 실행에는
provider credential과 별도의 input-bound grant가 필요합니다.
Draft와 `baseline prepare`는 평가 모델을 호출하지 않으며 `baseline execute`에는 비용이 들 수 있습니다.
관측한 실패를 근거로 변경안을 만든 다음에만 paired cycle로 효과와 회귀를 비교합니다. 세부 실행 계약은
[native 평가](LOCAL_NATIVE_EVALUATION.md)와
[평가셋 inventory](EVALSET_INVENTORY.md)를 따릅니다. 그 단계에는 모델 API 비용이 발생할 수 있습니다.
합성 결과나 예제의 수치 기준을 실제 프로젝트의 개선 근거로 사용하지 않습니다.
