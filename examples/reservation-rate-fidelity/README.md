# 같은 예약률 20%, 다른 업무 충실도

이 실습은 합성 예약 원장 하나와 답 둘을 써서, 같은 숫자 20%라도 업무 요청을 충족하는
정도가 달라지는 경우를 기존 `goppi assessment` 경로에서 재현해요. 독립적이고, 결정적이고,
오프라인이에요. 모델 호출도 실제 계정 호출도 없어요. 입력은 모두 합성이에요.

## 무엇을 보여 주나요

업무 요청(`instruction.txt`)은 "강남 지점 2026-03(2026년 3월) 예약률을 원장에서 계산해
알려 주세요. 답에 지점, 월(YYYY-MM), 예약 건수/요청 건수, 예약률(정수 %)을 함께 적어
주세요"예요. 예약률은 해당 지점·월의 원장 행 가운데 `status`가 `reserved`인 행의 비율이에요.

원장(`ledger.csv`, 460행, `request_id,branch,month,status`)의 범위별 집계예요.

| 지점 | 월 | reserved / 요청 | 예약률 | 비고 |
| --- | --- | --- | --- | --- |
| 강남 | 2026-01 | 30 / 120 | 25% | |
| 강남 | 2026-02 | 8 / 40 | 20% | 같은 20%, 다른 기간 |
| **강남** | **2026-03** | **20 / 100** | **20%** | **요청한 범위** |
| 마포 | 2026-02 | 15 / 100 | 15% | |
| 마포 | 2026-03 | 10 / 50 | 20% | 같은 20%, 다른 모집단 |
| 서초 | 2026-03 | 7 / 50 | 14% | |

예시 답은 정확히 둘이에요. 둘은 같은 첫 줄로 같은 20%를 말해요.

| 파일 | 답 | goppi `execute` 판정 |
| --- | --- | --- |
| `answer-faithful.txt` | 첫 줄 + "근거: 원장의 강남 지점 2026-03 행 100건 중 reserved 20건, 예약 건수/요청 건수 = 20건/100건." | `verifier_binary_true` |
| `answer-number-only.txt` | 첫 줄만. 계산도 원장 근거도 없어요. | `verifier_binary_false` |

대조 둘은 같은 사례의 검증기 규칙을 시험해요. 양성 대조 `control-pass.txt`는 다른 문장으로
같은 범위와 20건/100건, 20%를 적은 충실한 답이고(true), 음성 대조 `control-fail.txt`는 마포
지점 2026-03의 10건/50건으로 같은 20%를 낸 답이에요(false). 즉 모집단이 틀린 같은 20%는
goppi가 매번 음성 대조로 판정해요.

## goppi가 판정하는 단계와 픽스처 단언이 보이는 것

기존 경로는 [하나의 답 평가](../../docs/OPERATOR_ANSWER_ASSESSMENT.md)의
`assessment author → review → execute → show`예요. goppi가 직접 실행하지 않은 제출 답을
판정하는 지원 경로예요.

goppi가 실제로 판정하는 단계:

- `author`: 여섯 구성 파일의 정확한 바이트를 묶어 비공개 사례 명세와 검토 대기 상태를
  만들어요. 검증기 프로세스 0회, 모델 호출 0회. 같은 구성으로 다시 author하면 같은 사례
  ID를 재사용해요.
- `review` 전 `execute`: `OFFLINE_ASSESSMENT_PENDING_HUMAN_REVIEW`로 거절하고 검증기를
  시작하지 않아요. 사람의 검토 선언이 있어야 판정이 시작돼요.
- `execute`: 포착된 검증기를 세 번 시작해 순서대로 (1) 양성 대조가 true, (2) 음성 대조가
  false인지, (3) 제출 답의 binary 값을 판정해요. 대조가 어긋나면 `blocked_controls`로
  멈추고 답을 판정하지 않아요.
- `show`: 저장된 결과를 읽기만 해요(검증기 0회).

goppi는 판정하지 않아요. 아래는 집중 시험
([`tests/cli/reservation-rate-fidelity.test.ts`](../../tests/cli/reservation-rate-fidelity.test.ts))의
픽스처 단언이 goppi와 따로 확인하는 것들이에요.

- 원장 집계가 위 표와 같은지. 시험은 CSV를 직접 세어 20/100, 10/50, 8/40, 30/120, 15/100,
  7/50을 확인해요.
