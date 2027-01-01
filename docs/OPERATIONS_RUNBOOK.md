# Operations runbook

This document is for whoever keeps a goppi project's stored evidence alive: finding an
interrupted run, backing the project up, restoring it somewhere else, reclaiming disk, and
reading the refusals that come back when a limit is reached.

It describes the behaviour of the current source. Every claim below is one you can check against
the code or a test, and the places to check are named. Nothing here approves a merge, a revert, or
a deletion. Those remain decisions a person makes.

## v4 Docker journal upgrade and rollback

The first-public candidate writes new daemon-bound v4 reservations as bound-v2 at
`00-reserved.json`. Calibration uses `task_world_calibration_pre_mount_closure.v1` and has no
`22-run-observed.json`; the new attempt profile is bound-v2
`task_world_attempt_run_observation.v2` and requires `22` before later run records. Both are sealed
into their reservation digest. The reader also accepts historical calibration bound-v1 and attempt
bound-v2/profile-v1 bytes unchanged. A predecessor reader rejects either new profile at `00`
before Docker, a recovery lock, or a journal write.

An externally started pre-mount container in an unfinished historical journal is ended without a
new terminal receipt. It remains unsettled and needs operator review; its reservation is never
upgraded in place. For new-profile journals, Goppi ends and removes the container before recording
`outcome_unknown_after_start`, observed start time, and unavailable output. A calibration journal
does this without `22`; an attempt journal requires `22` before its terminal record.

For an isolated calibration whose historical journal returns
`PRE_MOUNT_START_PROFILE_UNSUPPORTED`, Goppi seals `repair_required` in that control's existing
`40`–`46` file slot. The regular control record and repair record compete for the same immutable
file. A verified repair record binds the test intent, control phase, attempt request, historical
reservation, owner scope, container checkpoint, and the Docker evidence snapshot digest (including
the journal namespace identity); it records the nonretryable refusal, not a
Docker receipt or a verdict. A later calibration read and task view show `repair_evidence`, with
zero recorded controls for that slot. A damaged or conflicting repair record refuses the read.
If the process stops after Docker ends but before this control-slot write, the read can still show
`retry_calibration` until a new call re-evaluates recovery and publishes the record; that temporary
gap does not prove the historical run never started. Do not let a predecessor process access the
namespace during this recovery: it does not understand this calibration record.
If the first look after a successful create finds the container absent, Goppi cannot prove it
never started: the new profile closes it as `outcome_unknown_after_start` with no observed start
time. The same conservative result follows recovery after a crash between removal of an observed
started container and publication of `22` or the terminal record. Neither result asserts that a
start was observed; both prevent a false `interrupted_before_start` receipt.
For a new-profile journal whose immutable receipt is already present, recovery can read that receipt
on another host without Docker or a write and reports cleanup as pending if no cleanup marker exists.
On the recorded host it may reconcile pending cleanup. An unfinished new-profile journal still
requires the bound owner and daemon checks before recovery mutates it.

This code alone does not authorize deployment. Before a writer that emits new profiles accesses a
project, the owner must identify unfinished historical v4 journals, ensure their spending and
evidence are reconciled under a compatible reader, and ensure predecessor binaries, scripts, MCP
servers, or workers cannot access that project's attempt namespace. The owner must decide a
quarantine and rollback path for any new-profile journals before merge or deployment. An older
binary's refusal at `00` does not establish that Docker spending stopped. Rolling back only the
writer stops new publications; existing new-profile journals still require a compatible reader or
isolation from the old process. No CLI or environment toggle converts their profile in place.
Never rewrite `00-reserved.json`, `22-run-observed.json`, terminal or receipt bytes to make a
rollback reader accept them.

A source-bound predecessor check ran during development against the clean predecessor tree
`c3f0132b…`, with two captured `00` fixtures pinned by hash. Its script and fixtures name the
recording machine's temporary roots, so they stay in the development repository and are not part of
a public release. Its passing claim is limited to predecessor rejection at `00` with unchanged bytes
and no Docker call or recovery file, not compatibility with a writer that has already emitted a new
profile.

## Task Pi foreign-host recovery limit

The first OSS task path is scoped to execution and recovery on the same host: `goppi task run`
runs a live (v6) attempt and `goppi task recover` recovers it, or a fixture (v5) attempt, only on
the host that recorded its owner. When an attempt's recorded owner belongs to another host,
`goppi task recover` refuses (`attempt_owner_other_host`, the runtime's `FOREIGN_OWNER`) before
claiming a recovery generation or changing Docker resources. This includes a host whose identity
changed after a restart. The refusal does not prove that its containers or provider requests have
stopped; charges may continue. The declaration-based foreign cleanup work is not in this release.

If the owner host is unavailable or its identity changed, preserve the task journal and record the
attempt ID, recorded Docker Engine and resource identities. An operator with access to the actual
Engine and provider account must independently inspect the exact running containers and provider
activity, stop only resources whose identity is confirmed, and check the provider's billing or
request status. Do not treat Goppi's refusal, a container name alone, or a local result view as
proof of cleanup or settled cost. Restore the original host identity and verified evidence before
using Goppi recovery again. The current foreign-denial regressions are
`tests/runtime/docker-store.test.ts`, `tests/runtime/docker-owner-host.test.ts` and
`tests/integration/docker-backend.test.ts`, the v5 Pi recovery refusal of a foreign owner in
`tests/runtime/task-world-pi-flow.test.ts`, and the v5 Pi recovery that answers a foreign host's
journal read-only, without Docker, in `tests/runtime/task-world-pi-flow-conclusion.test.ts`.

A host-scoped one-use authorization store,
`src/runtime/task-world-host-authorization-store.ts`, keeps two irreversible
`goppi.task_world_host_authorization.v1` records per authorization, one for the grant ID and one
for the sealed policy attempt, under the OS account record's home (macOS
`~/Library/Application Support/Goppi/authorizations`, Linux `~/.local/state/goppi/authorizations`;
`$HOME` and `$XDG_STATE_HOME` are not read). Damaged, partial, conflicting or mismatched records
refuse with `authorization_state_unknown` and are never repaired; do not delete them to retry.
A live (v2) grant claim acquires both records before it writes the project claim, and its policy
and grant carry a MAC under this account's host key, so they refuse under another operator UID,
host or Docker daemon. Once acquired, a grant stays consumed even if the project claim then fails.
`goppi task policy` mints the host key on its first sealed policy and `goppi task grant` signs
with it; neither acquires a record. `task grant` writes only into an existing directory that you
own with mode `0700`, reached without a symbolic link (macOS `/tmp` is one) and apart from (neither inside
nor containing) the evidence project, source repository and task workspace, for example one made with
`mkdir -m 700 ~/goppi-authorizations`; a refusal names which of these failed. `goppi task run` reaches the live claim only after its
no-provider preflight passes (a refusal there consumes nothing); fixture (v1) claims remain
project-local only. Before sealing, `task policy` runs a no-provider capability
check that creates a Docker volume and holder container named `goppi-capability-<id>-workspace`
and `goppi-capability-<id>-holder` (labels `dev.goppi.managed=true`,
`dev.goppi.role=capability-probe`) and removes both. When it reports their removal unconfirmed,
or after a forced exit, remove exactly those names with `docker container rm --force` and
`docker volume rm`; they hold no project data or credential.
Its regressions are `tests/runtime/task-world-host-authorization-store.test.ts` and
`tests/task-world/live-claim.test.ts`.

