# Quickstart: run Goppi and read the evidence

This guide covers the shortest supported first use of Goppi `0.0.7`, published on npm as
`@ntts9990/goppi`. It runs a deterministic synthetic comparison without a model API key, stores the
result locally, and shows how to read it. The result shows that this local workflow completed;
it does not show that a real agent, model, or harness improved.

## Requirements

- macOS or Linux; WSL2 is an unverified compatibility path, and native Windows is unsupported
- Node.js `24.x`, or `26.15.1` and later `26.x`, to run the installed CLI. From `0.0.6`, Goppi
  refuses an older `26.x` with `NODE_VERSION_UNSUPPORTED`; 26.15.1 fixes CVE-2026-143945 in
  `JSON.parse()`.
- `0.0.5` added support for Homebrew Node on macOS. `goppi try` passed with Homebrew Node
  26.15.1 on an Apple silicon Mac, and with 26.15.0 before the minimum was raised; a Homebrew
  Node 26 must now be 26.15.1 or later too. Goppi copies its relative engine library into a private
  executable snapshot. Run `goppi doctor --human` to check whether Goppi can pin that library.
  The `0.0.4` record does not include this change.
  Other Homebrew builds have not been checked.
- For a source build: Node.js `26.15.1` or later `26.x`, or `24.11.0` or later on Node 24 (`.nvmrc` pins `26.15.1`), and pnpm `9.15.9`
- An internet connection to install the package; Git for a source build

## Install from npm

```sh
node --version
npm install -g @ntts9990/goppi@0.0.7
goppi --version
goppi try --human
```

