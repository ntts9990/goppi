<div align="center">

<h1>goppi</h1>

**Check what an AI agent's change actually did before you adopt it.**

[![npm](https://img.shields.io/npm/v/%40ntts9990%2Fgoppi?label=npm&color=cb3837)](https://www.npmjs.com/package/@ntts9990/goppi)
[![Node.js 24 | 26](https://img.shields.io/badge/Node.js-24%20%7C%2026-339933?logo=nodedotjs&logoColor=white)](docs/SUPPORT_MATRIX.md)
[![CI](https://img.shields.io/github/actions/workflow/status/ntts9990/goppi/ci.yml?branch=main&event=push&label=CI)](https://github.com/ntts9990/goppi/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

**English** · [한국어](README.ko.md)

[Quickstart](#quickstart) · [Features](#features) · [Supported environments](#supported-environments) ·
[MCP and agents](#use-with-ai-agents-mcp) · [Documentation](#documentation)

</div>

## Install with an agent

On Ubuntu 24.04 or 26.04, you can hand the install to a coding agent such as Claude Code or Codex.
Paste this request:

```text
Install goppi on this Ubuntu machine with the release-pinned installer
https://raw.githubusercontent.com/ntts9990/goppi/v0.0.5/scripts/install-ubuntu.sh
Download it, read it, then run it with bash, as me and not with sudo. It uses sudo only to install
libatomic1 with apt. Do not run sudo yourself or enter a password: if it stops at that step, show
me the command it prints and wait until I tell you I ran it, then run the installer again. When it
finishes, run `goppi try --human` in a new directory, after the `export PATH=...` line it prints if
it printed one, and show me the first two lines. If any step fails, stop and show me the exact
error output.
```

Or run it yourself:

```sh
wget -nv -O install-ubuntu.sh https://raw.githubusercontent.com/ntts9990/goppi/v0.0.5/scripts/install-ubuntu.sh && bash install-ubuntu.sh
```

The installer installs libatomic1 if it is missing (asking for your sudo password for that step
only), keeps a working Node.js 24 or 26, or else installs nodejs.org's Node.js of the release's
`.nvmrc` version into your home (`--node 24` or `--node 26` chooses the major), then installs this
release of goppi and runs `goppi try`. Running it again is safe. `bash install-ubuntu.sh --help`
lists every step.

## Why goppi

An agent can say its change made things better. goppi checks that claim on cases you reviewed, with
a local verifier you trust, before you adopt the change. It runs the baseline and the candidate
under one sealed plan and reports gains, regressions, missing work and limits as separate results.
The evidence stays on your machine, and merge and revert stay your decision.

goppi is not affiliated with other projects named goppi.

## Quickstart

Requires macOS or Linux and Node.js **24 or 26** from nodejs.org, nvm or fnm.

```sh
npm install -g @ntts9990/goppi
goppi try --human
```

`goppi try` creates a new `goppi-try/` directory and runs a deterministic synthetic example on your
machine, with no model call and no API key. The first two result lines are exactly:

```text
Result: classification indeterminate; observed change better; 36 paired / 0 missing (synthetic example, not model or harness evidence)
Authority: human_review required; merge authorized false; revert authorized false
```

The candidate did better in this generated fixture, but confirmation is disabled, so the
classification stays `indeterminate` and nothing is authorized. The 36 pairs are stage-level case
units, not 36 unique cases. A successful run shows that the local workflow works; it does not show
that a real agent or harness improved.

Read the stored report:

```sh
cd goppi-try
goppi report --run try-1 --human
```

```text
# goppi review report

- Run: `sha256:…`
- Report digest: `sha256:…`
- Sealed cycle classification: **indeterminate**
- Lifecycle: `screened`
```

Next, the [Quickstart guide](docs/QUICKSTART.en.md) explains each field and how to move from this
fixture to your own reviewed evaluation. The [Korean guide](docs/QUICKSTART.md) has more detail.

<details>
<summary>Build from source</summary>

Building needs Node.js 26, or 24.11.0 or newer on Node 24, and pnpm 9.15.9. `.nvmrc` pins the
development version, 26.14.0. Node 26 ships without Corepack, so install pnpm with
`npm install -g pnpm@9.15.9` if you do not have it.

```sh
git clone https://github.com/ntts9990/goppi.git
cd goppi
pnpm install --frozen-lockfile --ignore-scripts
pnpm run build
node dist/cli.mjs try --human
cd goppi-try
node ../dist/cli.mjs report --run try-1 --human
```

</details>

## Features

- **Try it without a key.** `goppi try` runs a complete synthetic baseline-versus-candidate cycle
  locally.
- **Find current failures.** Run a supported agent on an approved explore set and record the
  baseline you want to improve.
- **Compare under the same conditions.** The evaluation set, split, verifier, configuration,
  repeats, baseline and candidate are bound into one sealed paired plan. Runs are native by
  default; an optional Docker route adds stronger resource isolation.
- **Check one answer from any producer.** Score one final-message file against one reviewed binary
  case and your verifier, without running or integrating the producer.
- **Run one coding task or submit a local patch.** Prepare your Git repository and a sealed
  acceptance test. Run one Docker attempt with an explicitly selected model, endpoint and
  credential, or submit a prepared local patch without a model key. The verdict is local and
  unverified.
- **Let agents read the evidence.** A CLI with structured JSON output and a local stdio MCP server
  that is read-only by default.
- **Hand evidence to other tools.** Baseline, paired-run and answer exchanges with documented
  contracts.
- **Keep uncertainty visible.** False, unknown, missing, verifier failure and incomplete execution
  are different states, in human output and in canonical JSON. A clean exit is never an approval.

## Supported environments

| | Supported | Refused or not verified |
| --- | --- | --- |
| Operating system | macOS, Linux | Native Windows is refused; WSL2 is unverified |
| Node.js version | Any 24.x or 26.x release | Other majors, such as 25 and 27: `NODE_VERSION_UNSUPPORTED` |
| Node.js build | nodejs.org, nvm, fnm, and tested Homebrew Node 26.15.0 on macOS | A relative library that Goppi cannot pin: `NODE_EXECUTABLE_LOCATION_DEPENDENT` |
| Evaluated runner | Pi `1.8.0` uses an explicit OpenAI-compatible endpoint. `0.0.5` adds opt-in Claude Code `2.1.341` for native baseline and paired runs. | New calls through the old Claude preview are refused. Claude Docker runs and Claude environment tools are unsupported. Historical records remain readable. CLI or MCP access alone does not make a client an evaluated runner. |
| Isolation | Native: a trusted local process with time and output limits; optional Docker route for stronger resource isolation | Native runs have no memory, CPU, PID, filesystem or network isolation; Docker still trusts the host, operator and daemon |

Known limits:

- Starting with `0.0.5`, Goppi copies Homebrew Node's relative libnode into a private executable snapshot.
  Goppi binds the library digest to the request and receipt.
  A library that cannot be pinned still causes `NODE_EXECUTABLE_LOCATION_DEPENDENT`.
  Check the result with `goppi doctor --human`.
  The `0.0.4` record does not include this change.
  Other Homebrew builds have not been checked.

- The `0.0.5` Claude runner uses an installed CLI, model, existing login, and configuration directory.
  Goppi checks the CLI version and login before execution. It does not read or copy account tokens.
  The macOS product path passed with a sandboxed loopback provider. Real provider authentication,
  billing, and answer quality remain unverified. See [Claude native execution](docs/BASELINE_DISCOVERY.md#claude-native-execution).

- In native Pi runs and in live Pi baseline, cycle and paired runs (native or Docker), the evaluated
  process gets your provider key and can use the network. Goppi scans only the output it stores
  for that key. The native Claude process can use the network and its selected account directory.
  Goppi does not read account tokens. In a coding-task attempt, Pi runs without a network and
  only the gateway holds the key.
- A one-case verifier is trusted local code with ordinary filesystem and network access, and the
  reviewer ID is declared, not authenticated.
- Synthetic fixtures check workflow mechanics, not model quality, adoption or statistical
  calibration.

The [support matrix](docs/SUPPORT_MATRIX.md) has the full policy. The
[execution boundaries](https://github.com/ntts9990/goppi/blob/main/docs/EXECUTION_BOUNDARIES.md)
guide explains what native and Docker execution trust and enforce.

## Use with AI agents (MCP)

In your existing agent session, ask the agent to run the installed Goppi CLI. The agent can write
an evaluation spec and pass it to `goppi evalset draft --spec <private-project-file>`. For a coding
task, the agent can edit a separate copy of the task workspace and pass it to `goppi task submit`.
Read each command's JSON or human result in the same session, then continue the work. These commands
do not start a second model call or need a Goppi provider key. They do not approve a draft or patch.
See [first evaluation](docs/FIRST_OWN_EVALUATION.md) and [task submission](docs/TASK_QUICKSTART.md).

The installed `0.0.4` candidate connected to Claude Code 2.1.341 with isolated local settings.
This check did not start a model turn. Codex and Cursor were not checked on this candidate.
The Codex command below shows registration syntax.

From the project directory where you run goppi, such as `goppi-try`, register the local MCP server
with your client:

```sh
claude mcp add --scope local goppi -- "$(command -v goppi)" mcp --project "$PWD"
codex mcp add goppi -- "$(command -v goppi)" mcp --project "$PWD"
```

Its tools are read-only by default. MCP does not expose `evalset draft` or `task submit`.
Only `--allow-execution` at server startup exposes evaluation.
The setting limits goppi's own tools, not the client's terminal or other permissions. An agent with
a terminal can use the CLI to submit work and read the same evidence:

```sh
goppi run list --human
goppi run show --run try-1 --human
```

Example task for an agent:

> List the stored Goppi runs and inspect `<run-alias>`. Report its evidence type, lifecycle state,
> classification, observed change, missing evidence, limitations, and recorded next action. Keep
> unavailable fields unknown. Do not start or resume an evaluation, consume an execution grant, or
> claim merge or revert authority.

With Codex, `goppi setup codex --human` installs a `$goppi-assessment` skill into the current
repository for one-case answer assessment. See [MCP setup and trust boundaries](docs/MCP.md) and
[workflows and evidence](https://github.com/ntts9990/goppi/blob/main/docs/WORKFLOWS.md#use-with-an-agent).

## Use with eosa

> **goppi holds the reins. eosa audits the ride.**
> goppi runs agent evaluations under fixed conditions and records the evidence. Its companion
> [eosa](https://github.com/ntts9990/eosa) (PyPI `eosa`) independently reads goppi exports and
> checks that evidence. Both tools are released together with the same version number. goppi works
> without eosa.
>
> | goppi | eosa |
> | --- | --- |
> | `0.0.5` (npm `@ntts9990/goppi`) | `0.0.5` (PyPI `eosa`) |
> | `0.0.4` (npm `@ntts9990/goppi`) | `0.0.4` (PyPI `eosa`) |
> | `0.0.3` (npm `@ntts9990/goppi`) | `0.0.3` (PyPI `eosa`) |
> | `0.0.2` (npm `@ntts9990/goppi`) | `0.0.2` (PyPI `eosa`) |

`0.0.3` is the first specification for which forward compatibility is maintained (maintainer
decision (2026-12-14)). Compatibility with and migration from earlier specifications and records
(including `0.0.2` and pre-`0.0.3` eosa inputs, seals, hashes, case IDs and Pi `1.5.0` records)
are outside the compatibility guarantee; regenerate needed evidence from its source under `0.0.3`.

Start with eosa's [baseline audit](https://github.com/ntts9990/eosa/blob/main/AGENT_USAGE.md#audit-a-completed-goppi-baseline-as-common-evidence)
or [paired trajectory analysis](https://github.com/ntts9990/eosa/blob/main/AGENT_USAGE.md#compare-a-goppi-paired-trajectory).
Other tools can read the same export contracts. eosa's analysis does not authenticate the original
producer or authorize adopting a change.

## Documentation

| I want to… | Guide |
| --- | --- |
| Understand the synthetic result | [Quickstart](docs/QUICKSTART.en.md) · [Example interpretation](docs/PREVIEW_EXAMPLE.md) |
| Choose a workflow and read what evidence means | [Workflows and evidence](https://github.com/ntts9990/goppi/blob/main/docs/WORKFLOWS.md) |
| Run my first real baseline | [First evaluation](docs/FIRST_OWN_EVALUATION.md) · [Baseline discovery](docs/BASELINE_DISCOVERY.md) |
| Assess one final answer from another agent | [One-case answer assessment](docs/OPERATOR_ANSWER_ASSESSMENT.md) |
| Compare a harness change | [Native evaluation](docs/LOCAL_NATIVE_EVALUATION.md) · [Docker evaluation](docs/LOCAL_DOCKER_EVALUATION.md) |
| Run one coding task with the live model | [Task path first run](docs/TASK_QUICKSTART.md) (Korean) · [Task world reference](https://github.com/ntts9990/goppi/blob/main/docs/TASK_WORLD.md) |
| Connect an AI client | [MCP setup and trust boundaries](docs/MCP.md) |
| Export evidence | [Baseline export](docs/BASELINE_DISCOVERY.md) · [Paired export](docs/PAIRED_EXPORT.md) · [Historical and reviewed answer exchange](docs/OPERATOR_ANSWER_EXCHANGE_PROFILE.md) |
| Interpret measurements and reports | [Measurement profiles](docs/MEASUREMENT_PROFILES.md) · [Report schema](docs/REPORT_SCHEMA.md) · [Product contract](docs/PRODUCT_CONTRACT.md) |
| Understand trust and isolation | [Support matrix](docs/SUPPORT_MATRIX.md) · [Execution boundaries](https://github.com/ntts9990/goppi/blob/main/docs/EXECUTION_BOUNDARIES.md) |
| Back up, resume, or repair records | [Observation storage](docs/OBSERVATION_STORAGE.md) · [Operations runbook](docs/OPERATIONS_RUNBOOK.md) |

## Contributing, security and license

goppi is pre-1.0 software published on npm. Surfaces without a version may change in `0.x`; documented versioned
contracts keep their stated compatibility. The npm `0.0.1` preview keeps its original MIT registry
metadata and is not supported; current releases use Apache-2.0.

Every pull request and push to `main` runs the quick gate on Node 26 and Node 24, the full gate on
Node 26 and the packed runtime on macOS. Native acceptance and Docker jobs are manual, so a green
check does not mean the acceptance gate passed. Before a pull request, run the quick gate with the
pinned Node and pnpm, plus the tests for the behavior you changed:

```sh
pnpm run quality:quick
```

- [Contributing](https://github.com/ntts9990/goppi/blob/main/CONTRIBUTING.md) ·
  [Local CI](https://github.com/ntts9990/goppi/blob/main/docs/LOCAL_CI.md) ·
  [Code of conduct](https://github.com/ntts9990/goppi/blob/main/CODE_OF_CONDUCT.md)
- [Security policy and private contact](SECURITY.md)
- Copyright (c) 2026 ntts9990. Licensed under the [Apache License 2.0](LICENSE). Third-party
  notices are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Brand assets:
  [light lockup](assets/brand/goppi-lockup-light.svg) ·
  [dark lockup](assets/brand/goppi-lockup-dark.svg) · [mark](assets/brand/goppi-mark.svg)
