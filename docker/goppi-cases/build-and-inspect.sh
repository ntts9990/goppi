#!/bin/sh
# Builds the three case images from a frozen source clone and refuses to publish a
# digest unless the separation the pilot depends on actually holds in the built images:
# no `.git` anywhere, no pinned test or support file inside the runner image, and every
# case installed against the lockfile and package.json it was staged with.
#
# The `.git` claim is made twice. The base image's build scans `/cases` and `/groups` in
# full, dependency installs included, and fails the build on a hit. The listing check below
# then re-reads both trees inside each derived image, skipping only the installs the base
# image already scanned.
#
# Cases may come from more than one lockfile group. The script stages one group directory
# per distinct lockfile, the image installs each group once, and each case is linked at
# its own group; see docker/goppi-cases/Dockerfile.
#
# Usage: build-and-inspect.sh <manifest.json> <source-repo> [tag-prefix]
#
# Manifest shape (`support_files` is optional):
#   { "cases": [ { "case_id": "git-0fa59d61aaaa",
#                  "commit": "<head sha>",
#                  "parent_tree": "<parent tree sha>",
#                  "pinned_tests": [ { "path": "tests/x.test.ts" } ],
#                  "support_files": [ { "path": "tests/x-helper.ts" } ] } ] }
#
# Support files are the non-test files under `tests/` that a pinned test imports. They
# are staged, removed and inspected exactly like a pinned test: head bytes in the
# verifier image, absent from the runner image under both locations.
set -eu

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
manifest_arg=${1:?usage: build-and-inspect.sh <manifest.json> <source-repo> [tag-prefix]}
source_arg=${2:?usage: build-and-inspect.sh <manifest.json> <source-repo> [tag-prefix]}
tag_prefix=${3:-goppi-cases}

manifest=$(CDPATH= cd -- "$(dirname -- "$manifest_arg")" && pwd -P)/$(basename -- "$manifest_arg")
source_repo=$(CDPATH= cd -- "$source_arg" && pwd -P)
tab=$(printf '\t')

fail() {
  echo "$1" >&2
  exit 1
}

# Validate every manifest entry and its commit's first-parent tree before creating
# a context or extracting any archive. The output is a bounded, shell-safe TSV.
preflight=$script_dir/manifest-preflight.cjs
[ -f "$preflight" ] || fail "manifest-preflight.cjs is missing beside this script."
cases_tsv=$(node "$preflight" "$manifest" "$source_repo") \
  || fail "The case manifest failed preflight; refusing to stage or build."

# GOPPI_CASES_STAGE_ONLY names a directory to stage the build context into, and stops the
# script before the first `docker build`. It exists so the staging half of this script can
# be exercised without a Docker daemon; it builds no image, so it can print no digest. The
# directory must not already exist, so a stage never writes over anything.
stage_only=${GOPPI_CASES_STAGE_ONLY:-}
if [ -n "$stage_only" ]; then
  mkdir "$stage_only" || fail "GOPPI_CASES_STAGE_ONLY must name a directory that does not exist yet."
  context=$(CDPATH= cd -- "$stage_only" && pwd -P)
else
  context=$(mktemp -d)
  trap 'rm -rf "$context"' EXIT
fi
mkdir -p "$context/cases" "$context/groups"

# One implementation of the grouping rules, shared by the host staging below, the image
# build and the in-image assertion, so none of the three can drift from the others.
group_key=$script_dir/group-key.cjs
[ -f "$group_key" ] || fail "group-key.cjs is missing beside this script; refusing to build."
cp "$group_key" "$context/group-key.cjs"

# The last support column stays empty when no support files are listed.
printf '%s\n' "$cases_tsv" > "$context/cases.tsv"

# Stage each case: the parent tree as working material, the head bytes of the pinned
# tests and their support files as the fixed measurement. `git archive` never emits a
# `.git` directory.
while IFS="$tab" read -r case_id commit parent_tree pinned support; do
  case_dir="$context/cases/$case_id"
  mkdir -p "$case_dir/parent" "$case_dir/verifier-tests"
  git -C "$source_repo" archive --format=tar "$parent_tree" | tar -x -C "$case_dir/parent"
  for test_path in $pinned $support; do
    mkdir -p "$case_dir/verifier-tests/$(dirname "$test_path")"
    git -C "$source_repo" show "$commit:$test_path" > "$case_dir/verifier-tests/$test_path"
  done