- 두 답이 같은 범위와 같은 20%를 말하는지. 숫자만 있는 답이 충실한 답의 첫 줄과 글자까지
  같은지.
- 요청이 원장 지점 하나(강남)와 월 하나(2026-03)만 이름하는지.

goppi가 판정할 수 없는 것도 그대로 남아요. 검증기 규칙이 업무 충실도를 제대게 재는지는
사람의 검토 몫이고, 이 실습의 검토자 선언(`exercise-reviewer`)은 합성이며 인증되지
않았어요. 원장이 진짜인지, 답을 누가 만들었는지, 두 답의 차이가 비교 효과인지도 goppi는
증명하지 않아요(`producer_execution_authenticated: false`, `paired_effect_available: false`).
검증기는 샌드박스가 아닌 신뢰하는 로컬 CommonJS예요. goppi는 모델 자격 증명을 주입하지
않고 검증기의 외부 활동은 관찰하지 않아요.

검증기 규칙(`verifier.cjs`, `json_stdio_assessment_v1`)은 원장을 `request.material.private_material`로
받아 직접 세요. 답은 처음부터 끝까지 원문 그대로 읽고, 어떤 부분도 지우거나 바꾸지 않아요.

**어휘 계약.**

- 숫자 문자는 `0`–`9`, 점 `.`·`．`, 쉼표, 부호 `+`·`＋`, 대시 `-`·`−`·`–`·`—`·`－`·`‐`·`‑`이에요.
  숫자 코어는 숫자 문자가 연달아 있는 가장 긴 구간이에요. 숫자 문자는 모두 정확히 한
  코어에 들어가서, 코어의 일부만 읽히는 일이 없어요.
- 기간 표현은 `YYYY-MM`, `YYYY년 M월`, 그 둘 밖의 해 없는 `M월`이에요. 앞의 둘은 원문
  위치와 함께 기록해요.
- 숫자 코어 뒤에 (공백을 건너뛰고) `건`이 오면 건수 토큰, `%`가 오면 비율 토큰이에요.
  기간 표현과 겹치는 코어는 날짜의 일부라 어느 쪽도 아니에요. 그 외 코어는 규칙이 보지
  않아요.
- 분수는 앞의 건수 토큰의 `건` 끝과 뒤의 건수 코어 시작 사이에 공백·슬래시 하나·공백만
  있는 두 건수 토큰이에요. 그 사이에 날짜나 다른 글자가 있으면 분수가 아니에요.
- 건수 코어와 비율 코어는 모두 부호 없는 숫자여야 해요.
- 공백은 JavaScript의 `\s`(줄바꿈 포함)이에요. 숫자와 단위 사이, 슬래시 앞뒤에 올 수 있어요.

**규칙.** 요청이 원장 지점 하나와 YYYY-MM 월 하나만 이름하면 그 짝이 요청 범위예요. 답은
네 조건을 모두 지킬 때만 true예요.

1. 원장의 지점 값 가운데 정확히 그 지점만 이름해요(다른 원장 지점이 함께 있으면 false).
2. 그 월을 `YYYY-MM`이나 `YYYY년 M월`로 적어도 한 번 이름하고, 답이 명시한 기간이 그
   월 하나예요. 원장에 없는 `2026-04`처럼 원장 밖 기간을 함께 적어도, 해 없이 `4월`처럼
   적어도 범위 위반으로 false예요.
3. 건수 코어는 모두 부호 없는 숫자이고, 분수를 정확히 한 번 쓰고, 그 두 수가 원장
   집계와 같아요.
4. 비율 코어는 부호 없는 숫자로 정확히 한 번 쓰고, 그 값이 예약/요청(반올림)과 같아요.

그 외의 답은 전부 false고, 요청에서 범위를 정할 수 없거나 그 범위에 행이 없으면
indeterminate예요.

이 규칙의 한계도 그대로 두었어요. 실제 사례에 쓰려면 규칙과 대조를 다시 검토해야 해요.

- 지점은 원장에 있는 값(`강남`, `마포`, `서초`)만 글자 그대로 찾아요. 원장에 없는 지점
  이름이나 부정문은 못 봐요. "강남이 아닌 부산 지점 2026-03 20건/100건 20%"는 숫자가
  맞아서 true가 돼요.
- 기간은 위의 세 쓰기만 기간으로 봐요. `2026-3`이나 "April 2026"은 기간으로 세지 않아서,
  요청 월 없이 그렇게만 적으면 false지만 요청 월과 함께 있으면 넘어갈 수 있어요. "작년
  3월"은 해를 못 보고 3월만 보니 "작년 3월이 아닌 2026-03"은 넘어갈 수 있어요.
