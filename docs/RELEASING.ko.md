# goppi 릴리스

`@ntts9990/goppi`를 npm에 게시하고 GitHub Release를 만드는 유지관리자를 위한 안내입니다.

[English](RELEASING.md) · **한국어**

릴리스는 손으로 합니다. 저장소 CI는 소스를 검증할 뿐 npm 패키지 게시, 태그 생성, GitHub Release 생성을
하지 않습니다. 현재 체크아웃은 `0.0.2`를 아직 게시하지 않은 소스 후보로 제안합니다. 이 버전 문자열,
초록 체크, 시험이나 draft PR 준비에 대한 이전 승인은 태그 push, npm 게시, GitHub Release, `latest`
채널 사용을 승인하지 않습니다. 이런 외부 작업마다 명시적인 릴리스 권한이 필요합니다. 이 안내는 저장소
공개 범위나 보안 설정을 바꾸지 않습니다.

## 한눈에

```text
1. 개발 저장소                 커밋 G에 대해 릴리스 관문 초록; result.json이 G와
                               package.sha256을 적음
2. eosa 릴리스                 같은 버전의 PyPI eosa와 eosa-core
3. 공개 저장소                 G의 스냅샷으로 만든 첫 커밋 P(같은 tree_digest);
                               P를 pack하면 package.sha256이 나옴
4. 태그 v<version> push        주석 태그, P에; GitHub Release 초안
5. Release(release.yml) 실행   검증 job: 태그 체크아웃, 한 번 pack, SHA-256을 sha256 입력값과
                               비교, 전체 관문과 인수 시험, 설치된 패키지로 tarball 확인
6. 환경 npm 승인               승인자가 실행의 sha256을 result.json과, push한 태그를 P와 대조
7. 게시 job                    같은 SHA-256 재확인, OIDC와 provenance로 npm publish
8. npm에서 되읽기              레지스트리 tarball의 SHA-256이 시험한 바이트와 같음
9. GitHub Release 공개         그 일치 확인과 같은 명령 안에서만
```

[릴리스 관문](release/RELEASE_GATE.ko.md)의 `package.sha256`이 게시해도 되는 유일한 바이트를
가리킵니다(유지관리자 결정(2026-12-10)). 소스 커밋들과 그 SHA-256은 시험한 바이트를 식별하고, 되읽은
해시가 같다는 것은 올린 바이트와 보관한 바이트가 같다는 것만 보입니다. 어느 쪽도 서명이나 게시자에 대한
독립 증명이 아닙니다. npm provenance는 릴리스 워크플로에서만 나옵니다.

워크플로는 하이픈이 있는 버전(프리릴리스)을 npm `next` 채널에, 나머지 버전을 `latest`에 게시합니다.
`0.0.2`에는 하이픈이 없으므로 그 실행은 `latest`에 게시하며, 실행을 시작하기 전에 안정판 `latest`
권한이 필요합니다.

## 한 번만 하는 설정

| 설정 | 위치 | 값 |
| --- | --- | --- |
| npm Trusted Publisher | npmjs.com의 `@ntts9990/goppi` 패키지 설정 | Owner `ntts9990`, 저장소 `goppi`, 워크플로 `release.yml`, 환경 `npm` |
| 환경 `npm` | 공개 저장소 설정, Environments | 필수 검토자 |
| `main` 브랜치 규칙 | 공개 저장소 설정, Rulesets | 필수 상태 체크 `Quality / Linux`, `Full / Linux`, `Packed runtime / macOS`(유지관리자 결정(2026-12-09)). 첫 CI 실행이 이 체크를 보고한 뒤 추가 |
| `v*` 태그 규칙 | 공개 저장소 설정, Rulesets | 갱신과 삭제 차단, 우회 대상 없음 |
| 비공개 취약점 신고 | 공개 저장소 보안 설정 | 켜고, 협업자가 아닌 계정에서 양식 확인 |

