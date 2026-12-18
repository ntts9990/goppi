# Quickstart: run Goppi and read the evidence

This guide covers the shortest supported first use of Goppi `0.0.3`, published on npm as
`@ntts9990/goppi`. It runs a deterministic synthetic comparison without a model API key, stores the
result locally, and shows how to read it. The result proves that this local workflow completed;
it does not prove that a real agent, model, or harness improved.

## Requirements

- macOS or Linux; WSL2 is an unverified compatibility path, and native Windows is unsupported
- Node.js `24` or `26` to run the installed CLI. `0.0.5` adds support for Homebrew
  Node 26.15.0 on macOS. Goppi copies its relative engine library into a private
  executable snapshot. Run `goppi doctor --human` to check whether Goppi can pin that library.
  The `0.0.4` record does not include this change.
  Other Homebrew builds have not been checked.
- For a source build: Node.js `26`, or `24.11.0` or newer on Node 24 (`.nvmrc` pins `26.14.0`), and pnpm `9.15.9`
- An internet connection to install the package; Git for a source build

## Install from npm

```sh
node --version
npm install -g @ntts9990/goppi@0.0.3
goppi --version
goppi try --human
```

`goppi --version` prints `@ntts9990/goppi 0.0.3`. Install the scoped name `@ntts9990/goppi`.

`try` creates a new `goppi-try/` directory below the current directory. A later identical call can
reuse Goppi's completed example, but unrelated existing content, files, and symbolic links are
refused. It makes no model call and needs no provider credential.

The first two result lines are:

```text
Result: classification indeterminate; observed change better; 36 paired / 0 missing (synthetic example, not model or harness evidence)
Authority: human_review required; merge authorized false; revert authorized false
```

The generated candidate performed better in this fixture. The classification remains
`indeterminate` because confirmation is disabled. The 36 pairs are stage-level comparison units,
not 36 independent cases.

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

First calculate the checksum and compare it character for character with the supplied value:

```sh
# macOS
shasum -a 256 /absolute/path/to/maintainer-provided-goppi.tgz

# Linux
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
The opt-in native Claude runner uses the user's existing login. See [Claude native execution](BASELINE_DISCOVERY.md#claude-native-execution).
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
you need its stronger resource boundary.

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

The selected runner for new `0.0.3` work is Pi `1.8.0`. `0.0.3` is the first forward-compatibility
baseline; compatibility with and migration from earlier specifications and records are outside the
guarantee. Other AI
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