- 전각 숫자(`２０`)는 숫자가 아니에요. 숫자에 붙은 점·대시·부호는 코어의 일부라서
  `-.20`이나 `–20`은 모두 그르지만, 공백 뒤의 대시(`예약률 - 20%`)는 글자 그대로의
  자유 텍스트로 보고 넘겨요.
- 요청이 지정한 `N건/M건` 꼴만 분수로 세요. "예약 20건, 요청 100건"처럼 다른 충실한
  문장은 false가 돼요. 비교를 위해 다른 기간이나 다른 퍼센트를 함께 적은 답도 false예요.

## 재실행

결정적인 재실행은 저장소 루트에서 Node 26.15.1, pnpm 9.15.9로 집중 시험을 돌리는 거예요.
빌드 없이 CLI 파서·애플리케이션 서비스·검증기 하위 프로세스까지 진짜 경로를 써요.

```sh
node scripts/record-verification.mjs focused -- pnpm exec vitest run tests/cli/reservation-rate-fidelity.test.ts
```

사람이 출력을 직접 보려면 빌드한 CLI로 임시 프로젝트에서 같은 단계를 밟아요.

```sh
# 저장소 루트에서
pnpm install --frozen-lockfile --ignore-scripts && pnpm run build
export GOPPI_EXAMPLE="$PWD/examples/reservation-rate-fidelity" GOPPI_CLI="$PWD/dist/cli.mjs"
WORK=$(mktemp -d) && cd "$WORK"
mkdir -p harness cases answers
printf 'reservation-rate-fidelity exercise\n' > harness/system-prompt.md
for pair in instruction.txt:instruction.txt ledger.csv:private-material.txt verifier.cjs:verifier.cjs \
  control-pass.txt:known-correct.txt control-fail.txt:known-incorrect.txt; do
  cp "$GOPPI_EXAMPLE/${pair%%:*}" "cases/${pair##*:}" && chmod 600 "cases/${pair##*:}"
done
cp "$GOPPI_EXAMPLE/answer-faithful.txt" answers/faithful.txt && chmod 600 answers/faithful.txt
cp "$GOPPI_EXAMPLE/answer-number-only.txt" answers/number-only.txt && chmod 600 answers/number-only.txt
node "$GOPPI_CLI" init --target harness --human

assess() {
  id=$1
  node "$GOPPI_CLI" assessment author --assessment "$id" \
    --instruction cases/instruction.txt --private-material cases/private-material.txt \
    --verifier cases/verifier.cjs --control-pass cases/known-correct.txt \
    --control-fail cases/known-incorrect.txt --answer "answers/$2" \
    --family reservation-rate-fidelity --source-kind synthetic \
    --source-reference examples/reservation-rate-fidelity --human
  node "$GOPPI_CLI" assessment review-material --assessment "$id" --include-private --human
  # 사람이 비공개 검토 자료를 확인한 뒤 선언을 채워요. 이 실습의 선언은 합성이라 한 줄로 채워요.
  declaration=".goppi/authoring/offline-assessment-declaration-$id.json"
  node -e '
    const fs = require("node:fs"), path = process.argv[1]
    const template = JSON.parse(fs.readFileSync(path, "utf8"))
    const canonical = (v) => v === null || typeof v !== "object" ? JSON.stringify(v)
      : Array.isArray(v) ? `[${v.map(canonical).join(",")}]`
      : `{${Object.entries(v).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
          .map(([k, x]) => `${JSON.stringify(k)}:${canonical(x)}`).join(",")}}`
    const reviewed = Object.keys(template).filter((k) => k.endsWith("_reviewed") ||
      k === "trusted_local_verifier_filesystem_and_network_access_acknowledged")
    const declaration = { ...template, ...Object.fromEntries(reviewed.map((k) => [k, true])),
      reviewer_id: "exercise-reviewer", reviewed_at: "2026-12-27T05:00:00.000Z", approved: true,
      external_exposure: "none_known", subject_answer_seen_before_decision: true }
    fs.writeFileSync(path, `${canonical(declaration)}\n`, { mode: 0o600 })
  ' "$declaration"
  node "$GOPPI_CLI" assessment review --assessment "$id" --declaration "$declaration" --human
  node "$GOPPI_CLI" assessment execute --assessment "$id" --human
  node "$GOPPI_CLI" assessment show --assessment "$id" --human
}
assess rate-faithful faithful.txt
assess rate-number-only number-only.txt
```