저장소에는 npm 토큰을 두지 않습니다. npm은 패키지에 등록한 `release.yml`에서 짧게 사는 OIDC 자격으로
온 게시만 받고, provenance를 자동으로 붙입니다. `main` 규칙 때문에 PR은 head에서 Linux quick·full
관문과 macOS packed-runtime 체크가 통과한 뒤에만 merge됩니다.

공개 npm 릴리스에는 저장소 쓰기 권한 없이 쓸 수 있는 비공개 보안 신고 경로가 필요합니다.
[보안 정책](../SECURITY.md)은 GitHub 비공개 취약점 신고를 안내하고 패키지에 들어 있으며, 두 README가
그 정책에 링크합니다. 유지관리자 권한만으로는 외부 사용자의 접근을 확인할 수 없고, 연락처를 묻는 공개
Issue는 비공개 신고 경로가 아닙니다.

### eosa와의 릴리스 순서

goppi와 짝 도구 eosa는 버전 번호를 함께 쓰고, goppi의 README, 고지문, 고정한 공통 증거 스키마 출처가
`github.com/ntts9990/eosa`에 링크합니다. 그래서 eosa가 먼저입니다. 같은 버전의 PyPI `eosa`와
`eosa-core`를 게시한 다음에만 goppi 공개 저장소와 npm `@ntts9990/goppi`를 공개합니다.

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

이 안내는 P가 공개 저장소의 루트 커밋인 첫 공개 버전 `0.0.2`를 다룹니다. 이 안내를 넣는 커밋처럼 공개
`main`에 나중에 생긴 커밋은 그 P를 바꾸지 않습니다. 이후 버전은 그 버전을 담은 공개 `main`의 검토한
커밋에서 릴리스합니다. `check-commit`은 루트 커밋을 요구하므로 거기에는 쓰지 않고, 그 커밋에서 pack한
tarball SHA-256이 관문의 `package.sha256`과 같다는 것이 그 커밋을 G와 잇습니다.

### 후보 고정

개발 저장소에서 검토한 커밋의 깨끗한 체크아웃을 씁니다. pack 전에 manifest, changelog, support matrix,
quickstart, native evaluation 안내, 보안 정책이 의도한 버전에 합의해야 합니다. changelog의 `0.0.2`
항목은 최종 같은 바이트 릴리스 결정 전까지 candidate로 둡니다. 실제 릴리스 날짜는 승인된 최종 노트
커밋에서만 적고, 그 바뀐 커밋에서 검증을 다시 한 뒤 pack합니다.

