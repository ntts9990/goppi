# goppi 릴리스

`@ntts9990/goppi`를 npm에 게시하고 GitHub Release를 만드는 유지관리자를 위한 안내입니다.

[English](RELEASING.md) · **한국어**

릴리스는 공개 저장소에 주석 `v*` 태그를 push하면 시작됩니다. 그 push부터 Release 워크플로(`release.yml`)가
tarball 검증, npm 게시, GitHub Release 공개를 스스로 하며, 사람이 할 일은 `npm` 환경 승인 하나뿐입니다.
저장소 CI는 소스를 검증할 뿐입니다. 버전 문자열, 초록 체크, 시험이나 draft PR 준비에 대한 이전 승인은
태그 push를 승인하지 않습니다. 릴리스 태그 push는 외부 게시이므로 `latest` 채널 사용과 마찬가지로
명시적인 릴리스 권한이 필요합니다. 이 안내는 저장소 공개 범위나 보안 설정을 바꾸지 않습니다.

첫 공개 릴리스 `0.0.2`는 2026-12-10에 npm에 게시했습니다. 각 버전의 변경은
[CHANGELOG](../CHANGELOG.md)에 있습니다.

## 한눈에

```text
1. 개발 저장소                 커밋 G에 대해 릴리스 관문 초록; result.json이 G와
                               package.sha256을 적음
2. eosa 릴리스                 관문이 시험한 eosa 커밋에서 빌드한 wheel이 설치된 짝 검사를
                               통과; 그다음 그 커밋에 붙인 eosa 태그 v<version>, 같은 버전의
                               PyPI eosa와 eosa-core
3. 공개 저장소                 G의 스냅샷을 담은 커밋 P; P를 pack하면 package.sha256이 나옴
4. 태그 v<version> push        주석 태그, main이 포함한 P에; 메시지에 다음 두 줄이 있음
                               Tarball SHA-256: <package.sha256>
                               eosa commit: <eosa_pin.commit>
   나머지는 Release 워크플로가 합니다:
5. 검증 job                    태그를 읽고 그 줄 형식이 맞지 않거나 main이 그 커밋을 포함하지
                               않으면 멈춤; 교환 계약을 받아들인 커밋과 태그 메시지의 eosa
                               커밋 가운데 하나라도 eosa 태그에 없으면 멈춤; 한 번 pack해 그
                               SHA-256을 요구; 전체 관문, 인수 시험, 설치된 패키지로 tarball 확인
6. 계획 job                    npm과 GitHub Release를 읽음; 그 버전의 다른 바이트, 지워진
                               버전, 다른 tarball이 붙은 Release는 여기서 멈춤
   설치된 짝 확인              pack한 tarball과 PyPI의 eosa를 함께 설치; 이 릴리스의 모든 짝이
                               통과하지 않으면 승인을 묻지 않음
7. 환경 npm 승인               유일한 수동 단계
8. 게시 job                    tarball을 붙인 GitHub Release를 초안으로 준비; OIDC와
                               provenance로 npm publish, npm에 같은 바이트가 이미 있으면 건너뜀
9. 되읽기 job                  레지스트리 tarball의 SHA-256이 태그의 값과 같아야 함
10. GitHub Release             되읽기 job이 일치 확인 뒤에만 공개
11. 설치된 짝 다시 확인        npm이 이제 제공하는 tarball로 같은 짝을 확인
```

[릴리스 관문](release/RELEASE_GATE.ko.md)의 `package.sha256`이 게시해도 되는 유일한 바이트를
가리킵니다(유지관리자 결정(2026-12-10)). 소스 커밋들과 그 SHA-256은 시험한 바이트를 식별하고, 되읽은
해시가 같다는 것은 올린 바이트와 보관한 바이트가 같다는 것만 보입니다. 어느 쪽도 서명이나 게시자에 대한
독립 증명이 아닙니다. npm provenance는 릴리스 워크플로에서만 나옵니다.

워크플로는 하이픈이 있는 버전(프리릴리스)을 npm `next` 채널에 게시하고 그 GitHub Release를 latest가
아닌 프리릴리스로 표시합니다. 나머지 버전은 `latest`에 게시하고, 최신 GitHub Release가 이미 더 높은
버전이 아니면 최신 GitHub Release가 됩니다. 그래서 하이픈이 없는 버전의 태그를 push하기 전에 안정판
`latest` 권한이 필요합니다.
설치된 짝 검사는 `X.Y.Z` 형식의 버전만 받습니다. 그래서 그 검사가 프리릴리스를 지원하기 전까지 워크플로는
프리릴리스 태그를 거절합니다.

## 한 번만 하는 설정

| 설정 | 위치 | 값 |
| --- | --- | --- |
| npm Trusted Publisher | npmjs.com의 `@ntts9990/goppi` 패키지 설정 | Owner `ntts9990`, 저장소 `goppi`, 워크플로 `release.yml`, 환경 `npm`; **Allowed actions**에서 **Allow npm publish** 선택 |
| 환경 `npm` | 공개 저장소 설정, Environments | 필수 검토자: 게시마다 승인하는 유지관리자. **Deployment branches and tags**(필수): **Selected branches and tags**에 태그 규칙 `v*` 하나. **Protected branches only**는 태그를 하나도 허용하지 않아 모든 릴리스 실행을 거절하므로 고르지 않음 |
| `main` 브랜치 규칙 | 공개 저장소 설정, Rulesets | 필수 상태 체크 `Quality / Linux`, `Full / Linux`, `Packed runtime / macOS`(유지관리자 결정(2026-12-09)). 첫 CI 실행이 이 체크를 보고한 뒤 추가 |
| `v*` 태그 규칙 `release-tags-protect` | 공개 저장소 설정, Rulesets | 대상 `refs/tags/v*`; 갱신과 삭제 차단, 우회 대상 없음 |
| 비공개 취약점 신고 | 공개 저장소 보안 설정 | 켜고, 협업자가 아닌 계정에서 양식 확인 |

저장소에는 npm 토큰을 두지 않습니다. npm은 패키지에 등록한 `release.yml`에서 짧게 사는 OIDC 자격으로
온 게시만 받고, provenance를 자동으로 붙입니다. Trusted Publisher는 `npm stage publish`를 언제나 할 수
있지만, 이 워크플로가 실행하는 직접 `npm publish`에는 **Allow npm publish**가 필요합니다. 이것이 없으면
npm은 게시 job을 `403 Forbidden ... OIDC permission denied for this action`으로 거절하며, `0.0.2`
첫 게시 때 실제로 그랬습니다. `npm publish --dry-run`은 인증하지 않으므로 dry-run으로는 이 설정을 확인할
수 없습니다.

