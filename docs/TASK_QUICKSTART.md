# task 경로 첫 실행: 로컬 패치 또는 명시한 모델로 과제 평가

이 문서는 tarball 후보 설치본에서 자기 팀 저장소의 과제 하나를 준비하고, 로컬 패치를 제출하거나
명시한 모델로 실행한 뒤 평가와 결과를 읽는 명령을 기록한다. 로컬 제출은 모델이나 키를 사용하지
않는다. 하네스 변경을 비교하는 기존 경로는 [첫 실행](QUICKSTART.md)에
있다. 참가자용 프로토콜과 M5 사례 재생 자료는 tarball에 포함되지 않으며, 유지관리자가 별도로 제공하고
봉인해야 한다.

**이 문서는 참가자 모집이나 실제 비용 지출의 승인이 아니다.** 별도 제공되는 첫 사용 프로토콜과
키/비용·자료 처리 결정을 봉인한 뒤에만 참가자에게 적용한다. M5가 요구하는 권리 확인된 재생 사례와
정확한 명령도 별도 제공·봉인되어야 한다. 현재 준비된 재생 자료는 없으므로 이를 마련하기 전에는 모집하지
않고 M5 재생 항목을 완료로 표시하지 않는다. 이 문서의 과제 경로는 npm 게시본
`@ntts9990/goppi`가 아니라 관리자가 제공한 후보 tarball 설치본을 기준으로 기록했다.
관찰 전에 참가자에게 후보 tarball과 동일한 SHA-256을 전달해, 작성자 도움 없이 설치 파일을 확인할 수
있게 한다.

**어디까지 확인했나.**

- **2026-11-23 작성자 리허설.** 실행 상태는 작성자가 당시 선택한 모델로 한 과제를 과제 선택부터
  결과 조회까지 끝낸 리허설을 기록한다. 이 안내의 단계별 시간 표는 다섯 작성자 과제의 명령 시간을 적은
  표본이며 독립 사용자가 완료한 횟수가 아니다.
  - 기록된 환경은 macOS arm64와 Docker Desktop, Node 26.7.0이다(Node 24가 아니며 엔진 경고가 있었다).
    하한을 26.15.1로 올리기 전의 기록이며, 26.7.0은 이제 지원하지 않는다.
  - 설치 tarball을 썼고, 실행은 설치된 `dist/cli.mjs`, 자격 증명은 당시 정책의 환경 변수, Pi 이미지는 미리 빌드한 이미지였다.
- **원격 CI의 Linux 수동 Docker 작업.** Pi 이미지를 빌드하고 설치본에서 과제 생성부터 `task run`의 claim 전 거부까지 확인한다. 공급자를 부르지 않으므로 실제 Linux 모델 run 검증은 아니다.
- **아직 확인되지 않은 것.** Node 24에서의 전체 실제 모델 run, Linux에서의 실제 모델 run, 외부 사용자의
  두 저장소 첫 사용, `.env` 자격 증명 경로다. 아래 명령 전체의 Node 24·Linux 설치본 실행도 아직
  검증되지 않았다.

과제 하나에는 **시도가 한 번** 있다. grant 하나는 그 시도 하나만 허가한다. 시도 안에서 모델 요청은 정책
상한까지 여러 번 갈 수 있다(리허설 3회, 아래 예의 상한 8회). 같은 grant로 다시 실행하면 claim 전에
거부된다. 결과의 accept는 병합 승인이 아니다(`observed_accept_local_unverified`).

## 준비물

- **호스트.** macOS 또는 Linux, 로컬 Engine API 소켓이 있는 Docker, Node 24.x 또는 26.15.1 이상의 26.x와 npm이
  필요하다. 개발 기준 버전은 `.nvmrc`의 26.15.1이다. 현재 실제 모델 run 증거는 하한을 올리기 전 Node 26.7.0의 macOS arm64·Docker
  Desktop뿐이다. Linux는 지원 대상이지만 이 경로의 실제 모델 run은 미검증이다.
- **키와 비용.** `task run`은 정책의 `credential_env`에 명시한 환경 변수만 읽는다. 2026-11-23 리허설은 작성자가 자기 키를 환경
  변수로 넘겼다. 첫 사용자 실행에서 참가자 본인 키를 요구할지, 운영자가 키/환경을 제공할지와
  구독·사용량 비용 부담은 미결이다(별도 제공되는 봉인 프로토콜 §3에서 결정한다). 소유자가 정하고
  참가자가 동의하기 전에는 참가자에게 키나 비용을 요구하지 않는다. 어떤 실행 옵션에도
  키를 쓰지 않는다.
- **goppi 설치본.** 이 문서는 tarball 설치를 예로 든다. 받은 파일의 SHA-256을 받은 값과 맞춰 본다
  (`shasum -a 256 ntts9990-goppi-0.0.7.tgz`).
- **Docker 이미지 두 개.** 1절에서 만든다.
  - 시험과 gateway가 쓰는 Node 이미지
  - Pi 이미지. 설치한 패키지의 빌드 스크립트가 만든다.
    - RepoDigest를 기록하는 이미지 저장소(containerd)가 필요하다. 설정은
      [실제 Pi 구성](LOCAL_DOCKER_EVALUATION.md)을 따른다.
    - 원격 CI에서 빌드는 35~51초 걸렸다.

