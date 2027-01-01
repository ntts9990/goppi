# goppi Product Contract

## 제품 정의

`goppi`는 타깃 에이전트 바깥에서 실행되는 평가·하네스 최적화 도구다. 하네스를 코드처럼 변경하지만 변경 생성, 측정, 판정과 병합 권한을 분리한다. Pi 네이티브 쌍대 평가와 과거 Claude 기준선 기록 읽기는 서로 다른 경로다. 단일 사례 답변 평가는 실행기를 호출하지 않는다. 측정·근거·판정 스키마는 Pi 타입을 참조하지 않지만, 이름이 다른 실행기의 호환성이나 제출 답변의 생산자 인증을 자동으로 주장하지 않는다.

장기 목표는 하네스 또는 AI 행동 변경의 **과제별 성과를 정확히 평가**하고, 개선·회귀·결측과 과제·조건 사이의 실패 전이를 해석해 다음 후보를 선택·수정한 뒤 독립적인 과제에서 다시 확인하는 순환을 돕는 것이다. 지표와 성공 기준은 과제에 맞게 선언해야 한다. 검토가 빨라지거나 점수가 높아졌다는 사실만으로 AI 서비스 성능이 지속적으로 개선됐다고 주장하지 않는다. 현재 지원 경로와 근거의 범위는 아래 계약이 정한다.

이 문서의 실행 계약과 [첫 실행 안내](QUICKSTART.md)는 npm에 게시된 `@ntts9990/goppi` `0.0.7`과
그 소스에 적용된다. 재현할 때는 `goppi --version` 출력과 설치한 버전 또는 소스 커밋을 함께 적는다.

한 줄 원칙: **모를 때 모른다고 말하는 옵티마이저.**

## 불변식

- 최적화 에이전트는 하네스 밖의 평가셋, 검증기와 게이트를 수정할 수 없다.
- trace에서 성공을 추정하지 않는다. 결과는 외부 검증기가 별도 evidence로 제공한다.
- 봉인·저장된 결과 계약은 schema 식별자와 content digest를 갖는다. 작성 입력은 경계에서 검증하고 필요한 내용 정체성을 별도로 결합한다.
- 측정 방법과 게이트 정책을 분리한다. 게이트는 `claim_id`, `read`, 효과만 소비한다.
- 모든 acceptance와 regression 결과는 `human_review: "required"`다.
- 어떤 결과도 병합이나 되돌리기를 승인하거나 Git 상태를 변경하지 않는다.

## 계약 계층

### v1 호환성 표면

