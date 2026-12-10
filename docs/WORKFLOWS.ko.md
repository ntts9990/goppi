# 워크플로와 근거

[English](WORKFLOWS.md) · **한국어**

Goppi가 검토 과정의 어디에 들어가는지, 가진 근거에 맞는 경로가 무엇인지, 에이전트가 단일 사례 답안
평가를 어떻게 준비하는지, 근거 종류마다 확인되는 것과 확인되지 않는 것을 정리합니다.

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

## 지원하는 워크플로

실제로 가진 근거에 맞는 경로를 선택하세요.

| 하려는 일 | 지원 범위 | 시작 안내 |
| --- | --- | --- |
| 전체 흐름 실행 | 생성된 native `better` fixture, 모델 호출 없음, 합성 paired 결과만 생성 | [`goppi try --human`](QUICKSTART.md) |
| 과거 코딩 과제의 작업 세계 초안 | 기준 커밋의 읽기 전용 문맥과 분리된 모델·수용 시험 초안. 에이전트·시험 실행 없음 | `goppi world --help` · [작업 세계 명령 참고서](TASK_WORLD.ko.md) |
| Goppi가 만들지 않은 답안 하나 평가 | 검토한 binary 사례 하나, 정확한 final-message 파일 하나, 선언된 control 두 개, 신뢰하는 비격리 CommonJS 검증기 | [단일 사례 답안 평가](OPERATOR_ANSWER_ASSESSMENT.md) |
| 현재 실패 찾기 | 별도로 승인한 범위와 입력에 결속된 실행 grant를 사용하는, 지원되는 native baseline runner | [첫 평가](FIRST_OWN_EVALUATION.md) · [기준선 탐색](BASELINE_DISCOVERY.md) |
| 하네스 변경 비교 | 봉인된 native paired plan, 더 강한 자원 격리가 필요할 때는 명시적 Docker 경로 | [Native 평가](LOCAL_NATIVE_EVALUATION.md) · [Docker 평가](LOCAL_DOCKER_EVALUATION.md) |
| 에이전트가 저장 근거 읽기 | 로컬 CLI 또는 기본 read-only 도구를 제공하는 로컬 stdio MCP | [MCP와 run 접근](MCP.md) |
| 과제 하나를 실제 모델로 실행 | 자기 Git 저장소와 봉인한 수용 시험, 본인 키로 Z.ai Coding Plan `glm-5.3-flash` 시도 한 번, 로컬 미검증 판정 | [task 경로 첫 실행](TASK_QUICKSTART.md) |
| 다른 도구에 근거 전달 | Baseline·paired-run exchange와 서로 분리된 과거 operator-answer·검토 기반 답안 exchange. 두 답안 형식은 각각 다섯 파일 결속을 가짐 | [Baseline export](BASELINE_DISCOVERY.md) · [Paired export](PAIRED_EXPORT.md) · [답안 exchange 형식](OPERATOR_ANSWER_EXCHANGE_PROFILE.md) |

단일 사례 답안 평가는 별도 경로입니다. 생산자를 실행하거나 인증하지 않고 답안 출처를 증명하지
않으며 쌍대 효과를 입증하지 않습니다. 평가 실행기 지원 범위는 CLI/MCP 접근 범위보다
좁습니다([지원 범위](SUPPORT_MATRIX.md)).
Goppi는 관측 결과·미실행·불확실성을 구분해 보여줍니다. 근거는 로컬에 남고 채택·병합·되돌리기
결정은 사용자에게 남습니다.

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
완성해야 합니다. 방법은 [단일 사례 안내](OPERATOR_ANSWER_ASSESSMENT.md)를 따릅니다.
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