A refusal may carry a `location`, a path relative to the account home that names no secret. For
`host_state_unsafe` it is the directory to fix: for example a `~/.local` left `0775` by an umask
of `002` needs `chmod go-w ~/.local`, which the refusal prints on a line of its own; the
`authorizations` directory itself and its `key/` and `records/` directories must be `0700`. The
store is under the home directory of your passwd entry, while the shell expands `~` from `$HOME`:
run the printed command as yourself with `HOME` unchanged, not under `sudo -E`. Unlike
`goppi setup codex`, this store accepts no group write, even for your own user private group.
For `publication_residue` and `publication_unsettled` it is the directory of one record
(`records/<xx>/<key>/`) or of the host key (`key/`), beside a file named
`.record.json.<pid>.<uuid>.tmp` or `.host-binding.key.<pid>.<uuid>.tmp`. Once no process holds
that PID, Goppi resolves the two shapes a killed writer leaves: a temporary with one link, from
which nothing was published whether or not the final file exists, and a temporary with the final
file's inode at two links, a second name for a complete record. Reads look past both, and the next
publication into that directory removes only the temporary. A key or record directory is rarely
published into again, so such a temporary can stay.

`publication_unsettled` means Goppi could not confirm the state there within its wait limit (about
10 seconds), so it judged nothing. A temporary whose PID names a running process still stood beside
the key or record after Goppi retried its scan for about 10 seconds (a single scan can itself take
up to its own 30-second time limit, and reading the host key can run more than one read, so the
total wait can exceed 10 seconds). It does not show that two commands ran together or that anything is
damaged: the process may be another goppi command that had not finished writing (two commands
minting the first host key or consuming the same grant together on a slow disk, for example), or a
program that reused the number after the writer died. Nothing is acquired, repaired or removed
while Goppi waits. What to do next depends on whether the grant is known to be unused:

- `task policy` and `task grant` consume no grant, so run the same command again.
- `task run` reads this account's host records once more before it reports. Run the same command
  again only when that report shows the grant unused: `grant_consumption: not_consumed`
  (`grant_consumed: false`) with the next action `run_again`.
- When `task run` reports `grant_consumption: unknown` (`grant_consumed: null`) with the next
  action `preserve_evidence`, do not run it again, and do not remove, move or edit anything.
  Preserve the evidence project directory, the grant file, and this account's `authorizations`
  directory as they are, including the temporary in the directory that `location` names. Then
  check whether the grant is unused:
  1. Run `ps -p <pid> -o args=` with the PID in the temporary's name. If it names a goppi command,
     wait for it to finish. If it names another program, the number was reused after the writer
     died; leave that program alone.
  2. Run `goppi task show --project <evidence-directory> --task <id>`, which reads the same host
     records without writing them. Only `policy_attempt` `available` or
     `available_to_recorded_grant` shows the policy's attempt unused; then run the same `task run`
     again. Any other answer keeps the grant treated as consumed: follow the view's next action,
     and while it reports the execution gate `execution_evidence_invalid` the state is still
     unjudged, so keep everything preserved and follow the steps below for the temporary.

`publication_residue` means the temporary is in neither shape. Goppi judges the PID on this host
only, so do not share these directories with another host or a container. Print each file's
inode and link count from inside that directory (on macOS `find . -maxdepth 1 -type f -exec stat -f '%i %l %N' {} +`, on Linux
`find . -maxdepth 1 -type f -exec stat -c '%i %h %n' {} +`). A temporary with one link is not a
record, and removing it consumes nothing back. A temporary with the final file's inode and a link
count of two is a second name for the record, and removing only the temporary leaves the record
and its consumption in place. In any other case preserve the directory: for a record, treat the
authorization as consumed, as for `record_invalid`; for `key/`, no live authorization of this
account can proceed until you account for the extra name, and Goppi never mints a replacement
key beside existing records.

## Provider keys and the local Docker administrator

The adapter that delivers a provider key to the live task gateway
(`src/runtime/docker-engine-api.ts`, called by the live pod owner
`src/runtime/docker-pi-live-pod-owner.ts`, which `goppi task run` reaches) sends the key only in the body
of a Docker Engine API create request over the local `unix://` socket of the bound Docker context.
It refuses SSH, TCP, named-pipe and unknown contexts, an Engine that cannot serve API v1.44, and an
Engine whose ID differs from the bound one. It connects to the socket's real path only when every
directory, link and the socket on the way belong to root or the operator's user and no other user
can replace them: a directory others may write needs the sticky bit, a group-writable directory must
be root's or sticky, and the socket must not be writable by others. The ID check, the create and the recheck
share one connection, so a socket swapped in after the check never receives the key. The key never
enters Docker CLI argv, environment or stdin, or a temporary file, and Engine error bodies are
discarded unread.

This does not hide the key from the local Docker administrator. Whoever can write the socket (root,
and members of its group when the socket is group-writable, such as the rootful Linux `docker`
group, which is equivalent to root) can read the gateway's environment with `docker inspect`
(`Config.Env`) while the container exists. A daemon running in debug mode may also log a POST
request body of at most 4 KiB, which includes a create request's `Env`; a Docker CLI `--env` create
sends the same body, and Docker Desktop diagnostics bundles carry those logs. Treat access to the
Docker socket and its logs as access to the key, keep debug logging off for live runs, and remove
the gateway when its attempt ends. The regressions are `tests/runtime/docker-engine-api.test.ts` and
the opt-in Docker test `tests/integration/docker-engine-api.test.ts`.

Only the gateway holds the key. The candidate container gets a placeholder, has no network of its
own (it reaches the gateway through a relay), and runs Pi with no extensions, skills or context
files. The gateway, outside the candidate's container, counts and caps the provider requests and
records them in its ledger; no limit of a live task attempt reads the usage or turns Pi reports on
its stdout. So a rewritten Pi stream moves no limit here, unlike the paired evaluation path, whose
cost and step limits read that stream (`docs/MEASUREMENT_PROFILES.md`).

## Task Pi candidate workspace volume

`src/runtime/docker-workspace-volume.ts` provides a bounded per-attempt candidate workspace: a
Docker-owned tmpfs volume (at most 32,768 pages and 10,000 entries at runtime, 16,384 pages and
5,000 entries after seeding, the live execution policy limits) that a non-root holder keeps mounted,
seeded and collected as UID 61000, with collection refusing links, special files and mode bits,
`.git` aliases and case or Unicode normalization collisions;
`tests/integration/task-world-workspace-volume-docker.test.ts` checks it against a real daemon. v5
attempts still bind their host workspace; the live v6 pod owner seeds this volume from the private
attempt copy and collects it into `<workspace root>/<attempt>/collected`. A holder whose
`docker exec` did not complete is only removed, never reused, and recovery in another process
removes it without collecting, so an owner crash mid-attempt loses that volume's content; the
journal records it as `lost` (`35-workspace-collected.json`).

## Task Pi live attempt (v6) conclusion and leftovers

`goppi task run` reads the provider key through the shared resolver only twice: a presence and
shape check before the claim, whose value is dropped, and once more when the pod owner asks for it
right before the gateway create. Set the policy's declared `credential_env` name in the command's environment or in the evidence
project's mode-`0600` `.env`; the policy also seals the exact endpoint and egress authority. No
option or file argument takes it. The attempt copy, its two Pi controls and the collected
workspace live under `<workspace-root>/<attempt>/{workspace,controls,collected}`; the copy is the
reviewed base roster exactly, which the run checks before building the request. The task's live
records sit beside its policy: `36-live-execution-grant.json`, `41-live-execution-claim.json`,
`45-live-attempt-observation.json` (the delta of the collected workspace) and
`51-live-patch-seal.json` (written by `goppi task evaluate`). A run interrupted by Ctrl-C or SIGTERM
after its claim stops the candidate, gateway and relay, records the attempt and exits 130 or 143;
a forced exit leaves it for `goppi task recover` on this host. A grant once claimed never
dispatches again, from this project or any copy of it.
`pnpm run test:e2e:task-run:docker` checks the installed sequence from the packed tarball (task
creation through calibration on the real daemon, then `task policy`, `task grant` and `task run`
up to its refusal without a credential); like a real first policy it creates this account's host
key if none exists, and it contacts no provider and consumes no authorization. The rest of the
installed sequence (a dispatched run, recover, evaluate, result) needs the provider and is verified
only in the separately authorized live rehearsal.

