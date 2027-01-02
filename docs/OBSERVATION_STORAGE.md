# Private observation storage

Product baseline discovery stores the final answer, runner/verifier receipts and
verifier outcome as content-addressed private objects. A per-observation completion
manifest binds case, attempt, repeat, evalset, input and verifier digests. Objects
publish before the manifest using the existing no-replace private writer. Reads
validate references and content digests; missing referenced objects fail closed.
A settled answer checkpoint is durable before verifier dispatch, so verifier failure
does not erase an already captured answer. The checkpoint is not a successful
verification or permission to retry. The final manifest reuses the same answer object.

The manifest store validates content consistency. It does not independently
authenticate arbitrary receipts passed to its internal API. Baseline execution
and its authenticated result supply the producer context. A digest alone does not
establish truthful provenance, human approval or correct goldens.

| Location | Role |
| --- | --- |
| `.goppi/baseline-discoveries/<alias>/` | Authenticated preparation, one-use grant consumption and result |
| `.goppi/observations/private/pending-baseline/` | Settled answer checkpoints written before verifier dispatch; not completed verdicts |
| `.goppi/observations/private/baseline/` | Immutable observation completion manifests |
| `.goppi/observations/private/objects/sha256/` | Private content-addressed payloads |
| `.goppi/imported-observations/private/` | Read-only imported observation archives, excluded from live execution |

`audit_private` retains the final answer. `verdict_only` keeps its digest without
its body and cannot support answer replay or regrading. The internal store also
supports bounded `full_trace_private`, but the initial product baseline runner
does not capture that profile and refuses it rather than silently dropping traces.
These are private storage policies, not a guarantee that arbitrary model output
contains no sensitive information. Do not upload archives without checking their
contents and the source data's sharing permissions.

## Archive and restore selected baseline evidence

Run in the original project after a product baseline result has been written:

```sh
goppi run archive --run baseline-one --output /absolute/new-observation-archive --json
```

The output directory must not exist, its parent must exist, and it must be outside
the source project. The command verifies the baseline result and its observation
references, then copies only the selected immutable observation closure. An error
can leave an incomplete output directory; do not treat it as a completed archive.
The returned `archive_id` identifies the completion manifest.

In a destination project, import using the returned digest:

```sh
goppi run restore --archive-root /absolute/new-observation-archive --archive sha256:<64-hex-digest> --json
```

The destination and archive must be distinct, non-nested roots. Restore verifies
the closure and writes only the imported observation namespace. Repeating the
same restore accepts identical bytes and rejects conflicting content. It does not
create live baseline results, integrity keys, grants, executable workspaces or
permission to dispatch a new attempt. Imported authenticity is explicitly
`content_digest_only`.

This is an observation archive, **not a whole-project backup**. Legacy project
authentication, original workspace paths, evaluation assets and execution state
still require the preservation rules in [the operations runbook](OPERATIONS_RUNBOOK.md).
Existing `.goppi/workspaces` and real projects under `qa-evidence/` must not be
deleted as if they were disposable caches. No legacy migration or SQLite catalog
is implied by this command.

## Portable data identity and local execution authority

New `goppi init` projects receive an immutable random data ID in
`.goppi/identity/data.json`. The existing config's human-readable project ID and
its bytes are unchanged. Re-running init on a legacy project does not enroll it.

```sh
goppi config identity show --json
goppi config identity enroll --json
goppi config identity activate --json
```

`show` never creates state. `enroll` explicitly adds a data identity to an
initialized project, without replacing integrity keys or invalidating legacy
grants. `activate` explicitly creates a separate workspace authority key, UUID
and epoch. It requires a clean execution destination: existing runs, attempts,
intents, pending observations, or an incomplete bounded audit cause refusal.
Quiesce other writers before activation. A required marker and execution-side
checks fail closed if activation overlaps a new execution. Partial authority
state is not silently treated as legacy authority.

