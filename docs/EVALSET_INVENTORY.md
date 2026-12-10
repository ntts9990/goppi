# Evalset inventory workflow

`goppi evalset inventory`는 초기화된 goppi 프로젝트에서 별도의 로컬 Git 이력을 읽어 평가 태스크
후보 초안을 만드는 authoring 작업이다. 원본 저장소에 대해서는 읽기 전용이고, 현재 goppi 프로젝트에는
아래 private artifact를 쓴다. 각 후보의 커밋 메타데이터, 변경 경로와 canonical raw diff는 digest 계산 동안만
읽는다. 과거 코드를 체크아웃하거나 실행하지 않으며, 원본 저장소에 쓰기를 시도하지 않는다.

```sh
goppi evalset inventory --repo /absolute/path/to/repository --limit 20 --json
```

`--repo`와 `--limit`은 필수다. `--limit`은 현재 `HEAD`에서 최근 순으로 읽을 커밋 수이며 1부터
40까지의 정수다. merge와 root commit을 포함하고 working tree, index, untracked 변경은 읽지 않는다.
옵션 누락, 중복, 빈 값과 알 수 없는 옵션은 거부된다. 빈 저장소나 필요한 객체를 읽을 수 없는 저장소는
부분 결과 없이 실패한다.
프로젝트에는 현재 버전의 `.goppi/config.json`이 미리 있어야 한다.
이 명령은 partial clone에서 누락 객체를 자동 fetch하지 않도록 `--no-lazy-fetch`를 사용하므로
[Git 2.45 이상](https://github.com/git/git/blob/f78ce2f7b6df702f93d40b85d6bda92a3f65da79/Documentation/RelNotes/2.45.0.adoc#L254-L255)이
필요하다. 더 오래된 Git에서는 읽기 전용 계약을 약화시키는 fallback 없이 거부된다.

실행 파일은 ambient `PATH`에서 찾지 않는다. 기본 탐색은 `/opt/homebrew/bin/git`,
`/usr/local/bin/git`, `/usr/bin/git`의 고정된 후보만 사용하고 `--no-lazy-fetch` 지원 여부를 먼저
확인한다. 호스트가 다른 위치의 Git을 신뢰한다면 절대 경로를 `GOPPI_GIT_EXECUTABLE`에 명시할 수 있다.
상대 경로, 실행 불가능한 파일과 canonical regular file이 아닌 대상은 거부된다.

각 Git 호출은 최대 15초이며 inventory의 Git 읽기 단계 전체는 단조 시계 기준 60초와 누적 출력
64 MiB를 공유한다.
하나라도 초과하면 부분 inventory를 반환하거나 저장하지 않는다. diff digest는 patch 렌더링이 아니라
rename·relative path·정렬 설정을 끈 NUL 구분 raw object diff에서 계산하므로 `core.abbrev` 같은 로컬
표시 설정에 따라 바뀌지 않는다.
과제 작업공간의 Git은 Goppi가 만든 git 디렉터리에서만 돈다. 작업공간을 만드는 init·add·write-tree·commit은
작업공간 옆의 owner 전용 staging 디렉터리에서 하고, 확인을 마친 뒤 rename 한 번으로 그 `.git`을 게시한다.
작업공간 검사는 작업공간 옆에 owner 전용으로 만든 bare git 디렉터리에서 한다. 그 config는 Goppi가 쓰고, 작업공간의
HEAD·ref·index는 바이트로 복사하며, 객체는 `objects/info/alternates`로 읽기만 한다. 작업공간 `.git`의
config는 `git config --file <사본> --no-includes -z --list`로 데이터로만 읽고 remote·include·저장소 형식을
Goppi가 판정한다. 그래서 Git은 작업공간이 쓴 config·hook·attributes를 따르지 않고, 검사 디렉터리에는 작업
트리가 없어 `status`처럼 작업 트리를 다시 읽는 명령이 돌지 않는다. 원본 저장소를 읽는 명령은 여전히 그
저장소의 `.git`을 git 디렉터리로 쓴다.
저장소 로컬 `core.fsmonitor` helper, hook(디렉터리 hook과 Git 2.54의 설정 hook `hook.<name>.command`
둘 다), external diff, 그리고 커밋 서명 검증(`log.showSignature`·`gpg.program`)은 Goppi가 시작하는
모든 Git 프로세스의 공통 read-only Git 환경(`readOnlyGitEnvironment()`)에서 비활성화한다. 이 환경의
`GIT_CONFIG_COUNT` 값은 저장소 config와 그 include보다 우선한다. 디렉터리 hook은
`core.hooksPath=/dev/null`이, 설정 hook은 githooks(5)의 모든 hook event에 둔 `hook.<event>.enabled=false`가
끈다(출시본 Git 2.56.1까지 event 스위치는 디렉터리 hook을 끄지 않고, 저장소가 event와 같은 이름의 hook을
정의하면 그 이름의 hook 하나만 끄는 스위치로 약해진다). 이 환경은 원본 저장소 읽기의 방어이고, Goppi가
만든 git 디렉터리에서는 그 디렉터리를 찾아낸 같은 사용자 프로세스에 대한 둘째 층이다. textconv는 driver
이름이 임의라 설정으로 끌 수 없으므로 diff·서명을 읽는 명령이 `--no-ext-diff --no-textconv --no-show-signature`를
함께 넘긴다. 거부 목록이라 Git 새 판이 더하는 실행 키나 hook event는 별도로 막아야 한다.

## 생성물

명령은 다음 private project artifact를 canonical JSON으로 기록한다.

- `.goppi/evalset/inventory/<inventory-sha256>.json`
- `.goppi/evalset/candidates/<draft-sha256>.json`

파일명은 각 객체의 전체 SHA-256 digest에서 나온다. 같은 입력을 다시 실행하면 같은 바이트와
경로를 재사용하고, 같은 경로에 다른 바이트가 있으면 불변성 충돌로 거부한다. 쓰기 전에 모든 목적지의
기존 충돌을 검사하지만, 외부 동시 쓰기까지 묶는 다중 파일 트랜잭션을 주장하지 않는다. 디렉터리는
`0700`, 파일은 `0600`으로 강제한다. private artifact의 commit metadata allowlist는 commit/parent ID,
commit 시각, 변경 파일 수이며, 제목·raw diff·변경 경로는 digest로만 남긴다. 원본 저장소 경로, raw
diff 바이트 또는 verifier material은 저장하지 않는다. CLI 결과에도 프로젝트 상대 경로와 digest만
포함하며 성공·실패 결과에 원본 값을 싣지 않는다.

`repository_digest`는 canonical local path에서 만든 **로컬 locator identity**다. 저장소 내용,
Git 관계, provenance 또는 독립 검증을 인증하지 않는다. 실제 calibration에서 필요한 commit/tree
binding과 verifier provenance는 별도의 봉인 계약으로 제공해야 한다.

원본 입력이 Git 저장소의 하위 디렉터리나 심볼릭 링크여도, 명령은 canonical Git top-level을 먼저
확인한다. 그 top-level이 현재 goppi 프로젝트와 같거나 현재 프로젝트를 포함하면, 원본과 artifact
저장소가 겹치므로 artifact를 쓰기 전에 `EVALSET_SOURCE_PROJECT_OVERLAP`으로 거부한다. 반대로 원본
저장소가 프로젝트 아래의 별도 디렉터리인 경우에는 artifact 경로가 원본 밖이므로 허용한다.

## 사람 검토 경계

생성된 task draft는 `metadata_only`이며 `pending_human_review` 상태다. 다음 검토를 통과했다는
주장을 포함하지 않는다.

- 태스크와 평가 대상 간 leakage 검토
- 재현 가능한 기준선 실패와 후보 성공의 독립 확인
- 패치·하네스 작성자와 분리된 verifier provenance 및 판정 계약 확인
- explore/confirm 분할 및 재사용 정책에 대한 사람 승인. 같은 저장소 이력을 임의 분할했다는 사실만으로
  confirm 독립성이 생기지 않으므로 시간·프로젝트·labeler 분리와 최적화 전 봉인을 별도로 입증해야 한다.

명령 결과는 항상 `human_review: required`, `merge_authorized: false`,
`revert_authorized: false`를 유지한다. 여기서 `execution_attempted: false`는 Git 읽기 프로세스가 아니라
후보/과거 코드를 실행하지 않았다는 뜻이다. `source_write_attempted: false`와 함께 이 명령이 해당 동작을
요청하지 않았음을 나타내며, 외부 프로세스가 동시에 원본을 변경하지 않았다는 포괄적 증명은 아니다.
