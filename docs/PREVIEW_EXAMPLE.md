# 실제 합성 결과: 좋아졌는데 왜 확정이 아닌가?

현재 첫 사용 경로는 [native Quickstart](QUICKSTART.md)와 `goppi try --human`입니다. 아래 수치는 이전 Docker 경로의 보존된 관측 예시이며 native 시간이나 성능 주장으로 바꾸지 않습니다.

검증된 후보 tarball을 빈 npm 소비자 디렉터리에 설치하고 `better` 예제를 실제 Docker에서 실행한
보고서 예시다. **합성 동작 검증이며 실제 Pi 모델이나 고객 업무의 개선 근거가 아니다.**
당시의 Docker 첫 실행 흐름을 사용한 기록이다. 현재 기본 native 절차는 [첫 실행 안내](QUICKSTART.md)에 있다.

## 실제 출력에서 읽을 부분

`goppi report --run preview-1 --human`의 발췌다. 아래 값은 작성자가 정한 기대 출력이 아니라
완료된 실행의 보고서에서 가져왔다. 긴 digest·개별 stage 표는 여기서 생략했다.

```text
- Sealed cycle classification: **indeterminate**
- Lifecycle: `screened`
- Human review: **required**
- Merge authorized: **false**
- Revert authorized: **false**
- Primary pairs planned: 36; complete: 36; all-repeat complete pairs: 36; variant attempts: 72
- Missing units: 0 (baseline 0, candidate 0); endpoint failures: 0 (baseline 0, candidate 0)
- Cost: **not_measured** (0 provider units)
- Time: **not_measured**
- Reasons: claim_not_measured, stage_screened
- Paired: 36; missing: 0
- Docker-observed duration: 8267 ms
- Limitation: Synthetic conformance only; this is not model efficacy or customer ROI evidence.
- Limitation: Held-out confirmation evidence is disabled in this plan.
```

이 기록을 남긴 버전의 `goppi run show --run preview-1 --json`에서는 `observed_change: "better"`,
`classification: "indeterminate"`, `quality_exit_code: 2`가 확인됐다. 현재 버전은 같은 예제를
`classification: "improvement_observed"`, `quality_exit_code: 4`, `comparison_result: "better"`로
보여 준다. 봉인된 cycle 분류는 그대로 `indeterminate`다. 보고서의 confirmation readiness
세부 항목은 `confirmation_disabled`를 이유로 표시한다.

## 관측, 판정, 사람의 결정을 구분하기

| 질문 | 이 결과가 말하는 것 | 다음 행동 |
| --- | --- | --- |
| 후보가 더 잘했나? | 이 합성 실행에서는 후보 쪽 결과가 더 좋았다. 시나리오 자체가 그렇게 설계됐다. | 실제 Pi 하네스에서도 개선된다고 일반화하지 않는다. |
| 비교가 다 끝났나? | 36개 stage pair가 완성됐고 missing은 0이다. | 원래 고유 사례는 24개이며 explore를 여러 단계에서 사용한다. 36개 독립 과제로 세지 않는다. |
| 최종 판정을 확정할 수 있나? | 아니다. confirmation을 끈 계획이라 봉인된 cycle 분류는 indeterminate다. 실행 view는 이 결과를 `improvement_observed`(개선 관찰됨, 미확정)로 보여 준다. | 예제에서는 정상적인 끝이다. 결과를 좋게 만들려고 confirmation을 임의로 켜지 않는다. |
| 합쳐도 된다는 승인인가? | 아니다. human review가 필요하고 merge/revert authority는 false다. | 실제 변경에서는 출처·평가 조건·누락·변경 내용을 사람이 검토한다. |
| 비용과 시간을 모두 아나? | 아니다. 봉인된 근거의 비용·시간은 not_measured이고 별도 Docker 관측 시간이 있다. | 미측정을 0으로 바꾸거나 Docker 관측 합을 전체 소요 시간으로 읽지 않는다. |

`screened`는 검토할 근거가 있는 중간 상태다. `confirmed`나 자동 채택을 의미하지 않는다.
`goppi gate --run preview-1 --human`의 종료 코드 4는 이 예제에서 예상한 품질 판정이며,
패키지가 설치되지 않았다는 뜻이 아니다. 반대로 명령 종료 0도 후보 품질의 합격을 보장하지 않는다.

현재 후보의 `cycle`·`gate` 사람용 `Next:`와 JSON `next_action`은
`goppi report --run preview-1 --human`을 읽고 관찰된 개선을 사람이 검토하도록 안내한다. 확정이
아니며 병합 권한도 없다. 다른 평가 설계가 필요하면 새 입력과 계획을 봉인하고 새 alias로 실행한다.
이 안내가 신뢰된 confirmation 근거 입력 기능이나 최종 판정 승격을 약속하지는 않는다.

## 시간 측정의 범위

테스트 드라이버 전체와 `cycle` 명령의 wall time은 보고서의 Docker-observed duration과
서로 다른 측정이다. wall time은 pack/install/CLI 실행과 호스트 대기를 포함하고,
Docker-observed duration은 Docker 시도에서 관측한 부분만 나타낸다. 실행 환경과 준비된
자원에 따라 시간이 달라지므로 최초 다운로드 시간·느린 장비·사람의 승인 검토 시간을
예측하지 않는다. 예제의 시간 관측은 SLA가 아니다.
승인 템플릿은 이 테스트 안에서 합성 검증용으로 자동 작성했다. 따라서 측정값에 실제 사람의
승인 검토 시간은 포함되지 않으며, 신규 사용자의 사용성 검증을 수행했다는 뜻도 아니다.

## 실제 프로젝트로 옮기기 전에

이 결과에서 얻은 것은 “패키지 설치부터 보고서·재조회까지 연결된다”는 동작 근거다.
실제 도입 판단에는 자신의 대표성 있는 평가셋, 독립 verifier, 사전 기준, 분할·노출 검토,
모델 호출 예산과 사람이 검토한 변경이 필요하다. 예제의 수치 기준이나 합성 승인을 복사하지 않는다.

보고서의 전체 canonical JSON과 stage artifact는 로컬 실행 기록에서 확인한다. `.goppi` 전체,
키나 실제 모델 원문을 공개 이슈에 첨부하지 않는다. 위 예제는 민감한 데이터를 사용하지 않았다.

패키지에는 이 설명만 포함하며 로컬 실행 기록의 원본 저장 디렉터리는 포함하지 않는다.
각 실행의 tarball hash와 실행 시간은 해당 실행의 기록에서 확인한다.
