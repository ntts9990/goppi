# Execution and isolation boundaries

**English** · [한국어](EXECUTION_BOUNDARIES.ko.md)

What native and Docker execution trust and enforce, which forms of a provider key the stored-output
leak check finds, and how the Docker route times, stops and concludes its containers. The
[support matrix](SUPPORT_MATRIX.md) owns the supported versions and platforms.

## Evaluated runners

Runner support is narrower than agent access. New native baseline and paired model calls use Pi
`1.8.0` with an explicit OpenAI-compatible HTTPS endpoint, or the opt-in Claude Code `2.1.341`
account profile. Pi `0.84.4` and `1.3.0` records remain readable. These versions cannot start or
resume work. Historical Claude preview records also remain readable. New calls through that
preview are refused before credential resolution or grant consumption.

An existing Claude Code session can run the installed Goppi CLI and read its result in that session.
The CLI accepts an evaluation spec or external patch created there without a Goppi model call.
Configured MCP reads evidence by default. It has no draft or patch submission tool. This access
does not make Claude Code an evaluated runner. A separate `evalset generate` call uses only the
selected OpenAI-compatible endpoint. See the [support and trust matrix](SUPPORT_MATRIX.md).

## Native and Docker trust

Native execution is a trusted local process on macOS and Linux. It enforces time and output limits,
but does not provide memory, CPU, PID, filesystem, or network isolation. A native Claude run gives
the CLI access to the selected existing account directory and host network. Goppi does not read
or copy account tokens. Pi runs give the evaluated process a provider key in its environment and
network access (a bridge network on the Docker route). That process can read the key and send it
anywhere. Goppi's Pi key leak check reads only the output it stores: a run whose stored
output holds the key stops with `CREDENTIAL_LEAK_DETECTED` before that output is kept. It finds
the key as written, in any letter case, as hex (including conventional offset-column dumps),
UTF-16, or base64 starting anywhere in the encoded text, inside up to two layers of JSON or percent
escapes, split by line breaks, terminal escape codes, spaces, punctuation, or zero-width characters,
cut short by up to three characters at either end, either half of an `id.secret` key on its own,
and split where one stream ends and the next begins. A terminal control sequence can be arbitrarily
long; if its introducer lies outside the bounded boundary scan, the check reports an incomplete
scan and the output is withheld or the run stops instead of passing it. It does not find a key cut
shorter, split by other text or across more than two streams, encoded another way (such as base32,
gzip, or `\x` escapes), or encrypted. WSL2
may run the Linux path, but has not been verified; native Win32 is refused. The explicit Docker
route provides
stronger resource isolation while still trusting the host, operator, and Docker daemon. It creates
every container with `--pull never` from the local image it inspected, so an image removed in the
meantime fails the create instead of being pulled with the Docker CLI's registry credentials; this
needs Docker CLI 20.10 or later. Its receipts hash a container's output as the bytes the process
wrote. An acceptance test's output, and an isolated JSON producer's invalid output kept as failure
evidence, are stored as those bytes; the verdict is read from them only when they are UTF-8 and is
`invalid_output` otherwise, and output that is not UTF-8 ends any other role's run as that role's
failure. A task-world Pi attempt keeps its candidate's output as those bytes too, in its local
attempt journal; a task result shows only its state, size and digest. When that output holds a
provider credential the attempt's gateway was given, in a form the leak check above finds, or its
scan cannot complete, only its digests are kept; a fixture attempt's gateway in this build is given
none, and an attempt
whose gateway held one would not be evaluated (`provider_profile_not_enabled`), because its patch
and acceptance-test output are stored unchecked. Other values, such as a secret the repository
holds, are not filtered, so treat the evidence directory as privately as the repository. Output
an executor held when it stopped before recording it is not kept.

## Historical producer checkpoints

Historical isolated producer checkpoints remain byte-exact and readable. A v1 checkpoint predates
the authenticated credential-scan pass, so live resume stops with
`PRODUCER_CREDENTIAL_SCAN_UNATTESTED`; offline views leave the stored result unchanged and report
that stage as `source_binding: unavailable` with `incomplete_scored_source`.

## Docker time limits and container lifecycle

