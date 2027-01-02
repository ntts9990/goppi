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
사용할 수 없다. 새 Pi 기준선 탐색은 명시한 OpenAI 호환 엔드포인트를 사용한다.
Claude 기준선은 [별도 native 경로](#claude-native-execution)를 사용한다.
Pi 실행에는 공급자 자격 증명과 별도의 input-bound grant가 필요하다.
Claude 실행에는 API 키와 별도의 input-bound grant가 필요하다. Draft와
`baseline prepare`는 평가 모델을 호출하지 않지만 `baseline execute`에는 모델 비용이 들 수 있다.

1. 별도 프로젝트에서 `goppi init --target harness`를 완료하고 실제 하네스 파일을 둔다.
2. 실제 업무 사례로 evalset을 draft한 뒤 누출·분할·confirm 분리를 검토하고 approve한다.
3. 후보 변경과 독립적으로 판정하는 verifier를 준비한다. 올바른 답, 의도적 오답, malformed 입력을
   직접 넣어 프로토콜과 판정 방향을 확인한다. baseline prepare는 이 의미 검사를 대신하지 않는다.
4. runner와 verifier 실행 파일 digest, 사례별 시간·토큰·비용 예산, 보존 profile을 검토한다.
5. Pi로 실행하려면 [Pi 1.8.0을 설치](QUICKSTART.md#pi-설치)한다.
6. Pi나 Claude의 모델 키와 authoring/grant 파일을 Git 밖의 비공개 경로에 둔다.

[첫 실제 평가](FIRST_OWN_EVALUATION.md)는 evalset 작성부터 이 기준선 경로까지 연결한다.

## 준비, 실행 승인, 조회

먼저 native plan spec을 비공개 프로젝트 파일로 작성한다. `approved_draft`는 승인된 draft의
alias 또는 digest여야 한다. `max_reported_cost_usd`는 기록한 비용이 이 값에 닿으면 실행을 멈추는
상한이며 provider 청구 hard cap이 아니다. OpenAI 호환 엔드포인트의 비용은
[계획에 적은 토큰 가격](#토큰-가격과-추론-수준)으로 계산한다. Pi 확장을 지정한 기준선에서는 그 확장이 Pi와 같은
프로세스에서 Pi가 보고하는 사용량을 고쳐 쓸 수 있으므로 이 상한이 그 지출을 잡는다고 보장하지
않는다([측정 프로필](MEASUREMENT_PROFILES.md#boundary-contract)).

Pi에서 확장 진입점을 지정하지 않는 기준선은 설치된 명령으로 현재 authoring plan 전체를
만들 수 있다. 모델에는 기본값이 없고 verifier는 65,536 UTF-8 byte 이하의 비공개
project-relative regular file이어야 한다. JSON 결과에는 verifier 원문이 포함되므로 `umask 077`과
비공개 출력 경로를 사용한다. 아래 plan ID, approved draft, model, 토큰 가격, attempt 수와 cost는
권장 기본값이 아닌 예시이므로 실제 평가에서 검토한 여섯 값으로 모두 바꾼다.

```sh
umask 077
chmod 700 verifier
chmod 600 verifier/verify.cjs
goppi config baseline-plan draft \
  --plan-id first-baseline \
  --approved-draft my-approved-evalset \
  --provider openai_compatible \
  --endpoint https://api.example-provider.test/v1 \
  --model example-model-1 \
  --credential-env EXAMPLE_API_KEY \
  --token-prices input=0.60,output=2.20,cache_read=0.60,cache_write=0.60 \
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
실행에는 별도의 input-bound grant가 필요하다. Claude 경로의 prepare는 설치된 CLI의 digest와 버전을
확인한다. 이 확인은 모델을 호출하지 않고 API 키를 읽지 않는다.

확장 진입점이나 다른 Pi runner 설정이 필요하면 기존 `goppi config plan profile --json`의
identity와 [native runner 작성 안내](LOCAL_NATIVE_EVALUATION.md#author-a-model-backed-pi-plan)를
사용한다. 이 경로에서도 OpenAI 호환 엔드포인트를 명시한다. 각 경로는
verifier, 승인 평가셋, resources, budget, retention은 별도로 작성하고 검토해야 한다.
Spec과 grant 파일은 비공개 권한(예: `chmod 600 <파일>`)으로 저장한다. 파일을 바로 담은 폴더의
권한은 `0700`이어야 한다(예: `chmod 700 <폴더>`). 파일이 프로젝트 폴더에 바로 있으면 프로젝트 폴더가 그렇다.
그렇지 않으면 Goppi가 `PATH_INVALID`로 거부한다.
새 프로젝트에는 canonical graph/cache와 data identity를 결속하는 현재 authoring 경로를 사용한다.
단순 Pi 명령도 아래의 versioned wire contract를 출력한다. 기존 Pi 기록은 기존 읽기 계약으로
읽는다. 구 Claude preview의 새 모델 호출은 거부된다. API 키를 쓰는 Claude Code 실행은 아래 절을 따른다.
Explicit Pi extension은 같은 현재 경로를 사용한다.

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
    "stdout_bytes": 67108864,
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

### 토큰 가격과 추론 수준

Pi는 OpenAI 호환 엔드포인트에 있는 모델의 가격을 모른다. 그래서 사용자가 계획의
`runner.declared_model`에 토큰 가격을 적는다. `--token-prices`는 이 칸을 채운다.

```json
{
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
  "thinking_level": "high"
}
```

가격은 다음 순서로 적는다.

1. 공급자의 가격표를 연다. Goppi에는 가격표가 없다. Goppi는 적은 값이 맞는지 확인하지 않는다.
2. 토큰 100만 개의 가격을 미국 달러로 적는다. 네 값을 모두 적는다.
3. 캐시 가격이 따로 없으면 `cache_read`와 `cache_write`에 입력 가격을 적는다.
4. 프롬프트 길이나 시간대에 따라 가격이 다르면 가장 높은 가격을 적는다.
5. 직접 돌리는 모델이라 비용이 없으면 네 값에 모두 0을 적는다. 주소는 이때도 `llm.example.com`처럼
   온전한 DNS 이름이 있는 `https`여야 한다. `http`, `localhost`, IP 주소, 점이 없는 이름, `.local`이나
   `.internal`로 끝나는 이름은 거부한다.

`openrouter.ai` 주소에는 가격을 적지 않는다. OpenRouter는 응답마다 비용을 알린다. Goppi는 그 비용을
쓴다. 응답에 청구한 비용이 없으면 Goppi는 비용을 "모름"으로 적는다.

추론 수준은 `thinking_level`에 적는다. 값은 `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`
가운데 하나다. Goppi는 고른 값을 바꾸지 않고 보낸다. 모델이 그 값을 받는지는 공급자의 문서에서
확인한다. Chat Completions를 쓰는 계획에는 `reasoning_request_field`도 적는다. 이때 공급자의 문서가 이
모델의 `reasoning_effort` 요청 칸을 설명해야 한다. 다른 이름의 칸은 지원하지 않는다. 수준을 적지 않은
계획은 추론 수준을 보내지 않는다. 결과는 `not_sent`로 기록한다. `none`은 보내는 값이고, `not_sent`와 다르다.

OpenAI 키로 GPT-5.4나 그보다 새로운 모델을 쓰려면 `declared_model`에 `"request_api": "responses"`를
적는다. 명령에서는 `--request-api responses`를 쓴다. 이 칸이 없으면 Goppi는 Chat Completions를 쓴다.
Responses API를 쓰는 계획에는 `reasoning_request_field`와 `output_limit_request_field`를 적지 않는다.
짝 비교의 두 비교군은 계획에 적은 API 하나를 함께 쓴다. 한 응답에 중간 말(`commentary`)과 최종
답(`final_answer`)이 함께 오면 Goppi는 두 글을 이어 붙여 채점한다. 그래서 답이 정확히 같아야 하는
검증기는 맞는 최종 답을 오답으로 셀 수 있다. 자세한 순서와 실제로 돌려 본 모델은
[새 OpenAI 모델의 API 고르기](FIRST_OWN_EVALUATION.md#select-the-api-for-a-new-openai-model)에 있다.

Goppi는 사례의 출력 한도(`max_tokens`)를 `max_tokens` 칸에 담아 보낸다. 모델이 `max_completion_tokens`만
받으면 `declared_model`에 `"output_limit_request_field": "max_completion_tokens"`를 적는다. 명령에서는
`--output-limit-field max_completion_tokens`를 쓴다. Goppi는 모델의 문맥 길이를 모르고, 입력이 길어도 출력
한도를 줄이지 않는다. 입력과 출력 한도의 합이 문맥보다 길면 보통 공급자가 요청을 거부한다. 로컬 서버는
알리지 않고 입력의 일부를 지울 수 있고, Goppi는 그것을 볼 수 없다.

Goppi는 모델에게 글만 보낸다. 공급자의 문서가 이 모델이 그림을 받는다고 적었으면 `declared_model`에
`"input_types": ["text", "image"]`를 적는다. 명령에서는 `--input-types text,image`를 쓴다. 그러면 에이전트가
`read` 도구로 연 그림도 모델에게 간다. 받는 값은 이것 하나다. 글만 받는 모델이면 칸을 적지 않는다. Goppi는
모델 이름을 보고 짐작하지 않고, 적은 값이 맞는지 확인하지 않는다. 모델이 그림을 받지 않으면 공급자가 요청을
거부하고, 결과에 그 원인과 고칠 방법이 나온다. 그림을 사례에 넣는 기능은 아직 없다. 그림은
에이전트가 열 수 있는 파일로 두고, 사례의 글에 절대 경로를 적는다. 자세한 설명은
[모델에게 그림 보내기](FIRST_OWN_EVALUATION.md#send-images-to-the-model)에 있다.

Goppi는 다음 계획을 grant를 쓰기 전에 거부한다. 모델도 호출하지 않는다.

| 오류 코드 | 이유 | 고칠 방법 |
| --- | --- | --- |
| `TOKEN_PRICES_REQUIRED` | 가격이 없어 비용 상한을 지킬 수 없다. | 네 가격을 적는다. 직접 돌리는 무료 모델에는 0을 적는다. |
| `TOKEN_PRICES_NOT_ACCEPTED` | OpenRouter 주소에 가격을 적었다. | 가격을 지운다. |
| `REASONING_FIELD_REQUIRED` | 추론 수준은 있지만 요청 칸이 없다. | `reasoning_request_field`를 적거나 `thinking_level`을 지운다. OpenAI의 새 모델에는 `request_api`에 `responses`를 적는다. |
| `REQUEST_FIELD_NOT_ACCEPTED` | Responses API를 쓰는 계획에 Chat Completions의 요청 칸을 적었다. | `reasoning_request_field`와 `output_limit_request_field`를 지운다. |
| `REQUEST_API_NOT_SUPPORTED` | OpenRouter 주소에서 Responses API를 골랐다. Pi가 그 비용을 읽지 못한다. | `request_api`를 지우거나 `chat_completions`를 적는다. |
| `INPUT_TYPES_NOT_SUPPORTED` | Claude Code나 `openai_compatible`이 아닌 공급자의 계획에 `input_types`를 적었다. | `openai_compatible`과 HTTPS 주소를 쓰거나 `input_types`를 지운다. |
| `INPUT_TYPES_NOT_VALID` | `input_types`나 `--input-types`의 값, 또는 칸의 자리가 틀렸다. | `runner.declared_model`에 `["text", "image"]`를 적거나 `--input-types text,image`를 쓴다. 글만 받는 모델이면 지운다. |
| `OUTPUT_LIMIT_TOO_SMALL` | Responses API를 쓰는데 사례의 `max_tokens`가 16보다 작다. | 16 이상으로 평가셋을 다시 만들고 승인한다. |
| `CASE_COST_LIMIT_REQUIRED` | 계획에 0이 아닌 가격을 적었는데 사례의 `max_cost_usd`가 0이다. | 0보다 큰 한도로 평가셋을 다시 만들고 승인한다. |

이전 버전으로 만든 계획에 가격이 없으면 실행만 거부한다. 지금 버전은 그 계획과 결과를
읽을 수 있다. 다음 `0.0.x` 버전에서는 바뀔 수 있다([버전과 호환성](../README.ko.md#버전과-호환성)).

### 준비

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
plan의 `workload_timeout_ms`보다 긴 `timeout_ms`를 가진 explore 사례가 있으면 `shorter_plan_time_limit`에 두 값과
사례 수를 적는다. 실제로는 더 짧은 값이 적용된다.
`authorization_template.max_fresh_runner_attempts`는 선택된 explore 사례 수로 채워지며 plan 상한을
넘지 않는다. `authorization_template.max_reported_cost_usd`는 의도적으로 문자열 자리표시자이므로,
운영자가 `plan_execution_limits.max_reported_cost_usd` 이하의 실제 숫자를 선택해야 한다.

```sh
goppi baseline execute --run first-baseline --authorization .goppi/authoring/first-baseline.grant.json --human
goppi baseline inspect --run first-baseline --human
```

`baseline execute`를 `--human`과 대화형 터미널(`stderr`가 TTY)에서 실행하면 사례별 실행·채점 진행
상황이 `stderr`에 한 줄씩 표시된다. `--json`(형식을 생략한 기본 JSON 포함)이나 리다이렉트된
`stderr`에서는 진행 줄을 출력하지 않으며 `stdout` 결과는 변하지 않는다.

`baseline execute`의 JSON `next_discovery`와 사람용 출력은 같은 후속 상태를 사용한다.
`check_recorded_failure`는 실패 수만으로 제안 가능한 이진 실패가 확정됐다는 뜻이
아니다(`eligibility: "not_checked"`). 제시된 `propose draft` 명령은 기록된 실패를
다시 확인하며, 해당 사례가 없거나 선택이 필요한 상태를 반환할 수 있다. 부분 결과는
결측 검토를 우선하고, 실패가 없는 완전 결과는 적용 범위를 검토한다. 이 안내는
저장된 기준선 결과나 승인·실행 권한을 바꾸지 않으며, 파생 쌍대 계획의 Pi 1.8.0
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

비용은 다음 규칙으로 읽는다.

- `cost_source`가 `user_declared_token_prices`이면 비용은 사용자가 적은 가격으로 계산한 추정이다.
  `provider_reported`이면 공급자가 응답에 적은 비용이다. 두 값 모두 청구서가 아니다.
- 응답에 사용량이 없으면 토큰과 비용은 "모름"이다. Goppi는 그 뒤에 새 시도를 시작하지 않는다.
  `runner_reported_cost_usd`는 `null`이다. 앞선 시도의 비용을 알면 그 합을 적고
  `cost_is_lower_bound`를 `true`로 적는다. 추론 토큰 수가 출력 토큰 수보다 크면 공급자가 둘을 따로
  센 것이므로, 그 응답의 사용량도 "모름"이다.
- 단계 한도나 시간 한도로 Goppi가 끝낸 시도, 공급자가 도중에 끝낸 시도에는 사용량 없이 청구된 요청이
  있을 수 있다. 이때도 `cost_is_lower_bound`는 `true`이고 실행은 이어진다. Goppi가 끝낸 시도에 다
  받은 답이 하나도 없으면 그 비용은 "모름"이고, Goppi는 새 시도를 시작하지 않는다. 답을 다 받기 전에 실패한
  요청의 비용은 "모름"이며, 그런 시도가 기본값으로 3번 이어지거나 모두 8번이 되면 실행을
  멈춘다. 이 멈춤은 Pi 실행에만 있다. Claude Code 실행은 429, 500, 529 뒤에도 남은 사례를 모두 시작하고,
  실패한 요청의 비용은 CLI가 보고한 값으로 적는다.
- `runner_reading.request_api`는 요청에 쓴 API다. 값은 `chat_completions`나 `responses`다. Goppi는 이 값을
  계획에서 읽는다.
- `runner_reading.input_types`는 계획이 그림을 받는다고 적은 모델에만 있다. 값은 `["text", "image"]`다. 공급자가
  그림을 받았다는 뜻은 아니다.
- `thinking_level_sent`는 요청에 들어간 추론 수준이다. 보내지 않았으면 `not_sent`다. 하네스의 Pi
  확장은 요청의 추론 수준을 바꿀 수 있다. Goppi는 추론 수준 변화를 보지 못하고, 기록에는 계획의 값이
  남는다.
- `selected_model`은 Pi 실행에서 하네스 확장이 실제로 고른 공급자와 모델이 계획과 같은지 보여 준다.
  계획에 토큰 단가를 명시한 실행(OpenRouter 제외)에서 계획 밖 모델이나 공급자가 감지되면(더 싼 모델
  포함) Goppi는 해당 시도 답을 쓰지 않고 `SELECTED_MODEL_CHANGED`(종료 코드 3, `stop.cause: "selected_model_changed"`)로
  실행을 즉시 멈추며, 감지된 모델을 `selected_model`과 `baseline inspect --human`의 `Selected models:`
  줄에 남긴다. 실제 청구 금액을 공급자로부터 받는 OpenRouter 실행은 중단하지 않고 `selected_model`만
  기록한다. 다만 `before_provider_request`·`message_end` 변조, 같은 공급자 이름을 다른 주소로 다시
  등록하는 확장, Pi를 거치지 않고 모델을 직접 부르는 확장은 Goppi가 탐지하지 못한다. 0.0.7 이전
  저장된 기준선 결과에는 이 칸이 없으며 그대로 읽힌다. 자세한 뜻은
  [선택된 모델](REPORT_SCHEMA.md#selected-models)에 있다.
- `response_model`은 공급자가 응답에 적은 모델 이름이 계획의 이름과 다른지 보여 준다. 다른 이름이 오면
  `baseline inspect --human`에도 한 줄이 나온다. 이름은 어떤 모델이 답했는지 증명하지 않는다. 이 칸이
  없으면 Goppi가 이름을 확인하지 않은 것이다. Claude Code 실행은 예외이다. 이 칸이 없지만, 이름이 계획과
  다르면 `CLAUDE_MODEL_CHANGED`로 멈춘다. 칸의 뜻은
  [응답의 모델 이름](REPORT_SCHEMA.md#response-model-names)에 있다. 내보낸 파일에는 이 이름이 없다.
  `run export-baseline`은 명령 결과의 `response_model`로 알린다.
- `baseline inspect`의 `runner_reading`은 저장된 결과를 계획과 함께 다시 읽은 값이다. 0.0.5까지의
  OpenAI 호환 실행은 보내지 않은 추론 수준을 저장했다. OpenRouter가 아니면 비용도 0으로 저장했다. 그 비용은 "모름"으로, 추론 수준은 `not_sent`로
  읽는다. 저장된 결과 파일은 바꾸지 않는다. 0.0.5까지의 기록에서 시도가 단계 한도나 시간 한도로 끝났으면
  `runner_reading`은 비용이 하한임을 표시하지 않지만, 내보낸 파일은 하한으로 적는다.
- `limit_stops`는 실행기가 계획의 시간 제한(`resources.workload_timeout_ms`)이나 출력 크기
  한도(`stdout_bytes`, `stderr_bytes`)에 닿아 goppi가 멈춘 시도의 수다. 이런 시도는 더 두면 맞을 수
  있어도 실패로 센다. 하나도 없으면 이 칸도 없다. 읽을 때마다 영수증에서 세므로 0.0.5의 결과에도 나온다.
- `cut_answers`는 공급자가 자른 답의 수다. 잘린 답도 그대로 채점한다. 단계 한도까지
  도구 호출이 잘려 답이 없는 시도도 잘린 답으로 센다. 잘린 응답이 있으면 `Cases:` 줄 아래에 수가
  나온다. Claude Code 실행의 답은 모두 `not_checked`이다. 잘린 답이 없었다는 뜻이 아니다. 답이 모델의 출력
  한도에서 계속 잘려 답이 없는 사례는 `runner_reports`에 `max_output_tokens`로 남는다. 칸의 뜻은
  [잘린 답](REPORT_SCHEMA.md#cut-answers)에 있다.
- 저장된 결과의 `image_delivery`는 에이전트가 연 그림의 수다. 그 가운데 `not_sent`가 모델에게 가지 않은 수다.
  계획에 `input_types`가 없으면 Goppi는 OpenAI 호환 모델을 글만 받는 모델로 Pi에 알린다. 에이전트가 그림 파일을
  열면 Pi가 그림을 빼고, 모델은 그림 없이 답한다. 그 답도 그대로 채점한다. `input_types`가 있으면 Pi가 받지 않는
  모델이라고 표시한 그림만 `not_sent`로 센다. 하네스의 Pi 확장이 모델을 바꾸면 수가 틀릴 수 있다. 계획에 확장이
  있고 기록한 그림도 있으면 결과에 `runner_reading.image_counts_can_be_wrong`과 경고 한 줄이 있다.
  칸이 없으면 기록한 그림이 없는 것이다. 0.0.6까지는 그림을 세지 않았으므로 그림이 없었다는 뜻이 아니다. 깨진
  그림은 세지 않는다. 칸의 뜻은 [보내지 않은 그림](REPORT_SCHEMA.md#images-not-sent-to-the-model)에 있다.
- `provider_errors`는 공급자 오류로 끝난 runner 시도를 종류와 HTTP 상태 코드마다 센 값이다. 칸의 뜻은
  [공급자 오류](OPERATIONS_RUNBOOK.md#provider-errors-in-stored-records)에 있다. Pi 실행에서 칸이 없으면
  저장된 오류가 없다. Claude Code 실행의 오류는 이 칸에 없고 `runner_reports`에 사례마다 있다. 0.0.5까지의
  결과에는 이 칸이 없으므로, 오류가 없었다는 뜻이 아니다.

결과에서는 planned/observed/missing 사례 수, true/false, 비용 출처와 lower-bound 여부,
observation 참조를 먼저 확인한다. `missing`을 실패나 0으로 바꾸지 않는다. false 사례는 후보
가설의 입력이 될 수 있지만, 실패 하나만으로 전체 성능이나 일반화를 주장하지 않는다.

실행이 끝까지 가지 못하고 멈춰도 상태는 `partial`이고, 멈추기 전에 끝난 세션은 채점되어 결과와
export에 남는다. 이 채점은 로컬 검증기만 실행한다. 새 세션을 시작하지 않고, rollout을 예약하지 않으며,
goppi는 검증기에 자격증명을 넘기지 않는다. 결과가 없는 세션은 그대로 `missing`이고, 시간 제한에 걸린 세션은 전과 같이
관측된 실패다. 결과의 `stop.cause`가 멈춘 이유를 담는다. 예를 들어 `cost_unknown`은 비용을 알 수 없는
세션의 상한을 계산할 수 없거나, 계산한 최대 비용과 다음 세션의 사례 한도를 더했을 때 승인된 예산에
들어가지 않아 다음 세션을 시작하지 않았다는 뜻이고, `rollout_budget`은 승인된 세션 수나 보고 비용 한도를
다 썼다는 뜻이며, `selected_model_changed`는 단가를 명시한 Pi 실행에서 하네스 확장이 계획 밖 모델이나
공급자를 골라 지출 상한을 지킬 수 없어 멈췄다는 뜻이다. `runner_stop`은 [멈추는 조건](#멈추는-조건)의
Claude Code 오류로 멈췄다는 뜻이다. 비용을 알 수 없는 그 세션도 답을 내고 끝났으면 채점하고,
`selected_model_changed`나 `runner_stop`으로 멈춘 시도의 답은 쓰지 않는다.
`--human` 출력은 `Why it stopped`와 `What you can do` 줄로, `--json` 출력은 `stop`의
`cause`·`explanation`·`next_step`으로 같은 내용을 알린다. 0.0.7 전에 저장된 결과에는 `stop`이 없고
그대로 읽힌다. 반대로 0.0.6 이하는 0.0.7이 저장한 멈춘 실행의 결과를 `BASELINE_DISCOVERY_ARTIFACT_INVALID`로
거부한다. 기록이 망가진 것이 아니다. 그 기록은 0.0.7부터 읽는다.

계획에 토큰 가격이 적혀 있고 하네스에 Pi 확장(`pi_resources.extension_entrypoints`)이 없는 Pi 실행에서,
첫 번째 모델 요청이 열린 채 시간 제한에 닿으면 goppi는 그 요청의 최대 비용을
`Pi가 요청 전에 찍은 메시지 UTF-8 바이트 수 × 가장 비싼 입력 단가 + max_tokens × 출력 단가`로 계산한다.
`보고된 비용 + 계산한 최대 비용 합 + 다음 세션의 max_cost_usd`가 승인된 예산 안에 들어가면(정확히 같아도
들어간다) 다음 세션을 시작하고, 넘으면 `cost_unknown`으로 멈춘다. 이 최대 비용은 보고된 비용에 더하지 않고
영수증의 `runner_unknown_cost`(`kind: "open_request"`, `at_most`)에 따로 남기며 `cost_is_lower_bound`는
`true`로 둔다. 화면과 JSON은 `Unknown-cost sessions:` 줄과 `unknown_cost_budget`으로 비용을 모르는 세션 수와
예산이 센 최대 금액("at most")을 따로 보인다. Claude Code(모든 경우), 계획에 가격이 없는 Pi(OpenRouter),
Pi 확장이 있는 하네스, 첫 요청에 이미지 등 텍스트 외 콘텐츠가 포함된 경우, 출력이 끊기거나 읽을 수 없는 경우, 출력 크기 한도(`output_limit`), 최대 비용 없이
저장된 옛 시간 제한 기록은 전과 같이 곧바로 `cost_unknown`으로 멈춘다. 한계도 있다. 뒤의 세션이 자기
사례의 `max_cost_usd`를 넘게 쓰면 전체 비용이 예산을 넘을 수 있고, goppi는 공급자가 `max_tokens`를 지키며
보이지 않는 입력을 크게 더하지 않는다고 가정한다.

멈춘 뒤의 채점 중에 Ctrl-C나 SIGTERM이 오거나, 검증기가 오류를 내거나, 검증기 프로세스를 잃으면 채점만
끝난다. `partial` 결과와 그때까지의 판정은 저장되고, 판정을 받지 못한 세션은 `missing`으로 남는다.
`stop.grading_ended_by`(`cancelled`, `cancelled_cleanup_pending`, `grader_error`, `verifier_unavailable`)와
`--human`의 `Grading ended early` 줄이 그 이유를 알린다. 신호로 끝난 명령의 종료 코드는 결과가 저장돼도
130이나 143이다. 자격증명 유출이 발견되면 결과 없이 끝난다. 멈추기 전에 온 신호는 실행 중인 세션을
끝내고 결과 없이 명령을 취소하며, 승인은 이미 쓰였다. 프로세스가 강제로 종료되거나(kill -9) 디스크에 쓰지
못하면 채점 중이었어도 결과가 남지 않는다. 모든 세션이 끝난 실행은 멈춘 실행이 아니다. 그 채점 중에 신호가
오거나 검증기가 오류를 내면 전과 같이 결과 없이 끝난다.

**멈춘 실행의 빠진 세션은 우연히 빠진 것이 아니다.** 세션은 정해진 순서로 앞에서부터 돌고, 시간 제한이
실행을 멈추면 마지막으로 관측된 세션은 언제나 실패다. 사례의 비용 한도나 승인한 보고 비용 한도를 넘긴 세션도
답이 맞았는지와 관계없이 실패(`agent_budget`)로 센다. 관측된 행만으로 비율을 계산하지 말고, 끝까지 돈
실행과 비교하지 않는다. 관측된 사례가 있는 `partial` 결과의 `--human` 출력도 같은 말을 한다.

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
digest(`split_policy_digest`)만 있다. 그 옆의 `run`은 행을 만든 실행의 상태(`status`,
`terminal_reason`, planned·observed·missing 수)와, 멈춘 실행이면 이유(`stop`)를 보인다. 교환 파일의
`status: "complete"`는 내보내기가 끝났다는 뜻이고 실행이 끝까지 돌았다는 뜻이 아니다. 교환 파일에는
실행이 멈췄다는 표시가 없으므로, 파일을 다른 사람이나 도구에 넘길 때 `run`을 함께 전한다. 성공한 `--human` 출력은 안전하게 표시한 출력
경로, 실행 상태(`Baseline run:` 줄), 행 수, manifest digest, `Evaluation-set split salt:` 줄과 baseline/explore-only 범위를 짧은
receipt로 보여 준다. 답 본문을
출력하거나 paired 효과·출처 진위·검증기 정확성·사례 대표성·품질 개선을 주장하지 않는다. 답 포함
여부는 `export.json`에서 확인하며, human receipt는 exchange manifest를 대신하지 않는다.

출력 디렉터리는 프로젝트 밖의 새 절대경로여야 하며, 부모 디렉터리는 이미 존재하고 쓰기
가능해야 한다. `BASELINE_EXCHANGE_OUTPUT_INVALID`로 거부되면 이 조건을 확인하고 새 경로로
내보낸다. `--human`도 오류 코드와 해결 방법을 표시한다. 쓰기 도중 실패하면 일부 파일이
남을 수 있으며 자동 삭제하거나 덮어쓰지 않는다. 내보내기를 다시 하는 것은 저장된 결과를
읽는 작업이므로 모델을 다시 실행하지 않는다.

### 비용을 모를 때

각 행의 `usage.status`가 토큰과 비용을 아는지 알려 준다. 모르는 값은 `null`이며 0이 아니다.

| `usage.status` | 토큰 | 비용 |
| --- | --- | --- |
| `observed` | 안다 | 안다 |
| `partial` | 일부만 안다 | 일부만 안다 |
| `cost_unknown` | 안다 | 모른다 |
| `unknown` | 모른다 | 모른다 |
| `not_stored_per_case` | 행에 저장하지 않았다 | 행에 저장하지 않았다 |

답이 하나도 없이 시간 한도에서 끝난 시도도 `not_stored_per_case`이거나(최대 비용이 없을 때),
첫 요청의 최대 비용을 계산한 경우 `unknown`(`source: "runner_unknown_cost"`, `reported_cost: null`,
`lower_bound: true`)이다. 이때 토큰과 보고 비용은 모름으로 남고, 계산한 최대 비용은 내보낸 보고 비용에
들어가지 않는다.

`partial`은 공급자 오류, 단계 한도, 시간 한도로 도중에 끝났거나, 일부 응답에 사용량이나 비용이 없던 시도이다.
적힌 값은 하한이다. `cost_unknown` 행의 `lower_bound`가 `true`이면 시도가 도중에 끝났고, 토큰도 그때까지의
값이다.

계획에 가격을 0으로 적은 모델의 비용 0은 아는 비용이다. 가격 없이 기록된 0은 다르다.
0.0.5 이하는 `openai_compatible` 공급자에 가격을 넣지 않았다. 그래서 OpenRouter가 아니면 Pi가 비용을 0으로 보고했다.
이 0은 관측한 값이 아니다. 지금 버전은 그런 기록을 `cost_unknown`으로 내보낸다. 토큰도 0이면
응답에 사용량이 없던 것이므로 `unknown`으로 내보낸다.

0.0.5 이하가 이미 내보낸 파일에는 0이 그대로 있다. 이 형식에는 공급자 칸이 없으므로, 받는 쪽은 그
0을 구별할 수 없다. 저장한 실행을 지금 버전으로 다시 내보낸다.

`export.json`의 `aggregate_cost`는 비용을 아는 행만 더한다. 비용을 모르는 행이 하나라도 있으면
`lower_bound`가 `true`이다. 아는 행이 없으면 `status`는 `unknown`이고 `value`는 `null`이다.
결과 없이 끝난 시도의 비용은 행에 없으므로 `aggregate_cost`에도 없다. 화면의 `Reported cost` 줄은 그
비용도 더하므로 내보낸 합계보다 클 수 있다. 이때 `lower_bound`는 `true`이다.

`usage.source`와 `aggregate_cost.source`는 비용의 출처이다.

| 출처 | 뜻 |
| --- | --- |
| `user_declared_token_prices` | 사용자가 적은 토큰 가격으로 계산한 추정 |
| `provider_reported` | 공급자가 응답에 적은 비용 |

한 실행에 두 출처가 섞이면 더하지 않는다. 이때 `aggregate_cost.source`는 `mixed_cost_sources`이고
`value`는 `null`이다.

0.0.5 이하의 Pi 기록에는 이 출처가 없다. 그 비용의 `usage.source`는 `pi_reported_runner_usage`이다.

이 표현이 든 파일의 `schema.json`은 확장 스키마이다. 다른 파일은 지금까지와 같은 기본 스키마를 쓴다.
0.0.5용 분석기는 확장 스키마가 붙은 파일을 거부할 수 있다.

잘린 답의 수와 공급자 오류는 내보낸 파일에 없다. `goppi baseline inspect`에서 읽는다.

이 export는 기준선 한 arm만 담는다. 분석기가 candidate를 `not_started`로 표시하는 것은 정직한
결측 표현이며 paired 효과가 아니다. 저장·export 계약은
[Observation storage](OBSERVATION_STORAGE.md)를 참고한다.

## Claude preview 과거 기록

`claude_code_2_1_283_preview`로 저장한 완료 기록은 기존 읽기·export 계약으로 확인할 수 있다.
새 `baseline execute`는 이 profile의 모델 호출을 자격 증명 판독과 grant 소비 전에 거부한다.
기존 에이전트 세션에서 작성한 결과는 별도의 CLI 입력 경로로 제출한다.
새 Goppi 모델 호출에는 OpenAI 호환 Pi plan 또는 API 키를 쓰는 Claude Code profile(`claude-account`)을 사용한다.

## Claude native execution

이 경로는 설치된 Claude Code를 API 키로 실행한다. `claude.ai` 로그인은
[아직 지원하지 않는다](#claudeai-로그인).

### 준비

1. Goppi가 시험한 [Claude Code 버전](SUPPORT_MATRIX.md#claude-code-versions)을 새 폴더에 설치한다.
   평소 쓰는 Claude Code는 바뀌지 않는다. 실행 파일은 그 폴더의 `node_modules/.bin/claude`이다.
   Goppi를 배포한 뒤에 나온 새 버전은 `CLAUDE_VERSION_UNSUPPORTED`로 거부된다. 그때도 아래 명령처럼
   목록에 있는 버전을 적어서 설치한다.

   ```sh
   npm install --prefix /absolute/path/to/new/folder @anthropic-ai/claude-code@2.1.356
   node /absolute/path/to/new/folder/node_modules/@anthropic-ai/claude-code/install.cjs
   ```

   npm 12는 설치 스크립트를 자동으로 실행하지 않는다. 둘째 줄이 그 스크립트를 실행한다. npm 11에서도 두 줄을
   모두 써도 된다.

2. Claude Console에서 API 키를 만든다. 작업 공간(workspace) 하나로 한정한 키를 쓴다. 조직 전체 범위의
   키는 요청마다 작업 공간 이름이 필요하다. Goppi는 작업 공간을 고르지 않으므로 그 키로는 멈춘다.
3. 이 평가에만 쓸 변수 이름을 정한다. 이 문서는 `OWN_EVAL_CLAUDE_KEY`를 쓴다. 키를 프로젝트의
   비공개 `.env` 파일(mode `0600`)에 넣거나, 실행하는 명령에만 환경 변수로 준다.

셸 전체에 `ANTHROPIC_API_KEY`를 두지 않는다. 셸 전체에 두면 평소 구독으로 쓰던 Claude Code도 API
요금으로 바뀔 수 있다.

### 계획과 실행

```sh
goppi config plan profile --agent claude-account --executable /absolute/path/to/new/folder/node_modules/.bin/claude --credential-env OWN_EVAL_CLAUDE_KEY --model <selected-model-id> --json
```

이 명령은 실행 파일의 내용 digest와 버전을 읽는다. 키를 읽지 않고 모델을 호출하지 않는다.
`--model`에는 공급자가 답에 적는 전체 모델 ID를 쓴다. `haiku` 같은 짧은 이름을 쓰면 공급자가 답에 다른
이름을 적을 수 있다. 그러면 Goppi는 첫 사례에서 `CLAUDE_MODEL_CHANGED`로 멈추고 답에 적힌 이름을 보여
준다. 그 모델을 쓰려던 것이면 그 이름으로 `goppi config plan profile`을 다시 실행하고, 새 `runner` 객체를 새
계획에 넣는다. 이름은 어느 모델이 답했는지 증명하지 않는다.
반환된 `runner` 객체에는 변수 이름만 있다. 이 객체를
`goppi.baseline_discovery_plan_authoring.v2` spec에 넣는다. 승인 평가셋, native 검증기, 자원 한도,
비용 한도와 보존 설정을 검토한다. `verifier` 객체는 `goppi try`가 만든
`.goppi/examples/local/better/native-plan-authoring.json`에서 복사하고, `argv`의 코드를 자기 검증기의 코드로
바꾼다. 평가셋의 `max_steps`는 3으로 적는다. 까닭은
[답의 수와 사례의 한도](#답의-수와-사례의-한도)에 있다. `max_cost_usd`는 0보다 큰 값으로 적는다. 예제의 0이면
Goppi가 실행을 거부한다. `baseline prepare`는 실행 파일의 digest와 버전을 확인한다.
`baseline execute`는 grant를 쓰기 전에 같은 확인을 다시 하고 키를 읽는다. 키가 없으면 grant를 쓰지
않고 멈춘다.

paired 실행에는 같은 `runner` 객체를 `goppi.local_native_cycle_plan_authoring.v2` spec에
넣는다. `goppi config plan draft`는 Claude Code 기준선을 받지 않는다(`PAIRED_PLAN_DRAFT_SOURCE_INVALID`).
`goppi propose import`가 이 명령을 보여 주어도 쓰지 않는다. `goppi try`가 `.goppi/examples/local/better/`에 만든
두 예제 파일 중 하나를 복사한다. 두 파일의 `schema`는 이미 위의 v2이다. 측정 정책이 서로 다르다.

- 일반 비교에는 `comparison-native-plan-authoring.json`을 쓴다. 측정 정책은 v3이다. 봉인과 실행에 관문 옵션을
  붙이지 않는다.
- 자기 개선 관문에는 `native-plan-authoring.json`을 쓴다. 측정 정책은 v2이다. `goppi config plan seal`과
  `goppi cycle`에 모두 `--for-self-improvement-gate`를 붙인다. 옵션이 없으면 두 명령은
  `VERSION_ONLY_FOR_THE_GATE`(종료 코드 3)로 거부한다.

`plan_id`, `approved_draft`, `proposal`, `runner`, `verifier`, `resources`를 자기 값으로 바꾼다. 측정 정책의 값과
`independence_declared`도 예제의 값이므로 자기 시험에 맞는지 검토한다.

`minimum_pairs`의 12도 예제의 값이다(정책 v2에서는 `fixed_horizon` 안에 있다). explore 사례가 이보다 적으면 비교는
좋아졌다는 결론을 낼 수 없다. `goppi config plan seal`은 이런 계획도 봉인하지만 `Limitation:`으로 시작하는 줄로
알린다. 정책 v3에서는 `independence_declared`가 `true`일 때 사례 수를 알린다.

`resources.stdout_bytes`에는 `67108864`를 적는다. 예제의 `65536`은 모델이 없는 예제의 값이라, 답이 20 kB쯤만
되어도 한도를 넘는다. 출력 한도나 시간 제한에 닿은 시도는 실패로 센다. 그 시도의 비용은 알 수 없으므로 Goppi는
새 시도를 시작하지 않고, 비교는 보통 `incomplete`로 끝난다. 결과에는 `Stopped by the`로 시작하는 줄이 나온다.

승인 평가셋과 제안, 검증기, 반복 수와 예산을 봉인한다. `goppi cycle --plan`을
명시적으로 실행한다. 다음은 `plan_id`가 `own-claude-plan`인 일반 비교의 예다.

```sh
goppi config plan seal --spec .goppi/authoring/own-claude-plan.json --human
goppi cycle --plan own-claude-plan --run own-claude-run-1 --human
```

paired 실행도 모델 시작 전에 버전과 키를 확인한다.
v2 spec은 한 사례의 두 세션을 이어서 실행하고, 먼저 도는 arm을 계획에 봉인한다
([두 arm의 순서](LOCAL_NATIVE_EVALUATION.md#seal-the-order-of-the-two-arms)). v1 spec은 `VERSION_NOT_READ`로
거부된다.

두 경로는 `system_prompt`와 `memory`만 받는다. 환경 도구와 Docker는 지원하지 않는다.
Claude CLI의 도구와 MCP를 차단한다. 승인 대기 요청은 자동 승인하지 않는다. 모델 ID,
시도 수와 CLI 보고 비용을 계획 및 결과에 결속한다. CLI 보고 비용은 공급자 청구 확인이 아니다.

### 답의 수와 사례의 한도

`max_steps`는 모델이 준 답의 수를 센다. 답 하나에 생각, 글, 도구 호출이 함께 있어도 한 번이다. 이 한도는
Claude Code가 `--max-turns`로 지키고, Goppi는 Claude Code가 알린 끝을 읽는다. 답이 모델의 출력 한도에서 잘리면
Claude Code가 스스로 세 번 더 묻는다. 그래서 `max_steps`가 1이어도 사례 하나가 유료 요청을 보통 네 개까지 보낼 수 있다.

글만 먼저 쓰고 다음 답에서 도구를 부르는 모델은 `max_steps`가 1이면 실패로 세어진다. 합성 예제의 값은 1이다.
예제를 Claude Code로 돌릴 때는 `evalset-authoring.json`에서 `max_steps`를 3으로, `max_cost_usd`를 0보다 큰 값으로 올린다.
`claude-haiku-5-5`에게 글을 먼저 쓰게 한 하네스로 실제 키를 써서 돌렸을 때, `max_steps`가 1인 답 여덟 개
가운데 세 개가 이 한도에서 끝났다.

아래처럼 끝난 사례는 어느 쪽에서나 에이전트의 실패로 센다.

| Claude Code가 알린 끝 | 기록하는 까닭 |
| --- | --- |
| 답의 수가 한도에 닿았다(`error_max_turns`). | `agent_budget` |
| 사례의 비용 한도를 넘었다(`error_max_budget_usd`). | `agent_budget` |
| 출력 도구가 받는 답을 여러 번 만들지 못했다(`error_max_structured_output_retries`). | `agent_answer`(`no_answer`) |
| 답이 모델의 출력 한도에서 계속 잘렸다(`max_output_tokens`). | `agent_answer`(`no_answer`) |
| 출력 도구가 받은 답 없이 끝났다(`success`). | `agent_answer`(`no_answer`) |

같은 사례에 공급자의 오류가 있거나 출력 토큰이 0개이면 실패로 세지 않고 결측으로 둔다. 비용 한도를 넘은 사례는
예외이다. 이때 Claude Code는 모델이 답했어도 출력 토큰을 0개로 알리므로, 모델의 답이 있으면 실패로 센다.
공급자의 오류 없이 위처럼 끝났는데 사용량이 없거나 Claude Code가 스스로 쓴 메시지만 있으면, Goppi는
`CLAUDE_OUTPUT_CHANGED`로 실행 전체를 멈춘다.
모델의 거절로 끝난 사례도 결측이다. Goppi는 거절 뒤에 다른 모델로 바꾸는 기능을 끈다(`CLAUDE_CODE_NO_MODEL_FALLBACK=1`).
모델이 오래 생각하면 Claude Code가 진행 표시 줄을 많이 내보낸다. Goppi는 이 줄을 저장하지 않고, 출력 한도에도 넣지 않는다.
중단된 실행을 재개하면 이미 끝난 이런 사례도 결측이 된다. 재개는 저장한 프로세스 영수증만 읽기 때문이다.
Ctrl-C로 멈춘 비교는 새 실행 이름으로 처음부터 다시 돌리는 편이 낫다. 같은 이름으로 재개하면 멈춘 단계에서 이미
끝난 답이 결측이 된다. 그래서 유료 요청을 더 보내고도 `incomplete`로 끝날 수 있다.

### 공급자의 오류

Goppi는 Claude Code의 재시도를 끈다(`CLAUDE_CODE_MAX_RETRIES=0`). 과부하(HTTP 529)나 요청 한도(HTTP 429) 같은
오류가 오면 그 사례는 바로 끝나고 결측이 된다. 에이전트의 실패로 세지 않으며, 화면에 오류의 종류와 HTTP 상태
코드가 나온다. Goppi는 그 사례를 다시 시작하지 않고 다음 사례를 시작한다. 오류가 이미 시작한 답 안에서 오면
Claude Code가 요청을 한 번 더 보낼 수 있다. 답의 일부가 나온 뒤에 온 오류에는 종류와 상태 코드가 없을 수 있다.
그때 Goppi는 `error_after_answer_start`라고 적고 화면에 그 뜻을 보여 준다. 공급자가 오류도 답도 보내지 않으면
사례는 시간 제한에서 끝나고 실패로 센다.

키, 결제, 모델의 문제(HTTP 401, 402, 403, 404)는 다음 사례에서도 똑같다. 그래서 Goppi는 첫 오류에서 실행을 멈춘다.
다만 결제와 모델의 문제(402, 404)는 실행 전체에서 결과가 나온 사례가 아직 하나도 없을 때만 멈춘다. 결과는 끝난 답과
실패로 센 사례이고, 단계, 두 쪽, 반복을 모두 넘어서 센다. 잔액은 실행 도중에 떨어질 수 있는데, 거기에서 멈추면 남은
사례를 모두 시작하지 못하기 때문이다. 결과가 하나라도 있으면 Goppi는 그 사례만 결측으로 두고 다음 사례를
시작한다. 남은 사례도 같은 오류를 받으면 모두 결측이 되고, 화면에 오류의 종류와 HTTP 상태 코드가 나온다.

잔액이 모자랄 때 HTTP 400으로 답하는 공급자도 있다. 그때 Claude Code는 오류 글에 있는 "credit balance is too low"를 보고
`billing_error`라고 부른다. Goppi는 이 이름을 HTTP 400에서만 결제 문제로 본다. 500과 529에서는 이 이름이 있어도 멈추지
않는다. 400에서 공급자나 게이트웨이가 사례의 글을 오류에 되돌려 주고 그 글에 이 문장이 있으면, Goppi는 진짜 잔액
부족과 나누지 못하고 멈출 수 있다.

### 멈추는 조건

Goppi는 아래 조건에서 `ERROR:` 이유 한 줄과 고칠 방법을 보여 준다. 종료 코드는 0이 아니다.

| 코드 | 뜻 | 실행 승인(grant)과 실행 이름(alias) |
| --- | --- | --- |
| `CLAUDE_VERSION_UNSUPPORTED` | Goppi가 시험하지 않은 버전이다. | 쓰지 않음 |
| `CLAUDE_VERSION_CHANGED` | 계획을 만든 뒤 실행 파일이나 버전이 바뀌었다. | 쓰지 않음 |
| `CLAUDE_ACCOUNT_PROBE_FAILED` | 버전 확인이 끝나지 않았다. 예를 들어 npm이 설치 스크립트를 실행하지 않았다. | 쓰지 않음 |
| `RUN_DIRECTORY_UNAVAILABLE` | 프로젝트 밖에 실행 폴더나 실행 파일의 복사본을 둘 곳이 없다. `TMPDIR`을 자리가 있고 경로가 짧고 실행이 허용되는 폴더로 정한다. | 쓰지 않음 |
| `EXECUTABLE_TOO_LARGE` | 실행 파일이 상한보다 크다. 오류가 두 크기를 함께 보여 준다. | 쓰지 않음 |
| `CLAUDE_API_KEY_MISSING` | 계획이 정한 변수에 키가 없다. 저장된 로그인으로 대신하지 않는다. | 쓰지 않음 |
| `CLAUDE_LOGIN_UNSUPPORTED` | `0.0.5`의 로그인 계획으로 새 실행을 시작했다. | 쓰지 않음 |
| `CLAUDE_API_KEY_REFUSED` | 공급자가 키를 거부했다. | 씀 |
| `CLAUDE_WORKSPACE_REQUIRED` | 키가 작업 공간 하나로 한정되지 않았다. | 씀 |
| `CLAUDE_BILLING_REFUSED` | 결과가 나온 사례가 없는 실행에서 공급자가 결제 문제로 요청을 거부했다(HTTP 402, 또는 `billing_error`인 HTTP 400). | 씀 |
| `CLAUDE_MODEL_NOT_FOUND` | 결과가 나온 사례가 없는 실행에서 공급자가 계획의 모델이나 요청의 주소를 찾지 못했다(HTTP 404). 둘 가운데 어느 쪽인지는 오류로 알 수 없다. | 씀 |
| `CLAUDE_CLI_VERSION_CHANGED` | 실행 중에 CLI가 다른 버전을 보고했다. | 씀 |
| `CLAUDE_AUTHENTICATION_CHANGED` | CLI가 API 키가 아닌 인증 방식을 보고했다. | 씀 |
| `CLAUDE_TOOLS_CHANGED` | CLI의 도구 목록이 기대와 다르다. | 씀 |
| `CLAUDE_MODEL_CHANGED` | 답에 적힌 모델 이름이 계획의 모델 이름과 다르거나, 답에 모델 이름이 없다. 오류와 기록에 답의 이름을 남긴다. 안전한 식별자가 아닌 이름은 보여 주지 않는다. | 씀 |
| `SELECTED_MODEL_CHANGED` | 토큰 단가를 명시한 Pi 실행(OpenRouter 제외)에서 하네스 확장이 계획 밖 모델이나 공급자를 골랐다(더 싼 모델 포함). 해당 시도 답을 쓰지 않고 다음 세션을 시작하지 않으며, 감지된 모델을 오류와 `selected_model`에 남긴다. | 씀 |
| `CLAUDE_OUTPUT_CHANGED` | Goppi가 CLI의 출력을 읽을 수 없다. CLI가 잘 끝났다고 했는데 답을 읽지 못한 때도 같다. | 씀 |
| `CLAUDE_BUBBLEWRAP_REQUIRED` | Linux에서 CLI가 bubblewrap을 찾지 못해 시작하지 못했다. 관리자 설정이나 실행 파일이 `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1`을 넣을 때만 생긴다. | 씀 |
| `CLAUDE_CLI_FAILED` | CLI가 결과를 내기 전에 오류로 끝났다. 오류가 종료 코드나 시그널 이름을 보여 준다. 까닭을 볼 명령은 [시작하지 못한 까닭](#시작하지-못한-까닭)을 본다. | 씀 |
| `CREDENTIAL_LEAK_DETECTED` | 사례의 출력에 공급자 키가 있다. Goppi는 그 출력을 저장하지 않는다. Pi와 Docker 실행에도 적용한다. | 씀 |
| `CREDENTIAL_SCAN_FAILED` | 사례의 출력에서 키를 끝까지 찾지 못했다. Goppi는 그 출력을 저장하지 않는다. Pi와 Docker 실행에도 적용한다. | 씀 |
| `RUN_MEASURED_NOTHING` | 결과가 나온 사례가 하나도 없다. 짝 비교에서는 두 쪽 모두 결과가 나온 사례가 하나도 없다. Claude Code 실행만이 아니라 Pi, Docker, 모델 없는 예제 실행(`goppi try`)에도 적용한다. | 씀 |

"씀"인 실행은 첫 오류 뒤에 남은 사례를 시작하지 않는다. `RUN_MEASURED_NOTHING`은 예외이며, 모든
사례를 마친 뒤나 예산에서 멈춘 뒤에 나온다. 예산에서 멈춘 실행도 결과가 하나도 없으면 이 코드로 끝난다.
`0.0.7`부터는 멈추기 전에 끝난 세션도 채점하므로, 그 가운데 결과가 나온 사례가 있으면 `baseline execute`는
3이 아니라 0으로 끝난다. 0은 실행이 끝까지 돌았다는 뜻이 아니다. 첫 줄의 `Baseline partial`과 `Cases:` 줄의
`missing`, JSON의 `result.status`와 `result.missing`을 본다. 위 표의 다른 코드로 멈춘 실행은 그대로 3으로 끝난다.
다시 실행하려면 새 alias로 준비하고 새 grant를 승인한다. 공급자 요청이
한 번도 없었던 실행도 같다.

`baseline execute`나 `cycle`로 저장된 결과를 다시 불러올 때도 같은 규칙을 쓴다. 그래서 `0.0.5`까지 저장한
기준 실행도 결과가 하나도 없으면 이제 0이 아니라 3으로 끝난다. 기록 파일은 바뀌지 않는다. `0.0.6`까지 저장한
멈춘 실행의 세션은 다시 채점하지 않는다.

### 시작하지 못한 까닭

CLI는 시작하지 못한 까닭을 오류 출력에 적을 수 있다. Goppi는 그 글을 화면에도 기록에도 남기지 않는다. 키가 들어
있을 수 있기 때문이다. bubblewrap이 없다는 오류만 알아보고, Goppi가 미리 써 둔 문장으로 알린다.

다른 오류는 `CLAUDE_CLI_FAILED`로 끝나고, 고칠 방법의 끝에 `Command:`로 시작하는 명령이 나온다. sh, bash나
zsh에서 그 명령을 실행하면 CLI의 오류를 직접 볼 수 있다. 명령은 Goppi처럼 실행 파일의 복사본을 새 폴더에 만들고,
같은 옵션과 환경 변수로 시작한다. 끝나거나 Ctrl-C로 끊으면 그 폴더를 지운다. 그래서 Goppi가 주는 옵션이나 변수, 복사본 때문에 난
오류도 다시 나온다. `--version`이 잘 되어도 이런 오류는 날 수 있다. macOS에서는 `Permission mode forced to default`로
시작하는 줄이 늘 나온다. 해롭지 않은 줄이고 오류의 까닭이 아니다.

이 명령으로 볼 수 없는 것도 있다. 명령에는 키, 하네스, 사례가 없다. 이 셋이나 그때의 메모리와 디스크 때문에 난
오류는 다시 나오지 않는다. 그때는 보통 `Not logged in`이 든 JSON 줄로 끝나고, 모델에 요청을 보내지 않는다. 관리자
설정이 Claude Code에 키를 주는 컴퓨터에서는 모델 요청을 보낼 수 있다. 명령의 비용 한도는 $0.01이다.
이 버전의 Goppi가 실행하지 않는 Claude Code 버전의 기록이나, 경로에 제어 문자가 있는 실행 파일에는 명령이 나오지 않는다.

### 기록에 남는 것

- CLI가 보고한 Claude Code 버전과 인증 방식이 시도마다 남는다. 두 버전이 섞인 비교는 거부한다.
- 실패한 시도에는 정해진 오류 종류와 HTTP 상태 코드가 남는다. 공급자의 오류 문구와 CLI의 오류 출력은 남기지 않는다.
  기준 실행은 `goppi baseline inspect --run <alias> --json`의 `data.result.runner_reports`에서, 짝 비교는
  `.goppi/runs/<run id>/local-result.json`의 `observations`마다 있는 `runner_report`에서 읽는다.
- `0.0.6`과 그 전의 버전은 `billing_refused`, `model_not_found`, `bubblewrap_required`로 멈춘 기록과 오류 종류가
  `unexpected_response`나 `error_after_answer_start`인 기록을 거부한다. 기준 실행의 기록이면
  `BASELINE_DISCOVERY_ARTIFACT_INVALID`가, 짝 비교의 기록이면 `run show`에 `run_result_invalid`가 나온다.
  기록이 망가진 것이 아니다. 그 기록은 이 버전부터 읽는다.
- 계획과 기록에는 키를 넣은 변수의 이름만 남는다. Goppi는 저장할 출력에 키가 있으면 저장하기 전에
  멈춘다.

### claude.ai 로그인

`claude.ai` 로그인으로 실행하는 기능은 아직 지원하지 않는다. Goppi는 로그인 정보를 읽거나, 복사하거나,
연결하지 않는다. 다음 두 방법 중 하나를 쓴다.

- API 키로 이 경로를 실행한다.
- 구독만 있으면 자기 Claude Code 세션에서 기준선과 후보의 답을 만든다. 그 답을
  [외부 제출 방식](EXTERNAL_PAIRED_ASSESSMENT.md)으로 채점한다. 답 하나만 채점하려면
  [`goppi assessment`](OPERATOR_ANSWER_ASSESSMENT.md)를 쓴다.

지금 버전은 `0.0.5`에서 로그인으로 만든 기준 실행 계획과 기록을 읽을 수 있다. 그 계획으로 새 실행을 시작하지는 못한다.

### 한계

- macOS arm64와 Linux x64에서 실제 CLI와 가짜 로컬 공급자로 확인했다. 실제 API 키로는 작게만 확인했다.
  2026-12-22에 macOS arm64에서 `claude-haiku-5-5`로 사례 12개를 돌렸고, Claude Code는 `2.1.341`과
  `2.1.355`였다. Linux의 실제 키, 다른 모델, 공급자의 청구와 답 품질은 검증하지 않았다.
- 실패한 요청을 다시 보내지 않는다. 공급자가 한 번이라도 과부하(HTTP 529)나 요청 한도(HTTP 429)로 답하면 그
  사례에는 결과가 없다. 짝 비교의 첫 번째 반복에서 한 사례라도 빠지면 비교 결과가 `not available`이다. 그때는
  비교 전체를 새 실행 이름으로 다시 돌린다. 두 번째 반복에서만 빠지면 비교 결과가 나온다.
- Goppi는 `HTTPS_PROXY`와 `ANTHROPIC_BASE_URL`을 Claude Code에 전달하지 않는다. 프록시로만 밖에 나가는
  컴퓨터에서는 요청이 공급자에 닿지 못한다. 관리자 설정(`managed-settings.json`)의 `env`에 적은
  `HTTPS_PROXY`는 적용된다. Linux에서 `2.1.341`과 `2.1.355`로 확인했다.
- 공급자에 닿지 못하면 Claude Code는 길면 19초쯤 뒤에 끝난다. 오류의 종류는 `server_error`이고 HTTP 상태 코드가 없다.
  상태 코드 없는 `server_error`가 나오면 네트워크와 프록시를 확인한다. 사례의 시간 제한이 20초쯤보다 짧으면
  시간 제한에 먼저 걸려 실패로 센다. 기본값은 120초이다.
- macOS에서 Claude Code는 API 키를 받아도 키체인에서 저장된 로그인을 찾는다. Goppi가 주는 빈 HOME에서는 찾지
  못했다(`2.1.341`, `2.1.354`). 이것은 키체인을 막는 장치가 아니다.
- 버전은 실행 파일이 스스로 말한 값이다. Goppi는 그 파일이 Anthropic의 정품인지 확인하지 않는다. 계획은 파일의
  digest에 묶인다.
- Goppi는 실행 파일의 비공개 복사본을 프로젝트 밖의 `goppi-<사용자 ID>-executables`에 둔다. 사용자의 모든
  프로젝트가 버전마다 복사본 하나를 함께 쓴다. Claude Code `2.1.356`의 복사본은 macOS arm64에서 약 340MB이다.
  자리와 지우는 방법은 저장소의 `docs/EXECUTION_BOUNDARIES.ko.md`에 있는 "실행 파일의 사본"을 확인한다.
  사례를 시작할 때마다 원본과 복사본을 한 번씩 끝까지 읽어 확인하므로 사례마다 1초쯤 더 걸린다. macOS에서는 새 복사본의
  첫 실행이 3초쯤 더 걸린다.
- Goppi는 `--bare`와 `--safe-mode`로 사용자 설정을 뺀다. 관리자가 컴퓨터에 설치한 설정, 플러그인, 훅은
  이때도 적용된다.
- Claude Code는 조직이 공급자의 서버에 정해 둔 설정도 적용한다. 이 설정은 훅을 시작하고, 추론 강도나 재시도
  횟수를 바꿀 수 있다. Goppi는 이것을 볼 수 없다.
- Claude Code는 모델 요청 말고도 `/api/claude_code/settings`와 `/api/claude_code/policy_limits`를 읽을
  수 있다.
- native 실행에는 파일시스템과 네트워크 격리가 없다. macOS에서는 Goppi가
  `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1`을 넣어 하위 프로세스의 환경에서 키를 지우게 한다. 이 설정만으로 키를
  지킬 수 있다고 보지 않는다.
- Linux에서는 관리자나 조직이 정한 훅이 API 키를 받는다. Linux의 Claude Code는 bubblewrap이 없으면 위 설정으로
  시작하지 못하므로, Goppi는 Linux에서 이 설정을 넣지 않는다.

기존 Claude Code 세션에서 Goppi CLI나 MCP를 쓰는 경로는 별개다.

## 실행 위치와 남는 한계

기준선 실행의 runner와 verifier는 native 프로세스다. Goppi는 각 프로세스를 프로젝트 밖의 새 실행
폴더에서 시작한다. 작업 폴더, `HOME`, 임시 폴더와 하네스 사본이 그 폴더에 있다. 인자와 환경 변수의
하네스 경로는 사본을 가리킨다.

이 조치는 읽기를 막지 않는다. 프로세스는 절대 경로로 프로젝트를 열 수 있다. Pi 실행에서는 모델이
`read`와 `bash` 도구로 같은 일을 할 수 있다. 그러면 모델이 `.goppi/` 아래의 비공개 평가 자료와
서명 키를 읽을 수 있다. 기준선 실행에는 native 경로만 있다. 평가 실행의 Docker 경로에서는 모델이
숨긴 답과 서명 키를 열 수 없다. 막는 것과 남는 것은
[native 프로세스가 도는 곳](https://github.com/ntts9990/goppi/blob/main/docs/EXECUTION_BOUNDARIES.ko.md#native-프로세스가-도는-곳)에 있다.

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
