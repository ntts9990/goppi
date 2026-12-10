# Releasing goppi

This guide is for maintainers who publish `@ntts9990/goppi` to npm and create its GitHub Release.

**English** · [한국어](RELEASING.ko.md)

Releases are manual. The repository CI verifies source; it never publishes npm packages, creates
tags or creates GitHub Releases. The current checkout proposes `0.0.2` as an unpublished source
candidate. Its version string, a green check or an earlier approval to test or prepare a draft PR
does not authorize a tag push, npm publication, a GitHub Release or use of the `latest` channel.
Each of those external actions requires explicit release authority. This guide does not change
repository visibility or security settings.

## At a glance

```text
1. Development repository      release gate green for commit G; result.json names G
                               and package.sha256
2. eosa released               PyPI eosa and eosa-core of the same version
3. Public repository           first commit P built from G's snapshot (same tree_digest);
                               packing P gives package.sha256
4. Push tag v<version>         annotated, on P; draft GitHub Release
5. Run Release (release.yml)   verify job: check out the tag, pack once, compare the SHA-256
                               with the sha256 input, full gate and acceptance, check the
                               tarball as an installed package
6. Approve environment npm     the approver compares the run's sha256 with result.json and
                               the pushed tag with P
7. Publish job                 the same SHA-256 again, npm publish with OIDC and provenance
8. Read back from npm          the registry tarball's SHA-256 equals the tested bytes
9. Publish the GitHub Release  only in the same command as that match
```

[The release gate](release/RELEASE_GATE.md)'s `package.sha256` names the only bytes that may be
published (maintainer decision (2026-12-10)). The source commits and that SHA-256 identify the
tested bytes, and matching read-back hashes establish only that uploaded and retained bytes are
equal. Neither is a signature or independent proof of the publisher. npm provenance comes only
from the release workflow.

The workflow publishes a version with a hyphen (a prerelease) to the npm `next` channel and any
other version to `latest`. `0.0.2` has no hyphen, so its run publishes to `latest` and needs stable
`latest` authority before it is started.

## One-time setup

| Setting | Where | Value |
| --- | --- | --- |
| npm trusted publisher | Package settings of `@ntts9990/goppi` on npmjs.com | Owner `ntts9990`, repository `goppi`, workflow `release.yml`, environment `npm` |
| Environment `npm` | Public repository settings, Environments | Required reviewers |
| `main` branch ruleset | Public repository settings, Rulesets | Required status checks `Quality / Linux`, `Full / Linux` and `Packed runtime / macOS` (maintainer decision (2026-12-09)), added once the first CI run has reported them |
| `v*` tag ruleset | Public repository settings, Rulesets | Block updates and deletion, with an empty bypass list |
| Private vulnerability reporting | Public repository security settings | Enabled, and the form checked from a non-collaborator account |

No npm token is stored in the repository. npm accepts the publication only from `release.yml` as
registered for the package, with a short-lived OIDC credential, and attaches provenance
automatically. The `main` ruleset lets a pull request merge only after the Linux quick and full
gates and the macOS packed-runtime check passed on its head.

A public npm release requires a private security-reporting route usable without repository write
access. [The security policy](../SECURITY.md) names GitHub private vulnerability reporting and is
included in the package; both READMEs link to that packaged policy. Maintainer access alone does
not establish outside-user access, and a public Issue requesting a contact is not a private
reporting route.

### Release order with eosa

goppi and its companion tool eosa share one version number, and goppi's READMEs, notices and the
pinned common evidence schema attribution link to `github.com/ntts9990/eosa`. eosa therefore goes
first: publish PyPI `eosa` and `eosa-core` of the same version, and only then publish the goppi
public repository and npm `@ntts9990/goppi`.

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

This guide covers the first public version, `0.0.2`, whose P is the public repository's root
commit. Later commits on the public `main`, such as this guide's own, do not change that P. A later
version is released from the reviewed commit on the public `main` that carries it: `check-commit`
does not apply there, because it requires a root commit, and the tarball SHA-256 packed from that
commit, equal to the gate's `package.sha256`, ties it to G.

### Freeze the candidate

In the development repository, use a clean checkout of the reviewed commit. The manifest,
changelog, support matrix, quickstart, native evaluation guide and security policy must agree on the
intended version before packaging. The changelog's `0.0.2` entry remains marked candidate until the
final same-byte release decision. Set its actual release date only in an authorized final notes
commit, then repeat verification on that changed commit before packaging.

