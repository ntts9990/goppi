# 피드백과 기여

Goppi는 [Apache License 2.0](LICENSE)으로 배포합니다. 별도로 명시하지 않는 한,
프로젝트에 포함하려고 제출한 기여에도 같은 라이선스가 적용됩니다.

Goppi의 현재 범위는 npm에 게시된 Apache-2.0 `@ntts9990/goppi` `0.0.6`입니다. 먼저 [첫 실행](docs/QUICKSTART.md)과
[지원 범위](docs/SUPPORT_MATRIX.md)를 확인하세요.

버그를 보고할 때는 `goppi --version` 출력과 설치 경로(npm 게시본, 소스 커밋, 관리자가 준 후보
tarball이면 그 SHA-256),
OS·Node 버전(Docker 경로라면 Docker 버전도 포함), 실행 명령, 기대 결과와 실제 오류
코드를 적어주세요. [GitHub Issues](https://github.com/ntts9990/goppi/issues/new/choose)의
버그 양식을 사용합니다.
키·`.env`·원본 모델 출력·개인 평가셋·전체 `.goppi` 디렉터리를 첨부하지 마세요. 가능하면 합성 예제로
줄여 재현하고, 보안 문제는 [보안 제보 안내](SECURITY.md)를 따르세요.

변경은 관측된 문제와 회귀 근거를 먼저 설명하는 작은 PR을 선호합니다.
[개발 정책](docs/ENGINEERING_POLICY.md)을 기준으로 기존 구현의 소유 모듈을 재사용하고,
리팩토링 전 동작을 테스트로 고정한 뒤 변경 후 재검증합니다. 같은 문제에 별도의 parser·writer·runner를
추가하려면 기존 방식이 맞지 않는 구체적인 이유를 남겨주세요.

소스 빌드와 검사에는 Node 26의 **26.15.1 이상**(`.nvmrc`는 26.15.1) 또는 Node 24의 **24.11.0 이상**과 pnpm
9.15.9가 필요합니다. 설치된 CLI는 Node 24.x 전체와 26.15.1 이상의 26.x에서 동작하지만, 빌드 도구(tsdown)가 Node 24에서는
24.11.0 이상을 요구합니다. 검증 명령과 런타임 버전은 [로컬 CI](docs/LOCAL_CI.md)와
[goppi-preflight](.agents/skills/goppi-preflight/SKILL.md)가 관리합니다. 변경 범위에 맞는
fresh gate를 실행하고 명령·결과·건너뛴 검사·검토 근거를 PR에 기록하세요. Docker 변경은 해당
별도 검증이 필요하며, 모델 API 호출 없는 기본 native 검증과 구분합니다.
goppi와 eosa가 주고받는 파일 형식을 바꾸면 [교환 형식 계약](docs/EXCHANGE_CONTRACT.md)의 절차를 따릅니다.
품질 평가는 범위와 한계를 함께 표시합니다.
테스트 통과만으로 사용자 성과나 경쟁 우위를 주장하지 않습니다.

관리자 [@ntts9990](https://github.com/ntts9990)가 후보의 재현 가능한 설치·실행·보고서 문제를
GitHub Issues에서 확인합니다. 응답 SLA나 모든 기능 요청 수용은 약속하지 않습니다.
지원 환경의 재현 가능한 사용 차단 문제를 우선합니다.

## 검증한 후보를 전달할 때

저장소 루트에서 **아직 없는 출력 디렉터리**를 지정하면 테스트한 tarball을 그대로 보관합니다.

```sh
GOPPI_PREVIEW_EVIDENCE_DIR=qa-evidence/preview-candidate-local pnpm run test:e2e:preview
```

부모 디렉터리는 자동으로 준비합니다. 기존 출력 디렉터리·파일·심볼릭 링크는 평가 실행 전에
거부하며 덮어쓰지 않습니다. 완료된 출력에는 `report.md`, `summary.json`, 그리고 요약의 `package`
필드에 적힌 `.tgz` 파일이 있습니다. 요약의 `package_sha256`과 같은 바이트를 전달해야 하며,
다시 `pnpm pack`한 파일을 이미 검증한 후보로 취급하지 않습니다. 출력 디렉터리와 파일은 기본적으로
소유자만 읽도록 만듭니다. 별도 공유·공개 여부는 이 명령이 결정하지 않습니다.

처리 가능한 실패에서는 이번 실행이 만든 출력 leaf만 정리합니다. 새로 준비한 부모 디렉터리는
남을 수 있습니다. 한 출력에 한 실행만 사용하며, 강제 종료·정전까지 원자적으로 보존되는 저장소는
아닙니다. 해시는 파일 식별 근거이지 서명이나 출처 인증이 아닙니다. 환경변수를 생략하거나 비우면
기존처럼 임시 패키지는 정리되고 요약만 표준 출력으로 나옵니다. CI의 runner 임시 경로에 보관한
파일이 자동으로 다운로드 가능한 artifact나 공개 릴리스가 되는 것도 아닙니다.
