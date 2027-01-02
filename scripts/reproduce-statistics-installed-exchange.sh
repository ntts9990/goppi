#!/bin/sh
# Create an installed, synthetic v2 exchange with observed false and missing rows.
# Run with the checkout's .nvmrc Node.js: fnm exec --using=.nvmrc sh scripts/reproduce-statistics-installed-exchange.sh
# The artifact directory it makes under TMPDIR and prints stays for the caller to read and remove.
set -eu

source_ref=${GOPPI_STATISTICS_SOURCE_REF:-c7041d5eb220ea3d797236c66efd76fbd28f2e4c}
source_sha=$(git rev-parse "$source_ref^{commit}")
test "$(node --version)" = "v$(cat .nvmrc)"
store_dir=$(pnpm store path)
artifact_dir=$(mktemp -d "${TMPDIR:-/tmp}/goppi-statistics-exchange.XXXXXX")
artifact_dir=$(cd "$artifact_dir" && pwd -P)
mkdir -p "$artifact_dir/consumer" "$artifact_dir/project" "$artifact_dir/release-pack"
git clone --shared --no-checkout -q "$PWD" "$artifact_dir/source"
git -C "$artifact_dir/source" checkout --detach -q "$source_sha"

(
  cd "$artifact_dir/source"
  # Copy packages from the checkout's store. Hard links would touch files that every checkout shares,
  # and pnpm would add a store of its own to a temporary directory on another file system.
  pnpm install --frozen-lockfile --ignore-scripts --package-import-method copy --store-dir "$store_dir"
  node scripts/pack-release.mjs --pack-destination "$artifact_dir/release-pack" > "$artifact_dir/pack.json" 2> "$artifact_dir/pack.log"
)
pack_name=$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).name' "$artifact_dir/pack.json")
tarball="$artifact_dir/release-pack/$pack_name"
test -f "$tarball"
shasum -a 256 "$tarball" > "$artifact_dir/tarball-sha256.txt"
npm install --prefix "$artifact_dir/consumer" --ignore-scripts --no-audit --no-fund "$tarball"
goppi_bin="$artifact_dir/consumer/node_modules/.bin/goppi"
"$goppi_bin" --version > "$artifact_dir/installed-version.txt"

(
  cd "$artifact_dir/project"
  "$goppi_bin" init --target harness --human > "$artifact_dir/init.txt"
  "$goppi_bin" init example --scenario better --human > "$artifact_dir/example.txt"
  "$goppi_bin" evalset draft --spec .goppi/examples/local/better/evalset-authoring.json --json > "$artifact_dir/draft.json"
  draft_digest=$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1])).data.draft_digest' "$artifact_dir/draft.json")
  approval_path=$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1])).data.approval_spec_path' "$artifact_dir/draft.json")
  node - "$approval_path" <<'NODE'
const fs = require('node:fs')
const path = process.argv[2]
const approval = JSON.parse(fs.readFileSync(path, 'utf8'))
approval.decision = 'approved'
approval.reviewer_id = 'synthetic-statistics-fixture'
approval.decided_at = '2026-12-15T00:00:00Z'
approval.leakage_checklist = {
  no_solution_diffs: true,
  no_hidden_verifier_in_authoring: true,
  split_fixed_before_candidate_results: true,
  private_confirm_separated: true,
}
fs.writeFileSync(path, JSON.stringify(approval))
NODE
  "$goppi_bin" evalset approve --draft "$draft_digest" --spec "$approval_path" --human > "$artifact_dir/approve.txt"
  "$goppi_bin" propose import --spec .goppi/examples/local/better/proposal-import.json --human > "$artifact_dir/proposal.txt"
  node - <<'NODE'
const fs = require('node:fs')
const path = '.goppi/examples/local/better/native-plan-authoring.json'
const plan = JSON.parse(fs.readFileSync(path, 'utf8'))
const before = "outcome:{kind:'binary',value:pass}"
const after = "outcome:identity.case_id.endsWith('-001')?{kind:'indeterminate',reason:'companion_test_indeterminate'}:{kind:'binary',value:pass}"
if (!plan.verifier.argv[1].includes(before)) throw new Error('synthetic verifier changed')
plan.verifier.argv[1] = plan.verifier.argv[1].replace(before, after)
fs.writeFileSync(path, JSON.stringify(plan))
NODE
  # The pinned historical CLI predates the gate declaration. Ask the selected CLI for its usage.
  set --
  if "$goppi_bin" config --help | grep -q -- '--for-self-improvement-gate'; then
    set -- --for-self-improvement-gate
  fi
  "$goppi_bin" config plan seal --spec .goppi/examples/local/better/native-plan-authoring.json "$@" --human > "$artifact_dir/plan.txt"
  "$goppi_bin" cycle --plan synthetic-local-better-proposal-v1-native-plan --run statistics-missing-1 "$@" --json > "$artifact_dir/cycle.json"
  "$goppi_bin" run export-paired --run statistics-missing-1 --output "$artifact_dir/exchange" --exchange-format v2 --assignment-salt-output "$artifact_dir/private-salt" --json > "$artifact_dir/export.json"
  "$goppi_bin" run verify-paired --input "$artifact_dir/exchange" --json > "$artifact_dir/verify.json"
)

GOPPI_STATISTICS_SOURCE_SHA="$source_sha" GOPPI_STATISTICS_TARBALL="$tarball" node - "$artifact_dir" <<'NODE'
const fs = require('node:fs')
const path = require('node:path')
const root = process.argv[2]
const cycle = JSON.parse(fs.readFileSync(path.join(root, 'cycle.json')))
const verified = JSON.parse(fs.readFileSync(path.join(root, 'verify.json')))
const rows = fs.readFileSync(path.join(root, 'exchange/paired/rows.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
const observedFalse = rows.filter(row => row.result.status === 'observed' && row.result.value_kind === 'binary' && row.result.scored_value === false).length
const missing = rows.filter(row => row.result.status === 'missing')
if (cycle.data.classification !== 'incomplete' || cycle.human_review !== 'required') throw new Error('cycle state changed')
if (verified.data.status !== 'valid' || verified.data.format !== 'v2' || verified.human_review !== 'required') throw new Error('verification changed')
if (rows.length !== 72 || observedFalse !== 35 || missing.length !== 2 || missing.some(row => row.stage !== 'held_out' || row.case_id !== 'synthetic-arithmetic-001' || row.result.reason !== 'verifier_infra')) throw new Error('expected rows changed')
console.log(JSON.stringify({ artifact_dir: root, source_sha: process.env.GOPPI_STATISTICS_SOURCE_SHA, tarball: process.env.GOPPI_STATISTICS_TARBALL, rows: rows.length, observed_false: observedFalse, missing: missing.length, cycle: cycle.data.classification, verify: verified.data.status }))
NODE