Use Node `26.14.0` from `.nvmrc` and pnpm `9.15.9`, then record the output of these commands:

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
export GOPPI_RELEASE_GATE_RESULT GOPPI_RELEASE_GATE_SHA256 GOPPI_RELEASE_GATE_COMMIT
```

The final gate runs name the eosa commit with `--eosa-ref`, and the gate's `eosa` check fails
unless that commit pins this tarball's SHA-256; see [the eosa pin](release/RELEASE_GATE.md#eosa-pin).
The gate installs eosa from that pinned commit. Pinning the PyPI release instead, once eosa is on
PyPI, is a change to the gate code and needs a new gate run.

### Confirm names and the companion release

Before the public repository is created:

- `github.com/ntts9990/eosa` resolves, because goppi's READMEs, notices and schema attribution link
  to it.
- PyPI shows `eosa` and `eosa-core` at the version goppi pairs with, and both READMEs pair this
  goppi version with that eosa version (the release gate's `docs` check).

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

In a clone of the public repository, check out P. The public `main` has later commits, so a fresh
clone's HEAD is not P; switch to the root commit and require that HEAD has no parent:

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

Run every step in the public clone at P, with the variables set above.

1. Confirm that the release decision names G, P and this tarball SHA-256, that eosa of the same
   version is on PyPI, and that `origin` is the public repository (`git remote get-url origin`).
2. Create an annotated tag for P, include the tarball SHA-256 and verification summary in its
   message, and push that exact tag:

   ```sh
   git tag --annotate "$GOPPI_RELEASE_TAG" "$GOPPI_RELEASE_COMMIT"
   git push origin "refs/tags/$GOPPI_RELEASE_TAG"
   ```

3. Create the GitHub Release as a draft so its tag and attached bytes can be checked before either
   release surface is announced, then download the draft asset through GitHub and require its
   SHA-256 to match the retained candidate:

   ```sh
   if test "$GOPPI_RELEASE_PRERELEASE" = 1; then
     gh release create "$GOPPI_RELEASE_TAG" "$GOPPI_RELEASE_TARBALL" --draft --prerelease --latest=false --verify-tag --notes-from-tag
   else
     gh release create "$GOPPI_RELEASE_TAG" "$GOPPI_RELEASE_TARBALL" --draft --verify-tag --notes-from-tag
   fi
   GOPPI_GH_READBACK_DIR="$(mktemp -d)"
   gh release download "$GOPPI_RELEASE_TAG" --pattern "$GOPPI_RELEASE_PACKAGE" --dir "$GOPPI_GH_READBACK_DIR"
   GOPPI_READBACK_TARBALL="$GOPPI_GH_READBACK_DIR/$GOPPI_RELEASE_PACKAGE"
   export GOPPI_READBACK_TARBALL
   node --input-type=module -e 'import { createHash } from "node:crypto"; import { readFile } from "node:fs/promises"; const digest = (bytes) => createHash("sha256").update(bytes).digest("hex"); const expected = digest(await readFile(process.env.GOPPI_RELEASE_TARBALL)); const actual = digest(await readFile(process.env.GOPPI_READBACK_TARBALL)); if (actual !== expected) throw new Error(`read-back SHA-256 mismatch: ${actual} != ${expected}`); console.log(actual)'
   ```

4. In the public repository's GitHub Actions, run **Release** (`release.yml`) by hand with `tag`
   set to the pushed tag and `sha256` set to the `package.sha256` of the merged `result.json`. A
   dispatched run is an external publication, not verification.
5. Wait for **Verify release tarball**. It checks out the tag, requires the exact Node version from
   `.nvmrc` and a tag that matches `package.json`, packs one tarball from the clean checkout with
   `scripts/pack-release.mjs` and fails unless its SHA-256 equals `sha256`. It then runs the full
   gate and the acceptance stages, checks the tarball as an installed package and keeps it as the
   `npm-package` artifact for 30 days.
6. Approve the `npm` deployment (maintainer decision (2026-12-10)) only when both checks hold:
   - The step summary of the passed **Verify release tarball** job shows the packed tarball's JSON.
     Its `sha256` must equal `GOPPI_RELEASE_GATE_SHA256`. The job passes only when that value also
     equals the run's `sha256` input, so the input matched `result.json`.
   - The pushed tag names P:

     ```sh
     test "$(git ls-remote origin "refs/tags/$GOPPI_RELEASE_TAG^{}" | cut -f 1)" = "$GOPPI_RELEASE_COMMIT" && echo "tag $GOPPI_RELEASE_TAG names $GOPPI_RELEASE_COMMIT"
     ```

7. **Publish to npm** requires npm 11.5.1 or newer, checks the same SHA-256 on the downloaded
   artifact, reads the version from the tarball's own `package.json`, requires it to match the tag
   and runs `npm publish --access public` on the channel from [At a glance](#at-a-glance) with a
   short-lived OIDC credential.
8. Read the registry tarball back, download those bytes and require another exact SHA-256 match.
   The GitHub draft becomes public only in the same `&&` command as that match:

   ```sh
   GOPPI_NPM_TARBALL_URL="$(npm view "@ntts9990/goppi@${GOPPI_RELEASE_VERSION}" dist.tarball)"
   GOPPI_NPM_READBACK_DIR="$(mktemp -d)"
   GOPPI_READBACK_TARBALL="$GOPPI_NPM_READBACK_DIR/$GOPPI_RELEASE_PACKAGE"
   export GOPPI_NPM_TARBALL_URL GOPPI_NPM_READBACK_DIR GOPPI_READBACK_TARBALL
   curl --fail --location --silent --show-error "$GOPPI_NPM_TARBALL_URL" --output "$GOPPI_READBACK_TARBALL"
   node --input-type=module -e 'import { createHash } from "node:crypto"; import { readFile } from "node:fs/promises"; const digest = (bytes) => createHash("sha256").update(bytes).digest("hex"); const expected = digest(await readFile(process.env.GOPPI_RELEASE_TARBALL)); const actual = digest(await readFile(process.env.GOPPI_READBACK_TARBALL)); if (actual !== expected) throw new Error(`read-back SHA-256 mismatch: ${actual} != ${expected}`); console.log(actual)' &&
     if test "$GOPPI_RELEASE_PRERELEASE" = 1; then
       gh release edit "$GOPPI_RELEASE_TAG" --draft=false --prerelease --latest=false
     else
       gh release edit "$GOPPI_RELEASE_TAG" --draft=false --latest
     fi
   ```

9. Read back registry metadata, install the exact version in a new temporary consumer and confirm
   the installed CLI reports the intended version:

   ```sh
   npm view "@ntts9990/goppi@${GOPPI_RELEASE_VERSION}" version dist.tarball --json
   GOPPI_RELEASE_SMOKE_DIR="$(mktemp -d)"
   export GOPPI_RELEASE_SMOKE_DIR
   (cd "$GOPPI_RELEASE_SMOKE_DIR" && npm init --yes)
   (cd "$GOPPI_RELEASE_SMOKE_DIR" && npm install --ignore-scripts --no-audit --no-fund "@ntts9990/goppi@${GOPPI_RELEASE_VERSION}")
   "$GOPPI_RELEASE_SMOKE_DIR/node_modules/.bin/goppi" --version
   ```

10. Check that the GitHub Release tag resolves to `GOPPI_RELEASE_COMMIT` (P), its asset hash
    matches the retained tarball and the release notes state the same version, commit, verification
    scope and known limitations.

### Publishing without the workflow

The workflow is the normal path. A local publication uses the same tarball and the same release
gate SHA-256, but it creates no npm provenance: do not describe such a package as
provenance-attested. Run it in place of steps 4 to 7. The check and `npm publish` are one `&&`
command: the check throws when `GOPPI_RELEASE_GATE_SHA256` is empty or differs, and `npm publish`
then never runs, even in a shell without `set -e`:

```sh
node --input-type=module -e 'import { createHash } from "node:crypto"; import { readFile } from "node:fs/promises"; const expected = process.env.GOPPI_RELEASE_GATE_SHA256 ?? ""; if (!/^[0-9a-f]{64}$/.test(expected)) throw new Error("GOPPI_RELEASE_GATE_SHA256 is empty or not a SHA-256"); const actual = createHash("sha256").update(await readFile(process.env.GOPPI_RELEASE_TARBALL)).digest("hex"); if (actual !== expected) throw new Error(`tarball SHA-256 ${actual} does not match the release gate SHA-256 ${expected}`); console.log(actual)' &&
  npm publish "$GOPPI_RELEASE_TARBALL" --access public --tag "$GOPPI_RELEASE_CHANNEL"