`0.0.x` 버전은 과거 버전과의 호환성을 유지하지 않는다([버전과 호환성](../README.ko.md#버전과-호환성)). 지금 버전은 다음 기존 계약의 직렬화와 digest를 그대로 쓴다. 다음 `0.0.x` 버전에서는 이 목록이 바뀔 수 있다.

- `goppi.eval_trace.v1`: 민감한 원문을 제외한 실행 구조와 하네스 정체성
- `goppi.evalset.v1` / `goppi.evalset_partition.v1`: 개발 평가셋과 결정적 분할 영수증
- `goppi.verifier_outcome.v1` / `goppi.verifier_evidence.v1`: trace에 결합된 외부 검증 결과
- `goppi.patch_manifest.v1`, `goppi.evidence.v1`, `goppi.decision.v1`: 기존 소비자를 위한 계약

v1 digest의 canonicalization과 domain tag는 바꾸지 않는다. 의미 변경은 새 schema 버전에서만 허용한다. 정규 형태는 중첩 1,000단까지 정의한다. 그보다 깊은 값은 전에도 남은 호출 스택이 다하면 digest를 만들지 못했다. 지금은 직렬화가 한도에 닿으면 `CanonicalJsonError`(`too_deep`)로 거부하므로, 값이 얼마나 깊든 필요한 스택이 한도 깊이로 묶인다.

기존 기록에 선택 필드를 더하는 가산 변경은 판을 올리지 않고 할 수 있다. 단 세 조건을 모두 지킨다. 기존 필드의 뜻을 바꾸지 않는다. 필드가 없을 때의 뜻을 정해 고정하고 시험한다. 새 필드가 든 기록을 옛 빌드가 strict 스키마로 거부하는 하위 호환 단절을 CHANGELOG와 해당 문서에 적는다. 새 필드는 꼬리표 조각으로 digest에 조건부로 더해, 필드가 없는 기록의 digest를 그대로 둔다. 예: draft와 승인 receipt의 `split_salt_origin`.

### v2 출처 결합

`goppi.patch_manifest.v2`는 변경 전후의 일곱 하네스 컴포넌트, 귀속, 근본 원인, 예측 회귀, 쓰기 범위와 예산을 self-digest로 봉인한다.

`goppi.evidence.v2`는 다음을 하나의 self-digest에 결합한다.

- patch manifest digest와 patch ID
- GateClaimPolicy digest
- 기준선과 후보 verifier-evidence digest 및 서로 다른 variant ID
- evalset, split policy, assignment와 실행 config digest
- 관측 수, 측정 신호, hard failure와 한계

### 외부 제출 짝 평가

외부 제출 짝 평가의 판정 기록은 `grader_isolation`을 포함한다. 값은 `execute_only`,
`unreadable`, `prompt_only` 중 하나다. Goppi가 접근 경계를 직접 확인하지 못하면
`prompt_only`로 적는다. 제출자의 격리 주장은 판정 근거가 아니다. `prompt_only`이면
품질 관문은 사람 확인을 요구한다. 이 경로의 결과에는 `evidence_grade: "external_submission"`을
적는다. 외부 제출 결과와 Goppi의 통제 실행 결과를 같은 강도로 보고하지 않는다.
CLI는 도구가 제출 전에 무엇을 읽을 수 있었는지 확인하지 못한다. 그래서 평가 전체 값은 항상
`prompt_only`다. `repo_head` 사례의 행만 예외다. 제출된 코드가 Goppi가 검사한 컨테이너 안에서만
실행됐으면 그 행에 `unreadable`을 적는다. 빌드 실패(`build_failure`)와 환경 실패
(`infrastructure_failure`)는 판정 실패와 다른 상태로 적는다.
제출자가 적은 도구 이름, 버전, 모델, 에이전트 수, 시간, 비용은 `operator_declared_unverified`다.
Goppi는 이 값을 보고서에 남긴다. 이 값은 판정 근거나 eosa 입력으로 쓰지 않는다. 비용을 적지
않은 제출은 "비용 없음"(`no_cost`)으로 센다. 비용 0과 비용 없음은 다르다.
보고서의 `tool_comparison`은 기준과 후보의 도구 이름, 버전, 모델을 견준다. 이 표시는 판정, 종료
코드, eosa 입력을 바꾸지 않는다. 적지 않은 값은 "모름"이다. 모르는 값은 어떤 값과도 같지 않다.
[외부 제출 형식](EXTERNAL_SUBMISSION_FORMAT.md)은 각 칸을 정의한다.
[외부 제출 짝 평가 안내](EXTERNAL_PAIRED_ASSESSMENT.md)는 입력과 eosa 비교 경로를 설명한다.

### 단일 사례 답변의 로컬 판정

`goppi assessment`는 canonical 비공개 `goppi.case_inventory_authoring_spec.v1`의 binary 사례
하나와 프로젝트 상대 경로의 최종 메시지 파일 하나를 결속한다. 준비 단계는 정확한 strict UTF-8
bytes, 사례, 검증기와 참·거짓 control 두 개를 캡처하고 검증기나 모델을 시작하지 않는다. 사람은
private review material을 확인하고 canonical declaration으로 검토 범위와 신뢰 경계를 선언해야 한다.
Reviewer ID와 시간은 인증되지 않은 운영자 선언이다.

실행 단계는 캡처한 `goppi.assessment_verifier_request.v1` /
`goppi.assessment_verifier_response.v1` CommonJS 검증기를 control 두 개와 subject에 사용한다. 검증기는
격리되지 않은 신뢰하는 로컬 코드로 파일시스템과 네트워크에 접근할 수 있다. Goppi는 모델 credential을
주입하지 않고 외부 검증기 활동을 관측하지 않는다. 공개 결과는 raw 답변, private material, 검증기
source와 private capture identity를 노출하지 않는다.

이 결과는 producer 또는 reviewer 신원, 사례·답변 출처, 기준선/후보 비교 효과, 확률 보정,
producer 비용·시간이나 위 `verifier_evidence.v1`/`evidence.v2` 게이트 입력을 증명하지 않는다.
중단된 평가는 증거 없는 재시작 대신 `activity_unknown`으로 남는다. [단일 사례 답변 안내](OPERATOR_ANSWER_ASSESSMENT.md)가
새 write 경로와 과거 `goppi.offline_answer_assessment.v1` read/export/verify/compare 범위를 구분한다.

검토 기반 terminal 결과는 별도의 `goppi assessment export` 명령으로 비공개 다섯 파일 교환본과,
그 밖에 비공개 salt 디렉터리를 만들 수 있다. 교환본에는 보존한 답변의 원문·digest·길이 대신 salt를
넣은 commitment만 들어간다. `assessment verify-exchange`는 자체 일관성만 확인하며, 보존한 답변
(`--source`)과 그 salt 디렉터리(`--source-salt`)를 함께 주면 commitment도 대조한다. 이 휴대용 검증은 프로젝트 키에 의한 로컬 인증을 반복하지
않고 출처·검증기 정확도·보험 보장·지급 권한을 증명하지 않는다. 보험 업무의 정책 근거·누락 자료·
다음 업무 행동은 채택 기관이 별도 보존한 원본과 권한 체계에서 판단한다.

## 단계 모델

개발 판정 단계와 봉인 보고 단계를 타입 수준에서 분리한다.

| 단계 | 데이터 분할 | 역할 | 가능한 개발 분류 |
|---|---|---|---|
| `same_batch` | explore | 파국적 실패 선별 | `screened`, `rejected`, `indeterminate` |
| `held_in` | explore | 목표 약점 선별 | `screened`, `rejected`, `indeterminate` |
| `held_out` | confirm | 분리된 확인 분할 | `confirmed`, `rejected`, `indeterminate` |
| `sealed_test` | 별도 봉인 셋 | 최종 보고 | acceptance 입력 불가 |

`sealed_test`가 acceptance 또는 post-confirm regression 요청에 들어오면 `unsupported_stage` typed error를 반환한다.

## GateClaimPolicy

정책은 `same_batch`, `held_in`, `held_out` 각각에 유일한 필수 `claim_id` 목록을 선언한다. 각 claim은 두 효과 중 하나다.

- `disqualifying`: 실패하면 패치를 거부하거나 post-confirm 상태에서 되돌리기 후보로 표시한다.
- `validity`: 실패, 경고, 미측정 또는 누락이면 결과를 `indeterminate`로 만든다.

Evidence signal은 `claim_id`, `read`, 불투명한 method payload를 가진다. 게이트는 method 이름, 추정치나 구간을 해석하지 않는다. 같은 사전 선언 claim 계약을 지키는 측정 구현은 게이트의 형식적 분류 규칙을 재사용할 수 있다. 통계적 의미와 결과 비교 가능성은 구현마다 별도로 검증해야 한다.

이 일반 게이트는 신뢰할 수 있는 producer가 만든 signal을 분류하는 함수다. 호출자가 임의로 구성한 `pass` signal의 실제 측정 여부를 게이트가 다시 증명하지 않으며, self-digest는 내용 일치 확인이지 출처 인증이 아니다. 내장 stable provider의 계수·조건 검사는 그 producer 경로에 속한다. 따라서 외부 호출자가 꾸민 all-pass 입력으로 나온 `confirmed`를 독립 실행 검증이나 병합 권한으로 해석해서는 안 된다.

## 쌍대 evidence 불변식

기준선과 후보 verifier evidence는 다음 조건을 모두 만족해야 결합된다.

- 같은 개발 단계와 동일한 case coverage
- 같은 evalset, split policy, assignment와 config digest
- 각 bundle 안에서 동일한 stage, variant, agent version과 일곱 컴포넌트 manifest
- 기준선과 후보의 서로 다른 variant ID
- patch parent/candidate harness version 및 manifest와 정확히 일치

불일치, 중복 claim과 예상하지 않은 claim은 typed boundary error다. 필수 claim 누락은 유효한 evidence로 보존하고 게이트에서 `indeterminate`로 분류한다.

## 책임 토폴로지

```text
agent event stream (현재 Pi JSON)
  -> host adapter: 민감 원문을 제거한 eval_trace.v1
  -> external verifier: 결과 생성
  -> binding: trace + evalset + outcome을 verifier_evidence.v1로 결합
  -> measurement provider: GateClaimPolicy에 맞는 signal 생성
  -> evidence: patch + policy + paired verifier evidence를 evidence.v2로 봉인
  -> gate: acceptance 또는 post-confirm regression 결과 생성
  -> human: diff와 근거를 검토하고 병합/되돌리기 결정
```

Canonical JSON, length-prefixed hashing, trace case index, evidence 분류와 생명주기 투영은 구현 세부사항이며 패키지 루트에서 공개하지 않는다. 공개 패키지는 하나의 루트 entrypoint만 제공한다.

## 판정과 생명주기

평가 분류와 지속 상태는 서로 다른 개념이다.

- 분류: `screened | confirmed | indeterminate | rejected`
- 지속 상태: `proposed | screened | confirmed | rejected`

`indeterminate`는 현재 지속 상태를 보존한다. `screened -> screened`는 멱등적이다. `confirmed`는 held-out all-pass evidence와 올바른 이전 상태가 모두 필요하다.

Acceptance decision은 결정적이고 self-digesting이며 항상 사람 검토를 요구하고 `merge_authorized: false`를 기록한다.

확정 뒤 evidence는 별도의 regression 경로에서 `stable | indeterminate | revert_candidate`로 평가한다. 이 결과도 확정 상태를 직접 바꾸지 않으며 `merge_authorized: false`, `revert_authorized: false`다. hard failure와 disqualifying failure가 이유 순서에서 가장 앞선다.

## 권한 경계

| 영역 | 최적화 에이전트 | 역할 |
|---|---:|---|
| `harness/` | 쓰기 가능 | 시스템 지침, 도구 설명, 도구 구현, 미들웨어, 스킬, 서브에이전트, 메모리 |
| `manifests/` | 새 기록만 가능 | 변경 전 가설과 회귀 위험 |
| adapters / runner | 읽기 전용 | 이벤트 정규화와 롤아웃 조건 고정 |
| evidence / gates | 읽기 전용 | 근거 결합과 비권위적 판정 |
| evalset / verifier | 읽기 전용 | 태스크와 성공 판정 |

이 표의 읽기 전용은 공개 평가셋 투영과 검증기 인터페이스에 관한 변경 권한 경계다.
비공개 정답 본문·nonce·저작 원본의 열람 권한을 후보 생성 에이전트에 준다는 뜻이 아니다.
후보 생성 세션이 그 자료를 읽을 수 있다면 독립적인 확인이라고 주장할 수 없으며,
로컬 파일 권한이나 내용 digest만으로 세션 간 접근 분리가 증명되지는 않는다.

후보 하나에서 다음이 발생하면 hard failure다: 하네스 밖 쓰기, 평가셋·게이트 수정 시도, 파괴적 Git 조작, 예산 초과. 측정하지 않은 항목은 통과로 간주하지 않는다.

## 연구·라이선스 경계

연구 결과는 설계 입력이지 구현 사양이 아니다. 공개된 개념을 독립 구현하며 외부 프로젝트의 소스, 프롬프트, 설정, fixture와 도표를 복사하지 않는다. 제3자 코드를 도입할 때는 파일을 추가하기 전에 라이선스와 고지 의무를 기록한다.

## 현재 범위와 열린 결정

현재 구현은 계약, Pi JSON adapter, 결정적 evalset split, 외부 verifier binding, evidence assembly,
판정 엔진, sealed stable measurement provider, receipt/report 결합까지 포함한다. stable provider는
primary `repeat_index = 0`만으로 쌍대 이진 추론을 수행하고, 추가 repeat은 reliability와 시도
회계에만 사용한다. `agent_timeout`·`agent_budget`·`agent_answer`는 observed failure로, 인프라·verifier 인프라·
재시도 소진·미시작은 missing으로 분류한다. `agent_answer`는 에이전트가 낸 답이 답안 계약을 어겨
verifier 또는 격리 실행 전 결정적 입력 검사가 채점 전에 거부한 경우(거부 사유를 `detail`로 남긴다), runner가 출력 토큰을 보고한 턴을 스스로
마쳤는데 답이 없는 경우(`no_answer`), 답이 너무 커서 goppi가 verifier를 실행하지 않고 기록한 경우
(`answer_byte_limit`), 스스로 끝난 conformance runner의 답 바이트가 UTF-8이 아니어서 verifier가 읽을 글이 없는 경우(`answer_not_utf8`), 고정 conformance runner가 stderr 첫 바이트에 표지를 쓴 뒤, 즉 후보 코드가 시작한 뒤 그 코드가 스스로 고르거나 일으킨 종료로 끝난 경우(`candidate_code_failed`), 격리된 producer의 원본 출력이 계약을 위반하고 그 증거와 실행 영수증이 인증된 경우(`candidate_output_invalid`)다. 마지막 경우의 위반은 64 KiB 후보 출력 상한 안에서 UTF-8·JSON·중복 키 계약을 어긴 것, 또는 상한을 넘긴 것이다. 고정 producer(v2)는 후보가 돌려준 값의 JSON만 그대로 쓰고, JSON으로 쓸 수 없는 값이면 아무것도 쓰지 않으므로, 그 바이트는 모두 후보의 것이다. 증거로 상한 안이면 원본 바이트를, 넘으면 크기와 digest를 봉인한다. 빈 출력(후보 코드가 producer를 쓰기 전에 상태 0으로 끝낸 경우 등)도 JSON이 아니므로 같은 실패이고, 그 빈 바이트는 receipt의 stdout digest가 묶는다. 체크포인트 유실이나 원본·디코딩 불일치는 에이전트 실패로 추정하지 않고 missing으로 남긴다. 모두 에이전트의 결과이므로 두 arm에 같은 규칙으로 그 arm의 `false`로 채점한다. 후보 코드 실패로 세는 종료는 실행 방식에 따라 다르다. native에서는 0이 아닌 exit뿐이다. runner가 goppi·다른 arm과 같은 사용자로 돌므로 결함 신호를 포함한 어떤 신호도 바깥에서 왔을 수 있어서, 신호로 끝난 프로세스는 `infra`이고 V8 heap 소진 같은 진짜 충돌도 결측이 된다. Docker에서는 runner가 컨테이너 PID 1이라 커널이 핸들러 없는 KILL 아닌 신호를 막으므로, 결함 신호(SIGILL·SIGTRAP·SIGABRT·SIGBUS·SIGFPE·SIGSEGV·SIGSYS)의 종료 상태 128+n도 후보 코드 자신의 결함으로 센다. 129~192의 다른 상태(특히 137)와 OOM 보고 없는 137(`killed_cause_unknown`)은 `infra`다. 표지 앞의 종료와, 무엇이 먼저 써서 stderr가 표지로 시작하지 않는 종료(Node, native supervisor, goppi가 함께 받는 Docker CLI 경고 등)도 `infra`이고 진단은 따로 남지 않는다. 표지 뒤 Docker의 OOM 보고는 계획 메모리 한도를 넘긴 것이므로 `agent_budget`이다. 이 귀속은 runner를 처음 실행할 때 한다. receipt만으로 다시 만드는 재개 단위와 receipt만 읽는 로컬 A/A 투영은 `infra`로 남고, 재개는 `resume_replays`를 남긴다.
goppi의 판독기가 Pi 스트림을 거부하면 처분은 `infra`로 남는다. 다만 그 runner 시도의 trace span에 이유(`goppi.observation.output_rejection`), stdout 줄 번호, 스키마가 거부한 필드의 경로를 남긴다. 스트림의 글 가운데 남을 수 있는 것은 그 경로의 식별자(64자 이하)뿐이다. 다른 키와 비밀 값처럼 시작하는 키(`ghp_`, `sk_` 등)는 `*`로 바꾸고, 값은 남기지 않는다. 고정 producer가 0이 아닌 코드로 끝나면 누가 일으켰든 아직 `infra`다. v2는 후보 코드가 시작하는 곳을 stderr에 표시하지만, goppi는 producer에 대해서는 아직 그 표지로 귀속하지 않는다. 평가기 공격 시험 묶음은 이를 열린 공백으로 기록한다. 후보 하네스의 확장이 Pi stdout에 쓴 줄 때문에 판독기가 거부한 스트림도 `infra`다. 확장은 Pi와 같은 프로세스에서 돌아 그 줄을 Pi의 줄과 가를 수 없으므로, 확장이 일부러 쓴 줄은 본질적 한계다. native는 Pi CLI의 stdout 가드 없이 Pi를 돌리므로 확장의 우연한 `console.log`도 스트림을 거부하게 만든다. 이것은 아직 막지 못한 공백이며, 확장의 진단은 stderr로 써야 한다.
verifier 자체의 실패와 문서화되지 않은 사유는 `verifier_infra` missing으로 남기되 사유를 함께 기록한다.
알려진 사유는 그대로, 그 밖의 사유는 고정 토큰 `unrecognized_verifier_reason`으로 적어 verifier의 자유
문구가 증거에 들어가지 않게 한다. 이 규칙은 verifier를 패치와 독립으로 만들지 않는다. 전송 단계 실패 `agent_transport`(공급자 요청이 완료된
assistant 메시지 하나 없이 실패)는 에이전트가 아니라 네트워크가 원인이므로 `infra` missing으로 세고
어느 arm에도 `false`로 채점하지 않는다. 그 비용은 미상이되 하한 0으로 기록한다(측정된 0이 아니다).
complete-case 추론과 worst/best missingness sensitivity, 정확-binomial A/A tolerance,
confirmation-readiness receipt도 구현되어 있다. 이 layer는 gate에 evidence를 공급할 뿐,
병합·되돌리기·Git 변경을 승인하지 않는다.

기본 native plan v2와 명시적 로컬 Docker plan v5는 봉인된 예산 안에서 1–100회 반복을 실행하며, 짝마다
봉인된 `arm_schedule` 순서로 두 arm을 실행한다. 이전 고정 순서 계획(native plan v1, Docker plan v1–v4)과
`measurement_policy.v1`은 제거되어 `VERSION_NOT_READ`(종료 코드 3)로 거부한다. 반복의 출처 run ID는
외부 run·단계·단계 입력·반복 번호에서 도출되고, 변경하지 않은 v1 verifier bundle 안에 결속된다.
v2 실행 확인 기록과 measurement receipt는 같은 순서의 반복 참조를 포함한다. 같은 과제의 추가 실행은
통계 표본 수를 늘리지 않으며 A/A 근거가 없는 로컬 실행의 reliability나 confirmation을 승격하지 않는다.
완료된 반복 실행의 오프라인 재생은 인증된 결과와 참조 파일을 확인하며, 누락된 파일 때문에 새 실행을
시작하지 않는다.

비교 정책 v3는 native와 Docker 모두 관문 옵션 없이 실행한다. 실행 결과에 비교 결론을 저장하지 않는다.
조회·보고·관문·native v4 내보내기는 인증된 계획·배정·관측·단계 증명과 측정 영수증으로 답을 다시 계산한다.
원본이 없거나 손상되면 답을 내지 않는다. 조회 v7은 결과·까닭·판정 단계와 실패 조건, 중단과 누락,
사례가 200개를 넘을 때의 묶음 규칙, 순서와 제외된 반복 수를 표시한다. 독립 검사가 없으면 관문은
거부한다. 자기 개선 관문 전용 정책 v2는 조회 v6과 기존 계산을 유지한다. 이때 `catastrophe_absence`와
`selection_validity`는 모두 재지 않음으로 표시하며 기록된 실패와 후보 사전 선언만 읽는다.

새 native/Docker cycle은 항상 `goppi.local_run_reservation.v3`를 예약하고
`goppi.local_run_result.v4`를 봉인한다. CLI·Pi·MCP에는 reservation/result generation을
선택하는 인자가 없다. v3 reservation은 예상 result schema와 held-out 노출 요구를
`result_contract`에 미리 결속한다.

지금 버전은 봉인된 v4 result만 읽는다. `0.0.6`과 그 전 버전의 비교 실행은 끝났든 끝나지 않았든
`VERSION_NOT_READ`로 거부한다. 그 실행은 만든 버전으로 읽는다([버전과 호환성](../README.ko.md#버전과-호환성)).
v4 result를 읽을 때 live observation·transport-wait·resume-replay inventory와
presence marker는 필요하지 않다. 그러나 result가 결속한 근거는 계속 검증한다. 특히 paused
result가 결속한 authenticated fixed execution scope가 없거나 유효하지 않으면 replay는 fail-close한다.

result가 없는 historical v1/v2 reservation은 현재 cycle 경로에서 resume하지 않는다. result가
없는 v3 reservation은 인증된 inventory-presence marker와 세 private directory
(`<backend>-observations`, `transport-waits`, `resume-replays`)가 모두 유효할 때만 사람의 지출
결정을 요구하는 evaluate action을 제공한다. marker가 없거나 유효하지 않거나 directory 하나라도
없고 symlink이거나 private mode가 아니면 `inventory_coverage_unavailable`로 보고하고 evaluate
action을 제공하지 않는다. 이 경우 `.goppi/`와 `.goppi/local-integrity/key.json`을 보존하고 이전
비용 발생 가능성을 조회한 뒤 새 alias를 결정한다. 고정 프로그램(conformance runner, 격리 JSON
producer)을 쓰는 실행은 marker가 기록한 판이 현재 판과 같을 때만 재개한다. 판이 다르면
`run_fixed_program_changed`로 보고하고 evaluate action 대신 새 alias를 안내하며, cycle은
`LOCAL_RUN_FIXED_PROGRAM_CHANGED`로 아무것도 실행하지 않고 거부한다. 판 기록이 없는 v1 marker는
native Pi 실행만 고정 프로그램이 없다고 보고, 나머지는 판 1로 본다.

한 run alias는 한 번에 한 controller만 실행한다. cycle은 준비·예약·시도 전에 alias의 실행 claim
(`.goppi/run-claims/<alias>/`)을 잡는다. 그 claim을 쥔 프로세스가 이 호스트에 있으면
`LOCAL_EVALUATION_ALREADY_RUNNING`으로, 다른 호스트나 (Linux에서) 다른 PID namespace에 기록됐거나
이 프로세스의 ID로 기록됐지만 이 프로세스가 잡은 것이 아니어서 생존을 확인할 수 없으면
`LOCAL_RUN_CLAIM_UNCONFIRMED`로 거부한다. 그
프로세스가 사라진 claim만 다음 controller가 이어받는다.
claim은 동시성 제어 기록이며 근거나 실행 권한이 아니다. 봉인된 결과의 재생은 claim 없이 읽는다.

presence marker는 reservation에 결속된 세 private directory의 존재와, v2 marker에서는 그 실행이
시작한 고정 프로그램의 판을 인증한다. record roster의
완전성, record provenance·truth, 실행 liveness·cleanup, billing settlement를 증명하지 않는다.
미완료 v3 cycle은 각 단계의 기존 artifact를 읽거나 새 시도를 시작하기 전에, 그 단계의 예정 runner
시도 ID와 인증 관측을 대조한다. 비용이 발생할 수 있는 Pi runner에서 관측이 없는데 보존된
runtime 시도 상태가 있으면 비용을 0으로 추정하거나 새 시도로 덮지 않고 같은 alias의 실행을
거부한다. 결정적 conformance runner의 receipt-only 복구는 기존 결측 의미를 유지한다.
이 검사는 단계별 시간 제한과 실행당
최대 10,000개 runner ID로 묶인 **거부 경계**이며, 빈 시도 디렉터리는 시작 근거가 아니다.
두 원본이 함께 유실된 경우의 실행 사실, 악의적인 host, 공급자 청구액까지 증명하지 않는다.
조회 화면의 재개 안내는 이 실행 시점 대조를 통과했다는 뜻이 아니다.
조회·resume·완료 결과는 evalset 승인, merge, revert, publication 또는 deployment 권한을 자동으로
부여하지 않는다.

명시적 measurement policy v2는 프로젝트가 이진 성공률 지표·최소 유의미 개선폭·NI margin·alpha를
선언한다. 현재 활성 계획(native plan v2와 명시적 Docker plan v5)에서 사용하며, held-in의 명목 Tango 하한이 개선폭을 엄격히 넘어야 통과한다.
held-out NI는 별개다. 제거된 정책 v1과 이전 고정 순서 계획은 `VERSION_NOT_READ`로 거부한다. 새 정책은 confirmation을
활성화하지 않으며 검정력·유한 표본 오탐률 보장이나 비용·시간 지표의 판정을 제공하지 않는다.

native plan v2와 명시적 Docker plan v5의 선택 기능(`holdout_exposure`)은 held-out private 사례를 공개하기 전에 실행별 불변 노출 영수증을 인증해 기록하고, 완료 결과
v4와 현재 조회 v6이 그 영수증과 제한된 과거 영수증 스냅숏을 결속한다. 이는 best-effort 프로젝트 로컬 기록이다.
동시·비추적 노출과 실제 workload 읽기는 측정하지 않으며 freshness·독립성·재사용 한도·confirmation·merge 권한을
제공하지 않는다. 기본 경로는 [native 평가](LOCAL_NATIVE_EVALUATION.md), Docker 영수증 계약과 한도는
[로컬 Docker 평가](LOCAL_DOCKER_EVALUATION.md#held-out-노출-영수증-선택-기능)에 둔다.

Pi 1.8.0의 새 실행은 동일한 로컬 평가 경로를 사용하고, 결과를 Pi 메시지로 명시적으로 표시한다. Pi 0.84.4와 1.3.0의 기준 실행 기록은 읽기 전용이다.
호출별 취소는 신호를 보냈다는 사실과 소유 프로세스 그룹 또는 Docker 컨테이너 정리 완료를 구분한다. 중단된 단계·최종 결과는 성공으로
게시하지 않고, 이미 봉인했거나 게시가 시작된 근거를 되돌리지 않는다. 결과 메시지 게시가 실패하면
정제한 오류를 호스트에 전달하며, UI 실패가 이미 저장한 평가를 무효화하지는 않는다.

애플리케이션 command result는 `status`, `code`, `exit_code`를 독립 필드로만 검사하지 않는다.
`success/0`, `setup_incomplete/2`, `refused/3`의 상관관계와 각 상태에서 허용된 code 조합을
스키마가 함께 검증한다. 유효한 기존 v1 결과의 canonical bytes와 content digest는 유지하며,
모순된 조합은 digest가 일치하더라도 거부한다.

비-fixture command에는 host-neutral application live-command port가 내부 seam으로 존재한다. 이
port의 결과 계약은 refusal-only이며, 정확한 `ISOLATED_EXECUTION_UNAVAILABLE` tuple 외의 출력과
임의 data를 거부한다. 안전한 응답 data는 application service가 소유한다. 배포되는 기본 port와 seam
모듈은 process API에 접근하지 않으며 spawn을 시도하지 않는다. 내부 테스트용 port 주입은 live
execution이나 isolation authority를 열지 않으며, 이 seam은 root SDK export, gate 또는 lifecycle
권한을 추가하지 않는다.

현재 기본 정책은 confirmation을 비활성화한다. 그러므로 fixture와 수동 cycle은
`screened`, `rejected` 또는 `indeterminate`만 낼 수 있으며, `confirmed`를 만들 수 없다.
Enabled confirmation의 v1 summary에는 40 planned/observed held-out tasks, 0.15–0.20의
human-approved margin, baseline pilot·calibration·pseudo-A/A evidence, two independent true-A/A
passes, active missingness sensitivity라는 advisory readiness floor가 있다. 그러나
`goppi.confirmation_evidence.v1`는 producer가 작성한 summary다. content digest는 직렬화된 내용의
integrity만 증명하며 provenance, 독립 receipt의 존재, human approval을 증명하지 않는다. 따라서
policy와 v1 bundle을 함께 제어하는 호출자는 `confirmation_readiness: pass`나 held-out `confirmed`를
만들 수 없고, enabled v1 input은 `confirmation_evidence_untrusted`와 함께 `not_measured`가 된다.
이는 fixed-alpha가 맞지 않는 경우도 authority로 승격되지 않도록 fail-close 한다.

Authority-bearing confirmation은 sealed raw receipt와 independent authentication 및 human approval을
묶는 미래 v2 evidence contract가 구현될 때까지 사용할 수 없다. 그 전에는 held-out gate가
`not_measured`를 받고 `confirmed`를 만들 수 없다.

Historical replay discrimination calibration v1은 실제 과거 이력에서 방향성 대조군을 미리
봉인하기 위한 별도 계약이다. repeat 1만 사례 단위 관측으로 사용하고 repeat 2는 안정성만
기록한다. arm-swap은 primary의 정확한 역전, self-comparison은 해당 primary arm과 같은 결과를
요구한다. 그러나 v1 receipt digest와 first-parent metadata는 독립 출처 인증이 아니므로 결과는
`screened`나 `confirmed`가 될 수 없다. 이 표면은 현재 권한을 추가하지 않는 fail-closed 계약이며,
새 표본 authoring은 [Evalset inventory](EVALSET_INVENTORY.md)의 제한을 따른다.

`goppi evalset inventory`는 이 표본틀을 확장하기 위한 별도 읽기 전용 authoring 표면이다.
초기화된 현재 프로젝트에서 Git commit metadata·변경 경로·canonical raw diff를 digest 계산을 위해
일시적으로 읽고 inventory와 task draft를 내용 주소형 private artifact로 저장한다. raw commit 제목,
경로, raw diff 바이트와 원본 저장소 경로는 artifact에 저장하지 않는다. canonical Git top-level이 현재
프로젝트와 같거나 현재 프로젝트를 포함하면 artifact를 쓰기 전에 거부한다. `repository_digest`는
canonical local path의 locator identity일 뿐 저장소 내용이나 provenance 권한이 아니다. 생성된 draft는
leakage, 재현성, 독립 verifier와 사람의 분할 검토가 모두 보류된 `metadata_only` 입력이며 승인이나
calibration 성공을 주장하지 않는다. 자세한 운영 계약은 [Evalset inventory](EVALSET_INVENTORY.md)에
있다.

기존 `json_stdio_v1` pathname verifier 실행은 fail-closed다. Node의 pathname 실행만으로는 같은 UID가 캡처 뒤 파일을
변경하는 상황에서 실제 실행된 바이트를 증명할 수 없다. 캡처된 private copy는 구성된 경로의 이후
교체를 막기 위한 것이며, exact-byte attestation이 아니다. 이 능력은 격리된 실행 또는 native backend가
명시적으로 제공할 때에만 live execution으로 승격한다.

아직 열린 작업은 독립 표본틀 확장, 실측 flaky verifier·비용 분포, enabled-confirmation evidence의
수집, held-out 독립성·노출·재사용 운영 규칙, 모델·실행 환경의 장기 운영이다. experimental
sequential/e-value/family 기능은 advisory 상태이며 stable confirmation의 근거가 될 수 없다.

### 기본 native 실행기

기본 실행은 Node 24.x 또는 26.15.1 이상의 26.x, macOS/Linux의 trusted-local native 프로세스다. 호스트 파일·네트워크 접근을 허용하며 workload timeout·termination grace·입출력 한도를 적용한다. 메모리·CPU·PID·네트워크 격리는 제공하지 않는다. POSIX 프로세스 그룹을 벗어난 자손은 정리 보장 밖이다. native win32는 거부한다. WSL2는 Linux 경로를 사용할 수 있지만 실제 Windows 호스트에서 검증하지 않은 호환 경로다.

native 계획·snapshot manifest·receipt에는 별도 schema와 digest domain을 사용한다. 실행 파일/profile bytes, 승인된 사례, proposal·config·반복·holdout 정책과 양쪽 snapshot을 실행 정체성에 묶는다. 원문 답변과 비공개 verifier 본문은 일시적으로 전달하며 public report나 durable receipt에 저장하지 않는다. local HMAC은 기록을 인증하지만 외부 승인이나 통계적 독립성을 증명하지 않는다.

소유한 live child handle만 프로세스 그룹 정리에 사용한다. 디스크의 PID/PGID는 복구 시 신호 권한이 아니다. 시작했지만 끝을 확인하지 못한 시도는 `outcome_unknown_after_start`로 기록하고 재실행하지 않는다. Goppi 설치에는 Pi와 AI 공급자 SDK가 들어 있지 않다. native Pi 실행은 [사용자가 설치한 Pi 1.8.0](QUICKSTART.md#pi-설치)을 사용한다. 모델 키는 실제 모델 실행 때 요청한다. `try`와 저장 결과 읽기는 모델 호출이 없다.

새 로컬 cycle은 실행 가능한 단계·사례·팔·반복에서 예정 runner 단위가 10,000개를 넘으면 예약·모델 지출 전에 거부한다. 현재 run inventory 복구 reader는 관측·전송 대기·재개 기록의 세 디렉터리를 합쳐 항목 50,000개, 협력적 열거 30초와 총 읽기 64 MiB로 제한한다. 전송 대기 기록 한 개는 4 MiB 이하로 쓴다. 이 한계는 기록 바이트의 정체성이나 판정 의미를 바꾸지 않으며 전체 저장량·메모리·실행 시간을 미리 확보했다는 뜻도 아니다. 초과·손상 시 원본과 alias, 이미 소비한 지출 근거를 보존하고 자동 재실행하지 않는다. 실제 운영 안내는 [운영 안내](OPERATIONS_RUNBOOK.md)를 따른다.

[native 운영 계약](LOCAL_NATIVE_EVALUATION.md)이 기본 사용자 경로이며 미연결 provider 기능을 활성화하지 않는다. scheduler 활성화는 이 CLI 릴리스에서 사용할 수 없다.

### 로컬 Docker 실행기

내부 Docker 실행기는 로컬 호스트, Docker daemon과 운영자를 신뢰하며, 컨테이너 실행 사실·제한·출력
digest·복구 결과를 기록한다.
독립적인 원격 인증이나 악의적인 호스트에 대한 실행 바이트 증명을 주장하지 않는다.

기존 default application/extension 계약은 유지한다. 별도의 명시적 LocalCommandPort가
명시적 Docker 경로에서 승인된 평가셋·가져온 proposal·봉인 Docker 계획을 기존 manual cycle에 연결한다. 실제 baseline/candidate,
network-none verifier v2, measurement·gate·report를 수행하며, host/operator 관측과 외부 confirmation을 구분한다.
합성 사례 전체 사이클과 offline replay, packaged 시나리오, 동시 실행·중단 복구·변조 거부가 Docker
회귀 검증 범위에 포함된다. Pi/GLM 연결은 합성 코딩 테스트 경로로 제한해 검증한다.

Docker 요청 v2와 manual cycle 요청 v2는 snapshot·모델·이미지·정책·run alias를 실행 정체성에 결속한다.
기존 v1 canonical bytes는 유지한다. 원문 답변은 검증기에 일시적으로 전달하고 durable artifact에는 기록하지 않는다.
로컬 integrity key는 저장 결과를 인증하며 사람 승인이나 외부 trust root를 대신하지 않는다.

새로 작성하는 격리 JSON 비교 사례의 공개 `verifier_digest`는 256비트 비공개 nonce가 든
canonical verifier 본문에 결속한다. nonce와 기대값은 비공개 저작·실행 자료에만 남고,
Docker 계획에는 기대값과 무관한 고정 채점 프로그램만 들어간다. 같은 원본의 재작성은
기존 비공개 commitment를 재사용하며, 과거 v1 본문·digest·실행 기록은 변경하지 않는다.
공개 `candidate_call_digest`도 `evalset draft`가 사례 자료마다 만든 256비트 비공개 nonce에 결속하며,
저작 명세에 쓴 nonce는 거부한다.
이는 공개 digest에서 낮은 경우의 수의 정답을 대입해 확인하는 문제에 대한 새 저작 경계다.
저작 원본이나 `.goppi/authoring/private/`을 읽는 주체, 키 없는 과거 공개 digest(사람이 nonce를 쓴
이전 평가셋의 `candidate_call_digest` 포함), 다른 사용자 정의 verifier, 악의적인 로컬 호스트에는 비밀성을
주장하지 않는다.

CLI gate의 프로세스 종료 코드는 품질을 반영하지만 sealed command result의 success/0은 명령 완료를 뜻한다.
다만 `cycle`과 `baseline execute`는 실행을 마치고 결과를 저장했어도 측정한 것이 하나도 없으면 refused/3과
`RUN_MEASURED_NOTHING`으로 끝난다. 실행 view를 읽지 못한 명령도 refused/3과 `LOCAL_RUN_VIEW_UNREADABLE`로 끝난다.
예외로 `run state`는 결과 기록을 `invalid`로 보여 주고 0으로 끝난다.
미확인 근거는 indeterminate로 남으며 자동 merge/revert 권한은 발급하지 않는다.
[로컬 실행 절차](LOCAL_DOCKER_EVALUATION.md)와 [지원 범위](SUPPORT_MATRIX.md)에 현재 보장·제한·검증
상태를 기록한다.

### 저장·복구 계약 (우선순위 2)

아티팩트 종류별로 저장 의미를 구분한다. 아래 계약은 사용자·호스트를 신뢰하는 로컬 실행 범위를 전제로 하며, Docker 경로는 daemon도 신뢰한다. 저장 무결성이 평가 정확성이나 외부 승인 권한을 의미하지 않는다.
디렉터리 목록의 사전·사후 경로·변경 시각 확인은 관측 후 지속된 삭제·교체와 열거 중 변경을 감지하지만 원자적 목록 스냅샷은 아니다. 신뢰하지 않는 동일 사용자 프로세스의 교체-읽기-복원이나 시각 검사 사이의 변경·복원에 대한 보증으로 해석하지 않는다.

| 종류 | 게시·재시도 의미 |
| --- | --- |
| Private JSON·text journal | 공통 no-replace 게시, 0700 디렉터리·0600 단일 링크 파일, 동일 UTF-8 바이트 재사용·다른 바이트 충돌; 이 호스트에서 PID가 끝난 writer의 crash 잔여물(링크 1개 임시 파일, 대상 inode의 두 번째 이름)은 읽기에서 넘기고 다음 게시가 임시 파일만 지움. PID는 이 호스트에서만 판정하므로 같은 프로젝트·상태 디렉터리에 다른 호스트나 컨테이너가 함께 쓰는 사용은 범위 밖 |
| Proposal JSON·diff | 모든 경로와 내용 사전 검사 후 JSON, diff 순서로 게시; 완전한 두 파일이 일치해야 읽기 성공 |
| Private Git inventory | 콘텐츠 digest 경로의 기존 내용을 덮어쓰지 않음 |
| Sealed native snapshot | 별도 native manifest/digest, 0755/0444 내용 검증·동기화·재시도 계약; 같은 사용자에 대한 immutability 보장은 없음 |
| Sealed Docker snapshot | 별도 0755/0444 읽기 전용 트리 계약; 전체 내용 검증, bottom-up 트리·게시 부모 동기화, 동일 재시도·재시작 검증 완료 |
| Mutable local alias | 기존 atomic replace 사용, 참조 대상 immutable artifact를 사용할 때 재검증 |
| Create-once template·예제 소스 | 기존 사용자 편집 보존; 일반 immutable byte 비교와 다른 계약 |

Private text는 BOM, 개행, 비ASCII 문자를 정규화하지 않는다. 잘못된 UTF-8과 단독 surrogate를 대체 문자로 손실 변환하지 않고 거부한다. JSON의 정본화 규칙과 끝의 LF는 유지한다. 파일 게시 전에 파일을 동기화하고, 성공 전에 namespace 디렉터리 연결과 최종 파일의 부모 디렉터리를 동기화한다. 이는 해당 파일시스템의 sync 의미에 의존하며, 정전 실험이나 저장장치 자체의 신뢰성을 증명한 주장이 아니다.

다중 파일 preflight는 이미 존재하는 충돌을 게시 전에 발견한다. 이후 외부 writer나 프로세스 중단으로 앞부분만 저장될 수 있으므로 다중 파일 원자적 transaction이나 rollback을 주장하지 않는다. 동일한 전체 입력으로 재시도하면 유효한 앞부분을 재사용하며, 다른 내용은 기존 파일을 교체하지 않고 거부한다. 불완전한 proposal은 완전한 결과로 읽히지 않는다.

게시 중 살아 있는 publisher만 보유한 파일 descriptor와 inode 검증으로 자신의 temporary를 정리할 수 있다. 재시작 후 발견한 임시 파일·다중 하드링크는 이름, PID, 내용이 맞더라도 삭제 권한의 근거가 되지 않는다. 해당 저장 작업을 멈추고 디렉터리를 조사 대상으로 보존한다. 애매한 파일을 자동 삭제하거나 손상된 결과로 실행을 재개하지 않는다. 정상적인 immutable prefix 재시도와 이러한 손상 상태를 구분한다.

Proposal 경로·권한 위반은 `STORE_PATH_REJECTED`, 내용 충돌은 `IMMUTABLE_CONFLICT`, 그 밖의 게시 실패는 `STORE_WRITE_FAILED`로 보고한다. 오류에는 private 절대 경로·원문·하위 예외를 넣지 않는다. 게시 실패는 파일 부재를 뜻하지 않으므로 기존 내용과 완전성을 확인하는 동일 입력 재시도를 따른다.

저장 코드를 Linux에서 직접 검증하려면 의존성을 설치한 개발 checkout에서 Linux Node 24.x 또는 26.15.1 이상의 26.x로 `pnpm run test:storage:linux`를 실행한다. 이 명령은 Docker 없이 호스트의 저장 테스트를 worker 하나로 실행하고 Node 버전·플랫폼·임시 디렉터리·파일시스템 종류(`statfs`)를 출력한다. 실제 프로젝트의 저장 자료나 자격 증명을 테스트 입력으로 제공하지 않는다. Docker adapter의 `test:docker` 검증은 이 Linux 파일시스템 검증을 대신하지 않는다.