`task run` exits 0 only after it read the durable terminal record of a completed run with HTTP
2xx, a complete model turn and a clean credential scan; the workspace quota and collection are
reported dimensions, not part of that rule, and exit 0 is never acceptance or a billed amount. It
prints `grant_consumption` (`consumed`, `not_consumed` or `unknown`) for this task's policy attempt,
judged from the project claim and this account's host records read without creating anything. Only
the host records of the operator UID, host and host key the policy was sealed with can show a grant
unconsumed, so a refusal anywhere else, or one where no verified grant or live policy names the
attempt, prints `unknown` unless a record shows the grant consumed; a binding mismatch there names
`run_on_policy_host`. Treat `unknown` as consumed: never count on the grant, and never delete,
replace or restore this account's host authorization state (its key or records) to retry, since a
run where the policy was sealed refuses a consumed grant only while those records survive
unchanged. When the host records consumed a grant but the project claim was never written, the task
views on that account and host report `grant_consumed_claim_unrecorded` with `preserve_evidence`:
preserve the project and the host state and never reuse the grant or seal a new one for that task.
Under another account, host or host key without a project claim, `task show`, `task check`,
`task result` and MCP `goppi_get_task` name the policy attempt `decided_on_policy_host`, with the
next action `run_on_policy_host` once the task is ready (or `recorded_grant_expired` with
`create_new_task` once its recorded grant has expired), and `task recover` prints
`grant_consumed: null`. On the policy's own account and host, running `task policy` again with the
same file answers what the attempt already holds as these views read it, and its
`grant_consumed_claim_unrecorded` or `unknown` names no grant to seal.
A historical live policy sealed for a model this build no longer starts is never prepared again, granted or claimed. `task policy` and
`task grant` refuse it as `policy_model_retired` before any host probe, and `task run` does so
before any credential read or claim while the project records no claim, so the refusal consumes no
grant. While its records verify and neither the project nor this account's host records show its
attempt claimed or consumed, the views report `model_retired` with `create_new_task`. An attempt
an earlier build already claimed, consumed or ran reads as it was recorded, and `task run` reports
its grant consumed. Every `policy_model_retired` refusal, and every `task run` refusal once its
grant is consumed, names the task view's own next action and sentence, read after the refusal (for
example `preserve_evidence` or `resolve_unstarted_claim`), so `task policy`, `task grant`,
`task run` and `task show` name the same step; an unreadable policy or authorization file and a task
that is not ready are refused first, with their own fix. Keep the records as evidence and create a
new task, whose policy explicitly names a supported model, endpoint and credential environment variable.

A live attempt's conclusion stops the gateway and the relay before it collects the workspace:
runtime statfs, gateway stop, relay stop, ledger, exchange, then the
workspace collection, the receipt and the removal of every role. Stopping the only route to the
provider first ends spending as early as the journal allows. If a conclusion step fails
transiently (Docker unreachable, a storage failure), the owner answers `STOP_UNCONFIRMED` or
`CONCLUSION_PENDING` and kills the gateway and candidate it may have started; a created gateway
container, which holds the key in its environment, then stays until the next same-host recovery
(`recoverTaskWorldPiLive`) removes it. Run that recovery promptly after such an answer. The socket
volume is kept (`retained_for_operator`) only when the gateway ledger or exchange exists but could
not be captured; a ledger absent from the owned volume means the gateway never listened, which is
recorded as not contacted and the volume is removed.

If Docker times out while creating the gateway and it cannot be found by name, cleanup stays
`pending`. On the host that started the attempt, run
`goppi task recover --project <project> --task <task-id> --human`. Recovery checks the reserved
name, ownership labels and image before it removes a late container. A container with the same
name that fails those checks is left in place.

If Docker answers that the gateway is still not visible, recovery exits with status 3 and
`task show --human` reports that Goppi could not confirm whether a gateway holding the API key
remains. It shows the command to check again on the same host. You can create a new task in the
meantime. Before the first not-found answer, an unreachable Docker daemon or a failed lookup
keeps recovery as the next action.

## What is stored, and what each part is for

