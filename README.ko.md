<div align="center">

<h1>goppi</h1>

**에이전트가 바꾼 결과를 채택하기 전에, 실제로 무엇이 달라졌는지 검사합니다.**

[![npm](https://img.shields.io/npm/v/%40ntts9990%2Fgoppi?label=npm&color=cb3837)](https://www.npmjs.com/package/@ntts9990/goppi)
[![Node.js 24 | 26](https://img.shields.io/badge/Node.js-24%20%7C%2026-339933?logo=nodedotjs&logoColor=white)](docs/SUPPORT_MATRIX.md)
[![CI](https://img.shields.io/github/actions/workflow/status/ntts9990/goppi/ci.yml?branch=main&event=push&label=CI)](https://github.com/ntts9990/goppi/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

[English](README.md) · **한국어**

[빠른 시작](#빠른-시작) · [기능](#기능) · [지원 환경](#지원-환경) ·
[MCP와 에이전트](#ai-에이전트에서-쓰기-mcp) · [문서](#문서)

</div>

## 에이전트에게 설치 맡기기

Ubuntu 24.04나 26.04에서는 Claude Code나 Codex 같은 코딩 에이전트에게 설치를 맡길 수 있습니다.
다음 요청을 붙여 넣으세요.

```text
이 Ubuntu에 릴리스에 고정된 설치 스크립트로 goppi를 설치해 줘.
https://raw.githubusercontent.com/ntts9990/goppi/v0.0.5/scripts/install-ubuntu.sh
내려받아 내용을 읽은 뒤 sudo 없이 내 계정으로 bash로 실행해. 이 스크립트는 apt로 libatomic1을 설치할
때만 sudo를 써. sudo를 직접 실행하거나 비밀번호를 입력하지 마. 그 단계에서 멈추면 스크립트가 출력한
명령을 내게 보여 주고, 내가 실행했다고 말할 때까지 기다린 뒤 설치 스크립트를 다시 실행해. 끝나면
스크립트가 `export PATH=...` 줄을 출력했다면 그 줄을 먼저 실행하고, 새 디렉터리에서 `goppi try --human`을
실행해 첫 두 줄을 보여 줘. 어느 단계든 실패하면 멈추고 오류 출력을 그대로 보여 줘.
```

직접 실행하려면:

```sh
wget -nv -O install-ubuntu.sh https://raw.githubusercontent.com/ntts9990/goppi/v0.0.5/scripts/install-ubuntu.sh && bash install-ubuntu.sh
```

설치 스크립트는 libatomic1이 없으면 설치하고(이 단계에서만 sudo 비밀번호를 묻습니다), 동작하는
Node.js 24나 26이 있으면 그대로 쓰고, 없으면 nodejs.org의 Node.js를 릴리스의 `.nvmrc` 버전으로 홈
디렉터리에 설치합니다(`--node 24`나 `--node 26`으로 주 버전을 고릅니다). 그다음 이 릴리스의 goppi를
설치하고 `goppi try`를 실행합니다. 다시 실행해도 안전합니다. `bash install-ubuntu.sh --help`가 단계를 모두
보여 줍니다.

## 왜 goppi인가

에이전트는 자기 변경이 더 낫다고 말할 수 있습니다. goppi는 그 주장을 변경을 채택하기 전에, 직접
검토한 사례와 신뢰하는 로컬 검증기로 확인합니다. 기준선과 후보를 하나의 봉인된 계획에서 실행하고
개선·회귀·미실행·한계를 서로 다른 결과로 보고합니다. 근거는 내 컴퓨터에 남고, 병합과 되돌리기는
사용자가 결정합니다.

goppi는 이름이 같은 다른 프로젝트와 관계가 없습니다.

## 빠른 시작

macOS 또는 Linux와 nodejs.org·nvm·fnm에서 받은 Node.js **24 또는 26**이 필요합니다.

```sh
npm install -g @ntts9990/goppi
goppi try --human
```

`goppi try`는 새 `goppi-try/` 디렉터리를 만들고, 모델 호출과 API 키 없이 결정적인 합성 예제를 내
컴퓨터에서 실행합니다. 결과의 첫 두 줄은 정확히 다음과 같습니다.

```text
Result: classification indeterminate; observed change better; 36 paired / 0 missing (synthetic example, not model or harness evidence)
Authority: human_review required; merge authorized false; revert authorized false
```

생성된 fixture에서는 후보가 더 나았지만 confirmation이 꺼져 있으므로 판정은 `indeterminate`이고
아무것도 승인되지 않습니다. 36개 쌍은 단계별 사례 단위이지 고유 사례 36개가 아닙니다. 실행이
성공하면 로컬 워크플로가 동작한다는 것을 보여 줄 뿐, 실제 에이전트나 하네스가 나아졌다는 뜻은
아닙니다.

저장된 보고서를 읽습니다.

```sh
cd goppi-try
goppi report --run try-1 --human
```

```text
# goppi review report

- Run: `sha256:…`
- Report digest: `sha256:…`
- Sealed cycle classification: **indeterminate**
- Lifecycle: `screened`
```

다음으로 [Quickstart 안내](docs/QUICKSTART.md)에서 각 필드와 부작용, 복구 경로, 이 fixture에서 직접
검토한 평가로 옮기는 방법을 확인하세요.

<details>
<summary>소스에서 빌드</summary>

빌드에는 Node.js 26 또는 Node 24의 24.11.0 이상과 pnpm 9.15.9가 필요합니다. 개발 기준 버전은
`.nvmrc`의 26.14.0입니다. Node 26에는 Corepack이 없으므로 pnpm이 없다면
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
| Node.js 버전 | 24.x·26.x의 모든 릴리스 | 25·27 등 다른 major: `NODE_VERSION_UNSUPPORTED` |
| Node.js 빌드 | nodejs.org·nvm·fnm과 검사한 macOS Homebrew Node 26.15.0 | 고정할 수 없는 상대 경로 라이브러리: `NODE_EXECUTABLE_LOCATION_DEPENDENT` |
| 평가 실행기 | Pi `1.8.0`은 새 기준선·paired 실행에 OpenAI 호환 엔드포인트를 사용한다. `0.0.5`는 Claude Code `2.1.341` native 실행을 추가한다. Claude는 기존 로그인을 사용한다. | 구 Claude preview의 새 호출은 거부한다. Claude Docker 실행과 환경 도구는 지원하지 않는다. 과거 기록은 읽을 수 있다. CLI·MCP 연결만으로 평가 실행기가 되지는 않는다. |
| 격리 | native는 시간·출력 한도가 있는 신뢰하는 로컬 프로세스, 선택적 Docker 경로는 더 강한 자원 격리 | native 실행에는 메모리·CPU·PID·파일시스템·네트워크 격리가 없음, Docker도 호스트·운영자·daemon은 신뢰함 |

알려진 제약:

- `0.0.5`부터 Goppi는 Homebrew Node의 libnode를 비공개 실행 파일 스냅샷에 복사합니다.
  Goppi는 라이브러리 다이제스트를 요청과 영수증에 결속합니다.
  라이브러리를 고정할 수 없으면 `NODE_EXECUTABLE_LOCATION_DEPENDENT`로 거부합니다.
  `goppi doctor --human`으로 결과를 확인하세요.
  `0.0.4` 기록에는 이 변경이 없습니다.
  다른 Homebrew 빌드는 검사하지 않았습니다.

- `0.0.5`의 Claude 실행은 설치된 CLI·모델·설정 디렉터리를 명시해야 합니다.
  Goppi는 실행 전 버전과 로그인 상태를 확인합니다.
  Goppi는 계정 토큰을 읽거나 복사하지 않습니다.
  macOS의 격리된 가짜 공급자 시험은 Claude 소스에서 통과했습니다.
  실제 공급자 인증·청구·답 품질은 확인하지 않았습니다.

- native Pi와 실제 Pi baseline·cycle·paired 실행에서는 평가받는 프로세스가 공급자 키와
  네트워크를 사용할 수 있습니다. Goppi는 저장하는 출력에서만 그 키를 검사합니다. native Claude
  프로세스는 네트워크와 선택한 계정 디렉터리를 사용할 수 있습니다. 코딩 과제 시도에서는
  Pi가 네트워크 없이 실행되고 게이트웨이만 키를 가집니다.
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

설치한 `0.0.4` 후보는 격리된 로컬 설정에서 Claude Code 2.1.341 연결을 확인했습니다. 이 검사는
모델을 호출하지 않았습니다. 이 후보의 Codex와 Cursor 연결은 확인하지 않았습니다. 아래 Codex
명령은 등록 형식 예시입니다.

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

## eosa와 함께 쓰기

> **goppi holds the reins. eosa audits the ride.**
> goppi는 고정된 조건에서 에이전트 평가를 실행하고 근거를 기록합니다. 짝 도구
> [eosa](https://github.com/ntts9990/eosa)(PyPI `eosa`)는 goppi export를 독립적으로 읽고 그 근거를
> 점검합니다. 두 도구는 늘 같은 버전 번호로 함께 배포합니다. goppi는 eosa 없이도 동작합니다.
>
> | goppi | eosa |
> | --- | --- |
> | `0.0.5` (npm `@ntts9990/goppi`) | `0.0.5` (PyPI `eosa`) |
> | `0.0.4` (npm `@ntts9990/goppi`) | `0.0.4` (PyPI `eosa`) |
> | `0.0.3` (npm `@ntts9990/goppi`) | `0.0.3` (PyPI `eosa`) |
> | `0.0.2` (npm `@ntts9990/goppi`) | `0.0.2` (PyPI `eosa`) |

`0.0.3`은 앞으로 호환성을 유지하는 최초 사양입니다(유지관리자 결정(2026-12-14)). `0.0.2` 및
Pi `1.5.0` 기록과 이전 eosa 입력·봉인·해시·사례 ID를 포함한 이전 사양·기록과의 호환성 및
마이그레이션은 보장 범위에 포함되지 않습니다. `0.0.3`에서 필요한 근거는 원본에서 다시 생성·봉인하세요.

eosa의 [기준선 감사](https://github.com/ntts9990/eosa/blob/main/AGENT_USAGE.md#audit-a-completed-goppi-baseline-as-common-evidence)나
[짝지은 궤적 분석](https://github.com/ntts9990/eosa/blob/main/AGENT_USAGE.md#compare-a-goppi-paired-trajectory)부터
시작하세요. 다른 도구도 같은 export 계약을 읽을 수 있습니다. eosa의 분석은 원래 생산자를
인증하거나 변경 채택을 승인하지 않습니다.

## 문서

| 하려는 일 | 안내 |
| --- | --- |
| 합성 결과 이해 | [Quickstart](docs/QUICKSTART.md) · [예제 해석](docs/PREVIEW_EXAMPLE.md) |
| 워크플로 고르기와 근거의 뜻 | [워크플로와 근거](https://github.com/ntts9990/goppi/blob/main/docs/WORKFLOWS.ko.md) |
| 첫 실제 기준선 실행 | [첫 평가](docs/FIRST_OWN_EVALUATION.md) · [기준선 탐색](docs/BASELINE_DISCOVERY.md) |
| 다른 에이전트의 최종 답안 하나 평가 | [단일 사례 답안 평가](docs/OPERATOR_ANSWER_ASSESSMENT.md) |
| 하네스 변경 비교 | [Native 평가](docs/LOCAL_NATIVE_EVALUATION.md) · [Docker 평가](docs/LOCAL_DOCKER_EVALUATION.md) |
| 코딩 과제 하나를 실제 모델로 실행 | [task 경로 첫 실행](docs/TASK_QUICKSTART.md) · [작업 세계 명령 참고서](https://github.com/ntts9990/goppi/blob/main/docs/TASK_WORLD.ko.md) |
| AI 클라이언트 연결 | [MCP 설정과 신뢰 경계](docs/MCP.md) |
| 근거 export | [Baseline export](docs/BASELINE_DISCOVERY.md) · [Paired export](docs/PAIRED_EXPORT.md) · [과거·검토 기반 답안 exchange](docs/OPERATOR_ANSWER_EXCHANGE_PROFILE.md) |
| 측정과 보고서 해석 | [측정 profile](docs/MEASUREMENT_PROFILES.md) · [보고서 schema](docs/REPORT_SCHEMA.md) · [제품 계약](docs/PRODUCT_CONTRACT.md) |
| 신뢰와 격리 이해 | [지원 범위](docs/SUPPORT_MATRIX.md) · [실행과 격리의 경계](https://github.com/ntts9990/goppi/blob/main/docs/EXECUTION_BOUNDARIES.ko.md) |
| 기록 백업·재개·복구 | [관측 저장](docs/OBSERVATION_STORAGE.md) · [운영 runbook](docs/OPERATIONS_RUNBOOK.md) |

## 기여·보안·라이선스

goppi는 npm에 공개된 정식 출시 전(0.x) 소프트웨어입니다. 버전 계약이 없는 surface는 `0.x`에서 바뀔 수 있고, 문서화된 버전
계약은 각자 명시한 호환성을 유지합니다. 과거 npm `0.0.1` 미리보기는 registry의 기존 MIT 메타데이터로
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
