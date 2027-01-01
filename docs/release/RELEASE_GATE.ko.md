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
커밋을 담은 eosa 고정값, tarball의 이름·SHA-256·만든 명령·npm 버전,
[에이전트 실행 시험](#에이전트-실행-시험)의 기록(`agent_run`), 검사별 상태와 이유), `result.md`(화면에
출력하는 표와 같음), 명령마다 하나의 로그를 씁니다. 결과 디렉터리가 후보나 관문 자신의 체크아웃 안에
있고 Git이 무시하지 않는 경로이면 관문은 시작을 거부합니다. 그 파일들 때문에 후보가 수정된 것처럼
보이기 때문입니다. 관문은 `quality` 검사의 GitHub API 읽기를 뺀 모든 명령의 환경에서 `GH_TOKEN`·
`GITHUB_TOKEN`을 지웁니다. `GIT_DIR`처럼 Git을 한 저장소에 묶는 변수는 모든 명령의 환경에서 지웁니다.
첫 명령인 `git rev-parse --local-env-vars`에는 `PATH`만 넘깁니다. Git이 실패하거나 목록에 `GIT_DIR`이
없으면 관문은 종료 코드 1로 끝나고 결과를 쓰지 않습니다. Git의 출력은 보여 주지 않고 멈춘 이유를 알립니다.
다만 그 명령들은 같은 사용자로 돌아 관문 자신의 환경을 읽을 수 있으므로,
관문에는 읽기 전용 토큰만 주세요. Linux 워크플로는 토큰을 주지 않습니다. `--quality=skip`으로 돌고,
`quality` 검사는 macOS 실행이 채웁니다.