`npm` 환경의 검토자는 다시 실행한 job을 포함해 모든 게시 job을 승인합니다. dry-run은 이 환경을 쓰지
않습니다. 검증 job과 게시 job은 `main`이 포함하지 않는 커밋의 태그를 거절하지만, 이 검사는 태그 커밋
자신의 `release.yml`에서 돌고, `main` 밖의 커밋은 그 파일을 바꿀 수 있습니다. 경계는 환경입니다. `v*`
규칙이 어느 브랜치에서 시작한 실행도 npm에 닿지 못하게 하고, 검토자는 `main`이 포함한 커밋의 태그만
승인합니다([릴리스 단계](#릴리스-단계) 4단계). 태그 규칙은 push한 릴리스 태그를 옮기거나 지우지 못하게 하므로, 워크플로가 읽은 커밋과
메시지가 승인한 그대로 남습니다. `main` 규칙 때문에 PR은 head에서 Linux quick·full 관문과 macOS
packed-runtime 체크가 통과한 뒤에만 merge됩니다.

공개 npm 릴리스에는 저장소 쓰기 권한 없이 쓸 수 있는 비공개 보안 신고 경로가 필요합니다.
[보안 정책](../SECURITY.md)은 GitHub 비공개 취약점 신고를 안내하고 패키지에 들어 있으며, 두 README가
그 정책에 링크합니다. 유지관리자 권한만으로는 외부 사용자의 접근을 확인할 수 없고, 연락처를 묻는 공개
Issue는 비공개 신고 경로가 아닙니다.

### eosa와의 릴리스 순서

goppi와 짝 도구 eosa는 버전 번호를 함께 쓰고, goppi의 README, 고지문, 고정한 공통 증거 스키마 출처가
`github.com/ntts9990/eosa`에 링크합니다. 그래서 eosa가 먼저입니다. 같은 버전의 PyPI `eosa`와
`eosa-core`를 게시한 다음에만 goppi 공개 저장소와 npm `@ntts9990/goppi`를 공개합니다. eosa 태그보다 먼저
[빌드한 wheel로 짝을 확인합니다](#eosa를-게시하기-전에-짝-확인).

## 태그 메시지

릴리스 태그는 주석 태그(`git tag --annotate`)여야 합니다. 가벼운 태그에는 메시지가 없어 릴리스가
멈춥니다. `scripts/release-workflow.mjs`는 다음 형식으로 메시지를 읽습니다.

- 첫 줄은 GitHub Release 제목입니다. 예: `goppi 0.0.3`.
- 정확히 한 줄이 `Tarball SHA-256: ` 뒤에 릴리스 관문 `package.sha256`의 소문자 16진수 64자리가 오고,
  그 줄에는 다른 것이 없습니다.
- 정확히 한 줄이 `eosa commit: ` 뒤에 릴리스 관문 `eosa_pin.commit`의 소문자 16진수 40자리가 오고, 그 줄에는
  다른 것이 없습니다. 설치된 짝 확인은 그 eosa 커밋을 씁니다.
- 메시지 전체가 GitHub Release 본문입니다. 뒤에 붙은 PGP나 SSH 서명은 빠집니다.

```text
goppi 0.0.7

Package: @ntts9990/goppi 0.0.7 (ntts9990-goppi-0.0.7.tgz)
Tarball SHA-256: <합친 result.json의 package.sha256>

Verification:
- Release gate passed for the development commit.
- CI on this commit passed: Quality / Linux, Full / Linux, Packed runtime / macOS.

Companion release: eosa 0.0.7 and eosa-core 0.0.7 on PyPI.
eosa commit: <합친 result.json의 eosa_pin.commit>
```

eosa 커밋은 goppi 커밋의 어떤 파일에도 적을 수 없어서 태그 메시지에 적습니다. eosa 커밋이 goppi 커밋과
tarball SHA-256을 핀의 `release`에 기록하므로, goppi 커밋 뒤에만 만들 수 있기 때문입니다. 상대 커밋을
적는 쪽은 eosa뿐이고, 마지막에 만드는 태그가 둘을 모두 적습니다.

메시지에 두 줄 가운데 하나라도 없거나, 같은 줄이 둘 이상이거나, 그 줄처럼 시작하지만 형식이 다른 줄
(`Tarball SHA256:`, 대문자 16진수, `sha256:` 접두어, eosa 브랜치 이름, 남는 공백)이 있으면 검증 job은 무엇을
설치하거나 pack하기 전에 멈춥니다. `scripts/release-workflow.mjs`의 `RELEASE_PAIRS`에 그 버전의 설치된 짝
목록이 없어도 멈춥니다. 프리릴리스도 같습니다. 태그가 `package.json` 버전과 맞지 않거나, 체크아웃한 커밋을 가리키지 않거나,
`main`이 포함하지 않는 커밋을 가리켜도 멈춥니다. GitHub가 `main...<커밋>`을 비교해 `identical`이나
`behind`일 때만 통과합니다. 이어서 검증 job은 `EOSA_PIN.version`(`scripts/release-gate.mjs`)의 eosa 태그와
두 가지를 비교합니다.

- [교환 계약](EXCHANGE_CONTRACT.md)을 받아들인 eosa 커밋이 태그에 들어 있다.
- `eosa commit:` 줄의 eosa 커밋, 곧 릴리스 관문이 시험한 커밋이 태그에 들어 있다.

태그가 없거나, 두 커밋 가운데 하나라도 태그에 없거나, 태그를 읽지 못하면 멈춥니다. 태그에는 그 뒤의 커밋이
더 있어도 됩니다. 두 비교에서 각각 앞선 커밋 수가 `identical`이면 0개, `ahead`이면 1개 이상이어야
통과합니다. JavaScript가 안전하게 표현할 수 있는 정수만 받습니다. 실행 요약에 두 수가 나옵니다.
[릴리스 단계](#릴리스-단계) 2의 명령은 더 엄합니다. eosa 태그가 관문이 시험한 커밋에 붙어 있을 때만 goppi
태그를 push합니다.
`v0.0.6` 전의 태그에는 `eosa commit:` 줄이 없습니다.

## 첫 릴리스 직전 확인

최종 후보에서 아래를 확인하고 출력마다 릴리스 증거에 남깁니다. 리허설 저장소는 이 단계를 연습할 뿐이며,
그 커밋은 공개 저장소의 원천이 되지 않습니다.

### 단계별 실행 위치

릴리스는 두 저장소를 쓰며, 두 저장소의 커밋 SHA는 서로 다릅니다.

- **개발 저장소**에는 스냅샷 manifest가 있습니다. 릴리스 관문과 스냅샷 빌드는 거기서만, 커밋 G에서
  실행합니다. G는 관문 `result.json`의 `commit`입니다.
- **공개 저장소**는 G의 스냅샷으로 만든 루트 커밋 P에서 시작합니다. tarball 보관, 태그, GitHub Release,
  Release 워크플로, 되읽기 확인은 그 클론에서 합니다. 그 클론의 `origin`은 공개 저장소입니다.

스냅샷의 `tree_digest`(G에서 만든 빌드와 P에 대한 `check-commit`이 같음)와 tarball SHA-256(관문의
`package.sha256`이 P와 태그에서 만든 tarball과 같음)이 G와 P를 잇습니다. 아래 변수가 두 체크아웃에
이어지도록 릴리스 내내 셸 하나를 씁니다.

첫 공개 버전 `0.0.2`는 공개 저장소의 루트 커밋에서 릴리스했습니다. 이후 버전은 검증한 스냅샷 변경을
[`ntts9990/goppi`](https://github.com/ntts9990/goppi)의 검토받는 PR로 제출합니다. 반영 후 공개
`main`의 검토한 커밋이 P입니다. P에서 만든 tarball의 SHA-256이 관문의 `package.sha256`과 일치하면
최종 릴리스 결정에 P를 기록합니다. `check-commit`은 첫 루트 커밋을 검사할 때 씁니다.

### 후보 고정

개발 저장소에서 검토한 커밋의 깨끗한 체크아웃을 씁니다. pack 전에 manifest, changelog, support matrix,
quickstart, native evaluation 안내, 보안 정책이 의도한 버전에 합의해야 합니다.
더는 쓰지 못하는 계획, 정책, 기록, 명령은 그 버전의 변경 기록에 적으세요. 승인된 최종 노트 커밋에서
해당 미출시 변경을 버전 항목으로 옮기고 릴리스 날짜를 적습니다. 그 커밋에서 검증을 다시 한 뒤 pack합니다.

`.nvmrc`의 Node `26.15.1`과 pnpm `9.15.9`를 쓰고 다음 명령의 출력을 남깁니다.

```sh
fnm use
git status --short
git rev-parse HEAD
pnpm --version
pnpm exec node --version
npm dist-tag ls @ntts9990/goppi
```

`git status --short`는 비어 있어야 합니다. 고른 채널이 이미 있는지와 그 정확한 대상을 기록하고, 나중에
기억으로 짐작하지 않습니다.

### 릴리스 관문 확인

개발 저장소에서 잠근 의존성을 그대로 설치하고, 인수 시험 선택자 없이 전체 로컬 릴리스 후보 관문을
실행합니다.

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm run quality:acceptance
```

명령, 종료 상태, 시험 수, 건너뛴 검사를 기록합니다. 커밋이 기본 브랜치에 들어간 뒤 손으로 돌린 GitHub
인수 시험이 Linux 증거를 더할 수 있지만, 이 로컬 관문을 대신하지 않고 릴리스 산출물도 남기지 않습니다.

커밋은 [릴리스 관문](release/RELEASE_GATE.ko.md)이 그 커밋에 대해 초록일 때만 공개 후보가
됩니다(유지관리자 결정(2026-12-09)). 합친 `result.json`을 릴리스 증거와 함께 두고 위치를 기록합니다.
게시할 SHA-256은 그 `package.sha256`에서만 가져오고, 실패한 실행의 오류 메시지나 step summary에서
가져오지 않습니다. 관문은 후보를 검사할 뿐 아래 같은 바이트 tarball 단계를 대신하지 않습니다. 아래 명령은
SHA-256이 없는 결과를 거부하고, 이후 모든 비교는 빈 값을 거부하므로 실패한 단계가 일치로 통과할 수
없습니다.

```sh
GOPPI_RELEASE_GATE_RESULT=/absolute/path/to/merged/result.json
GOPPI_RELEASE_GATE_SHA256="$(node -p 'const sha256 = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).package?.sha256; if (!/^[0-9a-f]{64}$/.test(sha256 ?? "")) throw new Error(`${process.argv[1]} has no package.sha256`); sha256' "$GOPPI_RELEASE_GATE_RESULT")"
GOPPI_RELEASE_GATE_COMMIT="$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).commit' "$GOPPI_RELEASE_GATE_RESULT")"
GOPPI_RELEASE_EOSA_COMMIT="$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).eosa_pin.commit' "$GOPPI_RELEASE_GATE_RESULT")"
export GOPPI_RELEASE_GATE_RESULT GOPPI_RELEASE_GATE_SHA256 GOPPI_RELEASE_GATE_COMMIT GOPPI_RELEASE_EOSA_COMMIT
```

최종 관문 실행은 `--eosa-ref`로 eosa 커밋을 적고, 관문의 `eosa` 검사는 그 커밋이 이 tarball의 SHA-256을
고정하지 않으면 실패합니다. [eosa 고정값](release/RELEASE_GATE.ko.md#eosa-고정값)을 보세요.
관문은 [`ntts9990/eosa`](https://github.com/ntts9990/eosa)의 해당 소스 커밋에서 eosa를 설치합니다.

0.0.5부터 Eosa는 `release`에 후보 버전·개발 커밋·tarball SHA-256을 기록합니다.
최상위 fixture 해시는 옛 값을 유지해도 됩니다.
Goppi 관문 전에 Eosa 출시 핀을 갱신하고 커밋합니다.
관문 결과를 병합한 뒤 보존한 tarball로 Eosa 후보 검사를 실행합니다.
관문의 `result.json`에는 후보 커밋과 tarball SHA-256이 기록됩니다.
PyPI에는 eosa와 eosa-core의 이전 버전이 이미 공개되어 있습니다.

#### 호환성과 0.0.3의 형식

`0.0.x` 버전은 과거 버전과의 호환성을 유지하지 않습니다. [버전과 호환성](../README.ko.md#버전과-호환성)을 참고하세요.

eosa `0.0.3`은 입력 형식 식별자, 네 다이제스트 도메인 태그(`eosa.measurement_semantics.v1`,
`eosa.expected_case_inventory.v1`, `eosa.declared_claims.v3`, `eosa.regression_case.v1`),
canonical JSON 식별자 `eosa-canonical-json/v1`, 영수증 predicate URI `urn:eosa:contract:receipt.v1`을
바꾸고 goppi의 `pi_1_8_0` 실행기 프로필과 `native_pi_1_8_lifecycle.v1` 캡처 프로필에 맞췄습니다.
eosa `0.0.2`의 증거가 필요하면 원본에서 다시 만듭니다. 이전 입력이 거부되는지는 eosa의 동반 적합성
시험에서 확인합니다.

#### 후보의 동반 검증

버전 후보를 준비할 때 관문이 기대하는 eosa 버전과 두 Goppi README의 호환 표를 후보 버전으로 맞춥니다.
각 관문 실행에 같은 전체 eosa 커밋 SHA를 `--eosa-ref <commit>`으로 넘깁니다. 그 커밋의 eosa도 같은
버전이어야 합니다. 그 커밋의 `fixtures/conformance/goppi-execution-v2/pins.json`에 있는 `release`에는 후보
버전(`goppi_version`), 개발 커밋(`source_commit`), 후보 tarball의 정확한 SHA-256(`tarball_sha256`)이
있어야 합니다. `release`가 없으면 관문이 실패합니다. 최상위 `goppi_tarball_sha256`으로 대신하지 않습니다.
관문의 `eosa` 검사는 paired export 형식 v4, v1, v2에 대한 eosa의 답을 `eosa-check-v4.json`,
`eosa-audit-v1.json`, `eosa-audit-v2.json`에 씁니다. 이 파일들을 릴리스 근거와 함께 보관합니다.
파일 다섯 개의 답변 교환도 검증하고 같은 버전의 eosa로 공통 결과를 읽습니다.
역사적 UME-1 스키마 리소스는 자체 바이트 고정값을 유지합니다.

### eosa를 게시하기 전에 짝 확인

PyPI는 같은 버전 번호를 다시 받지 않습니다. 그래서 eosa 태그를 push하기 전에, 새 goppi나 새 eosa가 들어가는
짝을 모두 확인합니다. 새 eosa는 직접 빌드한 wheel을 씁니다. 이 절의 명령은 아무것도 게시하지 않습니다.

새 goppi와 이전 eosa의 짝도 지금 확인합니다. 이 짝이 나중에 실패하면 goppi tarball을 바꿔야 하는데, 이미
게시한 eosa에는 바꾸기 전 tarball의 SHA-256이 적혀 있습니다.

마지막 관문 실행이 끝나고 eosa PR을 병합한 뒤에 합니다. 그 PR은 병합 커밋으로 합칩니다. 스쿼시하거나
리베이스하면 관문이 시험한 커밋이 eosa `main`에 없어서 2단계가 멈춥니다. G에 있는 개발 저장소에서,
[릴리스 관문 확인](#릴리스-관문-확인)의 변수가 있는 셸을 씁니다.

wheel은 관문이 시험한 eosa 커밋에서 빌드하고, eosa 태그도 같은 커밋에 붙입니다. 그 커밋이
`GOPPI_RELEASE_EOSA_COMMIT`입니다. eosa `main`에 뒤의 커밋이 더 있어도 그 커밋에 태그를 붙일 수 있습니다.

컴퓨터에는 `.nvmrc`의 Node.js, Python 3.12 이상, `uv 0.13.13`이 필요합니다. Python과 uv를 준비하는 묶음은
[릴리스 단계](#릴리스-단계) 2에 있습니다. 그 묶음을 아래 묶음과 같은 셸에서 실행합니다.

1. 보관한 후보 tarball의 경로, goppi와 eosa가 함께 쓰는 버전, 이전 goppi 버전, 이전 eosa 버전을 정합니다.
   새 패키지와 짝이 되는 이전 버전은 `scripts/release-workflow.mjs`의 `RELEASE_PAIRS`에 있습니다.
   `0.0.7`에서는 둘 다 `0.0.6`입니다.

   ```sh
   GOPPI_PAIR_TARBALL=/absolute/path/to/ntts9990-goppi-0.0.7.tgz
   GOPPI_PAIR_VERSION=0.0.7
   GOPPI_PAIR_OLDER_GOPPI=0.0.6
   GOPPI_PAIR_OLDER_EOSA=0.0.6
   ```

2. 관문이 시험한 eosa 커밋에서 wheel을 빌드합니다. 마지막 명령은 빌드한 파일마다 SHA-256을 출력합니다. 이
   출력을 보관합니다. 명령은 빌드하기 전에 세 가지를 확인합니다. 하나라도 실패하면 wheel을 만들지 않습니다.

   - 그 커밋이 eosa `main`에 있습니다. 없으면 `stop: eosa main does not contain the gate eosa commit`을
     출력합니다. eosa PR의 브랜치가 지워졌으면 git이 그보다 먼저 `fatal: unable to read tree` 같은 오류로
     멈춥니다. 두 경우 모두 eosa `main`에 있는 커밋으로 릴리스 관문을 다시 실행하고, 그 결과의 값을 씁니다.
     `main`의 더 뒤 커밋을 릴리스하고 싶을 때도 같습니다.
   - 두 eosa 패키지의 버전이 `GOPPI_PAIR_VERSION`이고, 그 커밋의 `CHANGELOG.md`에 그 버전의 절이 있습니다.
     아니면 `pypi_release: CHANGELOG.md has no section for 0.0.7`처럼 `pypi_release:`로 시작하는 줄을
     출력합니다. eosa 릴리스는 태그를 push한 뒤에야 이것을 확인하고, 그때는 태그를 옮길 수 없습니다. eosa를
     PR로 고치고, 고친 커밋으로 릴리스 관문을 다시 실행합니다.
   - 그 커밋의 교환 계약 사본이 자기 `pins.json`과 맞고, G에 있는 goppi 계약의 파일·스키마·형식·예제를
     모두 담고 있습니다(`scripts/exchange-contract.mjs check-eosa-copy`). eosa 계약 버전이 올라도 goppi
     계약을 그대로 담고 있으면 통과하고, 지워졌거나 바뀌었거나 맞지 않으면 wheel을 만들기 전에 멈추며
     원인과 다음 행동을 출력합니다. 3단계의 `check-published-pair.mjs`와 eosa의 `publish.yml`도 게시 전에
     같은 포함 검사를 돌립니다. `GOPPI_RELEASE_GATE_COMMIT`이 비었거나 git이 읽지 못해도 wheel을 만들기
     전에 멈추므로 `GOPPI_RELEASE_GATE_COMMIT`을 고치거나 그 커밋을 가져온 뒤 다시 실행합니다.

   ```sh
   GOPPI_PAIR_DIR="$(mktemp -d)"
   GOPPI_PAIR_EOSA_WHEEL="$GOPPI_PAIR_DIR/dist/eosa-$GOPPI_PAIR_VERSION-py3-none-any.whl"
   GOPPI_PAIR_CORE_WHEEL="$GOPPI_PAIR_DIR/dist/eosa_core-$GOPPI_PAIR_VERSION-py3-none-any.whl"
   git clone --quiet https://github.com/ntts9990/eosa.git "$GOPPI_PAIR_DIR/eosa" &&
     git -C "$GOPPI_PAIR_DIR/eosa" checkout --quiet --detach "${GOPPI_RELEASE_EOSA_COMMIT:?Use the gate eosa commit}" &&
     { git -C "$GOPPI_PAIR_DIR/eosa" merge-base --is-ancestor HEAD origin/main || { echo "stop: eosa main does not contain the gate eosa commit" >&2; false; }; } &&
     python3 "$GOPPI_PAIR_DIR/eosa/scripts/pypi_release.py" check-tag --tag "v$GOPPI_PAIR_VERSION" &&
     node scripts/exchange-contract.mjs check-eosa-copy --commit "${GOPPI_RELEASE_GATE_COMMIT:?Use the gate commit}" --eosa "$GOPPI_PAIR_DIR/eosa" &&
     SOURCE_DATE_EPOCH="$(git -C "$GOPPI_PAIR_DIR/eosa" show -s --format=%ct HEAD)" uv build --directory "$GOPPI_PAIR_DIR/eosa" --all-packages --no-sources --out-dir "$GOPPI_PAIR_DIR/dist" &&
     python3 "$GOPPI_PAIR_DIR/eosa/scripts/pypi_release.py" hashes --dist "$GOPPI_PAIR_DIR/dist"
   ```

3. 짝을 이 순서로 확인합니다. 새 goppi와 새 eosa, npm의 이전 goppi와 새 eosa, 새 goppi와 PyPI의 이전 eosa,
   그리고 후보입니다. 명령은 `{"status":"passed"`로 시작하는 줄 네 개를 출력하고 종료 코드 0으로 끝나야
   합니다. 실패한 짝이 있으면 거기서 멈춥니다.

   ```sh
   node scripts/check-published-pair.mjs --goppi "$GOPPI_PAIR_VERSION" --eosa "$GOPPI_PAIR_VERSION" --eosa-ref "${GOPPI_RELEASE_EOSA_COMMIT:?Use the gate eosa commit}" --eosa-wheel "$GOPPI_PAIR_EOSA_WHEEL" --eosa-core-wheel "$GOPPI_PAIR_CORE_WHEEL" --goppi-tarball "$GOPPI_PAIR_TARBALL" --goppi-sha256 "${GOPPI_RELEASE_GATE_SHA256:?Use the gate SHA-256}" &&
     node scripts/check-published-pair.mjs --goppi "$GOPPI_PAIR_OLDER_GOPPI" --eosa "$GOPPI_PAIR_VERSION" --eosa-ref "${GOPPI_RELEASE_EOSA_COMMIT:?Use the gate eosa commit}" --eosa-wheel "$GOPPI_PAIR_EOSA_WHEEL" --eosa-core-wheel "$GOPPI_PAIR_CORE_WHEEL" &&
     node scripts/check-published-pair.mjs --goppi "$GOPPI_PAIR_VERSION" --eosa "$GOPPI_PAIR_OLDER_EOSA" --eosa-ref "${GOPPI_RELEASE_EOSA_COMMIT:?Use the gate eosa commit}" --goppi-tarball "$GOPPI_PAIR_TARBALL" --goppi-sha256 "${GOPPI_RELEASE_GATE_SHA256:?Use the gate SHA-256}" &&
     node scripts/check-published-pair.mjs --goppi "$GOPPI_PAIR_VERSION" --eosa "$GOPPI_PAIR_VERSION" --eosa-ref "${GOPPI_RELEASE_EOSA_COMMIT:?Use the gate eosa commit}" --eosa-wheel "$GOPPI_PAIR_EOSA_WHEEL" --eosa-core-wheel "$GOPPI_PAIR_CORE_WHEEL" --goppi-tarball "$GOPPI_PAIR_TARBALL" --goppi-sha256 "${GOPPI_RELEASE_GATE_SHA256:?Use the gate SHA-256}" --profile candidate --candidate-pins eosa-record
   ```

   명령이 멈추면 먼저 [확인하지 못한 짝](#확인하지-못한-짝)을 읽습니다. 거기에 해당하면 그 짝의 명령을 다시
   실행하고, 이어서 그 뒤의 명령도 실행합니다. 네 짝이 모두 통과할 때까지 eosa 태그를 push하지 않습니다.
   실패한 짝을 고치려고 eosa나 goppi를 바꾸면 릴리스 관문을 다시 실행하고 이 확인을 되풀이합니다.

4. eosa 태그를 push하면 eosa 릴리스가 시작됩니다. 따로 승인을 받은 뒤에 push합니다. 명령은
   [eosa 릴리스 절차](https://github.com/ntts9990/eosa/blob/main/RELEASING.ko.md#배포)의 "배포" 1번을 씁니다.
   거기서는 eosa PR을 병합한 커밋에 태그를 붙입니다. 그 커밋 자리에 `$GOPPI_RELEASE_EOSA_COMMIT`의 값을
   넣습니다. 관문이 병합 커밋을 시험했으면 두 커밋은 같습니다. 다르면 관문이 시험한 커밋에 태그를 붙입니다.
   eosa 안내는 병합 커밋의 검사를 기다립니다. push하기 전에, 태그를 붙이는 커밋의 검사가 통과했는지
   확인합니다.

   push한 뒤, 누군가 eosa 릴리스의 `pypi` 배포를 승인하기 전에 다음 확인을 실행합니다.
   `the eosa tag is on the gate eosa commit`이 나와야 합니다.

   ```sh
   test "$(git ls-remote https://github.com/ntts9990/eosa.git "refs/tags/v$GOPPI_PAIR_VERSION" "refs/tags/v$GOPPI_PAIR_VERSION^{}" | tail -n 1 | cut -f 1)" = "${GOPPI_RELEASE_EOSA_COMMIT:?Use the gate eosa commit}" &&
     echo "the eosa tag is on the gate eosa commit" ||
     { echo "stop: eosa tag v$GOPPI_PAIR_VERSION is not on the gate eosa commit, or it could not be read" >&2; false; }
   ```

   `stop:`으로 시작하는 줄이 나오면 `pypi` 배포를 승인하지 않습니다.

   - 네트워크 오류면 git이 `fatal:` 줄을 출력합니다. 확인을 다시 실행합니다.
   - `fatal:` 줄이 없고 GitHub에 그 태그가 없으면 태그를 push하지 않은 것입니다. push한 뒤 확인을 다시
     실행합니다.
   - 태그가 다른 커밋에 붙어 있으면 태그를 옮기지 않습니다. 그 태그의 커밋으로 릴리스 관문과 이 절을 다시
     합니다. 통과하면 그 결과의 값을 씁니다. 통과하지 못하면 eosa 릴리스 절차의 "배포가 실패했을 때"를
     따릅니다.

짝 확인은 wheel이 어느 커밋에서 왔는지 알지 못합니다. eosa 태그를 push하면, eosa 릴리스의 build job이
자기가 만든 파일의 SHA-256을 실행 요약에 출력합니다. 누군가 업로드를 승인하기 전입니다. 그 값을 2단계의
출력과 비교합니다. 같으면 eosa가 게시하는 파일을 확인한 것입니다. 다르면 이 확인은 그 파일에 적용되지
않습니다. 그 실행의 `pypi-distributions` artifact를 내려받아 `GOPPI_PAIR_EOSA_WHEEL`과
`GOPPI_PAIR_CORE_WHEEL`을 그 안의 두 wheel 경로로 바꾸고 3단계를 되풀이합니다. 바꾸지 않으면 3단계는 직접
빌드한 wheel을 다시 확인합니다.

eosa가 PyPI에 올라간 뒤에는 [릴리스 단계](#릴리스-단계) 2의 명령이 게시된 eosa로 이 릴리스의 모든 짝을 다시
확인하고, 이어서 goppi 태그를 push합니다. 이 확인은 그 단계를 대신하지 않습니다. `0.0.7`의
`0.0.5/0.0.6`처럼 두 쪽 다 이미 공개된 짝은 그 단계에서만 확인합니다.

### 이름과 짝 도구 릴리스 확인

공개 저장소를 만들기 전에 확인합니다.

- goppi의 README, 고지문, 스키마 출처가 링크하므로 `github.com/ntts9990/eosa`가 열리는지 확인합니다.
- PyPI에 goppi와 짝을 이루는 버전의 `eosa`와 `eosa-core`가 있고, 두 README가 이 goppi 버전을 그 eosa
  버전과 짝지어 적는지 확인합니다(릴리스 관문의 `docs` 검사).
- `github.com/ntts9990/eosa`에 그 eosa 버전의 태그 `v<version>`이 있는지 확인합니다. 검증 job이 이 태그를
  읽습니다.
- `scripts/release-workflow.mjs`의 `RELEASE_PAIRS`에 이 버전의 설치된 짝 목록이 있습니다. `0.0.7`에서는
  `0.0.7/0.0.7`, `0.0.6/0.0.7`, `0.0.7/0.0.6`, `0.0.5/0.0.6`과 세 패키지가 모두 같은 버전인 후보입니다.
  [릴리스 단계](#릴리스-단계) 2가 태그를 push하기 전에 이 짝을 확인하고, Release 워크플로가 npm 승인 전과
  게시 뒤에 다시 확인합니다. [설치된 짝 검사](release/RELEASE_GATE.ko.md#설치된-짝-검사)를 보세요.

### 공개 스냅샷 재구성과 첫 커밋 검사

공개 저장소는 관문의 커밋 G에서만 만듭니다.

1. 개발 저장소에서 `node scripts/public-snapshot.mjs build --commit "$GOPPI_RELEASE_GATE_COMMIT"
   --manifest <snapshot manifest> --out <dir>`로 스냅샷을 다시 만듭니다. findings가 0이어야 합니다. 내부 식별자나 비밀값
   표지, 제외한 자료에 대한 참조, 패키지나 워크플로 finding이 하나도 없어야 합니다. 커밋 SHA와 출력된
   `tree_digest`를 기록합니다.
2. 아무것도 설치하기 전에 그 트리로 공개 저장소의 첫 커밋을 만듭니다. `git init`, `git add --all
   --force`, 커밋 하나입니다. 트리의 `.gitignore`가 `.goppi/`를 무시하지만 트리에는 그런 디렉터리 아래
   추적되는 시험 fixture가 있어, 그냥 `git add`하면 빠지므로 `--force`를 씁니다. 이 커밋이 P입니다.
3. 개발 저장소에서 같은 `--commit`, `--manifest`와 `--tree <dir>`로 `node scripts/public-snapshot.mjs
   check-commit`을 실행합니다. findings가 0이어야 합니다. 경로, 모드, 파일 내용이 스냅샷 계획과 같은
   루트 커밋 하나를 요구합니다. 그 `files`와 `tree_digest`는 기록한 빌드와 같아야 합니다. 그 커밋만 공개
   저장소의 `main`에 push하고, 첫 CI 실행이 체크를 보고하면 [한 번만 하는 설정](#한-번만-하는-설정)의
   `main` 규칙을 둡니다.

### 릴리스 변수 설정

공개 저장소 클론에서 P를 체크아웃합니다. 이후 버전의 P는 공개 `main`의 검토한 커밋이므로
`git switch --detach <P>`를 실행하고 아래의 루트 커밋 확인과 `check-commit`은 건너뜁니다. 첫 버전의 P는
루트 커밋이었으므로, 그리로 옮기고 HEAD에 부모가 없는지 확인합니다.

```sh
git fetch origin
git switch --detach "$(git rev-list --max-parents=0 origin/main)"
test "$(git rev-list --max-parents=0 HEAD)" = "$(git rev-parse HEAD)"
```

이어서 개발 저장소에서 `node scripts/public-snapshot.mjs check-commit --commit
"$GOPPI_RELEASE_GATE_COMMIT" --manifest <snapshot manifest> --tree <public clone>`을 실행합니다.
findings가 0이고 기록한 `tree_digest`가 나와야 하며, 이것이 이 HEAD가 G의 스냅샷이라는 증거입니다.
다시 공개 클론에서 릴리스용 변수를 정합니다.

```sh
GOPPI_RELEASE_VERSION="$(node -p "JSON.parse(require('node:fs').readFileSync('package.json', 'utf8')).version")"
GOPPI_RELEASE_COMMIT="$(git rev-parse HEAD)"
GOPPI_RELEASE_TAG="v${GOPPI_RELEASE_VERSION}"
GOPPI_RELEASE_EVIDENCE_DIR="$PWD/qa-evidence/release-${GOPPI_RELEASE_VERSION}"
case "$GOPPI_RELEASE_VERSION" in
  *-*) GOPPI_RELEASE_CHANNEL=next; GOPPI_RELEASE_PRERELEASE=1 ;;
  *)
    if test "${GOPPI_STABLE_LATEST_AUTHORIZED:-}" != 1; then
      echo "stable latest release authority is required" >&2
      exit 1
    fi
    GOPPI_RELEASE_CHANNEL=latest
    GOPPI_RELEASE_PRERELEASE=0
    ;;
esac
if ! GOPPI_PREVIOUS_CHANNEL_VERSION="$(npm view @ntts9990/goppi "dist-tags.${GOPPI_RELEASE_CHANNEL}")"; then
  echo "could not read the existing npm release channel" >&2
  exit 1
fi
if test -n "$GOPPI_PREVIOUS_CHANNEL_VERSION"; then
  GOPPI_RELEASE_CHANNEL_PREEXISTED=1
else
  GOPPI_RELEASE_CHANNEL_PREEXISTED=0
fi
export GOPPI_RELEASE_VERSION GOPPI_RELEASE_COMMIT GOPPI_RELEASE_TAG GOPPI_RELEASE_EVIDENCE_DIR
export GOPPI_RELEASE_CHANNEL GOPPI_RELEASE_PRERELEASE
export GOPPI_PREVIOUS_CHANNEL_VERSION GOPPI_RELEASE_CHANNEL_PREEXISTED
```

`GOPPI_RELEASE_COMMIT`는 G가 아니라 P입니다. 안정판 릴리스일 때만, 별도 승인을 받은 뒤 이 블록을
실행하기 전에 `GOPPI_STABLE_LATEST_AUTHORIZED=1`을 설정합니다. 알파나 다른 프리릴리스가 `latest`를
쓰게 하려고 이 값을 설정하지 않습니다.

### tarball 하나를 보관하고 검증

P에 있는 공개 클론에서 `pnpm install --frozen-lockfile --ignore-scripts` 뒤 한 번 pack해 관문의
SHA-256과 비교합니다. 일치하면 P가 관문이 G에 대해 통과시킨 바이트를 만든다는 뜻입니다. 증거 디렉터리는
아직 없어야 합니다. 깨끗한 체크아웃을 릴리스 관문과 릴리스 워크플로가 실행하는
`scripts/pack-release.mjs`로 한 번 pack하고, 그 SHA-256이 관문의 값이 아니면 멈춥니다. 비교와 preview
실행은 한 `&&` 명령이므로 `set -e`가 없는 셸에서도 비교가 실패하면 멈춥니다. preview 실행은 그
tarball을 preview 소비자에 설치하고 native 첫 사용 흐름을 돌린 뒤, 시험한 바이트를 그대로 보관합니다.

```sh
test -z "$(git status --porcelain --untracked-files=all)"
GOPPI_RELEASE_PACK_DIR="$(mktemp -d)"
GOPPI_RELEASE_PACKED="$(node scripts/pack-release.mjs --pack-destination "$GOPPI_RELEASE_PACK_DIR")"
GOPPI_RELEASE_PACKAGE="$(node -p 'JSON.parse(process.argv[1]).name' "$GOPPI_RELEASE_PACKED")"
node -e 'const actual = JSON.parse(process.argv[1]).sha256; const expected = process.env.GOPPI_RELEASE_GATE_SHA256 ?? ""; if (!/^[0-9a-f]{64}$/.test(expected)) throw new Error("GOPPI_RELEASE_GATE_SHA256 is empty or not a SHA-256"); if (actual !== expected) throw new Error(`packed SHA-256 ${actual} does not match the release gate SHA-256 ${expected}`)' "$GOPPI_RELEASE_PACKED" &&
  GOPPI_ACCEPTANCE_TARBALL="$GOPPI_RELEASE_PACK_DIR/$GOPPI_RELEASE_PACKAGE" GOPPI_ACCEPTANCE_TARBALL_SHA256="$GOPPI_RELEASE_GATE_SHA256" GOPPI_PREVIEW_EVIDENCE_DIR="$GOPPI_RELEASE_EVIDENCE_DIR" pnpm run test:e2e:preview
GOPPI_RELEASE_TARBALL="$GOPPI_RELEASE_EVIDENCE_DIR/$GOPPI_RELEASE_PACKAGE"
export GOPPI_RELEASE_PACKAGE GOPPI_RELEASE_TARBALL
test -f "$GOPPI_RELEASE_TARBALL"
```

보관한 바이트가 여전히 `summary.json`, 릴리스 관문의 결과와 맞는지 확인합니다.

```sh
node --input-type=module -e 'import { createHash } from "node:crypto"; import { readFile } from "node:fs/promises"; const dir = process.env.GOPPI_RELEASE_EVIDENCE_DIR; const summary = JSON.parse(await readFile(`${dir}/summary.json`, "utf8")); const bytes = await readFile(`${dir}/${summary.package}`); const actual = createHash("sha256").update(bytes).digest("hex"); if (actual !== summary.package_sha256) throw new Error(`tarball SHA-256 mismatch: ${actual}`); if (actual !== process.env.GOPPI_RELEASE_GATE_SHA256) throw new Error(`tarball SHA-256 ${actual} does not match the release gate SHA-256 ${process.env.GOPPI_RELEASE_GATE_SHA256}`); console.log(`${summary.package} ${actual}`)'
```

일반 `quality:acceptance`는 `GOPPI_ACCEPTANCE_TARBALL`을 일부러 거부합니다. 모든 단계가 같은 바이트를
읽도록, 패키지 소비자 단계를 보관한 후보에 직접 실행합니다.

```sh
export GOPPI_ACCEPTANCE_TARBALL_SHA256="$GOPPI_RELEASE_GATE_SHA256"
GOPPI_ACCEPTANCE_TARBALL="$GOPPI_RELEASE_TARBALL" pnpm run test:e2e:preview
GOPPI_ACCEPTANCE_TARBALL="$GOPPI_RELEASE_TARBALL" pnpm run test:e2e:native
GOPPI_ACCEPTANCE_TARBALL="$GOPPI_RELEASE_TARBALL" pnpm run test:e2e:pi-install
GOPPI_ACCEPTANCE_TARBALL="$GOPPI_RELEASE_TARBALL" pnpm run test:e2e:aa-install
GOPPI_ACCEPTANCE_TARBALL="$GOPPI_RELEASE_TARBALL" pnpm run test:e2e:answers
GOPPI_ACCEPTANCE_TARBALL="$GOPPI_RELEASE_TARBALL" pnpm run test:e2e:pi-host
npm publish "$GOPPI_RELEASE_TARBALL" --access public --tag "$GOPPI_RELEASE_CHANNEL" --dry-run
unset GOPPI_ACCEPTANCE_TARBALL_SHA256
```

tarball 직접 검사는 체크아웃 전체 관문을 보탤 뿐입니다. `summary.json`, `report.md`, tarball, 그
SHA-256, 릴리스 관문의 `result.json`, 두 소스 커밋, 새로 낸 모든 결과를 함께 보존합니다. 다시 pack해서
다른 바이트로 바꾸지 않습니다. 보관한 tarball에 보안 정책이 들어 있는지 확인합니다.

최신 Codex와 Claude Code 클라이언트가 이미 설치된 기계에서는, 격리된 임시 클라이언트 설정으로 다시
빌드한 로컬 서버를 확인하고 보고서를 보관할 수 있습니다(선택).

```sh
pnpm run test:e2e:agent-clients --bin "$PWD/dist/cli.mjs" --project "$PWD" --report "$GOPPI_RELEASE_EVIDENCE_DIR/agent-clients.json"
```

이 점검은 일반 관문 밖에 있습니다. 기여자와 CI 러너에는 두 클라이언트가 필요 없습니다. 종료 코드 2는
클라이언트 실행 파일이 없다는 뜻이며 통과가 아니라 호환성 공백으로 기록합니다. 성공한 보고서는 그 정확한
클라이언트 버전에 대해 기록한 연결과 발견 범위만 보입니다. 모델 턴을 시작하지 않으므로 모델이 이끄는 호출,
평가 대상 러너 지원, 제공자 동작, 모든 클라이언트 버전과의 호환성을 보이지 않습니다.

### 공개 커밋에서 패키지 확인

그 공개 커밋에서 패키지를 빌드해 확인합니다.

- [검토한 단일 사례 평가](OPERATOR_ANSWER_ASSESSMENT.md)를 끝내고, `--source-salt-output`을 넣은
  `goppi assessment export`로 그
  [다섯 파일 묶음](OPERATOR_ANSWER_EXCHANGE_PROFILE.md#reviewed-insurance-claim-shadow-exchange)을
  내보냅니다. `goppi assessment verify-exchange`로 `--input`만 주어 한 번, `--source`와
  `--source-salt`도 주어 한 번 검증합니다. 전체 명령 순서는 [예시](OPERATOR_ANSWER_EXCHANGE_PROFILE.md#example)에
  있습니다. 짝 도구가 같은 결과를 읽는지 확인합니다.
- `goppi evalset export-assessment`는 과거 operator-answer 기록 전용이며, 새로 만든 평가는
  `ASSESSMENT_EXPORT_UNSUPPORTED`(exit 3)로 거부합니다. 과거 프로필은 대신 fixture로 확인합니다.
  `fixtures/conformance/operator-answer-exchange`에서 다섯 구성원 `assessment.json`,
  `evidence-result.json`, `schema.json`, `ume1-schema.json`, `manifest.json`을 새 절대 경로 폴더에
  복사하고 `goppi evalset verify-assessment-exchange --input <그 폴더>`를 실행합니다.

### 최종 릴리스 결정 기록

최종 검토와 main 재지정이나 릴리스 노트 수정이 끝나면, 그 결과 커밋과 시험한 tarball 하나를
고정합니다. 관문의 커밋 G, 공개 커밋 P, 스냅샷 `tree_digest`, tarball SHA-256, npm 채널, 확인한 보안
경로, 의도한 외부 작업(태그 push, GitHub Release, npm 게시) 각각에 대한 최종 릴리스 결정을 기록합니다.
시험이나 draft PR 준비에 대한 이전 승인은 이 쓰기를 승인하지 않습니다. 아래 게시와 되돌리기 명령은 외부
서비스를 바꾸므로 문서 변경 검증에 일부러 넣지 않습니다.

## 릴리스 단계

1~2단계는 위에서 정한 변수로, P에 있는 공개 클론에서 실행합니다. 나머지는 워크플로가 합니다.

1. 릴리스 결정이 G, P, 이 tarball SHA-256을 적고 있는지, 같은 버전의 eosa가 PyPI에 있고 그 태그가
   GitHub에 있는지, `origin`이 공개 저장소인지(`git remote get-url origin`) 확인합니다. 공개 저장소에서 `main`을 직접 가져와
   검증한 P가 그 브랜치에 있는지 확인합니다.

   ```sh
   GOPPI_RELEASE_PUBLIC_REMOTE=https://github.com/ntts9990/goppi.git
   : "${GOPPI_RELEASE_COMMIT:?Set the verified public commit SHA}"
   if ! git fetch --no-tags "$GOPPI_RELEASE_PUBLIC_REMOTE" refs/heads/main ||
     ! test "$(git rev-parse HEAD)" = "$GOPPI_RELEASE_COMMIT" ||
     ! git merge-base --is-ancestor "$GOPPI_RELEASE_COMMIT" FETCH_HEAD; then
     echo "the verified commit must be checked out and reachable from public main" >&2
     exit 1
   fi
   ```

2. 보관한 tarball과 관문의 eosa 커밋으로 설치된 짝을 확인하고 태그를 push합니다. push한 태그는 옮길 수
   없으므로 명령 하나가 두 일을 이어서 합니다. 컴퓨터의 `PATH`에 다음 도구가 있어야 합니다. 워크플로는 이
   도구를 스스로 설치합니다.

   - `python3` 3.12 이상. macOS에 들어 있는 `python3`은 더 옛 버전입니다.
   - 그 `python3`의 pip 23.3 이상. 이 검사는 `pip install --dry-run`을 쓰고, 더 옛 pip은 철회된 버전을
     알려 주지 않습니다.
   - 워크플로가 설치하는 것과 같은 버전인 `uv 0.13.13`. uv가 없으면 후보 짝이 `UV_UNAVAILABLE`로 멈춥니다.

   다음 묶음은 이 도구를 임시 폴더에 준비하고, 컴퓨터의 Python은 바꾸지 않습니다. 컴퓨터에 uv가 먼저
   있어야 합니다. 이 묶음을 실행할 수 있으면 어느 버전이든 됩니다. Node.js는 바뀌지 않으므로 `.nvmrc`의
   버전을 직접 설치합니다. 마지막으로 출력하는 줄이 `uv 0.13.13`으로 시작해야 합니다. 도구는 이 묶음을
   실행한 셸에서만 준비되므로, 뒤의 명령도 같은 셸에서 실행합니다.

   ```sh
   GOPPI_RELEASE_TOOLS="$(mktemp -d)/tools"
   uv venv --seed --python 3.13 "$GOPPI_RELEASE_TOOLS" &&
     . "$GOPPI_RELEASE_TOOLS/bin/activate" &&
     python3 -m pip install uv==0.13.13 && hash -r &&
     python3 --version && python3 -m pip --version && uv --version
   ```

   관문의 SHA-256과 eosa 커밋을 넣은 [태그 메시지](#태그-메시지)를 파일로 쓰고 그 경로를
   `GOPPI_RELEASE_TAG_MESSAGE`에 설정합니다. 이어서 아래 명령을 실행합니다. 다음 일을 차례로 하고, 실패한
   곳에서 멈춥니다.

   - eosa 태그가 관문이 시험한 커밋에 붙어 있는지 확인합니다. 아니면 `stop: eosa tag`로 시작하는 줄을
     출력하고, 태그를 만들지 않고 아무것도 push하지 않습니다. 네트워크 오류면 git이 `fatal:` 줄을
     출력합니다. 명령을 다시 실행합니다. `fatal:` 줄이 없고 GitHub에 eosa 태그가 없으면 push하지 않은
     것입니다. push한 뒤 명령을 다시 실행합니다. 태그가 다른 커밋에 붙어 있으면 eosa 태그를 옮기지 않습니다.
     eosa 태그의 커밋으로 릴리스 관문을 다시 실행합니다. 통과하면 그 결과로 변수를 다시 정하고, 그 값으로
     태그 메시지를 씁니다. 통과하지 못하면 정정은 eosa와 함께 새 버전으로 합니다.
   - 교환 계약을 받아들인 커밋과 관문이 시험한 eosa 커밋이 eosa 태그에 둘 다 들어 있는지 확인합니다. 검증
     job도 같은 검사를 합니다. 실패하면 태그를 만들지 않고 아무것도 push하지 않습니다.
   - 이 릴리스의 설치된 짝을 모두 확인하고 짝마다 한 줄을 출력합니다. 모든 줄이 `"status":"passed"`여야
     합니다. 하나라도 아니면 태그를 만들지 않고 아무것도 push하지 않습니다. 그때는 먼저
     [확인하지 못한 짝](#확인하지-못한-짝)을 읽습니다.
   - P에 주석 태그를 만들어 워크플로의 읽기 스크립트로 확인합니다.
   - 스크립트가 `GOPPI_RELEASE_GATE_SHA256`과 `GOPPI_RELEASE_EOSA_COMMIT`을 확인하면 그 태그를 공개 원격에
     push합니다.

   ```sh
   { test "$(git ls-remote https://github.com/ntts9990/eosa.git "refs/tags/$GOPPI_RELEASE_TAG" "refs/tags/$GOPPI_RELEASE_TAG^{}" | tail -n 1 | cut -f 1)" = "${GOPPI_RELEASE_EOSA_COMMIT:?Use the gate eosa commit}" || { echo "stop: eosa tag $GOPPI_RELEASE_TAG is not on the gate eosa commit, or it could not be read" >&2; false; }; } &&
     node scripts/release-workflow.mjs eosa-tag --eosa-commit "${GOPPI_RELEASE_EOSA_COMMIT:?Use the gate eosa commit}" &&
     node scripts/check-published-pair.mjs release --tag "$GOPPI_RELEASE_TAG" --eosa-ref "${GOPPI_RELEASE_EOSA_COMMIT:?Use the gate eosa commit}" --goppi-sha256 "${GOPPI_RELEASE_GATE_SHA256:?Use the gate SHA-256}" --goppi-tarball "$GOPPI_RELEASE_TARBALL" &&
     git tag --annotate --file "$GOPPI_RELEASE_TAG_MESSAGE" "$GOPPI_RELEASE_TAG" "$GOPPI_RELEASE_COMMIT" &&
     GOPPI_RELEASE_TAG_RESULT="$(GITHUB_REPOSITORY=ntts9990/goppi node scripts/release-workflow.mjs tag --tag "$GOPPI_RELEASE_TAG" --notes "$(mktemp)")" &&
     { printf '%s\n' "$GOPPI_RELEASE_TAG_RESULT" | grep -F "\"sha256\":\"${GOPPI_RELEASE_GATE_SHA256:?Use the gate SHA-256}\"" &&
       printf '%s\n' "$GOPPI_RELEASE_TAG_RESULT" | grep -F "\"eosa_commit\":\"${GOPPI_RELEASE_EOSA_COMMIT:?Use the gate eosa commit}\"" ||
       { echo "stop: the tag message does not have the gate SHA-256 and the gate eosa commit" >&2; false; }; } &&
     git push "$GOPPI_RELEASE_PUBLIC_REMOTE" "refs/tags/$GOPPI_RELEASE_TAG"
   ```

   끝까지 통과하면 git이 `[new tag]`가 든 줄을 출력합니다. 태그를 만든 뒤에 멈추면 태그가 이 컴퓨터에
   남습니다. `git tag -d "$GOPPI_RELEASE_TAG"`로 지우기 전에는 다시 실행한 명령이
   `fatal: tag 'v0.0.7' already exists`로 멈춥니다.

   - `stop: the tag message does not have the gate SHA-256 and the gate eosa commit`: 아무것도 push하지
     않았습니다. 태그 메시지를 고치고, 이 컴퓨터의 태그를 지운 뒤 명령을 다시 실행합니다.
   - push가 실패함: 먼저 태그가 올라갔는지
     `git ls-remote "$GOPPI_RELEASE_PUBLIC_REMOTE" "refs/tags/$GOPPI_RELEASE_TAG"`로 봅니다. 태그를
     출력하면 그 SHA를 `git rev-parse "refs/tags/$GOPPI_RELEASE_TAG"`의 출력과 비교합니다. 같으면 이미
     올라간 것이니 3단계로 갑니다. 다르면 원격에 같은 이름의 다른 태그가 있는 것입니다. 계속하지 않고, 그
     태그를 옮기지 않고, 누가 올렸는지 확인합니다. git이 `fatal:` 줄을 출력하면 GitHub를 읽지 못한 것이니
     다시 봅니다. 아무것도 출력하지 않을 때만 이 컴퓨터의 태그를 지우고 명령을 다시 실행합니다.

3. push가 태그 커밋의 `release.yml`로 **Release**를 시작하므로, P에 이 워크플로가 있어야 합니다.
   `gh run list --workflow release.yml --limit 1`이 보여 주는 실행을 `gh run watch`로 따라갑니다.
   **Verify release tarball**은 태그를 읽어 [태그 메시지](#태그-메시지)의 문제가 있으면 멈춥니다. eosa
   태그와의 두 비교도 여기에 들어갑니다. `.nvmrc`의 정확한 Node 버전을 요구하며, 깨끗한 체크아웃에서
   `scripts/pack-release.mjs`로 tarball 하나를 만들어 SHA-256이 태그의 값과 다르면 실패합니다. 이어서 전체 관문과 인수 시험 단계를 돌리고,
   tarball을 설치된 패키지로 확인한 뒤 `npm-package` 산출물로 30일 보관합니다. `0.0.2`에서 이 job은
   81분 걸렸습니다.

   이어서 **Plan npm and the GitHub Release**가 누구에게 승인을 묻기 전에 몇 분 안에 읽기 전용
   토큰으로 돕니다. npm에서 그 버전이 지워졌거나, 바이트가 다르거나, 버전은 있는데 tarball 주소
   (`dist.tarball`)가 없으면 멈춥니다. 그 태그의 공개된 GitHub Release에 다른 tarball이 붙어 있어도
   멈춥니다. 게시 job이 게시할 경우에는
   `npm publish --dry-run`을 실행합니다. 이 토큰으로는 초안 Release가 보이지 않으므로 초안은 게시 job이
   npm 전에 확인합니다.

   **Check installed pairs before npm**은 계획 job과 나란히 읽기 권한으로 돕니다. `RELEASE_PAIRS`의 짝마다
   pack한 tarball(이전 goppi 버전은 npm에서 받음)과 PyPI의 eosa를 함께 설치합니다. 게시 job이 이 job을
   기다리므로, 실패한 짝이 있으면 승인을 묻지 않고 npm에도 아무것도 올라가지 않습니다.

   실행 요약은 태그를 push한 유지관리자가 게시를 승인할 유지관리자에게 넘기는 정보입니다. 맨 위에
   저장소, 태그, 커밋, 태그 메시지의 기대 tarball SHA-256과 eosa 커밋, 실행 링크가 있고, 이어서 결과마다 한 줄이
   있습니다. pack한 SHA-256, 계획, 설치된 짝마다의 결과, npm 게시 또는 건너뜀, 레지스트리 되읽기, GitHub Release 링크입니다. 실패한
   job은 이유, 멈춘 단계, `gh run rerun <run-id> --failed` 명령을 덧붙입니다.
4. 유지관리자가 `npm` 배포를 승인합니다(유지관리자 결정(2026-12-10)). 이 실행에서 유일한 수동
   단계입니다. 검증 job은 태그가 적은 SHA-256일 때만 통과했고, 실행 요약에 pack한 SHA-256이 나옵니다.
   push한 태그가 P를 가리키고 `main`이 P를 포함할 때, 곧 다음 명령이 `identical`이나 `behind`를
   출력할 때 승인합니다.

   ```sh
   test "$(git ls-remote "$GOPPI_RELEASE_PUBLIC_REMOTE" "refs/tags/$GOPPI_RELEASE_TAG^{}" | cut -f 1)" = "$GOPPI_RELEASE_COMMIT" && gh api "repos/ntts9990/goppi/compare/main...$GOPPI_RELEASE_COMMIT" --jq .status
   ```

5. 승인 뒤 **Submit npm publication**이 실행됩니다.
   - 태그를 다시 읽어 산출물의 SHA-256이 태그 메시지의 값과 같은지, tarball 자신의
     `package.json` 버전이 태그와 맞는지 확인합니다.
   - npm 전에 GitHub Release를 초안으로 준비합니다. 없으면 태그에서 tarball을 붙이고 태그 메시지
     첫 줄을 제목, 메시지 전체를 노트로 해서 초안을 만듭니다. 초안을 포함해 이미 있으면 붙은 tarball을
     내려받아 같은 SHA-256인지 확인하고, tarball이 없으면 올립니다. 다른 tarball이 붙은 Release는
     npm 전에 여기서 job을 멈춥니다.
   - npm 11.5.1 이상을 요구합니다.
   - npm에서 그 버전을 읽습니다. npm에 없으면 짧게 사는 OIDC 자격으로 [한눈에](#한눈에)의 채널에
     `npm publish --access public`을 실행합니다. 같은 실행의 이전 시도로 npm에 같은 바이트가 이미 있으면
     게시를 건너뜁니다. 바이트가 다르거나 버전은 있는데 tarball 주소가 없으면 멈춥니다.
6. 게시가 성공하면 **Verify npm and publish GitHub Release**가 실행됩니다. 이 job은 레지스트리
   tarball을 받을 때까지 최대 20분 기다립니다. 503 응답이 오거나 연결이 끊기거나 답이 깨지면 다시 읽습니다.
   버전은 있는데 tarball 주소가 없어도 다시 읽습니다. SHA-256은 태그의 값과 같아야 하고, 다른 바이트면
   job이 바로 멈춥니다. 버전이 없거나
   해시가 다르거나 npm을 읽지 못하면 Release는 초안으로 남습니다. 이 job을 다시 실행해도 `npm publish`는 실행하지 않습니다.
   - 해시가 같으면 Release의 tarball을 다시 확인하고 Release를 공개합니다. 프리릴리스가 아니고 최신 GitHub
     Release가 이미 더 높은 버전이 아니면 latest로 표시합니다.
   - 상태가 `uploaded`인 첨부는 10초 간격으로 최대 세 번 내려받아 확인합니다. SHA-256이 태그의 값과
     같아야 하고, GitHub가 digest를 보여 주면 그것도 같아야 합니다. GitHub 문서가 끝나지 않은 업로드로
     적는 상태(`open`, `starter`)의 tarball을 지우고 다시 올리는 것은 초안 Release에서만, 그리고 지우기
     직전에 다시 읽은 Release가 여전히 `draft`를 `true`로 보고할 때만 합니다. 업로드가 끝난 첨부는
     digest가 있든 없든, 상태가 없거나 모르는 값인 첨부와 공개된 Release의 첨부는 어떤 경우에도 지우지
     않습니다. 다른 바이트, 계속 실패하는 내려받기, 모르는 첨부 상태, 공개된 Release의 끝나지 않은
     업로드는 job을 멈추고, 실행 요약에 유지관리자가 확인할 것을 적습니다. 이번 실행이 끝나지 않은
     업로드를 지웠다면 나중에 멈추더라도 요약에 그 첨부(이름과 id)를 적습니다.

7. **Check installed npm and PyPI pairs**가 npm이 제공하는 tarball로 같은 짝을 다시 확인합니다. 그
   tarball의 SHA-256은 태그의 값과 같아야 합니다. 실패하면 실행이 실패로 표시되지만 게시를 되돌리지는
   못합니다. [실패했을 때](#실패했을-때)를 보세요.

### Dry run

dry-run은 태그 없이 브랜치에서 워크플로를 연습합니다. Actions 탭에서, 또는
`gh workflow run release.yml --ref <브랜치>`로 그 브랜치에서 **Release**를 손으로 시작합니다. 필요하면
`-f sha256=<기대 SHA-256>`을 줍니다. 같은 검증 job이 태그를 읽지 않고 브랜치 head에서 돌며, `sha256`
입력을 주면 pack한 SHA-256과 같아야 합니다. 이어서 태그 push에서 승인 전에 도는 것과 같은 job인
**Plan npm and the GitHub Release**가 pack한 tarball로 두 게시를 계획합니다. npm을 읽어 게시 job이
게시할 때만 `npm publish --dry-run`을 실행하고, `v<version>`의 GitHub Release를 읽어 이미 붙은
tarball의 SHA-256을 확인합니다. 환경을 쓰지 않고, 쓰기 권한이 없으며, 아무것도 게시하지 않습니다. 게시
job은 없습니다. 태그를 읽지 않아 eosa 커밋이 없으므로 설치된 짝은 확인하지 않습니다. 그 확인은
[eosa를 게시하기 전에 짝 확인](#eosa를-게시하기-전에-짝-확인)이 합니다. [릴리스 단계](#릴리스-단계) 2의 명령은
릴리스 태그를 push하므로 연습에 쓰지 않습니다. npm에 같은 바이트로 이미 있는 버전이면 dry-run은
`"npm":"skip"`을 보고하고, 다른 바이트면 태그
push처럼 실패합니다. 읽기 전용 토큰으로는 보이지 않는 초안 Release와, 인증한 게시에서만 확인되는
Trusted Publisher 설정은 보여 주지 않습니다.

### 워크플로 없이 게시

워크플로가 기본 경로입니다. 로컬 게시는 같은 tarball과 같은 릴리스 관문 SHA-256을 쓰지만 npm
provenance를 만들지 않으므로, 그런 패키지를 provenance가 붙었다고 설명하지 않습니다. 게시 job이 승인을
기다리는 동안 실행하고 승인합니다. 그러면 job은 npm에서 그 바이트를 찾아 자기 게시를 건너뛰고, 되읽은 뒤
GitHub Release를 만듭니다. 확인과 `npm publish`는 한 `&&` 명령입니다. `GOPPI_RELEASE_GATE_SHA256`이
비었거나 다르면 확인이 예외를 내고, `set -e`가 없는 셸에서도 `npm publish`는 실행되지 않습니다.

```sh
node --input-type=module -e 'import { createHash } from "node:crypto"; import { readFile } from "node:fs/promises"; const expected = process.env.GOPPI_RELEASE_GATE_SHA256 ?? ""; if (!/^[0-9a-f]{64}$/.test(expected)) throw new Error("GOPPI_RELEASE_GATE_SHA256 is empty or not a SHA-256"); const actual = createHash("sha256").update(await readFile(process.env.GOPPI_RELEASE_TARBALL)).digest("hex"); if (actual !== expected) throw new Error(`tarball SHA-256 ${actual} does not match the release gate SHA-256 ${expected}`); console.log(actual)' &&
  npm publish "$GOPPI_RELEASE_TARBALL" --access public --tag "$GOPPI_RELEASE_CHANNEL"
```

## 실패했을 때

모든 실패는 통과로 고쳐 쓰지 말고 릴리스 증거로 보존합니다. goppi와 eosa는 버전 번호를 함께 쓰므로, 새
goppi 버전이 필요한 수정에는 그 버전의 eosa가 먼저 PyPI에 있고, 두 README가 둘을 짝지어 적고, 새 tarball을
고정한 eosa 커밋과 새로 초록인 릴리스 관문이 있어야 합니다.

실행 요약은 job을 멈춘 단계와 이유를 적습니다. 실행의 실패한 job은 **Re-run failed jobs**로, 또는
터미널에서 다시 시작합니다.

```sh
gh run list --workflow release.yml --limit 5
gh run rerun <run-id> --failed
```

실패한 job만 다시 실행합니다. 되읽기 job은 원래 `npm-package` 산출물을 사용합니다. npm 게시를
다시 실행하지 않습니다. 게시 job이 실패했다면 다시 승인해야 합니다. 산출물은 30일 남습니다.
태그, 소스 또는 tarball 해시의 문제는 재실행으로 고칠 수 없습니다.

- **태그 메시지 거절, 또는 Verify release tarball이 SHA-256, 버전, `main`이 포함하지 않는 커밋에서
  실패.** 아무것도 게시되지
  않았고 GitHub Release도 없습니다. 태그는 옮길 수 없으므로 정정은 새 태그입니다. 다음 버전으로 하거나,
  npm에 그 버전이 아직 없을 때 기록한 유지관리자 결정으로 같은 버전을 씁니다. 같은 버전이면 저장소
  관리자가 그 정정에만 `v*` 태그 규칙에 우회 대상을 추가하거나(또는 규칙을 끄고), 원격 태그를 지운 뒤
  규칙을 [한 번만 하는 설정](#한-번만-하는-설정)대로 되돌리고, 로컬 태그를 지웁니다. 그리고 릴리스 단계
  2부터 다시 합니다.

  ```sh
  git push origin --delete "refs/tags/$GOPPI_RELEASE_TAG"
  git tag -d "$GOPPI_RELEASE_TAG"
  ```

  SHA-256은 실패한 실행의 오류 메시지나 step summary에서 가져오지 않고, 합친 `result.json`의
  `package.sha256`에서만 가져옵니다.
- **Read the release tag 단계가 `cannot confirm that main`으로 멈춤.** `main`에 그 커밋이 있는지 GitHub에서
  답을 얻지 못했습니다. 까닭은 그 뒤에 나옵니다. 태그는 맞을 수 있으니 지우지 않습니다. 네트워크 실패,
  GitHub 쪽 오류, 시간 제한, 요청 횟수 제한(rate limit), 모르는 이유면 실패한 job을 다시 실행합니다.
  - 여기서나 eosa 태그에서 `an answer of no known form`이 나오면 실패한 job을 다시 실행합니다. 같은 답이 또
    나오면 멈추고, 태그가 아니라 워크플로나 GitHub에서 원인을 찾습니다.
- **Check the released eosa tag 단계 실패.** 아무것도 게시되지 않았습니다. 실행 요약에 이유가 있습니다.
  - 이유가 `cannot confirm`으로 시작함: GitHub에서 답을 얻지 못했습니다. 까닭은 그 뒤에 나옵니다. 네트워크
    실패, GitHub 쪽 오류, 시간 제한, 요청 횟수 제한(rate limit), 모르는 이유(`the reason is unknown`)면
    실패한 job을 다시 실행합니다. GitHub가 로그인이나 권한을 거부했거나 `gh`가 없으면 그것부터 고칩니다.
    `the tag or the commit may not exist`만 태그에 관한 것입니다. 다음 경우들을 봅니다.
  - eosa는 출시했지만 태그 `v<version>`이 GitHub에 없음: `eosa commit:` 줄의 커밋에 eosa 태그를 붙여
    push한 뒤 실패한 job을 다시 실행합니다. goppi 태그는 그대로 둡니다.
  - `eosa commit:` 줄의 커밋이 틀림: 첫 항목처럼 goppi 태그를 정정합니다.
  - 교환 계약을 받아들인 커밋이나 관문이 시험한 커밋이 eosa 태그에 없음: eosa 태그를 옮기지 않습니다.
    출시한 eosa는 관문이 시험한 것이 아닙니다. eosa 태그의 커밋으로 릴리스 관문을 다시 실행합니다. 통과하면
    그 결과의 값으로 첫 항목처럼 goppi 태그를 정정합니다. 통과하지 못하면 정정은 eosa와 함께 새 버전으로
    합니다.
- **Verify release tarball의 관문 단계 실패.** 아무것도 게시되지 않았습니다. 먼저 실패를 읽습니다.
  러너나 외부 서비스 때문이었다면 실패한 job을 다시 실행합니다. 다시 pack해 같은 SHA-256에 이르러야
  합니다. 그 밖에는 PR로 원인을 고칩니다. 그 수정은 자기 릴리스 관문이 초록이어야 하는 새 후보이고 새
  버전이 필요합니다.
- **태그가 다른 커밋을 가리킴.** 나중에 잘못 승인되지 않도록 대기 중인 `npm` 배포를 거절합니다. 태그를
  강제로 옮기지 않습니다. npm에 그 버전이 아직 없으면 첫 항목처럼 태그를 정정합니다. npm에 그 버전이
  이미 있으면 태그는 그대로 두고, 정정은 eosa와 함께 다음 버전으로 공개 `main`의 커밋에서 릴리스합니다.
- **게시 job이 승인을 묻지 않음: `not allowed to deploy to npm due to environment protection
  rules`.** `npm` 환경이 그 태그를 허용하지 않습니다. 배포 브랜치와 태그를
  [한 번만 하는 설정](#한-번만-하는-설정)대로 고친 뒤 실패한 job을 다시 실행합니다.
- **Plan npm and the GitHub Release 실패.** 아무것도 게시되지 않았고 승인 요청도 없었습니다. 그 버전의
  다른 바이트나 지워진 버전이 npm에 있는 경우와 다른 tarball이 붙은 공개 Release는 아래 항목입니다.
  레지스트리나 GitHub의 일시적 실패라면 실패한 job을 다시 실행합니다.
- **Check installed pairs before npm 실패.** 아무것도 게시되지 않았고 승인 요청도 없었습니다. 실행 요약에
  짝마다 결과와 이유가 있습니다. [확인하지 못한 짝](#확인하지-못한-짝)이면 실패한 job을 다시 실행합니다.
  태그 메시지의 eosa 커밋이 틀렸다면 첫 항목처럼 태그를 정정합니다. 짝이 함께 동작하지 않거나 eosa 릴리스가
  철회(yanked)됐다면 게시하기 전에 원인을 고칩니다. tarball이 바뀌면 자기 릴리스 관문이 초록이어야 하는 새
  후보입니다.
- **게시 뒤 Check installed npm and PyPI pairs 실패.** npm이 이미 그 버전을 제공합니다. 이유가 무엇이든 10분
  뒤에 실패한 job을 다시 실행합니다. 이 job은 아무것도 게시하지 않으므로 다시 실행해도 안전합니다. 또 멈추면
  [확인하지 못한 짝](#확인하지-못한-짝)을 따릅니다. 원인을 찾았고 그것이 goppi나 eosa 패키지에 있을 때만,
  eosa와 함께 쓸 수 없는 버전으로 보고 아래 npm 되읽기 불일치 항목처럼 다룹니다.
- **`npm` 배포를 거절했거나 제때 승인하지 않음.** 게시 job이 실패하고 아무것도 게시되지 않습니다.
  나중에 게시하려면 실행이 30일이 지나기 전에 실패한 job을 다시 실행하고 승인합니다.
- **Submit npm publication 실패.** 로그를 읽은 뒤:
  - `403 Forbidden ... OIDC permission denied for this action`: Trusted Publisher에 **Allow npm
    publish**가 없거나, owner, 저장소, 워크플로, 환경이 [한 번만 하는 설정](#한-번만-하는-설정)과
    다릅니다. npmjs.com에서 고친 뒤 실패한 job을 다시 실행합니다.
  - npm이 업로드를 받기 전 레지스트리나 GitHub의 일시적 실패: 재실행 전에 npm 상태를 확인합니다.
    npm 명령이 0이 아닌 상태로 끝났다면 이는 게시 실패입니다. 되읽기 지연이 아닙니다.
  - npm이 11.5.1보다 오래됐거나, tarball의 SHA-256이나 버전이 태그와 맞지 않거나,
    `npm already has this version with SHA-256 ...`이면 다시 실행하지 않습니다. 같은 실행은 똑같이
    실패합니다. npm 게시 전 불일치로 다뤄 소스를 고칩니다.
- **Verify npm and publish GitHub Release 실패.** 되읽기 기한이 끝났거나, 20분 안에 풀리지 않은 503 응답이나
  끊긴 연결처럼 다른 바이트가 아닌 이유로 멈췄다면 실패한 job만 다시 실행합니다. 이 job은 npm 게시 없이 해당 버전의 tarball을
  다시 확인합니다. 레지스트리가 다른 바이트를 제공하면 멈춥니다. 승인 해시와 일치할 때까지 Release는
  초안으로 둡니다.
- **다른 바이트로 이미 npm에 있거나 지워진 버전.** 계획 job이 승인 전에 멈춥니다. npm은 같은 이름과 버전의 두 번째 게시를 unpublish 뒤에도 받지
  않습니다. 고친 바이트에는 eosa와 함께 새 버전이 필요합니다.
- **npm 되읽기 불일치, 또는 게시한 버전이 안전하지 않거나 쓸 수 없음.** 되읽기가 맞지 않으면 실행은
  GitHub Release를 만들지 않습니다. npm 버전은 고친 바이트로 바꿀 수 없습니다. 그 버전을 deprecate하고,
  고른 채널이 있었다면 기록한 정확한 대상으로 되돌리고, 새로 생긴 채널이었다면 지운 뒤, eosa와 함께 고친
  새 버전을 준비합니다.

  ```sh
  npm deprecate "@ntts9990/goppi@${GOPPI_RELEASE_VERSION}" "Deprecated after release verification failed; use the replacement named in the release notes."
  if test "$GOPPI_RELEASE_CHANNEL_PREEXISTED" = 1; then
    npm dist-tag add "@ntts9990/goppi@${GOPPI_PREVIOUS_CHANNEL_VERSION}" "$GOPPI_RELEASE_CHANNEL"
  else
    npm dist-tag rm @ntts9990/goppi "$GOPPI_RELEASE_CHANNEL"
  fi
  ```

- **이미 있는 GitHub Release에 다른 tarball이 붙어 있거나 그 tarball을 확인할 수 없음.** 공개된
  Release면 계획 job이 승인 전에, 초안이면 게시 job이 npm 전에 멈추며, 어느 쪽도 업로드가 끝난 첨부를
  지우지 않습니다. 실행 요약에 첨부 이름, 발견한 것(다른 바이트, 다른 digest, 세 번 실패한 내려받기,
  모르는 첨부 상태, 공개된 Release의 끝나지 않은 업로드), 그리고 아무것도 지우지 않았다는 사실이나
  이번 실행이 지운 끝나지 않은 초안 업로드가 나옵니다. 다른 것을 게시하기 전에 그 바이트가
  어디서 왔는지 확인합니다. 첨부가 깨졌을 때만 손으로 지우고
  (`gh release delete-asset "$GOPPI_RELEASE_TAG" <첨부 이름>`) 실패한 job을 다시 실행합니다. 내려받기가
  실패했다면 먼저 Release 페이지에서 첨부를 확인하고, GitHub가 내려 줄 때 다시 실행합니다.
- **공개한 GitHub Release에 문제가 있음.** 분명히 표시하고 대체 릴리스를 링크합니다. 저장소 불변성
  때문에 초안 상태나 첨부 파일을 바꿀 수 없으면 정정 노트나 대체 릴리스를 냅니다. 태그를 강제로 옮기거나,
  첨부 파일을 바꾸거나, 증거를 지우거나, 원래 바이트가 통과한 것처럼 보이게 하지 않습니다.

### 확인하지 못한 짝

설치된 짝 확인은 끝까지 하지 못했을 때도 종료 코드 1로 끝나고 `"status":"failed"`를 출력할 수 있습니다.
그때는 짝이 실패한 것이 아니라 확인하지 못한 것입니다. 이유에 다음 문구 가운데 하나가 있습니다.

- `PROCESS_TIMEOUT`: eosa의 후보 검사가 시간 제한에 걸렸습니다.
- `was stopped at its limit of 600 seconds`: goppi 스크립트가 실행한 명령이 시간 제한에 걸렸습니다.
- `Could not resolve host`, `fetch failed`, 또는 `ECONNREFUSED`, `ETIMEDOUT`, `E503` 같은 네트워크 코드가
  붙은 `npm install failed`: 컴퓨터가 GitHub나 npm에 닿지 못했습니다.
- `aborted due to timeout`, 또는 `answered 503`처럼 429나 500에서 599 사이의 수가 붙은 `answered`: npm이 제때
  답하지 않았거나 제대로 답하지 않았습니다.
- `is not valid JSON`: npm이나, 확인이 실행한 다른 프로그램이 제대로 답하지 않았습니다.
- `returned error: 503`이나 그런 다른 수: GitHub가 제대로 답하지 않았습니다.
- `npm has no @ntts9990/goppi@`: npm의 답에 그 버전이 없습니다. 게시한 직후 몇 분 동안은 npm이 옛 답을 줄 수
  있습니다. 10분 뒤에 확인을 다시 실행합니다.
- `Retrying (Retry(`나 `Could not find a version that satisfies the requirement`: pip이 PyPI에 닿지
  못했거나, PyPI에 eosa나 다른 Python 패키지의 그 버전이 없습니다. eosa라면 어느 쪽인지
  `https://pypi.org/project/eosa/`를 열어 봅니다.

실행 요약에는 이유의 첫 줄만 나옵니다. 전체는 job 로그에 있습니다.

네트워크가 느리거나 끊겼을 때, 또는 서비스가 제대로 답하지 않을 때 모두 생길 수 있습니다. 같은 확인을 다시
실행합니다. 이 문구 때문에 패키지나 버전 번호를 바꾸지 않습니다. 같은 문구가 다시 나오면, 원인을 찾은 뒤에
계속합니다.

이 목록이 전부는 아닙니다. 목록에 없는 문구로 멈춰도 먼저 한 번 더 실행합니다. 또 멈추면 원인을 찾습니다.
원인을 찾았고 그것이 goppi나 eosa 패키지에 있을 때만 짝이 실패한 것입니다. 예를 들면
`installed pair did not accept the verifier report`입니다. 같은 문구가 두 번 나왔다는 것만으로는 정하지
않습니다.

확인하지 못한 짝은 통과도 아닙니다. 통과할 때까지 태그를 push하지 않습니다.

## 참고 링크

- [릴리스 관문](release/RELEASE_GATE.ko.md), [보안 정책](../SECURITY.md),
  [로컬 CI](LOCAL_CI.md)
- [npm: Trusted publishing for npm packages](https://docs.npmjs.com/trusted-publishers/)
- [npm: Generating provenance statements](https://docs.npmjs.com/generating-provenance-statements/)
- [npm: `npm publish`](https://docs.npmjs.com/cli/v11/commands/npm-publish/)
- [npm: Deprecating and undeprecating packages or package versions](https://docs.npmjs.com/deprecating-and-undeprecating-packages-or-package-versions/)
- [npm: Unpublish policy](https://docs.npmjs.com/policies/unpublish/)
- [GitHub: Managing environments for deployment](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments)
- [GitHub: Reviewing deployments](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/review-deployments)
- [GitHub: Manually running a workflow](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow)
- [GitHub: Re-running workflows and jobs](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs)
- [GitHub CLI: `gh run rerun`](https://cli.github.com/manual/gh_run_rerun)
- [GitHub: About rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/about-rulesets)
- [GitHub: Configuring private vulnerability reporting for a repository](https://docs.github.com/en/code-security/how-tos/report-and-fix-vulnerabilities/configure-vulnerability-reporting/configure-for-a-repository)
- [GitHub: Managing releases in a repository](https://docs.github.com/en/repositories/releasing-projects-on-github/managing-releases-in-a-repository)
