<div align="center">

<h1>goppi</h1>

**에이전트가 바꾼 것을 채택하기 전에, 나빠진 변경을 걸러냅니다.**

[![npm](https://img.shields.io/npm/v/%40ntts9990%2Fgoppi?label=npm&color=cb3837)](https://www.npmjs.com/package/@ntts9990/goppi)
[![Node.js 24 | 26](https://img.shields.io/badge/Node.js-24%20%7C%2026-339933?logo=nodedotjs&logoColor=white)](docs/SUPPORT_MATRIX.md)
[![CI](https://img.shields.io/github/actions/workflow/status/ntts9990/goppi/ci.yml?branch=main&event=push&label=CI)](https://github.com/ntts9990/goppi/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

[English](README.md) · **한국어**

사람용: [goppi 설치](#goppi-설치). 에이전트에게 맡겨도 됩니다. 안내 주소와 부탁할 말을 이렇게 보내세요.

</div>

```text
https://github.com/ntts9990/goppi/blob/main/AGENT_USAGE.md
goppi 설치하고 되는지 보여 줘.
```

<div align="center">

에이전트용: [AGENT_USAGE.md](https://github.com/ntts9990/goppi/blob/main/AGENT_USAGE.md)를 먼저 읽으세요. 일마다 쓸 명령과, 결과를 읽는 방법이 있습니다.

[빠른 시작](#빠른-시작) · [기능](#기능) · [지원 환경](#지원-환경) ·
[MCP와 에이전트](#ai-에이전트에서-쓰기-mcp) · [문서](#문서)

</div>

## goppi가 하는 일

goppi에는 명령이 두 개 있습니다. `goppi`는 비교를 실행합니다. `eosa`는 그 결과를 검사합니다.

`goppi`는 변경 전과 변경 후를 실행합니다. 같은 사례와 같은 검증기를 씁니다. 그리고 달라진 점을 기록합니다.

`eosa`는 끝난 평가 파일을 읽고 파일에 적힌 수 가운데 일부를 실제 행과 대조합니다. 예를 들어 Promptfoo의 성공·실패·오류 수와 Langfuse CLI가 가져온 항목 수를 대조합니다. DeepEval 파일에서는 사례마다 통과 여부가 적혀 있을 때 통과·실패 사례 수를 대조합니다. 지표별 합계는 대조 범위에 들지 않습니다. 파일만으로 알 수 없는 것도 알려 줍니다. 실제로 그렇게 실행했는지는 확인하지 못합니다. 모델, 네트워크, 자격 증명은 쓰지 않습니다.

| 지금 상황 | 설치할 것 |
| --- | --- |
| 에이전트의 프롬프트나 설정을 바꿨다 | `goppi`와 `eosa` (기본) |
| 비교만 하고 싶다 | `goppi`만 |
| DeepEval, Langfuse, Promptfoo 결과 파일만 있다 | `eosa`만 |

`goppi try`와 `goppi gate`는 `eosa`가 설치되어 있으면 v4 내보내기와 `eosa` 검사를 자동으로 실행합니다. 결론 한 줄, 까닭, 다음 행동, 저장된 `eosa` JSON 파일 위치만 보여 주며 원문 JSON을 화면에 쏟지 않습니다. `eosa`가 없으면 `goppi try`는 `eosa not checked`를 보여 주고, `goppi`와 `eosa`의 앞 두 자리 버전이 다르면 검사하지 않고 까닭과 실제로 찾은 `eosa` 경로를 알립니다. `goppi gate`에서는 둘 다 거부(종료 코드 3)합니다.

goppi는 병합을 승인하지 않습니다. 사람이 결정합니다.

## goppi 설치

`goppi`에는 Node.js 24.x 또는 26.x가 필요합니다. 26.x에서는 26.15.1 이상을 쓰세요. `eosa`에는 [uv](https://docs.astral.sh/uv/)가 필요합니다. Python 3.12 이상이 없으면 uv가 내려받습니다.

macOS와 Linux에서는 세 가지 방법 가운데 하나로 설치합니다.

**`goppi`와 `eosa` (기본)**

```sh
npm install -g @ntts9990/goppi@latest
uv tool install eosa@latest
```

**`goppi`만**

```sh
npm install -g @ntts9990/goppi@latest
```

**`eosa`만**

```sh
uv tool install eosa@latest
```

PATH에 uv 디렉터리가 없다는 경고가 나오면 `uv tool update-shell`을 실행하고 새 터미널을 엽니다.

파일 형식별 검사 명령은 [지원 형식](https://github.com/ntts9990/eosa/blob/main/README.ko.md#지원-형식)에 있습니다.

`goppi`(선택적으로 `eosa` 포함)를 설치했으면 나빠진 예제를 실행합니다. API 키는 필요하지 않습니다. 실행하는 데 1~3분이 걸릴 수 있습니다. 컴퓨터가 바쁘면 더 걸립니다.

```sh
goppi try --scenario worse --human
```

명령 하나로 합성 비교 실행, v4 내보내기, 설치된 `eosa check-result` 검사까지 끝내고, 원문 `eosa` JSON은 `goppi-try/.goppi/eosa-checks/try-1.json`에 저장한 뒤 결론 한 줄, 까닭, JSON 경로, 다음 행동을 보여 줍니다. `eosa`가 설치되어 있으면 `Result: worse; gate rejected; eosa checked`가 나오고, `goppi-try` 안에서 `goppi gate --run try-1 --human`을 실행하면 종료 코드 3으로 거부합니다. `eosa`가 없으면 `eosa not checked`와 설치 방법을 알립니다. `goppi try`의 종료 코드 0은 승인이 아닙니다.

## 에이전트에게 설치 맡기기

Ubuntu 24.04나 26.04에서는 Claude Code나 Codex 같은 코딩 에이전트에게 설치를 맡길 수 있습니다.
다음 요청을 붙여 넣으세요.

```text
이 Ubuntu에 릴리스에 고정된 설치 스크립트로 goppi를 설치해 줘.
https://raw.githubusercontent.com/ntts9990/goppi/v0.0.7/scripts/install-ubuntu.sh
내려받아 내용을 읽은 뒤 sudo 없이 내 계정으로 bash로 실행해. 이 스크립트는 apt로 Ubuntu 패키지
libatomic1과 python3를 설치할 때만 sudo를 써. sudo를 직접 실행하거나 비밀번호를 입력하지 마. 그런
단계에서 멈추면 스크립트가 출력한 명령을 내게 보여 주고, 내가 실행했다고 말할 때까지 기다린 뒤 설치
스크립트를 다시 실행해. 끝나면 스크립트가 `export PATH=...` 줄을 출력했다면 그 줄을 먼저 실행하고,
새 디렉터리에서 `goppi try --human`을 실행해 첫 두 줄을 보여 줘. 어느 단계든 실패하면 멈추고 오류
출력을 그대로 보여 줘.
```

직접 실행하려면:

```sh
wget -nv -O install-ubuntu.sh https://raw.githubusercontent.com/ntts9990/goppi/v0.0.7/scripts/install-ubuntu.sh && bash install-ubuntu.sh
```

옵션이 없으면 `goppi`와 `eosa`를 함께 설치합니다. 하나만 설치하려면 `--only goppi`나 `--only eosa`를 붙이세요. `--only eosa`에는 Node.js가 필요하지 않습니다. Python 3.12 이상이 있으면 관리자 권한도 필요하지 않습니다.

`goppi`를 설치할 때는 `libatomic1`이 없으면 먼저 설치합니다. 이 패키지나 아래의 `python3`를 설치할 때만 sudo 비밀번호를 물을 수 있습니다.
동작하는 Node.js 24.x, 또는 26.15.1 이상의 26.x를 사용합니다.
Node.js가 없으면 홈 디렉터리에 Node.js 26.15.1을 설치합니다.
`eosa`에 필요한 uv가 없거나 0.4.0보다 오래됐으면 홈 디렉터리에 내려받습니다. Python 3.12 이상이 없으면 Ubuntu의 `python3`를 `apt-get`으로 설치합니다. 관리자 권한이 없으면 실행할 명령을 출력하고 멈춥니다.

설치 스크립트는 26.15.1보다 오래된 Node.js 26을 거부합니다.
`--node` 없이 실행할 때 이 버전을 찾으면 goppi를 설치하기 전에 코드 7로 종료합니다.
수정된 버전을 설치하려면 `bash install-ubuntu.sh --node 26`을 실행하세요. Node.js 24를 선택하려면 `--node 24`를 사용하세요.
설치 스크립트는 이전 버전의 파일을 보존합니다. 이전 버전도 이 스크립트로 설치했다면 `node`, `npm`, `npx` 링크를 새로 설치한 Node.js를 가리키도록 갱신합니다.

설치 스크립트는 `goppi`를 설치한 다음 `goppi try`를 실행합니다. 1~3분이 걸리고, 컴퓨터가 바쁘면 더 걸립니다. PATH에서 여전히 이전 Node.js 26을 먼저 찾으면 코드 8로 종료합니다.
`export PATH=...` 명령이 출력되면 goppi를 사용하기 전에 실행하세요. 자세한 내용은 `bash install-ubuntu.sh --help`로 확인하세요.

## 왜 goppi인가

에이전트는 자기 변경이 더 낫다고 말할 수 있습니다. goppi는 그 주장을 변경을 채택하기 전에, 직접
검토한 사례와 신뢰하는 로컬 검증기로 확인합니다. 기준선과 후보를 하나의 봉인된 계획에서 실행하고
개선·회귀·미실행·한계를 서로 다른 결과로 보고합니다. 근거는 내 컴퓨터에 남고, 병합과 되돌리기는
사용자가 결정합니다.

goppi는 이름이 같은 다른 프로젝트와 관계가 없습니다.

## 빠른 시작

macOS 또는 Linux와 nodejs.org·nvm·fnm에서 받은 Node.js **24.x, 또는 26.15.1 이상의 26.x**가 필요합니다.

[goppi 설치](#goppi-설치)의 명령으로 goppi를 설치합니다. `goppi-try` 안에 있으면 `cd ..`로 나옵니다.
그다음 나아진 예제를 실행합니다.

```sh
goppi try --dir goppi-better --human
```

`goppi try`는 디렉터리 하나에 예제 하나만 둡니다. 그래서 이 명령은 새 `goppi-better/` 디렉터리를
만들고, 모델 호출과 API 키 없이 결정적인 합성 비교를 실행한 뒤 v4 내보내기와 설치된 `eosa check-result`
검사까지 한 번에 마칩니다. 호환되는 `eosa`가 설치되어 있으면 요약 줄은 다음과 같습니다.

```text
Result: better; gate human_review_required; eosa checked (synthetic example, not model or harness evidence)
Reason: improvement_met (held_in); eosa check passed and agreed with goppi.
Eosa JSON: .../goppi-better/.goppi/eosa-checks/try-1.json
Next: Inspect the stored report and the saved eosa JSON before deciding whether to adopt the change. Merge is not authorized.
Authority: human_review required; merge authorized false; revert authorized false
```

`eosa`가 없으면 `eosa not checked (eosa_not_found)`와 설치 방법을 알리고, `goppi gate`는 종료 코드 3으로 거부합니다. 호환되는 `eosa`가 통과하고 양측 결과가 일치할 때만 `goppi gate`가 종료 코드 4(`human_review_required`)를 내며, 이때도 병합 권한은 발급하지 않습니다. 실행이 성공하면 로컬 워크플로가 동작한다는 것을 보여 줄 뿐, 실제 에이전트나 하네스가 나아졌다는 뜻은 아닙니다.

저장된 보고서를 읽습니다.

```sh
cd goppi-better
goppi report --run try-1 --human
```

보고서에는 봉인된 비교 질문, 단계별 집계, 주의 사항, 한계가 표시됩니다. 기존 자기 개선 관문 예제(`measurement_policy.v2`)를 실행하려면 `goppi try --dir goppi-policy --scenario policy-better --human`을 사용하세요.

다음으로 [Quickstart 안내](docs/QUICKSTART.md)에서 각 필드와 부작용, 복구 경로, 이 fixture에서 직접
검토한 평가로 옮기는 방법을 확인하세요.

<details>
<summary>소스에서 빌드</summary>

빌드에는 Node 26의 26.15.1 이상 또는 Node 24의 24.11.0 이상과 pnpm 9.15.9가 필요합니다. 개발
기준 버전은 `.nvmrc`의 26.15.1입니다. Node 26에는 Corepack이 없으므로 pnpm이 없다면
`npm install -g pnpm@9.15.9`로 설치하세요.

```sh
git clone https://github.com/ntts9990/goppi.git
cd goppi
pnpm install --frozen-lockfile --ignore-scripts
pnpm run build
node dist/cli.mjs try --human
cd goppi-try
node ../dist/cli.mjs report --run try-1 --human
```

</details>

## 기능

- **키 없이 바로 실행합니다.** `goppi try`는 기준선과 후보를 비교하는 합성 cycle 전체를 로컬에서
  실행합니다.
- **현재 실패를 찾습니다.** 승인한 explore 셋에서 지원 에이전트를 실행해 개선하려는 기준선을
  기록합니다.
- **같은 조건에서 비교합니다.** 평가셋, split, 검증기, 설정, 반복, 기준선, 후보를 하나의 봉인된
  paired 계획에 묶습니다. 기본은 native 실행이고, 선택적인 Docker 경로는 더 강한 자원 격리를
  더합니다.
- **어떤 생산자의 답안 하나도 검사합니다.** 생산자를 실행하거나 통합하지 않고, final-message 파일
  하나를 검토한 binary 사례 하나와 내 검증기로 채점합니다.
- **코딩 과제 하나를 실행하거나 로컬 패치를 제출합니다.** 자기 Git 저장소와 봉인한 수용 시험을
  준비한 뒤, 모델·endpoint·자격 증명을 명시해 Docker에서 시도 한 번을 실행하거나 이미 만든
  로컬 패치를 모델 키 없이 제출합니다. 판정은 로컬 미검증 판정입니다.
- **에이전트가 근거를 읽습니다.** 구조화된 JSON 출력을 내는 CLI와, 기본이 읽기 전용인 로컬 stdio
  MCP 서버를 제공합니다.
- **다른 도구에 근거를 넘깁니다.** 기준선·paired 실행·답안 exchange를 문서화된 계약으로
  내보냅니다.
- **불확실성을 드러냅니다.** False, unknown, missing, 검증기 실패, 불완전 실행은 human 출력과
  canonical JSON에서 서로 다른 상태입니다. 정상 종료가 승인을 뜻하지는 않습니다.

## 지원 환경

| | 지원 | 거부 또는 미검증 |
| --- | --- | --- |
| 운영체제 | macOS, Linux | native Windows는 거부, WSL2는 미검증 |
| Node.js 버전 | 24.x, 또는 26.15.1 이상의 26.x | 26.15.1보다 낮은 26.x와 25·27 등 다른 major: `NODE_VERSION_UNSUPPORTED` |
| Node.js 빌드 | nodejs.org·nvm·fnm, macOS Homebrew(26.15.1에서 시험, 하한을 올리기 전에는 26.15.0에서 시험) | 고정할 수 없는 상대 경로 라이브러리: `NODE_EXECUTABLE_LOCATION_DEPENDENT` |
| 평가 실행기 | [Pi `1.8.0`은 사용자가 설치](docs/QUICKSTART.md#pi-설치)한다. goppi에는 들어 있지 않다. Pi는 새 기준선·paired 실행에 OpenAI 호환 엔드포인트를 사용한다. 비용은 [사용자가 적은 토큰 가격](docs/BASELINE_DISCOVERY.md#토큰-가격과-추론-수준)으로 계산한다. OpenRouter에서는 공급자가 알린 비용을 쓴다. Claude Code는 선택 사항이며 API 키로 native 기준선·paired 실행을 한다. Goppi는 시험한 버전 `2.1.341`~`2.1.356`를 실행한다([버전 목록](docs/SUPPORT_MATRIX.md#claude-code-versions)). | 다른 Claude Code 버전: `CLAUDE_VERSION_UNSUPPORTED`. `claude.ai` 로그인은 아직 지원하지 않는다. 구 Claude preview의 새 호출은 거부한다. Claude Docker 실행과 환경 도구는 지원하지 않는다. 이전 버전의 기준 실행 기록은 읽을 수 있지만, `0.0.6`까지의 비교 실행은 이 버전이 거부한다([버전과 호환성](#버전과-호환성)). CLI·MCP 연결만으로 평가 실행기가 되지는 않는다. |
| 격리 | native는 시간·출력 한도가 있는 신뢰하는 로컬 프로세스, 선택적 Docker 경로는 더 강한 자원 격리 | native 실행에는 메모리·CPU·PID·파일시스템·네트워크 격리가 없음, Docker도 호스트·운영자·daemon은 신뢰함 |

알려진 제약:

- Goppi는 native 실행을 프로젝트 밖에서 시작하지만, 에이전트는 사용자의 권한으로 돕니다. Pi처럼 파일 도구가 있는
  에이전트는 `.goppi`의 숨긴 답과 서명 키를 경로로 열 수 있습니다. Goppi는 이를 알아내지 못합니다. 답을 꼭 숨겨야
  하면 Docker 경로를 쓰세요.

- `0.0.5`부터 Goppi는 Homebrew Node의 libnode를 비공개 실행 파일 스냅샷에 복사합니다.
  Goppi는 라이브러리 다이제스트를 요청과 영수증에 결속합니다.
  라이브러리를 고정할 수 없으면 `NODE_EXECUTABLE_LOCATION_DEPENDENT`로 거부합니다.
  `goppi doctor --human`으로 결과를 확인하세요.
  `0.0.4` 기록에는 이 변경이 없습니다.
  다른 Homebrew 빌드는 검사하지 않았습니다.

- Claude 실행에는 설치된 CLI, 모델, API 키가 필요합니다. 계획에는 키가 들어 있는 변수의 이름만
  남습니다. Goppi는 실행을 시작하기 전에 CLI 버전과 키를 확인합니다.
  Goppi는 `claude.ai` 로그인을 읽거나 복사하지 않습니다. 구독만 있으면 자기 Claude Code 세션에서
  답을 만들고 [외부 제출 방식](docs/EXTERNAL_PAIRED_ASSESSMENT.md)으로 채점합니다.
  macOS와 Linux에서 실제 CLI와 가짜 로컬 공급자로 한 시험은 통과했습니다.
  macOS에서는 실제 API 키로도 작게 확인했습니다(사례 12개, `claude-haiku-5-5`). 청구와 답 품질은 확인하지 않았습니다.
  [Claude native 실행](docs/BASELINE_DISCOVERY.md#claude-native-execution)을 참고하세요.

- native Claude와 native Pi, 실제 Pi baseline·cycle·paired 실행에서는 평가받는 프로세스가 공급자
  키와 네트워크를 사용할 수 있습니다. Goppi는 저장하는 출력에서만 그 키를 검사합니다. 코딩 과제
  시도에서는 Pi가 네트워크 없이 실행되고 게이트웨이만 키를 가집니다.
- 단일 사례 검증기는 일반 파일시스템과 네트워크에 접근할 수 있는 신뢰하는 로컬 코드이며,
  reviewer ID는 인증되지 않은 선언입니다.
- 합성 fixture는 워크플로 동작을 확인할 뿐 모델 품질, 도입 효과, 통계 보정을 증명하지 않습니다.

전체 정책은 [지원 범위](docs/SUPPORT_MATRIX.md)에 있습니다.
[실행과 격리의 경계](https://github.com/ntts9990/goppi/blob/main/docs/EXECUTION_BOUNDARIES.ko.md)는
native와 Docker 실행이 무엇을 신뢰하고 집행하는지 설명합니다.

## AI 에이전트에서 쓰기 (MCP)

기존 에이전트 세션에서 설치된 Goppi CLI를 실행하게 합니다. 에이전트가 평가 명세를 작성하면
`goppi evalset draft --spec <프로젝트의-비공개-파일>`로 전달합니다. 코딩 과제에서는 과제
작업공간의 별도 복사본을 수정한 뒤 `goppi task submit`으로 전달합니다. 같은 세션에서 명령
결과를 읽고 다음 작업을 이어 갑니다. 이 두 명령은 별도 모델 호출, Goppi 공급자 키, 엔드포인트가
필요하지 않습니다. 초안이나 패치를 승인하지도 않습니다. [첫 평가](docs/FIRST_OWN_EVALUATION.md)와
[패치 제출](docs/TASK_QUICKSTART.md)을 참고하세요.

설치한 `0.0.4` 후보는 2026-12-15에 격리된 로컬 설정에서 Claude Code 2.1.341 연결을 확인했습니다. 이것은
그 후보의 기록이며 지금 버전의 확인이 아닙니다. 이 검사는 모델을 호출하지 않았습니다. 그 후보의 Codex와
Cursor 연결은 확인하지 않았습니다. 아래 Codex 명령은 등록 형식 예시입니다.

goppi를 실행하는 프로젝트 디렉터리(예: `goppi-try`)에서 클라이언트에 로컬 MCP 서버를 등록합니다.

```sh
claude mcp add --scope local goppi -- "$(command -v goppi)" mcp --project "$PWD"
codex mcp add goppi -- "$(command -v goppi)" mcp --project "$PWD"
```

도구는 기본적으로 읽기 전용입니다. MCP에는 `evalset draft`나 `task submit` 도구가 없습니다.
서버를 시작할 때 `--allow-execution`을 줄 때만 평가 도구가
열립니다. 이 설정은 goppi 자신의 도구만 제한하며 클라이언트의 터미널이나 다른 권한은 제한하지
않습니다. 터미널이 있는 에이전트는 CLI로 작업을 전달하고 같은 근거를 읽을 수 있습니다.

```sh
goppi run list --human
goppi run show --run try-1 --human
```

에이전트 작업 예시:

> 저장된 Goppi run 목록을 보고 `<run-alias>`를 검사해. 근거 종류, lifecycle 상태, classification,
> observed change, missing evidence, 한계, 기록된 다음 행동을 보고해. 없는 필드는 unknown으로 남겨.
> 평가를 시작하거나 재개하지 말고, 실행 grant를 소비하거나 merge/revert 권한을 주장하지 마.

Codex를 쓴다면 `goppi setup codex --human`으로 현재 저장소에 단일 사례 답안 평가용
`$goppi-assessment` 스킬을 설치할 수 있습니다. [MCP 설정과 신뢰 경계](docs/MCP.md)와
[워크플로와 근거](https://github.com/ntts9990/goppi/blob/main/docs/WORKFLOWS.ko.md#에이전트와-사용)를
참고하세요.

## eosa로 결과 검사하기

> **goppi holds the reins. eosa audits the ride.**
> 각 명령이 하는 일은 [goppi가 하는 일](#goppi가-하는-일)에 있습니다. npm 패키지
> `@ntts9990/goppi`와 PyPI 패키지 [`eosa`](https://github.com/ntts9990/eosa)는 버전 번호를
> 따로 씁니다. 표에는 각 goppi와 함께 나온 eosa가 있습니다.
>
> | goppi | eosa |
> | --- | --- |
> | `0.0.7` (npm `@ntts9990/goppi`) | `0.0.7` (PyPI `eosa`) |
> | `0.0.6` (npm `@ntts9990/goppi`) | `0.0.6` (PyPI `eosa`) |
> | `0.0.5` (npm `@ntts9990/goppi`) | `0.0.5` (PyPI `eosa`) |
> | `0.0.4` (npm `@ntts9990/goppi`) | `0.0.4` (PyPI `eosa`) |
> | `0.0.3` (npm `@ntts9990/goppi`) | `0.0.3` (PyPI `eosa`) |
> | `0.0.2` (npm `@ntts9990/goppi`) | `0.0.2` (PyPI `eosa`) |

두 버전의 셋째 자리는 달라도 됩니다. 함께 쓸 수 있는 짝은 [버전과 호환성](#버전과-호환성)에 있습니다.

eosa의 [기준선 감사](https://github.com/ntts9990/eosa/blob/main/AGENT_USAGE.md#audit-a-completed-goppi-baseline-as-common-evidence)나
[짝지은 궤적 분석](https://github.com/ntts9990/eosa/blob/main/AGENT_USAGE.md#compare-a-goppi-paired-trajectory)부터
시작하세요. 다른 도구도 같은 export 계약을 읽을 수 있습니다. eosa의 분석은 원래 생산자를
인증하거나 변경 채택을 승인하지 않습니다.

## 버전과 호환성

**`0.0.x` 버전은 과거 버전과의 호환성을 유지하지 않습니다**(유지관리자 결정(2026-12-24)).
`0.0.3`을 호환성을 유지하는 첫 버전으로 정한 2026-12-14의 결정을 대신합니다.

- 이전 `0.0.x` 버전의 계획, 정책, 기록, 명령은 다음 버전에서 쓰지 못하게 될 수 있습니다.
  goppi와 eosa가 주고받는 파일도 바뀔 수 있습니다.
- 지금 버전이 옛 파일을 읽더라도 다음 버전도 읽는다는 뜻은 아닙니다. 예를 들어 `0.0.6`은
  `0.0.2`~`0.0.5`에서 끝난 `goppi try` 실행을 읽지만, `0.0.7`은 `0.0.6`까지의 비교 실행을 하나도
  읽지 않습니다. `0.0.5`와 `0.0.6`이 v1, v2 형식으로 내보낸 paired 파일은 `0.0.7`도 읽고, `0.0.2`,
  `0.0.3`, `0.0.4`가 내보낸 것은 거부합니다.

이렇게 하세요.

- **업데이트하기 전에** 시작한 실험을 시작한 버전으로 끝내세요. 버전은 `goppi --version`으로
  확인합니다. 새 버전은 끝나지 않은 실행이나 옛 계획을 거부할 수 있습니다.
- **보관하세요.** `.goppi`를 포함한 프로젝트 폴더 전체를 보관하고, 사용한 버전을 적어 두세요.
- **새 버전이 옛 파일을 거부하면** 파일을 고치지 마세요. 그 파일을 만든 버전으로 읽으세요. 예를 들어
  `npx @ntts9990/goppi@0.0.6`은 설치된 goppi를 바꾸지 않고 `0.0.6`을 실행합니다.
  내보낸 파일을 옛 eosa로 읽을 때는 goppi도 그 버전이어야 합니다. eosa가 `PATH`에 있는 `goppi`로 파일을
  먼저 확인하기 때문입니다. 예를 들어 `0.0.4`가 내보낸 `goppi-export`가 있는 폴더에서 이렇게 실행하세요.

  ```sh
  npx -p @ntts9990/goppi@0.0.4 -- uvx eosa@0.0.4 audit-trajectory --exchange "$(pwd -P)/goppi-export" --json
  ```

- **새 버전으로 이어 가려면** 새 버전이 저장된 실행을 읽을 수 있을 때는 다시 내보내세요. 읽지 못하면
  계획을 새로 만들고 새 이름(alias)으로 실행하세요.
- **함께 쓸 수 있는 goppi와 eosa:** 버전의 앞 두 자리(예: `0.0`)가 같아야 합니다. 셋째 자리는 달라도
  됩니다. 예를 들어 goppi `0.0.5`와 eosa `0.0.6`은 설치한 짝의 검사를 통과했습니다. 다만 `0.0.x`에서는
  앞 두 자리가 같아도 안 될 때가 있습니다. `0.0.7`의
  `goppi try`와 `goppi gate`로 비교를 검사하려면 eosa `0.0.7`이 필요합니다. eosa `0.0.6`은 이 명령이 쓰는
  v4 파일을 읽지 못합니다.
- **짝을 찾으려면** [버전 표](#eosa로-결과-검사하기)의 한 줄을 그대로 쓰세요. 표에 없는 짝에서 eosa가 파일을 거부하면,
  진행 중인 실험을 끝내고 둘 다 최신 버전으로 설치하세요. 새 버전이 저장된 실행을 읽으면 다시 내보내세요.
- **업데이트하기 전에 [변경 기록](https://github.com/ntts9990/goppi/blob/main/CHANGELOG.md)을 읽으세요.**

이 내용은 `0.0.x`에만 해당합니다. `0.1.0`부터 어떻게 할지는 아직 정하지 않았습니다.

## 문서

| 하려는 일 | 안내 |
| --- | --- |
| 합성 결과 이해 | [Quickstart](docs/QUICKSTART.md) · [예제 해석](docs/PREVIEW_EXAMPLE.md) |
| 워크플로 고르기와 근거의 뜻 | [워크플로와 근거](https://github.com/ntts9990/goppi/blob/main/docs/WORKFLOWS.ko.md) |
| 첫 실제 기준선 실행 | [첫 평가](docs/FIRST_OWN_EVALUATION.md) · [기준선 탐색](docs/BASELINE_DISCOVERY.md) |
| 다른 에이전트의 최종 답안 하나 평가 | [단일 사례 답안 평가](docs/OPERATOR_ANSWER_ASSESSMENT.md) |
| 다른 도구가 만든 답안 짝 비교 | [외부 제출 짝 평가](docs/EXTERNAL_PAIRED_ASSESSMENT.md) |
| 외부 실행을 검토·기록하고 공통 짝 입력 내보내기 | [외부 실행 들여오기](docs/EXTERNAL_RUN.md) |
| 하네스 변경 비교 | [Native 평가](docs/LOCAL_NATIVE_EVALUATION.md) · [Docker 평가](docs/LOCAL_DOCKER_EVALUATION.md) |
| 같은 비용에서 점수 비교 | [비용과 점수 보고서](docs/COST_SCORE_REPORT.md) |
| 코딩 과제 하나를 실제 모델로 실행 | [task 경로 첫 실행](docs/TASK_QUICKSTART.md) · [작업 세계 명령 참고서](https://github.com/ntts9990/goppi/blob/main/docs/TASK_WORLD.ko.md) |
| AI 클라이언트 연결 | [MCP 설정과 신뢰 경계](docs/MCP.md) |
| 근거 export | [Baseline export](docs/BASELINE_DISCOVERY.md) · [Paired export](docs/PAIRED_EXPORT.md) · [과거·검토 기반 답안 exchange](docs/OPERATOR_ANSWER_EXCHANGE_PROFILE.md) |
| 측정과 보고서 해석 | [측정 profile](docs/MEASUREMENT_PROFILES.md) · [보고서 schema](docs/REPORT_SCHEMA.md) · [제품 계약](docs/PRODUCT_CONTRACT.md) |
| 신뢰와 격리 이해 | [지원 범위](docs/SUPPORT_MATRIX.md) · [실행과 격리의 경계](https://github.com/ntts9990/goppi/blob/main/docs/EXECUTION_BOUNDARIES.ko.md) |
| 기록 백업·재개·복구 | [관측 저장](docs/OBSERVATION_STORAGE.md) · [운영 runbook](docs/OPERATIONS_RUNBOOK.md) |

## 기여·보안·라이선스

goppi는 npm에 공개된 정식 출시 전(0.x) 소프트웨어입니다. 명령, 파일, 형식은 `0.0.x` 버전
사이에서 바뀔 수 있습니다. 버전 번호가 있는 형식도 그렇습니다. [버전과 호환성](#버전과-호환성)을 참고하세요. 과거 npm `0.0.1` 미리보기는 registry의 기존 MIT 메타데이터로
남아 있으며 지원하지 않습니다. 현재 배포는 Apache-2.0을 따릅니다.

모든 pull request와 `main` push는 Node 26과 Node 24로 quick gate를, Node 26으로 full gate를, macOS에서
packed runtime 검사를 실행합니다. native acceptance와 Docker job은 수동이므로, 검사가 green이어도
acceptance gate가 통과했다는 뜻은 아닙니다. pull request 전에는 고정된 Node와 pnpm으로 quick gate와
바꾼 동작의 테스트를 실행하세요.

```sh
pnpm run quality:quick
```

- [기여 안내](https://github.com/ntts9990/goppi/blob/main/CONTRIBUTING.md) ·
  [로컬 CI](https://github.com/ntts9990/goppi/blob/main/docs/LOCAL_CI.md) ·
  [행동 강령](https://github.com/ntts9990/goppi/blob/main/CODE_OF_CONDUCT.md)
- [보안 정책과 비공개 연락처](SECURITY.md)
- Copyright (c) 2026 ntts9990. [Apache License 2.0](LICENSE)에 따라 라이선스됩니다. 제3자 고지는
  [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)에 있습니다. 브랜드 asset:
  [밝은 배경용 lockup](assets/brand/goppi-lockup-light.svg) ·
  [어두운 배경용 lockup](assets/brand/goppi-lockup-dark.svg) · [mark](assets/brand/goppi-mark.svg)
