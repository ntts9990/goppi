# Releasing goppi

This guide is for maintainers who publish `@ntts9990/goppi` to npm and create its GitHub Release.

**English** · [한국어](RELEASING.ko.md)

A release starts when an annotated `v*` tag is pushed to the public repository. From that push,
the Release workflow (`release.yml`) verifies the tarball, publishes it to npm and makes the GitHub
Release public by itself; its one manual step is approving the `npm` environment. The repository CI
only verifies source. The version string, a green check or an earlier approval to test or prepare a
draft PR does not authorize a tag push: pushing a release tag is an external publication and, like
use of the `latest` channel, requires explicit release authority. This guide does not change
repository visibility or security settings.

The first public release, `0.0.2`, was published to npm on 2026-12-10. The
[changelog](../CHANGELOG.md) has the changes of each version.

## At a glance

```text
1. Development repository      release gate green for commit G; result.json names G
                               and package.sha256
2. eosa released               its wheels, built from the eosa commit that the gate tested, pass
                               the installed pair checks; then the eosa tag v<version> on that
                               commit, and PyPI eosa and eosa-core of the same version
3. Public repository           commit P that carries G's snapshot; packing P gives
                               package.sha256
4. Push tag v<version>         annotated, on P, which main contains; its message has the lines
                               Tarball SHA-256: <package.sha256>
                               eosa commit: <eosa_pin.commit>
   The Release workflow does the rest:
5. Verify job                  reads the tag and stops unless those lines are well formed and
                               main contains the commit; stops unless the eosa tag contains the
                               commit that accepted the exchange contract and the eosa commit of
                               the tag message; packs once and requires that SHA-256;
                               full gate, acceptance, the tarball checked as an installed package
6. Plan job                    reads npm and the GitHub Release; other bytes for the version, a
                               removed version or a Release with another tarball stop here
   Installed pairs             the packed tarball and eosa from PyPI, installed together; every
                               pair of the release must pass, or nobody is asked to approve
7. Approve environment npm     the only manual step
8. Publish job                 the GitHub Release prepared as a draft with the tarball; npm
                               publish with OIDC and provenance, skipped when npm already has
                               these exact bytes
9. Readback job                reads the registry tarball; its SHA-256 must equal the tag's
10. GitHub Release             made public by the readback job, with the tarball and notes,
                               only after that match
11. Installed pairs again      the same pairs, with the tarball npm now serves
```

[The release gate](release/RELEASE_GATE.md)'s `package.sha256` names the only bytes that may be
published (maintainer decision (2026-12-10)). The source commits and that SHA-256 identify the
tested bytes, and matching read-back hashes establish only that uploaded and retained bytes are
equal. Neither is a signature or independent proof of the publisher. npm provenance comes only
from the release workflow.

The workflow publishes a version with a hyphen (a prerelease) to the npm `next` channel and marks
its GitHub Release as a prerelease that is not the latest; any other version goes to `latest` and
becomes the latest GitHub Release, unless the latest GitHub Release is already a higher version.
Pushing a tag for a version without a hyphen therefore needs stable `latest` authority first.
The installed pair check accepts only versions of the form `X.Y.Z`. The workflow therefore refuses a
prerelease tag until that check supports prereleases.

## One-time setup

| Setting | Where | Value |
| --- | --- | --- |
| npm trusted publisher | Package settings of `@ntts9990/goppi` on npmjs.com | Owner `ntts9990`, repository `goppi`, workflow `release.yml`, environment `npm`; under **Allowed actions**, select **Allow npm publish** |
| Environment `npm` | Public repository settings, Environments | Required reviewers: the maintainers who approve each publication. **Deployment branches and tags** (required): **Selected branches and tags** with the one tag rule `v*`. Not **Protected branches only**, which admits no tag and so refuses every release run |
| `main` branch ruleset | Public repository settings, Rulesets | Required status checks `Quality / Linux`, `Full / Linux` and `Packed runtime / macOS` (maintainer decision (2026-12-09)), added once the first CI run has reported them |
| `v*` tag ruleset `release-tags-protect` | Public repository settings, Rulesets | Target `refs/tags/v*`; block updates and deletion, with an empty bypass list |
| Private vulnerability reporting | Public repository security settings | Enabled, and the form checked from a non-collaborator account |

No npm token is stored in the repository. npm accepts the publication only from `release.yml` as
registered for the package, with a short-lived OIDC credential, and attaches provenance
automatically. A trusted publisher may always run `npm stage publish`; the direct `npm publish`
this workflow runs needs **Allow npm publish**. Without it npm refuses the publish job with
`403 Forbidden ... OIDC permission denied for this action`, as it first did for `0.0.2`. A dry run
cannot show this setting, because `npm publish --dry-run` does not authenticate.