done < "$context/cases.tsv"

# The image installs one dependency tree per lockfile group, so cases no longer have to
# share a single lockfile. A group covers what determines the installed tree and nothing
# else: the lockfile bytes plus the manifest fields pnpm resolves against. Cases that
# differ only in `engines` or `pnpm.executionEnv` therefore share one install, while a
# difference in dependencies, overrides or `packageManager` opens a new group. The group
# directory is named by that key and its manifest is synthesised from the determining
# fields alone, so no member's incidental fields govern the group. See group-key.cjs.
: > "$context/group-map.tsv"
while IFS="$tab" read -r case_id commit parent_tree pinned support; do
  group=$(node "$group_key" stage "$case_id" "$context/cases/$case_id/parent" "$context/groups") \
    || fail "Case $case_id could not be placed in a lockfile group; the reason is above."
  [ -n "$group" ] || fail "Case $case_id produced an empty lockfile group key."
  printf '%s\t%s\n' "$group" "$case_id" >> "$context/group-map.tsv"
done < "$context/cases.tsv"

# Written before anything is built, so the record of what governs each group survives a
# later refusal. It names no image and prints no digest.
node "$group_key" report "$context/groups" "$context/group-map.tsv" > "$context/groups.json" \
  || fail "Could not record the lockfile groups; refusing to build."

# Assigned rather than piped into `grep -q`, so a find that cannot run fails the build
# instead of reading as an empty result.
context_git=$(find "$context" -name .git -print) \
  || fail "Could not scan the build context for .git directories; refusing to build."
[ -z "$context_git" ] \
  || fail "A .git directory reached the build context; refusing to build."

# The runner image must lose the pinned path from `parent/` as well as from
# `verifier-tests/`, so collect every `<case_id>/parent/<pinned path>` to delete. Support
# files are measurement material too, so they are deleted from `parent/` on the same list.
pinned_parent_paths=""
while IFS="$tab" read -r case_id commit parent_tree pinned support; do
  for test_path in $pinned $support; do
    pinned_parent_paths="$pinned_parent_paths $case_id/parent/$test_path"
  done
done < "$context/cases.tsv"

if [ -n "$stage_only" ]; then
  echo "Staged the build context at $context. No image was built, so no digest exists." >&2
  exit 0
fi

docker build --pull --tag "$tag_prefix-base" -f "$script_dir/Dockerfile" "$context" >/dev/null
docker build --build-arg "CASES_BASE=$tag_prefix-base" \
  --tag "$tag_prefix-verifier" -f "$script_dir/verifier.Dockerfile" "$script_dir" >/dev/null
docker build --build-arg "CASES_BASE=$tag_prefix-base" \
  --build-arg "PINNED_PATHS=$pinned_parent_paths" \
  --tag "$tag_prefix-runner" -f "$script_dir/runner.Dockerfile" "$script_dir" >/dev/null

# Listing runs inside each image, so it reports what was actually baked in. Both trees the
# images carry are walked: case material under /cases and the per-group installs under
# /groups, so the .git assertion below covers everything the image holds.
list_image_paths() {
  docker run --rm --network none --entrypoint /usr/local/bin/node "$1" -e '
const fs = require("node:fs")
const stack = ["/cases", "/groups"]
while (stack.length > 0) {
  const directory = stack.pop()
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === "node_modules") continue
    const full = directory + "/" + entry.name
    process.stdout.write(full + "\n")
    if (entry.isDirectory()) stack.push(full)
  }
}
'
}

verifier_paths=$(list_image_paths "$tag_prefix-verifier") \
  || fail "Could not list the contents of the verifier image; refusing to build."
runner_paths=$(list_image_paths "$tag_prefix-runner") \
  || fail "Could not list the contents of the runner image; refusing to build."
[ -n "$verifier_paths" ] || fail "The verifier image listed no paths; refusing to build."
[ -n "$runner_paths" ] || fail "The runner image listed no paths; refusing to build."

if printf '%s\n' "$verifier_paths" | grep -q '/\.git$'; then
  fail "The verifier image contains a .git directory."
fi
if printf '%s\n' "$runner_paths" | grep -q '/\.git$'; then
  fail "The runner image contains a .git directory."
fi

