# 로컬 A/A 한 쌍 실행

동일한 불변 하네스를 두 논리 arm에서 실제 native 프로세스로 실행하고, 별도 verifier가 각 결과를
검증한다. 승인된 평가셋의 **explore 전체**를 한 번 사용하며, 실행 순서·예산·policy v2 기준을 먼저
고정한다. 설치된 `goppi aa` 명령에서 `deterministic_node_conformance` 프로필을 지원한다.

이 기능은 실행·저장·복구 경로의 동작 검증이다. 모델의 실제 A/A 검교정, 통계적 독립성, 여러 실행의
오탐률 합격, 고객 성과를 증명하지 않는다. 확인·merge·revert 권한도 발급하지 않는다.

## 실행 준비

Node 24.x 또는 26.15.1 이상의 26.x와 설치된 Goppi 패키지가 필요하다(24.20.0에서 검증했다. 26.14.0 검증은 하한을 올리기 전의 기록이다). macOS/Linux의 trusted-local native 실행이 기본이며 모델 키를 요청하지 않는다.
[native 평가 가이드](LOCAL_NATIVE_EVALUATION.md)의 `policy-better` 예제로 프로젝트와 평가셋을
만들고 **평가셋 승인까지** 완료하면 아래 예제를 사용할 수 있다. A/A에는 proposal 가져오기나
ManualCycle 실행이 필요하지 않다. 기존 하네스를 같은 스냅숏으로 두 번 실행한다.

새 예제 프로젝트에서 다음 명령으로 하네스, 평가셋 초안과 A/A authoring 파일을 생성한다.
이 conformance 예제에는 Pi가 필요하지 않으며 모델 API를 호출하지 않는다.

```sh
goppi init --target harness --human
goppi init example --scenario policy-better --human
goppi evalset draft --spec .goppi/examples/local/policy-better/evalset-authoring.json --human
```

