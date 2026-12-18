# 공개 후보 합격 관문

커밋은 이 관문이 초록일 때만 공개 후보가 됩니다. 공개를 향한 작업은 PR마다가 아니라 후보 단위로
판정합니다. 판정은 관문 하나가 하고, 독립 검토는 후보 전체에 붙습니다(유지관리자 결정(2026-12-09)).
관문은 배포·태그·버전 변경을 하지 않습니다. 그 단계는 [출시 절차](../RELEASING.ko.md)가 다루며, 초록
관문이 그 단계를 승인하지도 않습니다.

[English](RELEASE_GATE.md) · **한국어**

## 실행

후보 커밋의 깨끗하고 완전한 체크아웃에서, `.nvmrc`의 Node.js(fnm 같은 자체 완결형 빌드, Homebrew
아님)와 `packageManager`의 pnpm을 씁니다.

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm run release:gate --node /absolute/path/to/node24/bin/node
```

아래 기준은 각각 **PASS**, **FAIL**, **NOT CHECKED**(미검사) 중 하나로 끝납니다. 건너뛰었거나 돌릴 수
없던 검사는 NOT CHECKED이며, NOT CHECKED는 결코 통과가 아닙니다. 판정은 모든 검사가 통과했을 때만
`pass`, 하나라도 실패하면 `fail`, `--only`로 고른 검사만 돌려 실패가 없으면 `partial`, 그 밖에는
`incomplete`입니다. 종료 코드: 0 통과, 1 실패, 2 미완료 또는 부분, 64 사용법 오류. 검사에는 경고가 붙을
수 있고 표 아래에 나열됩니다. 경고는 상태를 바꾸지 않지만, PASS를 믿기 전에 읽어야 합니다.

관문은 `qa-evidence/release-gate/<UTC 시각>/` 또는 `--out <새 디렉터리>` 아래에 `result.json`(스키마
`goppi.release_gate_result.v1`: 커밋, 호스트, 관문 자신의 커밋과 그 체크아웃이 깨끗했는지, 사용한
스냅샷 매니페스트의 경로와 커밋된 blob, `--eosa-ref`를 명시했는지(`eosa_ref_explicit`), 지원 주 버전마다 쓴 Node.js 버전을 포함한 선택지, 실행이 쓴
커밋을 담은 eosa 고정값, tarball의 이름·SHA-256·만든 명령·npm 버전, 검사별 상태와 이유), `result.md`(화면에
출력하는 표와 같음), 명령마다 하나의 로그를 씁니다. 결과 디렉터리가 후보나 관문 자신의 체크아웃 안에
있고 Git이 무시하지 않는 경로이면 관문은 시작을 거부합니다. 그 파일들 때문에 후보가 수정된 것처럼
보이기 때문입니다. 관문은 `quality` 검사의 GitHub API 읽기를 뺀 모든 명령의 환경에서 `GH_TOKEN`·
`GITHUB_TOKEN`을 지웁니다. 다만 그 명령들은 같은 사용자로 돌아 관문 자신의 환경을 읽을 수 있으므로,
관문에는 읽기 전용 토큰만 주세요. Linux 워크플로는 토큰을 주지 않습니다. `--quality=skip`으로 돌고,
`quality` 검사는 macOS 실행이 채웁니다.

| 선택지 | 효과 |
| --- | --- |
| `--node <path>` | 그 주 버전의 설치 검사에 쓸 Node.js 실행 파일. 주 버전마다 반복합니다. 없으면 실행 중인 Node.js의 주 버전만 검사하고 다른 쪽은 NOT CHECKED입니다. |
| `--skip-docker` | Docker 검사를 NOT CHECKED로 남깁니다. |
| `--quality=ci`(기본), `local`, `skip` | 전체 품질 검사 결과를 어디서 가져올지. 품질 기준을 보세요. |
| `--repo <checkout>` | 통합 브랜치 head에 분리(detached)한 워크트리 같은 다른 깨끗한 체크아웃을 이 관문으로 판정합니다. 기본값은 관문 자신의 체크아웃입니다. 이때 관문 자신의 체크아웃도 커밋되고 깨끗해야 하며, 결과에 그 커밋을 기록합니다. |
| `--eosa-ref <commit>` | `EOSA_PIN`의 기본값 대신 대조할 eosa 커밋(40자리 전체). [eosa 고정값](#eosa-고정값)을 보세요. 결과에 기록합니다. |
| `--only <id>,<id>` | 항상 도는 `candidate`와 `toolchain` 외에 이 검사들만 돌립니다. 나머지는 NOT CHECKED이고 판정은 `partial`입니다. `eosa`와 `homebrew-node`는 설치된 패키지를 쓰므로 설치 검사를 함께 고르세요. 설치 검사 없이 고른 `eosa`는 고정값만 대조합니다. |
| `--partial` | `merge`로 완성할 판정의 한 부분임을 표시합니다. 실패한 검사가 없으면 0으로 끝나지만 판정은 여전히 미완료입니다. |

### 두 호스트의 결과를 한 판정으로

Docker는 유지관리자 Mac 한 대에서 한 번에 하나씩 돌고, Linux는 별도 러너에서 돕니다. 개발 저장소의
수동 **Release gate** 워크플로는 GitHub 호스트 Linux 러너에서 Node.js 24와 26으로
`--skip-docker --partial`, 그리고 필수 입력 `eosa_ref`를 `--eosa-ref`로 넘겨 관문을 돌리고 결과를 `release-gate-linux` 아티팩트로 올립니다. 이 워크플로는
기본 브랜치에 들어간 뒤부터 실행할 수 있습니다. Mac에서는 Docker를 포함해 관문을 돌리고, 같은 커밋의
결과를 합칩니다.

```sh
pnpm run release:gate --node /absolute/path/to/node24/bin/node --eosa-ref <eosa commit> --out /absolute/path/mac
node scripts/release-gate.mjs merge --out /absolute/path/candidate linux/result.json mac/result.json
```

합친 결과에서 어떤 실행이든 실패한 검사는 실패, 실패가 없고 하나라도 통과한 검사는 통과, 그 밖에는
NOT CHECKED입니다. `candidate`와 `toolchain`은 실행마다 자기 트리와 도구를 말하므로, 모든 실행이 통과해야
통과입니다. `merge`는 커밋이 다르거나(스냅샷·리허설 루트 커밋과 개발 커밋의 조합 포함), 스냅샷 매니페스트가
없는 스냅샷·공개 저장소 실행과 개발 저장소 실행을 섞거나, 관문 체크아웃이 다르거나 수정됐거나, eosa
고정값(eosa 커밋 포함)이 다르거나 `--eosa-ref`를 명시하지 않았거나(`options.eosa_ref_explicit`가 `true`가
아님), tarball·스냅샷 매니페스트가 다르거나, 이 관문이 모르는 검사를 담은 결과를 거절합니다. 결과를 만든 관문
커밋의 깨끗한 체크아웃에서만 돌고, 합친 결과에 관문 커밋·eosa 고정값·tarball·경고를 남깁니다.

#### 실행별 소속 저장소

최종 Linux 관문 실행과 최종 macOS 관문 실행은 모두 **개발 저장소**의 같은 후보 커밋에 속합니다. 개발
저장소가 `public-tree`에 필요한 공개 스냅샷 매니페스트(`release/<dir>/manifest.json`)를 갖고 있고, 평소 Linux CI는
개발 저장소의 자체 호스팅 Linux 러너에서 도므로 수동 **Release gate** 워크플로(`.github/workflows/release-gate.yml`)도
개발 저장소의 후보 커밋에서 실행해 같은 커밋의 macOS 실행과 바로 합칩니다.

스냅샷·리허설·공개 저장소에서 돌린 Linux 결과와 개발 저장소의 macOS 결과를 합치는 흐름은 지원하지 않습니다.
`scripts/public-snapshot.mjs`가 만든 스냅샷은 스냅샷 매니페스트가 없는 별도의 이력 없는 루트 커밋이므로
개발 후보와 커밋 SHA가 다릅니다. `merge`는 서로 다른 커밋이나 저장소 간 조합을 거절하고, 개발 저장소의 같은
후보 커밋에서 실행하도록 오류로 알립니다.

후보가 개발 저장소에서 관문을 통과해 스냅샷 커밋이 공개 저장소(`ntts9990/goppi`)에 올라간 뒤에는, 공개
저장소가 그 정확한 공개 트리를 자체적으로 검증합니다. 공개 저장소의 `ci.yml`이 `Quality / Linux`, `Full / Linux`,
`Packed runtime / macOS`를 돌리고, 출시 시 `.github/workflows/release.yml`의 verify 잡이 태그된 공개 커밋을
`scripts/pack-release.mjs`로 패킹해 합친 관문 결과의 `package.sha256`과 일치하는지 확인한 뒤
`quality:acceptance`와 미리보기 검사를 돌립니다. 공개 저장소(`ntts9990/goppi`)에서 `release-gate.yml`을 단독으로
돌려 공개 커밋을 확인할 수도 있지만(`public-tree`는 NOT CHECKED로 남음), 그 결과를 개발 저장소 실행과 합치지는
않습니다.

Linux 결과와 macOS 결과를 합치려면 두 실행이 같은 명령과 같은 npm 버전으로 같은 바이트를 만들어야
합니다. SHA-256이 다르면 `merge`가 거절하고, macOS 실행 하나로 판정합니다. `merge`는
빠진 실행을 알아낼 수 없으므로, 실패했거나 `--only`로 돌린 실행까지 그 커밋의 실행 결과를 모두 넣으세요.
통과한 실행만 골라 넣으면 흔들리는 검사가 가려집니다.

Linux 실행은 필수가 아닙니다. Docker를 포함한 macOS 실행 하나만으로도 통과할 수 있습니다. Linux의 제품
동작은 `quality` 검사가 요구하는 CI full 실행이 검사하고, Linux 관문 실행은 Linux에서의 패키지 설치와
eosa 검사를 더합니다.

## 기준

| ID | 무엇 | 어떤 명령으로 | 통과 조건 |
| --- | --- | --- | --- |
| `candidate` | 후보가 커밋 하나다 | 시작할 때와 마지막 검사가 끝난 뒤 다시 `git rev-parse HEAD`, `git status --porcelain --untracked-files=all`, `git config --bool core.sparseCheckout`, `git ls-files -v`, `git status --porcelain --ignored=matching` | 커밋되지 않았거나 추적되지 않는 파일이 없고, `node_modules/`·`dist/`·`qa-evidence/` 밖에 Git이 무시하는 파일이 없고(무시된 파일도 빌드·패킹·시험에 들어가기 때문. 관문 자신의 빌드·Docker·quality 단계는 이 세 곳과 시스템 임시 디렉터리에만 쓰므로 마지막 재확인에 걸리지 않는다), assume-unchanged나 skip-worktree 비트로 `git status`에서 감춘 파일이 없고, sparse 체크아웃이 아니며, 실행이 끝날 때 HEAD와 트리가 그대로다. `--repo`를 쓰면 관문 자신의 체크아웃도 두 시점 모두 같은 조건을 지켜야 한다(무시된 파일 규칙은 빼고. 추적되는 관문 코드만 돌기 때문). `node_modules/`가 lockfile과 맞는지는 검사하지 않는다. 결과에 커밋을 기록한다. |
| `toolchain` | 고정한 도구로 관문을 돌렸다 | `process.version`, `pnpm --version` | Node.js가 `.nvmrc`와, pnpm이 `packageManager`와 같다. |
| `docs` | 문서가 패키지와 맞는다 | `package.json`, 두 README, `CHANGELOG.md`, 지원 Node.js 주 버전을 읽음 | 두 README의 호환 표가 이 버전을 고정한 eosa 버전과 짝짓고, Node.js 배지와 요구 사항 문장이 지원 주 버전(24와 26)을 보여 주며(다른 주 버전을 말하는 나머지 문장은 검사하지 않음), `engines.node`가 정확히 `^24.0.0 \|\| ^26.0.0`이고, CHANGELOG에 이 버전 항목이 있다. |
| `public-tree` | 공개 트리에 내부·비밀 자료가 없다 | `node scripts/public-snapshot.mjs build --commit <commit> --manifest <manifest> --out <temp>`. 매니페스트는 스키마가 `goppi.public_snapshot_manifest.v1`인, 커밋된 `release/<dir>/manifest.json` 하나 | 그런 매니페스트가 정확히 하나 있고(둘 이상이면 실패), 빌드가 0으로 끝나며 발견 항목이 0개다. 마커 검사는 모든 공개 경로와 본문에서 매니페스트가 나열한 마커만 찾는다: 매니페스트가 이름을 든 내부 단계 코드(문자와 숫자로 된 모든 짧은 코드는 아님), 내부 에이전트·역할명과 그 이름을 딴 결정 출처, 조정 식별자(`task_`, `ctx_`, `msg_`, `item_`, `dispatch_`, `term_` 뒤 16진수 12자리), 사설망 이름, 로컬 홈 경로, 호스트명, 비공개 저장소 이름, 철회한 제품명, 전자우편 주소, 개발 이력 링크, 매니페스트가 이름을 든 비밀값 형식(Anthropic, OpenAI 형식, GitHub, npm, AWS 액세스 키 ID, Slack, Google API, Hugging Face, GitLab, Stripe live 키, JSON Web Token, 개인 키 블록. 모든 비밀값 형식은 아님). 허용 목록은 검토한 합성 값만 정확히 허용한다. 같은 빌드가 제외 경로 참조, 패키지 스크립트, 워크플로 권한도 검사한다. |
| `install-node-24`, `install-node-26` | 패킹한 패키지가 지원 Node.js 주 버전마다 설치되고 Quickstart가 돈다 | `node scripts/pack-release.mjs` 한 번([tarball](#tarball) 참고), 그 뒤 주 버전마다 새 임시 홈과 프로젝트에서 `npm init --yes`, `npm install --ignore-scripts --no-audit --no-fund <tarball>`, `goppi --version`, `goppi --help`, `goppi try --human`, `goppi report --run try-1 --human` | 모든 명령이 0으로 끝나고, `--version`이 `@ntts9990/goppi <version>`을, `--help`가 `try`를 포함한 명령 목록을, `try --human`이 README의 Quickstart 결과 두 줄을 정확히 출력한다. 결과에 tarball SHA-256, 만든 명령, npm 버전과 각 Node.js 버전을 기록한다. |
| `eosa` | 고정 커밋의 eosa가 이 tarball을 고정하고, goppi 내보내기를 읽고 그에 대한 goppi 자신의 검증기 보고를 받아들인다 | 고정 eosa 커밋을 Git으로 가져온다. `fixtures/conformance/goppi-execution-v2/pins.json`을 읽는다. `release`의 버전·개발 커밋·tarball SHA-256을 후보와 대조한다. `release`가 없는 기존 0.0.3·0.0.4 핀은 최상위 `goppi_tarball_sha256`을 대조한다. 그다음 고정 커밋의 `eosa-core`와 `eosa`를 새 Python 3.12+ 가상환경에 pip로 설치하고 `pip freeze`에서 둘 다 고정 저장소·커밋으로 설치됐는지 확인한 뒤, Quickstart 실행을 `goppi run export-paired`로 v1과 v2 형식으로 내보내 각각 `eosa audit-trajectory --exchange <export> --goppi-executable <설치된 goppi> --json` | `pip freeze`에 `eosa-core`와 `eosa`가 고정 커밋으로 기록되고, `eosa --version`이 고정 버전을 출력하며, 각 감사가 0으로 끝나며 `goppi_trajectory_review.v3`(v1) 또는 `.v4`(v2), `state: analyzed`, `verifier_report_state: report_accepted`, `content_closure: verifier_reported_valid`, `verifier_source: operator_configured_executable`, paired 행 1개 이상을 돌려준다. 이는 eosa가 설치된 goppi의 `run verify-paired`를 실행해 그 보고와 선택한 필드를 받아들였다는 뜻이며, eosa가 검증기의 정체를 확인하지는 않는다. 결과에 고정값과 `pip freeze`를 기록한다. 의존성은 해시로 고정하지 않는다. |
| `homebrew-node` | Homebrew Node.js 동작이 CHANGELOG와 맞는다 | Homebrew `node`가 설치된 macOS에서, 그 `node`로 설치된 CLI의 `try --json`을 빈 디렉터리에서 실행 | 그 버전 CHANGELOG의 알려진 한계가 이를 나열하는 동안(0.0.2와 0.0.3 포함)에는 `try`가 종료 코드 3과 `NODE_EXECUTABLE_LOCATION_DEPENDENT`로 거절하고 아무것도 쓰지 않아야 한다. 한계를 없앤 버전이 나열을 멈추면 `try`가 그 `node`로 종료 코드 0으로 끝나야 하며, 비정상 종료나 다른 실패는 검사 실패다. 어느 쪽이든 어긋나면 실패다. Homebrew `node`가 없거나 macOS가 아니면 NOT CHECKED이므로, 통과 판정에는 Homebrew `node`가 설치된 Mac이 필요하다. |
| `docker` | 실제 Docker 관문 | `docker ps` 뒤 `sh docker/pi-1.8.0/build-and-inspect.sh`, `pnpm run test:docker`, `pnpm run test:e2e:docker`, `pnpm run test:e2e:task-run:docker`. 마지막 두 단계는 `GOPPI_ACCEPTANCE_TARBALL`로 관문의 tarball을 설치한다 | 모든 명령이 0으로 끝난다. 건너뛰었거나, 데몬에 닿지 못하거나, `dev.goppi.*` 레이블 또는 goppi 이미지의 컨테이너가 이미 돌고 있으면 NOT CHECKED. |
| `quality` | 이 커밋에서 전체 품질 검사가 통과했다 | `--quality=ci`: `gh api`로 이 커밋의 GitHub Actions 실행을 읽음. `--quality=local`: `pnpm run quality:full` | `ci`: 이 정확한 커밋의 `CI` 워크플로 실행을 수동·자동 가리지 않고 모두, 최신 시도의 잡과 함께 목록의 모든 페이지를 읽는다. 목록을 끝까지 읽지 못하면 NOT CHECKED다. 하나라도 진행 중이면 NOT CHECKED이고, 어느 실행이든 실패·시간 초과·시작 실패한 잡이 있으면 다른 실행 결과와 상관없이 FAIL이다. 그 밖에는 끝난 실행 하나가 full 또는 acceptance 프로필을 돌렸을 때 통과한다: 제품 테스트 샤드가 실제로 돌아 성공했고, 병합된 제품 테스트 잡(`Product tests / Linux`, 공개 저장소에서는 `Full / Linux`)과 `Quality / Linux`가 성공했다. quick 실행은 전체 검사의 근거가 아니고, 취소된 실행도 근거가 아니다. pull request 실행은 이 커밋 자체가 아니라 기준 브랜치와 합친 결과를 검사하므로, 그 실패는 세지만 full 근거로는 쓰지 않는다. 실행을 다시 돌려 성공한 경우 이전 시도에서 실패·시간 초과(`timed_out`)·취소(`cancelled`, GitHub는 시간 한도에 걸린 잡도 `cancelled`로 기록함)된 잡은 경고로 남는다. 상태는 최신 시도가 정하지만, 경고 덕분에 흔들리거나 시간 초과된 잡이 가려지지 않는다. full 실행이 없거나 API를 읽지 못하면 NOT CHECKED. `local`: 명령이 0으로 끝난다. |

### eosa 고정값

eosa `0.0.3`이 공개 기준입니다. `0.0.4` 후보에서는
`scripts/release-gate.mjs`의 `EOSA_PIN`이 [`ntts9990/eosa`](https://github.com/ntts9990/eosa)의
eosa 버전 `0.0.4`를 기대하되, 기본 커밋은 기록된 `0.0.2` 기준 커밋
`b4557d79b9ab92331a17b34253f763ba0e0ffad7`에 둡니다. `docs` 검사가 두 README의 eosa 버전을
`EOSA_PIN.version`에 묶습니다.

eosa는 `fixtures/conformance/goppi-execution-v2/pins.json`의 `release`에 출시 핀을 기록합니다.
관문은 `release.goppi_version`을 후보 패키지 버전과 대조합니다.
관문은 `release.source_commit`을 후보 개발 커밋과 대조합니다.
관문은 `release.tarball_sha256`을 관문이 만든 tarball의 바이트 해시와 대조합니다.
최상위 `goppi_tarball_sha256`은 fixture 출처입니다. 출시 해시와 달라도 됩니다.
`release`가 잘못됐거나 값이 다르면 실패합니다. 이때 fixture 해시로 대체하지 않습니다.
기존 0.0.3·0.0.4 핀에 `release`가 없으면 최상위 해시를 대조합니다.
0.0.5부터 `release`가 없으면 실패합니다(유지관리자 결정(2026-12-17)).

`EOSA_PIN.commit`을 고치지 말고 확정한 eosa `0.0.4` 커밋을 `--eosa-ref <commit>`으로
넘기세요. 그러면 두 소스가 서로를 먼저 고정할 필요가 없으며, `0.0.4` 후보에서 `--eosa-ref`를 생략하면
`0.0.2` 기준 커밋 대조에서 fail-closed로 거부됩니다. 결과에 그 커밋과 `--eosa-ref`를 명시했는지
(`options.eosa_ref_explicit`)가 함께 남고, `merge`는 다른 eosa 커밋으로 검사했거나 `--eosa-ref`를
명시하지 않은 실행을 거절합니다. 한 후보의 Linux 실행과 macOS 실행에는 같은 `--eosa-ref`를 쓰세요.
후보의 최종 실행에는 항상 `--eosa-ref`로 eosa 커밋을 명시해서, 어떤 eosa 커밋이 tarball을 판정했는지
명령에 드러나게 합니다(유지관리자 결정(2026-12-10)). `0.0.2` 기준 커밋은 `0.0.2` tarball
`4be9ced74fa640273e2d0a1a7f5bb6b4aa80af3cceee61ae54a66c6ba25ff499`를 고정합니다.

관문은 `fixtures/conformance/goppi-execution-v2/pins.json`만 읽습니다.
해시는 접두사 없는 소문자 64자리 16진수 SHA-256입니다.
eosa의 `tests/fixtures/goppi-trajectory-pi15/pins.json`은 읽지 않습니다.
그 파일은 기록된 trajectory fixture의 다른 tarball을 고정합니다.

공개 스냅샷의 tree digest는 대조하지 않습니다.
후보 개발 커밋과 tarball SHA-256이 출시 소스와 바이트를 묶습니다.
공개 스냅샷 커밋은 별도 값입니다.

0.0.5 후보는 다음 순서로 판정합니다.

1. 개발 커밋에서 후보 tarball을 만듭니다. tarball은 체크아웃 밖에 보존합니다.
2. Eosa 버전을 Goppi 버전과 맞춥니다. tarball·버전·개발 커밋으로 출시 핀을 갱신합니다. Eosa 변경을 커밋합니다.
3. Goppi 관문에 Eosa 전체 커밋을 `--eosa-ref`로 전달합니다. 호스트마다 같은 값을 씁니다.
4. 관문 결과를 병합합니다. `result.json`의 `commit`과 `package.sha256`을 후보 커밋 및 보존한 tarball과 대조합니다.
5. 보존한 tarball에 Eosa 후보 검사를 실행합니다. 종료 코드 0과 `status: match`를 확인합니다.

`--only eosa` 결과는 `partial`입니다. 전체 출시 통과를 뜻하지 않습니다.
이 변경에서는 0.0.5 후보와 Eosa 출시 핀을 아직 만들거나 판정하지 않았습니다.

### tarball

관문은 릴리스가 게시하는 tarball을 검사합니다(유지관리자 결정(2026-12-10)). 공개 `release.yml`과 관문이
모두 `node scripts/pack-release.mjs --pack-destination <빈 디렉터리>`를 실행합니다. 이 스크립트는
umask를 022로 두고 `pnpm run build`를 돌린 뒤 실행 중인 Node.js 옆의 npm으로
`npm pack --ignore-scripts`를 실행합니다. 그리고 tarball 헤더를 읽어, 모든 항목이 모드 0644나 0755인
일반 파일이고, 실행 비트가 원본과 같고, Git이 추적하거나 `dist/` 아래에 있고, `package.json`이 원본과
바이트 단위로 같을 때만 성공합니다. `pnpm pack`은 다른 바이트를 게시하게 됩니다. `package.json`을 고쳐
쓰고(`prepack`과 `packageManager`를 빼고 키 순서를 바꿈) `docker/pi-1.8.0/build-and-inspect.sh`를 실행
비트 없이 담습니다. umask 077에서 빌드하면 0600 파일이 담기고, 시험이 pack 대상 디렉터리에 남긴 파일도
게시될 수 있습니다. 관문은 스크립트가 `npm pack --ignore-scripts`로 만들었다고 보고한 tarball만 받고,
SHA-256을 직접 다시 계산합니다. Docker 단계에는 그 tarball을 `GOPPI_ACCEPTANCE_TARBALL`로, SHA-256을
`GOPPI_ACCEPTANCE_TARBALL_SHA256`으로 넘기며, 이 SHA-256이 설정된 패키지 시험은 자기 tarball을 만들지
않고 실패합니다. 릴리스 태그 메시지는 `Tarball SHA-256:` 줄에 합친 결과의 `package.sha256`을 적고,
릴리스 워크플로는 자신이 만든 tarball의 SHA-256이 그 값과 다르면 아무것도 게시하지 않습니다.
[릴리스 절차](../RELEASING.ko.md#태그-메시지)를 참고하세요. 이 값은 합친 `result.json`의
`package.sha256`에서만 가져오고, 실패한 실행의 오류 메시지나 step summary에 찍힌 SHA-256을 쓰지
마세요.

## 기준을 이렇게 둔 이유

- 유지관리자 결정(2026-12-09)이 최소 기준을 정했습니다: Node.js 24와 26에서 패킹한 패키지 설치와
  Quickstart, eosa의 goppi 내보내기 판독, 전체 검사와 실제 Docker 관문, 내부 식별자·비밀값에 대한 공개
  트리 검색, 동작과 맞는 문서. 위 표에서 각각 한 기준입니다.
- 다른 결과가 한 후보를 가리키려면 커밋된 한 트리와 고정 도구에서 나와야 하므로 `candidate`와
  `toolchain`을 더했습니다.
- eosa `0.0.2`와 `0.0.3`은 두 paired 내보내기 형식을 모두 읽고 v2는 자체 검토 스키마를 가지므로,
  `eosa`는 두 형식을 모두 검사합니다.
- `public-tree`는 별도 단어 목록 대신 공개 스냅샷 빌드를 재사용해, 무엇이 내부 자료인지 매니페스트
  하나가 정합니다. 테스트 이름의 "run coordinator" 같은 일반 공학 용어는 역할명이 아니므로 걸리지
  않습니다.

## 관문이 보증하지 않는 것

- 모델을 시작하거나 유료 호출을 하지 않으므로, 모델 기반 baseline 내보내기나 검토한 operator-answer
  교환을 eosa로 읽는 경로는 검사하지 않습니다. 그 경로는 실제 실행이나 검토한 답변이 필요합니다.
- `quality` 검사는 그 커밋의 GitHub Actions 결과를 신뢰하며, 그 테스트를 다시 돌리지 않습니다. GitHub
  Linux 러너의 Docker 검사는 별도의 수동 `CI` 잡에 남습니다.
- 합성 실행은 작업 흐름이 동작함을 보여 줄 뿐, 실제 에이전트·모델·하니스가 나아졌음을 보여 주지
  않습니다. Windows는 검사하지 않습니다.
