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
the run used, the tarball's name, SHA-256, pack command and npm version, and every check's status and reason), `result.md` (the same table it prints) and
one log per command, under `qa-evidence/release-gate/<UTC time>/` or `--out <new-dir>`. The gate
refuses an output directory inside the candidate or its own checkout unless Git ignores it, since
its files would otherwise make the candidate look modified. The gate removes `GH_TOKEN` and
`GITHUB_TOKEN` from the environment of every command it starts except the GitHub API reads of
the `quality` check. Those commands still run as the same user and could read the gate's own
environment, so give the gate only a read-only token. The Linux workflow gives it none: it runs
with `--quality=skip`, and the macOS run supplies the `quality` check.

| Option | Effect |
| --- | --- |
| `--node <path>` | A Node.js executable for the install check of its major; repeat for each. Without one, the major of the running Node.js is checked and the other is NOT CHECKED. |
| `--skip-docker` | Records the Docker check as NOT CHECKED. |
| `--quality=ci` (default), `local`, `skip` | Where the full quality gate's result comes from; see the quality criterion. |
| `--repo <checkout>` | Judges another clean checkout, such as a detached worktree at the integration head, with this gate. By default the gate judges its own checkout. The gate's own checkout must then also be committed and clean, and the result records its commit. |
| `--eosa-ref <commit>` | The full eosa commit to check against instead of the default in `EOSA_PIN`; see [eosa pin](#eosa-pin). The result records it. |
| `--only <id>,<id>` | Runs only these checks besides `candidate` and `toolchain`, which always run; the others are NOT CHECKED and the verdict is `partial`. `eosa` and `homebrew-node` use the installed package, so select an install check with them; without one, `eosa` compares only its pin. |
| `--partial` | Marks one part of a verdict that `merge` completes. Exits 0 unless a check failed; the verdict still says incomplete. |

### One verdict from two hosts

Docker runs on one maintainer Mac, one Docker gate at a time, while Linux has its own runner.
The manual **Release gate** workflow in the development repository runs the gate on a
GitHub-hosted Linux runner with Node.js 24 and 26, `--skip-docker --partial` and the required
`eosa_ref` input as `--eosa-ref`, and uploads
the result as the `release-gate-linux` artifact. It can be dispatched once the workflow is on the
default branch. On the Mac, run the gate with Docker, then combine the results of the same commit:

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
not know. It runs only in a clean checkout at the gate commit that produced the results. The merged
result keeps the gate commit, eosa pin, tarball and warnings.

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
and npm version; if their SHA-256 differ, `merge` refuses them, and the macOS run alone decides. `merge` cannot tell whether a
run was left out, so give it every run of the commit, including failed or `--only` runs; picking
only the runs that passed hides a flaky check.

A Linux run is not required. A single macOS run with Docker can pass on its own: Linux product
behavior is checked by the CI full run that the `quality` check requires, and the Linux gate run
adds the packed install and eosa checks on Linux.

## Criteria

| ID | What | How | Passes when |
| --- | --- | --- | --- |
| `candidate` | The candidate is one commit | `git rev-parse HEAD`, `git status --porcelain --untracked-files=all`, `git config --bool core.sparseCheckout`, `git ls-files -v`, `git status --porcelain --ignored=matching`, at the start and again after the last check | No uncommitted or untracked file; no ignored file other than `node_modules/`, `dist/` and `qa-evidence/`, since ignored files still reach the build, pack and tests (the gate's own build, Docker and quality steps write only under these three and the system temporary directory, so the final recheck sees nothing of theirs); no file hidden from `git status` by the assume-unchanged or skip-worktree bit, the checkout is not sparse, and HEAD and the tree are unchanged when the run ends. With `--repo`, the gate's own checkout must meet the same conditions at both points, except the ignored-file rule: only its tracked code runs. Whether `node_modules/` matches the lockfile is not checked. The result records the commit. |
| `toolchain` | The pinned tools ran the gate | `process.version`, `pnpm --version` | Node.js equals `.nvmrc` and pnpm equals `packageManager`. |
| `docs` | Documents agree with the package | Reads `package.json`, both READMEs, `CHANGELOG.md` and the supported Node.js majors | Both READMEs pair this version with eosa's pinned version in the compatibility table, their Node.js badge and requirement sentence show the supported majors (24 and 26) (other text that names another major is not checked), `engines.node` is exactly `^24.0.0 \|\| ^26.0.0`, and the CHANGELOG has an entry for the version. |
| `public-tree` | The public tree carries no internal or secret material | `node scripts/public-snapshot.mjs build --commit <commit> --manifest <manifest> --out <temp>`, where the manifest is the one committed `release/<dir>/manifest.json` with schema `goppi.public_snapshot_manifest.v1` | Exactly one such manifest exists (a second one fails the check), and the build exits 0 with zero findings. Its marker check searches every public path and text for the markers the manifest lists, and only those: the internal stage codes it names (not every short code such as a letter and a digit), internal agent and role names and the decision sources named after them, orchestration identifiers (`task_`, `ctx_`, `msg_`, `item_`, `dispatch_` or `term_` with twelve hex digits), private network names, local home paths, host names, private repository names, a withdrawn product name, e-mail addresses, links into development history and the secret formats it names (Anthropic, OpenAI-style, GitHub, npm, AWS access key IDs, Slack, Google API, Hugging Face, GitLab and Stripe live keys, JSON Web Tokens and private key blocks; not every secret format). Each allowance is an exact reviewed synthetic value. The same build also checks references to excluded paths, package scripts and workflow permissions. |
| `install-node-24`, `install-node-26` | The packed package installs and its Quickstart runs on each supported Node.js major | `node scripts/pack-release.mjs` once (see [The tarball](#the-tarball)); then per major, in a new temporary home and project: `npm init --yes`, `npm install --ignore-scripts --no-audit --no-fund <tarball>`, `goppi --version`, `goppi --help`, `goppi try --human`, `goppi report --run try-1 --human` | Every command exits 0; `--version` prints `@ntts9990/goppi <version>`; `--help` lists the commands including `try`; `try --human` prints the README's two Quickstart result lines exactly. The result records the tarball's SHA-256, its pack command, the npm version and each Node.js version. |
| `eosa` | eosa at the pinned commit pins this tarball, reads goppi's exports and accepts goppi's own verifier report on them | Fetches the pinned eosa commit with Git. Reads `fixtures/conformance/goppi-execution-v2/pins.json` (see [eosa pin](#eosa-pin)). Compares the release version, source commit and tarball SHA-256 with the candidate. Older 0.0.3 and 0.0.4 pins without `release` use `goppi_tarball_sha256`. Then installs `eosa-core` and `eosa` at the pinned commit into a new Python 3.12+ virtual environment with pip, checks `pip freeze` to confirm both were installed from the pinned repository and commit, then exports the Quickstart run with `goppi run export-paired` in format v1 and in format v2, and runs `eosa audit-trajectory --exchange <export> --goppi-executable <installed goppi> --json` on each | `pip freeze` reports both `eosa-core` and `eosa` at the pinned commit; `eosa --version` prints the pinned version; each audit exits 0 with `goppi_trajectory_review.v3` (v1) or `.v4` (v2), `state: analyzed`, `verifier_report_state: report_accepted`, `content_closure: verifier_reported_valid`, `verifier_source: operator_configured_executable` and at least one paired row. These mean that eosa ran the installed goppi's `run verify-paired` and accepted its report and selected fields; eosa does not establish the verifier's identity. The result records the pin and `pip freeze`; the dependencies are not pinned by hash. |
| `homebrew-node` | Homebrew Node.js behavior matches the CHANGELOG | On macOS with Homebrew's `node` installed: the installed CLI's `try --json` run with that `node` in an empty directory | While the version's CHANGELOG known limitations list it (as in 0.0.2 and 0.0.3), `try` exits 3 with `NODE_EXECUTABLE_LOCATION_DEPENDENT` and writes nothing; once a version lifts it and stops listing it, `try` must exit 0 with that `node`; an abort or any other failure fails the check. A mismatch either way fails. Without Homebrew's `node`, or off macOS, it is NOT CHECKED, so a passing verdict needs a Mac with Homebrew's `node` installed. |
| `docker` | The real Docker gate | `docker ps`, then `sh docker/pi-1.8.0/build-and-inspect.sh`, `pnpm run test:docker`, `pnpm run test:e2e:docker`, `pnpm run test:e2e:task-run:docker`; the last two install the gate's tarball through `GOPPI_ACCEPTANCE_TARBALL` | Every command exits 0. It is NOT CHECKED when skipped, when the daemon is unreachable, or when a container labelled `dev.goppi.*` or with a goppi image is already running. |
| `quality` | The full quality gate passed on this commit | `--quality=ci`: reads the GitHub Actions runs of this commit through `gh api`. `--quality=local`: `pnpm run quality:full`. | `ci`: every `CI` workflow run of this exact commit, manual or automatic, is read with its latest attempt's jobs, every page of each listing. A listing that cannot be read whole is NOT CHECKED. Any run still in progress makes the check NOT CHECKED, and any failed, timed-out or unstarted job in any run makes it FAIL, whatever other runs show. Otherwise it passes when one finished run ran the full or acceptance profile: its product-test shards ran and succeeded, and the merged product-test job (`Product tests / Linux`, or `Full / Linux` in the public repository) and `Quality / Linux` succeeded. A quick run is not evidence of the full gate, and a cancelled run is not evidence. A pull-request run tests the merge with its base rather than exactly this commit, so its failures count but it is not full evidence. A job that failed, timed out (`timed_out`) or was cancelled (`cancelled`, which GitHub also records when a job hits its time limit) in an earlier attempt of a run that was then rerun is listed as a warning: the latest attempt decides the status, and the warning keeps a flaky or timed-out job visible. No full run or an unreadable API is NOT CHECKED. `local`: the command exits 0. |

### eosa pin

eosa `0.0.3` is the published baseline. For the `0.0.4`
candidate, `EOSA_PIN` in `scripts/release-gate.mjs` expects eosa version `0.0.4` in
[`ntts9990/eosa`](https://github.com/ntts9990/eosa). Its default commit stays at the recorded
`0.0.2` baseline `b4557d79b9ab92331a17b34253f763ba0e0ffad7`. The `docs` check holds both
READMEs to `EOSA_PIN.version`.

eosa pins each release in `release` of `fixtures/conformance/goppi-execution-v2/pins.json`.
The gate checks `release.goppi_version` against the candidate package version.
It checks `release.source_commit` against the candidate development commit.
It checks `release.tarball_sha256` against the tarball bytes packed by the gate.
The top-level `goppi_tarball_sha256` records fixture provenance and can differ.
If `release` is malformed or mismatched, the check fails. It never uses the fixture hash instead.
Older supported 0.0.3 and 0.0.4 pins without `release` still use the top-level hash.
Starting with 0.0.5, a missing `release` fails (maintainer decision (2026-12-17)).
Pass the confirmed eosa `0.0.4`
commit with `--eosa-ref <commit>` rather than editing `EOSA_PIN.commit`, so neither source has to
pin the other first; omitting `--eosa-ref` on a `0.0.4` candidate fails closed against the `0.0.2`
baseline commit. The result records the pin and whether `--eosa-ref` was explicit
(`options.eosa_ref_explicit`), and `merge` refuses runs checked against different eosa commits or
without an explicit `--eosa-ref`. Use the same `--eosa-ref` for the Linux and macOS runs of one
candidate. The final runs of a candidate always name the eosa commit with `--eosa-ref` explicitly,
so the command itself shows which eosa commit judged the tarball (maintainer decision (2026-12-10)).
The `0.0.2` baseline commit pins the `0.0.2` tarball
`4be9ced74fa640273e2d0a1a7f5bb6b4aa80af3cceee61ae54a66c6ba25ff499`.

The gate reads only the `goppi-execution-v2` pins in
`fixtures/conformance/goppi-execution-v2/pins.json`. Hashes use bare 64-character lowercase hex SHA-256.
It does not read `tests/fixtures/goppi-trajectory-pi15/pins.json` in eosa,
which pins a different tarball in `sha256:` form for a recorded trajectory fixture.

The check does not compare a public snapshot tree digest. The eosa commit's `pins.json` holds no
release tree digest field. The candidate development commit and packed tarball SHA-256 bind the
release source and bytes. A public snapshot has a separate commit.

For a 0.0.5 candidate, use this order:

1. Pack the candidate from its development commit. Keep the tarball outside the checkout.
2. Set the Eosa package version to match Goppi.
3. Refresh the Eosa release pin with the tarball, version and development commit. Commit the Eosa change.
4. Run the Goppi gate with the full Eosa commit as `--eosa-ref`. Use the same ref on each host.
5. Merge the gate results. Compare `result.json` `commit` and `package.sha256` with the candidate commit and retained tarball.
6. Run Eosa's candidate check on the retained tarball. Require `status: match` and exit code 0.

A selected `--only eosa` run remains `partial`. It does not establish a full release verdict.
The 0.0.5 candidate and its Eosa release pin have not yet been prepared or judged by this change.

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

## Why these criteria

- The maintainer decision (2026-12-09) named the minimum: the packed install and Quickstart on
  Node.js 24 and 26, eosa reading goppi's exports, the full checks and the real Docker gate, a
  public-tree search for internal identifiers and secrets, and documents that match behavior.
  Each is one criterion above.
- `candidate` and `toolchain` were added because the other results only identify a candidate when
  they come from one committed tree and the pinned tools.
- `eosa` checks both paired export formats because eosa `0.0.2` and `0.0.3` read both, and v2 has
  its own review schema.
- `public-tree` reuses the public snapshot build instead of a second word list, so one manifest
  decides what is internal. Plain engineering words such as a "run coordinator" in test names are
  not role names and are not flagged.

## What the gate does not establish

- It starts no model and makes no paid call, so it does not check a model-backed baseline
  export or a reviewed operator-answer exchange with eosa; those need a real run or reviewed
  answers.
- The `quality` check trusts the GitHub Actions result for the commit; it does not rerun those
  tests. Docker on GitHub's Linux runners stays in the separate manual `CI` jobs.
- Synthetic runs show that the workflow works, not that a real agent, model or harness improved.
  Windows is not checked.
