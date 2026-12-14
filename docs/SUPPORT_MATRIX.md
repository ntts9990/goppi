# OSS candidate support matrix

This policy covers Goppi `0.0.3`, published on npm as `@ntts9990/goppi`. Install that package or
build the matching source; see [Quickstart](QUICKSTART.en.md).
The release covers the existing evaluation/report/Pi path, reviewed one-case answer assessment,
stored-run recovery, and `goppi try` onboarding. The `compare` user command is not wired or supported.
Demo scenarios and future evaluation designs are not candidate prerequisites.

| Surface | Supported runtime/platform | Compatibility policy |
| --- | --- | --- |
| SDK root facade | Node.js `24.x` or `26.x`, ESM only | The candidate's sole intended SDK entry point is `goppi`. The `0.0.3` package exposes only its curated root named-export allowlist, which the packed-package consumer checks exactly; domain modules and internal application layers are not public subpaths. Canonical digests and the retained v1 root contracts remain compatible. CommonJS `require` is intentionally unsupported. |
| CLI | Node.js `24.x` or `26.x` on macOS and Linux | CLI JSON and file artifacts are a `0.x` compatibility surface. `evalset inventory` requires Git `>=2.45`, reads source bytes only to derive metadata/digests, and never executes historical code. CLI surfaces must be versioned, documented, and exercised by a packed-package consumer before a release. |
| One-case answer assessment | Node.js `24.x` or `26.x` on macOS/Linux; native local verifier | `goppi assessment` binds one strict UTF-8 final-message file to one reviewed binary case and two operator-declared controls. Preparation and review start no verifier or model; execution uses the captured unsandboxed CommonJS verifier with ordinary filesystem and network access. Goppi injects no model credentials. Reviewer and producer identities and source claims are unauthenticated declarations; the result has no comparative-effect claim. Historical `goppi.offline_answer_assessment.v1` show/export/verify/compare remains read-only compatible. |
| Reviewed answer exchange | Node.js `24.x` or `26.x` on macOS/Linux; CLI only | `goppi assessment export` writes a new private five-file exchange from a locally authenticated terminal reviewed assessment and, outside it, a private salt directory; the exchange carries only a salted commitment to the retained answer. `assessment verify-exchange` checks the portable content closure and, given both the retained answer and its salt directory, that commitment. Portable verification does not reauthenticate the project key or establish provenance, result quality, insurance coverage, payment authority or ROI. The historical `evalset export-assessment` path remains separate. No SDK root export, subpath or MCP tool is added. |
| Local A/A CLI | Node.js `24.x` or `26.x` on macOS/Linux; native and explicit Docker backends | Installed `goppi aa` runs conformance-only pairs with frozen enrollment, authenticated observations and offline replay; it does not establish statistical calibration or authorize confirmation/merge/revert. |
| Pi extension | Pi `1.8.0`, host Node.js `24.x` or `26.x`; acceptance on the `.nvmrc` version | Real Pi resource loading and slash-command dispatch are exercised through native evaluation, visible reports, cancellation, shutdown and fresh-session recovery. `0.0.3` is the first forward-compatibility baseline (maintainer decision (2026-12-14)); compatibility with and migration from earlier specifications and records (including `0.0.2` and Pi `1.5.0`) are outside the guarantee. |
| Claude evaluated runner | Opt-in native baseline preview; Claude Code `2.1.283`, `claude-sonnet-4-20250514` | The actual CLI and product prepare/execute path are verified against a sandboxed loopback provider. System-prompt and memory content are supported; environment tools, native paired-cycle selection and Docker are not. Real provider authentication, billing and output quality remain unverified. |
| OMP | Structural capability compatibility only, same legacy `pi` manifest | The package contains no OMP-specific branch, adapter or runtime import. A structural host test registers five commands. OMP-native execution and equivalent trust semantics are not claimed. |
| Codex skill setup | Node.js `24.x` or `26.x` on macOS/Linux; CLI only | `goppi setup codex` installs into a repository whose root and `.agents` directories other users cannot write. On Linux it also accepts group write for the account's user private group (login.defs `USERGROUPS_ENAB`: not root, UID equal to GID, named after the account in `/etc/group`, no other member), the default Ubuntu umask-002 shape; anything it cannot decide is refused with a `chmod go-w` fix. It reads no POSIX ACL and no account source but `/etc/group`. That rule is tested with injected account data; `goppi setup codex` has not yet been checked on a real Ubuntu host. See [answer assessment](OPERATOR_ANSWER_ASSESSMENT.md). |
| Windows | Native win32 unsupported; WSL2 compatibility unverified | WSL2 reports a Linux Node platform and may run the Linux path, but no Windows-hosted WSL2 execution has been verified. Native Windows (cmd/PowerShell) is refused by the CLI doctor with a stable unsupported-platform code; it must not silently claim native support. |