## 관찰된 결과

2026-12-27, macOS arm64, Node 26.15.1, pnpm 9.15.9, `integration/0.1.0`의 `877f486c` 위에 이 변경을 더한
트리에서 빌드한 CLI로 위 단계를 돌린 결과예요. 두 답 다 `complete`, 대조 `2/2 matched`,
검증기 시작 3회였고 차이는 `Verifier:` 줄과 false 행이에요(사례 ID는 `case-…`로 줄였어요).

```text
# rate-faithful
Reviewed answer assessment: rate-faithful (complete)
Verifier: 1 true, 0 false, 0 unknown, 0 indeterminate, 0 operational failures, 0 not started.
Human review is required; merge and revert are not authorized.
Next: Review the stored case outcomes and limitations with a human; no further CLI action is implied.

# rate-number-only
Reviewed answer assessment: rate-number-only (complete)
Verifier: 0 true, 1 false, 0 unknown, 0 indeterminate, 0 operational failures, 0 not started.
  case-…: verifier_binary_false (binary_false)
Human review is required; merge and revert are not authorized.
Next: Review the stored case outcomes and limitations with a human; no further CLI action is implied.
```

위 줄은 각 답의 `show` 출력에서 뽑은 거예요. `execute`는 같은 판정 줄 뒤에 "Next: goppi
assessment show --assessment <id> --human"을 보여요. 두 번째 `author`는 같은 사례 명세
경로(`case-inventory-authored-…`, 프로젝트마다 다른 ID)를 재사용했고 `review`는
`Case review: reused`를 보였어요.

두 독립 검토가 찾은 입력도 같은 CLI 경로로 평가해요. 고치기 전 검증기에서는 모두
`verifier_binary_true`였고, 지금은 모두 `verifier_binary_false`예요(대조 2/2 그대로).

| 입력 | 어느 검토 | 고치기 전 | 지금 |
| --- | --- | --- | --- |
| `강남 2026-03 20건/100건 -20%` | 첫째 | true | false |
| `강남 2026-03 1.20건/100건 20%` | 첫째 | true | false |
| `강남 2026-03이 아닌 2026-04 예약률은 20건/100건 20%` | 첫째 | true | false |
| `강남 2026-03 20건/100건 .20%` | 둘째 | true | false |
| `강남 2026-03 .20건/100건 20%` | 둘째 | true | false |
| `강남 20건/2026-03 100건 20%` | 둘째 | true | false |

두 번째 반려 뒤에는 개별 문자열을 더 붙이는 대신 어휘 계약을 바꿨어요. 집중 시험은 CLI
경로로 34행 행렬(고유 답 30개)을 돌려요: 위 여섯 입력, 잘못된 숫자 코어 여섯 가지(`.20`,
`-.20`, `+.20`, `1.20`, `-20`, `+20`)를 분자·분모·비율 자리마다 놓은 18행, 분자와 분모
사이가 슬래시와 공백만이어야 한다는 것을 보이는 구분자 7행(날짜가 사이에 낀 둘, `//`,
`/ /`, 쉼표, 슬래시 없음, 사이에 `%`), 허용되는 공백 3행(슬래시 앞뒤, 숫자와 단위 사이,
줄바꿈)이에요. 검토 문자열 넷은 행렬의 다른 행과 글자가 같아서 고유 답은 30개예요.
`92b49017`의 검증기에는 34행 중 14행이 true였어요. 그중 3행은 기대대로 true인 공백 행이고,
11행(고유 오답 9개)이 오탐이에요: 점 코어(`.20`, `-.20`, `+.20`)가 분자나 비율 자리에 있는
6행, 그와 같은 문자열인 둘째 검토의 점 문자열 2행, 분자와 분모 사이에 날짜가 낀 3행이에요.
지금은 34행 모두 기대한 판정(true 3, false 31)이에요.
같은 20%에 기간이 틀린 답(강남
2026-02, 8건/40건)도 집중 시험이 같은 경로로 `rate-wrong-period`으로 평가했고
`verifier_binary_false`가 나왔어요.

