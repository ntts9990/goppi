<div align="center">

<h1>goppi</h1>

**Catch agent changes that make things worse before you adopt them.**

[![npm](https://img.shields.io/npm/v/%40ntts9990%2Fgoppi?label=npm&color=cb3837)](https://www.npmjs.com/package/@ntts9990/goppi)
[![Node.js 24 | 26](https://img.shields.io/badge/Node.js-24%20%7C%2026-339933?logo=nodedotjs&logoColor=white)](docs/SUPPORT_MATRIX.md)
[![CI](https://img.shields.io/github/actions/workflow/status/ntts9990/goppi/ci.yml?branch=main&event=push&label=CI)](https://github.com/ntts9990/goppi/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

**English** · [한국어](README.ko.md)

For people: [Install goppi](#install-goppi), or let your agent do the work. Send it the address of its guide and a request:

</div>

```text
https://github.com/ntts9990/goppi/blob/main/AGENT_USAGE.md
Install goppi and show me that it works.
```

<div align="center">

For agents: read [AGENT_USAGE.md](https://github.com/ntts9990/goppi/blob/main/AGENT_USAGE.md) first. It has the commands for each task and tells you how to read the result.

[Quickstart](#quickstart) · [Features](#features) · [Supported environments](#supported-environments) ·
[MCP and agents](#use-with-ai-agents-mcp) · [Documentation](#documentation)

</div>

## What goppi does

goppi has two commands. `goppi` runs the comparison. `eosa` checks the result.

`goppi` runs the version before a change and the version after it. It uses the same cases and the same verifier. Then it records the differences.

`eosa` reads finished evaluation files and checks some reported counts against the rows. For example, it checks Promptfoo success, failure and error counts and the number of items fetched by the Langfuse CLI. For DeepEval, it checks reported pass and fail counts when every case records whether it passed. Per-metric totals are outside that check. It also tells you what the files do not show. It cannot tell you if the run occurred as the files record it. It does not use a model, a network or credentials.

| Your situation | What to install |
| --- | --- |
| You changed an agent's prompt or settings | `goppi` and `eosa` (default) |
| You want only the comparison | `goppi` only |
| You have only DeepEval, Langfuse or Promptfoo result files | `eosa` only |

`goppi try` and `goppi gate` export the paired result and run the installed `eosa` automatically when `eosa` is present. They print one conclusion line, the reason, the next action, and the path to the saved `eosa` JSON file instead of dumping raw JSON to stdout. If `eosa` is not installed, `goppi try` reports `not checked`; if the first two numbers of the `goppi` and `eosa` versions differ, `goppi` skips the check and prints why along with the selected `eosa` path. In `goppi gate`, both cases are rejected with exit code 3.

goppi does not approve a merge. A person makes that decision.

## Install goppi

For `goppi`, you must have Node.js 24.x or 26.x. On 26.x, use 26.15.1 or later. For `eosa`, you must have [uv](https://docs.astral.sh/uv/). If Python 3.12 or later is not installed, uv downloads it.

On macOS and Linux, use one of these three procedures.

**`goppi` and `eosa` (default)**

```sh
npm install -g @ntts9990/goppi@latest
uv tool install eosa@latest
```

**`goppi` only**

```sh
npm install -g @ntts9990/goppi@latest
```

**`eosa` only**

```sh
uv tool install eosa@latest
```

If uv says that its directory is not on PATH, run `uv tool update-shell` and open a new terminal.

The commands for each file format are in the [list of supported formats](https://github.com/ntts9990/eosa/blob/main/README.md#supported-formats).

If you installed `goppi` (and optionally `eosa`), run the example that becomes worse. You do not need an API key. The example can take one to three minutes. If the computer is busy, it takes longer.

```sh
goppi try --scenario worse --human
```

In one command, `goppi try` runs the synthetic comparison, exports the paired v4 record, runs the installed `eosa check-result`, saves the raw `eosa` JSON under `goppi-try/.goppi/eosa-checks/try-1.json`, and prints one conclusion line, the reason, the saved JSON path, and the next action. With `eosa` installed, it prints `Result: worse; gate rejected; eosa checked` (`goppi gate --run try-1 --human` inside `goppi-try` exits with code 3). Without `eosa`, it reports `eosa not checked` with installation instructions. Exit code 0 from `goppi try` is not an approval.

## Install with an agent

On Ubuntu 24.04 or 26.04, you can hand the install to a coding agent such as Claude Code or Codex.
Paste this request:

```text
Install goppi on this Ubuntu machine with the release-pinned installer
https://raw.githubusercontent.com/ntts9990/goppi/v0.0.7/scripts/install-ubuntu.sh
Download it, read it, then run it with bash, as me and not with sudo. It uses sudo only to install
the Ubuntu packages libatomic1 and python3 with apt. Do not run sudo yourself or enter a password:
if it stops at one of these steps, show me the command it prints and wait until I tell you I ran
it, then run the installer again. When it finishes, run `goppi try --human` in a new directory,
after the `export PATH=...` line it prints if it printed one, and show me the first two lines. If
any step fails, stop and show me the exact error output.
```

Or run it yourself:

```sh
wget -nv -O install-ubuntu.sh https://raw.githubusercontent.com/ntts9990/goppi/v0.0.7/scripts/install-ubuntu.sh && bash install-ubuntu.sh
```

Without an option, the installer installs `goppi` and `eosa`. To install only one of them, add `--only goppi` or `--only eosa`. For `--only eosa`, Node.js is not necessary. If Python 3.12 or later is available, administrator rights are also not necessary.

For `goppi`, the installer first installs `libatomic1` if necessary. It can ask for a sudo password only to install this package or `python3` (see below).
It uses a working Node.js 24.x, or 26.15.1 and later 26.x.
If Node.js is absent, it installs Node.js 26.15.1 in your home directory.
For `eosa`, the installer downloads uv to your home directory if uv is absent or older than 0.4.0. If Python 3.12 or later is absent, it installs Ubuntu's `python3` with `apt-get`. Without administrator rights, it stops and prints the command to run.

The installer refuses Node.js 26 versions below 26.15.1.
If it finds one without `--node`, it exits with code 7 before it installs goppi.
To install a fixed version, run `bash install-ubuntu.sh --node 26`. To install Node.js 24 instead, use `--node 24`.
The installer keeps the old files. If it installed the old version, it updates the `node`, `npm`, and `npx` links to point to the newly installed Node.js.

After the installer installs `goppi`, it runs `goppi try`. This takes one to three minutes, and more on a busy computer. If PATH still selects the old Node.js 26 first, the installer exits with code 8.
If the installer prints an `export PATH=...` command, run it before you use goppi. For details, run `bash install-ubuntu.sh --help`.

## Why goppi

An agent can say its change made things better. goppi checks that claim on cases you reviewed, with
a local verifier you trust, before you adopt the change. It runs the baseline and the candidate
under one sealed plan and reports gains, regressions, missing work and limits as separate results.
The evidence stays on your machine, and merge and revert stay your decision.

goppi is not affiliated with other projects named goppi.

## Quickstart

Requires macOS or Linux and Node.js **24.x, or 26.15.1 and later 26.x** from nodejs.org, nvm or fnm.

Install goppi with the commands in [Install goppi](#install-goppi). If you are in `goppi-try`, go back
with `cd ..`. Then run the example that becomes better:

```sh
goppi try --dir goppi-better --human
```

`goppi try` keeps one example in one directory, so this command creates a new `goppi-better/`
directory. It runs a deterministic synthetic comparison on your machine with no model call and no API
key, exports the v4 record, and runs the installed `eosa check-result`. With a matching `eosa` installed, the summary lines are:

```text
Result: better; gate human_review_required; eosa checked (synthetic example, not model or harness evidence)
Reason: improvement_met (held_in); eosa check passed and agreed with goppi.
Eosa JSON: .../goppi-better/.goppi/eosa-checks/try-1.json
Next: Inspect the stored report and the saved eosa JSON before deciding whether to adopt the change. Merge is not authorized.
Authority: human_review required; merge authorized false; revert authorized false
```

When you install `goppi` only (without `eosa`), the command still finishes the local comparison and prints how to install `eosa`, while `goppi gate` rejects with exit code 3. The first two result lines are exactly:

```text
Result: better; gate rejected; eosa not checked (eosa_not_found) (synthetic example, not model or harness evidence)
Reason: improvement_met (held_in); eosa not checked: goppi did not find eosa. Install it with `uv tool install eosa@latest`, then try again.
```

When `eosa` is installed and agrees with `goppi`, `goppi gate` returns exit code 4 (`human_review_required`) and still authorizes no merge. A successful run shows that the local workflow works; it does not show that a real agent or harness improved.

Read the stored report:

```sh
cd goppi-better
goppi report --run try-1 --human
```

The report shows the sealed comparison question, stage counts, notices, and limits. For the legacy self-improvement gate example (`measurement_policy.v2`), run `goppi try --dir goppi-policy --scenario policy-better --human`.

Next, the [Quickstart guide](docs/QUICKSTART.en.md) explains each field and how to move from this
fixture to your own reviewed evaluation. The [Korean guide](docs/QUICKSTART.md) has more detail.

<details>
<summary>Build from source</summary>

Building needs Node.js 26.15.1 or later 26.x, or 24.11.0 or later on Node 24, and pnpm 9.15.9.
`.nvmrc` pins the development version, 26.15.1. Node 26 ships without Corepack, so install pnpm with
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
| Node.js version | 24.x, or 26.15.1 and later 26.x | A 26.x release below 26.15.1, and other majors, such as 25 and 27: `NODE_VERSION_UNSUPPORTED` |
| Node.js build | nodejs.org, nvm, fnm, and Homebrew on macOS (tested with 26.15.1, and with 26.15.0 before the minimum was raised) | A relative library that Goppi cannot pin: `NODE_EXECUTABLE_LOCATION_DEPENDENT` |
| Evaluated runner | You [install Pi `1.8.0`](docs/QUICKSTART.en.md#install-pi); goppi does not include it. Pi uses an explicit OpenAI-compatible endpoint and the [token prices that you declare](docs/FIRST_OWN_EVALUATION.md#declare-the-token-prices). For OpenRouter, goppi uses the cost that the provider reports. Opt-in Claude Code runs native baseline and paired runs with an API key. Goppi runs the versions that it has tested, `2.1.341` to `2.1.356`; see the [version list](docs/SUPPORT_MATRIX.md#claude-code-versions). | Other Claude Code versions: `CLAUDE_VERSION_UNSUPPORTED`. A `claude.ai` login is not supported yet. New calls through the old Claude preview are refused. Claude Docker runs and Claude environment tools are unsupported. Baseline runs of earlier versions remain readable, but this version refuses the comparison runs of `0.0.6` and earlier ([Versions and compatibility](#versions-and-compatibility)). CLI or MCP access alone does not make a client an evaluated runner. |
| Isolation | Native: a trusted local process with time and output limits; optional Docker route for stronger resource isolation | Native runs have no memory, CPU, PID, filesystem or network isolation; Docker still trusts the host, operator and daemon |

Known limits:

- Goppi starts a native run outside your project, but the agent has your permissions. An agent with file
  tools, such as Pi, can still open the hidden answers and the signing keys in `.goppi` by their path.
  Goppi does not detect this. If the answers must stay hidden, use the Docker route.

- Starting with `0.0.5`, Goppi copies Homebrew Node's relative libnode into a private executable snapshot.
  Goppi binds the library digest to the request and receipt.
  A library that cannot be pinned still causes `NODE_EXECUTABLE_LOCATION_DEPENDENT`.
  Check the result with `goppi doctor --human`.
  The `0.0.4` record does not include this change.
  Other Homebrew builds have not been checked.

- The Claude runner uses an installed CLI, a model and an API key. The plan holds only the name of the
  variable that has the key. Goppi checks the CLI version and the key before a run starts.
  It does not read or copy a `claude.ai` login. If you have only a subscription, make the answers in
  your own Claude Code session and [score them in pairs](docs/EXTERNAL_PAIRED_ASSESSMENT.md).
  The macOS and Linux paths passed with the real CLI and a fake local provider. On macOS, a small check
  with a real API key (12 cases, `claude-haiku-5-5`) also worked as expected. Billing and answer quality
  remain unverified. See [Claude native execution](docs/BASELINE_DISCOVERY.md#claude-native-execution) (Korean).

- In native Claude runs, in native Pi runs, and in live Pi baseline, cycle and paired runs (native or
  Docker), the evaluated process gets your provider key and can use the network. Goppi scans only
  the output it stores for that key. In a coding-task attempt, Pi runs without a network and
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

On 2026-12-15, the installed `0.0.4` candidate connected to Claude Code 2.1.341 with isolated local
settings. This is a record of that candidate, not of the current version. This check did not start a
model turn. Codex and Cursor were not checked on that candidate.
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

## Check a result with eosa

> **goppi holds the reins. eosa audits the ride.**
> [What goppi does](#what-goppi-does) explains what each command does. The npm package
> `@ntts9990/goppi` and the PyPI package [`eosa`](https://github.com/ntts9990/eosa) have
> separate version numbers. The table shows the eosa that was released with each goppi.
>
> | goppi | eosa |
> | --- | --- |
> | `0.0.7` (npm `@ntts9990/goppi`) | `0.0.7` (PyPI `eosa`) |
> | `0.0.6` (npm `@ntts9990/goppi`) | `0.0.6` (PyPI `eosa`) |
> | `0.0.5` (npm `@ntts9990/goppi`) | `0.0.5` (PyPI `eosa`) |
> | `0.0.4` (npm `@ntts9990/goppi`) | `0.0.4` (PyPI `eosa`) |
> | `0.0.3` (npm `@ntts9990/goppi`) | `0.0.3` (PyPI `eosa`) |
> | `0.0.2` (npm `@ntts9990/goppi`) | `0.0.2` (PyPI `eosa`) |

The third number of the two versions can differ. See which pairs work in
[Versions and compatibility](#versions-and-compatibility).

Start with eosa's [baseline audit](https://github.com/ntts9990/eosa/blob/main/AGENT_USAGE.md#audit-a-completed-goppi-baseline-as-common-evidence)
or [paired trajectory analysis](https://github.com/ntts9990/eosa/blob/main/AGENT_USAGE.md#compare-a-goppi-paired-trajectory).
Other tools can read the same export contracts. eosa's analysis does not authenticate the original
producer or authorize adopting a change.

## Versions and compatibility

**Versions `0.0.x` do not keep backward compatibility** (maintainer decision (2026-12-24)). This
replaces the decision of 2026-12-14, which made `0.0.3` the first version that keeps compatibility.

- Plans, policies, records and commands of an earlier `0.0.x` version can stop working in a later one.
  The files that goppi and eosa exchange can also change.
- A version can still read some older files. That does not mean that the next version reads them.
  For example, `0.0.6` reads a finished `goppi try` run of `0.0.2` to `0.0.5`, but `0.0.7` reads no
  comparison run of `0.0.6` or earlier. `0.0.7` reads the paired export files that `0.0.5` and `0.0.6`
  wrote in formats v1 and v2, and refuses those of `0.0.2`, `0.0.3` and `0.0.4`.

What to do:

- **Before you update,** finish each experiment that you started, with the version that started it.
  `goppi --version` shows your version. A later version can refuse an unfinished run or an older plan.
- **Keep** the full project folder, with `.goppi`, and write down the version that you used.
- **If a newer version refuses an older file,** do not edit the file. Read it with the version that
  wrote it. For example, `npx @ntts9990/goppi@0.0.6` starts `0.0.6` and does not change your installation.
  To read an export with an older eosa, goppi must also be the version that wrote it, because
  eosa first checks the file with the `goppi` on `PATH`. For example, run this command in the folder that
  contains `goppi-export`, an export of `0.0.4`:

  ```sh
  npx -p @ntts9990/goppi@0.0.4 -- uvx eosa@0.0.4 audit-trajectory --exchange "$(pwd -P)/goppi-export" --json
  ```

- **To continue with the newer version,** export the stored run again if that version can read the run.
  If it cannot, make a new plan and start a new run with a new alias.
- **Which goppi and eosa work together:** the first two numbers of the versions must be the same, for
  example `0.0`. The third number can differ. For example, goppi `0.0.5` with eosa `0.0.6` passed the
  check of installed pairs. In `0.0.x`, this rule alone is not sufficient: to check a
  comparison, `goppi try` and `goppi gate` of `0.0.7` need eosa `0.0.7`. eosa `0.0.6` cannot read their
  v4 export.
- **To find a pair,** use a row of the [version table](#check-a-result-with-eosa). If eosa refuses an export of a pair that is not in
  the table, finish your experiment, install the newest release of both, and export the stored run again
  if the new version can read it.
- **Read the [changelog](https://github.com/ntts9990/goppi/blob/main/CHANGELOG.md)** before you update.

This section is only about `0.0.x`. There is no decision yet about `0.1.0` and later versions.

## Documentation

| I want to… | Guide |
| --- | --- |
| Understand the synthetic result | [Quickstart](docs/QUICKSTART.en.md) · [Example interpretation](docs/PREVIEW_EXAMPLE.md) |
| Choose a workflow and read what evidence means | [Workflows and evidence](https://github.com/ntts9990/goppi/blob/main/docs/WORKFLOWS.md) |
| Run my first real baseline | [First evaluation](docs/FIRST_OWN_EVALUATION.md) · [Baseline discovery](docs/BASELINE_DISCOVERY.md) |
| Assess one final answer from another agent | [One-case answer assessment](docs/OPERATOR_ANSWER_ASSESSMENT.md) |
| Compare submitted answers from another tool | [External paired assessment](docs/EXTERNAL_PAIRED_ASSESSMENT.md) |
| Record a reviewed external run and export common paired input | [External run import](docs/EXTERNAL_RUN.md) |
| Compare a harness change | [Native evaluation](docs/LOCAL_NATIVE_EVALUATION.md) · [Docker evaluation](docs/LOCAL_DOCKER_EVALUATION.md) |
| Compare scores at the same cost | [Cost and score report](docs/COST_SCORE_REPORT.md) |
| Run one coding task with the live model | [Task path first run](docs/TASK_QUICKSTART.md) (Korean) · [Task world reference](https://github.com/ntts9990/goppi/blob/main/docs/TASK_WORLD.md) |
| Connect an AI client | [MCP setup and trust boundaries](docs/MCP.md) |
| Export evidence | [Baseline export](docs/BASELINE_DISCOVERY.md) · [Paired export](docs/PAIRED_EXPORT.md) · [Historical and reviewed answer exchange](docs/OPERATOR_ANSWER_EXCHANGE_PROFILE.md) |
| Interpret measurements and reports | [Measurement profiles](docs/MEASUREMENT_PROFILES.md) · [Report guide](docs/REPORT_GUIDE.md) · [Report schema](docs/REPORT_SCHEMA.md) · [Product contract](docs/PRODUCT_CONTRACT.md) |
| Understand trust and isolation | [Support matrix](docs/SUPPORT_MATRIX.md) · [Execution boundaries](https://github.com/ntts9990/goppi/blob/main/docs/EXECUTION_BOUNDARIES.md) |
| Back up, resume, or repair records | [Observation storage](docs/OBSERVATION_STORAGE.md) · [Operations runbook](docs/OPERATIONS_RUNBOOK.md) |

## Contributing, security and license

goppi is pre-1.0 software published on npm. Commands, files and formats can change between `0.0.x`
versions, also if a format has a version number; see
[Versions and compatibility](#versions-and-compatibility). The npm `0.0.1` preview keeps its original MIT registry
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
