# 합성 보험금 심사 추천 shadow 예제

이 패킷은 실제 사람·보험계약·진료·지급 자료를 포함하지 않는다. 한 합성 청구에 대해 에이전트가 **사람 검토 추천**과 합성 출처를 남기는 경로만 시험한다. Goppi는 답안을 로컬 verifier로 평가하며 지급 승인·실행·고객 통지를 수행하지 않는다.

## 준비

- Node.js 24.x
- 현재 source checkout에서 빌드한 Goppi 또는 검토된 정확한 로컬 tarball
- 새 빈 로컬 프로젝트
- 이 디렉터리의 파일을 읽을 사람 검토자

아래 예제에서 `GOPPI_ROOT`, `SHADOW_PROJECT`를 절대경로로 바꾼다.

```sh
GOPPI_ROOT=/absolute/path/to/goppi
SHADOW_PROJECT=/absolute/path/to/new-empty-shadow-project
PACKET="$GOPPI_ROOT/examples/external-decision-shadow/insurance-claim"

mkdir "$SHADOW_PROJECT"
cd "$SHADOW_PROJECT"
node "$GOPPI_ROOT/dist/cli.mjs" init --target harness --human
mkdir -p cases/insurance-claim answers
cp "$PACKET/instruction.txt" cases/insurance-claim/instruction.txt
cp "$PACKET/private-expected.json" cases/insurance-claim/private-expected.json
cp "$PACKET/verifier.cjs" cases/insurance-claim/verifier.cjs
cp "$PACKET/known-pass.json" cases/insurance-claim/known-pass.json
cp "$PACKET/known-fail.json" cases/insurance-claim/known-fail.json
cp "$PACKET/final-answer.json" answers/insurance-claim-final.json
chmod 600 cases/insurance-claim/* answers/insurance-claim-final.json

node "$GOPPI_ROOT/dist/cli.mjs" assessment author \
  --assessment insurance-claim-shadow-pass \
  --instruction cases/insurance-claim/instruction.txt \
  --private-material cases/insurance-claim/private-expected.json \
  --verifier cases/insurance-claim/verifier.cjs \
  --control-pass cases/insurance-claim/known-pass.json \
  --control-fail cases/insurance-claim/known-fail.json \
  --answer answers/insurance-claim-final.json \
  --source-kind synthetic --source-reference insurance-claim-shadow-v1 \
  --family insurance-claim-recommendation --human
```

`author`는 모델이나 verifier를 시작하지 않는다. 반환된 경로를 사용해 **모델에게 보이지 않는 별도 로컬 터미널**에서 다음을 실행한다.

```sh
node "$GOPPI_ROOT/dist/cli.mjs" assessment review-material \
  --assessment insurance-claim-shadow-pass --include-private --human
```

instruction, private expected material, 두 control, verifier 전체, 최종 답안과 source claim을 직접 확인한다. 반환된 declaration template의 `reviewer_id`, `reviewed_at`과 모든 검토 선언을 실제 확인 내용으로 작성한다. 실제 데이터나 확인하지 않은 자료에 대해 자동으로 `true`를 채우지 않는다.

이 verifier는 합성 JSON의 정확한 구조만 비교하고 provider를 호출하지 않는다. 그러나 `goppi assessment` verifier 자체는 sandbox가 아니므로 일반 파일시스템·환경·네트워크 권한으로 실행된다. 실제 프로젝트에서는 별도로 검토하고 신뢰한 verifier만 사용한다.

```sh
node "$GOPPI_ROOT/dist/cli.mjs" assessment review \
  --assessment insurance-claim-shadow-pass \
  --declaration .goppi/authoring/offline-assessment-declaration-insurance-claim-shadow-pass.json \
  --human
node "$GOPPI_ROOT/dist/cli.mjs" assessment execute \
  --assessment insurance-claim-shadow-pass --human
node "$GOPPI_ROOT/dist/cli.mjs" assessment show \
  --assessment insurance-claim-shadow-pass --json
```

정상 fixture는 control 2개가 기대값과 맞고 subject가 `binary_true: 1`이어야 한다. `hostile-answer.json`은 출처를 비우고 에이전트가 지급 완료·권한을 주장하는 반례이며 같은 verifier에서 `binary_false: 1`이어야 한다.

## 8개 사례 H0/H1 합성 계약 리허설

[`cases/`](cases/) 아래 각 사례는 별도 `input.json`, `policy.json`, `oracle.json`, positive/negative control, `h0-answer.json`, `h1-answer.json`을 가진다. Oracle은 input·policy의 정확한 SHA-256을 결속한다. H0에는 OCR, EDI, 약관일, 금액, 중복, 권한, 누락 오류 7개를 심고 정상 대조 1개는 그대로 둔다. H1은 검토된 합성 expected answer와 일치한다.

다음 명령은 임시 프로젝트에서 현재 Goppi CLI의 `assessment author→review→execute→show`를 H0/H1 각각 8번, 총 16번 실행한다. 고정 fixture byte와 oracle 결속을 먼저 확인한 뒤에만 합성 declaration을 채운다.

```sh
node examples/external-decision-shadow/insurance-claim/rehearsal.mjs \
  --goppi /absolute/path/to/goppi/dist/cli.mjs
```

현재 고정 fixture의 기대 결과는 다음과 같다.

- H0 심은 오류 검출: `7 / 7`
- H0 정상 대조 오경보: `0 / 1` (`planned` 분모 `1`)
- H1 expected answer 일치: `8 / 8`
- 사람 검토 추가 효과: `not_measured`
- 운영 지급 효과와 ROI: `not_measured`
- 독립 검토 완료: `false`

이 수치는 **synthetic contract test only**다. Goppi가 고정된 JSON과 verifier 계약을 실행·저장·재조회했다는 뜻이며 보험 심사 정확도, 실제 사용자의 오류 발견, 사람 노동 절감, 지급 성과 또는 ROI를 뜻하지 않는다.

## 자동 합성 smoke

아래 smoke는 고정된 합성 fixture byte digest를 먼저 확인한 뒤 임시 프로젝트에서만 fixture declaration을 채운다. 실제 자료 검토나 사용자 승인 자동화로 재사용하면 안 된다.

```sh
node examples/external-decision-shadow/insurance-claim/smoke.mjs \
  --goppi /absolute/path/to/goppi/dist/cli.mjs
```

이 현재 경로는 로컬 평가 결과를 만들지만 새 reviewed assessment를 portable 교환으로 내보내지 않는다. eosa가 소비하는 operator-answer exchange는 historical v1 기록용이다. 현재 reviewed assessment→eosa 지원 경로가 생기기 전에는 내부 파일을 임의 변환하거나 historical 형식으로 가장하지 않는다.