`.nvmrc`의 Node `26.14.0`과 pnpm `9.15.9`를 쓰고 다음 명령의 출력을 남깁니다.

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
export GOPPI_RELEASE_GATE_RESULT GOPPI_RELEASE_GATE_SHA256 GOPPI_RELEASE_GATE_COMMIT
```

최종 관문 실행은 `--eosa-ref`로 eosa 커밋을 적고, 관문의 `eosa` 검사는 그 커밋이 이 tarball의 SHA-256을
고정하지 않으면 실패합니다. [eosa 고정값](release/RELEASE_GATE.ko.md#eosa-고정값)을 보세요. 관문은
고정한 그 커밋에서 eosa를 설치합니다. eosa가 PyPI에 올라간 뒤 PyPI 릴리스를 고정하도록 바꾸는 것은 관문
코드 변경이며 관문을 새로 실행해야 합니다.

### 이름과 짝 도구 릴리스 확인

공개 저장소를 만들기 전에 확인합니다.

- goppi의 README, 고지문, 스키마 출처가 링크하므로 `github.com/ntts9990/eosa`가 열리는지 확인합니다.
- PyPI에 goppi와 짝을 이루는 버전의 `eosa`와 `eosa-core`가 있고, 두 README가 이 goppi 버전을 그 eosa
  버전과 짝지어 적는지 확인합니다(릴리스 관문의 `docs` 검사).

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

공개 저장소 클론에서 P를 체크아웃합니다. 공개 `main`에는 나중 커밋이 있어 새로 clone한 HEAD는 P가
아니므로, 루트 커밋으로 옮기고 HEAD에 부모가 없는지 확인합니다.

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

모든 단계는 위에서 정한 변수로, P에 있는 공개 클론에서 실행합니다.

1. 릴리스 결정이 G, P, 이 tarball SHA-256을 적고 있는지, 같은 버전의 eosa가 PyPI에 있는지, `origin`이
   공개 저장소인지(`git remote get-url origin`) 확인합니다.
2. P에 주석 태그를 만들고 메시지에 tarball SHA-256과 검증 요약을 넣은 뒤, 그 태그를 그대로 push합니다.

   ```sh
   git tag --annotate "$GOPPI_RELEASE_TAG" "$GOPPI_RELEASE_COMMIT"
   git push origin "refs/tags/$GOPPI_RELEASE_TAG"
   ```

3. 어느 릴리스 표면도 알리기 전에 태그와 첨부 바이트를 확인할 수 있도록 GitHub Release를 초안으로
   만들고, GitHub에서 초안 첨부 파일을 내려받아 SHA-256이 보관한 후보와 같은지 확인합니다.

   ```sh
   if test "$GOPPI_RELEASE_PRERELEASE" = 1; then
     gh release create "$GOPPI_RELEASE_TAG" "$GOPPI_RELEASE_TARBALL" --draft --prerelease --latest=false --verify-tag --notes-from-tag
   else
     gh release create "$GOPPI_RELEASE_TAG" "$GOPPI_RELEASE_TARBALL" --draft --verify-tag --notes-from-tag
   fi
   GOPPI_GH_READBACK_DIR="$(mktemp -d)"
   gh release download "$GOPPI_RELEASE_TAG" --pattern "$GOPPI_RELEASE_PACKAGE" --dir "$GOPPI_GH_READBACK_DIR"
   GOPPI_READBACK_TARBALL="$GOPPI_GH_READBACK_DIR/$GOPPI_RELEASE_PACKAGE"
   export GOPPI_READBACK_TARBALL
   node --input-type=module -e 'import { createHash } from "node:crypto"; import { readFile } from "node:fs/promises"; const digest = (bytes) => createHash("sha256").update(bytes).digest("hex"); const expected = digest(await readFile(process.env.GOPPI_RELEASE_TARBALL)); const actual = digest(await readFile(process.env.GOPPI_READBACK_TARBALL)); if (actual !== expected) throw new Error(`read-back SHA-256 mismatch: ${actual} != ${expected}`); console.log(actual)'
   ```

4. 공개 저장소의 GitHub Actions에서 **Release**(`release.yml`)를 손으로 실행합니다. `tag`에는 push한
   태그를, `sha256`에는 합친 `result.json`의 `package.sha256`을 넣습니다. 실행을 시작하는 것은 검증이
   아니라 외부 게시입니다.
5. **Verify release tarball**을 기다립니다. 이 job은 태그를 체크아웃하고, `.nvmrc`의 정확한 Node
   버전과 `package.json`에 맞는 태그를 요구하며, 깨끗한 체크아웃에서 `scripts/pack-release.mjs`로
   tarball 하나를 만들어 SHA-256이 `sha256`과 다르면 실패합니다. 이어서 전체 관문과 인수 시험 단계를
   돌리고, tarball을 설치된 패키지로 확인한 뒤 `npm-package` 산출물로 30일 보관합니다.
6. 두 확인이 모두 맞을 때만 `npm` 배포를 승인합니다(유지관리자 결정(2026-12-10)).
   - 통과한 **Verify release tarball** job의 step summary에 pack한 tarball의 JSON이 나옵니다. 그
     `sha256`이 `GOPPI_RELEASE_GATE_SHA256`과 같아야 합니다. job은 그 값이 실행의 `sha256` 입력값과도
     같을 때만 통과하므로, 입력값이 `result.json`과 맞았다는 뜻입니다.
   - push한 태그가 P를 가리킵니다.

     ```sh
     test "$(git ls-remote origin "refs/tags/$GOPPI_RELEASE_TAG^{}" | cut -f 1)" = "$GOPPI_RELEASE_COMMIT" && echo "tag $GOPPI_RELEASE_TAG names $GOPPI_RELEASE_COMMIT"
     ```

7. **Publish to npm**은 npm 11.5.1 이상을 요구하고, 내려받은 산출물에서 같은 SHA-256을 확인하며,
   tarball 자신의 `package.json`에서 버전을 읽어 태그와 같은지 확인한 뒤, 짧게 사는 OIDC 자격으로
   [한눈에](#한눈에)의 채널에 `npm publish --access public`을 실행합니다.
8. 레지스트리 tarball을 되읽어 내려받고 SHA-256이 다시 정확히 같은지 확인합니다. GitHub 초안은 그 일치
   확인과 같은 `&&` 명령 안에서만 공개됩니다.

   ```sh
   GOPPI_NPM_TARBALL_URL="$(npm view "@ntts9990/goppi@${GOPPI_RELEASE_VERSION}" dist.tarball)"
   GOPPI_NPM_READBACK_DIR="$(mktemp -d)"
   GOPPI_READBACK_TARBALL="$GOPPI_NPM_READBACK_DIR/$GOPPI_RELEASE_PACKAGE"
   export GOPPI_NPM_TARBALL_URL GOPPI_NPM_READBACK_DIR GOPPI_READBACK_TARBALL
   curl --fail --location --silent --show-error "$GOPPI_NPM_TARBALL_URL" --output "$GOPPI_READBACK_TARBALL"
   node --input-type=module -e 'import { createHash } from "node:crypto"; import { readFile } from "node:fs/promises"; const digest = (bytes) => createHash("sha256").update(bytes).digest("hex"); const expected = digest(await readFile(process.env.GOPPI_RELEASE_TARBALL)); const actual = digest(await readFile(process.env.GOPPI_READBACK_TARBALL)); if (actual !== expected) throw new Error(`read-back SHA-256 mismatch: ${actual} != ${expected}`); console.log(actual)' &&
     if test "$GOPPI_RELEASE_PRERELEASE" = 1; then
       gh release edit "$GOPPI_RELEASE_TAG" --draft=false --prerelease --latest=false
     else
       gh release edit "$GOPPI_RELEASE_TAG" --draft=false --latest
     fi
   ```

9. 레지스트리 메타데이터를 되읽고, 새 임시 소비자에 정확한 버전을 설치해 설치된 CLI가 의도한 버전을
   보고하는지 확인합니다.

   ```sh
   npm view "@ntts9990/goppi@${GOPPI_RELEASE_VERSION}" version dist.tarball --json
   GOPPI_RELEASE_SMOKE_DIR="$(mktemp -d)"
   export GOPPI_RELEASE_SMOKE_DIR
   (cd "$GOPPI_RELEASE_SMOKE_DIR" && npm init --yes)
   (cd "$GOPPI_RELEASE_SMOKE_DIR" && npm install --ignore-scripts --no-audit --no-fund "@ntts9990/goppi@${GOPPI_RELEASE_VERSION}")
   "$GOPPI_RELEASE_SMOKE_DIR/node_modules/.bin/goppi" --version
   ```

10. GitHub Release 태그가 `GOPPI_RELEASE_COMMIT`(P)을 가리키는지, 첨부 파일 해시가 보관한 tarball과
    같은지, 릴리스 노트가 같은 버전, 커밋, 검증 범위, 알려진 한계를 적는지 확인합니다.

### 워크플로 없이 게시

워크플로가 기본 경로입니다. 로컬 게시는 같은 tarball과 같은 릴리스 관문 SHA-256을 쓰지만 npm
provenance를 만들지 않으므로, 그런 패키지를 provenance가 붙었다고 설명하지 않습니다. 4~7단계 대신
실행합니다. 확인과 `npm publish`는 한 `&&` 명령입니다. `GOPPI_RELEASE_GATE_SHA256`이 비었거나 다르면
확인이 예외를 내고, `set -e`가 없는 셸에서도 `npm publish`는 실행되지 않습니다.

```sh
node --input-type=module -e 'import { createHash } from "node:crypto"; import { readFile } from "node:fs/promises"; const expected = process.env.GOPPI_RELEASE_GATE_SHA256 ?? ""; if (!/^[0-9a-f]{64}$/.test(expected)) throw new Error("GOPPI_RELEASE_GATE_SHA256 is empty or not a SHA-256"); const actual = createHash("sha256").update(await readFile(process.env.GOPPI_RELEASE_TARBALL)).digest("hex"); if (actual !== expected) throw new Error(`tarball SHA-256 ${actual} does not match the release gate SHA-256 ${expected}`); console.log(actual)' &&
  npm publish "$GOPPI_RELEASE_TARBALL" --access public --tag "$GOPPI_RELEASE_CHANNEL"