The records of a project are under `.goppi/` in the project root. Only the host key and the
one-use records of `goppi task` grants, described above, are in your home directory. Private records
use mode `0600` for files and `0700` for directories. Published workspace snapshots are an exception:
their files are read-only (`0444`) and their directories use `0755`, inside the private `.goppi/`
tree. Native runs also use temporary directories outside the project. The copies of executables stay
there after a run: see [Reclaim disk](#reclaim-disk).

**Goppi keeps `.goppi/` out of a plain `git add`.** The folder holds the signing keys and the private
evaluation cases. When Goppi creates the folder, it writes the file `.goppi/.gitignore` with the line
`*`. In a project of 0.0.6 or earlier, the next command that writes a record adds the file. A command
that only reads does not add it. Until then, `goppi doctor` reports `GOPPI_DIRECTORY_NOT_IGNORED`, and
you must not run `git add .`. If `.goppi/.gitignore` already
exists, Goppi does not change it. Goppi never changes the `.gitignore` of the project. The rule does
not cover other files with private data, for example a `.env` file or an exported result.

To check the rule, run `git check-ignore .goppi/config.json` in the project root. It prints that path
if the rule works. If it prints nothing, the rule is missing or Git already tracks the file.
`goppi doctor --human` reports `GOPPI_DIRECTORY_TRACKED` if Git tracks files in `.goppi/`. It does not
look at earlier commits. `git add -f` still adds a file on purpose. If another person commits
`.goppi/` and you pull that commit, Git can replace your ignored files without a message.

If Git already tracks `.goppi/`, the rule has no effect on those files. Remove them from Git
carefully, because Git can delete or replace the files on your disk:

1. Stop evaluation. Copy `.goppi/` to a private place outside the repository.
2. Add the line `.goppi/` to `.gitignore` first. Then run `git rm -r --cached .goppi` and commit both
   changes. This keeps the files in this folder. If Git refuses because the content is different, add
   `-f`.
3. Do not check out an older commit, or another branch that still tracks `.goppi/`, in this folder. Git
   then replaces the files with old ones, and deletes them when you go back. A `git pull` of the new
   commit deletes them in other clones.
4. The earlier commits still contain the files. If other people can read those commits, remove
   `.goppi/` from the history. Do this in a separate clone.

After other people could read the files, treat the keys and the private cases as known to them. A
person who has a key can change a stored result and sign it again. Goppi has no command that replaces
a key. To get new keys, start a new project in an empty directory with `goppi init`, and write new
private cases. Goppi makes the new keys when the project first needs them.

| Path | Holds | If you lose it |
| --- | --- | --- |
| `.goppi/config.json` | Project configuration, digest-sealed | The project reads as missing |
| `.goppi/.gitignore` | The rule that keeps `.goppi/` out of a plain `git add` | The next command that writes a record makes it again |
| `.goppi/local-integrity/` | The result authentication key and its pinned digest | Every stored run becomes unreadable |
| `.goppi/runs/by-alias/` | One immutable reservation per run alias | The run cannot be found by alias |
| `.goppi/runs/<run id>/` | Live inventories for a current run and the sealed result of a finished run | The sealed result is lost; losing only live inventory leaves makes an unfinished current run non-resumable |
| `.goppi/run-claims/<alias>/` | Which goppi process may run an alias now: a claimed record per start and a released record once it ends; not evidence | Nothing a result rests on; while it is gone, a second start of a running alias is not refused |
| `.goppi/evidence/` | Measurement receipts and verifier bundles | Finished runs read as `invalid` |
| `.goppi/evalset/` | Drafts, approvals, partitions | Plans referencing them stop resolving, and finished runs read as `invalid` |
| `.goppi/authoring/private/` | Generated commitment nonces and one generated split salt record per `evalset_id`, which drafting reuses | Drafting that `evalset_id` again is refused with `SPLIT_SALT_RECORD_MISSING`; approved evaluation sets and runs are unaffected |
| `.goppi/proposals/`, `.goppi/native-plans/`, `.goppi/docker-plans/` | Sealed proposals and plans | Runs cannot be resumed or re-planned, and finished runs read as `invalid` |
| `.goppi/reports/` | Sealed reports | Re-renderable from the run result |
| `.goppi/workspaces/` | Immutable baseline/candidate and frozen A/A harness snapshots | A/A replay and finalization fail; recorded snapshot references are lost |
| `.goppi/native-attempts/` | Authenticated process-attempt journals and receipts | Native replay/recovery evidence is lost |
| `.goppi/native-authentication-key.json` | The key that authenticates the native process-attempt records | `run list`, `gate` and `report` still read finished native runs normally |
| `.goppi/aa-pairs/` | A/A plans, enrollment, facts, results and completion records | A/A replay and finalization evidence is lost |
| `.goppi/cache/` | Derived data | Recreated on demand |

Back up the complete `.goppi/` tree with its original integrity key and project configuration.
Published workspace snapshots and attempt/A/A records are retained evidence, including after a
run completes. Only independently confirmed rebuildable derived cache entries are scratch.

## The integrity key is the one thing a backup cannot omit

A finished run is stored with an authentication tag computed from a secret held in
`.goppi/local-integrity/key.json`. The digest of that key is pinned immutably beside it in
`identity.json`. Three consequences follow. `tests/application/live-execution/integrity-key.test.ts`
covers a missing key and a changed key:

- **A backup without `local-integrity/` restores nothing usable.** `goppi run list` and
  `goppi run show` give each finished run as `invalid` with the reason
  `integrity_material_unavailable`. `goppi gate` and `goppi report` refuse with
  `LOCAL_INTEGRITY_KEY_MISSING`. goppi will not mint a replacement key once runs exist, because a
  new key would silently turn unverifiable results into apparently valid ones.
  If the code is `PROJECT_NOT_FOUND`, no key is lost: the command ran in a folder that is not a goppi
  project. Go to the folder that contains `.goppi`. A folder with only a part of a project keeps
  `LOCAL_INTEGRITY_KEY_MISSING`.
- **Do not restore into a project that already has its own key.** `tar` replaces that key and its
  digest with those of the backup and gives no error. The restored runs then read correctly, but the
  records that the project made with its own key can no longer be verified. If you copy only the
  runs, they read as `invalid`, because another key signed them. `LOCAL_INTEGRITY_KEY_MISMATCH`
  appears only when `key.json` and `identity.json` do not belong together. Restore into an empty
  project root, not on top of a live one.
- **The key is a secret.** It sits inside the directory you are about to copy, so a backup of
  `.goppi/` carries it. Give the backup the same protection you would give the key itself.

## Back up a project

The store is content-addressed and its artifacts are immutable, so a plain file copy is a
consistent backup as long as no evaluation is running. Stop evaluation first; there is no quiesce
command.

The archive contains the keys and the private cases, and the rule in `.goppi/.gitignore` does not
cover it. Keep it in a private folder outside every Git repository. Replace
`/absolute/path/goppi-backups` with that folder, and run the commands in the project root. Each backup
gets a new directory with mode `0700`. The command prints the full path of the finished archive,
which has mode `0600`. If tar fails or is interrupted, a `backup.tar.gz.partial` file may be left in
the new directory. Use only the finished `backup.tar.gz` for a restore.

```sh
backup_dir='/absolute/path/goppi-backups'
mkdir -p "$backup_dir" && chmod 700 "$backup_dir" &&
  (umask 077 &&
    archive_dir=$(mktemp -d "$backup_dir/$(basename "$PWD")-$(date +%Y%m%d-%H%M%S)-XXXXXXXX") &&
    COPYFILE_DISABLE=1 tar --create --gzip --numeric-owner --no-xattrs \
      --file "$archive_dir/backup.tar.gz.partial" .goppi &&
    mv "$archive_dir/backup.tar.gz.partial" "$archive_dir/backup.tar.gz" &&
    printf '%s\n' "$archive_dir/backup.tar.gz")
```

`COPYFILE_DISABLE=1` prevents macOS tar from creating AppleDouble (`._`) entries for macOS
metadata. GNU tar can otherwise unpack those entries as files, which can make Goppi refuse
stored records. The backup omits extended attributes and stores numeric user and group IDs
without account names.

To verify the backup, set `archive` to the printed archive path, `restored` to a new directory, and
`run_alias` to a run that was complete before backup. Extract only your own trusted backups, using
the non-root account that will read the records. Keep the destination private. If the
destination already exists or extraction fails, use a new destination on your next attempt.
The `&&` chain stops before reading records in an existing or partly extracted directory.

```sh
archive='/absolute/path/goppi-backups/PROJECT-YYYYMMDD-HHMMSS-XXXXXXXX/backup.tar.gz'
restored='/absolute/path/goppi-backups/restored-project'
run_alias='RUN_ALIAS'
mkdir -m 700 "$restored" &&
  tar --extract --preserve-permissions --no-same-owner --file "$archive" \
    --directory "$restored" &&
  cd "$restored" && goppi run list --human &&
  goppi run show --run "$run_alias" --human
```

`--preserve-permissions` keeps archived modes, including special permission bits, even with an
umask of `027` or `077`. Check that the list reports a `complete` inventory and that the run view
starts with `Stored run: RUN_ALIAS; complete;` for each alias that was complete before backup.
Both commands can exit zero even when the list is `indeterminate` or a run is `invalid`. If the
key is missing, for example, the list heading can say `Stored runs: 1 (complete)` while the
detailed view says `Stored run: RUN_ALIAS; invalid;` and `Evidence: integrity_material_unavailable`.
Treat that restore as unverified.

If the project has a completed A/A record, go to the directory set in `restored` after the verification
above succeeds and set `aa_alias` to its alias. Check that the completion record exists before
calling `aa`, because `--finalize-existing-result` can publish a missing completion record. With
an already completed record it verifies the stored evidence and returns the saved result.

```sh
aa_alias='AA_ALIAS'
test -f ".goppi/aa-pairs/$aa_alias/completed.json" &&
  goppi aa --run "$aa_alias" --finalize-existing-result --human
```

For example, a saved result with two complete pairs out of two starts with
`A/A conformance: complete (2/2 pairs).`

You can reuse an archive made with the 0.0.6 instructions. If the previous restore used a restrictive
umask, extract the original archive again with the command above. For a legacy macOS archive that
contains AppleDouble entries, use the system tar (`/usr/bin/tar`) on a Mac for that extraction.
It handles those entries as metadata. Verify the restored records there, then use the backup
command above in that restored directory to make an archive you can take to Linux.

For a native completed run, add `--include-attempts` to show bounded process facts from
authenticated retained attempt receipts:

```sh
goppi run show --run <alias> --include-attempts --human
```

This reports recorded receipt terminal buckets, bounded exit-code and signal counts, transport
markers, and evaluated-evidence reason counts. It does not expose streams, prompts, answers,
paths, credentials, usage or cost. The receipt counts are retained observations, not proof of all
host activity, process liveness, cleanup, billing settlement, or a verifier verdict. An unavailable
diagnostic does not manufacture zero counts. The flag is read-only and never resumes a run.

A run that lists as `complete` and shows its view has passed local authentication, which means
the key, reservation and result arrived together. For the supported isolated Docker method, its
typed scope additionally rechecks approved cases and retained process evidence; a failed
`LOCAL_EVIDENCE_SOURCE_INVALID` read means an original source is missing or inconsistent. Restore
verified original artifacts and the original key without deleting records or starting a replacement
run. A successful `tar` says only that bytes were copied.

### Provider errors in stored records

When a request to the provider fails in `goppi cycle` or `goppi baseline`, Goppi stores no more than
one fixed kind and the HTTP status code. It does not store the text that the provider sent, because
that text can quote a part of the API key. `goppi task run` does not store the text either (see the
end of this part).
The view of a run and the result of a baseline run give the count for each kind and status code in
`provider_errors`. `--include-attempts` gives the same count for a native run:

```json
"provider_errors": [{ "kind": "authentication", "status_code": 401, "attempts": 2 }]
```

- `attempts` is the number of runner attempts, not of cases. One case can have more than one attempt.
- `kind` is `authentication`, `payment_required`, `not_found`, `rate_limited`, `request_rejected`,
  `provider_failure`, `timeout`, `connection_failed`, `incomplete_response`, `content_filtered` or
  `unknown`. `status_code` is `null` if the error did not start with a status code in a known form.
  In the Responses API, the provider can end an answer that it started, for example because of a rate
  limit. Then `kind` is `incomplete_response` or `unknown`, and `status_code` is `null`.
  If a provider sends an error in the body of a successful response, the text of the provider decides
  the kind and the status code. They can be wrong: a text that starts with `terminated by policy`
  gives `connection_failed`, and the error message `{"error":{"code":503}}` gives the status
  code 503.
- If `provider_errors` is absent, no retained attempt has a stored provider error. This does not
  show that the provider returned no error. A Claude Code run has no `provider_errors`: its record has
  the error kind that Claude Code named and the HTTP status code in `runner_report`. For a baseline,
  read `data.result.runner_reports` from `goppi baseline inspect --run <alias> --json`. For a paired
  run, read `runner_report` in each entry of `observations` in
  `.goppi/runs/<run id>/local-result.json`. Goppi does not
  store the cause for an attempt that a timeout or a limit stopped before its first complete answer.
  An answer without token usage or cost is not a provider error, and `provider_errors` does not count
  it.
- Goppi 0.0.5 and earlier refuse a record that has `provider_error`, and their strict readers refuse
  a diagnostic that has `provider_errors`. They also refuse a record that has `answer_stop` and a plan
  that has `output_limit_request_field`. For a run with such a record, 0.0.5 shows
  `run_result_invalid`. For a baseline run, it shows `BASELINE_DISCOVERY_ARTIFACT_INVALID`. Read a
  comparison run with the version that made it. This version also reads such a baseline run.
- Goppi 0.0.6 and earlier refuse a plan that has `request_api`, `input_types` or the `thinking_level`
  `none`, `minimal`, `medium` or `xhigh`, and each record of such a plan. For a comparison, 0.0.6 shows `invalid` with
  `integrity_material_unavailable`. For a baseline run, it shows `BASELINE_DISCOVERY_ARTIFACT_INVALID`.

**Do not share the folder `.goppi`, or an archive of a run.** The folder can have the text of a provider
error, and it also has your signing keys and the hidden answers. Share an export in its place:
`goppi run export-paired`, or `goppi run export-baseline` without `--include-answers`. Do not share the
folder that you give to `--assignment-salt-output`.

Goppi 0.0.5 and earlier stored one line of the provider's text, 200 characters or less, for a paired
run. Goppi 0.0.6 reads these records and shows only the kind and the status code. This version refuses
these runs with `VERSION_NOT_READ`. Neither version changes the files. To look for the text,
search for `error_message` and `goppi.observation.transport_error` in these files:

- `.goppi/runs/<run id>/local-result.json`
- `.goppi/runs/<run id>/native-observations/*.json` or `docker-observations/*.json`
- `.goppi/runs/<run id>/isolated-json-prepared/*.json` for a Docker run with an isolated JSON verifier

This search is only a help. It does not find the text in these places, because it is base64 there:

- an archive that `goppi run archive-terminal` or `goppi run export-terminal` made from a paired run
- `.goppi/imported-terminal-runs/`, after `goppi run restore-terminal`

In our tests, the records of a baseline run and their archive (`goppi run archive`) did not have the
text. Do not edit the files of a run: Goppi authenticates them.

#### Provider errors of `goppi task run`

`goppi task run` stores a complete model answer without a change. If an answer is an error, Goppi stores
the HTTP status code and its own reason, and not the answer. This is also so for an error inside an
answer with status 200, for example an error event in a stream, and for an answer that stops too early.
In `.goppi/docker-attempts/<id>/` of the evidence project:

- `46-gateway-ledger.json` has the status code, `"slot":"none"`, and a `completion_reason` that Goppi
  chose, for example `http_status` or `malformed_stream`. `body_sha256` and `finish_reason` are `null`.
  Goppi makes this change before it seals the file, so this line is not the line that the gateway wrote.
  The length of the answer in bytes also stays, in `body_bytes`. It does not show the text.
- `47-gateway-exchange.json` has `"state":"missing"` for the answer. The request of Pi stays.
- `25-candidate-output.json` has the output of Pi. For an error, the gateway gives Pi only a fixed
  message, so the output does not have the text of the provider.

`goppi task recover --human` and `goppi task result --human` show the kind and the status code:

```text
Provider error: the provider refused the API key or its access (authentication, status code 401).
```

`goppi task run --human` shows them in its short line as
`provider_error authentication (status code 401)`. An error inside an answer with status 200, or an answer
that stops too early, is `incomplete_response` with no status code. No answer in time is `timeout`, and a
failed connection is `connection_failed`. Another status, such as 302, is `unknown`; the provider contact
shows that status. The JSON output has the status code in `provider_contact` and the reason in
`model_completion`. It does not have the kind.

If an answer has the complete key, Goppi withholds it as before (`credential_detected`). An answer that
is a complete model answer stays, also if the model or the provider wrote about an error in it: Goppi
cannot tell these apart.

If the gateway stops before it writes the result of an answer to its ledger, Goppi does not know if the
answer is complete. It does not store such an answer, also if the status is 200.

Until the end of the attempt, the socket volume in Docker has the answer. Goppi removes the volume at the
end. If Goppi cannot read the ledger or the exchange, it keeps the volume (`retained_for_operator`), and
an error answer can be in it. This is also so when 0.0.6 or earlier stopped after it wrote
`46-gateway-ledger.json` and before `47-gateway-exchange.json`, that attempt has an error answer, and this
version recovers it. File 47 then says `unavailable` and has no answers of that attempt, also not the
complete ones.

To find a volume that stayed, get the attempt id first. `goppi task result --human` shows it after
`Attempt`, with `cleanup retained_for_operator` in the same line. It is also the name of the folder in
`.goppi/docker-attempts/`. Then use the Docker context in which the attempt ran:

```sh
docker volume ls --filter "label=dev.goppi.attempt=<attempt id>"
```

The volume can contain the error text of the provider, and a part of the API key in it. Do not share it.
You cannot undo the removal, and the volume can have the only copy of the answers that are not in file 47.
Look first if you still need the attempt. If you do not need it, remove the volume with the name that the
first command shows:

```sh
docker volume rm "<volume name>"
```

Goppi 0.0.6 and earlier stored the complete error answer as base64 in `47-gateway-exchange.json`, and up
to 64 characters of a `finish_reason` from the provider in `46-gateway-ledger.json`. They left an answer
out only if it contained the complete key, so a part of the key can be in these files. Goppi reads them as
before and does not change them, and `goppi task result --private` shows the answer. Goppi 0.0.5 and
0.0.6 can read the new records. As before this change, 0.0.5 cannot read a record that 0.0.6 or later
wrote without a finish time of the container.
Do not share the evidence project.

## Restore

[Extract and verify the backup](#back-up-a-project) in a new, private directory. The backup does
not contain your harness directory, so copy it from
your repository to the same relative path. Without it, `goppi doctor` reports
`TARGET_HARNESS_INACCESSIBLE` and exits with 2. Then confirm the project reads before pointing
anything at it:

```sh
goppi doctor --human
goppi config migrate --check --human
goppi run list --human
```

The report of an external paired assessment holds full paths, so in another folder
`goppi assessment paired-show` refuses it with `EXTERNAL_PAIRED_REPORT_INVALID`: run the command in the
original folder.

In another folder you can read the runs, but you cannot continue an unfinished native Pi run. The identity
of such a run contains the absolute path of the project, so `goppi cycle` refuses it, for example with
`LOCAL_EXECUTION_SCOPE_REQUIRED`. To continue the run, put the project back at its original path.

A run whose controller was still running, or had been killed, when the project was copied keeps an
unreleased alias claim that names the original host, so its next cycle on another computer refuses
with `LOCAL_RUN_CLAIM_UNCONFIRMED`. Confirm that no goppi process on the original host runs or is
starting that alias, then remove `.goppi/run-claims/<alias>` and resume (see
[One goppi process per alias](#one-goppi-process-per-alias)).

`goppi doctor` reports project state and execution prerequisites. `goppi config migrate --check`
compares the stored configuration schema against the one this build expects. It never writes: it
exits `0` when the configuration is current and `2` when a migration is required, and it reports
that migration as not automatic. Converting an older configuration is a deliberate action, not
something a check performs for you.

## Schema versions

Reservations exist as `goppi.local_run_reservation.v1` through `v3`, and new native and Docker
cycles always create a v3 reservation and seal a `goppi.local_run_result.v4` result. The CLI, Pi,
and MCP do not expose a schema-generation selector; the product chooses this pairing.

This version seals and reads `goppi.local_run_result.v4` results, which pair with a
`goppi.local_run_reservation.v3` reservation. It does not show or resume an unfinished comparison run
of goppi 0.0.6 or earlier, whatever the version of its reservation. Only per-case scheduled cycle plans
(`goppi.local_native_cycle_plan.v2` and `goppi.local_docker_cycle_plan.v5`, with authoring schemas
`.v2` and `.v5`) are read and sealed. Removed `goppi.local_run_result.v1` through `v3` results are
no longer read and fail closed with `VERSION_NOT_READ` (`Read the run with goppi 0.0.6.`). Removed
`goppi.measurement_policy.v1` and `goppi.local_docker_cycle_plan.v1`/`.v2` (and authoring `.v1`/`.v2`)
records fail closed with `VERSION_NOT_READ`
(`Read the run with goppi 0.0.6. For a new test, write the new policy.`). Removed fixed-order plan
records (`goppi.local_native_cycle_plan.v1`, `goppi.local_native_cycle_plan_authoring.v1`,
`goppi.local_docker_cycle_plan.v3`/`.v4`, and `goppi.local_docker_cycle_plan_authoring.v3`/`.v4`)
fail closed with `VERSION_NOT_READ`
(`Read the run with goppi 0.0.6. For a new test, write a new plan.`). Removed
`goppi.local_run_view.v1` through `v5` views are refused with `VERSION_NOT_READ`
(`Make the view again from the run.`). See [Versions and compatibility](../README.md#versions-and-compatibility).
A sealed v4 result can be read after its live observation, transport-wait, resume-replay, and
inventory-presence entries have been removed. Reading still authenticates the reservation and
result and verifies evidence the result binds. In particular, a paused result that binds a fixed
execution scope fails closed if that scope is missing or invalid.

Each result version authenticates under its own domain string, so one version cannot be presented
as another. An upgrade never rewrites stored evidence, and a downgrade to a build that predates a
version cannot read results sealed by it. There is no in-place migration.

Inventory-presence markers exist as `goppi.local_run_inventory_presence.v1` and `v2`. New runs write
v2, which also records the version of the fixed programs the run starts, or none; the same
authentication covers both. A build that predates v2 cannot read a v2 marker, so it reports such an
unfinished run as `inventory_coverage_unavailable` instead of resuming it.

`goppi.evalset_draft.v1` and `goppi.evalset_approval_receipt.v1` gained one optional field without a
version change: `split_salt_origin: "csprng_generated"`, written only for a split salt Goppi
generated. Without it a record keeps its earlier bytes and digest, and its salt reads as supplied by
its spec (`human_supplied` for a curated set, `synthetic_fixture_fixed` for a synthetic fixture).
The field enters each digest as a tagged part only when present. A build from before this field
refuses a record that has it as an invalid stored artifact, wherever it reads the draft or the
approved evaluation set: approval, baseline preparation, cycles, exports, and local A/A enrollment
that embeds the receipt. A mixed-build cycle fails at that read. After a downgrade, draft a new
`evalset_id` with the older build; its salt follows the older rule. The private
`goppi.private_split_salt.v1` record is not read by older builds and does not affect them.

New stage seals use `goppi.stored_artifact_attestation.v2`, which authenticates the producer build
that published the stage. Current builds read both v1 and v2 seals; when a v1 seal is exported in
execution.v2, its `stage_build` is `not_recorded`. A build predating the v2 seal cannot resume or
archive a run after a new v2 stage was sealed. Its existing v1 export remains available because that
path does not read the local stage seal. Use the current build to finish or inspect a run with v2
seals; there is no in-place migration.

## Find and assess an interrupted run

A run that was cancelled or killed leaves a reservation with no stored result.

```sh
goppi run list --human
goppi run show --run <alias> --human
```

Activity is genuinely unknown: nothing in a lookup observes whether another process is still
executing the run, and listing or showing a run starts no attempt. The next action depends on the
reservation and its retained inventory evidence:

For a completed stored result, human list/show/diagnose output says the result record is complete
while current process activity remains unobserved. This does not change the structured
`activity: "unknown"` field or imply cleanup or billing settlement.

- An unfinished comparison run of goppi 0.0.6 or earlier is `invalid` in `goppi run list`.
  `goppi run show`, `goppi run state` and `goppi cycle` refuse it with `VERSION_NOT_READ`. Before you
  start a new alias, inspect the state of the old run and its possible prior charges with the version
  that started it.
- An unfinished v3 reservation is resumable only when its authenticated inventory-presence marker
  and all three private directories are present: `<backend>-observations`, `transport-waits`, and
  `resume-replays`. It reports assessment `unfinished` and activity `unknown`. This query-level
  suggestion is not a promise that the cycle can spend again: cost-bearing Pi cycle admission
  also refuses retained runner-attempt state whose authenticated observation is absent.
- An unfinished run that starts goppi's fixed programs (the conformance runner, or the isolated
  JSON producer of a Docker run with candidate calls) resumes only under the fixed program
  version it began with, which its marker records. Otherwise the assessment is `unfinished` with
  `run_fixed_program_changed`, the next action is to choose a new alias, and `goppi cycle`
  refuses the alias with `LOCAL_RUN_FIXED_PROGRAM_CHANGED` before it rebuilds any attempt or
  reuses any stage, because a resumed run rebuilds its requests with the current programs and
  would compare two programs as one. Finish such a run with the goppi that started it, or
  evaluate the same plan under a new alias after inspecting possible prior charges. A marker
  written before versions were recorded is read as version 1, except for a native Pi run, which
  starts no fixed program: goppi does not read the plan or evalset to tell the other runs apart.
- If the v3 marker is missing or invalid, or any required directory is missing, symlinked, or not
  private, the assessment is `indeterminate` with `inventory_coverage_unavailable`. The query offers
  no evaluate action. Preserve the complete `.goppi/` tree and `.goppi/local-integrity/key.json`,
  then inspect `goppi run state --run <alias> --human` for possible prior charges before choosing a
  new run.

For a v3 reservation, run the command shown by `goppi run show`. A policy v3 comparison seals,
runs, and resumes without `--for-self-improvement-gate`, and `goppi run show` or `goppi report`
reads its `goppi.local_run_view.v7` comparison view. A policy v2 run requires a plan and
reservation locked for the self-improvement gate with `--for-self-improvement-gate` (omitted
for policy v3); if the gate record is missing, finish with the version that started the test
or start a new test.

```
Next: goppi cycle --plan sha256:... --run <alias> --for-self-improvement-gate --human
```

Native reservations use `--plan`; existing Docker reservations use `--docker-plan`. Follow the
selector shown for the stored reservation. Use that digest rather than re-planning. A reservation is
immutable and its identity covers the workspace snapshots as well as the plan, so resuming under a
different plan, or after the harness has moved on, is refused as an identity conflict
(`LOCAL_RUN_IDENTITY_CONFLICT`) instead of quietly becoming a second run. That refusal is the
correct outcome; the fix is to start a new alias, not to force the old one. Goppi refuses before it
calls a model, and its message tells you which plan or alias to use.

This version does not show or resume an unfinished comparison run of goppi 0.0.6 or earlier. It refuses
with `VERSION_NOT_READ` before it calls a model. With the version that started the run,
`goppi run state --run <alias> --human` shows whether the run can have earlier charges
(`Prior charges: possible`), not their amount. For a new test, write a new plan and use a new run alias.

The marker proves that the three bound private directories were present when checked. It does not
prove a complete record roster, producer provenance, observation truth, process liveness, cleanup,
or billing settlement.
The cost-bearing Pi cycle's additional bounded runner check is a refusal boundary for retained
attempt state, not an independent audit of all historical execution. If both its state and observation
are gone, existing records cannot distinguish it from an attempt that never started.

Resuming spends local execution and model budget, so the valid v3 suggestion requires a person's
decision and no client acts on it by itself. A result never authorizes approval, merge, revert,
publication, or deployment.

### One goppi process per alias

A cycle takes the alias's execution claim before it prepares, reserves or runs anything, so one
goppi process at a time runs an alias. The claim lives in `.goppi/run-claims/<alias>/`: each start
publishes the next `NNNNNNNN-claimed.json`, naming its process ID, host name and an instance ID,
and `NNNNNNNN-released.json` when it ends. Nothing is removed, and only the newest generation is
judged. Replaying a finished run takes no claim. Before it changes anything, a cycle refuses with:

- `LOCAL_EVALUATION_ALREADY_RUNNING`: a process with the recorded ID still exists on this host, so
  its evaluation is taken to be running. Wait for it to end, then run the same command again. Until
  it reserves the run, `goppi run show` reports the alias as missing; do not start the plan under a
  new alias, which runs and charges it again. If that ID now belongs to another program
  (`ps -p <pid> -o command=`), see the removal below.
- `LOCAL_RUN_CLAIM_UNCONFIRMED`: goppi cannot observe whether the holder still runs. Either the
  generation was recorded on another host, and the same command run there continues once that
  process has ended, or it names this process's own ID without being this process's claim, as an
  earlier goppi process with the same ID leaves it in a restarted container whose goppi always runs
  as process 1. On Linux a claim also records its PID namespace, as a Docker owner does: a holder
  recorded in another namespace on this host (another container) is unconfirmed too. When the
  claim or this process has no readable namespace (`/proc/self/ns/pid`), waiting never clears it:
  confirm that no goppi process runs the alias, then use the removal below.
- `LOCAL_RUN_CLAIM_INVALID`: the newest record cannot be read as one goppi wrote. Keep it for
  inspection.
- `LOCAL_RUN_CLAIM_EXHAUSTED`: one alias was started 1,024 times without finishing. Inspect the run
  with `goppi run show --run <alias> --human` before starting it again.

A killed controller leaves its generation unreleased. The next cycle on the same host finds no
process with that ID, takes the alias over with the next generation and recovers the run; an
unreleased generation followed by a newer one records such a takeover. The same holds after a crash
or a power loss. A controller that stopped while the cleanup of its workload was pending releases
the alias too. That attempt's journal still names its owner, so the next cycle starts no new attempt
before it: it stops at that attempt with `EXECUTION_BUSY` while the owner process lives, or, for a
Pi runner attempt that left no observation, already at the stage audit with
`LOCAL_RUN_INVENTORY_PRESENCE_INVALID`, which no restart clears. In a long-lived host such as an MCP
server or a Pi session the owner is that host's own process: end it before the next cycle, which
then recovers the attempt as far as its journal allows. A release that could not be written leaves
the alias held, for other processes, until its process claims the alias again or ends.

Remove `.goppi/run-claims/<alias>` by hand only after confirming that no goppi process runs or is
starting the alias: when the recorded process ID now belongs to another program, when the recorded
host is this computer under an earlier name and the recorded process no longer runs here, when that
host's goppi has ended for good, or to reset an invalid or exhausted claim. The claim is not
evidence, and the run's records stay as they are, but removing it while a goppi process holds the
alias lets a second one start beside it. The claim assumes that one host name is one process-ID
namespace, as goppi's other owner checks do, and an earlier goppi version that runs the same alias
at the same time does not take it; its units still meet the attempt journal's owner check and
`RUN_ALREADY_RESERVED`.

## Send a diagnostic bundle

When a run needs outside help, `goppi run diagnose --run <alias>` prints a bundle built to be
shareable:

```sh
goppi run diagnose --run <alias> --human
goppi run diagnose --run <alias> --json > bundle.json
```

It carries the tool and host versions, the project configuration digest, the run id, the sealed
plan and execution identity, the workspace namespace, the snapshot digests, the storage state and
its reason codes, and the result schema and classification when a result exists.

It carries nothing else, and that is a property of the shape rather than of a redaction pass. Every
field is declared as a digest, an enumerated value or a version string, the shape rejects any
undeclared field instead of passing it through, and nothing is spread from a parsed artifact. A
prompt, a model answer, a verifier transcript, an environment value or a credential has no field to
arrive in. The bundle states this in its own `redaction` line, so the statement travels with the
artifact rather than living only here.

The bundle is identifiers, not evidence. It lets someone else line your run up against their own
records; it does not let them read your results.

## Reclaim disk

There is no retention command. Removal is manual, and the distinction that matters is between
evidence and scratch.

**Retain these together for recorded runs.** `.goppi/workspaces`, `.goppi/native-attempts`,
`.goppi/aa-pairs`, `.goppi/runs`, `.goppi/evidence`, `.goppi/evalset`, `.goppi/proposals`,
`.goppi/native-plans`, `.goppi/docker-plans` and the original `.goppi/local-integrity` key are parts
of the record. A completed A/A invocation still authenticates its enrolled frozen harness before
replaying a result; explicit finalization performs the same check. Deleting its workspace snapshot
breaks both operations. Starting a different alias does not restore the old enrolled snapshot.

**Disposable derived cache only.** Independently confirmed rebuildable entries in `.goppi/cache`
may be removed after all evaluations have stopped. This does not include published harness trees,
attempt journals, A/A artifacts, locks or publication temporaries found elsewhere in `.goppi/`.
An unfamiliar directory or a finished run is not evidence that its contents are disposable.

**Copies of executables.** Goppi keeps copies of the programs that it runs in
`goppi-<user ID>-executables`, in a temporary directory outside the project. Projects that use the
same temporary directory share them. They are not evidence, and Goppi does not remove them.
[Copies of executables](https://github.com/ntts9990/goppi/blob/main/docs/EXECUTION_BOUNDARIES.md#copies-of-executables)
tells you where they are and how to remove them. You can also remove `.goppi/native-runtime/`, which
only 0.0.5 and earlier used.

Decide the retention scope and preserve a verified backup before discarding a recorded run. There
is no prune command or automatic reference-aware deletion. Do not delete just its workspace,
evidence, result or reservation: that leaves surviving records with missing authenticated inputs,
and a reservation without a result looks like an interrupted run. Preserve shared artifacts needed
by retained runs; do not infer exclusive ownership from a directory name.

## Limits you will meet, and what they mean

Read queries run under explicit budgets rather than reading whatever is on disk. When one is
reached the query says so in its reason codes instead of returning a partial answer as if it were
complete.

| Limit | Value | Reason code |
| --- | --- | --- |
| Single small artifact | 64 KiB | `artifact_too_large` |
| Single query artifact | 8 MiB | `artifact_too_large` |
| Total bytes read per query | 64 MiB | `query_read_budget_exceeded` |
| Run directory entries scanned | 10,000 | `run_directory_entry_limit_exceeded` |
| Directory scan time | 5,000 ms | `run_inventory_scan_limit_exceeded` |

A listing that hits an inventory limit reports assessment `indeterminate`. Treat that as "this
listing is not the whole story", not as "these are all the runs". Page with `--limit` and
`--cursor` rather than raising expectations of a single call.
When the alias directory was fully enumerated but per-run reads hit the byte budget, a returned
cursor continues with a fresh budget. The failed alias is retried on that page after earlier
successful items, or shown with its explicit budget error when it is the first item. An incomplete
directory scan has no safe cursor.
The first budget-failed alias is already present on that page; the cursor advances past it to avoid
repeating the same failure forever. Inspect that alias directly with `goppi run show --run <alias>`
if its state must be checked again. This read does not execute the run.

Paid cycle recovery has a separate inventory-read boundary. A new plan must fit at most 10,000
planned runner case × arm × repeat units across the stages it can reach, counting the repeated
explore partition at both same-batch and held-in. Before a cycle reads existing observations,
transport waits and resume replays, their three directories share a 50,000-entry allowance, a
cooperative 30-second scan deadline and a 64 MiB total read budget. Non-JSON entries count toward
the entry allowance. A transport-wait record has a 4 MiB write/read ceiling. These are operational
limits, not extra evaluation samples or a guarantee of complete memory admission. A blocked
filesystem syscall cannot be interrupted by the cooperative deadline.

If an unfinished run exceeds a cycle inventory limit, preserve its alias, all `.goppi/` records and
original integrity key. The cycle must not discard entries, infer zero cost, or re-dispatch consumed
attempts. A read-only diagnosis may still show the reservation while actual resume refuses; reconcile
possible charges before considering a separate bounded recovery path. Raising an inspection limit
does not grant execution authority. A completed authenticated result remains readable without
re-running the live inventory scan.

A separate budget governs publication recovery: when a leftover temporary file names a process that
is still alive, the scan waits for that writer and eventually refuses with
`PUBLICATION_SCAN_BUDGET_EXHAUSTED`, as it does when a stalled disk keeps a write from finishing
within the scan's 30-second stop. That is a refusal to publish, not a claim that the path is
corrupt, and it clears once the other writer exits or the disk recovers.

Paid cycles now reject plans above the runner-unit ceiling before reservation, but do not reserve
all storage or memory before dispatch. A schema-valid workload below that ceiling can still produce
an artifact above the normal 8 MiB single-artifact query limit or exceed the 64 MiB cycle/query
aggregate read budget. A resource refusal preserves evidence already published, but it does not
establish that the whole run finalized and never authorizes automatic re-dispatch. The native
reservation and receipt envelope bound is one local writer/reader guarantee, not a global capacity
guarantee for results, observations, waits or replay aggregates.

## Disaster recovery, in order

1. **Read before writing.** `goppi doctor --human`, then `goppi config migrate --check --human`.
   Neither changes anything.
2. **Confirm the key arrived.** `goppi run list --human`. If many runs are `invalid` with
   `integrity_material_unavailable`, `.goppi/local-integrity/` probably did not come with the
   restore. `goppi report --run <alias>` then refuses with `LOCAL_INTEGRITY_KEY_MISSING`.
   Recover it from the backup; nothing else recovers it.
3. **Triage run by run.** `complete` runs are readable evidence. Resume only a resultless v3
   reservation whose marker and three private inventory directories authenticate, using its sealed
   plan digest and a human spending decision. v3 reservations with unavailable inventory coverage
   are not resumable; preserve `.goppi/` and its integrity key and inspect possible prior charges
   before choosing a new alias. Each comparison run of goppi 0.0.6 or earlier is `invalid` in this
   version. Inspect it with the version that started it. `invalid` can also mean a required
   approved case or process-source artifact no longer verifies. The query reason is a category,
   not a repair instruction; preserve the original evidence and inspect the local command
   failure code before restoring a verified backup.
4. **Do not repair by hand.** Artifacts are digest-sealed. An edited file does not become valid
   again; it becomes a file that fails its digest, and the failure will be reported at the least
   convenient moment. Restore the artifact from the backup or accept its loss.

## What this runbook does not cover

Multi-tenant operation is out of scope: role-based access, approver identity, audit trail retention
and per-tenant retention policy are decisions the owner has not yet made, and the current build is
a single-project local store with no notion of tenants. Nothing here should be read as a claim that
shared-service operation is supported.

Native is the default trusted-local backend. Its owned attempt journal and published harness trees
must be backed up with `.goppi/native-plans` and the original local integrity key. Recovery never
signals PID/PGID values read from disk; ambiguous started attempts are not re-executed. Native
process-group cleanup excludes descendants that escape the group. Inspect stored state before a
new alias. See [Native evaluation](LOCAL_NATIVE_EVALUATION.md). Docker plans and cleanup remain on
the explicit `cycle --docker-plan` path.

## Selected baseline observation archives

Product baseline observations can be archived and restored read-only using
[observation storage commands](OBSERVATION_STORAGE.md). These commands exclude
execution keys and grants and do not replace the whole-project backup procedure
above. The storage diagnostic lists unreferenced candidates without authorizing
or performing deletion.