macOS and Linux are the eligible native runtime platforms. This policy does not claim that every
architecture, filesystem, or host combination has been tested. Exact per-commit platform and
architecture results belong in the gitignored `qa-evidence/release-<version>/` release record,
including explicit gaps; changing those measurements does not change this support policy.

Native execution needs a self-contained Node.js: the nodejs.org binaries, and those nvm and fnm
install, carry libnode inside the executable. Every native runner, verifier and profile process runs a
private copy of the Node.js that runs goppi, so that the bytes that run are the bytes goppi checked,
and a Node.js that loads libnode from a path relative to its own location cannot start from that
copy. Homebrew's `node` on macOS is such a Node.js (26.7.0 loads `@rpath/libnode.147.dylib` through
`@loader_path/../lib`) and is unsupported for native execution: `goppi try` refuses it with
`NODE_EXECUTABLE_LOCATION_DEPENDENT` before writing anything, `goppi doctor` reports the same code as a
failed system check, and a native process refuses it with `EXECUTABLE_LOCATION_DEPENDENT` before
anything is copied or started; `goppi cycle` then records those attempts as missing without naming
the cause, so check with `goppi doctor`. Only Mach-O executables are checked (`goppi doctor` reports
`NODE_EXECUTABLE_LINKAGE_UNCHECKED` as an advisory check when the executable is not Mach-O, cannot
be read, or fails to read with another operating-system error such as `EIO`; in that last case
`goppi try` on the native backend refuses with the error code as `failure_code`, exit 3, before
claiming a directory). On Linux the measured
distribution packages start from a copy, because they load libnode from absolute or system library
paths: Ubuntu 26.04's `nodejs` 22.22.1 (outside the supported majors) ran from a copy, and the RPATH
of Homebrew's Linux `node` 26.14.0 bottle names its absolute Cellar library directory (read with
`readelf`, not run). A Linux Node.js built with `--shared` that finds libnode only through `$ORIGIN`
would fail from the copy without a named cause. `goppi try --backend docker` does not run this check.

Before freezing a release candidate, audit both selected production closures from their exact lockfiles:

```sh
pnpm audit --prod --audit-level=low
npm --prefix docker/pi-1.8.0 audit --omit=dev --audit-level=low
```

The Pi Docker closure check also pins the full Pi 1.8.0 first-party package roster and patched
Undici/Minimatch/Cross-Spawn versions. A clean audit is dependency evidence only; platform acceptance and the
exact release tarball still require their separate gates.

## Stability invariants