Authority binds the canonical workspace path and data identity. Both baseline
preparation and native paired execution bind it when present; moving a directory
with its authority intact fails verification at its new path. Activation is not
an evaluation approval or spending grant. Docker execution in an activated workspace
is explicitly refused until that backend has authority integration; legacy Docker
projects without activation keep their existing path. Ordinary whole-directory copies carrying
all secrets are not a global cross-host fencing mechanism. The original
`.goppi/local-integrity` key and old authenticated records retain their roles.

Newly prepared Pi snapshots in data-enrolled projects also produce additive
metadata under `.goppi/identity/logical-profiles/` and
`.goppi/identity/logical-profile-bindings/`. Logical identity includes the full
snapshot source closure, ordered entrypoints, model settings and control digests,
using relative names. Each logical profile is stored once by digest. Existing
launch identities and old plan/result serialization remain unchanged. Logical
equality establishes matching content/configuration, not equivalent hosts or
permission to execute. These sidecars are not execution authority.

## Identity archives and explicit adoption

The original `run archive` and `run restore` retain the
`goppi.portable_observation_archive.v1` wire contract. Choose the identity-bearing
wrapper when the current source data identity must travel
with the selected observation closure:

```sh
goppi run archive-identity --run baseline-one --output /absolute/new-archive --json
goppi run restore-identity --archive-root /absolute/new-archive --archive sha256:IDENTITY_ARCHIVE_ID --json
```

The source must already have a data identity; use explicit `config identity enroll`
for a legacy project. The archive includes no integrity key, workspace authority,
grant, live alias, attempt directory, or workspace. The
`goppi.identity_observation_archive.v2` wrapper binds the data identity and the complete
portable observation archive. Restore writes only imported
evidence and source-identity provenance, so it remains read-only and cannot execute.

To give a fresh destination the source data ID and a new local execution authority,
run this **before init**, from an otherwise empty destination directory:

```sh
goppi config identity adopt --archive-root /absolute/new-archive --archive sha256:IDENTITY_ARCHIVE_ID --json
```

An exact prior read-only restore of that archive is allowed. Init-first destinations,
unrelated files or directories, conflicting adoption intents, unsafe paths and
execution state are refused. Adoption verifies the source closure before writing,
reserves one project-wide intent, imports evidence, preserves the source data ID,
creates a fresh destination-bound authority, and publishes completion last. An
interrupted attempt can resume only from matching prefixes; it does not overwrite
an unrelated identity or import old grants. After adoption, create the intended
harness and run `goppi init --target harness`; init keeps the adopted data ID.

Old evidence remains content-verified imported evidence. It is not re-signed or
authenticated under the new authority. Adoption does not approve an evalset,
authorize model spending, or recreate a runnable old project. This selected
observation archive still is not a whole-project or terminal-run backup.

## Sealed terminal-run evidence

For a sealed native or Docker cycle, preserve its complete internal evidence closure
with an explicit quiescence declaration:

```sh
goppi run archive-terminal --run old-run --output /absolute/new-terminal-archive --writers-quiesced --json
goppi run restore-terminal --archive-root /absolute/new-terminal-archive --closure sha256:CLOSURE_ID --json
goppi run show-terminal --closure sha256:CLOSURE_ID --json
goppi run export-terminal --closure sha256:CLOSURE_ID --output /absolute/new-copy --json
```

Stop other writers before declaring quiescence. The exporter also performs bounded
attempt and recovery-journal checks, rejects active/unknown or incomplete cleanup,
verifies the selected run's referenced records, and checks source stability before
publishing its manifest. This is not a global filesystem transaction. Paused runs
require an authenticated fixed execution scope; an arbitrary unfinished run is not
a terminal archive source.

The closure preserves raw record, evaluation and snapshot bytes. Source run/stage
authentication remains distinct from Docker journal content/project-scope binding.
Keys, live grants, intents and executable alias installation are excluded. External
runtime binaries, container images and provider state retain provenance digests;
the archive does not recreate an execution environment. Keep source integrity and
authority secrets under a separate private backup policy when future source-context
verification is needed.