The `npm` environment's reviewers approve every publish job, a re-run included; the dry run never
uses that environment. The verify and publish jobs refuse a tag on a commit that `main` does not
contain, but that check runs from the tagged commit's own `release.yml`, which a commit outside
`main` could change. The environment is the boundary: its `v*` rule keeps a run from any branch
away from npm, and its reviewers approve only a tag on a commit that `main` contains (step 4 of
[Releasing](#releasing)). The tag ruleset keeps a pushed release tag from being moved or deleted, so
the commit and the message the workflow read stay the ones that were approved. The `main` ruleset
lets a pull request merge only after the Linux quick and full gates and the macOS packed-runtime
check passed on its head.

A public npm release requires a private security-reporting route usable without repository write
access. [The security policy](../SECURITY.md) names GitHub private vulnerability reporting and is
included in the package; both READMEs link to that packaged policy. Maintainer access alone does
not establish outside-user access, and a public Issue requesting a contact is not a private
reporting route.

### Release order with eosa

goppi and its companion tool eosa share one version number, and goppi's READMEs, notices and the
pinned common evidence schema attribution link to `github.com/ntts9990/eosa`. eosa therefore goes
first: publish PyPI `eosa` and `eosa-core` of the same version, and only then publish the goppi
public repository and npm `@ntts9990/goppi`. Before the eosa tag, do
[the pair check with the built wheels](#check-the-pairs-before-eosa-is-published).

## Tag message

The release tag must be annotated (`git tag --annotate`): a lightweight tag has no message, and the
release stops. `scripts/release-workflow.mjs` reads the message in this format:

- The first line is the GitHub Release title, for example `goppi 0.0.3`.
- Exactly one line is `Tarball SHA-256: ` followed by the 64 lowercase hex digits of the release
  gate's `package.sha256`, with nothing else on that line.
- Exactly one line is `eosa commit: ` followed by the 40 lowercase hex digits of the release gate's
  `eosa_pin.commit`, with nothing else on that line. The installed pair checks use that eosa commit.
- The whole message is the GitHub Release body. A PGP or SSH signature after it is left out.

```text
goppi 0.0.7

Package: @ntts9990/goppi 0.0.7 (ntts9990-goppi-0.0.7.tgz)
Tarball SHA-256: <package.sha256 from the merged result.json>

Verification:
- Release gate passed for the development commit.
- CI on this commit passed: Quality / Linux, Full / Linux, Packed runtime / macOS.

Companion release: eosa 0.0.7 and eosa-core 0.0.7 on PyPI.
eosa commit: <eosa_pin.commit from the merged result.json>
```

The eosa commit is in the tag message because no file of the goppi commit can hold it. The eosa
commit records the goppi commit and the tarball SHA-256 (`release` in its pins), so it can only be
made after the goppi commit. Only eosa names the other commit; the tag, made last, names both.

The verify job stops before it installs or packs anything when the message lacks either line,
has one of them more than once, or has a line that starts like one in another form
(`Tarball SHA256:`, uppercase hex digits, a `sha256:` prefix, an eosa branch name or extra spaces).
It also stops when `RELEASE_PAIRS` in `scripts/release-workflow.mjs` lists no installed pairs for
the version, a prerelease included. It also stops when
the tag does not match the `package.json` version, does not name the commit it checked out, or
names a commit that `main` does not contain: GitHub compares `main...<commit>`, and only
`identical` or `behind` pass. Then the job makes two comparisons with the eosa tag of
`EOSA_PIN.version` (`scripts/release-gate.mjs`):

- The tag contains the eosa commit that accepted the [exchange contract](EXCHANGE_CONTRACT.md).
- The tag contains the eosa commit of the `eosa commit:` line, which the release gate tested.

The job stops when the tag does not exist, does not contain one of the two commits or cannot be
read. The tag may have later commits. Each comparison passes only for `identical` with zero later
commits or `ahead` with a positive count. The count must be an integer that JavaScript can represent
safely. The run summary shows both counts. The command in step 2 of [Releasing](#releasing) is
stricter. It pushes the goppi tag only if the eosa tag is on the commit that the gate tested.
The tags before `v0.0.6` have no `eosa commit:`
line.

## Before the first release

Run these checks on the final candidate and record each output in the release evidence. A
rehearsal repository only practices these steps; its commits are never a source of the public
repository.

### Where each step runs

A release uses two repositories, and their commits have different SHAs:

- The **development repository** holds the snapshot manifest. The release gate and the snapshot
  build run only there, on commit G. G is the `commit` in the gate's `result.json`.
- The **public repository** starts from root commit P, made from the snapshot of G. Its clone is
  where the tarball is retained and where the tag, the GitHub Release, the Release workflow and the
  read-back checks run. In that clone `origin` is the public repository.

The snapshot's `tree_digest` (the build from G equals `check-commit` on P) and the tarball SHA-256
(the gate's `package.sha256` equals the tarball packed from P and from the tag) tie G to P. Keep one
shell for the whole release so the variables below carry across both checkouts.

The first public version, `0.0.2`, was released from the public repository's root commit. For a
later version, submit the verified snapshot changes through a reviewed pull request to
[`ntts9990/goppi`](https://github.com/ntts9990/goppi). P is the resulting reviewed commit on
public `main`. The SHA-256 of the tarball packed from P must match the gate's `package.sha256`
before recording P in the final release decision. Use `check-commit` for the first root commit.

### Freeze the candidate

In the development repository, use a clean checkout of the reviewed commit. The manifest,
changelog, support matrix, quickstart, native evaluation guide and security policy must agree on the
intended version before packaging. In the changelog of a version, name the plans, policies, records
and commands that stop working. Move the applicable unreleased notes into a versioned entry
and set its release date in an authorized final notes commit, then repeat verification on that
commit before packaging.

Use Node `26.15.1` from `.nvmrc` and pnpm `9.15.9`, then record the output of these commands:

```sh
fnm use
git status --short
git rev-parse HEAD
pnpm --version
pnpm exec node --version
npm dist-tag ls @ntts9990/goppi
```

`git status --short` must be empty. Record whether the selected channel already exists and its
exact target; do not infer either value later from memory.

### Confirm the release gate

In the development repository, install exactly the locked dependencies and run the complete local
release-candidate gate without acceptance selectors:

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm run quality:acceptance
```

Record the command, exit status, test counts and skipped checks. A manual GitHub acceptance run may
add Linux evidence after the commit reaches the default branch, but it does not replace this local
gate and does not retain a release artifact.

A commit is a public release candidate only when [the release gate](release/RELEASE_GATE.md) is
green for it (maintainer decision (2026-12-09)). Keep its merged `result.json` with the release
evidence and record where it is. Take the publication SHA-256 only from its `package.sha256`, never
from the error message or step summary of a failed run. The gate checks the candidate; it does not
replace the same-byte tarball steps below. The command below refuses a result without a SHA-256,
and every later comparison refuses an empty value, so a failed step cannot pass as a match:

```sh
GOPPI_RELEASE_GATE_RESULT=/absolute/path/to/merged/result.json
GOPPI_RELEASE_GATE_SHA256="$(node -p 'const sha256 = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).package?.sha256; if (!/^[0-9a-f]{64}$/.test(sha256 ?? "")) throw new Error(`${process.argv[1]} has no package.sha256`); sha256' "$GOPPI_RELEASE_GATE_RESULT")"
GOPPI_RELEASE_GATE_COMMIT="$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).commit' "$GOPPI_RELEASE_GATE_RESULT")"
GOPPI_RELEASE_EOSA_COMMIT="$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).eosa_pin.commit' "$GOPPI_RELEASE_GATE_RESULT")"
export GOPPI_RELEASE_GATE_RESULT GOPPI_RELEASE_GATE_SHA256 GOPPI_RELEASE_GATE_COMMIT GOPPI_RELEASE_EOSA_COMMIT
```

The final gate runs name the eosa commit with `--eosa-ref`, and the gate's `eosa` check fails
unless that commit pins this tarball's SHA-256; see [the eosa pin](release/RELEASE_GATE.md#eosa-pin).
From 0.0.5 on, Eosa writes the candidate version, development commit and tarball SHA-256 in `release`.
The top-level fixture hash can remain the old value. Prepare and commit the Eosa release pin before
running the Goppi gate. Keep the candidate tarball for Eosa's candidate check after the gate results
are merged. The gate's `result.json` records the candidate commit and packed tarball SHA-256.
The gate installs eosa from the pinned source commit in [`ntts9990/eosa`](https://github.com/ntts9990/eosa).
PyPI already serves earlier versions of eosa and eosa-core.

#### Compatibility and the 0.0.3 formats

Versions `0.0.x` do not keep backward compatibility; see
[Versions and compatibility](../README.md#versions-and-compatibility).

eosa `0.0.3` changed its input format identifiers, four digest domain tags
(`eosa.measurement_semantics.v1`, `eosa.expected_case_inventory.v1`, `eosa.declared_claims.v3`
and `eosa.regression_case.v1`), the canonical JSON identifier `eosa-canonical-json/v1`,
and the receipt predicate URI `urn:eosa:contract:receipt.v1`, and aligned with goppi's `pi_1_8_0`
runner profile and `native_pi_1_8_lifecycle.v1` capture profile. If you have evidence
of eosa `0.0.2`, make it again from its source. Verify old-input refusals in eosa's companion
conformance tests.

#### Companion verification of a candidate

When you prepare a candidate, set the gate's expected eosa version and the compatibility tables of
both Goppi READMEs to the candidate version. Use the same full `--eosa-ref <commit>` in each gate
run. This commit must declare the same version for eosa. In
`fixtures/conformance/goppi-execution-v2/pins.json`, its `release` must name the candidate version
(`goppi_version`), the development commit (`source_commit`) and the exact SHA-256 of the candidate
tarball (`tarball_sha256`). The gate fails if `release` is missing, and it does not use the top-level
`goppi_tarball_sha256` instead. The gate's `eosa` check writes eosa's
answers for the paired export formats v4, v1 and v2: `eosa-check-v4.json`, `eosa-audit-v1.json` and
`eosa-audit-v2.json`. Keep them with the release evidence.
Also verify the five-file answer exchange and inspect its common result with the matching
companion version. Its historical UME-1 schema resource has its own byte pin.

### Check the pairs before eosa is published

PyPI never accepts the same version number again. So check every pair that has the new goppi or the
new eosa before you push the eosa tag. For the new eosa, this check uses wheels that you build. The
commands in this section publish nothing.

The pair of the new goppi and the older eosa is also in this check. If that pair fails later, the
goppi tarball must change, but the published eosa names the SHA-256 of the old tarball.

Do this after the last gate run and after the eosa pull request is merged. Merge that pull request
with a merge commit. If you squash or rebase it, the commit that the gate tested is not on eosa
`main`, and step 2 stops. Use the development repository at G and the shell that has the variables
from [Confirm the release gate](#confirm-the-release-gate).

The wheels are built from the eosa commit that the gate tested, and the eosa tag goes on the same
commit. This is `GOPPI_RELEASE_EOSA_COMMIT`. It can get the tag also when eosa `main` has later
commits.

The computer needs Node.js from `.nvmrc`, Python 3.12 or newer and `uv 0.13.13`. Step 2 of
[Releasing](#releasing) has a block that prepares Python and uv. Run that block in the same shell as
the blocks below.

1. Set the path of the candidate tarball that you kept, the version that goppi and eosa share, the
   older goppi version and the older eosa version. `RELEASE_PAIRS` in `scripts/release-workflow.mjs`
   lists the older versions that pair with the new packages. For `0.0.7`, both are `0.0.6`.

   ```sh
   GOPPI_PAIR_TARBALL=/absolute/path/to/ntts9990-goppi-0.0.7.tgz
   GOPPI_PAIR_VERSION=0.0.7
   GOPPI_PAIR_OLDER_GOPPI=0.0.6
   GOPPI_PAIR_OLDER_EOSA=0.0.6
   ```

2. Build the wheels from the eosa commit that the gate tested. The last command prints the SHA-256
   of each built file. Keep this output. Before the build, the command checks three things. If one
   of them fails, it builds no wheel:

   - eosa `main` contains that commit. If not, the command prints
     `stop: eosa main does not contain the gate eosa commit`. If the branch of the eosa pull request
     is deleted, git stops before that, for example with `fatal: unable to read tree`. In both cases,
     run the release gate again with a commit that is on eosa `main`, and use the values of that
     result. Do the same to release a later commit of `main`.
   - Both eosa packages have the version `GOPPI_PAIR_VERSION`, and the `CHANGELOG.md` of that commit
     has a section for it. If not, the command prints a line that starts with `pypi_release:`, such
     as `pypi_release: CHANGELOG.md has no section for 0.0.7`. The eosa release makes this check
     only after the tag push, when the tag cannot be moved. Correct eosa through a pull request, and
     run the release gate again with the commit that has the correction.
   - Its exchange contract copy matches its own `pins.json` and contains every file, schema, format
     and example of goppi's contract at G (`scripts/exchange-contract.mjs check-eosa-copy`). A
     newer eosa contract that still contains goppi's contract passes; a deleted, altered or
     incompatible copy stops before building wheels and says what differs and how to update eosa.
     Step 3's `check-published-pair.mjs` and eosa's `publish.yml` also run this containment check
     before publication. If `GOPPI_RELEASE_GATE_COMMIT` is missing or git cannot read it, the
     command stops before building wheels; correct `GOPPI_RELEASE_GATE_COMMIT` or fetch the commit,
     and run the command again.

   ```sh
   GOPPI_PAIR_DIR="$(mktemp -d)"
   GOPPI_PAIR_EOSA_WHEEL="$GOPPI_PAIR_DIR/dist/eosa-$GOPPI_PAIR_VERSION-py3-none-any.whl"
   GOPPI_PAIR_CORE_WHEEL="$GOPPI_PAIR_DIR/dist/eosa_core-$GOPPI_PAIR_VERSION-py3-none-any.whl"
   git clone --quiet https://github.com/ntts9990/eosa.git "$GOPPI_PAIR_DIR/eosa" &&
     git -C "$GOPPI_PAIR_DIR/eosa" checkout --quiet --detach "${GOPPI_RELEASE_EOSA_COMMIT:?Use the gate eosa commit}" &&
     { git -C "$GOPPI_PAIR_DIR/eosa" merge-base --is-ancestor HEAD origin/main || { echo "stop: eosa main does not contain the gate eosa commit" >&2; false; }; } &&
     python3 "$GOPPI_PAIR_DIR/eosa/scripts/pypi_release.py" check-tag --tag "v$GOPPI_PAIR_VERSION" &&
     node scripts/exchange-contract.mjs check-eosa-copy --commit "${GOPPI_RELEASE_GATE_COMMIT:?Use the gate commit}" --eosa "$GOPPI_PAIR_DIR/eosa" &&
     SOURCE_DATE_EPOCH="$(git -C "$GOPPI_PAIR_DIR/eosa" show -s --format=%ct HEAD)" uv build --directory "$GOPPI_PAIR_DIR/eosa" --all-packages --no-sources --out-dir "$GOPPI_PAIR_DIR/dist" &&
     python3 "$GOPPI_PAIR_DIR/eosa/scripts/pypi_release.py" hashes --dist "$GOPPI_PAIR_DIR/dist"
   ```

3. Check the pairs in this order: the new goppi with the new eosa, the older goppi from npm with the
   new eosa, the new goppi with the older eosa from PyPI, and the candidate. The command must print
   four lines that start with `{"status":"passed"`, and it must exit 0. It stops at the first pair
   that fails.

   ```sh
   node scripts/check-published-pair.mjs --goppi "$GOPPI_PAIR_VERSION" --eosa "$GOPPI_PAIR_VERSION" --eosa-ref "${GOPPI_RELEASE_EOSA_COMMIT:?Use the gate eosa commit}" --eosa-wheel "$GOPPI_PAIR_EOSA_WHEEL" --eosa-core-wheel "$GOPPI_PAIR_CORE_WHEEL" --goppi-tarball "$GOPPI_PAIR_TARBALL" --goppi-sha256 "${GOPPI_RELEASE_GATE_SHA256:?Use the gate SHA-256}" &&
     node scripts/check-published-pair.mjs --goppi "$GOPPI_PAIR_OLDER_GOPPI" --eosa "$GOPPI_PAIR_VERSION" --eosa-ref "${GOPPI_RELEASE_EOSA_COMMIT:?Use the gate eosa commit}" --eosa-wheel "$GOPPI_PAIR_EOSA_WHEEL" --eosa-core-wheel "$GOPPI_PAIR_CORE_WHEEL" &&
     node scripts/check-published-pair.mjs --goppi "$GOPPI_PAIR_VERSION" --eosa "$GOPPI_PAIR_OLDER_EOSA" --eosa-ref "${GOPPI_RELEASE_EOSA_COMMIT:?Use the gate eosa commit}" --goppi-tarball "$GOPPI_PAIR_TARBALL" --goppi-sha256 "${GOPPI_RELEASE_GATE_SHA256:?Use the gate SHA-256}" &&
     node scripts/check-published-pair.mjs --goppi "$GOPPI_PAIR_VERSION" --eosa "$GOPPI_PAIR_VERSION" --eosa-ref "${GOPPI_RELEASE_EOSA_COMMIT:?Use the gate eosa commit}" --eosa-wheel "$GOPPI_PAIR_EOSA_WHEEL" --eosa-core-wheel "$GOPPI_PAIR_CORE_WHEEL" --goppi-tarball "$GOPPI_PAIR_TARBALL" --goppi-sha256 "${GOPPI_RELEASE_GATE_SHA256:?Use the gate SHA-256}" --profile candidate --candidate-pins eosa-record
   ```

   If the command stops, first read [A pair that was not checked](#a-pair-that-was-not-checked). If
   that section applies, run the command of that pair again, and then the commands after it. Do not
   push the eosa tag until all four pairs pass. If you change eosa or goppi to correct a pair that
   fails, run the release gate again and repeat this check.

4. The push of the eosa tag starts the eosa release. Push it only after a separate approval. Use the
   command in step 1 of "Publishing" in the [eosa release
   guide](https://github.com/ntts9990/eosa/blob/main/RELEASING.md#publishing). That step tags the
   commit that merged the eosa pull request. Put the value of `$GOPPI_RELEASE_EOSA_COMMIT` in the
   place of that commit. If the gate tested the merge commit, they are the same commit. If they are
   different, tag the commit that the gate tested. The eosa guide waits for the checks of the merge
   commit. Before the tag push, make sure that the checks of the commit that you tag passed.

   After the push, and before anyone approves the `pypi` deployment of the eosa release, run this
   check. It must print `the eosa tag is on the gate eosa commit`:

   ```sh
   test "$(git ls-remote https://github.com/ntts9990/eosa.git "refs/tags/v$GOPPI_PAIR_VERSION" "refs/tags/v$GOPPI_PAIR_VERSION^{}" | tail -n 1 | cut -f 1)" = "${GOPPI_RELEASE_EOSA_COMMIT:?Use the gate eosa commit}" &&
     echo "the eosa tag is on the gate eosa commit" ||
     { echo "stop: eosa tag v$GOPPI_PAIR_VERSION is not on the gate eosa commit, or it could not be read" >&2; false; }
   ```

   If it prints a line that starts with `stop:`, do not approve the `pypi` deployment:

   - A network error, for which git prints a `fatal:` line: run the check again.
   - There is no `fatal:` line, and the tag is not on GitHub: the tag was not pushed. Push it, and run
     the check again.
   - The tag is on another commit: do not move the tag. Run the release gate and this section again
     with the commit of the tag. If they pass, use the values of that result. If they do not pass,
     follow "If publishing fails" in the eosa release guide.

The pair check does not see which commit a wheel comes from. After the eosa tag push, the build job
of the eosa release prints the SHA-256 of its files in the run summary, before anyone approves the
upload. Compare them with the output of step 2. If they are the same, you checked the files that
eosa publishes. If they are different, this check does not apply to those files. Download the run's
`pypi-distributions` artifact, set `GOPPI_PAIR_EOSA_WHEEL` and `GOPPI_PAIR_CORE_WHEEL` to the paths of
its two wheels, and repeat step 3. If you do not set them, step 3 checks the wheels that you built.

After eosa is on PyPI, the command in step 2 of [Releasing](#releasing) checks all pairs of the
release again with the published eosa, and then pushes the goppi tag. This check does not replace
that step. Only that step checks a pair of two versions that are already public, such as
`0.0.5/0.0.6` for `0.0.7`.

### Confirm names and the companion release

Before the public repository is created:

- `github.com/ntts9990/eosa` resolves, because goppi's READMEs, notices and schema attribution link
  to it.
- PyPI shows `eosa` and `eosa-core` at the version goppi pairs with, and both READMEs pair this
  goppi version with that eosa version (the release gate's `docs` check).
- `github.com/ntts9990/eosa` has the tag `v<version>` of that eosa version. The verify job reads it.
- `RELEASE_PAIRS` in `scripts/release-workflow.mjs` lists the installed pairs of this version. For
  `0.0.7` they are `0.0.7/0.0.7`, `0.0.6/0.0.7`, `0.0.7/0.0.6`, `0.0.5/0.0.6` and the exact
  three-package candidate. Step 2 of [Releasing](#releasing) checks them before the tag push, and
  the Release workflow checks them again before the npm approval and after publication. See the
  [installed pair check](release/RELEASE_GATE.md#installed-pair-check).

### Rebuild the public snapshot and check its first commit

Create the public repository only from G, the gate's commit:

1. In the development repository, rebuild the snapshot with `node scripts/public-snapshot.mjs build
   --commit "$GOPPI_RELEASE_GATE_COMMIT" --manifest <snapshot manifest> --out <dir>`. It must report zero findings: no
   internal identifier or secret marker, no reference to excluded material, and no package or
   workflow finding. Record the commit SHA and the printed `tree_digest`.
2. Make the public repository's first commit from that tree before installing anything in it:
   `git init`, `git add --all --force`, and one commit. Use `--force` because the tree's
   `.gitignore` ignores `.goppi/`, while the tree contains tracked test fixtures below such
   directories, and a plain `git add` leaves them out. This commit is P.
3. From the development repository, run `node scripts/public-snapshot.mjs check-commit` with the
   same `--commit` and `--manifest` and with `--tree <dir>`. It must report zero findings: it
   requires one root commit whose paths, modes and file contents equal the snapshot plan. Its
   `files` and `tree_digest` must equal the recorded build. Push only that commit to the public
   repository's `main`, then set up the `main` ruleset from [One-time setup](#one-time-setup) once
   its first CI run has reported the checks.

### Set the release variables

In a clone of the public repository, check out P. For a later version, P is its reviewed commit
on the public `main`: run `git switch --detach <P>` and skip the root-commit check and
`check-commit` below. For the first version, P was the root commit; switch to it and require that
HEAD has no parent:

```sh
git fetch origin
git switch --detach "$(git rev-list --max-parents=0 origin/main)"
test "$(git rev-list --max-parents=0 HEAD)" = "$(git rev-parse HEAD)"
```

Then, from the development repository, run `node scripts/public-snapshot.mjs check-commit --commit
"$GOPPI_RELEASE_GATE_COMMIT" --manifest <snapshot manifest> --tree <public clone>`. It must report
zero findings and the recorded `tree_digest`, which shows that this HEAD is the snapshot of G. Back
in the public clone, set release-local variables:

```sh
GOPPI_RELEASE_VERSION="$(node -p "JSON.parse(require('node:fs').readFileSync('package.json', 'utf8')).version")"
GOPPI_RELEASE_COMMIT="$(git rev-parse HEAD)"
GOPPI_RELEASE_TAG="v${GOPPI_RELEASE_VERSION}"
GOPPI_RELEASE_EVIDENCE_DIR="$PWD/qa-evidence/release-${GOPPI_RELEASE_VERSION}"
case "$GOPPI_RELEASE_VERSION" in
  *-*) GOPPI_RELEASE_CHANNEL=next; GOPPI_RELEASE_PRERELEASE=1 ;;
  *)
    if test "${GOPPI_STABLE_LATEST_AUTHORIZED:-}" != 1; then
      echo "stable latest release authority is required" >&2
      exit 1
    fi
    GOPPI_RELEASE_CHANNEL=latest
    GOPPI_RELEASE_PRERELEASE=0
    ;;
esac
if ! GOPPI_PREVIOUS_CHANNEL_VERSION="$(npm view @ntts9990/goppi "dist-tags.${GOPPI_RELEASE_CHANNEL}")"; then
  echo "could not read the existing npm release channel" >&2
  exit 1
fi
if test -n "$GOPPI_PREVIOUS_CHANNEL_VERSION"; then
  GOPPI_RELEASE_CHANNEL_PREEXISTED=1
else
  GOPPI_RELEASE_CHANNEL_PREEXISTED=0
fi
export GOPPI_RELEASE_VERSION GOPPI_RELEASE_COMMIT GOPPI_RELEASE_TAG GOPPI_RELEASE_EVIDENCE_DIR
export GOPPI_RELEASE_CHANNEL GOPPI_RELEASE_PRERELEASE
export GOPPI_PREVIOUS_CHANNEL_VERSION GOPPI_RELEASE_CHANNEL_PREEXISTED
```

`GOPPI_RELEASE_COMMIT` is P, not G. For a stable release only, set
`GOPPI_STABLE_LATEST_AUTHORIZED=1` after the separate authorization and before running this block.
Never set it to make an alpha or other prerelease use `latest`.

### Retain and verify one tarball

In the public clone at P, after `pnpm install --frozen-lockfile --ignore-scripts`, pack once and
compare with the gate's SHA-256; a match shows that P packs the bytes the gate passed for G. The
evidence directory must not already exist. Pack the clean checkout once with
`scripts/pack-release.mjs`, the script the release gate and the release workflow run, and stop
unless its SHA-256 is the gate's: the comparison and the preview run are one `&&` command, so a
failed comparison stops it even in a shell without `set -e`. The preview run installs that tarball
into the preview consumer, runs the native first-use flow and retains the exact tested bytes:

```sh
test -z "$(git status --porcelain --untracked-files=all)"
GOPPI_RELEASE_PACK_DIR="$(mktemp -d)"
GOPPI_RELEASE_PACKED="$(node scripts/pack-release.mjs --pack-destination "$GOPPI_RELEASE_PACK_DIR")"
GOPPI_RELEASE_PACKAGE="$(node -p 'JSON.parse(process.argv[1]).name' "$GOPPI_RELEASE_PACKED")"
node -e 'const actual = JSON.parse(process.argv[1]).sha256; const expected = process.env.GOPPI_RELEASE_GATE_SHA256 ?? ""; if (!/^[0-9a-f]{64}$/.test(expected)) throw new Error("GOPPI_RELEASE_GATE_SHA256 is empty or not a SHA-256"); if (actual !== expected) throw new Error(`packed SHA-256 ${actual} does not match the release gate SHA-256 ${expected}`)' "$GOPPI_RELEASE_PACKED" &&
  GOPPI_ACCEPTANCE_TARBALL="$GOPPI_RELEASE_PACK_DIR/$GOPPI_RELEASE_PACKAGE" GOPPI_ACCEPTANCE_TARBALL_SHA256="$GOPPI_RELEASE_GATE_SHA256" GOPPI_PREVIEW_EVIDENCE_DIR="$GOPPI_RELEASE_EVIDENCE_DIR" pnpm run test:e2e:preview
GOPPI_RELEASE_TARBALL="$GOPPI_RELEASE_EVIDENCE_DIR/$GOPPI_RELEASE_PACKAGE"
export GOPPI_RELEASE_PACKAGE GOPPI_RELEASE_TARBALL
test -f "$GOPPI_RELEASE_TARBALL"
```

Verify that the retained bytes still match `summary.json` and the release gate's result:

```sh
node --input-type=module -e 'import { createHash } from "node:crypto"; import { readFile } from "node:fs/promises"; const dir = process.env.GOPPI_RELEASE_EVIDENCE_DIR; const summary = JSON.parse(await readFile(`${dir}/summary.json`, "utf8")); const bytes = await readFile(`${dir}/${summary.package}`); const actual = createHash("sha256").update(bytes).digest("hex"); if (actual !== summary.package_sha256) throw new Error(`tarball SHA-256 mismatch: ${actual}`); if (actual !== process.env.GOPPI_RELEASE_GATE_SHA256) throw new Error(`tarball SHA-256 ${actual} does not match the release gate SHA-256 ${process.env.GOPPI_RELEASE_GATE_SHA256}`); console.log(`${summary.package} ${actual}`)'
```

Normal `quality:acceptance` deliberately rejects `GOPPI_ACCEPTANCE_TARBALL`. Run its packaged
consumer stages directly against the retained candidate so every stage reads the same bytes:

```sh
export GOPPI_ACCEPTANCE_TARBALL_SHA256="$GOPPI_RELEASE_GATE_SHA256"
GOPPI_ACCEPTANCE_TARBALL="$GOPPI_RELEASE_TARBALL" pnpm run test:e2e:preview
GOPPI_ACCEPTANCE_TARBALL="$GOPPI_RELEASE_TARBALL" pnpm run test:e2e:native
GOPPI_ACCEPTANCE_TARBALL="$GOPPI_RELEASE_TARBALL" pnpm run test:e2e:pi-install
GOPPI_ACCEPTANCE_TARBALL="$GOPPI_RELEASE_TARBALL" pnpm run test:e2e:aa-install
GOPPI_ACCEPTANCE_TARBALL="$GOPPI_RELEASE_TARBALL" pnpm run test:e2e:answers
GOPPI_ACCEPTANCE_TARBALL="$GOPPI_RELEASE_TARBALL" pnpm run test:e2e:pi-host
npm publish "$GOPPI_RELEASE_TARBALL" --access public --tag "$GOPPI_RELEASE_CHANNEL" --dry-run
unset GOPPI_ACCEPTANCE_TARBALL_SHA256
```

The direct tarball checks supplement the complete checkout gate. Preserve `summary.json`,
`report.md`, the tarball, its SHA-256, the release gate's `result.json`, both source commits and
all fresh results together. Do not pack again and substitute different bytes. Verify the security
policy's presence in the retained tarball.

On a machine that already has current Codex and Claude Code clients installed, optionally check
the rebuilt local server with isolated temporary client settings and retain the report:

```sh
pnpm run test:e2e:agent-clients --bin "$PWD/dist/cli.mjs" --project "$PWD" --report "$GOPPI_RELEASE_EVIDENCE_DIR/agent-clients.json"
```

This probe is outside the normal gates: contributors and CI runners do not need either client.
Exit 2 means a client binary is missing and records a compatibility gap, not a pass. A successful
report establishes only the connection and discovery scope recorded for those exact client
versions. It starts no model turn and does not establish model-driven invocation, evaluated-runner
support, provider behavior, or compatibility with every client version.

### Check the package from the public commit

Build the package from that public commit and check it:

- Complete a [reviewed one-case assessment](OPERATOR_ANSWER_ASSESSMENT.md) and export its
  [five-file bundle](OPERATOR_ANSWER_EXCHANGE_PROFILE.md#reviewed-insurance-claim-shadow-exchange)
  with `goppi assessment export`, including `--source-salt-output`. Verify it with
  `goppi assessment verify-exchange`, once with `--input` alone and once also with `--source` and
  `--source-salt`; [the example](OPERATOR_ANSWER_EXCHANGE_PROFILE.md#example) gives the full command
  sequence. Confirm that the companion tool reads the same result.
- `goppi evalset export-assessment` serves only historical operator-answer records and refuses a
  newly made assessment with `ASSESSMENT_EXPORT_UNSUPPORTED` (exit 3). Check the historical profile
  instead with its fixture: copy the five members `assessment.json`, `evidence-result.json`,
  `schema.json`, `ume1-schema.json` and `manifest.json` from
  `fixtures/conformance/operator-answer-exchange` into a new absolute directory and run
  `goppi evalset verify-assessment-exchange --input <that directory>`.

### Record the final release decision

After final review and any main retargeting or release-note edits, freeze the resulting commit and
one tested tarball. Record a final release decision for the gate's commit G, the public commit P,
the snapshot `tree_digest`, the tarball SHA-256, the npm channel, the verified security route, and
each intended external action (tag push, GitHub Release, npm publication). Earlier approvals to test
or prepare a draft PR do not authorize these writes. The publication and rollback commands below
mutate external services and are intentionally not part of documentation-change verification.

## Releasing

Run steps 1 and 2 in the public clone at P, with the variables set above. The workflow does the
rest.

1. Confirm that the release decision names G, P and this tarball SHA-256, that eosa of the same
   version is on PyPI and its tag is on GitHub, and that `origin` is the public repository (`git remote get-url origin`).
   Fetch `main` directly from the public repository and check that it contains the verified P.

   ```sh
   GOPPI_RELEASE_PUBLIC_REMOTE=https://github.com/ntts9990/goppi.git
   : "${GOPPI_RELEASE_COMMIT:?Set the verified public commit SHA}"
   if ! git fetch --no-tags "$GOPPI_RELEASE_PUBLIC_REMOTE" refs/heads/main ||
     ! test "$(git rev-parse HEAD)" = "$GOPPI_RELEASE_COMMIT" ||
     ! git merge-base --is-ancestor "$GOPPI_RELEASE_COMMIT" FETCH_HEAD; then
     echo "the verified commit must be checked out and reachable from public main" >&2
     exit 1
   fi
   ```

2. Check the installed pairs with the retained tarball and the gate's eosa commit, and push the tag.
   One command does both, because a pushed tag cannot be moved. The computer needs these tools on
   `PATH`, which the workflow installs for itself:

   - `python3` 3.12 or newer. The `python3` of macOS is older.
   - pip 23.3 or newer for that `python3`. The check uses `pip install --dry-run`, and an older pip
     does not report a yanked version.
   - `uv 0.13.13`, the version the workflow installs. Without uv the candidate pair stops with
     `UV_UNAVAILABLE`.

   This block prepares them in a temporary folder and does not change the Python of the computer. The
   computer must already have uv, of any version that can run the block. The block does not change
   Node.js: install the version from `.nvmrc` yourself. The last line that it prints must start with
   `uv 0.13.13`. The tools are ready only in the shell that ran the block, so use the same shell for
   the commands that follow.

   ```sh
   GOPPI_RELEASE_TOOLS="$(mktemp -d)/tools"
   uv venv --seed --python 3.13 "$GOPPI_RELEASE_TOOLS" &&
     . "$GOPPI_RELEASE_TOOLS/bin/activate" &&
     python3 -m pip install uv==0.13.13 && hash -r &&
     python3 --version && python3 -m pip --version && uv --version
   ```

   Write the [tag message](#tag-message) with the gate's SHA-256 and eosa commit to a file and set
   `GOPPI_RELEASE_TAG_MESSAGE` to its path. Then run the command below. It does these steps and stops
   at the first one that fails:

   - It checks that the eosa tag is on the commit that the gate tested. If not, it prints a line
     that starts with `stop: eosa tag`, makes no tag and pushes nothing. After a network error, for
     which git prints a `fatal:` line, run the command again. If there is no `fatal:` line and the
     eosa tag is not on GitHub, it was not pushed: push it, and run the command again. If the tag is
     on another commit, do not move the eosa tag. Run the release gate again with the commit of the
     eosa tag. If it passes, set the variables from that result and write the tag message with its
     values. If it does not pass, the correction is a new version, together with eosa.
   - It checks that the eosa tag contains the commit that accepted the exchange contract and the eosa
     commit that the gate tested. The verify job runs the same check. If it fails, the command makes
     no tag and pushes nothing.
   - It checks every installed pair of the release and prints one line for each. Every line must have
     `"status":"passed"`. If one does not, the command makes no tag and pushes nothing. Then read
     [A pair that was not checked](#a-pair-that-was-not-checked) first.
   - It creates the annotated tag on P and checks it with the workflow's reader.
   - It pushes that exact tag to the public remote after the reader confirms
     `GOPPI_RELEASE_GATE_SHA256` and `GOPPI_RELEASE_EOSA_COMMIT`.

   ```sh
   { test "$(git ls-remote https://github.com/ntts9990/eosa.git "refs/tags/$GOPPI_RELEASE_TAG" "refs/tags/$GOPPI_RELEASE_TAG^{}" | tail -n 1 | cut -f 1)" = "${GOPPI_RELEASE_EOSA_COMMIT:?Use the gate eosa commit}" || { echo "stop: eosa tag $GOPPI_RELEASE_TAG is not on the gate eosa commit, or it could not be read" >&2; false; }; } &&
     node scripts/release-workflow.mjs eosa-tag --eosa-commit "${GOPPI_RELEASE_EOSA_COMMIT:?Use the gate eosa commit}" &&
     node scripts/check-published-pair.mjs release --tag "$GOPPI_RELEASE_TAG" --eosa-ref "${GOPPI_RELEASE_EOSA_COMMIT:?Use the gate eosa commit}" --goppi-sha256 "${GOPPI_RELEASE_GATE_SHA256:?Use the gate SHA-256}" --goppi-tarball "$GOPPI_RELEASE_TARBALL" &&
     git tag --annotate --file "$GOPPI_RELEASE_TAG_MESSAGE" "$GOPPI_RELEASE_TAG" "$GOPPI_RELEASE_COMMIT" &&
     GOPPI_RELEASE_TAG_RESULT="$(GITHUB_REPOSITORY=ntts9990/goppi node scripts/release-workflow.mjs tag --tag "$GOPPI_RELEASE_TAG" --notes "$(mktemp)")" &&
     { printf '%s\n' "$GOPPI_RELEASE_TAG_RESULT" | grep -F "\"sha256\":\"${GOPPI_RELEASE_GATE_SHA256:?Use the gate SHA-256}\"" &&
       printf '%s\n' "$GOPPI_RELEASE_TAG_RESULT" | grep -F "\"eosa_commit\":\"${GOPPI_RELEASE_EOSA_COMMIT:?Use the gate eosa commit}\"" ||
       { echo "stop: the tag message does not have the gate SHA-256 and the gate eosa commit" >&2; false; }; } &&
     git push "$GOPPI_RELEASE_PUBLIC_REMOTE" "refs/tags/$GOPPI_RELEASE_TAG"
   ```

   When all steps pass, git prints a line with `[new tag]`. If the command stops after it made the
   tag, the tag stays on this computer. Then the next run stops with
   `fatal: tag 'v0.0.7' already exists` until you delete the tag on this computer with
   `git tag -d "$GOPPI_RELEASE_TAG"`:

   - `stop: the tag message does not have the gate SHA-256 and the gate eosa commit`: nothing was
     pushed. Correct the tag message, delete the tag on this computer and run the command again.
   - The push failed: first look whether the tag arrived, with
     `git ls-remote "$GOPPI_RELEASE_PUBLIC_REMOTE" "refs/tags/$GOPPI_RELEASE_TAG"`. If this prints the
     tag, compare its SHA with the output of `git rev-parse "refs/tags/$GOPPI_RELEASE_TAG"`. If they
     are the same, the push succeeded: continue with step 3. If they are different, the remote has
     another tag with this name: do not continue and do not move that tag; find out who pushed it.
     If git prints a `fatal:` line, it could not read GitHub: look again. Only if it prints nothing,
     delete the tag on this computer and run the command again.

3. The push starts **Release** from the `release.yml` of the tagged commit, so P must carry this
   workflow. Follow it with `gh run watch` on the run that
   `gh run list --workflow release.yml --limit 1` shows. **Verify release tarball** reads the tag
   and stops on any problem from [Tag message](#tag-message), which includes the two comparisons
   with the eosa tag. It requires the exact Node version from `.nvmrc`, packs one tarball from the
   clean checkout with `scripts/pack-release.mjs` and fails unless its SHA-256 equals the tag's. It
   then runs the full gate and the acceptance stages, checks the tarball as an installed package and
   keeps it as the `npm-package` artifact for 30 days. For `0.0.2` this job took 81 minutes.

   **Plan npm and the GitHub Release** follows within a few minutes, before anyone is asked to
   approve, with a read-only token. It stops if npm removed the version, serves other bytes or
   lists the version without a tarball address (`dist.tarball`). A different tarball on a published
   GitHub Release for the tag also stops the plan. It runs `npm publish --dry-run` when the
   publish job would publish. Its token cannot see a draft
   Release; the publish job checks one before npm.

   **Check installed pairs before npm** runs beside the plan with read-only permission. It installs
   the packed tarball, and the older goppi versions from npm, with eosa from PyPI for every pair in
   `RELEASE_PAIRS`. The publish job needs it, so while a pair fails nobody is asked to approve and
   nothing reaches npm.

   The run's summary is the hand-off from the maintainer who pushed the tag to the maintainer who
   approves the publication. It starts with the repository, tag, commit, expected tarball SHA-256
   and eosa commit from the tag message and the run link, then has one line per result: the packed
   SHA-256, the plan, each installed pair, npm published or skipped, the registry read-back and the GitHub Release link. A failed job adds the
   reason, the step where it stopped and the `gh run rerun <run-id> --failed` command.
4. A maintainer approves the `npm` deployment (maintainer decision (2026-12-10)). This is the only
   manual step of the run. The verify job passed only with the SHA-256 the tag names, and the run
   summary shows the packed SHA-256. Approve when the pushed tag names P and `main` contains P,
   that is, when this prints `identical` or `behind`:

   ```sh
   test "$(git ls-remote "$GOPPI_RELEASE_PUBLIC_REMOTE" "refs/tags/$GOPPI_RELEASE_TAG^{}" | cut -f 1)" = "$GOPPI_RELEASE_COMMIT" && gh api "repos/ntts9990/goppi/compare/main...$GOPPI_RELEASE_COMMIT" --jq .status
   ```

5. **Submit npm publication** runs after approval:
   - It reads the tag again, and requires the artifact's SHA-256 to equal the tag message's and the
     version in the tarball's own `package.json` to match the tag.
   - Before npm, it prepares the GitHub Release as a draft. Without one, it creates a draft from
     the tag with the tarball attached, the tag message's first line as the title and the whole
     message as notes. With one, a draft included, it downloads the attached tarball and requires
     the same SHA-256, and uploads the tarball when it is missing. A Release with another tarball
     stops the job here, before npm.
   - It requires npm 11.5.1 or newer.
   - It reads npm for that version. When npm does not have it, it runs `npm publish --access public`
     on the channel from [At a glance](#at-a-glance) with a short-lived OIDC credential. When npm
     already has the same bytes, from an earlier attempt of the run, it skips the publication. When
     npm has other bytes or lists the version without a tarball address, it stops.
6. **Verify npm and publish GitHub Release** starts after submission succeeds. It reads the
   registry for up to 20 minutes and stops waiting when it gets the tarball. It reads again after
   a 503 answer, a lost connection or a broken answer, including a version listed without a
   tarball address. The tarball
   SHA-256 must equal the tag's SHA-256; other bytes stop the job at once. A missing version, a
   mismatch or an npm that cannot be read leaves the Release as a draft. A retry of this job does not
   call `npm publish`.
   - After that match, it checks the Release's tarball again and makes the Release public, marked latest
     unless it is a prerelease or the latest GitHub Release is already a higher version.
   - An attached tarball in the state `uploaded` is checked by downloading it, with up to three
     attempts ten seconds apart: its SHA-256 must equal the tag's, and so must the digest GitHub
     lists, when it lists one. Only on a draft Release is a tarball in a state GitHub documents as
     an unfinished upload (`open` or `starter`) deleted and uploaded again, and only after the
     Release, read again right before the deletion, still reports `draft` as `true`. A completed
     upload, with or without a digest, an asset whose state is missing or unknown, and anything
     attached to a published Release are never deleted: other bytes, a download that keeps
     failing, an unknown asset state or an unfinished upload on a published Release stop the job,
     and the run summary says what a maintainer must check. When the run deleted an unfinished
     upload, the summary names it (name and id), even if the job stops later.

7. **Check installed npm and PyPI pairs** runs the same pairs again with the tarball npm serves,
   which must have the tag's SHA-256. A failure marks the run as failed but cannot undo the
   publication; see [If something fails](#if-something-fails).

### Dry run

A dry run rehearses the workflow on a branch, without a tag. Start **Release** by hand on that
branch, from the Actions tab or with `gh workflow run release.yml --ref <branch>`, optionally with
`-f sha256=<expected SHA-256>`. It runs the same verify job on the branch head, reading no tag; the
`sha256` input, when given, must equal the packed SHA-256. **Plan npm and the GitHub Release**, the
same job that runs before approval on a tag push, then plans both publications from the packed
tarball: it reads npm, and runs `npm publish --dry-run` only when the publish job would publish,
and it reads the GitHub Release for `v<version>` and checks the SHA-256 of a tarball already
attached. It uses no environment, holds no write permission and publishes nothing; there is no
publish job. It reads no tag, so it has no eosa commit and does not check the installed pairs.
[Check the pairs before eosa is published](#check-the-pairs-before-eosa-is-published) checks them.
Do not use the command in step 2 of [Releasing](#releasing) to rehearse: it pushes the release tag.
For a version npm already has with the same bytes the dry run reports `"npm":"skip"`; with
other bytes it fails, as the tag push would. It does not show a draft Release, which its read-only
token cannot see, or the trusted publisher settings, which only the authenticated publication
checks.

### Publishing without the workflow

The workflow is the normal path. A local publication uses the same tarball and the same release
gate SHA-256, but it creates no npm provenance: do not describe such a package as
provenance-attested. Run it while the publish job waits for approval, then approve: the job finds
these bytes on npm, skips its own publication, reads them back and makes the GitHub Release. The
check and `npm publish` are one `&&` command: the check throws when `GOPPI_RELEASE_GATE_SHA256` is
empty or differs, and `npm publish` then never runs, even in a shell without `set -e`:

```sh
node --input-type=module -e 'import { createHash } from "node:crypto"; import { readFile } from "node:fs/promises"; const expected = process.env.GOPPI_RELEASE_GATE_SHA256 ?? ""; if (!/^[0-9a-f]{64}$/.test(expected)) throw new Error("GOPPI_RELEASE_GATE_SHA256 is empty or not a SHA-256"); const actual = createHash("sha256").update(await readFile(process.env.GOPPI_RELEASE_TARBALL)).digest("hex"); if (actual !== expected) throw new Error(`tarball SHA-256 ${actual} does not match the release gate SHA-256 ${expected}`); console.log(actual)' &&
  npm publish "$GOPPI_RELEASE_TARBALL" --access public --tag "$GOPPI_RELEASE_CHANNEL"
```

## If something fails

Preserve every failure as release evidence instead of rewriting the record as a pass. goppi and
eosa share one version number, so a fix that needs a new goppi version also needs eosa of that
version on PyPI first, both READMEs pairing the two, an eosa commit that pins the new tarball, and
a new green release gate.

The run summary names the step that stopped a job and the reason. A failed job of a run is started
again with **Re-run failed jobs**, or from a terminal:

```sh
gh run list --workflow release.yml --limit 5
gh run rerun <run-id> --failed
```

That re-runs only failed jobs. A failed readback job uses the original `npm-package` artifact.
It does not repeat npm publication. If the publish job fails, its retry asks for `npm` approval
again. The artifact remains available for 30 days. A retry cannot fix a wrong tag, source or
tarball hash.

- **The tag message is refused, or Verify release tarball failed on the SHA-256, the version or a
  commit that `main` does not contain.**
  Nothing was published and no GitHub Release exists. The tag cannot be moved, so the correction is
  a new tag: either the next version, or, by recorded maintainer decision while npm does not have
  the version, the same version after a repository administrator adds a bypass to the `v*` tag
  ruleset for that correction only (or disables the rule), deletes the remote tag, restores the
  ruleset as in [One-time setup](#one-time-setup) and deletes the local tag. Then repeat the
  releasing steps from step 2:

  ```sh
  git push origin --delete "refs/tags/$GOPPI_RELEASE_TAG"
  git tag -d "$GOPPI_RELEASE_TAG"
  ```

  Never take the SHA-256 from a failed run's error message or step summary; take it only from
  `package.sha256` in the merged `result.json`.
- **Read the release tag stopped with `cannot confirm that main`.** GitHub did not say whether `main`
  contains the commit. The text after it gives the reason. The tag can be correct, so do not delete
  it: for a network failure, an error at GitHub, a time limit, a rate limit or an unknown reason,
  re-run the failed job.
  - For `an answer of no known form`, here or for the eosa tag, re-run the failed job. If the same
    answer comes again, stop and look for the cause in the workflow or at GitHub, not in the tag.
- **Check the released eosa tag failed.** Nothing was published. The run summary gives the reason.
  - The reason starts with `cannot confirm`: GitHub did not answer the question. The text after it
    says why. For a network failure, an error at GitHub, a time limit, a rate limit or an unknown
    reason, re-run the failed job. For a login or a permission that GitHub refused, or a missing
    `gh`, correct that first. Only `the tag or the commit may not exist` is about the tag: see the
    next cases.
  - eosa is released but its tag `v<version>` is not on GitHub: push the eosa tag on the commit of the
    `eosa commit:` line, then re-run the failed job. The goppi tag stays.
  - The `eosa commit:` line names a wrong commit: correct the goppi tag as in the first case.
  - The eosa tag does not contain the commit that accepted the exchange contract or the commit that
    the gate tested: do not move the eosa tag. The released eosa is not the one the gate tested. Run
    the release gate again with the commit of the eosa tag. If it passes, correct the goppi tag as in
    the first case, with the values of that result. If it does not pass, the correction is a new
    version, together with eosa.
- **A gate stage of Verify release tarball failed.** Nothing was published. Read the failure first.
  When it was the runner or a service, re-run the failed job; it packs again and must reach the
  same SHA-256. Otherwise fix the cause through a pull request: the fix is a new candidate that
  needs its own green release gate and a new version.
- **The tag names the wrong commit.** Reject the waiting `npm` deployment so the run cannot be
  approved later. Never force-move a tag. Before npm has the version, correct the tag as in the
  first case. After npm has the version, the tag stays: release the correction as the next version
  together with eosa, from a commit on the public `main`.
- **The publish job never asked for approval: `not allowed to deploy to npm due to environment
  protection rules`.** The `npm` environment does not admit the tag. Set its deployment branches
  and tags as in [One-time setup](#one-time-setup), then re-run the failed job.
- **Plan npm and the GitHub Release failed.** Nothing was published and nobody was asked to
  approve. npm with other bytes for the version or a removed version, and a published Release with
  another tarball, are the cases below. A transient registry or GitHub failure: re-run the failed
  jobs.
- **Check installed pairs before npm failed.** Nothing was published and nobody was asked to
  approve. The run summary names each pair and the reason. If
  [the pair was not checked](#a-pair-that-was-not-checked), re-run the failed jobs. A wrong eosa
  commit in the tag message: correct the tag as in the first case. A pair that does not work, or a
  yanked eosa release: fix the cause before any publication; a changed tarball is a new candidate
  with its own green release gate.
- **Check installed npm and PyPI pairs failed after publication.** npm already serves the version.
  Wait 10 minutes and re-run the failed job, whatever the reason is. The job publishes nothing, so
  this is safe. If it stops again, follow [A pair that was not
  checked](#a-pair-that-was-not-checked). Treat the version as unusable with eosa, as in the npm
  read-back case below, only if you found the cause and it is in the goppi or eosa package.
- **The `npm` deployment was rejected or not approved in time.** The publish job fails and nothing
  is published. To publish later, re-run the failed job while the run is less than 30 days old and
  approve it.
- **Submit npm publication failed.** Read its log, then:
  - `403 Forbidden ... OIDC permission denied for this action`: the trusted publisher lacks
    **Allow npm publish**, or its owner, repository, workflow or environment differs from
    [One-time setup](#one-time-setup). Correct it on npmjs.com, then re-run the failed job.
  - A transient registry or GitHub failure before npm accepted the upload: inspect the npm status
    before a retry. A nonzero npm status is a publication failure, not a readback delay.
  - npm older than 11.5.1, a tarball whose SHA-256 or version does not match the tag, or
    `npm already has this version with SHA-256 ...`: do not re-run; the same run fails the same way.
    Treat it as a mismatch before npm publication and fix the source.
- **Verify npm and publish GitHub Release failed.** If readback timed out, or if it stopped for
  another reason than other bytes, such as a 503 answer or a broken connection that did not end
  within 20 minutes, re-run only the failed job. It continues checking the published version without
  another npm command. If the registry serves other bytes, stop. The Release stays a draft until exact bytes match the approved
  hash.
- **The version is already on npm with other bytes, or was removed.** The plan job stops before
  approval. npm never accepts a second publication of a name and version, even after an unpublish. Corrected bytes need a new version, together with eosa.
- **The npm read-back does not match, or the published version is unsafe or unusable.** The run
  makes no GitHub Release after a mismatched read-back. An npm version cannot be replaced with
  corrected bytes: deprecate it, restore the selected channel to its exact recorded target when it
  existed, or remove the newly created channel when it did not, then prepare a new fixed version
  together with eosa:

  ```sh
  npm deprecate "@ntts9990/goppi@${GOPPI_RELEASE_VERSION}" "Deprecated after release verification failed; use the replacement named in the release notes."
  if test "$GOPPI_RELEASE_CHANNEL_PREEXISTED" = 1; then
    npm dist-tag add "@ntts9990/goppi@${GOPPI_PREVIOUS_CHANNEL_VERSION}" "$GOPPI_RELEASE_CHANNEL"
  else
    npm dist-tag rm @ntts9990/goppi "$GOPPI_RELEASE_CHANNEL"
  fi
  ```

- **An existing GitHub Release has another tarball attached, or its tarball cannot be checked.**
  The plan job stops on a published Release before approval, and the publish job stops on a draft
  before npm; neither deletes a completed asset. The run summary names the asset, what was found
  (other bytes, a digest that differs, a download that failed three times, an unknown asset state,
  or an upload that never completed on a published Release) and either that nothing was deleted or
  which unfinished draft upload this run deleted. Find out where those bytes came from before anything else
  is published. Only when the asset is broken, delete it by hand
  (`gh release delete-asset "$GOPPI_RELEASE_TAG" <asset name>`) and re-run the failed jobs; after
  a failed download, check the asset on the Release page first and re-run when GitHub serves it.
- **A published GitHub Release is affected.** Mark it clearly and link the replacement. If
  repository immutability prevents changing its draft or asset state, publish a corrective note or
  replacement release; do not force-move the tag, replace the asset, delete evidence or imply the
  original bytes passed.

### A pair that was not checked

The installed pair check exits 1 and can print `"status":"failed"` also when it could not finish. Then
the pair did not fail: it was not checked. The reason contains one of these texts:

- `PROCESS_TIMEOUT`: the candidate check of eosa reached its time limit.
- `was stopped at its limit of 600 seconds`: a command of the goppi script reached its time limit.
- `Could not resolve host`, `fetch failed`, or `npm install failed` with a network code such as
  `ECONNREFUSED`, `ETIMEDOUT` or `E503`: the computer could not reach GitHub or npm.
- `aborted due to timeout`, or `answered` with 429 or a number from 500 to 599, such as
  `answered 503`: npm did not answer in time or did not answer correctly.
- `is not valid JSON`: npm, or another program that the check ran, did not answer correctly.
- `returned error: 503`, or another such number: GitHub did not answer correctly.
- `npm has no @ntts9990/goppi@`: the answer of npm does not have that version. In the first minutes
  after a publication, npm can still give an old answer. Wait 10 minutes and run the check again.
- `Retrying (Retry(` or `Could not find a version that satisfies the requirement`: pip could not reach
  PyPI, or PyPI does not have that version of eosa or of another Python package. For eosa, open
  `https://pypi.org/project/eosa/` to see which.

The run summary shows only the first line of the reason. The job log shows all of it.

A slow or broken network, or a service that does not answer correctly, can cause all of them. Run the
same check again. Do not change a package or a version number because of these texts. If the same text
comes back, find the cause before you continue.

This list is not complete. If the check stops with a text that is not in the list, run it one more
time first. If it stops again, find the cause. The pair failed only if you found the cause and it is
in the goppi or eosa package, for example `installed pair did not accept the verifier report`. The
same text twice is not enough to decide this.

A pair that was not checked is also not a pass: do not push a tag until it passes.

## References

- [Release gate](release/RELEASE_GATE.md), [security policy](../SECURITY.md) and
  [local CI](LOCAL_CI.md)
- [npm: Trusted publishing for npm packages](https://docs.npmjs.com/trusted-publishers/)
- [npm: Generating provenance statements](https://docs.npmjs.com/generating-provenance-statements/)
- [npm: `npm publish`](https://docs.npmjs.com/cli/v11/commands/npm-publish/)
- [npm: Deprecating and undeprecating packages or package versions](https://docs.npmjs.com/deprecating-and-undeprecating-packages-or-package-versions/)
- [npm: Unpublish policy](https://docs.npmjs.com/policies/unpublish/)
- [GitHub: Managing environments for deployment](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments)
- [GitHub: Reviewing deployments](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/review-deployments)
- [GitHub: Manually running a workflow](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow)
- [GitHub: Re-running workflows and jobs](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs)
- [GitHub CLI: `gh run rerun`](https://cli.github.com/manual/gh_run_rerun)
- [GitHub: About rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/about-rulesets)
- [GitHub: Configuring private vulnerability reporting for a repository](https://docs.github.com/en/code-security/how-tos/report-and-fix-vulnerabilities/configure-vulnerability-reporting/configure-for-a-repository)
- [GitHub: Managing releases in a repository](https://docs.github.com/en/repositories/releasing-projects-on-github/managing-releases-in-a-repository)