# The runner must not hold the pinned path or a support file in either location, and the
# verifier must still hold the head bytes it measures against.
while IFS="$tab" read -r case_id commit parent_tree pinned support; do
  for test_path in $pinned $support; do
    for location in verifier-tests parent; do
      # -Fxq: the listing line must equal the whole path, so no regex metacharacter in a
      # test path can widen or narrow the match.
      if printf '%s\n' "$runner_paths" | grep -Fxq "/cases/$case_id/$location/$test_path"; then
        fail "The runner image exposes measurement file $location/$test_path for case $case_id."
      fi
    done
    if ! printf '%s\n' "$verifier_paths" \
      | grep -Fxq "/cases/$case_id/verifier-tests/$test_path"; then
      fail "The verifier image is missing measurement file $test_path for case $case_id."
    fi
  done
done < "$context/cases.tsv"

# Both images must run the candidate's answer against the same dependency contract, so
# each case's package.json has to be byte-identical in the verifier and runner images.
case_package_digest() {
  docker run --rm --network none --entrypoint /usr/local/bin/node "$1" -e '
const fs = require("node:fs")
const crypto = require("node:crypto")
const bytes = fs.readFileSync(process.argv[1])
process.stdout.write(crypto.createHash("sha256").update(bytes).digest("hex"))
' "/cases/$2/parent/package.json"
}

while IFS="$tab" read -r case_id commit parent_tree pinned support; do
  verifier_package=$(case_package_digest "$tag_prefix-verifier" "$case_id") \
    || fail "Could not read package.json for case $case_id from the verifier image."
  runner_package=$(case_package_digest "$tag_prefix-runner" "$case_id") \
    || fail "Could not read package.json for case $case_id from the runner image."
  [ -n "$verifier_package" ] \
    || fail "The verifier image published no package.json digest for case $case_id."
  [ "$verifier_package" = "$runner_package" ] \
    || fail "Case $case_id has a different package.json in the verifier and runner images."
done < "$context/cases.tsv"

# Every case must be installed against the tree its own bytes determine. This runs inside
# the built image and follows the case's own `node_modules` link, so it measures what the
# image actually resolves rather than what the context held: the group it reaches must be
# the one the case's staged lockfile and determining manifest fields hash to. The rules
# come from the same file the staging and the image build used, read from disk here because
# the derived images do not carry it.
# The program is fed to node on stdin rather than interpolated into a shell string, so
# nothing in it is expanded on the way, and `-` is passed explicitly so the image's own CMD
# cannot become node's arguments.
assert_case_installs() {
  { cat "$group_key"; echo "verifyCaseInstalls('/cases')"; } \
    | docker run --rm --interactive --network none --entrypoint /usr/local/bin/node "$1" -
}

assert_case_installs "$tag_prefix-verifier" \
  || fail "The verifier image does not install every case against its own lockfile group."
assert_case_installs "$tag_prefix-runner" \
  || fail "The runner image does not install every case against its own lockfile group."

# Writes the digest to stdout and returns non-zero on any failure. `fail` cannot be used
# here: this runs in a command substitution, where exit ends only the subshell. The
# caller must therefore check the status and exit itself.
repo_digest() {
  digest=$(docker image inspect "$1" --format '{{range .RepoDigests}}{{println .}}{{end}}' \
    | sed -n '1p') || return 1
  if [ -z "$digest" ]; then
    echo "Docker published no RepoDigest for $1; use an image store that records them." >&2
    return 1
  fi
  docker image inspect "$digest" >/dev/null || return 1
  printf '%s' "$digest"
}

# Assigned first, so a failing lookup stops the script instead of printing an empty
# digest with exit 0.
verifier_digest=$(repo_digest "$tag_prefix-verifier") || exit 1
runner_digest=$(repo_digest "$tag_prefix-runner") || exit 1
[ -n "$verifier_digest" ] || fail "The verifier image produced an empty RepoDigest."
[ -n "$runner_digest" ] || fail "The runner image produced an empty RepoDigest."

# Held before the digests are printed, so an unreadable or empty record refuses instead of
# printing a malformed line.
groups_record=$(cat "$context/groups.json") \
  || fail "Could not read the lockfile group record; refusing to print digests."
[ -n "$groups_record" ] \
  || fail "The build recorded no lockfile groups; refusing to print digests."

# Digests are printed only after every separation check above has passed. `groups` records
# which synthesised manifest governed each group's install and which cases it served.
printf '{"verifier_image_repo_digest":"%s","runner_image_repo_digest":"%s","groups":%s}\n' \
  "$verifier_digest" "$runner_digest" "$groups_record"
