# Release gate

A commit becomes a public release candidate only when the release gate is green for it. Work
toward a release is judged per candidate, not per pull request: one gate decides, and
independent reviews are attached to the candidate as a whole (maintainer decision
(2026-12-09)). The gate does not publish, tag or change a version; [Releasing](../RELEASING.md)
covers those steps, and a green gate does not authorize them.

**English** · [한국어](RELEASE_GATE.ko.md)

## Run it

Use Node.js from `.nvmrc` (a self-contained build such as fnm's, not Homebrew's) and pnpm from
`packageManager`, in a clean and complete checkout of the candidate commit:

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm run release:gate --node /absolute/path/to/node24/bin/node
```

Each criterion below ends as **PASS**, **FAIL** or **NOT CHECKED**. A skipped or unavailable check
is NOT CHECKED, and NOT CHECKED is never a pass. The verdict is `pass` only when every check
passed, `fail` when any failed, `partial` for a run of checks selected with `--only` that did not
fail, and otherwise `incomplete`. Exit codes: 0 pass, 1 fail, 2 incomplete or partial, 64 usage
error. A check can also carry warnings, listed under the table: they do not change its status,
but read them before relying on a PASS.

The gate writes `result.json` (schema `goppi.release_gate_result.v1`: commit, host, the gate's own
commit and whether its checkout was clean, options including the snapshot manifest's path and
committed blob, whether `--eosa-ref` was passed explicitly (`eosa_ref_explicit`), and the Node.js
version used for each supported major, the eosa pin with the commit
the run used, the tarball's name, SHA-256, pack command and npm version, the
[agent run](#agent-run)'s record (`agent_run`), and every check's status and reason), `result.md` (the same table it prints) and
one log per command, under `qa-evidence/release-gate/<UTC time>/` or `--out <new-dir>`. The gate
refuses an output directory inside the candidate or its own checkout unless Git ignores it, since
its files would otherwise make the candidate look modified. The gate removes `GH_TOKEN` and
`GITHUB_TOKEN` from the environment of every command it starts except the GitHub API reads of
the `quality` check. It also removes the variables that bind Git to one repository, such as
`GIT_DIR`, from the environment of every command. The first command, `git rev-parse --local-env-vars`,
gets only `PATH`. If Git fails or omits `GIT_DIR`, the gate exits 1 and writes no result. It
reports the reason without printing Git's output. The commands still run as the same user and could read the gate's own
environment, so give the gate only a read-only token. The Linux workflow gives it none: it runs
with `--quality=skip`, and the macOS run supplies the `quality` check.

| Option | Effect |
| --- | --- |
| `--node <path>` | A Node.js executable for the install check of its major; repeat for each. Without one, the major of the running Node.js is checked and the other is NOT CHECKED. |
| `--skip-docker` | Records the Docker check as NOT CHECKED. |
| `--agent-run` | Runs the [agent run](#agent-run). It works only on a GitHub-hosted Linux x64 runner and is FAIL on any other host. Without the option, the check is NOT CHECKED. |
| `--quality=ci` (default), `local`, `skip` | Where the full quality gate's result comes from; see the quality criterion. |
| `--repo <checkout>` | Judges another clean checkout, such as a detached worktree at the integration head, with this gate. By default the gate judges its own checkout. The gate's own checkout must then also be committed and clean, and the result records its commit. |
| `--eosa-ref <commit>` | The full eosa commit to check against instead of the default in `EOSA_PIN`; see [eosa pin](#eosa-pin). The result records it. |
| `--only <id>,<id>` | Runs only these checks besides `candidate` and `toolchain`, which always run; the others are NOT CHECKED and the verdict is `partial`. `eosa` and `homebrew-node` use the installed package, so select an install check with them; without one, `eosa` compares only its pin. |
| `--partial` | Marks one part of a verdict that `merge` completes. Exits 0 unless a check failed; the verdict still says incomplete. |

### One verdict from two hosts

Docker runs on one maintainer Mac, one Docker gate at a time, while Linux has its own runner.
The manual **Release gate** workflow in the development repository runs the gate on a
GitHub-hosted Linux runner with Node.js 24 and 26, `--agent-run --skip-docker --partial` and the
required `eosa_ref` input as `--eosa-ref`, and uploads
the result as the `release-gate-linux` artifact. It can be dispatched once the workflow is on the
default branch. Select the candidate's branch for the run: the gate judges the commit at the head of
that branch. Do not edit the workflow for a new candidate. On the Mac, run the gate with Docker, then combine the results of the same commit:

```sh
pnpm run release:gate --node /absolute/path/to/node24/bin/node --eosa-ref <eosa commit> --out /absolute/path/mac
node scripts/release-gate.mjs merge --out /absolute/path/candidate linux/result.json mac/result.json
```

In the merged result a check failed if any run failed it, passed if no run failed it and one
passed it, and is otherwise NOT CHECKED. `candidate` and `toolchain` describe each run's own tree
and tools, so they pass only when every run passed them. `merge` refuses results for different
commits (including a snapshot or rehearsal root commit paired with a development commit), a mix of a
snapshot or public repository run (no snapshot manifest) with a development repository run, results
from different or modified gate checkouts, with different eosa pins (including the eosa commit),
without an explicit `--eosa-ref` (`options.eosa_ref_explicit` must be `true`), of different
tarballs or judged with different snapshot manifests, and results that hold a check this gate does
not know. It also refuses a result whose `agent-run` check passed when `agent_run` names another
commit, has no run link, is not a pass or does not show one pass with each pinned Claude Code
version. It runs only in a clean checkout at the gate commit that produced the results. The merged
result keeps the gate commit, eosa pin, tarball, agent run record and warnings.

#### Which repository each run belongs to

Both the final Linux release-gate run and the final macOS release-gate run belong to the development
repository, on the exact same candidate commit. The development repository holds the public snapshot
manifest (`release/<dir>/manifest.json`, required by `public-tree`), and its regular Linux CI runs
on the development repository's self-hosted Linux runner, so the manual **Release gate** workflow
(`.github/workflows/release-gate.yml`) runs in the development repository on the candidate commit
and merges directly with the macOS run of that same commit.

Merging a Linux result from a snapshot, rehearsal, or public repository with a macOS result from the
development repository is not supported. A snapshot built by `scripts/public-snapshot.mjs` is a
separate history-free root commit without the snapshot manifest, so its commit SHA differs from the
development candidate; `merge` refuses different-commit and cross-repository combinations with an
error pointing back to the development candidate commit.

Once the candidate passes the release gate in the development repository and the snapshot commit is
pushed to the public repository (`ntts9990/goppi`), the public repository verifies that exact public
tree on its own: its `ci.yml` runs `Quality / Linux`, `Full / Linux` and `Packed runtime / macOS`,
and on release its `.github/workflows/release.yml` verify job packs the tagged public commit with
`scripts/pack-release.mjs`, requires the merged gate's `package.sha256`, and runs
`quality:acceptance` and the preview check before publication. A standalone `release-gate.yml` run
in `ntts9990/goppi` may still be run on the public commit for its own check (`public-tree` remains
NOT CHECKED there), without merging it with a development-repository run.

Merging a Linux and a macOS result needs both runs to pack the same bytes with the same command
and npm version; if their SHA-256 differ, `merge` refuses them, and the candidate has no passing verdict. `merge` cannot tell whether a
run was left out, so give it every run of the commit, including failed or `--only` runs; picking
only the runs that passed hides a flaky check.

A Linux run is required. Only the Linux workflow can do the `agent-run` check, so a macOS run alone
ends as `incomplete`. The Linux run also adds the packed install and eosa checks on Linux. The CI
full run that the `quality` check requires covers the other Linux product behavior.

### Agent run

The `agent-run` check runs the installed Claude Code CLI through goppi's baseline and paired cycle. It
does this two times: with the oldest and with the newest version that goppi accepts
(`CLAUDE_CODE_NATIVE_VERSIONS` in `src/runner/claude-code-native-versions.ts`). The two runs come one
after the other, each with its own container and its own copy of the candidate. If the run of one
version fails, the other one still runs, and the check is FAIL. If a download or an SHA-256 is wrong,
the check is FAIL and no version runs. The versions between the two do not run here.
A fake provider on the loopback interface answers the CLI. The check calls no real provider and uses
no account or API key.

**The commit.** The check tests the commit that the gate judges. It makes a `git archive` of that
commit, and the container runs the files of that archive. The tested SHA in the record comes from
the archive itself. In a workflow run, `GITHUB_SHA` must also be that commit. No commit or branch is
written in the workflow, so a new candidate needs no change to a file.

**The pins.** The two Claude Code versions, their SHA-256 and the Node.js images are pinned in
`AGENT_RUN` in `scripts/release-gate.mjs`. If the two versions are not the oldest and the newest
version of the candidate's list, or the list is not in order, the check fails before it downloads a file. A test of the quick
checks (`quality:quick`) fails also. If `.nvmrc` names a Node.js version without a pinned image, the
check fails. Add the image in that case.

**The isolation.** The container has no network, no capabilities and a read-only image. It mounts only
the copy of the candidate, one pinned CLI and the result directory of that version. Its home directory is temporary.
The tests also refuse to start if they can reach an external address. The check changes no sysctl or
AppArmor setting.

**The host.** The check refuses every host that is not a GitHub-hosted runner, before it starts a
command. GitHub discards that runner after the job. Thus the candidate's code in this check cannot
reach a self-hosted runner, its Docker daemon, a login or a shared `PATH`.

**The record.** `agent_run` in `result.json` holds `status`, `commit` (the tested SHA), `run_url`,
`node`, `image` and `claude_code`. `claude_code` has one entry for each version: `version`, `status`
(`passed`, `failed` or `not_run`) and the test counts in `tests`. `result.md` shows the status, the
SHA and the link. The directory `agent-run/<version>/` of the result holds the Vitest report and the
observed versions. A run that stops early leaves `status: failed`, and `commit` is `null` if no
archive was made.

### Ubuntu installation check

This check runs only in the development repository.
For the checkout and tags from `v0.0.5` onward, `--expect-refusal` defaults to `yes`.
The check fails if it cannot detect refusal of unpatched Node.js 26.
Earlier tags have no default. An explicit `yes` or `no` overrides the default.

## Criteria

| ID | What | How | Passes when |
| --- | --- | --- | --- |
| `candidate` | The candidate is one commit | `git rev-parse HEAD`, `git status --porcelain --untracked-files=all`, `git config --bool core.sparseCheckout`, `git ls-files -v`, `git status --porcelain --ignored=matching`, at the start and again after the last check | No uncommitted or untracked file; no ignored file other than `node_modules/`, `dist/` and `qa-evidence/`, since ignored files still reach the build, pack and tests (the gate's own build, Docker and quality steps write only under these three and the system temporary directory, so the final recheck sees nothing of theirs); no file hidden from `git status` by the assume-unchanged or skip-worktree bit, the checkout is not sparse, and HEAD and the tree are unchanged when the run ends. With `--repo`, the gate's own checkout must meet the same conditions at both points, except the ignored-file rule: only its tracked code runs. Whether `node_modules/` matches the lockfile is not checked. The result records the commit. |
| `toolchain` | The pinned tools ran the gate | `process.version`, `pnpm --version` | Node.js equals `.nvmrc` and pnpm equals `packageManager`. |
| `docs` | Documents agree with the package | Reads `package.json`, both READMEs, `CHANGELOG.md` and the lowest supported Node.js releases | Both READMEs pair this version with eosa's pinned version in the compatibility table, their Node.js badge shows the supported majors (24 and 26), their requirement sentence and support table state the lowest releases (24.x, or 26.15.1 and later 26.x) (other text that names a version is not checked), `engines.node` is exactly `^24.0.0 \|\| ^26.15.1`, and the CHANGELOG has an entry for the version. |
| `public-tree` | The public tree carries no internal or secret material | `node scripts/public-snapshot.mjs build --commit <commit> --manifest <manifest> --out <temp>`, where the manifest is the one committed `release/<dir>/manifest.json` with schema `goppi.public_snapshot_manifest.v1` | Exactly one such manifest exists (a second one fails the check), and the build exits 0 with zero findings. Its marker check searches every public path and text for the markers the manifest lists, and only those: the internal stage codes it names (not every short code such as a letter and a digit), internal agent and role names and the decision sources named after them, orchestration identifiers (`task_`, `ctx_`, `msg_`, `item_`, `dispatch_` or `term_` with twelve hex digits), private network names, local home paths, host names, private repository names, a withdrawn product name, e-mail addresses, links into development history and the secret formats it names (Anthropic, OpenAI-style, GitHub, npm, AWS access key IDs, Slack, Google API, Hugging Face, GitLab and Stripe live keys, JSON Web Tokens and private key blocks; not every secret format). Each allowance is an exact reviewed synthetic value. The same build also checks references to excluded paths, package scripts and workflow permissions. |
| `install-node-24`, `install-node-26` | The packed package installs and its Quickstart runs on each supported Node.js major | `node scripts/pack-release.mjs` once (see [The tarball](#the-tarball)); then per major, in a new temporary home and project: `npm init --yes`, `npm install --ignore-scripts --no-audit --no-fund <tarball>`, `goppi --version`, `goppi --help`, `goppi try --human`, `goppi report --run try-1 --human` | Every command exits 0; `--version` prints `@ntts9990/goppi <version> (code <12 hex digits>)`; `--help` lists the commands including `try`; `try --human` prints the README's two Quickstart result lines exactly. The result records the tarball's SHA-256, its pack command, the npm version and each Node.js version. |
| `eosa` | eosa at the pinned commit pins this tarball, reads goppi's exports and accepts goppi's own verifier report on them | Fetches the pinned eosa commit with Git. Reads `fixtures/conformance/goppi-execution-v2/pins.json` (see [eosa pin](#eosa-pin)). Compares the release version, source commit, tarball SHA-256 and pinned goppi exchange contract (`exchange_contract_path`, `exchange_contract_sha256` and the committed index file) with the candidate. Older 0.0.3 and 0.0.4 pins without `release` use `goppi_tarball_sha256`. Then installs `eosa-core` and `eosa` at the pinned commit into a new Python 3.12+ virtual environment with pip, checks `pip freeze` to confirm both were installed from the pinned repository and commit, then exports the Quickstart run with `goppi run export-paired` in format v4, and runs `eosa check-result --exchange <export> --expected-manifest-sha256 <SHA-256 of its manifest.json> --json` on it. goppi refuses v1 and v2 for that run. So the check seals the example plan `native-plan-authoring.json` and runs it with `--for-self-improvement-gate` in the Quickstart project. It exports this second run in format v1 and in format v2, and runs `eosa audit-trajectory --exchange <export> --goppi-executable <installed goppi> --json` on each. It also runs `goppi run verify-paired --input <export> --json` on each of the three exports | `pip freeze` reports both `eosa-core` and `eosa` at the pinned commit; `eosa --version` prints the pinned version, with or without a code number, but not `(code unknown)`; `check-result` exits 0 with `status: passed`, `conclusion: human_review_required`, no differences and no reasons, for the SHA-256 that the gate calculated, the candidate's goppi version and the pinned eosa version; its recorded and its calculated `result`, `reason` and `stage` are equal to `paired/result.json`, which the gate reads itself; the second run ends as `better` with no missing pair; `verify-paired` reports `valid`, and the format, manifest digest and row count that goppi gave for that export; each audit exits 0 with `goppi_trajectory_review.v3` (v1) or `.v4` (v2), `state: analyzed`, `verifier_report_state: report_accepted`, `content_closure: verifier_reported_valid`, `verifier_source: operator_configured_executable` and each exported row. The audits mean that eosa ran the installed goppi's `run verify-paired` and accepted its report and selected fields; eosa does not establish the verifier's identity. The result records the pin and `pip freeze`; the dependencies are not pinned by hash. |
| `eosa-acceptance` | The eosa commit that accepted the exchange contract is in the history of eosa `main` and of the eosa commit under test | Reads the commit from `fixtures/exchange-contract/eosa-acceptance.json`. Fetches the history of eosa `main` and of the pinned eosa commit with Git, without file contents. | Both histories contain the commit. A missing or malformed file, a file for another contract, a commit that is not in both histories, or a pinned commit that eosa does not have is FAIL. If the gate cannot read the eosa repository, the check is NOT CHECKED. |
| `homebrew-node` | Homebrew Node.js behavior matches the CHANGELOG | On macOS with Homebrew's `node` installed: the installed CLI's `try --json` run with that `node` in an empty directory | While the version's CHANGELOG known limitations list it (as in 0.0.2 and 0.0.3), `try` exits 3 with `NODE_EXECUTABLE_LOCATION_DEPENDENT` and writes nothing; once a version lifts it and stops listing it, `try` must exit 0 with that `node`; an abort or any other failure fails the check. A mismatch either way fails. Without Homebrew's `node`, or off macOS, it is NOT CHECKED, so a passing verdict needs a Mac with Homebrew's `node` installed. A Homebrew Node.js 26 must be 26.15.1 or later: run `brew upgrade node` on that Mac before the gate. With an older 26.x, `try` refuses with `NODE_VERSION_UNSUPPORTED` and the check fails. |
| `docker` | The real Docker gate | `docker ps`, then `sh docker/pi-1.8.0/build-and-inspect.sh`, `pnpm run test:docker`, `pnpm run test:e2e:docker`, `pnpm run test:e2e:task-run:docker`; the last two install the gate's tarball through `GOPPI_ACCEPTANCE_TARBALL` | Every command exits 0. It is NOT CHECKED when skipped, when the daemon is unreachable, or when a container labelled `dev.goppi.*` or with a goppi image is already running. |
| `agent-run` | Oldest and newest accepted Claude Code run on this commit, offline with a fake provider | With `--agent-run`, for each of the two pinned Claude Code CLIs: the files of `git archive <commit>`, a copy of `node_modules/`, then Vitest on `tests/application/baseline-discovery.test.ts` and `tests/application/live-execution/native-cycle.test.ts` in the pinned Node.js image with `--network none`; see [Agent run](#agent-run) | The archive's commit ID equals the candidate. With each CLI, each of the two required installed-CLI tests ran once and passed, and every other test in the two files passed. A missing, skipped, todo or failed test with one CLI is FAIL. A different commit, host, CLI checksum or version is FAIL. Pins that are not the oldest and the newest version of the candidate's list are FAIL. Without `--agent-run` it is NOT CHECKED, which is not a pass. |
| `quality` | The full quality gate passed on this commit | `--quality=ci`: reads the GitHub Actions runs of this commit through `gh api`. `--quality=local`: `pnpm run quality:full`. | `ci`: every `CI` workflow run of this exact commit, manual or automatic, is read with its latest attempt's jobs, every page of each listing. A listing that cannot be read whole is NOT CHECKED. Any run still in progress makes the check NOT CHECKED, and any failed, timed-out or unstarted job in any run makes it FAIL, whatever other runs show. Otherwise it passes when one finished run ran the full or acceptance profile: its product-test shards ran and succeeded, and the merged product-test job (`Product tests / Linux`, or `Full / Linux` in the public repository) and `Quality / Linux` succeeded. A quick run is not evidence of the full gate, and a cancelled run is not evidence. A pull-request run tests the merge with its base rather than exactly this commit, so its failures count but it is not full evidence. A job that failed, timed out (`timed_out`) or was cancelled (`cancelled`, which GitHub also records when a job hits its time limit) in an earlier attempt of a run that was then rerun is listed as a warning: the latest attempt decides the status, and the warning keeps a flaky or timed-out job visible. No full run or an unreadable API is NOT CHECKED. `local`: the command exits 0. |

The product test stage includes `tests/verifier/korean-verdict-regression.test.ts`. It runs 37
synthetic Korean cases and 36 English pairs. The Hangul script property case has no equivalent
English pair. The `quality` criterion cannot pass if this test fails.

### Installed pair check

The public `release.yml` calls `.github/workflows/published-pairs.yml` twice for a release tag, with
read-only repository permission:

- **Before npm.** `candidate-pairs` checks the tarball that the verify job packed. The publish job
  needs every pair to pass, so nobody is asked to approve and npm gets nothing while a pair fails.
- **After publication.** `published-pairs` checks the same pairs with the tarball npm serves.

Both run `node scripts/check-published-pair.mjs release`. `RELEASE_PAIRS` in
`scripts/release-workflow.mjs` lists the pairs of each version. A version without a list is refused
when its tag is read. For `0.0.7` the default pairs are `0.0.7/0.0.7`, `0.0.6/0.0.7`,
`0.0.7/0.0.6` and `0.0.5/0.0.6` (goppi/eosa), and the candidate pair is `0.0.7` for all three
packages.

Each pair is installed in its own temporary directory. A pair fails unless all of these hold:

- The goppi tarball of the release has the SHA-256 in the tag. A goppi tarball read from npm matches
  the `integrity` that npm records for it.
- PyPI serves eosa and eosa-core at the exact versions, has not yanked them, and the wheels have the
  SHA-256 that PyPI lists.
- The installed packages share major.minor, and eosa accepts goppi's verifier report on the pinned
  synthetic exchange.
- The pinned eosa commit's exchange-contract copy matches its `pins.json` and still contains every
  file, schema, format and example of goppi's exchange contract (newer eosa contract versions and
  additional `facts` keys are allowed).
- For the candidate, all three versions are equal, and eosa's own installed-pair checker passes. The
  check takes `release`, `candidate_verification` and the candidate fixture from one eosa commit.
  They must name this version and this tarball.

eosa's own checker installs the wheels with `uv`, which the runner image does not have, so the
workflow installs `uv 0.13.13` first. To check the candidate pair by hand, install the same version.

#### Where the eosa commit comes from

The eosa commit is the `eosa commit:` line of the release tag's message
([tag message](../RELEASING.md#tag-message)). It is not in a workflow file. The eosa commit records
the goppi commit in `release.source_commit`, and the gate requires that value to be the candidate
commit. A goppi commit that also named the eosa commit would need two hashes that contain each
other. The order is therefore: goppi commit, then eosa commit, then tag. The tag is annotated and
its ruleset blocks updates and deletion, so the value cannot change after the push. Use the merged
gate result's `eosa_pin.commit`: the gate has compared that commit with the goppi commit.

An eosa commit that still pins an older release fails the candidate pair, before npm.

The eosa commit for `0.0.7` also needs the fixture directory
`fixtures/conformance/goppi-execution-v2-candidate-007`. From eosa
`0.0.6` on, `scripts/check_goppi_installed_pair.py` finds the directory whose record names the goppi
version.

#### What it does not show

The check reports the tarball SHA-256 and the eosa commit. It does not establish the provenance of
the fixture or the verifier. The `release` command has no `0.0.7` result until the `0.0.7` tarball,
the eosa commit that records it and eosa `0.0.7` on PyPI exist. To check one pair of unpublished packages, run the
script without `release` and give `--goppi-tarball`, `--eosa-wheel` and `--eosa-core-wheel`. The
release guide does this [before eosa is published](../RELEASING.md#check-the-pairs-before-eosa-is-published).

A default pair shows only that eosa reads one fixed v1 exchange and accepts the report of the
installed goppi verifier on it. It does not run `goppi run export-paired`, so it does not show that
an older eosa reads the files that a newer goppi exports.

### eosa pin

eosa `0.0.6` is the published baseline. For the `0.0.7`
candidate, `EOSA_PIN` in `scripts/release-gate.mjs` expects eosa version `0.0.7` in
[`ntts9990/eosa`](https://github.com/ntts9990/eosa). Its default commit stays at the recorded
`0.0.2` baseline `b4557d79b9ab92331a17b34253f763ba0e0ffad7`. The `docs` check holds both
READMEs to `EOSA_PIN.version`.

eosa pins each release in `release` of `fixtures/conformance/goppi-execution-v2/pins.json`.
The gate checks `release.goppi_version` against the candidate package version.
It checks `release.source_commit` against the candidate development commit.
It checks `release.tarball_sha256` against the tarball bytes packed by the gate.
It also checks `release.exchange_contract_path` and `release.exchange_contract_sha256` (and the
committed index file in eosa) against this candidate's `fixtures/exchange-contract/contract.json`.
The top-level `goppi_tarball_sha256` records fixture provenance and can differ.
If `release` is malformed or mismatched, the check fails. It never uses the fixture hash instead.
Older supported 0.0.3 and 0.0.4 pins without `release` still use the top-level hash.
Starting with 0.0.5, a missing `release` fails (maintainer decision (2026-12-17)).
Pass the confirmed eosa `0.0.7`
commit with `--eosa-ref <commit>`.
Keep `EOSA_PIN.commit` unchanged. Then neither repository needs to pin the other commit first.
By default, omitting `--eosa-ref` on a `0.0.7` candidate selects the `0.0.2` baseline commit.
The check then fails.
The result records the commit. It also records whether you specified `--eosa-ref` (`options.eosa_ref_explicit`).
If the runs use different eosa commits, `merge` rejects them.
If either run omits `--eosa-ref`, `merge` rejects it.
Use the same `--eosa-ref` for the Linux and macOS runs of one candidate.
For each final run, specify the eosa commit with `--eosa-ref`.
This identifies the commit used to check the tarball (maintainer decision (2026-12-10)).
The `0.0.2` baseline commit pins the `0.0.2` tarball
`4be9ced74fa640273e2d0a1a7f5bb6b4aa80af3cceee61ae54a66c6ba25ff499`.

The gate reads only the `goppi-execution-v2` pins in
`fixtures/conformance/goppi-execution-v2/pins.json`. Hashes use bare 64-character lowercase hex SHA-256.
It does not read `tests/fixtures/goppi-trajectory-pi15/pins.json` in eosa,
which pins a different tarball in `sha256:` form for a recorded trajectory fixture.

The check does not compare a public snapshot tree digest. The eosa commit's `pins.json` holds no
release tree digest field. The candidate development commit and packed tarball SHA-256 bind the
release source and bytes. A public snapshot has a separate commit.

For a candidate from 0.0.5 on, use this order:

1. Pack the candidate from its development commit. Keep the tarball outside the checkout.
2. Set the Eosa package version to match Goppi.
3. Refresh the Eosa release pin with the tarball, version, development commit and goppi's `fixtures/exchange-contract/contract.json` (`--contract`). Make the candidate fixture `goppi-execution-v2-candidate-<three-digit patch>` from the same tarball, with the steps in [Producer compatibility](https://github.com/ntts9990/eosa/blob/main/CONTRIBUTING.md#producer-compatibility). Commit the Eosa changes in one pull request.
4. Run the Goppi gate with the full Eosa commit as `--eosa-ref`. Use the same ref on each host.
5. Merge the gate results. Compare `result.json` `commit` and `package.sha256` with the candidate commit and retained tarball.
6. Run Eosa's candidate check on the retained tarball. Require `status: match` and exit code 0.
7. From 0.0.6 on, first check the pairs that have the new Goppi or the new Eosa [with the built wheels](../RELEASING.md#check-the-pairs-before-eosa-is-published). Then publish Eosa on PyPI.
8. Create the Goppi tag. Its message names the tarball SHA-256 and the Eosa commit. One command in [Releasing](../RELEASING.md#releasing) checks the [installed pairs](#installed-pair-check) with the retained tarball and the Eosa commit, and pushes the tag only if they all pass.

A selected `--only eosa` run remains `partial`. It does not establish a full release verdict.

### The tarball

The gate checks the tarball the release publishes (maintainer decision (2026-12-10)). The public
`release.yml` and the gate both run `node scripts/pack-release.mjs --pack-destination <empty-dir>`,
which sets umask 022, runs `pnpm run build`, then `npm pack --ignore-scripts` with the npm beside
the running Node.js. It reads the tarball's headers and fails unless every entry is a regular file
with mode 0644 or 0755, executable exactly when its source file is, tracked by Git or under
`dist/`, and `package.json` is byte for byte the source's. `pnpm pack` would publish different
bytes: it rewrites `package.json` (drops `prepack` and `packageManager`, reorders keys) and packs
`docker/pi-1.8.0/build-and-inspect.sh` without its executable bit. A build under umask 077 would
pack 0600 files, and a file a test left in a packed directory would be published. The gate accepts
only a tarball the script reports as packed with `npm pack --ignore-scripts` and recomputes its
SHA-256. The Docker steps receive it as `GOPPI_ACCEPTANCE_TARBALL` with its SHA-256 as
`GOPPI_ACCEPTANCE_TARBALL_SHA256`, and a packaged lane with that SHA-256 set fails instead of
packing its own tarball. The release tag's message names the merged result's `package.sha256` on
its `Tarball SHA-256:` line, and the release workflow publishes nothing unless the tarball it packs
has that SHA-256; see [the release process](../RELEASING.md#tag-message). Take that value only from
`package.sha256` in the merged `result.json`, never from the error message or step summary of a
failed run.

The script also checks the packed names and content. In a repository that tracks
`release/<dir>/manifest.json`, it applies the rules of `public-tree` to every packed file. A finding
stops the pack, and the script prints the file, the line and the marker. The files under `dist/` are
not in Git, so `public-tree` does not read them. The script reads them as written, and also with
string escapes such as `\n` and `\u0041` resolved one time and two times. An allowance for a source file also holds in
the bundle, but only for the same text between that source's `//#region` comment and its
`//#endregion`. Move a name out of the source comment, or change the name, when the bundler puts it
under a different source. An inline source map is a finding because its content is encoded.