`.goppi/examples/local/policy-better/evalset-authoring.json`과 `evalset-approval.json`을 읽고
[Quickstart 승인 절차](QUICKSTART.md#3-승인-템플릿-검토--자동으로-통과시키지-않기)를 따른다.
승인 템플릿의 `reviewer_id`, `decided_at`, 네 `leakage_checklist` 항목을 실제 검토한 내용으로
작성한다. 확인하지 않은 항목을 실행 편의를 위해 true로 바꾸지 않는다.

```sh
goppi evalset approve --draft synthetic-local-policy-better-v1 --spec .goppi/examples/local/policy-better/evalset-approval.json --human
goppi aa --plan .goppi/examples/local/policy-better/aa-plan-authoring.json --run aa-demo-1 --for-self-improvement-gate
```

`init example`이 만든 `aa-plan-authoring.json`에는 native v2 실행 정체성, 동일 하네스의 두 arm,
순서·단일 반복·예산·policy v2가 들어 있다. 정책 v2는 자기 개선 관문만 허용한다.
새 A/A 시험을 시작하거나 재개할 때는 `--for-self-improvement-gate`가 필요하며
`plan.json` 옆에 보관하는 `plan.gate.json`을 유지한다. 실행 전에 검토한다. 같은 파일과 alias로 다시 호출하면
이미 완료된 실행은 저장 결과를 읽는다. 임의 하네스에서는 승인된 평가셋과 독립 verifier에 맞게
엄격한 v2 authoring 파일을 작성해야 하며, 합성 예제의 수치 기준은 고객 기준 추천이 아니다.

`--plan`은 프로젝트 내부 private JSON 경로이며 파일 권한은 `0600`이어야 한다. 파일을 바로 담은
폴더의 권한은 `0700`이어야 한다. 파일이 프로젝트 폴더에 바로 있으면 프로젝트 폴더가 그렇다. 그렇지 않으면
`LOCAL_AA_INPUT_INVALID`로 거부한다. 절대 경로, `..`,
알 수 없는 옵션, 모델 자격증명, 메모리·CPU·PID·네트워크 격리 필드, 다중 반복은 거부한다.
`GOPPI_DOCKER_EXECUTABLE` 같은 환경 변수로 native 실행기를 바꾸지 않는다.
A/A 실행 권한은 공개 SDK로 노출하지 않으며 MCP·Pi slash command에 A/A 실행 명령을 추가하지 않는다.

개발 checkout의 `pnpm aa:local` 스크립트는 같은 내부 서비스를 부르는 선택 경로다. 일반 설치와
위 CLI 명령에는 checkout이나 별도 TypeScript 실행기가 필요하지 않다.

## 계획과 결과 읽기

최대 200개 explore 사례, 400 runner 시도, 한 쌍만 허용한다. 두 arm은 모두 포함하며 순서는
`['baseline','candidate']` 또는 역순으로 명시한다. 같은 alias는 원래 authoring 내용에 결속된다.
계획이나 실행 순서가 달라졌다면 새 alias를 사용한다.

Enrollment에는 이미 공개된 승인 evalset 메타데이터(탐색 instruction 포함)와 선언한 실행 설정을 보관한다.
프로세스 관측과 성공적으로 파싱된 binary verifier 결과, 그리고 verifier가 답안을 수용 단계에서 거부한
결과(verifier가 보낸 거부 사유)는 별도로 인증해 저장한다. stdout·stderr,
비공개 verifier 본문·환경값·무결성 키는 요약에 출력하지 않는다. 저장되는 요청 참조는 digest와
keyed fingerprint이며 원본 요청 전체가 아니다.

| 필드 | 의미 |
| --- | --- |
| `status` | 모든 계획 쌍의 결과가 있으면 `complete`, 누락 쌍이 있으면 `partial` |
| `planned_pairs`, `complete_pairs`, `missing_pairs` | 전체 계획 분모를 유지한 집계 |
| `paired_counts` | 두 arm의 성공/실패 조합 네 가지 |
| `descriptive_interval` | 완전한 쌍이 있을 때의 기술적 Tango 구간 |
| `target_improvement.read` | 누락이 있거나 최소 쌍 수에 못 미치면 `not_measured`; 그 외 하한이 선언한 최소 개선폭보다 엄격히 크면 `pass`, 아니면 `fail` |
| `process_separation` | 모든 계획 arm/case의 runner·verifier가 실제 시작되고 인증된 프로세스 instance와 attempt ID가 모두 다를 때만 `observed`; 나머지는 `not_fully_observed` |

명령 종료 코드 0은 결과 저장·재생 성공을 뜻한다. `partial`이나 기준 `fail`도 코드 0으로 반환한다.
설치된 CLI의 입력·무결성·실행 거부는 3, SIGINT/SIGTERM 취소는 각각 130/143이다. 개발 스크립트의 오류 종료 코드는 1이다.

**A/A의 `target_improvement.read: pass`는 검교정 합격이 아니다.** 같은 하네스 비교에서 관측된 자료가
개선 기준을 넘었다는 뜻이므로 추가 조사할 신호다. `complete` 역시 실행 근거의 완전성을 뜻하며 품질
합격이 아니다. 비열등성 판정과 캠페인 FPR은 이 결과에 포함하지 않는다.

Runner timeout·output limit은 기존 정책에 따라 endpoint 실패(false)로 집계한다. 취소·인프라 실패,
잃어버린 출력, 파싱되지 않은 verifier 결과는 누락으로 남긴다. unknown·indeterminate·scalar 응답은
binary 성공으로 변환하지 않는다. 통계·operator·scorer 독립성은 모두 `not_established`다.

답안 수용 거부는 paired 실행과 같은 규칙으로 `agent_answer` endpoint 실패(false)로 집계한다. 그 밖의
unknown·indeterminate 응답은 저장하지 않으므로 `verifier_infra` 누락으로 재구성되고, paired 실행과 달리
verifier 사유(`detail`)를 남기지 않는다. 이 경로는 답안을 저장하지 않으므로, goppi가 verifier를 실행하기
전에 너무 크다고 판단한 답(`answer_byte_limit`)은 verifier 관측이 없는 단위로서 `infra` 누락으로
재구성된다(paired 실행은 `agent_answer`로 센다). 바이트가 UTF-8이 아닌 conformance 답
(`answer_not_utf8`)도 같은 까닭으로 `infra` 누락이 된다(paired 실행은 `agent_answer`로 센다). 후보
코드가 시작한 뒤 실패한 conformance runner(`candidate_code_failed`)도 그렇다. A/A 투영은 receipt만
읽고 runner의 stderr 표지를 보지 않으므로 `infra` 누락으로 남는다(paired 실행은 첫 실행에서
`agent_answer`로 센다). 표지 뒤 Docker의 OOM 보고로 끝난 runner도 A/A에서는 `infra` 누락이고 paired 실행은
`agent_budget`으로 센다. 로컬 A/A는 결정적 conformance runner만 쓰므로 `no_answer`는 생기지 않는다.

## 저장, 재생, 중단 복구

근거는 `.goppi/aa-pairs/<alias>/`의 계획, enrollment, process observations, parsed outcomes, 결과와
완료 참조로 남는다. enrollment를 게시한 뒤에만 private explore 자료를 읽는다. 전체 실행 쌍에 대한
소유권을 잡아, 다른 controller가 중간 상태를 먼저 결과로 확정하지 못하게 한다.

완전하게 커밋된 결과를 같은 명령으로 조회하면 저장된 계획·스냅숏·참조·서명을 검증하고 같은 canonical
JSON을 반환한다. 실행기, 자격증명, 현재 하네스·설정·승인 파일이나 private 자료를 다시 요구하지 않고
새 기록도 만들지 않는다. 원래 authoring alias 참조가 변경·삭제돼도 그 참조를 다시 해석하지 않는다.

| 관측된 상태 | 동작 |
| --- | --- |
| 결과와 완료 참조가 모두 유효 | 읽기 전용 재생 |
| 완료 참조는 있지만 결과가 없거나 손상됨 | 거부; 재실행·복구 덮어쓰기 없음 |
| 유효한 결과만 있고 완료 참조가 없음 | 일반 실행은 거부; 아래 명시적 finalization 사용 |
| enrollment만 있고 실행 중 중단됨 | 기존 기록을 먼저 검증하고 소유권을 획득한 뒤 미시작 작업만 재개 |
| `0.0.6`까지의 goppi가 시작했고 결과가 없음(계획만 있는 것도 포함) | `VERSION_ONLY_FOR_THE_GATE`, 종료 코드 3. `--for-self-improvement-gate`를 붙여도 이 버전은 이어 하지 못하고 아무것도 실행하지 않는다. 시작한 버전으로 끝내거나 새 alias로 다시 시작 |
| 중단된 쌍의 runner 요청 argv가 지금 만들 argv와 다름(다른 goppi의 고정 runner 프로그램, 또는 native 쌍의 다른 프로젝트 위치. native runner argv는 하네스를 절대 경로로 부른다) | `LOCAL_AA_RUNNER_PROGRAM_CHANGED`; 소유권을 잡기 전에 거부하고 아무것도 실행하지 않는다. 한 쌍에 두 프로그램을 섞지 않으려는 것이다. 시작한 goppi와 프로젝트 위치로 끝내거나 새 alias로 다시 시작 |
| 계획만 있고 스냅숏·enrollment가 없음 | 동일 authoring 계획으로 준비 재시도 가능 |
| 스냅숏은 있지만 enrollment가 없음 | `LOCAL_AA_ENROLLMENT_INCOMPLETE`; 자동 추측·삭제·보수 없음. 원래 자료를 보존하고 새 alias로 시작 |

유효한 결과의 완료 참조만 게시하려면 다음 명령을 사용한다. 저장된 근거를 다시 검증하며 실행기나
private 자료를 읽지 않는다. 선택적으로 이전 `--plan` 경로를 전달해도 파일을 읽지 않는다.

```sh
goppi aa --run aa-demo-1 --finalize-existing-result
```

SIGINT/SIGTERM은 실행 취소로 전달한다. Runner 단계 중 중단됐다면 기록된 prefix는 다시 실행하지 않고,
출력을 잃은 것은 누락으로 보존한 채 아직 시작하지 않은 suffix만 실행한다. 한 arm에서 verifier 단계가
시작됐다면 그 arm의 runner들은 이미 전부 실행됐다. 그 arm은 다시 실행하거나 재채점하지 않고 기존에
저장된 binary 결과와 endpoint 실패를 유지한다. 누락을 채우기 위한 동일 시도 재실행은 하지 않는다.

이 무결성은 신뢰하는 로컬 operator 아래에서 제공된다. 모든 최종 참조와 기록이 함께 지워진 것을
외부 증인 없이 검출한다고 주장하지 않는다. 남아 있는 기록의 삭제·치환·모순은 거부하며 자동으로
수정하거나 손상된 근거를 새 실행으로 대체하지 않는다.

## 한도와 후속 범위

메타데이터는 작업 전체 64 MiB 예산과 파일별 상한을 함께 적용한다. Private explore JSON은 별도
8 MiB 읽기 한도를 사용한다. 스냅숏 검증은 기존 64 MiB material 및 파일 수·파일 크기 한도를 유지한다.
이들은 운영 자원 한도이며 통계적으로 충분한 표본 수를 의미하지 않는다.

여러 쌍을 사전 등록한 캠페인, 실행 순서 균형화, 사례 재사용/겹침 규칙, 모델 기반 실험, 오탐률 판정과
외부 독립성 근거는 후속 범위다. 저장소 개발용 이론적 설계 진단을 이 실행의
관측 결과나 확인 영수증으로 바꾸어 사용하지 않는다.

## 실행 보장과 Docker 호환성

native v2 결과의 assurance는 `distinct_runner_process_instances`,
`distinct_verifier_process_instances`, `authenticated_attempt_ids`와
`native_isolation: trusted_local_no_hostile_code_containment`를 기록한다. 컨테이너 식별자를
만들지 않는다. host filesystem/network 접근과 POSIX 프로세스 그룹을 벗어난 자손의 한계는
[native 실행 계약](LOCAL_NATIVE_EVALUATION.md)을 따른다. 실행 분리는 모델·운영자·scorer의
통계적 독립성이 아니며 empirical A/A calibration은 여전히 false다.

기존 Docker v1 authoring·계획·관측·결과와 digest는 그대로 유지된다. 명시적 Docker A/A에는
기존 `docker-plan-authoring.json`에서 v1 authoring을 작성하고 Docker 엔진·고정 이미지를 준비한다.
기존 v1을 native v2로 다시 해석하지 않는다. frozen enrollment, local HMAC, owner election,
완료 기록과 재시작 시 무재실행 원칙은 두 경로에서 유지한다.