A closure is private material. It holds the approved evaluation set byte for byte, and
so the split salt itself; both harness snapshots; and the run's raw execution records,
which for a run evaluated through `held_out` include its confirm-case scoring results
and measurement receipts. Keep it with `.goppi` private material and never in shared or
synced folders. `archive-terminal` and `export-terminal` say so in their result:
`private_contents` lists `harness_snapshots`, `raw_execution_records` and `split_salt`,
`handling` is `keep_with_private_material_never_shared_or_synced`, and `--human` prints
the same as a `Private:` line. The stored manifest, closure identity and digests are
unchanged by these result fields. A closure holds no answer text: attempt records enter
only through an allowlist, and process receipts and run results keep an output's digest
and length, not the output. The same holds for the other private copies of the salt,
such as `.goppi/evalset/` and its backups: an approval or export result that reports no
`split_salt_guessable` limitation means the published digest does not reveal the salt,
not that private material holding it may be shared.

Restore writes only `.goppi/imported-terminal-runs/`. Its summary excludes raw answers
and states that original authentication was checked at export, not reauthenticated
at the destination. It can be inspected and re-exported after the source is removed;
re-export preserves the same closure identity and does not refresh its trust claims.
No restored alias becomes runnable. This backs up the selected sealed run's evidence,
not unrelated project files or every run in the project.

## Export for other AI agents and analysis tools

```sh
goppi run export-baseline --run baseline-one --output /absolute/new-baseline-exchange --json
```

The current consumer-neutral bundle has `manifest.json`, `export.json`, `scope.json`,
`rows.jsonl`, and `schema.json`. The output directory uses mode `0700`, files use
`0600`, and the manifest is written last. It has one row per approved explore case,
including missing results, with explicit baseline arm and repeat index 0. The scope
records case IDs, family, source kind, verifier metadata and digests; these labels may
be sensitive. It excludes instructions, source references, reviewer details, private
truth, and confirm metadata. These producer-bound labels do not independently prove
provenance, approval of the export, or population representativeness.

Rows include source-material identities and versioned Pi or Claude usage provenance.
Unknown values remain null; CLI estimates do not become verified provider bills.
Answer bodies are omitted by default. Add `--include-answers` only when private answer
sharing is intended. A digest-only observation cannot supply its answer, so an explicit
answer request is refused for that observation. Cases with no captured observation
remain explicitly missing, never invented. Inspect source and unit labels before
comparing costs. The output path must be a fresh absolute directory outside the source
project.

The command result is `output`, `rows`, the written `manifest`, and beside it
`split_salt`: where the approved evaluation set's split salt came from and its
limitations, as `evalset approve` reports them. `manifest` stays the exchange file's
own object; `scope.json` carries only the `split_policy_digest`.

Use an archive when preserving private observation objects for local recovery;
use this exchange when consuming a versioned row/schema contract. Neither operation
starts model calls or replaces the original execution records.