```

## If something fails

Preserve every failure as release evidence instead of rewriting the record as a pass. goppi and
eosa share one version number, so a fix that needs a new goppi version also needs eosa of that
version on PyPI first, both READMEs pairing the two, an eosa commit that pins the new tarball, and
a new green release gate.

- **A mismatch before npm publication.** Stop. Keep the GitHub Release as a draft while correcting
  the source, then create and verify a new tarball. Never reuse verification results for changed
  bytes, and never take `sha256` from a failed run's error message or step summary.
- **Verify release tarball failed.** Nothing was published: a tag that does not match
  `package.json`, a checkout that is not clean, a SHA-256 different from the input or a failed gate
  stage each stop the run before the publish job. If only the `sha256` input was wrong, start a new
  run with the value from `result.json`. Otherwise fix the cause through a pull request; the fix is
  a new candidate that needs its own green release gate.
- **The tag names the wrong commit.** Reject the waiting `npm` deployment so the run cannot be
  approved later. Never force-move a tag.
  - Before npm has the version, keep the version. The `v*` tag ruleset blocks deleting the tag and
    has no bypass list, so the correction needs a recorded maintainer decision. A repository
    administrator then adds a bypass for that correction only (or disables the rule), deletes the
    draft GitHub Release and the remote tag, restores the ruleset as in
    [One-time setup](#one-time-setup), and deletes the local tag. Then repeat the releasing steps
    from step 2 on P:

    ```sh
    gh release delete "$GOPPI_RELEASE_TAG" --yes
    git push origin --delete "refs/tags/$GOPPI_RELEASE_TAG"
    git tag -d "$GOPPI_RELEASE_TAG"
    ```

  - After npm has the version, the tag stays. Release the correction as the next version together
    with eosa, from a commit on the public `main` as described in
    [Where each step runs](#where-each-step-runs).
- **The `npm` deployment was rejected.** The publish job does not run and nothing is published. To
  publish later, start a new run with the same tag and `sha256`; its verify job packs again and
  must reach the same SHA-256.
- **Publish to npm failed.** First check whether npm has the version:
  `npm view "@ntts9990/goppi@${GOPPI_RELEASE_VERSION}" version` prints it if the upload was
  accepted. If it does, continue with the read-back in step 8 and do not re-run.
  - When npm refused the OIDC publication because the trusted publisher settings differ from
    [One-time setup](#one-time-setup), or the registry failed transiently, correct the
    settings if they caused it and use **Re-run failed jobs** on the same run while its `npm-package` artifact
    exists. The publish job runs again from the same artifact and asks for the `npm` approval
    again.
  - When npm was older than 11.5.1, or the publish job found a different SHA-256 or a version that
    does not match the tag, do not re-run: the same Node, artifact and tag fail the same way. Stop,
    treat it as a mismatch before npm publication and fix the source.
- **The version is already on npm.** npm never accepts a second publication of a name and version,
  even after an unpublish. Corrected bytes need a new version, together with eosa.
- **The npm read-back does not match, or the published version is unsafe or unusable.** The GitHub
  Release stays a draft, because it becomes public only in the same command as a matching
  read-back. An npm version cannot be replaced with corrected bytes: deprecate it, restore the
  selected channel to its exact recorded target when it existed, or remove the newly created channel
  when it did not, then prepare a new fixed version together with eosa:

  ```sh
  npm deprecate "@ntts9990/goppi@${GOPPI_RELEASE_VERSION}" "Deprecated after release verification failed; use the replacement named in the release notes."
  if test "$GOPPI_RELEASE_CHANNEL_PREEXISTED" = 1; then
    npm dist-tag add "@ntts9990/goppi@${GOPPI_PREVIOUS_CHANNEL_VERSION}" "$GOPPI_RELEASE_CHANNEL"
  else
    npm dist-tag rm @ntts9990/goppi "$GOPPI_RELEASE_CHANNEL"
  fi
  ```

- **A published GitHub Release is affected.** Mark it clearly and link the replacement. If
  repository immutability prevents changing its draft or asset state, publish a corrective note or
  replacement release; do not force-move the tag, replace the asset, delete evidence or imply the
  original bytes passed.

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
- [GitHub: About rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/about-rulesets)
- [GitHub: Configuring private vulnerability reporting for a repository](https://docs.github.com/en/code-security/how-tos/report-and-fix-vulnerabilities/configure-vulnerability-reporting/configure-for-a-repository)
- [GitHub: Managing releases in a repository](https://docs.github.com/en/repositories/releasing-projects-on-github/managing-releases-in-a-repository)