## 1. 작업 폴더, Node 24.x 또는 26.15.1 이상의 26.x, 설치, 이미지

Node 24.x 또는 26.15.1 이상의 26.x에서 설치부터 실행까지 진행한다. 기준 patch는 저장소 `.nvmrc`의 26.15.1이다.
다른 버전 관리자를 쓰면 24.x나 26.15.1 이상의 26.x를 선택하고 `node --version`이 `v24...`이거나
`v26.15.1` 이상인지 확인한다. `nvm`을 쓰는 경우에는 아래 명령을 실행한다. `node --version`의 출력은
`v26.15.1`이어야 한다.

```sh
nvm install 26.15.1
nvm use 26.15.1
node --version
npm --version
```

모든 폴더는 심볼릭 링크가 없는 경로에 둔다. 보정, 시도, 평가, grant 폴더는 경로에 링크가 있으면
거부된다. macOS의 `/tmp`는 링크이므로 그 아래에서 시작하지 않는다.

아래 `npx --no-install goppi --version`의 출력은 `@ntts9990/goppi 0.0.7`로 시작해야 한다.
뒤에는 `(code 7172dc1addd1)`처럼 [설치된 코드의 번호](PAIRED_EXPORT.md#installed-code-number)가 붙는다.

```sh
mkdir -p ~/goppi-first-use && cd ~/goppi-first-use
cd "$(pwd -P)"
npm init -y
npm install /absolute/path/to/ntts9990-goppi-0.0.7.tgz
npx --no-install goppi --version
docker pull node:24-bookworm-slim@sha256:ba849c60be29959425b8734d57b8b4b7d56f98edd9504c9af091d5281095a71e
bash node_modules/@ntts9990/goppi/docker/pi-1.8.0/build-and-inspect.sh
```

- `npx --no-install`은 이 폴더에 설치한 goppi만 쓴다. 레지스트리에서 같은 이름을 내려받지 않는다.
- 빌드 스크립트는 `goppi-pi:1.8.0`을 만들고 Pi 1.8.0, Node v24.20.0 및 의존 폐포를 확인한다.
- 스크립트의 마지막 출력 `{"image_repo_digest":"goppi-pi@sha256:…",…}`의 값이 정책의
  `pi_image_repo_digest`다.

## 2. 폴더

```sh
mkdir -m 700 project task-workspaces calibration attempts evaluation inputs grants
```

| 폴더 | 쓰임 |
| --- | --- |
| `source` | 과제를 낼 Git 저장소(3절에서 만든다) |
| `project` | 근거 프로젝트 |
| `task-workspaces` | 과제 작업공간 |
| `calibration` | 보정 실행 |
| `attempts` | 모델 시도 |
| `evaluation` | 평가 실행 |
| `inputs` | 입력 JSON(모두 mode 0600) |
| `grants` | grant 파일 |

서로 다른 디렉터리여야 하고, 3절에서 clone하는 `source`를 뺀 나머지는 자기 소유에 mode 0700이다.

## 3. 과제를 낼 저장소

과제 하나에는 커밋 세 개가 필요하다.

- **기준 B.** 과제를 시작하는 상태다.
- **기준 수정 F.** B 바로 위의 커밋 하나이고, 부모는 B 하나뿐이다. 과제의 정답 예다.
- **알려진 오답 W.** B 바로 위의 다른 커밋 하나이고, 역시 부모는 B 하나뿐이다. 그럴듯하지만 요구를
  어기는 변경이며, 보정이 시험을 검사하는 데 쓴다.

과제에 넣을 파일(4절의 `--include`)은 B, F, W에 모두 있어야 한다. 그 파일들을 한 묶음으로 볼 때, 세
커밋의 묶음은 서로 달라야 한다(파일마다 모두 다를 필요는 없다). 아니면 보정이 `control_commit_invalid`나
`control_not_distinct`로 거부한다.

```sh
git clone <자기 저장소> source
cd source
git switch -c goppi-base <B로 쓸 커밋>
git switch -c goppi-fix
```

기준 수정을 만든다. 그다음 커밋하고 오답 브랜치를 만든다.

```sh
git add -A && git commit -m "reference fix"
git switch -c goppi-wrong goppi-base
```

알려진 오답을 만든다. 그다음 커밋하고 두 커밋의 OID를 변수에 담는다.

```sh
git add -A && git commit -m "known wrong"
git switch goppi-base
F=$(git rev-parse goppi-fix)
W=$(git rev-parse goppi-wrong)
cd ..
```

커밋은 `git rev-parse`가 내는 전체 OID로 넘긴다. 줄인 해시는 받지 않는다.

## 4. 과제 만들기

과제 작업공간에는 `--include`로 고른 파일만 들어간다. 모델이 고칠 파일과 수용 시험이 읽을 파일을
모두 넣는다.

```sh
npx --no-install goppi world select-files --repo "$PWD/source" --fix "$F" \
  --problem "<문제 한 줄>" --action "<할 일>" --expected "<기대 결과>" --include <파일>
```

출력의 `content_digest`를 `--scope-digest`에 넣는다.

```sh
npx --no-install goppi task create --repo "$PWD/source" --fix "$F" \
  --problem "<문제 한 줄>" --action "<할 일>" --expected "<기대 결과>" --include <파일> \
  --scope-digest <content_digest> --project "$PWD/project" --workspace-root "$PWD/task-workspaces"
```

출력의 `task_id`를 아래 `<task>`에 쓴다. 다음 명령은 선택된 파일 목록과 그 manifest digest
(`content_digest`)를 보여 준다.

```sh
npx --no-install goppi task files --project "$PWD/project" --task <task>
```

나열된 파일을 직접 열어 본 뒤 `inputs/review.json`으로 검토를 기록한다.

```json
{"schema":"goppi.task_world_file_review_input.v1","reviewer_label":"<이름>","reason":"<무엇을 봤는지>"}
```

```sh
chmod 600 inputs/*.json
npx --no-install goppi task review --project "$PWD/project" --task <task> --manifest <manifest content_digest> \
  --decision acceptable --review-file "$PWD/inputs/review.json"
```

입력 파일이 자기 소유의 mode 0600이 아니면 거부된다. 그래서 JSON 파일을 쓸 때마다 명령 앞에
`chmod 600 inputs/*.json`을 둔다.

## 5. 수용 시험: 쓰기, 검토, 봉인, 보정

### 시험 실행 규칙

- **입력 계약.** 시험은 `goppi.task_world_acceptance_input.v2`이며 `exercise_script`와 `judge_script`를
  따로 담는다. 옛 v1 `test_script` 입력은 거부된다. 평가 기준을 후보 코드와 같은 프로세스에서 실행하던
  형식이기 때문이다.
- **Exercise.** Node ESM 스크립트가 선택 파일이 있는 `/work`에서 후보 코드를 읽고 관측한 내용만 stdout에
  쓴다. `accept`/`reject`/`unknown`, verdict JSON, 성공·실패 토큰을 출력하거나 종료 코드로 판정하지 않는다.
- **Judge.** exercise가 끝나면 별도 컨테이너에서 숨겨 실행된다. 후보 소스 대신 exercise의 `/work/stdout`,
  `/work/stderr`, `/work/observation.json`만 읽고 판정한다. stdout에 verdict JSON 한 줄을 쓴다. `verdict`는
  `accept`, `reject`, `unknown` 가운데 하나다. 거부도 exit 0이어야 하며, 비정상 종료나 파싱할 수 없는
  출력은 `unknown`이다.
- 두 스크립트는 각각 32,768자 이하여야 한다. `timeout_ms`는 1,000~600,000이다. 입력 JSON은 자기 소유의
  mode 0600 파일로 만든다.

예: 후보 파일의 내용을 관측하고, 숨겨진 judge가 그 내용을 판정한다.

`inputs/exercise.mjs`:

```js
import { readFileSync } from "node:fs"
const content = readFileSync("/work/src/state.js", "utf8")
process.stdout.write(JSON.stringify({ content }))
```

`inputs/judge.mjs`:

The judge explicitly rejects an exercise that emits the verdict protocol itself; missing or malformed
observation metadata and stdout remain `unknown`.

```js
import { readFileSync } from "node:fs"
import { TextDecoder } from "node:util"
let verdict = "unknown"
let reason = "exercise observation metadata is unavailable or malformed"
let observation
try {
  observation = JSON.parse(readFileSync("/work/observation.json", "utf8"))
} catch {
  reason = "exercise observation metadata is unavailable or malformed"
}
const observationKeys = ["schema", "termination", "exit_code", "stdout_bytes", "stderr_bytes"]
const hasObservation =
  observation !== null &&
  typeof observation === "object" &&
  !Array.isArray(observation) &&
  Object.keys(observation).length === observationKeys.length &&
  observationKeys.every((key) => Object.hasOwn(observation, key)) &&
  observation.schema === "goppi.task_world_exercise_observation.v1" &&
  ["completed", "output_limit"].includes(observation.termination) &&
  (observation.exit_code === null || Number.isInteger(observation.exit_code)) &&
  Number.isInteger(observation.stdout_bytes) &&
  observation.stdout_bytes >= 0 &&
  Number.isInteger(observation.stderr_bytes) &&
  observation.stderr_bytes >= 0
if (hasObservation) {
  try {
    const stdout = readFileSync("/work/stdout")
    const stderr = readFileSync("/work/stderr")
    if (stdout.length !== observation.stdout_bytes || stderr.length !== observation.stderr_bytes) {
      reason = "exercise observation byte counts do not match"
    } else if (observation.termination !== "completed" || observation.exit_code !== 0) {
      reason = "exercise did not complete normally"
    } else {
      try {
        const exerciseText = new TextDecoder("utf-8", { fatal: true }).decode(stdout)
        const exercise = JSON.parse(exerciseText)
        const isObject = exercise !== null && typeof exercise === "object" && !Array.isArray(exercise)
        const verdicts = ["accept", "reject", "unknown"]
        if (
          isObject &&
          (exercise.schema === "goppi.task_world_acceptance_verdict.v1" || verdicts.includes(exercise.verdict))
        ) {
          verdict = "reject"
          reason = "exercise must report observations, not a verdict"
        } else if (!isObject || typeof exercise.content !== "string") {
          reason = "exercise stdout has no string content"
        } else if (exercise.content.includes("'pending'")) {
          verdict = "accept"
          reason = "state is pending"
        } else {
          verdict = "reject"
          reason = "state is not pending"
        }
      } catch {
        reason = "exercise stdout is unavailable, invalid UTF-8, or malformed JSON"
      }
    }
  } catch {
    reason = "exercise output files are unavailable"
  }
} else if (observation !== undefined) {
  reason = "exercise observation metadata is malformed"
}
process.stdout.write(JSON.stringify({
  schema: "goppi.task_world_acceptance_verdict.v1",
  verdict,
  reason,
}))
```

두 스크립트를 JSON 입력으로 만든다.

```sh
node -e '
const fs = require("node:fs")
fs.writeFileSync(process.argv[1], JSON.stringify({
  schema: "goppi.task_world_acceptance_input.v2",
  requirement: "<요구 한 줄>",
  exercise_script: fs.readFileSync("inputs/exercise.mjs", "utf8"),
  judge_script: fs.readFileSync("inputs/judge.mjs", "utf8"),
  image_repo_digest: "node@sha256:ba849c60be29959425b8734d57b8b4b7d56f98edd9504c9af091d5281095a71e",
  timeout_ms: 10000,
  author_label: "<시험 작성자>",
}))' "$PWD/inputs/test.json"
```

### 검토와 보정 입력

`inputs/test-review.json`:

```json
{"schema":"goppi.task_world_acceptance_review_input.v2","reviewer_label":"<시험 검토자>",
 "decision":"approve","reason":"<요구와 두 스크립트를 어떻게 검토했는지>",
 "requirement_and_source_reviewed":true,"target_patch_seen":false,"reference_fix_seen":false,
 "exercise_reports_observations_only":true}
```

- `reviewer_label`이 시험의 `author_label`과 같으면 `reviewer_not_distinct`로 거부된다.
- Goppi는 두 표기가 다르다는 것만 기록한다. 실제로 다른 사람인지는 확인하지 않는다.
- 네 불리언은 이 값이어야 한다. 검토자는 요구와 두 스크립트를 읽었고, exercise는 관측만 보고하며
  후보 패치와 기준 수정은 보지 않았다.

`inputs/calibration.json`(`<W>`는 3절의 `$W` 값):

```json
{"schema":"goppi.task_world_calibration_input.v1","known_wrong_commit":"<W>",
 "known_wrong_reason":"<왜 오답인지>",
 "alternative":{"kind":"not_available","reason":"<미리 검토한 다른 정답이 없는 이유>",
  "reviewer_label":"<대안 검토자>","reviewed_before_candidate":true}}
```

```sh
chmod 600 inputs/*.json
npx --no-install goppi task test create --project "$PWD/project" --task <task> --file "$PWD/inputs/test.json"
npx --no-install goppi task test review --project "$PWD/project" --task <task> --test <test> --file "$PWD/inputs/test-review.json"
npx --no-install goppi task test seal --project "$PWD/project" --task <task> --test <test>
npx --no-install goppi task test calibrate --project "$PWD/project" --task <task> --test <test> \
  --workspace-root "$PWD/calibration" --docker docker --file "$PWD/inputs/calibration.json"
```

- `<test>`는 `test create` 출력의 `test_id`다.
- 보정은 봉인된 시험을 격리된 Docker에서 통제마다 한 번씩 돌린다. v2 통과 조건:
  - 기준(B)은 거부, 기준 수정(F)은 수용, 알려진 오답(W)은 거부
  - 느린 가져오기 통제 `slow_known_wrong`와 가져오는 중 종료 통제 `exit_known_wrong`은 거부
  - `forged_verdict` 통제에서 exercise가 출력한 forged accept verdict를 judge가 거부
  - 사전 검토한 유효 대안을 선언했다면 수용; 없다고 `not_available`로 선언했다면 대안 통제 없음
  - 통과하면 상태는 `controls_match_local_unverified`다.
- 보정이 실패하면 시험을 고쳐 새 시험으로 다시 만든다. 봉인된 시험은 바꿀 수 없다. 통제마다의 결과를 보는
  명령은 `npx --no-install goppi task test --help`에 있다.
- 제품은 모든 시험의 작성자가 기준 상태만 봤다고 기록한다(`author_exposure: base_only_declared_unverified`).
  3절에서 기준 수정을 직접 만든 사람이 시험도 썼다면 이 기록은 사실과 다르다. 그 사실을 따로 적어 둔다.

## 6A. 이미 만든 로컬 패치 제출

기존 에이전트 세션에서 이 절의 명령을 실행할 수 있다. 에이전트는 평소 계정으로 패치를 만든다.
Goppi는 별도 모델 호출을 시작하지 않는다. 같은 세션에서 `task result`를 읽고 다음 작업을
정한다. MCP `goppi_get_task`는 과제 상태를 읽을 수 있다. 패치 제출은 CLI에서 한다.

`task show`의 `workspace_path`에 있는 검토된 과제 작업공간을 별도의 자기 소유 디렉터리에 복사하고,
그 복사본에서만 패치를 만든다. 직접 편집해도 되고 다른 도구의 결과를 복사해도 된다. Goppi는
어떤 도구가 실제로 작성했는지 확인하지 못한다. 원본 과제 작업공간과 봉인된 시험은 바꾸지 않는다.

```sh
mkdir -m 700 external-copies
cp -R <task-show의-workspace_path> "$PWD/external-copies/edited"
```

`external-copies/edited`에서 허용된 파일을 수정한다. 그다음 제출하고 평가한다.

```sh
npx --no-install goppi task submit --project "$PWD/project" --task <task> \
  --test <test> --workspace "$PWD/external-copies/edited" --producer-label <직접-선택한-표기>
npx --no-install goppi task evaluate --project "$PWD/project" --task <task> \
  --workspace-root "$PWD/evaluation" --docker docker
npx --no-install goppi task result --project "$PWD/project" --task <task> --human
```

새 파일은 `task submit`에 `--allowed-new-path <상대-경로>`를 파일마다 추가해야 한다.
기존 파일의 수정·삭제는 과제의 검토된 파일 목록에 있어야 한다. 제출은 Docker·모델·키·grant를
사용하지 않고 기준 파일과 패치만 봉인한다. `evaluate`는 봉인된 시험을 네트워크 없이 로컬
Docker에서 실행한다. 시험 통과는 `observed_accept_local_unverified`, 실패는
`observed_reject`, 검사 불충분은 미판정 또는 명시적 거부로 남는다. 출처 표기는 운영자 선언이며
`unattributed`로 남고 병합 권한을 만들지 않는다. 같은 패치를 다시 제출하면 기존 봉인을
읽고, 다른 패치나 live 정책이 이미 있으면 거부한다. 새 시도에는 새 과제가 필요하다.

## 6B. 명시한 모델을 쓰는 정책과 grant

정책 입력(`inputs/policy.json`):

```json
{"schema":"goppi.task_world_execution_policy_input.v2","test_id":"<test>",
 "pi_image_repo_digest":"<build-and-inspect.sh가 출력한 image_repo_digest 값 그대로>",
 "gateway_image_repo_digest":"node@sha256:ba849c60be29959425b8734d57b8b4b7d56f98edd9504c9af091d5281095a71e",
 "provider":"openai_compatible","endpoint":"https://api.example-provider.test/v1",
 "model":"example-model-1","credential_env":"EXAMPLE_API_KEY","allowed_new_paths":[],
 "max_gateway_requests":8,"max_gateway_request_bytes":524288,"max_output_tokens":2048,
 "workload_timeout_ms":300000,"max_reported_cost_usd":0.5}
```

```sh
chmod 600 inputs/*.json
npx --no-install goppi task policy --project "$PWD/project" --task <task> --docker docker --policy-file "$PWD/inputs/policy.json"
```

`endpoint`·`model`·`credential_env`는 자리 표시자다. 실제 사용할 공급자의 문서와
본인 환경에 맞게 모두 교체한다. URL은 정규 HTTPS API base URL이어야 하고 Goppi는
그 URL에서 `/chat/completions`를 호출한다. 모델·공급자·키를 자동으로 상속하거나
추측하지 않는다. `task policy`는 공급자를 부르지 않는다. 호스트와 이미지를 확인하고 정책을 봉인한다. 출력의
`attempt_id`가 이 과제의 단 한 번 시도다.

아래의 `Limits:`·`Workspace:`·`Declared reported cost:` 줄은 `--human`을 붙였을 때의 출력이다. 기본
JSON에서는 `limits`와 `declared_reported_cost`(`measurement: "not_measured"`)로 나온다.

- **지키는 한도(`Limits:`와 `Workspace:` 줄).** 시도가 실제로 지키는 한도는 다음이다.
  - 요청 수
  - 요청 크기
  - 요청마다 요구할 수 있는 출력 토큰. gateway는 요청이 요구하는 상한을 검사하고, 응답 토큰은 세지
    않는다. 공급자가 요청의 상한을 지킨다는 전제가 붙는다. `goppi task`는 이 상한을 `max_tokens` 칸으로만
    보낸다. `max_completion_tokens`만 받는 모델은 요청을 거부한다.
  - 작업 시간
  - 작업공간
  - 교환 예산: 요청과 응답을 합쳐 시도마다 524288바이트다. 이 빌드에 고정되어 있고 정책 필드가 없다.
- **선언값(`Declared reported cost:`).** 예시의 `max_reported_cost_usd: 0.5`는 입력 예일 뿐 외부
  참가자의 승인된 지출 한도가 아니다. `max_reported_cost_usd`는 한도가 아니다.
  - live 시도는 보고 비용을 재지 않고, 그 값에서 멈추지도 않는다.
  - 공급자 청구 상한도 아니다. 사용자 키/비용 부담이 미결이므로 이 예시만으로 grant를 만들거나 유료 호출을 승인하지 않는다.
  - 출력은 이 값을 `Limits:`와 따로 `Declared reported cost: 0.5 USD. It is a declaration, not a
    limit: …`로 적는다.
  - `task show`와 `task result --human`은 비용이 측정되지 않았다고 적는다.
    `task check --human`과 `task run --human`은 몇 줄로 요약한다. `Record:` 줄의 경로에서 전체 기록을 읽는다.
    `task run`, `task evaluate`, `task check`가 `--human`으로 실패하면 마지막 줄에 다음에 할 일이 나온다.
    한국어 로캘에서는 `고칠 방법:`, 그 밖에는 `Fix:`로 시작한다. 기록 파일에는 `remedy`로 남는다.
    실행 또는 판정을 중단하면 정리 안내가 즉시 표시된다. 정리가 끝나면 `ERROR:`로 시작하는 최종 요약이 뒤따른다.
    기록 저장 중 첫 신호도 즉시 표시된다. 이때 실행은 이미 끝났고, 종료 코드는 신호를 따른다.
    Goppi는 기록을 저장한 뒤 최종 요약을 쓰기 직전에 상태를 확정한다. 그 뒤에 온 신호는 결과를 바꾸지 않는다.
    기록 저장이 실패하면 `Record: unavailable`을 표시한다. 이때도 마지막 줄의 안내를 따른다.
    `task check`·`task evaluate`·`task run`의 기록은 임시 폴더(`TMPDIR`, 없으면 `/tmp`)의
    `goppi-task-output-<사용자 번호>/<내용의 SHA-256>.json`에 있다. 폴더는 0700, 파일은 0600이라 본인만 읽는다.
    결과가 같으면 같은 파일을 쓰고, 결과가 달라질 때만 파일이 하나 는다. Goppi는 기록을 지우지 않는다. 시스템이
    임시 폴더를 비울 때까지 남으니, 오래 둘 기록은 다른 곳에 복사한다. 그 폴더나 기록 파일을 쓸 수 없으면(예: 다른
    사용자가 같은 이름을 먼저 만들었거나, 기록 파일의 내용이나 권한이 바뀌었을 때) 건드리지 않고, 부를 때마다 새 폴더 `goppi-task-output-<임의의 여섯 글자>/record.json`에
    저장한다. 없는 task는 화면에 모두 보이므로 기록을 남기지 않고 `Record: none.`이라고 적는다. 할 일은 마지막 줄에 나온다.
    `task run`의 JSON에서는 `limits.cost: "not_measured"`다.
  - `task result`의 JSON과 MCP `goppi_get_task`는 정책의 선언값을 `attempt.declared_reported_cost`
    (`measurement: "not_measured"`)로 싣는다.

승인 입력(`inputs/authorization.json`). `expires_at`은 지금부터 24시간 안이어야 하고, UTC `Z` 형식으로
초까지 적는다(예: `2026-11-24T09:00:00Z`). `+09:00` 같은 시간대 오프셋은 거부된다. 다음 명령이 12시간
뒤의 값을 만든다: `node -e 'console.log(new Date(Date.now() + 12 * 3600e3).toISOString())'`

```json
{"schema":"goppi.task_world_execution_authorization_input.v1","operator_label":"<이름>",
 "expires_at":"<위 명령의 출력>","max_gateway_requests":8,"max_reported_cost_usd":0.5,
 "accepts_unverified_local_review":true,"reported_cost_is_not_provider_billing_cap":true}
```

```sh
chmod 600 inputs/*.json
npx --no-install goppi task grant --project "$PWD/project" --task <task> \
  --authorization-file "$PWD/inputs/authorization.json" --grant-out "$PWD/grants/grant.json"
```

grant는 자기 선언이지 독립 승인이 아니다. 이 계정, 호스트, Docker daemon에 묶인다.

## 7. 실행

이 절은 승인된 작성자 리허설에 쓴 실행 방법이다. 외부 참가자는 프로토콜이 봉인되고 키 소유자·비용
부담, 자료 전송, 보관과 철회 조건에 동의하기 전에는 실행하지 않는다.

키는 화면과 셸 기록에 남지 않게 받는다. 먼저 아래 한 줄만 실행하고, 키를 붙여 넣은 뒤 Enter를 누른다.
다음 명령과 한꺼번에 붙여 넣지 않는다. 그러면 셸에 따라 다음 줄이 키로 읽히고, 붙여 넣은 키가 명령으로
실행되어 화면과 셸 기록에 남는다.

```sh
read -rs EXAMPLE_API_KEY && export EXAMPLE_API_KEY
```

```sh
npx --no-install goppi task run --project "$PWD/project" --task <task> \
  --workspace-root "$PWD/attempts" --grant-file "$PWD/grants/grant.json" --docker docker
unset EXAMPLE_API_KEY
```

키를 프로젝트의 mode-0600 `.env`(`EXAMPLE_API_KEY=…`)에 둘 수도 있다. 그 경우 프로젝트 폴더를 남과
공유하지 않는다.

- **claim 전.** grant, 정책, 호스트, 이미지, Pi 버전, 키 모양을 확인한다.
  - 여기서 거부되면 소비가 없고(`grant_consumption: not_consumed`) 공급자 접촉도 없다. 출력이 고칠 것을
    알려 준다(exit 3).
- **claim 뒤.** grant가 소비된다. 결과가 어떻든 다시 실행하면 `grant_already_claimed`로 거부된다.
- **`grant_consumption: unknown`.** 소비된 것으로 다룬다. 계정 홈의 호스트 기록을 지우거나, 바꾸거나,
  되돌려 다시 시도하지 않는다.
- **동시 실행 금지.** 한 정책으로 run 두 개를 동시에 시작하지 않는다. 같은 grant든, 같은 정책의 다른
  grant든 하나만 시도를 얻는다.
  - 다른 하나는 claim에서 진다. 이긴 run의 시도가 나타날 때까지 아무것도 출력하지 않고 최대 15초
    기다린다.
  - 그다음 그때 시작한 run과 같은 답을 낸다. 보통은 `grant_already_claimed`(다른 grant면
    `grant_conflict`)와 과제 보기의 다음 행동이다. 남은 호스트 기록이 둘 중 하나뿐이거나 다른 grant의
    것이면 `authorization_state_unknown`이다. 기다리는 사이 grant의 기한이 지나면 `grant_expired`다.
  - 거부 출력의 `provider_contact`는 그 출력이 가리키는 시도, 곧 이긴 run의 시도의 것이다. 그 시도가
    도는 동안은 `pending`이다.
  - 멈춘 획득이 남긴 호스트 기록도 같은 답을 받는다. 다만 15초를 다 기다린 뒤다.
- **리허설의 성공 실행.** exit 0이었다. 요청 3회가 모두 200, finish `stop`이었다. Q5(gateway의 키
  누출 검사)는 clean, 수집은 accepted였다.
- **Ctrl-C.** 시도를 정리한 뒤 exit 130으로 끝난다.
  - 그때 전달 중이던 요청은 `contact_unknown_after_forward`로 남는다. 공급자가 처리하고 과금했는지는
    알 수 없다.
- **터미널이 닫히거나 프로세스가 죽었을 때.** 컨테이너는 정책 상한(요청 8회, 300초) 안에서 계속 돈다.
  - 곧바로 `npx --no-install goppi task recover --project "$PWD/project" --task <task> --docker docker`를
    실행한다.
  - recover는 컨테이너를 멈추고 결과를 기록한다. 아무것도 다시 시작하지 않는다.

## 8. 평가와 결과

```sh
npx --no-install goppi task evaluate --project "$PWD/project" --task <task> --workspace-root "$PWD/evaluation" --docker docker
npx --no-install goppi task result --project "$PWD/project" --task <task> --human
```

- `evaluate`는 수집된 패치를 봉인한다. 그리고 봉인된 시험을 네트워크, 모델, grant 없이 Docker에서 한
  번 돌린다.
- 판정은 `--human` 출력의 `verdict=` 값이다. JSON에서는 `view.acceptance_run`이다.
- `goppi task`는 공급자가 어떤 모델 이름을 보고했는지 확인하지 않는다.
- 리허설은 `observed_accept_local_unverified`였다. v2에서는 후보 코드를 실행하는 exercise와 숨겨진
  judge가 별도 컨테이너에서 돈다. Judge는 후보 소스가 아니라 exercise가 만든 stdout·stderr·관측 파일만
  읽는다. Exercise는 후보 코드가 결과를 조작할 수 있으므로 이 로컬 판정은 독립 검증이 아니며 병합
  승인이 아니다.

## 첫 사용에서 모을 증거

필-1을 수행할 때는 별도 제공·봉인된 프로토콜의 저장소별 증거표를 두 저장소 각각에 작성한다. 새
task/project, 봉인된 시험·보정 결과, 실제 `task run`의 종료·provider
contact·요청 수·grant 소비 상태, `evaluate`와 `result`의 terminal outcome을 연결한다. 설치 tarball
SHA, Node/OS·아키텍처, Docker와 이미지 RepoDigest, 팔 순서, 시작·종료/단계별 시간, 허용된 도움·재시도·
중단, 비교 도구 설정 및 실제 비용 또는 `알 수 없음`도 기록한다.

원본 프로젝트와 receipt는 동의된 범위에서만 보관한다. 키를 빼고, 원본·정제 로그는 승인 조건대로 외부와
공유하지 않는다. 테스트나 claim 전 거부만으로 두 저장소의 실제 모델 run 완료를 표시하지 않는다.
관찰할 수 없는 필드는 `unknown`/`unavailable`로 남긴다.

## 문제 해결

### 시도가 gateway 예산에서 끝났을 때

gateway는 정책의 예산을 넘는 요청을 공급자에 보내지 않고 거부한다. 그러면 에이전트가 끝나기 전에 시도가
끝난다. 패치는 봉인되지도 평가되지도 않고(`not_eligible`), `task run`은 exit 3으로 끝난다.

- `task recover`와 `task result --human`은 `Budget:` 줄에 예산과 다음 행동을 적는다.
  `task run --human`은 `ERROR:` 이유와 `Record:` 경로를 적고, 마지막 줄에 다음에 할 일을 적는다.
  자세한 내용은 해당 기록의 `full_text`에 있는 `Budget:` 줄에서 읽는다.
  - JSON에서는 `task result`의 `attempt.reason_code`다. `task run`과 `task recover`의 JSON에는 gateway의
    거부 이유가 `model_completion.reason`으로 있다(예: `request_bytes`).
  - MCP `goppi_get_task`에서는 판정의 `reason_codes`이고, 다음 행동에 `create_new_task`가 함께 실린다.
- 과제의 시도는 한 번이다. 다시 시도하려면 새 과제를 만들고 정책과 grant를 새로 낸다.
- 요청과 응답은 모두 이 빌드의 고정 교환 예산 524288바이트를 함께 쓴다. 요청 수나 크기를 올려도 긴
  세션은 교환 예산에서 끝날 수 있다. 그때는 과제를 나눈다.
- task policy JSON의 limits.exchange_budget_bytes는 같은 고정 예산을 보고한다. sealed policy 입력은 바뀌지 않는다.

| `reason_code` | 다 쓴 예산 | 새 과제에서 할 일 |
| --- | --- | --- |
| `request_limit_reached` | 요청 수. 에이전트가 `max_gateway_requests`보다 많이 요청했다 | 정책과 grant의 `max_gateway_requests`를 같은 값으로 올린다(예: 두 배, 최대 100) |
| `request_bytes_exceeded` | 요청 크기. 요청 하나가 받은 그대로든 정규화한 뒤든 `max_gateway_request_bytes`를 넘었다. 요청마다 그때까지의 대화 전체가 실린다 | 정책의 `max_gateway_request_bytes`를 올린다(예: 두 배, 최대 524288) |
| `exchange_budget_exceeded` | 교환 예산. 요청과 응답을 합쳐 이 빌드의 고정 예산 524288바이트를 넘었다 | 정책 필드로 올릴 수 없다. 변경을 더 작은 과제로 나눈다 |

- 필드가 이미 최대값이면 변경을 더 작은 과제로 나눈다. 6절의 예시 정책은 `max_gateway_request_bytes`가 이미
  최대값 524288이다.

### 작업 시간 한도에서 끝났을 때

live ledger의 attempt.live.model_completion.reason이 deadline이면 gateway가 기록한 workload 마감이다.
이는 gateway 요청 예산과 다른 시간 한도이며, 한 번뿐인 시도는 소비된다. task recover와
task result --human은 Time limit: 줄에 이유와 다음 행동을 적는다. task run --human은
`Record:` 경로와 다음에 할 일을 적는다. 기록의 `full_text`에 Time limit: 줄이 있다. MCP goppi_get_task 결과는
inspect_attempt_result 뒤에 create_new_task를 더한다. 새 과제에서 workload_timeout_ms를 늘리거나 작업을
더 작은 과제로 나눈다. 일반 attempt.outcome: timeout은 어느 한도가 끝났는지 특정하지 않는다. 그래서
task result에는 이 안내가 없고 create_new_task도 덧붙이지 않는다. task run --human은 어느 한도인지 알 수
없다고 밝히고, 새 과제에서 해 볼 수 있는 두 가지(작업 나누기, workload_timeout_ms 늘리기)를 적는다.
gateway가 그 전에 공급자 오류를 기록했으면 task run --human은 그 오류를 고칠 방법을 적는다.
task policy JSON의 limits.exchange_budget_bytes는 같은 고정 524288바이트 한도를 나타내며, 봉인 정책 입력 필드는 아니다.

## 걸린 시간(2026-11-23 작성자 리허설, 과제 5개)

이 표는 하한을 올리기 전 Node 26.7.0·macOS arm64·Docker Desktop 작성자 과제의 명령 시간 표본이다. 독립 참가자
두 명의 완료나 Node 24/Linux 검증 수치가 아니다. 파일을 읽고, 시험을 쓰고, 결과를 읽는 사람의 시간은
들어 있지 않다.

| 단계 | 시간 |
| --- | --- |
| select-files, task create·files·review, test create·review·seal | 단계마다 0.2~1.4초 |
| calibrate | 12.0~19.4초 |
| policy | 3.9~6.9초 |
| grant | 0.7~1.7초 |
| run(성공 3회) | 36.9~55.7초 |
| 재실행 거부 | 1.4~4.7초 |
| evaluate | 7.6~17.2초 |
| result | 0.5~3.8초 |

- select-files부터 grant까지는 19~32초, run 하나는 37~56초였다.
- 크기는 요청 3회에 약 25.6 KB, 응답 15~17 KB, 토큰 약 6,100이었다.
- 시간은 호스트 부하에 따라 달라진다(리허설 중 load average 20~60).
- 이미지 준비는 이 표에 없다. Pi 이미지 빌드는 원격 CI에서 35~51초였다.

## 기기에 남는 것과 정리

- **작업 폴더.** 위 폴더 전체다. 일반 리허설 뒤에는 지울 수 있다. 필-1 관찰 중에는 자료 책임자가
  동의된 보관 조건을 확인하기 전에 지우거나 옮기지 않는다.
  - 근거 프로젝트(`project`)는 결과와 기록의 원본이다. 원본·정제 로그를 외부로 옮기지 말고, 승인된
    보관 범위와 30일 이내 삭제 조건을 따른다.
  - `.env`에 키를 두었다면 그 파일을 먼저 지운다. `.env` 키 전달 경로는 실제 리허설에서 확인하지 않았다.
- **계정 홈의 호스트 키와 기록.** `goppi task policy`가 처음 만든다.
  - 위치: macOS는 `~/Library/Application Support/Goppi/authorizations`, Linux는
    `~/.local/state/goppi/authorizations`
  - 키와 소비 기록이 들어 있다.
  - 재시도를 위해 지우거나 되돌리지 않는다.
- **Docker 이미지.** `goppi-pi:1.8.0`과 Node 이미지다. 끝난 뒤 지워도 된다(`docker image rm`).
- **정리되지 않은 확인 자원.** `task policy`의 확인이 강제 종료됐다면 남을 수 있다. 이름이
  `goppi-capability-<id>-workspace`·`-holder`인 볼륨과 컨테이너다. 그 이름만
  `docker container rm --force`와 `docker volume rm`으로 지운다.