The command selects this current representation automatically. It can export admitted
historical or current authenticated source records only when their required approved
source evidence remains available and valid. Missing, corrupt, or mismatched approval
evidence is refused without falling back to a weaker export. Each reader accepts only
the exchange schemas that its document names, and a later `0.0.x` version can accept fewer; see
[Versions and compatibility](../README.md#versions-and-compatibility). The current CLI has
no format selector and does not rewrite old artifacts.

A baseline export still contains no candidate or paired effect. The repository's
`experiments/product-baseline-exchange/neutral-consumer.mjs` independently validates
the bundle and gives descriptive counts. Its eosa mapper declares candidate
slots `not_started`; it cannot turn a baseline-only run into a completed comparison.

## Number of files in one directory

Each baseline session adds 3 or 4 files to `.goppi/observations/private/objects/sha256/`.
Each cycle adds files to `.goppi/evidence/verifier/`. Goppi does not delete these files.
There is no limit on the number of ordinary files in these directories.

Before each read and each write, goppi examines the directory for leftover temporary files.
It reads the directory in small parts, so memory use does not increase with the number of files.
The time increases with the number of files. On one macOS computer, one examination of
20,000 files took approximately 0.05 seconds.

Goppi refuses the read or the write in these conditions:

- A temporary file has an incorrect name, type, permission or owner. A symbolic link is an
  incorrect type.
- The examination finds more than 256 different temporary files from other processes.
- The examination does not finish in 30 seconds, or another process does not finish its write.
  The code is `PUBLICATION_SCAN_BUDGET_EXHAUSTED`. This code does not mean that a file is damaged.
  Some read commands show `OBSERVATION_ARTIFACT_INVALID`, `BASELINE_EXCHANGE_SOURCE_INVALID` or
  `PAIRED_EXPORT_SOURCE_INVALID` instead. Run the command again after the other process stops.

Goppi 0.0.5 and earlier refused a directory that held 4,096 or more entries. The code was
`PATH_INVALID`, or a code such as `OBSERVATION_ARTIFACT_INVALID` that did not show the cause.
Do not move or delete the files. A version later than 0.0.5 opens the same project.

- If a baseline run stopped for this cause, its execution grant is consumed. Read its state with
  `goppi baseline inspect`. If the project holds more than 1,000 stored answers, this command can
  show the state without the list of answers. Then prepare a new run.
- If a cycle stopped for this cause, run the same `goppi cycle` command again with the same alias.
  Goppi does not start the recorded sessions again, so they have no additional cost. The result can
  be `incomplete`, because goppi did not store the answers of the stopped stage. To compare the
  two versions, run the plan with a new alias. The new run starts all sessions and can have a cost.

Some commands have their own limits. `run export-baseline`, `run archive` and
`run pin-observation` stop after 30 seconds. More files and more cases increase the time of the
first two commands. With 20,000 files and 12 cases, `run export-baseline` took 5 to 9 seconds
and `run archive` took 11 to 16 seconds on a busy macOS computer. The next sections give the
limits of `run storage-check` and `run archive-store`.

## Inspect storage without deleting

```sh
goppi run storage-check --json
```

The bounded read-only scan validates canonical observation manifests, pending answer
checkpoints, publication intents and completions, retention pins and tombstones, and
objects. It checks file bytes and directory membership twice within count, byte, and
time limits. An open publication, malformed state, changed source, unreleased intent,
or exceeded bound reports `complete: false` and produces no unreferenced candidates.
It always returns `deletion_authorized: false`; it does not establish process liveness,
authorize deletion, or inspect every cache, attempt, import, and project file. There is
no deletion flag or automatic cleanup operation.

Archives and restore have count, cumulative size and read-duration limits. Large
selections should be divided into explicit smaller archives. An absent or invalid
completion manifest is never a successful archive, and archive operations never
start model calls.

## Publication roots, retention and store snapshots

New observation writes first reserve a deterministic immutable publication intent
under `.goppi/observations/private/control/intents/`. The intent binds the target
checkpoint or manifest and the retained object digests. Objects follow, then the
original v1 checkpoint/manifest bytes, then a separate completion crosslink.
An exact interrupted write can retry; conflicting content cannot reuse the same
target. Old records need no retroactive intent or rewrite.

```sh
goppi run pin-observation --observation sha256:OBSERVATION_ID --purpose audit --json
goppi run expire-pin --pin sha256:PIN_DIGEST --reason retention_period_ended --json
```

Pins bind verified observation manifests and their object references. Expiry is
an explicit append-only declaration, with `record_only_no_deletion` effect; this
version conservatively retains even tombstoned pins. No clock-based expiry,
quarantine, object removal, or legacy workspace cleanup occurs. The original
result schema version remains a machine contract, not a user-selectable inspection mode.

Quiesce observation writers, then preserve the entire canonical observation store:

```sh
goppi run archive-store --output /absolute/new-store-snapshot --writers-quiesced --json
goppi run restore-store --archive-root /absolute/new-store-snapshot --archive sha256:ARCHIVE_ID --json
goppi run show-store --archive sha256:ARCHIVE_ID --json
```

`--writers-quiesced` is the operator's declaration, not a cross-process lock.
Archive checks all publication roots, refuses open intents, copies the exact
bounded file closure and rechecks the source before publishing completion last.
Limits are 10,000 records, 32 MiB of archived file contents, bounded reads and
30-second scan/publication phases. A partial archive has no successful completion. An empty store has no archiveable evidence and is refused.

Restore validates every raw file digest and record relationship, then writes
only `.goppi/imported-observation-stores/`; it never installs canonical records,
keys, grants, attempts, aliases or workspaces. `show-store` verifies that imported
closure after the original source is gone. This format preserves pending answers,
retention controls and valid unreferenced objects as well as completed observations.
Its authenticity is content-digest-only and its scope excludes other project
files, execution state, harnesses, identity adoption and external providers.

Execution and integrity secrets are excluded from portable archives. If original
legacy HMAC verification must remain possible, keep the original root/key context
in a separately access-controlled operator backup; imported evidence does not
pretend to authenticate it at a new path. No automatic key backup is implemented.

## Catalog decision

There is no SQLite index or second source of execution truth. Local Node 24.20.0
measurements of synthetic reserved aliases returned the first 50 entries in
466–546 ms at 250 aliases and 514–710 ms at 2,000. At 10,001 aliases, the bounded
scan explicitly returned `indeterminate` with an entry-limit reason. These are
not measurements of completed evidence-heavy projects or other hosts. They do
not establish a current need for a database. Revisit a rebuildable projection
when actual workload measurements show unacceptable latency or repeated scan
truncation; it must remain disposable and cannot restore grants or authorize GC.

## Reconstructable native workspaces

Current baseline authoring uses the `goppi.baseline_discovery_plan_authoring.v2`
wire contract and requires an already enrolled data identity. It stores every
harness source file, helper/skill attachment, generated control and snapshot
manifest as exact UTF-8 bytes before materializing a workspace. UTF-8 BOM and
whitespace are preserved. Binary harness resources remain outside this contract.

| Location | Role |
| --- | --- |
| `.goppi/objects/sha256/<raw-digest>.blob` | Private exact-byte canonical source/control payload |
| `.goppi/records/native-workspace-graphs/` | Portable relative-path graph, excluding host paths and authority |
| `.goppi/records/native-workspace-bindings/` | Completion binding the graph and object closure to the current data identity |
| `.goppi/cache/workspaces-v2/<source-digest>/` | Exact reconstructed tree for current Pi baseline launches and historical Claude preview material |
| `.goppi/cache/workspaces-v2-control/` | Cache publication intent and completion; no execution grant |

Logical graph identity stays the same when identical content is captured in a
different project. Data binding and absolute launch profile identity remain
separate. The versioned executor request binds all three: the graph, the local data
binding and the exact snapshot digest. The executor validates the canonical closure and
cache twice around dispatch; it never reconstructs a missing cache itself.

An explicit retry of the same `baseline prepare` can reconstruct an entirely
missing cache from canonical objects with the same preparation bytes, no consumed
grant and no model calls. A completed but partially missing or mismatching tree
is refused. An owned incomplete publication may resume exact matching file
prefixes. Read-only inspect/export commands never materialize a cache.

Publication uses an intent, no-replace individual file publication, full closure
validation and completion last. It does not claim an atomic directory rename or
protection against an uncooperative local filesystem writer. Cache identity does
not grant execution authority, and no product command automatically deletes a
published cache. Historical native requests, receipts, and workspaces retain their
original bytes and role as legacy evidence. The current portable workspace path does
not bulk-migrate them or convert Docker caches.

## Consumer-neutral paired results

Use [paired-run export](PAIRED_EXPORT.md) to hand off a terminal native comparison's
case/arm/repeat outcomes through the installed CLI. One private handoff directory contains the
unchanged four-file paired closure plus a three-file trajectory companion. New native Pi 1.8.0
reservations embed authenticated capture admission before execution; immutable arm records live
under `.goppi/runs/<run-digest>/trajectory-v1/`. Old reservations remain unchanged and cannot gain
capture retroactively. The companion exposes bounded metadata or explicit missingness, not raw
answers or prompts. Existing terminal archives do not promise trajectory backup/restoration;
preserve the source project and explicit handoff when needed. These derived views grant no new
execution or merge authority. Baseline export continues to carry one arm only; the repository
study format remains separate.