`goppi --version` prints `@ntts9990/goppi 0.0.7` and a
[code number](PAIRED_EXPORT.md#installed-code-number), such as `(code 7172dc1addd1)`. Install the scoped name `@ntts9990/goppi`.

`try` creates a new `goppi-try/` directory below the current directory. A later identical call can
reuse Goppi's completed example, but unrelated existing content, files, and symbolic links are
refused. It makes no model call and needs no provider credential.

The folder `.goppi/` holds your signing key and the hidden cases. Goppi writes `.goppi/.gitignore`,
which keeps the folder out of `git add .`. If you use 0.0.6 or earlier in a Git repository, add the
line `.goppi/` to `.gitignore` before the first commit.

`try` runs the synthetic comparison (`measurement_policy.v3`), exports paired exchange v4, runs the installed `eosa check-result`, saves the raw `eosa` JSON to `goppi-try/.goppi/eosa-checks/try-1.json`, and prints one conclusion line, the reason, the JSON path, and the next action. With a matching `eosa` installed, the summary lines are:

```text
Result: better; gate human_review_required; eosa checked (synthetic example, not model or harness evidence)
Reason: improvement_met (held_in); eosa check passed and agreed with goppi.
Eosa JSON: .../goppi-try/.goppi/eosa-checks/try-1.json
Next: Inspect the stored report and the saved eosa JSON before deciding whether to adopt the change. Merge is not authorized.
Authority: human_review required; merge authorized false; revert authorized false
```

If `eosa` is not installed, `goppi try` reports `eosa not checked (eosa_not_found)` and installation instructions; if the first two version numbers of `goppi` and `eosa` differ, it skips the check and prints the reason and the selected `eosa` path. `goppi gate` rejects both with exit code 3, and returns exit code 4 (`human_review_required`) only when `eosa` checked the v4 exchange, passed, and agreed with `goppi`. Merge is still not authorized. For the legacy self-improvement gate fixture (`measurement_policy.v2`), pass `--scenario policy-better`.

## Read the stored result

From the directory where you ran `try`:

```sh
cd goppi-try
goppi report --run try-1 --human
goppi run show --run try-1 --human
```

`run show --human` shows project-relative **Evidence locations to inspect** and separate
**Command authority** facts: human review is required; merge and revert are not authorized.
The displayed paths point to material to inspect, not proof of valid content or execution origin.
`evidence_scope.result_authentication` means this local read checked the stored result with its
integrity key. Stage source binding is checked separately only for supported isolated Docker runs.
`unavailable` and `not_captured` are neither failed scores nor zero observations; none of these
states certifies verifier correctness or an independent producer.

Read these fields separately:

| Field | Meaning |
| --- | --- |
| `observed_change` | What changed in the measured synthetic pairs |
| `classification` | What the declared decision policy supports |
| paired and missing counts | How much comparable evidence exists |
| `Both failed`, `Both passed`, `Fail to pass`, `Pass to fail` | What the complete pairs of each stage did, baseline first; they show why a difference is 0 |
| limitations and next action | What the evidence does not establish and what requires review |
| merge/revert authority | Whether the record grants either action; this example grants neither |

A zero command exit means Goppi produced the contracted result. It does not mean that the candidate
was approved. Missing, unknown, verifier failure, incomplete execution, and a negative outcome are
different states and must remain different when another tool summarizes the report.

For an AI agent, `goppi try --json` provides `next_command_working_directory`, executable
`next_commands`, and the absolute `documentation` path. Run a follow-up command from that working
directory. The commands use the exact Node entry used for this invocation, so a source checkout
does not require a globally installed `goppi` binary. These fields only guide inspection of the
synthetic result; they do not authorize a real evaluation or model spending.
The success result also carries `approved_evalset.alias` and the authoritative
`approved_evalset.draft_digest` from the synthetic approval. Those fields describe the synthetic
paired fixture. They do not create inputs for the separate one-case answer assessment, and the
fixture's approval and cases must not be reused for real work. To assess one externally produced
final message, follow the [one-case answer assessment guide](OPERATOR_ANSWER_ASSESSMENT.md) with a
separately reviewed canonical private case spec and answer file.

## Install Pi

Since `0.0.6`, the Goppi package includes no Pi and no AI provider SDK. A native Pi evaluation uses
the Pi that you install. Goppi supports only Pi `1.8.0`. The synthetic example, stored records,
Claude Code evaluations, and Docker evaluations do not need this installation.

Install Pi, then check that Goppi finds it. The second command makes no model call.

```sh
npm install -g --ignore-scripts @earendil-works/pi-coding-agent@1.8.0
goppi config plan profile --human
```

If you use a different Pi version, install `1.8.0` in a separate folder and select its `pi` command.
Run these commands in a folder outside the project that you evaluate:

```sh
npm install --prefix "$PWD/goppi-pi" --ignore-scripts @earendil-works/pi-coding-agent@1.8.0
export GOPPI_PI_EXECUTABLE="$PWD/goppi-pi/node_modules/.bin/pi"
goppi config plan profile --human
```

Goppi looks for Pi `1.8.0` in this order. It does not start Pi to find it.

1. The `pi` command in `GOPPI_PI_EXECUTABLE`. If this variable is set, Goppi looks nowhere else.
2. A Pi in the same npm folder as Goppi.
3. The `pi` commands on `PATH`.

If there is no usable Pi, the command exits with code `3`. The first line on standard error is
`ERROR: <code>`. The next line tells you how to correct the problem. With `--json`, standard error
has the same code and remediation in the `goppi.cli_error.v2` format.

| Code | Meaning |
| --- | --- |
| `NATIVE_PI_NOT_FOUND` | Goppi did not find Pi. |
| `NATIVE_PI_VERSION_UNSUPPORTED` | The Pi that Goppi found is not version `1.8.0`. |
| `NATIVE_PI_INSTALLATION_INVALID` | The Pi `1.8.0` installation does not have a necessary package, has a different version of it, has a missing or damaged file, or has a file that Goppi cannot verify. |
| `NATIVE_PI_RUNTIME_CHANGED` | A Pi file changed while Goppi read it. |

pnpm can connect the same Pi package in two projects with hard links. If you install it in another
project while a Goppi command reads Pi, Goppi reads the file again and continues if the content is the
same. If the file does not stay unchanged for one read in about one second, the command stops with
`NATIVE_PI_RUNTIME_CHANGED`. Let the installation finish, then run the command again. To prevent
this, install Pi with npm as shown above: npm copies the files.

## Build from source

From a reviewed Goppi checkout, build and run the same example with the built entry point:

```sh
node --version
pnpm --version
pnpm install --frozen-lockfile --ignore-scripts
pnpm run build
node dist/cli.mjs --version
node dist/cli.mjs try --human
cd goppi-try
node ../dist/cli.mjs report --run try-1 --human
```

Do not combine source-checkout commands with a different installed package.

## Install a maintainer-provided candidate tarball

Use this route only to review an unreleased candidate, when a maintainer gives you both the exact
`.tgz` file and its SHA-256. The tarball is not a public download and a version string alone does
not identify its bytes.

First calculate the checksum and compare it character for character with the supplied value.
On macOS:

```sh
shasum -a 256 /absolute/path/to/maintainer-provided-goppi.tgz
```

On Linux:

```sh
sha256sum /absolute/path/to/maintainer-provided-goppi.tgz
```

Stop if the value differs. Install the verified file in a new consumer directory:

```sh
mkdir goppi-preview-consumer
cd goppi-preview-consumer
npm init -y
npm install --ignore-scripts --no-audit --no-fund /absolute/path/to/maintainer-provided-goppi.tgz
export PATH="$PWD/node_modules/.bin:$PATH"
goppi --version
goppi try --human
cd goppi-try
goppi report --run try-1 --human
```

Check `goppi --version`, `goppi --help`, and the documentation included in that package before
using it. Do not combine source-checkout commands with a different installed package.

## Move to your own evaluation

Do not reuse the synthetic cases, approval, or observed result. Start with [your first baseline
evaluation](FIRST_OWN_EVALUATION.md) and make each boundary explicit:

The no-model-call `try` example uses a deterministic paired-cycle plan; it cannot become a baseline
discovery plan. A real baseline needs a reviewed evalset, verifier, supported runner plan, and a
separate input-bound execution grant. Pi needs an explicit OpenAI-compatible endpoint and credential.
The opt-in native Claude runner needs a tested Claude Code version and an API key. A `claude.ai` login
is not supported yet. See [Claude native execution](BASELINE_DISCOVERY.md#claude-native-execution) (Korean).
Drafting and `baseline prepare` make no evaluated-model call. The verifier check
runs your verifier code, which may have its own external effects. `baseline execute` can incur model
charges; review the grant and provider billing separately.

1. Author cases from the real task, with source groups and a split fixed before candidate results.
2. Keep private expected material out of the candidate harness and case instructions.
3. Challenge the verifier with known-correct, known-wrong, missing, and malformed answers.
4. Review every case and checklist item before approving the evaluation set. Approval records a
   local review; it does not prove provenance, verifier validity, or external independence.
5. Run the baseline first. Propose one bounded change only after the baseline exposes a concrete
   failure, then compare baseline and candidate under one sealed plan.

The native verifier is trusted local code. It can access the host filesystem, network, environment,
and credentials available to its process. Native execution has time and output limits but does not
provide CPU, memory, PID, filesystem, or network isolation. Use the documented Docker route when
you need its stronger resource boundary. A native process starts outside the project, but it can
open the project by its absolute path. It can then read the private evaluation data and signing
keys. See
[Where a native process runs](https://github.com/ntts9990/goppi/blob/main/docs/EXECUTION_BOUNDARIES.md#where-a-native-process-runs).

## Use Goppi from an AI client

The CLI and local stdio MCP server read the same stored evidence. MCP is read-only by default:

```sh
goppi mcp --project /absolute/path/to/project
```

From a source checkout, run `node /absolute/path/to/goppi/dist/cli.mjs mcp` with the same options.

Use the project's actual path. Goppi always refuses a project path that is itself a symlink, and
refuses an ancestor symlink whose directory entry is writable by the effective process. Static
macOS aliases such as `/tmp` and `/var` still work. The
startup check uses effective uid/gid, supplementary groups, and POSIX mode bits. It does not cover
root capabilities, ACLs, network-filesystem policy, or every same-user race after the check.

The default MCP tools can inspect the project, validate a sealed plan, list runs, and show a stored
run. They do not approve evaluation sets or start an evaluation. `--allow-execution` is a separate,
explicit startup choice and still grants no merge or revert authority. See [MCP setup and trust
boundaries](MCP.md) before enabling it.

The selected runner for new work is Pi `1.8.0`; see [Install Pi](#install-pi). Versions `0.0.x` do not keep
backward compatibility; see [Versions and compatibility](../README.md#versions-and-compatibility). Other AI
clients may inspect Goppi evidence through the CLI or MCP; that does not make them supported
evaluation runners.

## Detailed guides

- [Interpret the synthetic example](PREVIEW_EXAMPLE.md)
- [Run a first baseline with your own agent](FIRST_OWN_EVALUATION.md)
- [Assess answers produced outside Goppi](OPERATOR_ANSWER_ASSESSMENT.md)
- [Run a native paired evaluation](LOCAL_NATIVE_EVALUATION.md)
- [Use the explicit Docker path](LOCAL_DOCKER_EVALUATION.md)
- [Understand supported runtimes and trust boundaries](SUPPORT_MATRIX.md)
- [Back up, resume, and diagnose local records](OPERATIONS_RUNBOOK.md)