The script reports `public_check` with the manifest path, the file count and zero findings. The gate
refuses a tarball without this report when the candidate has a manifest. The public repository has no
manifest, so the script reports `public_check: null` there and writes a notice. The release workflow
still publishes only the SHA-256 that passed the check in the development repository.

## Why these criteria

- The maintainer decision (2026-12-09) named the minimum: the packed install and Quickstart on
  Node.js 24 and 26, eosa reading goppi's exports, the full checks and the real Docker gate, a
  public-tree search for internal identifiers and secrets, and documents that match behavior.
  Each is one criterion above.
- `candidate` and `toolchain` were added because the other results only identify a candidate when
  they come from one committed tree and the pinned tools.
- `eosa` checks each paired export format that goppi writes and eosa reads. v4 is the format of an
  ordinary comparison, such as the Quickstart. goppi still writes v1 and v2 for a run of the
  self-improvement gate, so the check makes such a run. No model runs. It takes about a minute.
  The check leaves out v3, because eosa does not read it.
- `public-tree` reuses the public snapshot build instead of a second word list, so one manifest
  decides what is internal. Plain engineering words such as a "run coordinator" in test names are
  not role names and are not flagged.

## What the gate does not establish

- The agent run uses a fake provider. It does not check provider authentication, billing or the
  quality of an answer.
- It starts no model and makes no paid call, so it does not check a model-backed baseline
  export or a reviewed operator-answer exchange with eosa; those need a real run or reviewed
  answers.
- The `quality` check trusts the GitHub Actions result for the commit; it does not rerun those
  tests. Docker on GitHub's Linux runners stays in the separate manual `CI` jobs.
- The gate runs before the eosa release, so it does not read the new eosa tag. The verify job of the
  release workflow checks that the tag contains the commit that `eosa-acceptance` looks for, and
  that it contains the eosa commit that the gate tested.
- `eosa-acceptance` and the verify job's `eosa-tag` read only the Git history of eosa. Whether the
  pinned eosa commit still contains goppi's exchange contract is checked by the gate's
  `exchange_contract_sha256` pin check, `scripts/check-published-pair.mjs` and eosa's `publish.yml`
  before publication.
- Synthetic runs show that the workflow works, not that a real agent, model or harness improved.
  Windows is not checked.
