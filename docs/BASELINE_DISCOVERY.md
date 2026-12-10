# 제품 기준선 탐색

`goppi baseline`은 후보나 proposal을 만들기 전에 승인된 평가셋의 `explore` 사례만
기준선 하네스로 실행한다. 이 결과는 실패 사례를 찾기 위한 관측이며, 쌍대 효과·held-out
확인·병합 결론을 만들지 않는다. `confirm` 지시문과 검증 자료는 이 경로에 공개되지 않는다.

이 경로는 실제 하네스의 실패를 먼저 확인하거나, confirm 자료를 노출하지 않고 explore 실패를
후보 작성자에게 전달하거나, 결과를 다른 AI 에이전트와 분석 도구가 읽는 중립 형식으로 내보낼 때
사용한다. 이미 변경안이 있어 기준선과 후보를 비교하려면
[paired cycle](LOCAL_NATIVE_EVALUATION.md)을 사용한다. 기준선 export를 paired 결과로 취급하지 않는다.

## 실행 전에 준비할 것

`goppi try`의 합성 예제는 결정적 paired-cycle plan이다. 이를 `baseline prepare`의 spec으로
사용할 수 없다. 실제 기준선 탐색은 모델 기반 Pi plan 또는 opt-in Claude baseline preview를
사용하며, 실행 시 provider credential과 별도의 input-bound grant가 필요하다. Draft와
`baseline prepare`는 평가 모델을 호출하지 않지만 `baseline execute`에는 모델 비용이 들 수 있다.

1. 별도 프로젝트에서 `goppi init --target harness`를 완료하고 실제 하네스 파일을 둔다.
2. 실제 업무 사례로 evalset을 draft한 뒤 누출·분할·confirm 분리를 검토하고 approve한다.
3. 후보 변경과 독립적으로 판정하는 verifier를 준비한다. 올바른 답, 의도적 오답, malformed 입력을
   직접 넣어 프로토콜과 판정 방향을 확인한다. baseline prepare는 이 의미 검사를 대신하지 않는다.
4. runner와 verifier 실행 파일 digest, 사례별 시간·토큰·비용 예산, 보존 profile을 검토한다.
5. 모델 키와 authoring/grant 파일을 Git 밖의 비공개 경로에 둔다.

[첫 실제 평가](FIRST_OWN_EVALUATION.md)는 evalset 작성부터 이 기준선 경로까지 연결한다.

## 준비, 실행 승인, 조회