```

## 실패했을 때

모든 실패는 통과로 고쳐 쓰지 말고 릴리스 증거로 보존합니다. goppi와 eosa는 버전 번호를 함께 쓰므로, 새
goppi 버전이 필요한 수정에는 그 버전의 eosa가 먼저 PyPI에 있고, 두 README가 둘을 짝지어 적고, 새 tarball을
고정한 eosa 커밋과 새로 초록인 릴리스 관문이 있어야 합니다.

- **npm 게시 전 불일치.** 멈춥니다. 소스를 고치는 동안 GitHub Release는 초안으로 두고, 새 tarball을
  만들어 검증합니다. 바뀐 바이트에 이전 검증 결과를 쓰지 않고, `sha256`을 실패한 실행의 오류 메시지나
  step summary에서 가져오지 않습니다.
- **Verify release tarball 실패.** 아무것도 게시되지 않았습니다. `package.json`과 맞지 않는 태그,
  깨끗하지 않은 체크아웃, 입력값과 다른 SHA-256, 실패한 관문 단계는 모두 게시 job 전에 실행을
  멈춥니다. `sha256` 입력값만 틀렸다면 `result.json`의 값으로 새 실행을 시작합니다. 그 밖에는 PR로
  원인을 고칩니다. 그 수정은 자기 릴리스 관문이 초록이어야 하는 새 후보입니다.
- **태그가 다른 커밋을 가리킴.** 나중에 잘못 승인되지 않도록 대기 중인 `npm` 배포를 거절합니다.
  태그를 강제로 옮기지 않습니다.
  - npm에 그 버전이 아직 없으면 버전을 지킵니다. `v*` 태그 규칙은 태그 삭제를 막고 우회 대상이 없으므로,
    정정에는 기록한 유지관리자 결정이 필요합니다. 그다음 저장소 관리자가 그 정정에만 우회 대상을
    추가하거나(또는 규칙을 끄고), 초안 GitHub Release와 원격 태그를 지운 뒤 규칙을
    [한 번만 하는 설정](#한-번만-하는-설정)대로 되돌리고, 로컬 태그를 지웁니다. 그리고 릴리스 단계 2부터
    P에서 다시 합니다.

    ```sh
    gh release delete "$GOPPI_RELEASE_TAG" --yes
    git push origin --delete "refs/tags/$GOPPI_RELEASE_TAG"
    git tag -d "$GOPPI_RELEASE_TAG"
    ```

  - npm에 그 버전이 이미 있으면 태그는 그대로 둡니다. 정정은 eosa와 함께 다음 버전으로,
    [단계별 실행 위치](#단계별-실행-위치)에 적은 대로 공개 `main`의 커밋에서 릴리스합니다.
- **`npm` 배포 거절.** 게시 job이 실행되지 않고 아무것도 게시되지 않습니다. 나중에 게시하려면 같은
  태그와 `sha256`으로 새 실행을 시작합니다. 그 검증 job은 다시 pack하고 같은 SHA-256에 이르러야 합니다.
- **Publish to npm 실패.** 먼저 npm에 그 버전이 있는지 확인합니다. 업로드가 받아들여졌다면
  `npm view "@ntts9990/goppi@${GOPPI_RELEASE_VERSION}" version`이 버전을 출력합니다. 출력하면 다시
  실행하지 말고 8단계 되읽기로 갑니다.
  - Trusted Publisher 설정이 [한 번만 하는 설정](#한-번만-하는-설정)과 달라 npm이 OIDC 게시를
    거부했거나 레지스트리가 일시적으로 실패했다면, 설정이 원인이면 고친 뒤 `npm-package` 산출물이 남아 있는 동안
    같은 실행에서 **Re-run failed jobs**를 씁니다. 게시 job이 같은 산출물로 다시 실행되며 `npm` 승인을
    다시 요청합니다.
  - npm이 11.5.1보다 오래됐거나, 게시 job이 다른 SHA-256이나 태그와 맞지 않는 버전을 찾았다면 다시
    실행하지 않습니다. 같은 Node, 산출물, 태그는 똑같이 실패합니다. 멈추고 npm 게시 전 불일치로 다뤄
    소스를 고칩니다.
- **이미 npm에 있는 버전.** npm은 같은 이름과 버전의 두 번째 게시를 unpublish 뒤에도 받지 않습니다.
  고친 바이트에는 eosa와 함께 새 버전이 필요합니다.
- **npm 되읽기 불일치, 또는 게시한 버전이 안전하지 않거나 쓸 수 없음.** GitHub Release는 되읽기 일치와
  같은 명령 안에서만 공개되므로 초안으로 남습니다. npm 버전은 고친 바이트로 바꿀 수 없습니다. 그 버전을
  deprecate하고, 고른 채널이 있었다면 기록한 정확한 대상으로 되돌리고, 새로 생긴 채널이었다면 지운 뒤,
  eosa와 함께 고친 새 버전을 준비합니다.

  ```sh
  npm deprecate "@ntts9990/goppi@${GOPPI_RELEASE_VERSION}" "Deprecated after release verification failed; use the replacement named in the release notes."
  if test "$GOPPI_RELEASE_CHANNEL_PREEXISTED" = 1; then
    npm dist-tag add "@ntts9990/goppi@${GOPPI_PREVIOUS_CHANNEL_VERSION}" "$GOPPI_RELEASE_CHANNEL"
  else
    npm dist-tag rm @ntts9990/goppi "$GOPPI_RELEASE_CHANNEL"
  fi
  ```

- **공개한 GitHub Release에 문제가 있음.** 분명히 표시하고 대체 릴리스를 링크합니다. 저장소 불변성
  때문에 초안 상태나 첨부 파일을 바꿀 수 없으면 정정 노트나 대체 릴리스를 냅니다. 태그를 강제로 옮기거나,
  첨부 파일을 바꾸거나, 증거를 지우거나, 원래 바이트가 통과한 것처럼 보이게 하지 않습니다.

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
- [GitHub: About rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/about-rulesets)
- [GitHub: Configuring private vulnerability reporting for a repository](https://docs.github.com/en/code-security/how-tos/report-and-fix-vulnerabilities/configure-vulnerability-reporting/configure-for-a-repository)
- [GitHub: Managing releases in a repository](https://docs.github.com/en/repositories/releasing-projects-on-github/managing-releases-in-a-repository)