| 선택지 | 효과 |
| --- | --- |
| `--node <path>` | 그 주 버전의 설치 검사에 쓸 Node.js 실행 파일. 주 버전마다 반복합니다. 없으면 실행 중인 Node.js의 주 버전만 검사하고 다른 쪽은 NOT CHECKED입니다. |
| `--skip-docker` | Docker 검사를 NOT CHECKED로 남깁니다. |
| `--agent-run` | [에이전트 실행 시험](#에이전트-실행-시험)을 돌립니다. GitHub가 제공하는 Linux x64 러너에서만 돌고, 다른 호스트에서는 FAIL입니다. 이 선택지가 없으면 검사는 NOT CHECKED입니다. |
| `--quality=ci`(기본), `local`, `skip` | 전체 품질 검사 결과를 어디서 가져올지. 품질 기준을 보세요. |
| `--repo <checkout>` | 통합 브랜치 head에 분리(detached)한 워크트리 같은 다른 깨끗한 체크아웃을 이 관문으로 판정합니다. 기본값은 관문 자신의 체크아웃입니다. 이때 관문 자신의 체크아웃도 커밋되고 깨끗해야 하며, 결과에 그 커밋을 기록합니다. |
| `--eosa-ref <commit>` | `EOSA_PIN`의 기본값 대신 대조할 eosa 커밋(40자리 전체). [eosa 고정값](#eosa-고정값)을 보세요. 결과에 기록합니다. |
| `--only <id>,<id>` | 항상 도는 `candidate`와 `toolchain` 외에 이 검사들만 돌립니다. 나머지는 NOT CHECKED이고 판정은 `partial`입니다. `eosa`와 `homebrew-node`는 설치된 패키지를 쓰므로 설치 검사를 함께 고르세요. 설치 검사 없이 고른 `eosa`는 고정값만 대조합니다. |
| `--partial` | `merge`로 완성할 판정의 한 부분임을 표시합니다. 실패한 검사가 없으면 0으로 끝나지만 판정은 여전히 미완료입니다. |

### 두 호스트의 결과를 한 판정으로

Docker는 유지관리자 Mac 한 대에서 한 번에 하나씩 돌고, Linux는 별도 러너에서 돕니다. 개발 저장소의
수동 **Release gate** 워크플로는 GitHub 호스트 Linux 러너에서 Node.js 24와 26으로
`--agent-run --skip-docker --partial`, 그리고 필수 입력 `eosa_ref`를 `--eosa-ref`로 넘겨 관문을 돌리고 결과를 `release-gate-linux` 아티팩트로 올립니다. 이 워크플로는
기본 브랜치에 들어간 뒤부터 실행할 수 있습니다. 실행할 때 후보의 브랜치를 고릅니다. 관문은 그 브랜치 head의
커밋을 판정합니다. 새 후보 때문에 워크플로를 고치지 않습니다. Mac에서는 Docker를 포함해 관문을 돌리고, 같은 커밋의
결과를 합칩니다.

```sh
pnpm run release:gate --node /absolute/path/to/node24/bin/node --eosa-ref <eosa 커밋> --out /absolute/path/mac
node scripts/release-gate.mjs merge --out /absolute/path/candidate linux/result.json mac/result.json
```

합친 결과에서 어떤 실행이든 실패한 검사는 실패, 실패가 없고 하나라도 통과한 검사는 통과, 그 밖에는
NOT CHECKED입니다. `candidate`와 `toolchain`은 실행마다 자기 트리와 도구를 말하므로, 모든 실행이 통과해야
통과입니다. `merge`는 커밋이 다르거나(스냅샷·리허설 루트 커밋과 개발 커밋의 조합 포함), 스냅샷 매니페스트가
없는 스냅샷·공개 저장소 실행과 개발 저장소 실행을 섞거나, 관문 체크아웃이 다르거나 수정됐거나, eosa
고정값(eosa 커밋 포함)이 다르거나 `--eosa-ref`를 명시하지 않았거나(`options.eosa_ref_explicit`가 `true`가
아님), tarball·스냅샷 매니페스트가 다르거나, 이 관문이 모르는 검사를 담은 결과를 거절합니다. `agent-run` 검사가 통과했는데 `agent_run`의 커밋이 다르거나,
실행 링크가 없거나, 통과 기록이 아니거나, 고정한 Claude Code 버전마다 통과가 하나씩 있지 않은 결과도 거절합니다. 결과를 만든 관문
커밋의 깨끗한 체크아웃에서만 돌고, 합친 결과에 관문 커밋·eosa 고정값·tarball·에이전트 실행 기록·경고를 남깁니다.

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
합니다. SHA-256이 다르면 `merge`가 거절하고, 그 후보에는 통과 판정이 없습니다. `merge`는
빠진 실행을 알아낼 수 없으므로, 실패했거나 `--only`로 돌린 실행까지 그 커밋의 실행 결과를 모두 넣으세요.
통과한 실행만 골라 넣으면 흔들리는 검사가 가려집니다.

Linux 실행은 필수입니다. `agent-run` 검사는 Linux 워크플로만 할 수 있으므로, macOS 실행 하나만으로는
`incomplete`로 끝납니다. Linux 실행은 Linux에서의 패키지 설치와 eosa 검사도 더합니다. 그 밖의 Linux 제품
동작은 `quality` 검사가 요구하는 CI full 실행이 검사합니다.

### 에이전트 실행 시험

`agent-run` 검사는 설치된 Claude Code CLI를 goppi의 baseline과 paired 과정으로 실행합니다. goppi가 받는
버전(`src/runner/claude-code-native-versions.ts`의 `CLAUDE_CODE_NATIVE_VERSIONS`) 가운데 가장 오래된 것과 가장
새로운 것으로 한 번씩, 모두 두 번 돕니다. 두 실행은 차례로 돌고, 컨테이너와 후보 사본을 따로 씁니다. 한 버전의
실행이 실패해도 다른 버전은 돌고, 검사는 FAIL입니다. 내려받기에 실패하거나 SHA-256이 다르면 어느 버전도 돌지 않고
FAIL입니다. 그 사이의 버전은 여기에서 돌지 않습니다. 루프백
인터페이스의 가짜 공급자가 CLI에 응답합니다. 이 검사는 실제 공급자를 호출하지 않고, 계정이나 API 키를 쓰지
않습니다.

**커밋.** 검사는 관문이 판정하는 커밋을 시험합니다. 그 커밋을 `git archive`로 묶고, 컨테이너는 그 묶음의
파일을 실행합니다. 기록에 남는 SHA는 그 묶음에서 읽습니다. 워크플로 실행에서는 `GITHUB_SHA`도 그 커밋과
같아야 합니다. 워크플로에 커밋이나 브랜치를 적지 않으므로, 후보가 바뀌어도 파일을 고치지 않습니다.

**고정 값.** Claude Code 두 버전과 각각의 SHA-256, Node.js 이미지는 `scripts/release-gate.mjs`의 `AGENT_RUN`에
고정합니다. 두 버전이 후보의 목록에서 가장 오래된 버전과 가장 새로운 버전이 아니거나 목록이 순서대로가 아니면, 검사는 파일을 내려받기 전에
실패합니다. 빠른 검사(`quality:quick`)의 시험도 실패합니다. `.nvmrc`의 Node.js 버전에 맞는 고정 이미지가
없으면 검사는 실패합니다. 이때는 이미지를 추가합니다.

**격리.** 컨테이너에는 네트워크와 capability가 없고, 이미지는 읽기 전용입니다. 후보의 사본, 고정한 CLI 하나, 그
버전의 결과 디렉터리만 마운트합니다. 홈 디렉터리는 임시입니다. 시험도 외부 주소에 연결할 수 있으면 시작을 거부합니다.
검사는 sysctl이나 AppArmor 설정을 바꾸지 않습니다.

**호스트.** GitHub가 제공하는 러너가 아니면 검사는 명령을 시작하기 전에 거부합니다. GitHub는 작업이 끝나면 그
러너를 버립니다. 그래서 이 검사에서 도는 후보 코드는 자체 호스팅 러너, 그 Docker 데몬, 로그인 상태, 공용
`PATH`에 닿을 수 없습니다.

**기록.** `result.json`의 `agent_run`에는 `status`, `commit`(시험한 SHA), `run_url`, `node`, `image`,
`claude_code`가 있습니다. `claude_code`에는 버전마다 `version`, `status`(`passed`, `failed`, `not_run`), 시험 수
`tests`가 있습니다. `result.md`는 상태, SHA, 링크를 보여 줍니다. 결과의 `agent-run/<버전>/` 디렉터리에는 Vitest
보고서와 확인한 버전이 있습니다. 도중에 멈춘 실행은 `status: failed`로 남습니다. 묶음을
만들지 못했으면 `commit`은 `null`입니다.

### Ubuntu 설치 검사

이 검사는 개발 저장소에서만 실행한다.
체크아웃과 `v0.0.5` 이상 태그에서는 `--expect-refusal`의 기본값이 `yes`다.
설치 스크립트가 수정 전 Node.js 26을 거부하는지 확인할 수 없으면 검사가 실패한다.
이전 태그에는 기본값이 없다. `yes`나 `no`를 직접 지정하면 그 값을 사용한다.

## 기준

| ID | 무엇 | 어떤 명령으로 | 통과 조건 |
| --- | --- | --- | --- |
| `candidate` | 후보가 커밋 하나다 | 시작할 때와 마지막 검사가 끝난 뒤 다시 `git rev-parse HEAD`, `git status --porcelain --untracked-files=all`, `git config --bool core.sparseCheckout`, `git ls-files -v`, `git status --porcelain --ignored=matching` | 커밋되지 않았거나 추적되지 않는 파일이 없고, `node_modules/`·`dist/`·`qa-evidence/` 밖에 Git이 무시하는 파일이 없고(무시된 파일도 빌드·패킹·시험에 들어가기 때문. 관문 자신의 빌드·Docker·quality 단계는 이 세 곳과 시스템 임시 디렉터리에만 쓰므로 마지막 재확인에 걸리지 않는다), assume-unchanged나 skip-worktree 비트로 `git status`에서 감춘 파일이 없고, sparse 체크아웃이 아니며, 실행이 끝날 때 HEAD와 트리가 그대로다. `--repo`를 쓰면 관문 자신의 체크아웃도 두 시점 모두 같은 조건을 지켜야 한다(무시된 파일 규칙은 빼고. 추적되는 관문 코드만 돌기 때문). `node_modules/`가 lockfile과 맞는지는 검사하지 않는다. 결과에 커밋을 기록한다. |
| `toolchain` | 고정한 도구로 관문을 돌렸다 | `process.version`, `pnpm --version` | Node.js가 `.nvmrc`와, pnpm이 `packageManager`와 같다. |
| `docs` | 문서가 패키지와 맞는다 | `package.json`, 두 README, `CHANGELOG.md`, 지원하는 가장 낮은 Node.js 릴리스를 읽음 | 두 README의 호환 표가 이 버전을 고정한 eosa 버전과 짝짓고, Node.js 배지가 지원 주 버전(24와 26)을, 요구 사항 문장과 지원 표가 가장 낮은 릴리스(24.x, 또는 26.15.1 이상의 26.x)를 보여 주며(버전을 말하는 나머지 문장은 검사하지 않음), `engines.node`가 정확히 `^24.0.0 \|\| ^26.15.1`이고, CHANGELOG에 이 버전 항목이 있다. |
| `public-tree` | 공개 트리에 내부·비밀 자료가 없다 | `node scripts/public-snapshot.mjs build --commit <commit> --manifest <manifest> --out <temp>`. 매니페스트는 스키마가 `goppi.public_snapshot_manifest.v1`인, 커밋된 `release/<dir>/manifest.json` 하나 | 그런 매니페스트가 정확히 하나 있고(둘 이상이면 실패), 빌드가 0으로 끝나며 발견 항목이 0개다. 마커 검사는 모든 공개 경로와 본문에서 매니페스트가 나열한 마커만 찾는다: 매니페스트가 이름을 든 내부 단계 코드(문자와 숫자로 된 모든 짧은 코드는 아님), 내부 에이전트·역할명과 그 이름을 딴 결정 출처, 조정 식별자(`task_`, `ctx_`, `msg_`, `item_`, `dispatch_`, `term_` 뒤 16진수 12자리), 사설망 이름, 로컬 홈 경로, 호스트명, 비공개 저장소 이름, 철회한 제품명, 전자우편 주소, 개발 이력 링크, 매니페스트가 이름을 든 비밀값 형식(Anthropic, OpenAI 형식, GitHub, npm, AWS 액세스 키 ID, Slack, Google API, Hugging Face, GitLab, Stripe live 키, JSON Web Token, 개인 키 블록. 모든 비밀값 형식은 아님). 허용 목록은 검토한 합성 값만 정확히 허용한다. 같은 빌드가 제외 경로 참조, 패키지 스크립트, 워크플로 권한도 검사한다. |
| `install-node-24`, `install-node-26` | 패킹한 패키지가 지원 Node.js 주 버전마다 설치되고 Quickstart가 돈다 | `node scripts/pack-release.mjs` 한 번([tarball](#tarball) 참고), 그 뒤 주 버전마다 새 임시 홈과 프로젝트에서 `npm init --yes`, `npm install --ignore-scripts --no-audit --no-fund <tarball>`, `goppi --version`, `goppi --help`, `goppi try --human`, `goppi report --run try-1 --human` | 모든 명령이 0으로 끝나고, `--version`이 `@ntts9990/goppi <version> (code <16진수 12자리>)`를, `--help`가 `try`를 포함한 명령 목록을, `try --human`이 README의 Quickstart 결과 두 줄을 정확히 출력한다. 결과에 tarball SHA-256, 만든 명령, npm 버전과 각 Node.js 버전을 기록한다. |
| `eosa` | 고정 커밋의 eosa가 이 tarball을 고정하고, goppi 내보내기를 읽고 그에 대한 goppi 자신의 검증기 보고를 받아들인다 | 고정 eosa 커밋을 Git으로 가져온다. `fixtures/conformance/goppi-execution-v2/pins.json`을 읽는다. `release`의 버전·개발 커밋·tarball SHA-256과 고정한 goppi 교환 계약(`exchange_contract_path`, `exchange_contract_sha256`, 커밋된 색인 파일)을 후보와 대조한다. `release`가 없는 기존 0.0.3·0.0.4 핀은 최상위 `goppi_tarball_sha256`을 대조한다. 그다음 고정 커밋의 `eosa-core`와 `eosa`를 새 Python 3.12+ 가상환경에 pip로 설치하고 `pip freeze`에서 둘 다 고정 저장소·커밋으로 설치됐는지 확인한 뒤, Quickstart 실행을 `goppi run export-paired`로 v4 형식으로 내보내 `eosa check-result --exchange <export> --expected-manifest-sha256 <manifest.json의 SHA-256> --json`을 실행한다. goppi는 이 실행의 v1과 v2 내보내기를 거부한다. 그래서 Quickstart 프로젝트에서 예제 계획 `native-plan-authoring.json`을 `--for-self-improvement-gate`로 봉인하고 실행한다. 이 두 번째 실행을 v1과 v2 형식으로 내보내 각각 `eosa audit-trajectory --exchange <export> --goppi-executable <설치된 goppi> --json`을 실행한다. 세 내보내기마다 `goppi run verify-paired --input <export> --json`도 실행한다 | `pip freeze`에 `eosa-core`와 `eosa`가 고정 커밋으로 기록되고, `eosa --version`이 고정 버전을 출력하고(코드 번호는 있어도 없어도 되지만 `(code unknown)`은 안 된다), `check-result`가 0으로 끝나며 `status: passed`, `conclusion: human_review_required`이고 차이와 사유가 없다. 이 답은 관문이 계산한 SHA-256, 후보의 goppi 버전, 고정한 eosa 버전을 가리킨다. 기록된 `result`·`reason`·`stage`와 eosa가 계산한 값이 모두, 관문이 직접 읽은 `paired/result.json`과 같다. 두 번째 실행은 빠진 짝 없이 `better`로 끝난다. `verify-paired`는 `valid`와, goppi가 그 내보내기에 대해 알린 형식·매니페스트 digest·행 수를 보고한다. 각 감사가 0으로 끝나며 `goppi_trajectory_review.v3`(v1) 또는 `.v4`(v2), `state: analyzed`, `verifier_report_state: report_accepted`, `content_closure: verifier_reported_valid`, `verifier_source: operator_configured_executable`, 내보낸 paired 행 전부를 돌려준다. 감사 결과는 eosa가 설치된 goppi의 `run verify-paired`를 실행해 그 보고와 선택한 필드를 받아들였다는 뜻이며, eosa가 검증기의 정체를 확인하지는 않는다. 결과에 고정값과 `pip freeze`를 기록한다. 의존성은 해시로 고정하지 않는다. |
| `eosa-acceptance` | 교환 계약을 받아들인 eosa 커밋이 eosa `main`의 이력과 시험하는 eosa 커밋의 이력에 들어 있다 | `fixtures/exchange-contract/eosa-acceptance.json`에서 커밋을 읽는다. eosa `main`과 고정 eosa 커밋의 이력을 파일 내용 없이 Git으로 가져온다. | 두 이력에 모두 그 커밋이 있다. 파일이 없거나, 형식이 틀리거나, 다른 계약을 가리키면 FAIL이다. 두 이력 중 하나라도 그 커밋이 없거나, 고정 커밋이 eosa에 없어도 FAIL이다. eosa 저장소를 읽지 못하면 NOT CHECKED다. |
| `homebrew-node` | Homebrew Node.js 동작이 CHANGELOG와 맞는다 | Homebrew `node`가 설치된 macOS에서, 그 `node`로 설치된 CLI의 `try --json`을 빈 디렉터리에서 실행 | 그 버전 CHANGELOG의 알려진 한계가 이를 나열하는 동안(0.0.2와 0.0.3 포함)에는 `try`가 종료 코드 3과 `NODE_EXECUTABLE_LOCATION_DEPENDENT`로 거절하고 아무것도 쓰지 않아야 한다. 한계를 없앤 버전이 나열을 멈추면 `try`가 그 `node`로 종료 코드 0으로 끝나야 하며, 비정상 종료나 다른 실패는 검사 실패다. 어느 쪽이든 어긋나면 실패다. Homebrew `node`가 없거나 macOS가 아니면 NOT CHECKED이므로, 통과 판정에는 Homebrew `node`가 설치된 Mac이 필요하다. Homebrew Node.js 26은 26.15.1 이상이어야 하므로, 관문을 돌리기 전에 그 Mac에서 `brew upgrade node`를 실행한다. 그보다 낮은 26.x이면 `try`가 `NODE_VERSION_UNSUPPORTED`로 거부해 검사가 실패한다. |
| `docker` | 실제 Docker 관문 | `docker ps` 뒤 `sh docker/pi-1.8.0/build-and-inspect.sh`, `pnpm run test:docker`, `pnpm run test:e2e:docker`, `pnpm run test:e2e:task-run:docker`. 마지막 두 단계는 `GOPPI_ACCEPTANCE_TARBALL`로 관문의 tarball을 설치한다 | 모든 명령이 0으로 끝난다. 건너뛰었거나, 데몬에 닿지 못하거나, `dev.goppi.*` 레이블 또는 goppi 이미지의 컨테이너가 이미 돌고 있으면 NOT CHECKED. |
| `agent-run` | 받는 버전 가운데 가장 오래된 Claude Code와 가장 새로운 Claude Code가 이 커밋에서 네트워크 없이 가짜 공급자로 돈다 | `--agent-run`을 주면 고정한 Claude Code CLI 두 개마다 `git archive <commit>`의 파일과 `node_modules/` 사본을 준비하고, 고정한 Node.js 이미지에서 `--network none`으로 `tests/application/baseline-discovery.test.ts`와 `tests/application/live-execution/native-cycle.test.ts`에 Vitest를 실행한다. [에이전트 실행 시험](#에이전트-실행-시험) 참고 | 묶음의 커밋 ID가 후보와 같고, CLI마다 꼭 돌아야 하는 설치된 CLI 시험 두 개가 한 번씩 돌아 통과하고, 두 파일의 나머지 시험도 모두 통과한다. 한 CLI에서라도 시험이 빠지거나, 건너뛰거나, todo이거나, 실패하면 FAIL이다. 커밋, 호스트, CLI 체크섬이나 버전이 달라도 FAIL이다. 고정한 두 버전이 후보의 목록에서 가장 오래된 것과 가장 새로운 것이 아니어도 FAIL이다. `--agent-run`이 없으면 NOT CHECKED이며, 이는 통과가 아니다. |
| `quality` | 이 커밋에서 전체 품질 검사가 통과했다 | `--quality=ci`: `gh api`로 이 커밋의 GitHub Actions 실행을 읽음. `--quality=local`: `pnpm run quality:full` | `ci`: 이 정확한 커밋의 `CI` 워크플로 실행을 수동·자동 가리지 않고 모두, 최신 시도의 잡과 함께 목록의 모든 페이지를 읽는다. 목록을 끝까지 읽지 못하면 NOT CHECKED다. 하나라도 진행 중이면 NOT CHECKED이고, 어느 실행이든 실패·시간 초과·시작 실패한 잡이 있으면 다른 실행 결과와 상관없이 FAIL이다. 그 밖에는 끝난 실행 하나가 full 또는 acceptance 프로필을 돌렸을 때 통과한다: 제품 테스트 샤드가 실제로 돌아 성공했고, 병합된 제품 테스트 잡(`Product tests / Linux`, 공개 저장소에서는 `Full / Linux`)과 `Quality / Linux`가 성공했다. quick 실행은 전체 검사의 근거가 아니고, 취소된 실행도 근거가 아니다. pull request 실행은 이 커밋 자체가 아니라 기준 브랜치와 합친 결과를 검사하므로, 그 실패는 세지만 full 근거로는 쓰지 않는다. 실행을 다시 돌려 성공한 경우 이전 시도에서 실패·시간 초과(`timed_out`)·취소(`cancelled`, GitHub는 시간 한도에 걸린 잡도 `cancelled`로 기록함)된 잡은 경고로 남는다. 상태는 최신 시도가 정하지만, 경고 덕분에 흔들리거나 시간 초과된 잡이 가려지지 않는다. full 실행이 없거나 API를 읽지 못하면 NOT CHECKED. `local`: 명령이 0으로 끝난다. |

제품 시험에는 `tests/verifier/korean-verdict-regression.test.ts`가 들어갑니다. 합성 한국어 사례 37건과 영어 짝 36건을 검사합니다. 한글 문자 속성 사례에는 같은 조건의 영어 짝이 없습니다. 이 시험이 실패하면 `quality` 기준은 통과할 수 없습니다.

### 설치된 짝 검사

공개 `release.yml`은 릴리스 태그마다 `.github/workflows/published-pairs.yml`을 읽기 권한으로 두 번 부릅니다.

- **npm 게시 전.** `candidate-pairs`가 검증 job이 pack한 tarball로 확인합니다. 게시 job은 모든 짝이 통과해야
  시작합니다. 실패한 짝이 있으면 승인을 묻지 않고 npm에 아무것도 올라가지 않습니다.
- **게시 뒤.** `published-pairs`가 npm이 제공하는 tarball로 같은 짝을 확인합니다.

둘 다 `node scripts/check-published-pair.mjs release`를 실행합니다. 버전마다 확인할 짝은
`scripts/release-workflow.mjs`의 `RELEASE_PAIRS`에 있습니다. 목록이 없는 버전은 태그를 읽을 때 거절합니다.
`0.0.7`의 기본 짝은 `0.0.7/0.0.7`, `0.0.6/0.0.7`, `0.0.7/0.0.6`, `0.0.5/0.0.6`(goppi/eosa)이고, 후보 짝은 세
패키지가 모두 `0.0.7`입니다.

짝마다 별도의 임시 디렉터리에 설치합니다. 다음을 모두 만족해야 통과합니다.

- 이 릴리스의 goppi tarball이 태그에 적힌 SHA-256과 같습니다. npm에서 받은 goppi tarball은 npm이 기록한
  `integrity`와 맞습니다.
- PyPI가 정확한 버전의 eosa와 eosa-core를 제공하고, 그 버전을 철회(yanked)하지 않았으며, wheel이 PyPI가 적은
  SHA-256과 같습니다.
- 설치된 패키지들의 major.minor가 같고, 고정한 합성 교환 자료에서 eosa가 goppi 검증기 보고를 받아들입니다.
- 고정한 eosa 커밋의 교환 계약 사본이 자기 `pins.json`과 맞고, goppi 교환 계약의 파일·스키마·형식·예제를
  모두 담고 있습니다(더 새 eosa 계약 버전과 추가 `facts` 키는 허용합니다).
- 후보 짝은 세 버전이 모두 같고 eosa 자체의 설치 짝 검사도 통과합니다. `release`, `candidate_verification`,
  후보 fixture를 한 eosa 커밋에서 읽으며, 이 버전과 이 tarball을 가리켜야 합니다.

eosa 자체의 설치 짝 검사는 `uv`로 wheel을 설치합니다. 러너 이미지에는 `uv`가 없어서 워크플로가 먼저
`uv 0.13.13`을 설치합니다. 후보 짝을 손으로 확인할 때도 같은 버전을 설치합니다.

#### eosa 커밋을 어디에서 읽나

eosa 커밋은 릴리스 태그 메시지의 `eosa commit:` 줄입니다([태그 메시지](../RELEASING.ko.md#태그-메시지)).
워크플로 파일에는 적지 않습니다. eosa 커밋은 `release.source_commit`에 goppi 커밋을 기록하고, 관문은 그 값이
후보 커밋과 같아야 통과시킵니다. goppi 커밋에도 eosa 커밋을 적으면 두 해시가 서로를 담아야 하므로 만들 수
없습니다. 그래서 goppi 커밋, eosa 커밋, 태그 순서로 만듭니다. 태그는 주석 태그이고 태그 규칙이 갱신과 삭제를
막으므로, push한 뒤에는 값이 바뀌지 않습니다. 값은 합친 관문 결과의 `eosa_pin.commit`을 씁니다. 관문이 그
커밋을 goppi 커밋과 이미 대조했기 때문입니다.

이전 릴리스를 고정한 eosa 커밋을 적으면 npm 게시 전에 후보 짝이 실패합니다.

`0.0.7`용 eosa 커밋에는 fixture 디렉터리 `fixtures/conformance/goppi-execution-v2-candidate-007`도 있어야
합니다. eosa `0.0.6`부터 `scripts/check_goppi_installed_pair.py`는 기록에 적힌 goppi 버전이 맞는 디렉터리를
찾아 읽습니다.

#### 이 검사가 보이지 않는 것

검사는 tarball SHA-256과 eosa 커밋을 보고합니다. fixture나 검증기의 출처는 증명하지 않습니다. `0.0.7` tarball,
그것을 기록한 eosa 커밋, PyPI의 eosa `0.0.7`이 모두 있어야 `release` 명령의 `0.0.7` 결과가 나옵니다.
공개하지 않은 패키지로 짝 하나만 확인하려면 `release` 없이 `--goppi-tarball`, `--eosa-wheel`, `--eosa-core-wheel`을 줍니다. 릴리스 안내는
[eosa를 게시하기 전에](../RELEASING.ko.md#eosa를-게시하기-전에-짝-확인) 이렇게 확인합니다.

기본 짝은 정해 둔 v1 교환 자료 하나를 eosa가 읽고, 설치된 goppi 검증기의 보고를 받아들이는 것만 봅니다.
`goppi run export-paired`는 실행하지 않습니다. 그래서 새 goppi가 내보낸 파일을 옛 eosa가 읽는지는 보여 주지
않습니다.

### eosa 고정값

eosa `0.0.6`이 공개 기준입니다. `0.0.7` 후보에서는
`scripts/release-gate.mjs`의 `EOSA_PIN`이 [`ntts9990/eosa`](https://github.com/ntts9990/eosa)의
eosa 버전 `0.0.7`을 기대하되, 기본 커밋은 기록된 `0.0.2` 기준 커밋
`b4557d79b9ab92331a17b34253f763ba0e0ffad7`에 둡니다. `docs` 검사가 두 README의 eosa 버전을
`EOSA_PIN.version`에 묶습니다.

eosa는 `fixtures/conformance/goppi-execution-v2/pins.json`의 `release`에 출시 핀을 기록합니다.
관문은 `release.goppi_version`을 후보 패키지 버전과 대조합니다.
관문은 `release.source_commit`을 후보 개발 커밋과 대조합니다.
관문은 `release.tarball_sha256`을 관문이 만든 tarball의 바이트 해시와 대조합니다.
관문은 `release.exchange_contract_path`, `release.exchange_contract_sha256`과 커밋된 계약 색인 파일도
이 후보의 `fixtures/exchange-contract/contract.json`과 대조합니다.
최상위 `goppi_tarball_sha256`은 fixture 출처입니다. 출시 해시와 달라도 됩니다.
`release`가 잘못됐거나 값이 다르면 실패합니다. 이때 fixture 해시로 대체하지 않습니다.
기존 0.0.3·0.0.4 핀에 `release`가 없으면 최상위 해시를 대조합니다.
0.0.5부터 `release`가 없으면 실패합니다(유지관리자 결정(2026-12-17)).

`EOSA_PIN.commit`을 고치지 말고 확정한 eosa `0.0.7` 커밋을 `--eosa-ref <commit>`으로
넘기세요. 그러면 두 소스가 서로를 먼저 고정할 필요가 없으며, `0.0.7` 후보에서 `--eosa-ref`를 생략하면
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

0.0.5부터 후보는 다음 순서로 판정합니다.

1. 개발 커밋에서 후보 tarball을 만듭니다. tarball은 체크아웃 밖에 보존합니다.
2. Eosa 버전을 Goppi 버전과 맞춥니다. tarball·버전·개발 커밋·goppi의 `fixtures/exchange-contract/contract.json`(`--contract`)으로 출시 핀을 갱신합니다. 같은 tarball로 후보 자료 `goppi-execution-v2-candidate-<세 자리 패치 번호>`를 만듭니다. 방법은 [Producer compatibility](https://github.com/ntts9990/eosa/blob/main/CONTRIBUTING.md#producer-compatibility)에 있습니다. Eosa 변경을 PR 하나로 커밋합니다.
3. Goppi 관문에 Eosa 전체 커밋을 `--eosa-ref`로 전달합니다. 호스트마다 같은 값을 씁니다.
4. 관문 결과를 병합합니다. `result.json`의 `commit`과 `package.sha256`을 후보 커밋 및 보존한 tarball과 대조합니다.
5. 보존한 tarball에 Eosa 후보 검사를 실행합니다. 종료 코드 0과 `status: match`를 확인합니다.
6. 0.0.6부터 먼저 [빌드한 wheel로](../RELEASING.ko.md#eosa를-게시하기-전에-짝-확인) 새 Goppi나 새 Eosa가 들어가는 짝을 확인합니다. 그다음 Eosa를 PyPI에 공개합니다.
7. Goppi 태그를 만듭니다. 태그 메시지에 tarball SHA-256과 Eosa 커밋을 적습니다. [릴리스 단계](../RELEASING.ko.md#릴리스-단계)의 명령 하나가 보존한 tarball과 Eosa 커밋으로 [설치된 짝](#설치된-짝-검사)을 확인하고, 모두 통과할 때만 태그를 push합니다.

`--only eosa` 결과는 `partial`입니다. 전체 출시 통과를 뜻하지 않습니다.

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

스크립트는 담은 파일의 이름과 내용도 검사합니다. 저장소가 `release/<dir>/manifest.json`을 추적하면
담은 모든 파일에 `public-tree`의 규칙을 적용합니다. 지적이 있으면 스크립트는 파일, 줄, 표식을 보여
주고 멈춥니다. `dist/`의 파일은 Git에 없어서 `public-tree`가 읽지 않습니다. 스크립트는 이 파일을 적힌
그대로 읽습니다. 그다음 `\n`이나 `\u0041` 같은 문자열 이스케이프를 한 번 푼 글과 두 번 푼 글도
읽습니다. 원본 파일의 허용 항목은 번들에서도 유효합니다. 단, 그 원본의 `//#region` 주석과
`//#endregion` 사이에 있는 같은 글자에만 유효합니다. 번들러가 그 글자를 다른 원본 아래에 두면 원본
주석에서 이름을 빼거나 바꿉니다. 인라인 소스 맵은 내용이 인코딩되어 있어서 지적합니다.

스크립트는 매니페스트 경로, 파일 수, 지적 0건을 `public_check`로 보고합니다. 후보에 매니페스트가
있으면 관문은 이 보고가 없는 tarball을 거부합니다. 공개 저장소에는 매니페스트가 없습니다. 그래서 거기서는
스크립트가 `public_check: null`을 보고하고 안내를 출력합니다. 릴리스 워크플로는 여전히 개발 저장소에서
검사를 통과한 SHA-256만 게시합니다.

## 기준을 이렇게 둔 이유

- 유지관리자 결정(2026-12-09)이 최소 기준을 정했습니다: Node.js 24와 26에서 패킹한 패키지 설치와
  Quickstart, eosa의 goppi 내보내기 판독, 전체 검사와 실제 Docker 관문, 내부 식별자·비밀값에 대한 공개
  트리 검색, 동작과 맞는 문서. 위 표에서 각각 한 기준입니다.
- 다른 결과가 한 후보를 가리키려면 커밋된 한 트리와 고정 도구에서 나와야 하므로 `candidate`와
  `toolchain`을 더했습니다.
- `eosa`는 goppi가 쓰고 eosa가 읽는 paired 내보내기 형식을 각각 검사합니다. v4는 Quickstart 같은 일반
  비교의 형식입니다. goppi는 자기 개선 관문의 실행을 여전히 v1과 v2로 쓰므로, 검사가 그런 실행을 하나
  만듭니다. 모델은 호출하지 않고 1분쯤 걸립니다. v3는 eosa가 읽지 않으므로 이 검사에서 뺐습니다.
- `public-tree`는 별도 단어 목록 대신 공개 스냅샷 빌드를 재사용해, 무엇이 내부 자료인지 매니페스트
  하나가 정합니다. 테스트 이름의 "run coordinator" 같은 일반 공학 용어는 역할명이 아니므로 걸리지
  않습니다.

## 관문이 보증하지 않는 것

- 에이전트 실행 시험은 가짜 공급자를 씁니다. 공급자 인증, 청구, 답의 품질은 검사하지 않습니다.
- 모델을 시작하거나 유료 호출을 하지 않으므로, 모델 기반 baseline 내보내기나 검토한 operator-answer
  교환을 eosa로 읽는 경로는 검사하지 않습니다. 그 경로는 실제 실행이나 검토한 답변이 필요합니다.
- `quality` 검사는 그 커밋의 GitHub Actions 결과를 신뢰하며, 그 테스트를 다시 돌리지 않습니다. GitHub
  Linux 러너의 Docker 검사는 별도의 수동 `CI` 잡에 남습니다.
- 관문은 eosa 출시보다 먼저 돌므로 새 eosa 태그를 읽지 않습니다. `eosa-acceptance`가 찾는 커밋이 그 태그에
  들어 있는지와 관문이 시험한 eosa 커밋이 그 태그에 들어 있는지는 출시 워크플로의 검증 job이 확인합니다.
- `eosa-acceptance`와 검증 job의 `eosa-tag`는 eosa의 Git 이력만 읽습니다. 고정한 eosa 커밋이 goppi의 교환
  계약을 계속 담고 있는지는 관문의 `exchange_contract_sha256` 고정 확인, `scripts/check-published-pair.mjs`,
  그리고 게시 전 eosa의 `publish.yml`이 확인합니다.
- 합성 실행은 작업 흐름이 동작함을 보여 줄 뿐, 실제 에이전트·모델·하니스가 나아졌음을 보여 주지
  않습니다. Windows는 검사하지 않습니다.