먼저 native plan spec을 비공개 프로젝트 파일로 작성한다. `approved_draft`는 승인된 draft의
alias 또는 digest여야 한다. `max_reported_cost_usd`는 Pi가 보고한 비용을 보고 실행을 멈추는
상한이며 provider 청구 hard cap이 아니다. Pi 확장을 지정한 기준선에서는 그 확장이 Pi와 같은
프로세스에서 Pi가 보고하는 사용량을 고쳐 쓸 수 있으므로 이 상한이 그 지출을 잡는다고 보장하지
않는다([측정 프로필](MEASUREMENT_PROFILES.md#boundary-contract)).

Pi에서 확장 진입점을 지정하지 않는 기준선은 설치된 명령으로 현재 authoring plan 전체를
만들 수 있다. 모델에는 기본값이 없고 verifier는 65,536 UTF-8 byte 이하의 비공개
project-relative regular file이어야 한다. JSON 결과에는 verifier 원문이 포함되므로 `umask 077`과
비공개 출력 경로를 사용한다. 아래 plan ID, approved draft, model, attempt 수와 cost는 권장
기본값이 아닌 예시이므로 실제 평가에서 검토한 다섯 값으로 모두 바꾼다.

```sh
umask 077
chmod 600 verifier/verify.cjs
goppi config baseline-plan draft \
  --plan-id first-baseline \
  --approved-draft my-approved-evalset \
  --model glm-5.3-flash \
  --verifier verifier/verify.cjs \
  --max-fresh-runner-attempts 10 \
  --max-reported-cost-usd 0.25 \
  --json > .goppi/authoring/baseline-plan.json
```

명령은 파일을 쓰지 않으며 shell redirect가 출력 파일을 소유한다. 실패해도 redirect 대상이
생성되거나 비워질 수 있으므로 nonzero 종료 뒤에는 그 파일을 사용하지 않고, 자동화에서는 성공한
명령에만 prepare를 연결한다. `--human`은 verifier 원문과 경로를 표시하지 않는다. Draft는 승인된
evalset을 resolve하지 않고 하네스를 검사하지 않으며, 실행 권한 생성·credential 판독·프로세스나
모델 호출도 하지 않는다. `baseline prepare`는 검토된 evalset을 resolve하고 explore 선택,
harness, 실행 파일, resource와 budget을 결속하지만 credential을 읽거나 모델을 호출하지 않는다.
실행에는 별도의 input-bound grant가 필요하다.

확장 진입점이나 다른 Pi runner 설정이 필요하면 기존 `goppi config plan profile --json`의
identity와 [native runner 작성 안내](LOCAL_NATIVE_EVALUATION.md#author-a-model-backed-pi-plan)를
사용한다. Claude profile 명령도 spec에 넣을 완성된 `runner` 객체를 반환한다. 두 경로 모두
verifier, 승인 평가셋, resources, budget, retention은 별도로 작성하고 검토해야 한다.
Spec과 grant 파일은 비공개 권한(예: `chmod 600 <파일>`)으로 저장한다.
새 프로젝트에는 canonical graph/cache와 data identity를 결속하는 현재 authoring 경로를 사용한다.
단순 Pi 명령도 아래의 versioned wire contract를 출력한다. 기존 Pi 기록은 기존 읽기 계약으로
유지되며, Claude preview와 explicit Pi extension도 같은 현재 경로를 사용한다.

```json
{
  "schema": "goppi.baseline_discovery_plan_authoring.v2",
  "plan_id": "first-baseline",
  "approved_draft": "my-approved-evalset",
  "backend": "native",
  "runner": { "...": "the same pinned native runner contract used by a native plan" },
  "verifier": { "...": "the same pinned native verifier contract used by a native plan" },
  "resources": {
    "workload_timeout_ms": 120000,
    "termination_grace_ms": 1000,
    "stdout_bytes": 1048576,
    "stderr_bytes": 1048576
  },
  "rollout_budget": {
    "max_fresh_runner_attempts": 10,
    "max_reported_cost_usd": 0.25,
    "reported_cost_is_not_provider_billing_cap": true
  },
  "retention_profile": "audit_private"
}
```

```sh
goppi baseline prepare --spec .goppi/authoring/baseline-plan.json --run first-baseline --human
```

준비는 하네스와 정확한 explore 사례를 고정하고 `input_binding_digest`와 grant 양식을
출력한다. 모델을 호출하지 않고 grant를 자동 생성하지 않는다. 신뢰된 로컬 운영자가 정확한 digest,
만료 시각, 최대 fresh runner 호출 수와 보고 비용을 확인한 뒤 별도 비공개 grant 파일을
작성한다.

Grant 작성 전에는 준비된 검증기에 사람이 작성한 정답·오답 대조 사례를 실행한다.
[첫 평가의 검증기 점검](FIRST_OWN_EVALUATION.md#6-check-the-prepared-verifier)에 비공개 spec 양식이 있다.

```sh
goppi baseline check-verifier --run first-baseline --spec .goppi/authoring/verifier-controls.json --human
```

준비된 verifier·explore 자료·snapshot·사례별 유효 timeout을 그대로 사용한다. Goppi의 baseline
runner와 credential resolver는 호출하지 않지만, verifier는 신뢰된 로컬 코드로 실행되어 자체적으로
파일·네트워크·모델 서비스를 사용할 수 있다. 그 외부 활동을 관측하거나 차단한다고 주장하지 않는다.
프로젝트 정책이 자동 실행에 컨테이너를 요구하면 새 `check-verifier` 시도는 거부된다. 이 명령에는
Docker 대체 경로가 없으며, 이미 저장된 결과 조회와 필요한 비실행 복구는 별개다.
일치한 대조 사례는 해당 입력에서의 관찰일 뿐 검증기 전체의 타당성, 모델 성능이나 승인을 뜻하지 않는다.
오답에 대한 정상 false와 verifier crash·프로토콜 오류·정리 불확실성을 구분한다.

같은 suite/spec은 저장된 결과를 재사용한다. 변경된 답이나 기대값에는 새 suite ID가 필요하고,
준비된 검증기 변경에는 새 plan/alias가 필요하다. 중단 상태에서는 자동 재실행하지 않는다.

```sh
goppi baseline inspect-activity --run first-baseline --suite verifier-review-1 --human
```

관측된 cleanup으로 닫을 수 없는 상태는 실제 운영자 확인 후 `baseline reconcile-activity`의
비공개 확인서로 처리한다. 확인서는 관측된 cleanup이나 평가 승인이 아니며 원본 unknown 기록을
수정하지 않는다. 실행 중인 same-host owner는 확인서로 우회할 수 없다.

prepare 출력의 `plan_execution_limits`는 plan에 봉인된 숫자 상한을 다시 보여 준다.
`authorization_template.max_fresh_runner_attempts`는 선택된 explore 사례 수로 채워지며 plan 상한을
넘지 않는다. `authorization_template.max_reported_cost_usd`는 의도적으로 문자열 자리표시자이므로,
운영자가 `plan_execution_limits.max_reported_cost_usd` 이하의 실제 숫자를 선택해야 한다.

```sh
goppi baseline execute --run first-baseline --authorization .goppi/authoring/first-baseline.grant.json --human
goppi baseline inspect --run first-baseline --human
```

`baseline execute`의 JSON `next_discovery`와 사람용 출력은 같은 후속 상태를 사용한다.
`check_recorded_failure`는 실패 수만으로 제안 가능한 이진 실패가 확정됐다는 뜻이
아니다(`eligibility: "not_checked"`). 제시된 `propose draft` 명령은 기록된 실패를
다시 확인하며, 해당 사례가 없거나 선택이 필요한 상태를 반환할 수 있다. 부분 결과는
결측 검토를 우선하고, 실패가 없는 완전 결과는 적용 범위를 검토한다. 이 안내는
저장된 기준선 결과나 승인·실행 권한을 바꾸지 않으며, 파생 쌍대 계획의 Pi 1.5.0
기준선 요건도 완화하지 않는다.

Grant는 독립적인 사람 승인 증명이 아니라 신뢰된 로컬 운영자의 실행 의도 기록이다. 정확한
workspace 권한과 입력에 결속되고 실행 dispatch 전에 불변 상태로 소진된다.
평가셋 승인은 무엇을 측정할지 검토한 기록이고, grant는 그 고정 입력에 얼마만큼의 실제 호출을
허용할지 정한 기록이다. `max_reported_cost_usd`는 provider 청구 hard cap이 아니며 transport
중단 뒤 실제 청구 여부를 전역 exactly-once로 보장하지 않는다.
dispatch 뒤 결과 publication 전에 중단되면 상태는 `dispatch_recorded_activity_unknown`이며 같은 alias를 자동
재시도하지 않는다. 완료 결과를 다시 execute하거나 inspect해도 새 호출은 시작되지 않는다.
이 상태의 inspect는 정확한 run의 runner attempt와 evalset에 속한 미완료 checkpoint를 제한된
scan으로 확인해 digest와 보존 상태만 보여 준다. 답 본문을 노출하거나 점수로 취급하지 않으며,
scan이 불완전하면 빈 목록과 이유를 반환해 부재를 추정하지 않는다.
로컬 경로와 key 결속은 일반적인 다른 경로 복사를 거부하지만, 동일 경로와 비밀 key까지 복제한
다른 host 사이의 전역 중복 실행을 막는 분산 잠금 장치는 아니다.

결과에서는 planned/observed/missing 사례 수, true/false, 비용 출처와 lower-bound 여부,
observation 참조를 먼저 확인한다. `missing`을 실패나 0으로 바꾸지 않는다. false 사례는 후보
가설의 입력이 될 수 있지만, 실패 하나만으로 전체 성능이나 일반화를 주장하지 않는다.

검증기가 실제로 `binary false`로 판정한 explore 사례는
[제안 작성 안내](FIRST_OWN_EVALUATION.md#after-the-baseline-test-a-change)의
`goppi.proposal_import_spec.v2`에서 `failure_summary.baseline_failure`의 `run`과
정확한 `case_id`로 참조할 수 있다. 내부 저장 경로나 별도 실패 파일을 복사할 필요가 없다.
Import는 저장된 근거와 현재 하네스의 일치를 다시 확인하며 모델 실행·패치 적용·병합 승인을
하지 않는다. timeout 같은 endpoint failure와 missing은 이 경로의 근거로 사용할 수 없다.

## 다른 AI 에이전트나 분석 도구로 전달

완료된 기준선을 새 절대경로로 내보낸다.

```sh
goppi run export-baseline --run first-baseline --output /absolute/path/first-baseline-exchange --json
```

현재 export는 승인된 explore 순서, family/source kind, verifier digest, 결측, 비용 출처와 실행
material digest를 포함한다. 지시문, private truth, confirm metadata와 로컬 cache 경로는 포함하지
않는다. 이 case ID, family, source kind, verifier metadata와 digest는 민감할 수 있다. 출력 디렉터리와
파일은 비공개 권한으로 작성된다. 기본적으로 답 본문도 제외되며, 비공개 검토에 꼭 필요할 때만
`--include-answers`를 명시한다.
JSON 명령 결과에서 출력 경로를 확인한 뒤 그 디렉터리의 `manifest.json`, `export.json`,
`scope.json`, `rows.jsonl`, `schema.json`을 읽는다. 결과의 `manifest` 옆 `split_salt`는 승인된
평가셋의 split salt 출처와 한계를 `evalset approve`와 같게 보인다. 교환 파일에는 그 salt의
digest(`split_policy_digest`)만 있다. 성공한 `--human` 출력은 안전하게 표시한 출력
경로, 행 수, manifest digest, `Evaluation-set split salt:` 줄과 baseline/explore-only 범위를 짧은
receipt로 보여 준다. 답 본문을
출력하거나 paired 효과·출처 진위·검증기 정확성·사례 대표성·품질 개선을 주장하지 않는다. 답 포함
여부는 `export.json`에서 확인하며, human receipt는 exchange manifest를 대신하지 않는다.

출력 디렉터리는 프로젝트 밖의 새 절대경로여야 하며, 부모 디렉터리는 이미 존재하고 쓰기
가능해야 한다. `BASELINE_EXCHANGE_OUTPUT_INVALID`로 거부되면 이 조건을 확인하고 새 경로로
내보낸다. `--human`도 오류 코드와 해결 방법을 표시한다. 쓰기 도중 실패하면 일부 파일이
남을 수 있으며 자동 삭제하거나 덮어쓰지 않는다. 내보내기를 다시 하는 것은 저장된 결과를
읽는 작업이므로 모델을 다시 실행하지 않는다.

이 export는 기준선 한 arm만 담는다. 분석기가 candidate를 `not_started`로 표시하는 것은 정직한
결측 표현이며 paired 효과가 아니다. 저장·export 계약은
[Observation storage](OBSERVATION_STORAGE.md)를 참고한다.

## Claude 기준선 preview

Claude Code `2.1.283`과 `claude-sonnet-4-20250514`는 opt-in 기준선 preview를 사용한다.
기존 Pi 기록의 읽기 계약은 유지된다. 먼저 설치된 실행 파일과 사용할 endpoint를
명시해 runner 설정을 만든다. 이 명령은 실행 파일 digest를 읽을 뿐, 버전 프로세스·모델을
호출하거나 credential을 읽지 않는다.

```sh
goppi config plan profile --agent claude --executable /absolute/path/to/claude --provider https://api.anthropic.com --json
```

현재 portable workspace 경로는 기존 data identity가 필요하다. 새 `init` 프로젝트에는 이미 있고, legacy 프로젝트는
`goppi config identity enroll --json`으로 명시적으로 등록한다. 준비 과정이 identity를
자동 생성하지 않는다. Pi도 현재 baseline plan으로 이 저장 경로를 사용한다.

반환된 `runner`를 `goppi.baseline_discovery_plan_authoring.v2` spec에 넣고, 나머지
승인 평가셋·verifier·resources·budget·retention 설정을 고정한다. 이후 prepare/execute/
inspect 명령과 별도 input-bound grant 절차는 같다. Prepare는 비밀키 없는 실제 `--version`
프로세스로 버전을 확인하고 그 영수증을 입력에 결속한다. 따라서 준비는 모델 호출은 하지
않지만 로컬 버전 확인 프로세스는 실행한다. 이 경로는 원본과 생성 설정을 canonical graph에
보존하고 `.goppi/cache/workspaces-v2/`에서 실제 실행한다. 캐시 전체가 없어진 경우 같은
alias/spec의 `baseline prepare`를 다시 실행하면 원본으로 복원한다. `execute`와 조회는
캐시를 자동 생성하지 않으며, 일부 파일이 손상된 완료 캐시는 거부한다.

지원하는 하네스는 `system_prompt`와 `memory` 내용이다. 순서와 원문을 고정해 생성한
system-prompt control을 snapshot에 포함하고 실제 CLI에 전달한다. 다른 하네스 구성요소는
조용히 무시하지 않고 거부한다. 내부 `StructuredOutput`은 결과 전송용이며 환경 도구는
허용하지 않는다. 그 안의 `answer` 문자열을 수정하지 않고 검증기에 전달한다.

Credential은 해당 프로젝트의 비공개 `.env`에 있는 `ANTHROPIC_API_KEY`만 사용한다.
환경변수·로그인·부모/형제 폴더의 키로 자동 대체하지 않는다. `.env`에 endpoint나 model
override가 있다면 plan과 일치해야 하며 다른 인증/provider 방식은 거부한다. 키는 grant나
결과에 저장하지 않는다. 비용은 Claude CLI의 보고값으로 기록하며 provider 청구 확인을
의미하지 않는다. 실제 CLI를 로컬 가짜 provider에 연결한 제품 경로 검증은 통과했지만,
실제 provider 인증·과금·답 품질은 검증하지 않았다.

Claude 결과와 평가 범위 metadata도 `run export-baseline`으로 내보낸다. 명령이 현재 형식을
자동 선택하며, 필요한 승인 source metadata가 없거나 손상되면 더 약한 형식으로 fallback하지 않고
거부한다.

## 저장과 보존

제어 기록은 `.goppi/baseline-discoveries/<alias>/`에 저장된다. 확정된 runner 답은 verifier
dispatch 전에 미완료 checkpoint로 먼저 보존된다. parsed verifier 결과 또는 명시적인 verifier
missing 상태가 정해지면, baseline 실행 경로가 이미 검증한 native receipt와 함께
`.goppi/observations/private/`의 내용 주소 object와 마지막
completion manifest로 연결된다. 완료 조회는 참조한 manifest와 object를 다시 검증하며,
유실된 관측을 정상 완료로 표시하지 않는다.

- `verdict_only`: 답은 digest만 보존하고 receipt와 verifier 결과를 보존한다.
- `audit_private`: 답, receipt와 verifier 결과를 비공개로 보존한다. 현재 기본값이다.
- `full_trace_private`: 현재 기준선 CLI에서는 거부한다. raw stdout/stderr의 안전한 전달 계약이
  제품 실행 경로에 연결된 뒤 별도 버전으로 지원한다.

기존 실험 산출물과 평가 점수는 이 명령으로 이전하거나 다시 계산하지 않는다. 새 응답 계약이나
평가 과제를 사용하려면 새 평가셋 버전과 새 기준선을 만든다.