- 프로세스 출력 한도를 넘긴 결과는 JSON 파싱 전에 인프라 실패로 닫는다.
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
process execution. Pi 1.8.0 is selected for new work; `0.0.3` is the first forward-compatibility baseline (maintainer decision (2026-12-14)), and compatibility with pre-`0.0.3` records is outside the guarantee. Deterministic conformance retains its
plain-process path. Claude Code has an opt-in `claude_code_2_1_283_preview` profile
in the current baseline-discovery path. Preparation records an actual, credential-free version
probe and binds supported frozen harness content into a generated system-prompt
control. Execution admits one internal `StructuredOutput` formatter, no environment
tools, and matching requested/init/result sessions. The formatter's inner answer
string reaches the verifier unchanged. Generic CLI-reported cost is not labeled
as Pi usage or verified billing. The same product path supports an explicitly
configured HTTPS provider and was tested with a sandboxed loopback provider and
fake credential. Retry controls are fixed in the plan; real provider behavior,
authentication, billing and answer quality remain unverified. CLI/MCP client
support is separate from evaluated-agent support.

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
The supported transport is local stdio with six read-only tools by default and
attached evaluation explicitly enabled at startup. Request cancellation and owned native process cleanup on EOF/SIGTERM are tested. This does not assert compatibility with
every named AI client or add HTTP or draft Tasks support. Legacy sessions use the
same project binding, startup execution gate, and cancellation path. A connection
does not switch protocol modes after its initial negotiation.
See [MCP usage](MCP.md). All six Pi commands include `/goppi-runs` for stored queries.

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

## Verification floor

For a routed local native `cycle`, the terminal CLI handles `SIGINT`/`SIGTERM` through the existing
execution cancellation and owned-process-group cleanup path. It retains the application diagnostic
(including cleanup-pending failures) and then uses shell status 130/143. The application JSON result
contract still uses 0/2/3; the shell interruption status is a separate boundary. Handlers are scoped
to that cycle and removed afterward; other CLI commands and the MCP server retain their own behavior.
Repeated signals do not start duplicate cancellation. Direct process-signal tests do not certify
every TTY foreground-process-group setup. `SIGKILL` remains an abrupt failure requiring recovery.

The supported majors are the maintained Node LTS lines `24.x` and `26.x`. Two floors apply:

- Installed CLI (runtime): any `24.x` or `26.x` release. `package.json` engines
  (`^24.0.0 || ^26.0.0`) match the runtime gate, which refuses other majors (including
  odd-numbered and pre-release lines) with `NODE_VERSION_UNSUPPORTED`. The packed CLI was installed
  with `--engine-strict` and ran `--version`, `--help`, `goppi try` and the packaged preview smoke on
  Node `24.0.0`; no runtime dependency declares a floor above Node 22.19.
- Building from source: Node `26`, or `24.11.0` or newer on Node 24, because `tsdown` and
  `rolldown-plugin-dts` declare `^22.18.0 || >=24.11.0`. `pnpm run build` and the quality gates
  refuse an older Node before building.

Builds use exact versions: development, the required CI checks and the release workflow use
`.nvmrc` (`26.14.0`, which the release workflow checks), and the Node 24 CI job and the Node 24
steps of the macOS check use `24.20.0`.
The built `dist/` is byte-identical on Node `24.20.0` and `26.14.0`.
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

See [Local Docker evaluation](LOCAL_DOCKER_EVALUATION.md) for setup, GLM Coding Plan configuration,
immutable run aliases, cost and trust limitations. Model keys are resolved only for unevaluated Pi
stages. Stored report/measure/gate views never instantiate an executor or read model credentials.

Neither local profile grants automatic merge or revert authority, and independent external
confirmation remains a separate concern.

## Native execution boundary

Native is trusted local execution on macOS/Linux with host filesystem and host network access.
Timeout/grace and bounded input/output are enforced; memory, CPU, PID and network isolation are not.
POSIX process-group cleanup cannot contain descendants that escape into another session/group.
Native win32 is refused. WSL2 may use the Linux path but remains an unverified compatibility route.
Pi 1.8.0 is bundled with the install; model credentials are requested only for a selected real
model-backed execution. Receipts and replay authenticate local
process observations, not remote attestation or statistical independence. A controller's ambiguous
started attempt is recorded as `outcome_unknown_after_start` and is not executed again.
Pathname execution of the existing `json_stdio_v1` verifier fails closed; real execution uses the
native or explicit Docker backend. See [Native evaluation](LOCAL_NATIVE_EVALUATION.md) and the
explicit [Docker alternative](LOCAL_DOCKER_EVALUATION.md).