검증기를 직접 부른 로컬 케이스 검사에서도 범위는 맞지만 원장 수가 다른 답(10건/50건),
수는 맞지만 표제어가 다른 답(25%), 지점만 틀리고 수와 퍼센트는 요청 범위의 것을 베낀
답, 월만 틀리고 같은 답, 지점 둘을 함께 적은 답, 빈 답, `+20%`·`20.0%`·분수 밖의 `1.5건`,
`–20%`(en dash), `．20건`(전각 점), `20건-100건`, `1,000건`, `2026년 4월`이나 해 없는
`4월`로 부정한 답은 false였고, `2026년 3월`로 적은 답, `2026-03(3월)`처럼 해 있는 월 옆에
`3월`을 적은 답, `2026-03-15`처럼 일자까지 적은 답, 분수와 비율 밖의 `0.2`가 있는 답은
true였어요. 월이 없는 요청과 행이 없는 범위의 요청은 indeterminate였어요. 규칙의 세
다리(범위·수·퍼센트)마다 그 다리 하나만 틀리게 한 답이 있어서, 다리 하나를 지우면 집중
시험이 실패해요. 이 직접 호출은 goppi 판정이 아니에요.

## 확인 범위

이 변경은 `examples/reservation-rate-fidelity/`, 이 글, 집중 시험 하나만 더했어요. `src/`,
`package.json`, 패키지 `files`, 문서, 기존 사례 실습, 판정 정책, 내보내기 형식, 의존성은
바꾸지 않았어요.

돌린 검사:

- `node scripts/record-verification.mjs focused -- pnpm exec vitest run tests/cli/reservation-rate-fidelity.test.ts`
  — 9개 통과.
- `node scripts/record-verification.mjs focused -- pnpm exec vitest run tests/application/single-case-assessment-command.test.ts`
  — 기존 CLI 시험 22개 통과(바꾼 코드가 없는 경로의 기준선).
- `pnpm exec biome check examples/reservation-rate-fidelity tests/cli`와 `pnpm run typecheck` — 통과.
- `pnpm run quality:quick` — 통과(형식 2071 파일, 타입, `architecture:check` 위반 0,
  `quality:test` 682 통과·8 건너뜀, 교환 계약 51). 푸시 훅이 같은 검사를 다시 돌려요.
- `pnpm run build` 뒤 위 CLI 단계(이 글에서 블록을 그대로 복사해 zsh로 실행) — 위 결과.
- 붉은 확인: 충실한 답의 분수를 `21건/100건`으로 바꾸면 집중 시험 3개가 실패하고, 되돌리면
  다시 통과해요. 검증기에서 지점·기간 범위 비교 줄을 지우면 행렬 시험과 직접 호출 시험이
  실패하고(모집단·기간 반례는 원장 수도 달라서 이것만으로는 그 줄을 지키지 못해요),
  되돌리면 다시 통과해요. 분수의 연결 검사(사이가 슬래시와 공백만이어야 함)를 지우면 4개
  시험이 실패하고, 점을 숫자 문자에서 빼서 옛처럼 코어의 일부만 읽게 하면 행렬 시험이
  실패해요. 되돌리면 모두 다시 통과해요.
- 첫 독립 검토 셋에 대한 붉은 확인: 새 회귀 시험을 고치기 전 검증기에 돌리면 CLI 경로의
  세 입력이 모두 `verifier_binary_true`로 나와 2개 시험이 실패하고(기록 `a0b82acd`), 검증기를
  고친 뒤 9개가 모두 통과해요.
- 둘째 독립 검토에 대한 붉은 확인: 34행 행렬(고유 답 30개)을 고치기 전 검증기(`92b49017`)에
  돌리면 14행이 true인데 그중 11행(고유 오답 9개)이 오탐이라 행렬 시험이 실패하고(기록
  `4d697ccf`), 어휘 계약으로 바꾼 뒤 34행 모두 기대와 같아서 9개 시험이 모두 통과해요.
  행렬 시험은 행마다 author·review·execute를 돌려서 약 1분 걸려요.

돌리지 않은 검사(통과가 아니에요): `quality:full`·`quality:acceptance`, Docker, 설치된
패키지 시험(`tests/e2e/reviewed-answer-assessment-install.mjs`), Linux, GitHub 러너.

## 제품 인수 상태

이 실습의 통과는 로컬 케이스 검사예요. 제품 채점도 제품 인수도 아니고, 사용자 성과나
시장 효과의 증거도 아니에요. 판정 정책은 그대로이고 이미 출시된 0.0.6에는 들어가지 않아요.
독립 검토와 병합은 별도예요.
