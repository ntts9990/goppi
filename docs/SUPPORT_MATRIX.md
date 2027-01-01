# OSS support matrix

This policy covers Goppi `0.0.7`. It follows `0.0.6`; see [Quickstart](QUICKSTART.en.md).
Versions `0.0.x` do not keep backward compatibility. This page says what this version reads and
runs, not what a later version will read; see [Versions and compatibility](../README.md#versions-and-compatibility).
It covers the existing evaluation/report/Pi path, reviewed one-case answer assessment,
stored-run recovery, and `goppi try` onboarding. The `compare` user command is not wired or supported.
Demo scenarios and future evaluation designs are not candidate prerequisites.

| Surface | Supported runtime/platform | Compatibility policy |
| --- | --- | --- |
| SDK root facade | Node.js `24.x`, or `26.15.1` and later `26.x`; ESM only | The sole intended SDK entry point is `@ntts9990/goppi`. The `0.0.7` package exposes only its curated root named-export allowlist, which the packed-package consumer checks exactly; domain modules and internal application layers are not public subpaths. This version keeps the canonical digests and the retained v1 root contracts. CommonJS `require` is intentionally unsupported. |
| CLI | Node.js `24.x`, or `26.15.1` and later `26.x`, on macOS and Linux | CLI JSON and file artifacts can change between `0.0.x` versions. `evalset inventory` requires Git `>=2.45`, reads source bytes only to derive metadata/digests, and never executes historical code. CLI surfaces must be versioned, documented, and exercised by a packed-package consumer before a release. |
| One-case answer assessment | Node.js `24.x`, or `26.15.1` and later `26.x`, on macOS/Linux; native local verifier | `goppi assessment` binds one strict UTF-8 final-message file to one reviewed binary case and two operator-declared controls. Preparation and review start no verifier or model; execution uses the captured unsandboxed CommonJS verifier with ordinary filesystem and network access. Goppi injects no model credentials. Reviewer and producer identities and source claims are unauthenticated declarations; the result has no comparative-effect claim. Historical `goppi.offline_answer_assessment.v1` records can be shown, exported, verified and compared, but not changed. |
| Reviewed answer exchange | Node.js `24.x`, or `26.15.1` and later `26.x`, on macOS/Linux; CLI only | `goppi assessment export` writes a new private five-file exchange from a locally authenticated terminal reviewed assessment and, outside it, a private salt directory; the exchange carries only a salted commitment to the retained answer. `assessment verify-exchange` checks the portable content closure and, given both the retained answer and its salt directory, that commitment. Portable verification does not reauthenticate the project key or establish provenance, result quality, insurance coverage, payment authority or ROI. The historical `evalset export-assessment` path remains separate. No SDK root export, subpath or MCP tool is added. |
| Local A/A CLI | Node.js `24.x`, or `26.15.1` and later `26.x`, on macOS/Linux; native and explicit Docker backends | Installed `goppi aa` runs conformance-only pairs with frozen enrollment, authenticated observations and offline replay; it does not establish statistical calibration or authorize confirmation/merge/revert. |
| Pi extension | Pi `1.8.0`, host Node.js `24.x`, or `26.15.1` and later `26.x`; acceptance on the `.nvmrc` version | Real Pi resource loading and slash-command dispatch are exercised through native evaluation, visible reports, cancellation, shutdown and fresh-session recovery. New runs refuse other Pi versions. |
| Claude evaluated runner | Opt-in native baseline and paired runs; the [tested Claude Code versions](#claude-code-versions); an API key | The real CLI passed the macOS arm64 and Linux x64 product paths with a sandboxed loopback provider. Goppi binds the executable, CLI version, model, key variable name, plan, grant or approved cycle, and budget. Another version is refused with `CLAUDE_VERSION_UNSUPPORTED`. A `claude.ai` login is not supported yet, and Goppi does not read or copy it. New calls through the old preview are refused. Docker and environment tools are unsupported. A small check with a real API key (macOS arm64, 12 cases, `claude-haiku-5-5`, Claude Code `2.1.341` and `2.1.355`) worked as expected. Other models, billing, and answer quality are unverified. |
| OMP | Structural capability compatibility only, same legacy `pi` manifest | The package contains no OMP-specific branch, adapter or runtime import. A structural host test registers six commands. OMP-native execution and equivalent trust semantics are not claimed. |
| Codex skill setup | Node.js `24.x`, or `26.15.1` and later `26.x`, on macOS/Linux; CLI only | `goppi setup codex` installs into a repository whose root and `.agents` directories other users cannot write. On Linux it also accepts group write for the account's user private group (login.defs `USERGROUPS_ENAB`: not root, UID equal to GID, named after the account in `/etc/group`, no other member), the default Ubuntu umask-002 shape; anything it cannot decide is refused with a `chmod go-w` fix. It reads no POSIX ACL and no account source but `/etc/group`. That rule is tested with injected account data; `goppi setup codex` has not yet been checked on a real Ubuntu host. See [answer assessment](OPERATOR_ANSWER_ASSESSMENT.md). |
| Windows | Native win32 unsupported; WSL2 compatibility unverified | WSL2 reports a Linux Node platform and may run the Linux path, but no Windows-hosted WSL2 execution has been verified. Native Windows (cmd/PowerShell) is refused by the CLI doctor with a stable unsupported-platform code; it must not silently claim native support. |

macOS and Linux are the eligible native runtime platforms. This policy does not claim that every
architecture, filesystem, or host combination has been tested. Exact per-commit platform and
architecture results belong in the gitignored `qa-evidence/release-<version>/` release record,
including explicit gaps; changing those measurements does not change this support policy.

Native execution copies a checked executable into a private snapshot outside the project.
The snapshot is in `goppi-<user ID>-executables` below `TMPDIR` when it is set, then `/var/tmp`, then `/tmp`.
All projects of the user share it.
This source also copies libraries found through relative Mach-O paths or ELF `$ORIGIN` paths.
The cache key and v2 receipt bind the library closure digest.
A changed relative library gets a new snapshot.
The system can remove old files from a temporary directory. Goppi then writes the snapshot again.
Historical v1 receipts remain readable and verifiable.

Libraries loaded through absolute paths remain outside the snapshot integrity boundary.
The copied Homebrew libnode used about 58 MiB in the measured macOS test.
Each distinct engine digest can use additional cache space there. Goppi does not remove snapshots.

If Goppi cannot pin a required relative library, native execution returns
`EXECUTABLE_LOCATION_DEPENDENT`.
`goppi try` returns `NODE_EXECUTABLE_LOCATION_DEPENDENT` before it claims a directory.
`goppi doctor --human` reports the same cause.
On Linux, doctor checks the Node.js library closure before it reports native support.
An unreadable file or an operating-system read error can leave linkage unchecked.
Docker execution does not use this native linkage check.

The reviewed change completed `goppi try` with Homebrew Node 26.15.0 and official Linux Node
24.20.0 before this port.
The pre-Claude `33466f56` candidate passed 125 selected native and doctor tests on Homebrew Node 26.15.0.
This integration passed focused tests with fnm Node 26.14.0.
It has not run an installed acceptance check or a Linux CLI check.
These Node 26 results predate the 26.15.1 minimum. Goppi now refuses those versions; a Homebrew
Node 26 must be 26.15.1 or later.
Commit `1c60dac7`, which raised the minimum, was packed, installed into a new folder and run once
per command with Homebrew Node 26.15.1 (`26.15.1_2`) on macOS 26.7.3 arm64. Native `goppi try`
exited 0 with 36 paired results and none missing, and the copied `libnode.147.dylib` had the same
SHA-256 as Homebrew's. In an empty folder, `goppi doctor` passed `NODE_VERSION_SUPPORTED` and
`NODE_EXECUTABLE_LIBRARY_CLOSURE_PINNED` and exited 2 only for `PROJECT_CONFIG_MISSING`. That run
did not cover Docker, real models or accounts, an Intel Mac, `goppi init --target` or the
repository tests.
Other Homebrew versions have not been checked.
The earlier Ubuntu 26.04 Node 22.22.1 copy test used an unsupported Node version.
The Linux Homebrew Node 26.14.0 RPATH was inspected with `readelf`, not executed.

Before freezing a release candidate, audit both selected production closures from their exact lockfiles:

```sh
pnpm audit --prod --audit-level=low
npm --prefix docker/pi-1.8.0 audit --omit=dev --audit-level=low
```

The Pi Docker closure check also pins the full Pi 1.8.0 first-party package roster and patched
Undici/Minimatch/Cross-Spawn versions. A clean audit is dependency evidence only; platform acceptance and the
exact release tarball still require their separate gates.

## Stability invariants

- 프로세스 출력 한도를 넘긴 결과는 JSON으로 파싱하지 않는다. runner가 넘기면 에이전트의 실패(`agent_budget`)로
  세고, verifier가 넘기면 결과가 없는 사례(`verifier_infra`)가 된다.
- 개별 Git 프로세스 제한과 별도로 inventory 전체의 외부 deadline을 둔다.
- Git 자식 프로세스에는 최소 환경 allowlist만 전달하고 ambient `PATH`를 실행 파일 선택에
  쓰지 않는다.
- 비어 있거나 terminal lifecycle이 없는 Pi stream은 성공이 아니라 malformed stream이다.
- 상관 ID·승인 응답·terminal 상태 계약을 갖춘 별도 RPC 어댑터는 제공하지 않는다.
  Pi slash command의 취소는 호출별 controller와 정상 종료 이벤트를 native receipt/process-group cleanup까지
  연결하는 별도 지원 경로다.

## Module and package boundaries

Application evaluation code flows in one direction:

`cli | extension` → `application` → `runner | measurement | report` → existing core

Existing core is the present `adapters`, `binding`, `contracts`, `evalset`,
`evidence`, `gates`, and `lifecycle` modules. It must not import application evaluation modules.
The root SDK facade stays intentionally named and thin; it must not expose the
CLI, extension, runner, measurement, report, canonicalization, or
proposal internals. The internal application live-command seam is also excluded
from the root facade. Its runtime dependency graph cannot reach process or storage
adapters; pure helper extraction remains allowed.

Architecture tests resolve TypeScript modules and exported symbols. They distinguish
runtime dependencies from type-only references and restrict raw process/storage/authority
bindings to their owners. Ordinary implementation filenames and line counts are not gates.
Aliases, namespace imports and static re-exports are checked without treating inert
names or type-only namespace members as executable authority.

This is a bounded static check, not a whole-program security proof. Computed imports,
`require`, `eval`, arbitrary value forwarding and returned capabilities are outside
its analysis contract; unsupported syntax is reported as such. Runtime behavior tests
separately enforce strict durable schemas and default refusal.
Real packed-consumer tests own SDK exports and deep-import or tarball exclusion checks.

The package tarball is an allowlisted runtime/documentation artifact. Install the published npm
package; install a maintainer-provided tarball only to review an unreleased candidate, after
checking its SHA-256. See [Quickstart](QUICKSTART.en.md) and
[the observed synthetic result](PREVIEW_EXAMPLE.md). Automated first-run checks
are not evidence that a new user can finish unaided.

The package retains built `dist/` output, user and operations guides reachable from the packaged
READMEs, required schema resources, brand assets, third-party notices, the optional pinned Docker
bootstrap, and package metadata. The theoretical design diagnostics stay in Git rather than the npm
artifact. The package content test checks exact files outside `dist/`,
the import closure of the declared build entries inside it, and links; source, tests, fixtures,
`.env`, `.goppi`, `.omx`, `.omc`, `.omo`, and private operational evidence are excluded.

The CLI, extension, and local MCP adapter share application services and stored
run evidence. MCP uses `@modelcontextprotocol/server` 2.3.1 through the CLI's
lazy server entry; it is not a public root SDK export. The candidate has no adapter
registry or dynamic plugin surface. Additional agent runners remain an explicit compatibility
decision rather than an unversioned public SDK commitment.

The internal AgentRunner port separates event interpretation from native/Docker
process execution. Pi 1.8.0 is selected for new work; deterministic conformance retains its
plain-process path. New Pi model calls require an explicit OpenAI-compatible endpoint.
The opt-in `claude_code_2_1_341_native` profile uses an installed Claude CLI and an API key.
The profile name is the name of the run protocol. It is not the CLI version, and it stays the same
for each of the [tested versions](#claude-code-versions).
The profile accepts `system_prompt` and `memory` content, with no environment tools.
The historical `claude_code_2_1_283_preview` baseline records remain readable. New preview execution
is refused before credential resolution or grant consumption. Claude runs require a native
backend. The macOS arm64 and Linux x64 product paths passed with the real CLI, a sandboxed loopback
provider and a fake API key. On 2026-12-22, a small check used a real API key on macOS arm64: 12 cases
with `claude-haiku-5-5`, and Claude Code `2.1.341` and `2.1.355`. It worked as expected. A real key on
Linux, other models, billing and answer quality remain unverified. CLI/MCP client support is separate
from evaluated-agent support.

The native product also provides [baseline discovery](BASELINE_DISCOVERY.md)
without a proposal and [private observation archives](OBSERVATION_STORAGE.md).
Baseline discovery requires approved explore cases and explicit trusted-local
execution intent; it does not create paired-effect or confirmation evidence.

MCP supports the **2026-07-28** request envelope and SDK-managed **2025-06-18 / 2025-11-25**
initialize sessions over local stdio. The modern
[protocol transport contract](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports)
carries protocol version and client capabilities on every request; clientInfo is
optional and valid extension metadata is accepted. Packaged raw-wire tests
exercise this model and same-connection recovery after rejected versions.
The supported transport is local stdio with [read-only tools](MCP.md) by default and
attached evaluation explicitly enabled at startup. Request cancellation and owned native process cleanup on EOF/SIGTERM are tested. This does not assert compatibility with
every named AI client or add HTTP or draft Tasks support. Legacy sessions use the
same project binding, startup execution gate, and cancellation path. A connection
does not switch protocol modes after its initial negotiation.
See [MCP usage](MCP.md). The Pi commands include `/goppi-runs` and `/goppi-external` for stored queries.

`executeApplicationCommand` retains the spawn-free refusal port. Its legacy seam still accepts only
the unavailable tuple. CLI and Pi composition roots supply an internal LocalCommandPort for explicit
local authoring, sealed native cycles and explicit Docker cycles and stored views. Pi handlers publish messages rather than
returning display values, own cancellation controllers per project/alias, and await shutdown cleanup.
The application boundary preserves human/merge/revert authority. Ports are not SDK exports or
isolation capabilities. The actual Pi host lane is `pnpm run test:e2e:pi-host`; structural mocks alone
do not establish host execution support.

OMP's pinned
[extension contract](https://github.com/can1357/oh-my-pi/blob/3b3a6dc9bbd85102ce19d0b1c11bf6870915f6ec/packages/coding-agent/src/extensibility/extensions/types.ts)
documents an always-true `isProjectTrusted()` compatibility shim. That differs from Pi's project
trust gate. Native OMP support is unavailable; cancellation-plus-timeout composition and
per-operation credential resolution do not establish OMP compatibility or support approval waits.

### Claude Code versions

Goppi starts a new native Claude run only with one of these versions:

2.1.341, 2.1.345, 2.1.346, 2.1.347, 2.1.348, 2.1.349, 2.1.350, 2.1.351, 2.1.352, 2.1.353, 2.1.354, 2.1.355, 2.1.356

npm has no 2.1.342, 2.1.343 or 2.1.344. The real CLI of each listed version completed a baseline and a
paired comparison on macOS arm64 and on Linux x64 with a fake local provider.

The list holds tested versions. It is not a minimum version, because Goppi depends on the tool list,
the output events and the sign-in report of the CLI. A later version can change these without notice.
When Goppi does not know a version, it stops with `CLAUDE_VERSION_UNSUPPORTED` before a model call.
The message gives the accepted versions and the install command. This also occurs when npm gets a new
Claude Code after your Goppi release. Install a listed version in a new folder; your own Claude Code
stays as it is. A later Goppi release can add the new version.

Version checks are not the only checks. During a run, Goppi also stops when the CLI reports another
version, another sign-in, another tool list or an output that Goppi cannot read. Each record keeps
the version that the CLI reported. Goppi refuses a comparison whose two sides ran different versions.

Goppi does not repeat a failed request. If the provider answers one request with HTTP 429 or 529, that
case has no result. If this occurs in the first repeat, a paired comparison has no comparison result.
Then run the comparison again with a new alias. Goppi does not give `HTTPS_PROXY` or
`ANTHROPIC_BASE_URL` to Claude Code. On a computer that needs a proxy, set `HTTPS_PROXY` in the `env`
of the administrator file `managed-settings.json`.

This version reads the Claude Code baseline records of earlier versions that had this runner. It also
reads a baseline plan or record of `0.0.5` that names a `claude.ai` login, but it starts no new run from
it. It refuses each comparison run of `0.0.6` or earlier with `VERSION_NOT_READ`. Read such a run with the
version that made it.
[Claude Code versions](https://github.com/ntts9990/goppi/blob/main/docs/CLAUDE_CODE_VERSIONS.md)
explains how a maintainer adds a version without a real account.

## Verification floor

For a routed local native `cycle`, the terminal CLI handles `SIGINT`/`SIGTERM` through the existing
execution cancellation and owned-process-group cleanup path. It retains the application diagnostic
(including cleanup-pending failures) and then uses shell status 130/143. The `exit_code` of the
JSON command result still uses 0/2/3. A `gate` process uses `quality_exit_code`, which can also be 4
(`improvement_observed`). The shell interruption status is a separate boundary. Handlers are scoped
to that cycle and removed afterward; other CLI commands and the MCP server retain their own behavior.
Repeated signals do not start duplicate cancellation. Direct process-signal tests do not certify
every TTY foreground-process-group setup. `SIGKILL` remains an abrupt failure requiring recovery.

The supported majors are the maintained Node LTS lines `24.x` and `26.x`. Two floors apply:

- Installed CLI (runtime): any `24.x` release, or, from `0.0.6`, `26.15.1` and later `26.x`. Node
  26.15.1 fixes [CVE-2026-143945](https://nodejs.org/en/blog/vulnerability/december-2026-json-parse-vulnerability)
  in `JSON.parse()`, which affects every earlier `26.x` and not Node 24. `package.json` engines
  (`^24.0.0 || ^26.15.1`) match the runtime gate, which refuses an older `26.x` and other majors
  (including odd-numbered and pre-release lines) with `NODE_VERSION_UNSUPPORTED`. `goppi try`,
  `init`, `init example` and `doctor` check it; other commands do not. The packed CLI was installed
  with `--engine-strict` and ran `--version`, `--help`, `goppi try` and the packaged preview smoke
  on Node `24.0.0`; no runtime dependency declares a floor above Node 22.19.
- Building from source: Node `26.15.1` or later `26.x`, as for the CLI, or `24.11.0` or newer on
  Node 24, because `tsdown` and `rolldown-plugin-dts` declare `^22.18.0 || >=24.11.0`.
  `pnpm run build` and the quality gates refuse an older Node before building.

Builds use exact versions: development, the required CI checks and the release workflow use
`.nvmrc` (`26.15.1`, which the release workflow checks), and the Node 24 CI job and the Node 24
steps of the macOS check use `24.20.0`.
In the earlier build check, `dist/` was byte-identical on Node `24.20.0` and `26.14.0`, before the
minimum was raised.
EOL runtime policy: only an actively maintained Node LTS major is supported. When a major reaches
end-of-life it is dropped, and a new LTS major is added only after it passes the full gate. Then
`.nvmrc`, `package.json` engines, `src/runtime/node-version.ts`, `scripts/supported-node.mjs`,
the CLI doctor, this matrix and CI are updated together in one change.
Before entry-point changes, verify the root facade, packed SDK consumer, CLI and
Pi-host package surface under a supported Node major on the supported platforms.
The runtime check uses the executing Node binary by default (or `GOPPI_NODE24_BIN`, which keeps
its historical name and may name any supported Node binary, when explicitly configured), and fails instead of reporting an unavailable matrix as success.
The package-content allowlist must reject repository-only documentation, secret, fixture,
and test leakage. These checks preserve the existing v1 API and digest vectors;
they do not add public subpaths or alter canonicalization. Command-result tuple
mutation tests must reject every invalid `status` / `code` / `exit_code`
combination, and architecture tests must keep the live-command seam internal.

### Explicit local Docker evaluation

The internal `runtime/docker-*` backend now executes real Linux processes with an
unprivileged user, read-only root, bounded scratch, explicit network policy and
CPU/memory/PID/time/output limits. It records trusted-local-operator observations
and supports explicit interrupted-attempt recovery without blindly rerunning work.
The host, Docker daemon and operator remain trusted; this is not remote attestation
or proof against a malicious host administrator.

The `goppi.docker_process_request.v2` wire contract adds one owned read-only harness snapshot, bounded `/work`, private environment closure
and streamed observations; snapshot and Pi regressions verify these behaviors. The explicit CLI
connects approved evalsets and imported proposals through real baseline/candidate containers,
the versioned independent-verifier protocol, manual cycle, measurement and reports. The synthetic 24-case API cycle,
offline replay, packaged scenarios, concurrency, crash recovery and tamper rejection are covered by
the Docker regression lanes.

See [Local Docker evaluation](LOCAL_DOCKER_EVALUATION.md) for setup and explicit provider configuration,
immutable run aliases, cost and trust limitations. Model keys are resolved only for unevaluated Pi
stages. Stored report/measure/gate views never instantiate an executor or read model credentials.

Neither local profile grants automatic merge or revert authority, and independent external
confirmation remains a separate concern.

## Native execution boundary

Native is trusted local execution on macOS/Linux with host filesystem and host network access.
Timeout/grace and bounded input/output are enforced; memory, CPU, PID and network isolation are not.
Each native process starts in a run directory outside the project, with a copy of its harness files.
Its arguments and environment name the copy. This keeps the process from meeting the project's
private evaluation data and signing keys by accident. It does not block a read: the process can
open the project by its absolute path, and a Pi run gives the model the tools to do so. If no
directory outside the project is usable, native execution returns `RUN_DIRECTORY_UNAVAILABLE` and
reserves no attempt. If the harness imports a file that is only in the project, it returns
`HARNESS_IMPORT_OUTSIDE` before the first run. If the verifier uses such a file, it returns
`VERIFIER_IMPORT_OUTSIDE`. See
[Where a native process runs](https://github.com/ntts9990/goppi/blob/main/docs/EXECUTION_BOUNDARIES.md#where-a-native-process-runs).
On the Docker route, the evaluated model gets only a read-only harness snapshot of the project, so it
cannot open the hidden answers or the signing keys. `goppi baseline` has only the native route.
Each result shows this as `private_data_access`: `possible` for a native run, `blocked` for a Docker
run of `goppi cycle` or `goppi aa`, and `unknown` when the record does not tell. See
[Private data access in a result](https://github.com/ntts9990/goppi/blob/main/docs/EXECUTION_BOUNDARIES.md#private-data-access-in-a-result).
POSIX process-group cleanup cannot contain descendants that escape into another session/group.
Native win32 is refused. WSL2 may use the Linux path but remains an unverified compatibility route.
Native Pi runs use the Pi 1.8.0 that the user installs ([Install Pi](QUICKSTART.en.md#install-pi)); the
Goppi package includes no Pi and no AI provider SDK. Model credentials are requested only for a
selected real model-backed execution. Receipts and replay authenticate local
process observations, not remote attestation or statistical independence. A controller's ambiguous
started attempt is recorded as `outcome_unknown_after_start` and is not executed again.
Pathname execution of the existing `json_stdio_v1` verifier fails closed; real execution uses the
native or explicit Docker backend. See [Native evaluation](LOCAL_NATIVE_EVALUATION.md) and the
explicit [Docker alternative](LOCAL_DOCKER_EVALUATION.md).