Its evaluation, diagnostic, and acceptance-test containers count the workload time limit from the
container's start, so a slow start does not use it up. Docker's start CLI does not say when the
container started or when its process ended, so Goppi follows the container's own events from its
creation (`docker events --since`) and both enforces and judges the limit itself: it sends the start
only once Docker has replayed the container's `create` event within the Docker CLI limit, arms the
limit when the `start` event arrives, counts it on its own monotonic clock, and clears it at the
`die` event. A run is a `timeout` only when the limit fired before the `die` event and before the
caller or the output consumer stopped it, so a `timeout` can fall short of the limit by the events'
few milliseconds of delivery: in 120 measured Docker Desktop starts the `start` event reached Goppi
a median 2.2 ms and at most 18.3 ms after the workload's first output, never before it. A run the
limit stopped can run past it by that delay and its kill: at most the Docker CLI limit when the kill
works, and otherwise until the removal or last kill described below, or recovery, stops it. Waiting
for the start is bounded by the larger of the Docker CLI and workload limits, and Docker Desktop's
hold of a bind-mounted container's start falls within that wait, never within the limit: it was
measured at up to 4.2 s in 120 starts, 6.85 s and 7.9 s in earlier measurements, 30.10 s in an
installed end-to-end run, and 17.1 s behind another start held 50.8 s. A run whose start event does
not come in time, or whose event watcher ends first, is stopped at once. It is recorded as
`start_failed` only on proof that Docker never started it: no start was sent, the watcher saw the
container removed without a start, or Docker reported the start failed. Otherwise it is
`transport_failed`, because a workload that may have started never had its limit. The attached start
call is capped at that wait plus the workload limit, and the watcher ends at its `--until`, set by
Docker's clock from the container's creation to cover the start wait, the workload limit, the
Docker calls around them and the wait for a late OOM report below, even if Goppi dies; every
other Docker call, such as image and mount inspection, create, kill, and remove, has its own Docker
CLI limit. A created container is started
only while Docker still reports it as the attempt's, by name, image and labels, and not yet started.
One Docker reports as another's or as already started is never started: a v1 or v2 run answers
`CONTAINER_IDENTITY_MISMATCH` and kills the attempt's own container if it runs, leaving it to
recovery, and a v3 or v4 run's mount check answers `MOUNT_POLICY_MISMATCH`, removes the attempt's
own container and records the attempt `interrupted_before_start`. A malformed answer is
`CONTAINER_IDENTITY_MISMATCH` in every version, and a v1 or v2 run whose look fails or finds no
container sends no start and is recorded as `start_failed`. A run is concluded only after its
container is observed stopped or Docker confirms its removal: one still running after its kill, or
one Docker cannot inspect, is removed, and one that never started is removed before it is concluded,
because Docker can still process the start it was sent (5 of 12 starts landed 8-1,084 ms after their
start call was killed). Docker reports such a late start as an event before the removal's, so a run
that started between the last inspection and the removal is recorded as `transport_failed`, not
`start_failed`. Its receipt has no start time, which Docker never reported, so a reader that counts
started runs by that time, such as the local A/A assurance, counts it as not started. A process that
ended with exit status 137, SIGKILL's, which Goppi did not send, is recorded as `oom` only when Docker
reports the OOM kill. Docker reports it only when it handles containerd's separate OOM event, which
can follow the exit: Docker 24 and later then set `State.OOMKilled` and write an `oom` event, and
earlier versions write only the event. So Goppi keeps such a stopped container for up to 2 s and
takes Docker's `oom` event for it as the report, which ends the wait; a task's Pi attempt watches no
events and waits the 2 s. Without the event it looks once more for `State.OOMKilled` of the same
run, then removes the container. A kill Docker still does not explain is recorded as
`killed_cause_unknown`, never as `completed`: the OOM killer whose report Docker lost, another
process on the host, or the workload's own exit status 137. A process that exits with another
status keeps its own exit, even when Docker reports an OOM kill in its container only after the
first inspection. To find a cause, look for an OOM kill in the kernel log of the machine that runs
the containers (`journalctl -k` or `dmesg` on Linux; Docker Desktop's virtual machine on macOS) and
for another client stopping containers. A Docker cycle whose workload needs more memory needs a new
run with a higher `resources.memory_bytes`; a task's Pi attempt has a fixed memory limit. Without an
observed end nothing is recorded: the container gets one last kill and the attempt is left to
recovery, and if that kill fails too it can keep running until recovery. Each Docker call uses the
daemon the Docker context names at that moment, so switching the context during a run or before its
recovery can make another daemon's missing container look like an end: the attempt is then concluded
and later recoveries no longer look at it, while its container on the first daemon keeps running, a
v1 or v2 agent with its key and network, until it is stopped by hand. A process started after the
host name changed treats attempts recorded under the old name as another host's and only reads them.
