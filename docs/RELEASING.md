# Release process

Goppi releases are manual. The repository CI verifies source but does not publish npm packages,
create tags or create GitHub Releases. The manual `.github/workflows/release.yml` workflow can
publish one verified tarball with npm trusted publishing after approval in the `npm` environment;
see [the last section](#publish-with-the-release-workflow). The local process below records a source commit and the
SHA-256 of one tested tarball. Those records identify the tested bytes; they are not an npm
provenance attestation, a signature or independent proof of the publisher.

The current checkout proposes `0.0.2` as an unpublished source candidate. Its version string does
not authorize a tag push, npm publication, a GitHub Release or use of the `latest` channel. Those
external actions require explicit release authority. This guide does not change repository
visibility or security settings.

## 1. Freeze the candidate

Use a clean checkout of the reviewed commit. The manifest, changelog, support matrix, quickstart,
native evaluation guide and security policy must agree on the intended version before packaging.
The changelog's `0.0.2` entry remains marked candidate until the final same-byte release decision.
Set its actual release date only in an authorized final notes commit, then repeat verification on
that changed commit before packaging.

Use Node `26.14.0` from `.nvmrc` and pnpm `9.15.9`, then record the output of these commands in the
release evidence:

```sh
fnm use
git status --short
git rev-parse HEAD
pnpm --version
pnpm exec node --version
npm dist-tag ls @ntts9990/goppi
```

`git status --short` must be empty. Prerelease versions use the npm `next` channel. A stable version
may use `latest` only after separate stable-release authority. Record whether the selected channel
already exists and its exact target; do not infer either value later from memory.

Set release-local variables from the reviewed checkout:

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

For a stable release only, set `GOPPI_STABLE_LATEST_AUTHORIZED=1` after the separate authorization
and before running this block. Never set it to make an alpha or other prerelease use `latest`.

## 2. Verify the checkout

Install exactly the locked dependencies and run the complete local release-candidate gate without
acceptance selectors:

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm run quality:acceptance
```

Record the command, exit status, test counts and skipped checks. A manual GitHub acceptance run may
add Linux evidence after the commit reaches the default branch, but it does not replace this local
gate and does not retain a release artifact.

A commit is a public release candidate only when [the release gate](release/RELEASE_GATE.md) is
green for it (maintainer decision (2026-12-09)). Keep its `result.json` with the release evidence
and record where it is; its `package.sha256` names the only bytes that may be published
(maintainer decision (2026-12-10)). Take the publication SHA-256 only from that `package.sha256`,
never from the error message or step summary of a failed run. The gate checks the candidate; it
does not replace the same-byte tarball steps below. The command below refuses a result without a
SHA-256, and every later comparison refuses an empty value, so a failed step cannot pass as a match:

```sh
GOPPI_RELEASE_GATE_RESULT=/absolute/path/to/merged/result.json
GOPPI_RELEASE_GATE_SHA256="$(node -p 'const sha256 = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).package?.sha256; if (!/^[0-9a-f]{64}$/.test(sha256 ?? "")) throw new Error(`${process.argv[1]} has no package.sha256`); sha256' "$GOPPI_RELEASE_GATE_RESULT")"
export GOPPI_RELEASE_GATE_RESULT GOPPI_RELEASE_GATE_SHA256
```

## 3. Retain and verify one tarball

The evidence directory must not already exist. Pack the clean checkout once with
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
`report.md`, the tarball, its SHA-256, the release gate's `result.json`, the source commit and all
fresh results together. Do not pack again and substitute different bytes.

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

## 4. Publish only after release authority

Stop here unless the version change and external publication are explicitly authorized. A public
npm release also requires a private security-reporting route usable without repository write access.
[The security policy](../SECURITY.md) names GitHub private vulnerability reporting and is included
in the package; both READMEs link to that packaged policy. Enable private vulnerability reporting
on the public repository and verify the form from a non-collaborator account; maintainer access
alone does not establish outside-user access. Verify the policy's presence in the retained tarball.
A public Issue requesting a contact is not a private reporting route.

Before any external action, also confirm the companion release order. goppi and eosa share one
version number, and goppi's READMEs and the pinned common evidence schema attribution link to
`github.com/ntts9990/eosa`, so eosa goes first:

- Rename the underwrite repository to `ntts9990/eosa` before any goppi publication: until the
  rename, the eosa links in goppi's READMEs, notices and schema attribution do not resolve. Then
  publish PyPI `eosa` and `eosa-core` 0.0.2, and only then publish the goppi public snapshot and npm
  `@ntts9990/goppi` 0.0.2.

Create the public repository only from the final integration commit, in this order. A rehearsal
repository only practices these steps; its commits are never a source of the public repository.

1. Confirm the companion tool's final name, rename its repository and publish it first, as above.
2. Rebuild the snapshot from the final integration commit with `node scripts/public-snapshot.mjs
   build --commit <commit> --manifest <snapshot manifest> --out <dir>`. It must report zero
   findings. Record the commit SHA and the printed `tree_digest`.
3. Make the public repository's first commit from that tree before installing anything in it:
   `git init`, `git add --all --force`, and one commit. Use `--force` because the tree's
   `.gitignore` ignores `.goppi/`, while the tree contains tracked test fixtures below such
   directories, and a plain `git add` leaves them out. Then run `node scripts/public-snapshot.mjs
   check-commit` with the same `--commit` and `--manifest` and with `--tree <dir>`. It must report
   zero findings: it requires one root commit whose paths, modes and file contents equal the
   snapshot plan. Its `files` and `tree_digest` must equal the recorded build. Push only that
   commit. Once its first CI run has reported them, protect `main` with a branch ruleset that
   requires the status checks `Quality / Linux`, `Full / Linux` and `Packed runtime / macOS`
   (maintainer decision (2026-12-09)), so a pull request merges only after the Linux quick and
   full gates and the macOS packed-runtime check passed on its head.
4. Build the package from that public commit and check it. Export the
   [five-file bundle](OPERATOR_ANSWER_EXCHANGE_PROFILE.md) with `goppi evalset export-assessment`,
   verify it with `goppi evalset verify-assessment-exchange`, and confirm that the companion tool
   reads the same result.

After final review and any main retargeting or release-note edits, freeze the resulting commit and
one tested tarball. Record a final release decision for that exact commit, tarball SHA-256, npm
channel, verified security route, and each intended external action (tag push, GitHub Release,
npm publication). Earlier approvals to test or prepare a draft PR do not authorize these writes.
The publication and rollback commands below mutate external services and are intentionally not part
of documentation-change verification.

Create an annotated tag for the recorded commit and include the tarball SHA-256 and verification
summary in its message. Push that exact tag. Create the GitHub Release as a draft first so its tag
and attached bytes can be checked before either release surface is announced:

```sh
git tag --annotate "$GOPPI_RELEASE_TAG" "$GOPPI_RELEASE_COMMIT"
git push origin "refs/tags/$GOPPI_RELEASE_TAG"
if test "$GOPPI_RELEASE_PRERELEASE" = 1; then
  gh release create "$GOPPI_RELEASE_TAG" "$GOPPI_RELEASE_TARBALL" --draft --prerelease --latest=false --verify-tag --notes-from-tag
else
  gh release create "$GOPPI_RELEASE_TAG" "$GOPPI_RELEASE_TARBALL" --draft --verify-tag --notes-from-tag
fi
```

Download the draft asset through GitHub and require its SHA-256 to match the retained candidate:

```sh
GOPPI_GH_READBACK_DIR="$(mktemp -d)"
gh release download "$GOPPI_RELEASE_TAG" --pattern "$GOPPI_RELEASE_PACKAGE" --dir "$GOPPI_GH_READBACK_DIR"
GOPPI_READBACK_TARBALL="$GOPPI_GH_READBACK_DIR/$GOPPI_RELEASE_PACKAGE"
export GOPPI_READBACK_TARBALL
node --input-type=module -e 'import { createHash } from "node:crypto"; import { readFile } from "node:fs/promises"; const digest = (bytes) => createHash("sha256").update(bytes).digest("hex"); const expected = digest(await readFile(process.env.GOPPI_RELEASE_TARBALL)); const actual = digest(await readFile(process.env.GOPPI_READBACK_TARBALL)); if (actual !== expected) throw new Error(`read-back SHA-256 mismatch: ${actual} != ${expected}`); console.log(actual)'
```

Then publish the same local tarball to the selected npm channel, only while its SHA-256 is still the
release gate's. The check and `npm publish` are one `&&` command: the check throws when
`GOPPI_RELEASE_GATE_SHA256` is empty or differs, and `npm publish` then never runs, even in a shell
without `set -e`:

```sh
node --input-type=module -e 'import { createHash } from "node:crypto"; import { readFile } from "node:fs/promises"; const expected = process.env.GOPPI_RELEASE_GATE_SHA256 ?? ""; if (!/^[0-9a-f]{64}$/.test(expected)) throw new Error("GOPPI_RELEASE_GATE_SHA256 is empty or not a SHA-256"); const actual = createHash("sha256").update(await readFile(process.env.GOPPI_RELEASE_TARBALL)).digest("hex"); if (actual !== expected) throw new Error(`tarball SHA-256 ${actual} does not match the release gate SHA-256 ${expected}`); console.log(actual)' &&
  npm publish "$GOPPI_RELEASE_TARBALL" --access public --tag "$GOPPI_RELEASE_CHANNEL"
```

Read the registry tarball URL back, download those bytes and require another exact SHA-256 match.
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

Matching read-back hashes establish only that the uploaded and retained bytes are equal. These
commands do not create npm provenance because they run locally. Do not describe the package as
provenance-attested unless a separate, verified trusted-publishing workflow exists and produced
that exact release.

## 5. Verify the published surfaces

Read back registry metadata, install the exact version in a new temporary consumer and confirm the
installed CLI reports the intended version:

```sh
npm view "@ntts9990/goppi@${GOPPI_RELEASE_VERSION}" version dist.tarball --json
GOPPI_RELEASE_SMOKE_DIR="$(mktemp -d)"
export GOPPI_RELEASE_SMOKE_DIR
(cd "$GOPPI_RELEASE_SMOKE_DIR" && npm init --yes)
(cd "$GOPPI_RELEASE_SMOKE_DIR" && npm install --ignore-scripts --no-audit --no-fund "@ntts9990/goppi@${GOPPI_RELEASE_VERSION}")
"$GOPPI_RELEASE_SMOKE_DIR/node_modules/.bin/goppi" --version
```

Check that the GitHub Release tag resolves to `GOPPI_RELEASE_COMMIT`, its asset hash matches the
retained tarball and the release notes state the same version, commit, verification scope and known
limitations. Preserve failures as release evidence instead of rewriting the record as a pass.

## 6. Stop or roll back

Before npm publication, stop on any mismatch. Keep the GitHub Release as a draft while correcting
the source, then create and verify a new tarball. Never reuse verification results for changed
bytes.

An npm version cannot be replaced with corrected bytes. If a published version is unsafe or
unusable, deprecate it, restore the selected channel to its exact recorded target when it existed,
or remove the newly created channel when it did not. Then prepare a new fixed version:

```sh
npm deprecate "@ntts9990/goppi@${GOPPI_RELEASE_VERSION}" "Deprecated after release verification failed; use the replacement named in the release notes."
if test "$GOPPI_RELEASE_CHANNEL_PREEXISTED" = 1; then
  npm dist-tag add "@ntts9990/goppi@${GOPPI_PREVIOUS_CHANNEL_VERSION}" "$GOPPI_RELEASE_CHANNEL"
else
  npm dist-tag rm @ntts9990/goppi "$GOPPI_RELEASE_CHANNEL"
fi
```

Mark the affected GitHub Release clearly and link the replacement. If repository immutability
prevents changing its draft or asset state, publish a corrective note or replacement release; do
not force-move the tag, replace the asset, delete evidence or imply the original bytes passed.

## Publish with the release workflow

The public repository's `.github/workflows/release.yml` is the provenance-producing alternative to
the local `npm publish` in step 4. It runs only when started by hand with an existing `v<version>` tag
and `sha256`, the `package.sha256` of the release gate's merged `result.json` for that commit. Its
first job checks that the tag matches `package.json`, packs one tarball from the clean checkout
with `scripts/pack-release.mjs` and fails unless its SHA-256 equals `sha256`, then runs
`quality:acceptance`, checks the tarball as an installed package and records its SHA-256. The second job waits for
approval in the `npm` environment, requires npm 11.5.1 or newer, checks the same SHA-256, reads
the version from the tarball's own `package.json` and runs `npm publish --access public` with a
short-lived OIDC credential. npm attaches provenance automatically; no npm token is stored in the
repository. Take `sha256` only from the merged `result.json`'s `package.sha256`, never from the
error message or step summary of a failed run, and the `npm` environment's approver compares the
run's `sha256` input with that `result.json` before approving (maintainer decision (2026-12-10)).

Before the first run, register `release.yml` as the package's trusted publisher on npmjs.com, add
required reviewers to the `npm` environment, protect `v*` tags with a ruleset that blocks updates
and deletion, and keep the same release authority, tag and read-back checks described above.
A dispatched run is an external publication, not verification.
