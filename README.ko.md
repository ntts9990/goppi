<div align="center">

<h1><picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/brand/goppi-lockup-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="assets/brand/goppi-lockup-light.svg">
  <img alt="Goppi" src="assets/brand/goppi-lockup-light.svg" width="400">
</picture></h1>

**goppi는 에이전트가 바꾼 결과를 검사하는 도구입니다.** 이름이 같은 다른 프로젝트와는 관계가 없습니다.

### 에이전트 변경, 채택 전에 근거를 확인하세요.

검토한 사례와 신뢰하는 로컬 검증기를 준비하세요. 지원되는 기준선과 후보를 하나의 봉인된 계획에서
비교해 개선·회귀·미실행과 한계를 확인합니다.

**미출시 `0.0.2` 소스 미리보기 · 로컬 CLI · MCP는 기본 읽기 전용 · 기본 실행은 Native**

[![CI](https://github.com/ntts9990/goppi/actions/workflows/ci.yml/badge.svg?branch=main&event=push)](https://github.com/ntts9990/goppi/actions/workflows/ci.yml)
[![Source: 0.0.2 candidate](https://img.shields.io/badge/source-0.0.2%20candidate-f59e0b)](#프로젝트-상태)
[![Node.js 24 | 26](https://img.shields.io/badge/Node.js-24%20%7C%2026-339933?logo=nodedotjs&logoColor=white)](docs/SUPPORT_MATRIX.md)
[![License: Apache--2.0](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

**[합성 예제 실행](#빠른-시작)** · [워크플로 선택](#지원하는-워크플로) ·
[에이전트와 사용](#에이전트와-사용) · [문서](#문서)

[English](README.md) · **한국어**

</div>

> **goppi holds the reins. eosa audits the ride.**
> goppi는 고정된 조건에서 에이전트 평가를 실행하고 근거를 기록합니다. 짝 도구
> [eosa](https://github.com/ntts9990/eosa)(PyPI `eosa`)는 goppi export를 독립적으로 읽고 그 근거를
> 점검합니다. 두 도구는 늘 같은 버전 번호로 함께 배포합니다. goppi는 eosa 없이도 동작합니다.
>
> 함께 쓰는 버전:
>
> | goppi | eosa |
> | --- | --- |
> | `0.0.2` (npm `@ntts9990/goppi`) | `0.0.2` (PyPI `eosa`) |

단일 사례 답안 평가는 별도 경로입니다. 생산자를 실행하거나 인증하지 않고 답안 출처를 증명하지
않으며 쌍대 효과를 입증하지 않습니다. 평가 실행기 지원 범위는 CLI/MCP 접근 범위보다
좁습니다([지원 범위](docs/SUPPORT_MATRIX.md)).
Goppi는 관측 결과·미실행·불확실성을 구분해 보여줍니다. 근거는 로컬에 남고 채택·병합·되돌리기
결정은 사용자에게 남습니다.

> [!NOTE]
> **이 README는 아직 공개하지 않은 `0.0.2` 소스 후보를 설명합니다.** GitHub Release나 npm
> 패키지에 이 명령들이 포함됐다고 주장하지 않습니다. 아래 워크플로는 이 체크아웃을 빌드하세요.
> 후보 tarball은 관리자가 파일과 SHA-256을 함께 제공한 검토자만 사용할 수 있습니다.
> 패키지 사본은 `goppi --version`과 `goppi --help`를 확인하고 그 안의 문서를 따르세요.

## 빠른 시작

macOS 또는 Linux가 필요합니다. 설치된 CLI는 Node.js **24 또는 26**(24.x·26.x의 모든 릴리스)에서
동작하고, 25·27 등 다른 major는 `NODE_VERSION_UNSUPPORTED`로 거부합니다. 소스에서 빌드하려면
Node.js **26** 또는 Node 24의 **24.11.0 이상**과 pnpm **9.15.9**가 필요합니다. 개발 기준 버전은
`.nvmrc`의 **26.14.0**입니다. WSL2는 아직 검증하지 않은 호환 경로이며 native Windows는 지원하지 않습니다. 아래 절차로 소스 체크아웃을 빌드하세요.
native 실행에는 nodejs.org 공식 바이너리나 nvm·fnm이 설치한 것처럼 libnode를 실행 파일 안에 담은
Node.js가 필요합니다. macOS Homebrew의 `node`는 libnode를 자기 옆에서 불러오므로
`NODE_EXECUTABLE_LOCATION_DEPENDENT`로 거부합니다. [지원 범위](docs/SUPPORT_MATRIX.md)를 참고하세요.
패키지 후보를 검토할 때는 관리자가 제공한 tarball과 SHA-256을
[Quickstart 안내](docs/QUICKSTART.md)에 따라 확인합니다. 이 명령은 새 `goppi-try/` 디렉터리를 만들고 모델 API 키 없이
결정적인 native 예제를 실행합니다.

```sh
git clone https://github.com/ntts9990/goppi.git
cd goppi
pnpm install --frozen-lockfile --ignore-scripts
pnpm run build
node dist/cli.mjs try --human
```

결과의 첫 두 줄은 정확히 다음과 같습니다.

```text
Result: classification indeterminate; observed change better; 36 paired / 0 missing (synthetic example, not model or harness evidence)
Authority: human_review required; merge authorized false; revert authorized false
```

생성된 fixture에서는 후보가 더 나았지만 confirmation이 꺼져 있으므로 판정은
`indeterminate`입니다. 36개 쌍은 단계별 사례 단위이지 고유 사례 36개가 아닙니다. 데모의 성공은
로컬 워크플로가 완료됐음을 보여줄 뿐, 실제 에이전트나 하네스의 개선을 증명하지 않습니다.

소스 체크아웃에서 저장 보고서를 읽습니다.

```sh
cd goppi-try
node ../dist/cli.mjs report --run try-1 --human
```

[Quickstart 안내](docs/QUICKSTART.md)는 각 필드와 부작용, 복구 경로, 합성 fixture에서 직접 검토한
평가로 옮기는 방법을 설명합니다.

## Goppi를 쓰는 이유

- **관측한 실패에서 시작합니다.** 승인된 explore 셋을 실행하고 현재 기준선을 살펴본 뒤, 실제
  실패를 비교할 변경의 구체적인 목표로 삼습니다.
- **어떤 producer의 최종 답안 하나도 검사합니다.** 검토한 binary 사례 하나를 정확한 UTF-8
  final-message 파일 하나에 결속하면 Goppi는 producer를 시작하거나 통합하지 않고 로컬 검증기를 실행합니다.
- **같은 조건에서 비교합니다.** 평가셋, split, 검증기, 설정, 반복, 기준선, 후보를 검토 가능한
  paired 근거로 결속합니다.
- **불확실성과 권한을 드러냅니다.** 누락 작업, 검증기 실패, 불완전 실행, 판정, 사람의 결정
  권한을 human 출력과 canonical JSON에서 서로 분리합니다.

## 작동 방식

```mermaid
flowchart LR
    A[검토한 단일 사례 spec] --> D[검토된 로컬 평가]
    V[별도 검증기] --> D
    B[승인된 explore 범위] --> E[기준선 관측]
    V --> E
    E --> F[범위가 작은 하네스 변경]
    F --> G[봉인된 paired 실행]
    D --> H[저장 근거와 명시적 한계]
    E --> H
    G --> H
    H --> I[사람의 결정]
```

Goppi는 제출된 답안 bytes를 평가하거나 지원하는 runner를 실행할 수 있습니다. 변경안을 직접
작성할 필요는 없습니다. 사람이나 다른 에이전트가 변경을 작성하면 Goppi가 평가 조건을 보존하고
그 결과가 뒷받침하는 내용을 보고합니다.

<a id="choose-your-route"></a>
<a id="supported-workflows"></a>

## 지원하는 워크플로

실제로 가진 근거에 맞는 경로를 선택하세요.

| 하려는 일 | 지원 범위 | 시작 안내 |
| --- | --- | --- |
| 전체 흐름 실행 | 생성된 native `better` fixture, 모델 호출 없음, 합성 paired 결과만 생성 | [`goppi try --human`](docs/QUICKSTART.md) |
| 과거 코딩 과제의 작업 세계 초안 | 기준 커밋의 읽기 전용 문맥과 분리된 모델·수용 시험 초안. 에이전트·시험 실행 없음 | `goppi world --help` |
| Goppi가 만들지 않은 답안 하나 평가 | 검토한 binary 사례 하나, 정확한 final-message 파일 하나, 선언된 control 두 개, 신뢰하는 비격리 CommonJS 검증기 | [단일 사례 답안 평가](docs/OPERATOR_ANSWER_ASSESSMENT.md) |
| 현재 실패 찾기 | 별도로 승인한 범위와 입력에 결속된 실행 grant를 사용하는, 지원되는 native baseline runner | [첫 평가](docs/FIRST_OWN_EVALUATION.md) · [기준선 탐색](docs/BASELINE_DISCOVERY.md) |
| 하네스 변경 비교 | 봉인된 native paired plan, 더 강한 자원 격리가 필요할 때는 명시적 Docker 경로 | [Native 평가](docs/LOCAL_NATIVE_EVALUATION.md) · [Docker 평가](docs/LOCAL_DOCKER_EVALUATION.md) |
| 에이전트가 저장 근거 읽기 | 로컬 CLI 또는 기본 read-only 도구를 제공하는 로컬 stdio MCP | [MCP와 run 접근](docs/MCP.md) |
| 과제 하나를 실제 모델로 실행 | 자기 Git 저장소와 봉인한 수용 시험, 본인 키로 Z.ai Coding Plan `glm-5.3-flash` 시도 한 번, 로컬 미검증 판정 | [task 경로 첫 실행](docs/TASK_QUICKSTART.md) |
| 다른 도구에 근거 전달 | Baseline·paired-run exchange와 서로 분리된 과거 operator-answer·검토 기반 답안 exchange. 두 답안 형식은 각각 다섯 파일 결속을 가짐 | [Baseline export](docs/BASELINE_DISCOVERY.md) · [Paired export](docs/PAIRED_EXPORT.md) · [답안 exchange 형식](docs/OPERATOR_ANSWER_EXCHANGE_PROFILE.md) |

로컬의 단일 부모 수정 커밋을 쓰려면 `goppi world draft --fix <커밋> --problem <관측한 문제> --action <재현 행동> --expected <요구 결과>`를 실행하세요. 기본 JSON은 평가 대상 에이전트에게 줄 **기준 커밋 문맥만** 담습니다. `--view review`는 기준 수정을, `--view probe`와 `--view acceptance`는 각각 고유 digest가 있는 모델 진단·수용 시험 초안을 보여 줍니다. 검토용 보기를 에이전트에게 주면 안 됩니다. 제한된 검색은 `src/`의 시험·검증기·fixture·숨김·비공개 경로를 제외하고 파일 경로·digest·관련 줄 번호만 내며 코드 줄 원문은 내지 않습니다. `search_scope.complete`가 `false`면 관련 파일을 모두 찾았다고 해석하지 마세요. 이 경로는 아직 승인 전 초안이며 기준 커밋만 있는 작업공간이나 참조 수정 격리를 만들지 않습니다. 수용 시험 초안은 실행·독립 승인 전입니다. 에이전트나 검증기도 시작하지 않습니다.

명시적인 상태 가설 하나는 `goppi world predict --help`의 운영자용 명령으로 기록할 수 있습니다. 상태 이름·시작값(모르면 생략)·행동 후 예상값·기준 소스 경로와 줄·결과 확인 방법을 받습니다. Goppi는 소스 줄을 기준 Git blob과 전체 파일 명부의 digest에 묶지만 코드 본문은 출력하지 않습니다. 상태값과 사용자 요구와의 관계는 **운영자의 선언**이며 소스 줄만으로 그 뜻이 입증되지 않습니다. 결과는 해시로 묶인 미승인 초안이고 행동·수용 시험은 실행되지 않습니다. 짧은 `goppi task` 흐름이 완성되기 전의 고급 진단 명령입니다.

같은 과제 옵션에 `goppi world materialize --output <새 절대 경로>`를 쓰면 기준 tree와 일치하는 별도 Git 작업공간을 만듭니다. 영수증은 참조 수정 객체가 없고 원본 remote도 없음을 확인합니다. 첫 프로필은 일반 파일만 받아 symlink·submodule·위험한 경로·과대한 tree를 거부합니다. 그래도 `answer_leakage_review:not_performed`, `filesystem_isolation:not_established`, `context_delivery:not_attempted`입니다. 이 명령만으로 파일의 답안 누출을 감사하거나 에이전트를 시작·격리하지 않습니다.

검토자는 같은 과제 옵션으로 `goppi world exposure`를 실행할 수 있습니다. 작업공간에 들어갈 기준 tree의 일반 파일 **전체**를 경로·모드·Git blob ID·크기·원본 SHA-256으로 나열하며, 추적된 시험·숨김 파일도 포함합니다. 이 목록은 `human_content_review_required`, `answer_leakage_review:not_performed`인 검토용 자료입니다. 파일 본문에 답안이 있는지 자동 판정하거나 작업공간 바깥의 에이전트 접근을 확인하지 않으므로 평가 대상 에이전트에게 전달하지 마세요.

후보에게 보여 줄 파일을 고르는 초안은 같은 과제 옵션에 `goppi world select-files --include <기준-파일-또는-디렉터리/>`를 하나 이상 더해 만듭니다. 디렉터리는 끝에 `/`를 붙입니다. JSON은 정확한 기준 blob, 전체 노출 명부 digest, 선택에서 보류한 경로를 나열합니다. 첫 코딩 프로필은 시험·검증기·fixture·숨김·비공개 이름과 함께 **비 ASCII 경로도 보수적으로 보류**합니다. **운영자 전용 읽기 초안**이며 보류 경로 이름이 있으므로 평가 대상 에이전트에게 전달하지 마세요. 걸러진 작업공간이나 내용 승인도 아닙니다. 실행 전 선택 파일의 본문과 에이전트 접근 경계를 검토해야 합니다. 현재 `world materialize`는 여전히 기준 tree 전체를 만듭니다.

초안에서 별도 Git 작업공간을 만들려면 같은 과제 옵션과 `--include` 선택, 초안의 `content_digest`를 `--scope-digest`로, 새 절대 경로를 `--output`으로 주고 `goppi world make-workspace`를 실행합니다. Goppi는 선택을 다시 계산해 digest가 바뀌면 거부합니다. 영수증은 원본과 다른 파생 Git tree·선택 파일 수를 밝히며 보류 경로 이름은 넣지 않습니다. 작업공간의 합성 저장소에는 선택한 기준 blob만 있고 원본 remote·참조 수정 객체는 없습니다. `content_digest`는 작업공간 위치를 빼고, `workspace_binding_digest`는 그 위치를 묶습니다. **내용 검토·에이전트 접근 승인·호스트 격리는 여전히 완료되지 않았습니다.** 이 명령은 에이전트나 시험을 실행하지 않습니다. `world materialize`는 계속 전체 기준 tree를 만듭니다.

`goppi task create --help`는 이 선택과 작업공간을 **과제 ID 하나**로 잇는 첫 경로입니다. 원본·근거 프로젝트·작업공간 루트 디렉터리가 이미 존재하고 서로 분리돼 있어야 하며, 검토한 `select-files` digest를 받습니다. 과제 ID는 무작위로 만들며 `--task <ID>`는 근거 프로젝트에 이미 저장된 ID의 재시도에만 씁니다. 출력 전에 중단되면 `task list`로 근거 프로젝트의 ID를 찾습니다. `task show`는 저장 상태를 읽고, `task check`는 파일 바이트와 Git 이력을 다시 확인한 뒤 **본문 검토·독립 수용 시험·실행 정책 중 남은 조건**을 알리며 차단합니다. 생성이 중단돼도 완전한 작업공간이면 원본 저장소 없이 `task resume`으로 이어받고, 부분 작업공간은 보존해 점검하게 합니다. 기준 수정은 비공개 프로젝트 intent에만 있고 공개 과제 view와 후보 작업공간에는 없습니다. `task test review`는 호출자가 선언한 approve/hold 판단을 기록하고 `task test seal`은 그 시험을 보정 전에 고정합니다. 이 둘은 독립 검토자의 신원을 입증하지 않으며, 어떤 `task` 명령도 에이전트를 실행하거나 후보 접근을 허가하지 않습니다. MCP `goppi_list_tasks`와 `goppi_get_task`도 같은 application 상태를 읽습니다.

선택한 과제에서는 `goppi task files --project <근거-디렉터리> --task <ID>`로 후보 파일의 정확한 경로와 해시를 봅니다. 표시된 작업공간의 각 파일을 열어 본문을 검토한 다음 `goppi task review`에 `--manifest <digest>`, `--decision acceptable|hold`, `--review-file <비공개-절대-JSON-경로>`를 주면 판단이 한 번 기록됩니다. 입력 파일은 소유자만 읽는 0600 일반 파일이고 `{"schema":"goppi.task_world_file_review_input.v1","reviewer_label":"...","reason":"..."}`를 담습니다. 사유를 명령 인자에 넣지 않습니다. 이는 **호출자의 검토 선언**이며 검토자 신원이나 본문 안전성을 독립적으로 증명하지 않습니다. `task check`는 현재 파일 바이트와 Git 이력을 다시 읽고, 작업공간이 바뀌면 긍정 선언을 오래된 것으로 표시합니다. 이 기록이나 check 통과는 후보 접근·에이전트 실행 허가가 아닙니다.

파일 검토 후에는 요구와 시험의 Node ESM 스크립트 둘, `image_repo_digest`, `timeout_ms`, `author_label`을 `goppi.task_world_acceptance_input.v2` 형식의 소유자 전용 JSON 파일에 적습니다. `exercise_script`(구동)는 `/work`의 후보 코드를 실행하고 관측한 것만 출력합니다. 숨은 `judge_script`(판정)는 그 뒤 별도 컨테이너에서 그 관측(`/work/stdout`, `/work/stderr`, 구동이 어떻게 끝났는지 적은 `/work/observation.json`)만 읽고 판정 줄을 출력합니다. 이미지에는 보정의 적대적 control이 쓰는 Node `module.registerHooks`(Node 22.15.0과 23.5.0에서 추가)가 있어야 하며, 없으면 보정은 unknown으로 남습니다. `test_script` 하나를 담은 `goppi.task_world_acceptance_input.v1` 파일은 거부합니다(`test_profile_retired`). 그 은퇴한 profile은 숨은 시험을 후보 코드와 같은 프로세스에서 실행했습니다. `goppi task test create --project <근거-디렉터리> --task <ID> --file <비공개-절대-JSON-경로>`를 실행합니다. `task test list`로 중단된 ID를 찾고, `task test show --private`의 두 스크립트는 평가 측에서만 봅니다. 별도 표기의 검토자가 `goppi.task_world_acceptance_review_input.v2` 파일로 `task test review`를 기록합니다. 이 파일은 `exercise_reports_observations_only: true`도 선언합니다. 구동이 판정, 통과·실패 토큰, 그것을 뜻하는 종료 코드, 기대값을 출력하지 않는다는 뜻입니다. `task test seal`로 승인 버전을 고정합니다. 시험을 바꾸면 새 ID를 만듭니다. 보정 전 상태는 **`sealed_uncalibrated`**입니다. 표기와 노출 여부는 로컬 선언이므로 서로 다른 사람이나 패치 미열람을 증명하지 않습니다.

로컬 보정에는 원본·근거 디렉터리와 분리한 소유자 전용 `--workspace-root`가 필요합니다. 0600 JSON 입력 파일에 `schema: "goppi.task_world_calibration_input.v1"`, `known_wrong_commit`, `known_wrong_reason`, `alternative`를 기록합니다. 대안은 사전에 고른 직접 자식 커밋(`kind: "commit"`, `commit_oid`) 또는 이유가 붙은 `kind: "not_available"` 선언이며, 모두 검토자 표기·`reviewed_before_candidate: true`를 요구합니다. `goppi task test calibrate --project <근거-디렉터리> --task <ID> --test <시험-ID> --workspace-root <비공개-디렉터리> --file <비공개-절대-JSON-경로>`로 봉인 시험을 기준본·참조 수정·오답과 선택적 대안에 각각 구동 후 판정으로 실행합니다. 조작된 시험이 걸리는 control도 실행합니다. known-wrong 커밋이 바꾼 파일 가운데 구동이 처음 ES 모듈로 import하는 파일을 시험 제한 시간만큼 느리게 하거나 import되는 중에 exit 0으로 끝나게 한 오답은 여전히 거부돼야 하고, accept 판정 줄을 담은 위조 관측은 판정이 거부해야 합니다. 이 control은 그 적재 하나만 바꿉니다. 그래서 보정이 확인하는 것은 바뀐 파일의 첫 ES 모듈 적재가 그만큼 늦거나 거기서 끝나는 후보를 시험이 어떻게 다루는지뿐입니다. 다른 곳에서 늦거나 끝나는 후보는 확인하지 않습니다: import 뒤에 부르는 함수, known-wrong 커밋이 바꾸지 않은 모듈, 바뀐 파일의 뒤 적재(두 번째 인스턴스나 다른 바뀐 파일 뒤), 데이터로 읽거나 CommonJS로 적재하는 바뀐 파일, 느린 `require(esm)` 적재, `/work` 밖으로 복사해 적재한 사본, 워커 스레드·자식 프로세스. `process.exit`를 막는 구동도 확인하지 않고, 시간 창과 시간 초과를 구별하지 못하며, 두 control이 구동이 실행한 코드에 닿았는지도 기록하지 않습니다. 그런 시험은 시험 검토가 걸러야 합니다. 선택 파일을 32개보다 많이 바꾸는 known-wrong 커밋은 거부합니다. control의 구동이 판정 프로토콜 이름을 출력해도 보정이 실패합니다. `goppi task test result --project <근거-디렉터리> --task <ID> --test <시험-ID>`는 Docker를 실행하지 않고 공개 상태를 재생합니다. `--private`는 시험 원문 근거를 내보내므로 평가 측에서만 사용합니다. 통제가 모두 맞아도 **`controls_match_local_unverified`**이며 검토자 신원·사전 독립성을 증명하거나 에이전트 실행을 허가하지 않습니다. `task check`는 계속 차단됩니다.

`task show`·`task check`와 MCP `goppi_get_task`는 과제의 단일 Pi 시도에 대한 **실행 관문**도 하나 알립니다. 정책 없음, 정책 준비됨, Docker 시도 없는 1회용 grant claim, 진행 중·다른 호스트 소유·회수 필요인 시도, 결과가 붙은 기록된 시도, 그리고 저장 기록을 이 과제·이 빌드에 대해 검증할 수 없을 때의 `execution_evidence_invalid`입니다. live 시도는 아래의 `goppi task run`이 시작하며, 시도를 시작하는 MCP 도구는 없습니다. `goppi task policy --project <근거-디렉터리> --task <ID> --policy-file <비공개-절대-JSON-경로>`는 0600 `goppi.task_world_execution_policy_input.v2` 파일(시험 ID, Pi·게이트웨이 이미지 digest, 모델, 허용 새 경로, 수치 한도, 선언 보고 비용; `goppi task --help` 참고)로 Z.ai Coding Plan에서 live 모델 `glm-5.3-flash`로 돌리는 **live** 단일 시도 정책을 준비합니다. 은퇴한 `glm-5.3` 등 다른 모델을 적은 파일은 호스트를 확인하기 전에 거부합니다. 준비되지 않았거나 다른 정책으로 이미 시도를 예약한 과제(같은 호스트에서 같은 파일로 다시 실행하면 기록된 정책과 그 시도가 이미 어떤 상태인지를 답함), live 작업공간 초기 한도(4 KiB 페이지 기준 64 MiB, 디렉터리를 포함한 5,000개 항목)를 넘는 파일, 후보 UID 61000인 운영자, 그리고 Docker 컨텍스트의 로컬 Engine API와 tmpfs 작업공간 볼륨(만들고 측정한 뒤 삭제)을 확인하는 무공급자 기능 검사를 통과하지 못한 호스트를 거부합니다. 모든 digest를 직접 계산하고 운영자 UID·호스트·Docker 데몬을 계정의 호스트 키로 묶으며 공급자에 접촉하지 않습니다. `goppi task grant --project <근거-디렉터리> --task <ID> --authorization-file <비공개-절대-JSON-경로> --grant-out <새-절대-JSON-경로>`는 `goppi.task_world_execution_authorization_input.v1` 선언(표기, 24시간 이내 만료, 정책과 같은 요청 한도, 정책 이하의 선언 보고 비용, 두 가지 명시적 확인)을 봉인된 1회용 grant로 새 0600 파일에 기록합니다. 선언 보고 비용은 한도가 아닙니다. live 시도는 보고 비용을 재지 않고 그 값에서 멈추지도 않으며, 보고 비용은 공급자 청구 상한도 아닙니다. 시도가 지키는 것은 요청 수, 요청 크기, 요청마다 요구할 수 있는 출력 토큰, 작업 시간, 작업공간입니다. 2026-11-23(UTC)에 확인했을 때 Z.ai는 추론 토큰도 요청당 출력 한도 안에서 셌습니다(`reasoning_effort: high`의 `glm-5.3-flash`가 한도 64에서는 생성 토큰 64개, 그중 추론 62개에서 멈췄고, 한도 2048에서는 완료 토큰 283개 가운데 278개가 추론이었음). 그래서 이 한도는 응답마다 추론을 포함한 생성 토큰 전체를 묶습니다. gateway는 요청의 상한을 검사할 뿐이고, 공급자가 그 상한을 지키는 데 기댑니다. `--grant-out`의 디렉터리는 이미 있어야 하고, 본인 소유의 `0700`이어야 하며, 경로에 심볼릭 링크가 없어야 하고(macOS의 `/tmp`는 `/private/tmp`로 가는 링크), 근거 프로젝트·원본 저장소·과제 작업공간의 안도 아니고 그것들을 품는 상위 디렉터리도 아니어야 합니다. 예: `mkdir -m 700 ~/goppi-authorizations` 후 그 안의 새 파일 경로를 줍니다. 종료 코드 0은 선언이 기록됐다는 뜻이지 독립 승인이 아니며 아무것도 소비하지 않습니다. 정책과 grant 파일을 직접 확인하고, 실행 환경이나 근거 프로젝트의 0600 `.env`에 `GLM_API_KEY`를 둔 뒤(키를 받는 옵션은 없습니다) `goppi task run --project <근거-디렉터리> --task <ID> --workspace-root <비공개-0700-디렉터리> --grant-file <grant-파일>`을 실행합니다. claim 전에 grant와 정책을 계정·호스트·Docker 데몬에 대해, 과제 준비, 시도 루트, 자격 증명의 존재와 형식, 호스트 기능 검사, 고정 이미지와 Pi 버전을 확인합니다. 여기서 거부되면 `grant_consumed: false`, `provider_contact: not_contacted`와 고칠 전제 조건을 알립니다(종료 코드 3). 여기 있는 호스트 기록으로 grant가 소비되지 않았음을 보일 수 없으면 대신 `grant_consumed: null`을 알리고, 기록이 소비를 보여 주면 `true`를 알립니다. 정책을 봉인한 것과 다른 계정·호스트·호스트 키에서 실행했거나, 검증된 grant나 live 정책이 시도를 가리키지 않는 경우가 그렇습니다. 정책을 봉인한 것과 다른 계정·호스트·호스트 키에서는 프로젝트에 claim이 없는 동안 `task show`·`task check`·`task result`·MCP `goppi_get_task`가 시도를 `decided_on_policy_host`로 알리고 과제가 준비되면 다음 행동은 `run_on_policy_host`이며(기록된 grant가 만료됐으면 `recorded_grant_expired`와 `create_new_task`), `task recover`는 `grant_consumed: null`을 알립니다. 이 빌드가 더 시작하지 않는 모델로 봉인한 live 정책(2026-11-23에 은퇴한 `glm-5.3`을 적은 정책 v2)은 그대로 읽힙니다. `task policy`·`task grant`는 이런 정책을 호스트 탐침 전에 `policy_model_retired`로 거부하고, `task run`도 프로젝트에 claim이 없으면 자격 증명 확인·claim 전에 그렇게 거부합니다. 그래서 이 거부로는 grant가 소비되지 않으며, 새 과제만 실행할 수 있습니다. 기록이 검증되고 프로젝트에도 이 계정의 호스트 기록에도 시도의 claim이나 소비가 보이지 않는 동안에는, 모든 view가 그 시도를 `model_retired`와 `create_new_task`로 알립니다. 이전 빌드가 이미 claim·소비·실행한 시도는 기록된 대로 읽힙니다. 모든 `policy_model_retired` 거부와, grant가 소비된 뒤의 모든 `task run` 거부는 과제 view의 다음 행동(`preserve_evidence`나 `resolve_unstarted_claim` 등)을 그대로 알려 명령과 view가 같은 답을 냅니다. 읽을 수 없는 정책·인가 파일과 준비되지 않은 과제는 그보다 먼저, 각자의 고칠 단계와 함께 거부됩니다. 그다음 계정의 호스트 기록과 프로젝트에 grant를 claim하므로 그 뒤로는 무엇이 일어나도 grant는 소비된 상태입니다. 검토한 파일을 `--workspace-root` 아래 비공개 시도 복사본으로 옮기고, 키를 혼자 가진 게이트웨이가 CONNECT relay를 거쳐 `api.z.ai:443`에만 닿는 상태에서 Pi를 UID 61000·네트워크 없음으로 실행합니다. 공급자 접촉(`not_contacted`, `contact_unknown_after_forward`, 상태 코드가 붙은 `http_response_received`), 모델 완료, 게이트웨이의 자격 증명 검사(Q5), 작업공간 한도와 수집, grant 소비 여부, 다음 행동을 따로 알리며, 응답을 모르는 채 전달된 교환은 다시 시도하지 않습니다. `grant_consumption`은 `consumed`·`not_consumed`·`unknown`이며, `unknown`은 소비된 것으로 보고 그 grant에 기대지 말아야 하며, 다시 시도하려고 호스트 인가 상태(키나 기록)를 지우거나 바꾸거나 복원하지 않아야 합니다. grant가 소비되지 않았음은 정책을 봉인한 곳의 호스트 기록만 보여 줄 수 있고, 그 기록이 그대로 남아 있는 동안 그곳의 실행은 소비된 grant를 공급자 접촉 전에 거부합니다. 종료 코드 0은 HTTP 2xx·완료된 모델 턴·깨끗한 자격 증명 검사로 끝난 실행의 영구 종료 기록을 읽었다는 뜻일 뿐(작업공간 한도와 수집은 보고만 하고 판정에 넣지 않음) 수용이나 청구 금액이 아니며, 그 밖은 3, Ctrl-C·SIGTERM으로 시도를 정리한 뒤에는 130·143입니다. `task show`·`task result`·MCP `goppi_get_task`도 같은 live 차원을 알리고, grant가 소비된 뒤에는 같은 다음 행동을 알립니다. 패키지 설치본 점검은 이 순서를 자격 증명 없는 `task run` 거부까지만 확인하며, 공급자를 쓰는 전체 설치본 순서는 따로 승인된 실제 리허설에서만 검증합니다. fixture 공급자 리허설은 시험이 쓰는 application API에만 있으며, 모델을 호출하지 않아도 정책의 단일 시도를 소비합니다. `goppi task recover --project <근거-디렉터리> --task <ID>`는 기록된 owner 프로세스가 이 호스트에서 사라진 시도를 처리합니다. 시도의 컨테이너를 멈추고 결과를 기록하며 게이트웨이 장부(live 시도는 relay와, 그 holder를 시작한 프로세스만 수집하는 작업공간도)를 수집하고 정리합니다. Pi·게이트웨이·relay를 다시 시작하지 않고 공급자를 호출하지 않으며, 시작 뒤의 결과는 `outcome_unknown_after_start`로 남습니다. 기록된 owner PID의 프로세스가 이 호스트에 있거나 owner가 다른 호스트에서 기록됐으면 회수를 거부합니다. 정리나 변경분이 끝나지 않은 기록된 시도도 그 조건에서만, 회수 잠금 안에서 바꾸고, 그 밖에는 Docker 없이 저널로 답합니다. 과제가 있는지만 확인하므로 무관한 수용·보정 기록이 무효여도 회수가 막히지 않습니다. 시도를 아직 결론 내지 못하면 시작 의도나 ID 기록 전 생성 가능성이 남아 정지를 확인할 수 없을 때 `STOP_UNCONFIRMED`를 알립니다. 공급자 지출이 계속될 수 있습니다. Docker 장애가 일시적이면 회수를 다시 실행합니다. 호스트 신원이 바뀌었거나 다른 호스트가 소유한 시도는 [운영 절차](docs/OPERATIONS_RUNBOOK.md#task-pi-foreign-host-recovery-limit)를 따릅니다. Goppi는 그 호스트의 자원을 중단하지 않습니다. 계속 막히면 프로젝트 근거를 보존하고 기록된 Docker Engine에서 이 시도의 소유 label이 붙은 컨테이너를 확인해야 합니다. ID가 기록되기 전에 이름이 바뀐 컨테이너라도 전체 소유 label·역할·이미지가 정확히 하나 일치하면 중지할 수 있습니다. 0건·복수는 미확인으로 남고 반복 회수만으로 시도가 결론 나지 않을 수 있습니다. `CONCLUSION_PENDING`은 정지는 기록됐지만 장부·receipt·변경분이 미완료인 상태이며, 회수를 다시 실행해 기록을 마칩니다. 기록된 시도의 변경분은 누구의 것인지 귀속되지 않습니다. view는 `patch_receipt`와 `acceptance_run`도 알립니다. `goppi task evaluate --project <근거-디렉터리> --task <ID> --workspace-root <평가자-전용-디렉터리>`는 허용 경로 안의 변경분으로 끝난 시도(live 시도는 완전한 공급자 턴, 요청 자체의 게이트웨이·relay 프로그램, 한도 안에서 수집된 작업공간도 필요)를 봉인하고, 봉인된 수용 시험을 한 번 실행합니다. 봉인 바이트를 적용한 복사본에서 구동을 읽기 전용·네트워크 없는 컨테이너로 돌리고, 그 컨테이너를 지운 뒤 구동의 관측만 담은 다른 컨테이너에서 판정을 돌립니다. 모델·공급자·grant는 쓰지 않습니다. 평가자 디렉터리는 이미 있는 소유자 전용 디렉터리여야 하고 프로젝트·원본·과제 작업공간·Pi 시도 복사본과 겹치지 않아야 하며, 이어서 하는 실행은 처음 루트로만 재개합니다. 시작하지 않았다고 증명된 실행만 다시 시도하며(구동은 최대 세 번, 한 구동의 관측에 대한 판정도 최대 세 번), 감시자가 실패해 `transport_failed`로 기록된 실행과 시작 뒤 Ctrl-C로 멈춘 실행(판정은 unknown)을 비롯한 그 밖의 실행은 최종입니다. 종료 코드 0은 수용이 아니라 실행이 기록됐다는 뜻이므로 판정은 JSON의 `acceptance_run`으로 읽습니다. `goppi task result --project <근거-디렉터리> --task <ID>`는 Docker 호출이나 쓰기 없이, 원본과 작업공간이 지워진 뒤에도 과제 결과를 냅니다. view, 시도의 근거와 변경 경로, 패치 봉인과 수용 판정·사유 코드, `world_prediction: not_bound`, 판정의 `limits`가 들어 있습니다. MCP `goppi_get_task`는 같은 결과를 agent 결과(`goppi.agent_result.v1`, 판정·한계·다음 행동을 담음)의 subject로 돌려주고, `task result --json-envelope`도 그 agent 결과를 냅니다. `task show --human`은 같은 문장을 냅니다. accept는 `observed_accept_local_unverified`에 머물고 병합 권한을 만들지 않습니다(`merge_authorized: false`). 후보 코드는 판정 옆에서 실행되지 않으므로 판정을 쓰거나 판정 스크립트를 읽을 수 없습니다(`verdict_integrity: candidate_code_outside_judge_container`). 그러나 구동의 출력은 후보 코드가 정합니다. 공개 요구문 등으로 기대 관측을 아는 후보는 기능을 구현하지 않고 그 관측을 출력할 수 있습니다. 추측하기 어려운 관측을 시험하고, 패치를 검토하고, 코드가 평가 중임을 알아챌 수 있다는 점을 염두에 두세요. 은퇴한 profile의 봉인 시험이 있는 과제는 `profile_retired`(다음 행동 `create_new_task`)이며, journal에 있는 실행만 `candidate_code_shares_test_process`로 재개하고 새 실행은 시작하지 않습니다. MCP로 평가하는 도구는 아직 없습니다.

평가자는 `task result`에만 `--private`를 더해 검증된 후보 stdout·stderr의 정확한 base64와 stdout 도착 색인을 읽을 수 있습니다. 같은 OS 사용자에게 로컬 근거를 명시적으로 공개하는 경로일 뿐 인증이나 권한 부여가 아니며, 후보에게 전달하면 안 됩니다. `--human`, `--json-envelope`, 페이지 옵션과 함께 쓸 수 없습니다. MCP·공개 JSON·human 출력·결과 페이지는 계속 공개 candidate-output 상태·크기·봉인 기록 digest만 냅니다.

별도로 중단된 코딩 시도 뒤에는 같은 과제 옵션과 `--workspace <생성한 작업공간>`으로 `goppi world delta`를 실행할 수 있습니다. 기준 tree와 작업공간의 모든 일반 파일을 읽어 추가·수정·삭제 경로의 전후 해시·모드를 보고하며, 작업공간의 쓰기 가능한 Git 메타데이터는 판정에 쓰지 않습니다. 변경이 없으면 `no_changes_observed`, 다르면 `unattributed_workspace_delta`입니다. 어느 쪽도 이 작업공간이 기준에서 시작했는지, 누가 수정했는지, 에이전트·시험이 실행됐는지, 스캔 중 다른 작성자가 없었는지, 참조 수정에 접근할 수 없었는지는 확인하지 않습니다. 링크·특수 파일·위험한 경로·과대한 입력은 부분 성공으로 표시하지 않고 거부합니다.

`goppi world check-docker --help`는 선택적인 **모델 없는 Docker 배선 진단**을 안내합니다. 소스 저장소와 서로 분리된 기존 두 디렉터리(시도 영수증 저장소·작업공간 루트) 및 로컬에 준비된 정확한 이미지 RepoDigest를 받아 Goppi가 기준본을 만들고, 고정된 두 파일 수정의 Docker 시도와 변화를 JSON 또는 `--human`으로 보여 줍니다. `world show-attempt`는 저장된 Docker 시도를 새 실행 없이 읽습니다. AI 에이전트나 수용 시험은 실행하지 않고, 수정 생산자의 독점성이나 최종 결과 봉인도 증명하지 않습니다. 실행 불가 시 새 시도 ID가 필요한지 기존 시도 기록을 살펴야 하는지 구분해 표시합니다. 이 진단은 향후 코딩 과제 전체 흐름의 준비 검사이며 그 흐름의 완료가 아닙니다.

성공한 진단의 `goppi world show-check --project <영수증-디렉터리> --attempt <ID>`는 시도와, 기록된 경우 두 파일 변화 및 Docker 영수증 digest를 묶은 불변 로컬 관측을 함께 읽습니다. 원본 저장소와 작업공간을 지운 뒤에도 영수증 디렉터리만 읽습니다. 기록의 `producer_authenticity:not_established`는 생산자를 인증하지 못했다는 뜻이며, AI 에이전트 결과나 독립 승인 수용 판정이 아닙니다. 기존 `world show-attempt`·`world show-observation` 명령으로 원본 기록도 따로 읽을 수 있습니다. 성공한 시도에 관측이 아직 없다면 근거를 보존하고 잠시 뒤 다시 확인합니다.

AI 클라이언트는 CLI의 `--project`와 같은 영수증 디렉터리에 MCP 서버를 연결한 뒤 읽기 전용 MCP 도구 `goppi_get_world_check`로 Docker 시도와 관측 상태를 한 번에 확인할 수 있습니다. 이 도구는 새 코딩 시도를 시작하거나 에이전트 실행·수용을 입증하지 않습니다.

**선택적 퍼스트파티 분석:** [eosa](https://github.com/ntts9990/eosa)는 별도 앱으로
지원되는 Goppi export를 읽습니다. [기준선 감사](https://github.com/ntts9990/eosa/blob/main/AGENT_USAGE.md#audit-a-completed-goppi-baseline-as-common-evidence)와
[짝지은 궤적 분석](https://github.com/ntts9990/eosa/blob/main/AGENT_USAGE.md#compare-a-goppi-paired-trajectory) 안내를 따르세요.
Goppi는 eosa 설치 없이 동작하고 다른 소비자도 같은 export 계약을 쓸 수 있습니다.
eosa의 분석은 원래 생산자를 인증하거나 변경 채택을 승인하지 않습니다.

Runner 지원 범위는 에이전트 접근 범위보다 의도적으로 좁습니다. 이 소스 후보는 새 native baseline·
paired 실행에 Pi `1.5.0`을 사용합니다. Pi `0.84.4`와 `1.3.0`의 기록은 읽을 수 있지만 업그레이드 뒤에는 새 실행이나
재개를 할 수 없습니다. Claude Code에는 문서화된 profile의 opt-in baseline-only preview가
있습니다. 다른 클라이언트는 CLI나 설정된 MCP로 근거를 읽을 수 있지만, 그것만으로 지원되는 평가
runner가 되지는 않습니다. [지원 및 신뢰 표](docs/SUPPORT_MATRIX.md)를 확인하세요.

Native 실행은 macOS와 Linux에서 신뢰하는 로컬 프로세스로 동작합니다. 시간과 출력 한도는 적용하지만
메모리, CPU, PID, 파일시스템, 네트워크 격리는 제공하지 않습니다. Native 실행과 live
baseline·cycle·paired 실행에서는 평가받는 모델의 프로세스가 provider 키를 환경으로 받고 네트워크를
씁니다(Docker 경로는 bridge 네트워크). 그래서 그 프로세스는 키를 읽어 어디로든 보낼 수 있습니다.
Goppi의 누출 검사는 저장하는 출력만 봅니다. 저장할 출력에 키가 보이면 그 출력을 남기기 전에
`CREDENTIAL_LEAK_DETECTED`로 멈춥니다. 검사는 키를 원문으로, 대소문자와 상관없이, hex(일반적인
오프셋 열 dump 포함)·UTF-16으로, 인코딩된 글의 어디에서 시작하든 base64로 찾습니다. 두 겹까지의
JSON·퍼센트 이스케이프 안의 키,
줄바꿈·터미널 이스케이프 코드·공백·구두점·zero-width 문자로 나뉜 키, 앞이나 뒤가 세 글자까지 잘린
키, `id.secret` 키의 반쪽 하나, 한 스트림 끝과 다음 스트림 시작에 걸친 키도 찾습니다. 터미널 제어
시퀀스의 길이에는 상한이 없습니다. 그 시작이 경계 검사의 제한된 범위 밖에 있으면 검사를 통과시키지
않고 검사 불완료로 보고해 원문 출력을 보류하거나 실행을 멈춥니다. 더 짧게 잘린 키, 다른 글로
나뉘거나 스트림 셋 이상에 걸친 키, 다른 방식(base32, gzip, `\x` 이스케이프 등)으로 인코딩하거나
암호화한 키는 찾지 못합니다. WSL2는 Linux 경로를 실행할 수 있지만 아직
검증하지 않았고, native Win32는 거부합니다. 명시적 Docker 경로는 더 강한
자원 격리를 제공하지만 호스트, 운영자, Docker daemon은 여전히 신뢰합니다. 모든 컨테이너는
`--pull never`로, Goppi가 확인한 로컬 이미지에서만 만듭니다. 그 사이 이미지가 지워지면 Docker CLI의
레지스트리 자격증명으로 받아 오지 않고 create가 실패합니다. Docker CLI 20.10 이상이 필요합니다.
시도의 receipt는 컨테이너 출력을 프로세스가 쓴 바이트로 해시합니다. 그 바이트 그대로 보관하는 것은
수용 시험의 출력과, 실패 증거로 남기는 격리 JSON producer의 잘못된 출력입니다. 수용 시험의 판정은
그 바이트가 UTF-8일 때만 읽고, 아니면 `invalid_output`입니다. 다른 역할의 출력이 UTF-8이 아니면 그
역할의 실패로 끝납니다. task-world Pi 시도도 후보의 출력을 그 바이트 그대로 로컬 시도 저널에 남기고,
작업 결과에는 그 상태·크기·digest만 나옵니다. 시도의 gateway가 받은 provider 자격 증명 값이 그
출력에 위 누출 검사가 찾는 모양으로 보이거나 검사를 완료할 수 없으면 digest만 남깁니다. 이 build의
fixture 시도 gateway는 받는 값이 없습니다. gateway가 값을 받은 시도는 평가하지 않습니다
(`provider_profile_not_enabled`).
그 패치와 수용 시험 출력은 검사 없이 저장되기 때문입니다. 저장소 속 비밀 같은 다른 값은
거르지 않으므로, 증거 디렉터리는 저장소와 같은 비공개 자료로 다룹니다. 실행기가 출력을
기록하기 전에 사라지면 그 출력은 남지 않습니다.

과거 isolated producer checkpoint는 바이트를 바꾸지 않고 계속 읽습니다. 다만 v1에는 인증된 자격 증명
검사 통과 기록이 없으므로 live 재개는 `PRODUCER_CREDENTIAL_SCAN_UNATTESTED`로 멈춥니다. Offline
조회는 저장 결과를 고치지 않고 해당 stage를 `source_binding: unavailable`과
`incomplete_scored_source`로 표시합니다.

이 경로의 평가·진단·수용 시험 컨테이너는 작업 시간 한도를 컨테이너 시작부터 세므로 느린 시작이
한도를 쓰지 않습니다. Docker의
start CLI는 컨테이너가 언제 시작했고 프로세스가 언제 끝났는지 알려 주지 않습니다. 그래서 Goppi는
컨테이너 생성 시각부터 그 컨테이너의 사건을 구독하고(`docker events --since`), 한도를 직접
집행하고 판정합니다. Docker가 `create` 사건을 Docker CLI 한도 안에 재생해 준 뒤에만 시작을
보내고, `start` 사건이 오면 자기 단조 시계로 한도를 세며, `die` 사건이 오면 한도를 해제합니다.
실행은 한도가 `die` 사건과 호출자·출력 소비자의 중단보다 먼저 울렸을 때만 `timeout`입니다. 그래서
`timeout`은 사건 전달에 드는 몇 ms만큼 한도보다 짧을 수 있습니다. Docker Desktop에서
120번 측정했을 때 `start` 사건은 작업의 첫 출력 뒤 중앙값 2.2ms, 최대 18.3ms에 도착했고 먼저
온 적은 없었습니다. 한도가 멈춘 실행은 이 지연과 kill만큼 한도를 넘어 실행될 수 있습니다. kill이
성공하면 최대 Docker CLI 한도이고, 실패하면 아래의 제거나 마지막 kill이, 그마저 실패하면 회수가 멈출
때까지입니다. 시작을 기다리는 시간은 Docker CLI 한도와 작업 한도 중 큰 값으로 묶이고, Docker
Desktop이 바인드 마운트 컨테이너의 시작을 붙잡는 시간은 한도가 아니라 이 대기에 들어갑니다. 그 보류는 측정
120회에서 최대 4.2초, 이전 측정에서 6.85초와 7.9초, 설치본 e2e에서 30.10초였고, 50.8초
붙잡힌 다른 시작 뒤에서 17.1초를 기다린 일도 있었습니다. 시작 사건이 시간 안에 오지 않거나 사건 감시자가
먼저 끝나면 실행을 바로 멈춥니다. Docker가 시작하지 않았다는 증명이 있을 때만 `start_failed`로
기록합니다. 증명은 시작을 보내지 않았거나, 감시자가 시작 없이 제거를 봤거나, Docker가 시작 실패를 보고한
것입니다. 그 밖에는 시작했을 수 있는 작업이 한도를 받지 못했으므로 `transport_failed`로
기록합니다. attach 시작 호출의 상한은 이 대기와 작업 한도의 합입니다. 감시자는 컨테이너 생성 시각에서
Docker 시계로 정한 `--until`(시작 대기, 작업 한도, 그 앞뒤 Docker 호출들의 한도, 아래의 늦은 OOM
보고 대기)에 Goppi가 죽어도 끝납니다. 이미지·마운트 inspect, create, kill, rm 같은 다른 Docker
호출은 각자 Docker CLI 한도를 따릅니다. 만든 컨테이너는 Docker가 여전히 이 시도의
것(이름·이미지·라벨)이고 아직 시작하지 않았다고 보고할 때만 시작합니다. Docker가 다른 것이나 이미 시작된
것으로 보고하면 시작하지 않습니다. v1·v2 실행은 `CONTAINER_IDENTITY_MISMATCH`로
답하고, 이 시도의 컨테이너가 실행 중이면 kill해 회수에 맡깁니다. v3·v4 실행은 마운트 검사가
`MOUNT_POLICY_MISMATCH`로 답하고, 이 시도의 컨테이너를 제거한 뒤 시도를
`interrupted_before_start`로 기록합니다. 형식이 깨진 답은 모든 버전에서
`CONTAINER_IDENTITY_MISMATCH`이고, inspect가 실패하거나 컨테이너가 없는 v1·v2
실행은 시작을 보내지 않고 `start_failed`로 기록합니다. 실행은 컨테이너가 멈춘 것을 관측했거나
Docker가 제거를 확인한 뒤에만 결론을 기록합니다. kill 뒤에도 실행 중이거나 inspect할 수 없는
컨테이너는 제거하며, 시작하지 않은 컨테이너는 Docker가 이미 받은 시작을 늦게 처리할 수 있으므로 결론 전에
제거합니다(start 호출을 죽인 뒤에도 12번 중 5번은 8–1,084ms 뒤 시작했습니다). Docker는 이런
늦은 시작을 제거보다 앞선 사건으로 남기므로, 마지막 inspect와 제거 사이에 시작한 실행은
`start_failed`가 아니라 `transport_failed`로 기록합니다. 이 receipt에는
Docker가 보고하지 않은 시작 시각이 없으므로, 시작 시각으로 시작한 실행을 세는 판독(예: 로컬 A/A
보증)은 이를 시작하지 않은 실행으로 셉니다. Goppi가 보내지 않은 SIGKILL의 종료 상태 137로 끝난
프로세스는 Docker가 OOM 종료를 보고할 때만 `oom`으로 기록합니다. Docker는 containerd의 OOM 사건을
종료와 따로 처리할 때만 보고하고, 그 사건은 종료 뒤에 올 수 있습니다. 그때 Docker 24 이상은
`State.OOMKilled`를 정하고 `oom` 사건을 남기며, 그보다 앞선 판은 사건만 남깁니다. 그래서 Goppi는
이렇게 멈춘 컨테이너를 최대 2초 두고, 그 컨테이너의 `oom` 사건을 보고로 받아 기다림을 끝냅니다. 과제의
Pi 시도는 사건을 감시하지 않으므로 2초를 다 기다립니다. 사건이 없으면 같은 실행의 `State.OOMKilled`를
한 번 더 확인한 뒤 컨테이너를 제거합니다. 그래도 Docker가 설명하지 않은 강제 종료는 `completed`가
아니라 `killed_cause_unknown`으로 기록합니다. 원인은 Docker가 보고를 잃은 OOM 종료, 호스트의 다른
프로세스, 또는 작업 자신의 종료 상태 137일 수 있습니다. 다른 종료 상태로 끝난 프로세스는 Docker가 첫
inspect 뒤에야 컨테이너 안의 OOM 종료를 보고해도 자기 종료대로 기록합니다. 원인을 찾으려면 컨테이너를
돌리는 기계의 커널 로그(Linux는 `journalctl -k`나 `dmesg`, macOS는 Docker Desktop의 가상 머신)에서 OOM
종료를, 그리고 컨테이너를 멈춘 다른 클라이언트를 확인합니다. 메모리가 더 필요한 Docker 사이클은
`resources.memory_bytes`를 올린 새 실행이 필요하고, 과제의 Pi 시도는 메모리 한도가 고정돼 있습니다. 끝을
관측하지 못하면 아무것도 기록하지 않고 컨테이너를 마지막으로 한
번 더 kill한 뒤 시도를 회수에 맡기며, 그 kill마저 실패하면 회수 전까지 실행될 수 있습니다. Docker
호출은 그때 Docker context가 가리키는 daemon을 쓰므로, 실행 중이나 회수 전에 context를
바꾸면 다른 daemon에 컨테이너가 없다는 답을 끝으로 볼 수 있습니다. 그러면 시도는 결론나 이후 회수가 다시
보지 않지만, 처음 daemon의 컨테이너는 손으로 멈출 때까지 계속 실행됩니다(v1·v2 에이전트는 키와
네트워크를 가진 채). 호스트 이름이 바뀐 뒤 시작한 프로세스는 이전 이름으로 기록된 시도를 다른 호스트의 것으로
보고 읽기만 합니다.

<a id="ai-agent-workflow"></a>
<a id="agent-use"></a>

## 에이전트와 사용

터미널 접근이 있는 에이전트는 CLI로 저장 근거를 읽을 수 있습니다. 설정된 로컬 MCP 서버는
기본적으로 read-only 도구를 제공하며, attached evaluation은 명시적으로 활성화해야 합니다.

에이전트 작업 예시:

> 저장된 Goppi run 목록을 보고 `<run-alias>`를 검사해. 근거 종류, lifecycle 상태, classification,
> observed change, missing evidence, 한계, 기록된 다음 행동을 보고해. 없는 필드는 unknown으로 남겨.
> 평가를 시작하거나 재개하지 말고, 실행 grant를 소비하거나 merge/revert 권한을 주장하지 마.

CLI 시작점:

```sh
goppi run list --human
goppi run show --run <run-alias> --human
```

Goppi 밖에서 만든 최종 답안이라면 instruction, 비공개 자료, CommonJS 검증기, 정답·오답
control, 최종 답안 전체를 프로젝트 상대 경로의 UTF-8 파일로 준비합니다. 아래 명령 하나로
canonical 비공개 사례 spec과 검토 대기 자료를 만들며, 검증기나 모델은 시작하지 않습니다.

Codex를 쓴다면 `goppi setup codex --human`으로 현재 저장소에 `$goppi-assessment` 스킬
하나를 설치할 수 있습니다. 이 명령은 안내만 설치하며 Goppi 실행 파일 설치, 사례 발견,
사람 검토 승인, 평가 실행을 대신하지 않습니다.

```sh
goppi assessment author --assessment answer-review-1 \
  --instruction cases/instruction.txt --private-material cases/private-material.txt \
  --verifier cases/verifier.cjs --control-pass cases/known-correct.txt \
  --control-fail cases/known-incorrect.txt --answer answers/final-message.txt --human
```

사람이 에이전트 대화에 기록되지 않는 별도 로컬 터미널에서 비공개 자료를 확인하고 declaration을
완성해야 합니다. 방법은 [단일 사례 안내](docs/OPERATOR_ANSWER_ASSESSMENT.md)를 따릅니다.
사람 검토와 별도 실행 결정 뒤에만 다음 명령을 사용합니다.

```sh
goppi assessment review --assessment answer-review-1 \
  --declaration .goppi/authoring/offline-assessment-declaration-answer-review-1.json --human
goppi assessment execute --assessment answer-review-1 --human
goppi assessment show --assessment answer-review-1 --human
```

검증기는 일반 파일시스템과 네트워크에 접근할 수 있는 신뢰하는 로컬 코드입니다. Goppi는 모델
credential을 주입하지 않습니다. Reviewer ID는 인증되지 않은 운영자 선언이며 producer와 사례·답안
출처도 증명되지 않습니다. 이 단일 사례 경로는 비교 효과를 주장하지 않습니다.

## 근거와 권한

| 근거 | 확인되는 것 | 확인되거나 허가되지 않는 것 |
| --- | --- | --- |
| 검토된 단일 사례 답안 평가 | 캡처한 final-message 파일 하나가 로컬 검증기와 선언된 control 두 개 아래 binary 사례 하나에서 받은 결과 | Producer 또는 reviewer 신원, 출처 증명, control 보정, 비교 효과, merge 또는 revert |
| 기준선 관측 | 하나의 승인된 범위에서 지원 runner가 만든 결과와 기록된 실패·결측 | 향후 변경의 효과, 일반적 품질, 다시 비용을 쓸 권한 |
| Paired 실행 | 같은 봉인 plan에서 조건을 맞춘 기준선/후보 관측과 결측 | 보편적 개선, 독립 출처 증명, merge/revert 권한 |
| 로컬 무결성과 portable 검증 | 각 형식이 다루는 정확한 기록 파일의 일관성 또는 로컬 인증 무결성 | 독립적인 출처, producer metadata의 진실성, 원격 attestation |
| Classification과 다음 행동 | 선언된 Goppi 정책의 결과와 기록된 검토 단계 | 자동화된 사람의 결정. Confirmation은 기본적으로 꺼져 있음 |
| Runner-reported 비용 중단 | 이 워크플로의 runner-reported 추정치에 적용한 한도 | Provider 청구 한도 또는 최종 청구액 증명 |

False, unknown, missing, verifier failure, incomplete execution은 서로 다른 상태입니다. 명령이
정상 종료했다는 것은 계약된 결과가 만들어졌다는 뜻이며 그 결과를 승인으로 바꾸지 않습니다.
도구 사이에서 근거를 전달할 때 baseline-only export, 단일 사례 답안 평가, paired 비교를 구분하세요.

## 프로젝트 상태

Goppi는 Apache-2.0 라이선스의 공개 전 소프트웨어입니다. 이 체크아웃은 아직 공개하지 않은 소스
후보 패키지 버전 `0.0.2`를 선언하며, 버전 계약이 없는 `0.x` surface는 바뀔 수 있습니다.
문서화된 버전 계약은 각자 명시한 호환성을 유지합니다. 아직 `0.0.2` GitHub Release나 npm 패키지는
공개되지 않았습니다. 과거 npm `0.0.1` 미리보기는 registry의 기존 MIT 메타데이터로 남아 있지만
현재 지원 배포판은 아닙니다. 현재 소스와 앞으로의 공식 Goppi 배포는 Apache-2.0을 따르며,
제3자 구성 요소는 [고지 문서](THIRD_PARTY_NOTICES.md)에 적힌 각 라이선스를 유지합니다.

프로젝트에는 로컬 quick, full, native acceptance gate가 있습니다. Pull request 검사는 GitHub
호스트 러너에서 Node 26과 Node 24로 quick gate를, Node 26으로 full gate를, macOS에서 Node 26과
Node 24로 packed runtime 검사를 실행합니다(필수 검사는 `Quality / Linux`, `Full / Linux`,
`Packed runtime / macOS`). native acceptance·Docker job은 수동입니다.
자동 검사가 green이어도 acceptance gate가 통과했다는 뜻은 아닙니다. 합성 fixture는 워크플로 동작을 검증하며 모델 효과,
도입, 투자 수익, 통계 보정을 증명하지 않습니다.

## 문서

| 하려는 일 | 안내 |
| --- | --- |
| 합성 결과 이해 | [Quickstart](docs/QUICKSTART.md) · [예제 해석](docs/PREVIEW_EXAMPLE.md) |
| 과제 하나를 실제 모델로 실행 | [task 경로 첫 실행](docs/TASK_QUICKSTART.md) |
| 첫 실제 기준선 실행 | [첫 평가](docs/FIRST_OWN_EVALUATION.md) · [기준선 탐색](docs/BASELINE_DISCOVERY.md) |
| 다른 에이전트의 최종 답안 하나 평가 | [단일 사례 답안 평가](docs/OPERATOR_ANSWER_ASSESSMENT.md) |
| 하네스 변경 비교 | [Native 평가](docs/LOCAL_NATIVE_EVALUATION.md) · [Docker 평가](docs/LOCAL_DOCKER_EVALUATION.md) |
| AI 클라이언트 연결 | [MCP 설정과 신뢰 경계](docs/MCP.md) |
| 근거 export | [Baseline export](docs/BASELINE_DISCOVERY.md) · [Paired export](docs/PAIRED_EXPORT.md) · [과거·검토 기반 답안 exchange](docs/OPERATOR_ANSWER_EXCHANGE_PROFILE.md) |
| 측정과 보고서 해석 | [측정 profile](docs/MEASUREMENT_PROFILES.md) · [보고서 schema](docs/REPORT_SCHEMA.md) · [제품 계약](docs/PRODUCT_CONTRACT.md) |
| 기록 백업·재개·복구 | [관측 저장](docs/OBSERVATION_STORAGE.md) · [운영 runbook](docs/OPERATIONS_RUNBOOK.md) |

## 개발

고정된 Node와 pnpm 버전을 사용하세요. 위 자동 CI badge는 quick gate만 나타냅니다.

```sh
pnpm run quality:quick
```

변경한 동작과 호출 경로의 테스트를 먼저 실행합니다. 영향 범위에 따라 full 또는 설치본
acceptance를 선택하며, 자세한 기준은 아래 로컬 CI 문서를 따릅니다.

[기여 안내](https://github.com/ntts9990/goppi/blob/main/CONTRIBUTING.md) ·
[로컬 CI](https://github.com/ntts9990/goppi/blob/main/docs/LOCAL_CI.md) ·
[보안 정책과 비공개 연락처](SECURITY.md)

## 브랜드 asset

[밝은 배경용 lockup](assets/brand/goppi-lockup-light.svg) ·
[어두운 배경용 lockup](assets/brand/goppi-lockup-dark.svg) ·
[Mark](assets/brand/goppi-mark.svg)

## 라이선스

Copyright (c) 2026 ntts9990. [Apache License 2.0](LICENSE)에 따라 라이선스됩니다. 제3자 고지는
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)에 기록합니다.
