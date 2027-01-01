# Execution and isolation boundaries

**English** · [한국어](EXECUTION_BOUNDARIES.ko.md)

What native and Docker execution trust and enforce, which forms of a provider key the stored-output
leak check finds, and how the Docker route times, stops and concludes its containers. The
[support matrix](SUPPORT_MATRIX.md) owns the supported versions and platforms.

## Evaluated runners

Runner support is narrower than agent access. New native baseline and paired model calls use Pi
`1.8.0` with an explicit OpenAI-compatible HTTPS endpoint, or the opt-in Claude Code profile with an
API key and a [tested version](SUPPORT_MATRIX.md#claude-code-versions). Pi `0.84.4` and `1.3.0`
baseline records remain readable. These versions cannot start or
resume work. Historical Claude preview baseline records also remain readable. New calls through that
preview are refused before credential resolution or grant consumption.

An existing Claude Code session can run the installed Goppi CLI and read its result in that session.
The CLI accepts an evaluation spec or external patch created there without a Goppi model call.
Configured MCP reads evidence by default. It has no draft or patch submission tool. This access
does not make Claude Code an evaluated runner. A separate `evalset generate` call uses only the
selected OpenAI-compatible endpoint. That command is
[not ready for use](FIRST_OWN_EVALUATION.md#explicit-extra-model-call). See the
[support and trust matrix](SUPPORT_MATRIX.md).

`goppi external` records results from a runner that Goppi does not start. Its profile,
`external_declared_v1`, is not an evaluated runner, and no Goppi plan accepts it. The runner, model
and reviewer stay operator declarations. Goppi checks the attached bytes and runs the declared
verifier as trusted local code. See [External run import](EXTERNAL_RUN.md).

## Native and Docker trust

Native execution is a trusted local process on macOS and Linux. It enforces time and output limits,
but does not provide memory, CPU, PID, filesystem, or network isolation. It does not stop the
evaluated process from reading the project's private evaluation data and signing keys; see
[Where a native process runs](#where-a-native-process-runs). Native Claude runs and Pi runs give the
evaluated process a provider key in its environment and
network access (a bridge network on the Docker route). That process can read the key and send it
anywhere. Goppi starts Claude Code with an empty private HOME and does not name your Claude settings
folder. This keeps your settings and login out of the run, but it is not filesystem isolation.
Settings, plugins and hooks that an administrator installed on the computer still apply. Claude Code
also applies the settings that your organization set for it on the server of the provider. They can
start hooks and change the effort or the number of retries. Goppi does not see this.
**On Linux, a hook that an administrator or your organization set gets the provider key.** On macOS,
Goppi sets `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1`, so Claude Code removes the key from the environment
of its subprocesses. Do not rely on this setting alone. On Linux, Claude Code does not start with this
setting if bubblewrap is not installed, so Goppi does not set it there.
Goppi's provider key leak check reads only the output it stores: a run whose stored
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
none. A live attempt's gateway holds the provider key, and the candidate never does.
`goppi task evaluate` evaluates the patch of a live attempt only when the model turn is complete and
the gateway's credential scan is clean. The patch and the acceptance-test output themselves are
stored unchecked. Other values, such as a secret the repository
holds, are not filtered, so treat the evidence directory as privately as the repository. Output
an executor held when it stopped before recording it is not kept.

## Where a native process runs

A native process has the permissions of the user. Goppi does not stop it from reading the project.
The project holds private evaluation data and signing keys below `.goppi/`. The steps below keep
the process from meeting these files by accident. They are not a read barrier.

Goppi starts each native runner and verifier in a new run directory outside the project. The verifier
of `goppi assessment paired-grade` is an exception: it starts in the project directory. The version
check of Claude Code is also different. It runs in a new directory `goppi-claude-version-…` in the
first place that can be used: `TMPDIR`, then `/tmp`, then `/var/tmp`. It gets no provider key. If
`TMPDIR` is in the project, this check also runs in the project. For each run directory, these rules
apply:

- The run directory is `goppi-<user ID>/<16 hexadecimal digits>` below a temporary directory. Goppi
  uses `TMPDIR`, then `/tmp`, then `/var/tmp`. It uses the first place that is outside the project,
  gives a short path, has space, and permits execution. So a model can run a script that it writes.
- The run directory holds the working directory, `HOME`, and the directory that `TMPDIR`, `TMP`
  and `TEMP` name. No parent of these directories is the project.
- The run directory holds a `package.json` with only the `type` that the project uses, such as
  `module`. Node reads a `.js` file in the same way as before. The file has no name or path of the
  project.
- The run directory holds a copy of the harness snapshot. Goppi changes each harness path in the
  arguments and environment to the path of the copy.
- Goppi removes each directory that is in the project from `PATH`.
- Only the user can open the run directory. Goppi refuses a `goppi-<user ID>` directory that is a
  link, or that other users can open.
- `goppi-<user ID>` cannot be listed (mode `0300`). A process that climbs from its working directory
  and lists each parent gets an error there. It does not see the names of other runs.
- The working directory, `HOME` and `TMPDIR` are at most 48 bytes long. A socket name of 54 bytes
  below them is within the macOS limit of 104 bytes.
- Node looks for packages in each `node_modules` directory above a file. Goppi does not use a place
  that has a `node_modules` above the run directory. An example is `/tmp/node_modules`, which other
  users can make. For a copy of an executable, Goppi also looks for a `package.json` above it.

### Copies of executables

Goppi runs a copy of the evaluated executable and its pinned libraries. An executable that Goppi
verifies in a protected system path runs in place.

- The copies are in `goppi-<user ID>-executables`. Goppi uses `TMPDIR` when it is set, then
  `/var/tmp`, then `/tmp`. It uses the first place that is outside the project, has space, and
  permits execution. On macOS, `TMPDIR` is usually set.
- A verifier can be a script or a program of its own. Its copy is in the directory `verifiers`
  there, which cannot be listed. A process that knows the exact path can read it.
- All projects of the user share a copy. One copy of Node.js 26.15.1 for Linux x64 has 154 MB. Other
  CLIs can be larger. Each new version of a tool adds a copy.
- Goppi does not remove copies. The system can remove old files from these directories. When they
  are removed depends on the system. A copy in `/var/tmp` usually stays after a restart.
- To remove the copies, make sure that no Goppi run is active. Run `chmod -R u+rwX` on
  `goppi-<user ID>-executables`, then `rm -rf`. Goppi writes a new copy when it needs one.
- When you kill Goppi while it copies, the directory `new-<UUID>` of that copy stays there. It can be as
  large as the executable. Later runs do not use it and do not remove it. The same steps remove it.
- On macOS, the first start of a new copy of a large executable takes some seconds.

### When a run directory is removed

Goppi removes the run directory after the process group ends. This also works when the project was
moved or removed during the run. Goppi removes only the directory that it made for that attempt. If
it cannot recognize or remove the directory, the directory stays. The result of the run stays too,
and its cleanup is recorded as pending.

A run directory can stay in these cases:

- **Goppi and its supervisor process were both killed.** The evaluated program can still run then. The
  next `goppi` process that runs this project with the same `TMPDIR` looks at the process group of
  the program. While a process of that group is alive, the directory stays and the cleanup is pending.
  After that, the next `goppi` process removes the directory and records the cleanup as complete.
  Goppi does not end the program. A child that made its own process group or a new session is not in
  the group, so the directory can be removed while that child runs. A shell makes such groups with
  `set -m; command &`.
- **Only the supervisor process was killed.** The directory stays while that `goppi` process lives.
  The next one does the same as above.
- **Goppi cannot tell whether the program ended.** The directory stays, and a warning with `Goppi:`
  on standard error gives its path, the reason, and when you can remove it. This happens when the
  record `.goppi/native-attempts/<attempt>/workload.json` is missing or damaged, or when the run was
  in another container. Goppi 0.0.6 did not write this record. A run that was killed as it started
  also has none.
- **The computer started again, and the system removed the directory.** Then no directory is left, but
  the cleanup stays pending. Goppi records it as complete only when it can see that the run ended on
  this computer.
- **Two computers have the same host name and use the same project and the same `TMPDIR`.** Goppi
  cannot tell the computers apart. When a run on one of them was killed, the next `goppi` process on
  the other one can remove its directory while the program still runs. Give each computer its own
  `TMPDIR`.
- **The records of the attempt are gone, or the host name changed.** Goppi then cannot tell that the
  run is dead. The directory stays until the system or you remove it.
- **Goppi was killed while it made the directory, or at the last step of its removal.** The directory
  then has no owner file, and stays.

`rm -rf` cannot list `goppi-<user ID>`. To remove it by hand, make sure that no Goppi run is active.
Then run `chmod 700` on it first.

### What this does not stop

- The process can open the project by its absolute path, or search the disk for it. A Pi run gives
  the model the `read` and `bash` tools, so the model can do the same.
- Other files in the temporary directory stay visible to a listing, such as `ls /tmp`. Examples are a
  project that is in `/tmp`, and the task records that Goppi writes to `goppi-task-output-*`. Keep
  projects out of `/tmp`, and out of each directory above your `TMPDIR`.
- The parent processes of the run can have the project path in their arguments or as their working
  directory. The process can read both from the process table. On Linux it can also read them from
  `/proc/<process ID>/cmdline` and `/proc/<process ID>/cwd`. The environment of Goppi is in
  `/proc/<process ID>/environ`. It can hold the project path and your provider keys.
- The arguments of a verifier can hold grading code. Another native process that runs at the same
  time can read them from the process table.
- A path stays in the arguments or environment when Goppi, Pi or the evaluated CLI is in the
  project. Keep them outside the project.
- The mode of `goppi-<user ID>` does not stop a process that changes the mode. It does not stop the
  root user. A process that knows the name of another run directory can open it. That directory holds
  a harness copy and the files that its process wrote.
- Goppi looks for `node_modules` and `package.json` above a run only before the start. A user who can
  write to `/tmp` can make one after that. Set `TMPDIR` to a directory below your home directory to
  prevent this. The path must be short.
- A process can change a copy of an executable. Goppi does not run a changed copy. `goppi cycle`
  then refuses with `EXECUTION_CONFLICT`. Remove the copies as described above.
- A child that starts a new session can stay alive after the run. Goppi does not end it.

### When a run does not start

Goppi does not start the run inside the project when it finds no other place. The code is
`RUN_DIRECTORY_UNAVAILABLE`, and no attempt is reserved. The run directory and the copy of the
executable each need a directory that you can write to. Its file system must have free space and
permit execution (not mounted `noexec`). The run directory also needs a short path. Set `TMPDIR` to
such a directory, and run the same command again.
If a `node_modules` or `package.json` above each place is the cause, the message names them. Remove
them, or set `TMPDIR` to a different directory. `goppi baseline execute` checks this before it uses
the grant. If the place goes away during a baseline run, Goppi stores the result as partial.

The message names each place that has no free space. Sometimes Goppi cannot write during a run
because no space is left, or a process fails and writes an error such as `ENOSPC` on standard error.
Then a warning with `Goppi:` on standard error names the place. For a process, this is the place of
its run directory. The process can have filled a different one, and Goppi does not know that. The
warning does not change the result. If the process does not write this error, Goppi cannot know it.

### When a harness needs files of the project

A harness runs from its copy. An import that finds a file in the project, but not in the harness,
would fail there. The failure would count against the harness. Goppi looks for these imports before
the first run, and refuses with `HARNESS_IMPORT_OUTSIDE`. It starts no runner and reserves no
attempt. The message names the file and the import. An example is a package from the `node_modules`
of the project or of a directory above it.

- Put a package and its dependencies in the harness, below the directory of the file that imports
  it. For `harness/tools/task-runner.mjs`, this is `harness/tools/node_modules`. The snapshot
  accepts only regular files, so copy the package. Do not link it. Goppi refuses a harness that has a
  symbolic link or a hard link, and names the first one that it finds.
- Put other code in a harness file, and import it with a relative path.
- If TypeScript uses an import only as a type, write `import type`.

For a baseline, make a new plan and prepare it with a new run alias.

For a comparison, the next step depends on the proposal:

- If the proposal came from a baseline and you changed the harness, first run a new baseline. This can
  cost money. Then make a new proposal from it with `goppi propose draft --run <new baseline>`.
- In other cases, import the proposal again.

Then seal a new plan and use a new run alias.

Goppi reads the JavaScript and TypeScript files that the task runner or the Pi extensions load, and
the scripts of Pi skills. It does not run them. It does not refuse the modules that Pi gives to an
extension. An import that also finds nothing in the project is not refused. It fails in the run, as
before. A relative path that leaves the harness, such as `../../lib/x.js`, also fails in the run, as
before: the harness runs from a copy, and the file is not beside the copy.

Goppi does not find these cases. They fail in the run, and the failure counts against the harness:

- The code computes the name of the import, or writes it with an escape sequence.
- The code gives `require`, or the function from `createRequire`, another name or passes it on. An
  example is `const load = require`.
- The code gets `createRequire` from a call of `require`, and gives its function a name. An example is
  `const load = require("module").createRequire(process.cwd() + "/x"); load("lib")`.
- The code opens the project file itself, for example with `readFile` and a relative path.
- A script in a different language, such as a shell script, uses the project file.

### Records of earlier versions

This section describes how the current version reads baseline records. A later `0.0.x` version can stop
reading them; see [Versions and compatibility](../README.md#versions-and-compatibility). The current
version already refuses each comparison run of `0.0.6` or earlier with `VERSION_NOT_READ`. Read such a run
with the version that made it.

Stored requests, receipts and sealed plans keep their formats. Goppi reads the records that an
earlier version wrote below `.goppi/native-attempts/`. It does not use or remove the `work`, `home`
and `tmp` directories that an earlier version left there. Goppi no longer reads or writes
`.goppi/native-runtime/`, and does not remove it. You can remove that directory.

You can read the results of an interrupted run whose harness or verifier needs files of the project.
Goppi refuses to continue that run.

### When a verifier needs files of the project

Goppi 0.0.5 and earlier ran the verifier in the project. A verifier that found files of the project
from there does not find them now. Goppi looks for this before it calls a model, and refuses with
`VERIFIER_IMPORT_OUTSIDE`. The message names the files. Goppi reads these texts and does not run them:

- the code that Node gets with `-e` or `-p`
- the modules that Node gets with `-r`, `--import` or `--loader`
- an argument that is a relative path to a file or a directory, such as
  `../../../../tools/grade.mjs` or `--rubric=../../../../tools/rubric.json`
- a script for Node that is the executable

`goppi baseline check-verifier` also refuses to show a stored result of such a verifier. It does not
change or remove the result. To correct the verifier, do one of these:

- Put all code in the one verifier file.
- Use an absolute path in the code, for example
  `require("/absolute/path/of/your/project/node_modules/lodash")`.
- Some packages have only `exports` in their package.json, for example `cac`. The path of the package
  does not load them. Use
  `require("node:module").createRequire("/absolute/path/of/your/project/package.json")("cac")`.
- Make Node the executable, and give the script as an absolute path in the arguments.

An absolute path tells the process where the project is. Then make a new plan with the changed
verifier, and use a new run alias.

Goppi does not find these cases. They fail after the model calls:

- Goppi 0.0.5 did not find the file either. An example is `./rubric.cjs` beside the verifier file.
- The code computes the name of the import.
- The code gives `require`, or the function from `createRequire`, another name or passes it on. An
  example is `const load = require`.
- The code gets `createRequire` from a call of `require`, and gives its function a name. An example is
  `const load = require("module").createRequire(process.cwd() + "/x"); load("lib")`.
- The code opens a file itself with a relative path, for example with `readFile`.
- A different program starts Node, for example `env node -e …` or a shell script.
- The code of the verifier starts Node again, for example with `spawn` or `Worker`.
- The verifier starts a script of the harness, and the script imports a package of the project.
- The code is in a different language.
- The code is in a text that the verifier runs, for example with `new Function`.
- An argument has the path in a longer text, for example in JSON.
- The code is a bundle that leaves a project package out, and a minifier changed the name `require`.
- The code has the shape of a browserify bundle, but you wrote or changed it by hand. Then a module
  can be empty, or can get the `require` of Node.
- The code is a browserify bundle, and divides an object directly, as in `{…}/2`. Goppi can then miss a
  `require` after it.

When such a verifier stops with an error, its units are missing and the cycle is `incomplete`. A
verifier that catches the error can give a wrong grade. To find these cases without a model call, run
`goppi baseline check-verifier` for a new baseline.

Goppi also refuses some verifiers that can run:

- The code computes the path in `createRequire(…)`, or uses `require.resolve(…, { paths })`. Goppi
  cannot read that path, so it cannot check the verifier, and the message says this. Write the
  absolute path as text in `createRequire(…)`.
- The code loads a project package with `try`, and works without it. Goppi cannot know that the grade
  stays the same. Remove that code, or use one of the ways above.
- The code has a `require` or an `import` of a project package that never runs. Remove it.
- An argument is only a text for the verifier, but it is also the relative path of a project file.
  Change the text.
- The code is in a function that has its own parameter `require`, as in an AMD module or a development
  bundle from Parcel. Goppi cannot know whether the function gets the `require` of Node. Make a
  bundle with esbuild, rollup, webpack or browserify.
- The code is a browserify bundle with all its modules, but Goppi cannot be sure of that. A minifier
  can cause this, for example when it uses the name `require` again or writes the modules as arrow
  functions. Other causes are two files with the same text, a module that exports nothing, a module
  that passes `require` on, and a regular expression that has the word `require`. Use the bundle without the minifier, or make it with esbuild.

Other bundles from these four tools that have all their modules are not refused. Goppi refuses a
bundle that leaves a project package out when the name `require` is still in its code. To find the
other cases before a model call, run `goppi baseline check-verifier`.

### The Docker route

On the Docker route, the container of the evaluated model gets one directory of the project: the
harness snapshot, read-only. Goppi does not mount the project or `.goppi/`. The model cannot open
the hidden answers or the signing keys. `/proc/self/mountinfo` in the container shows the host path
of the snapshot, but not the contents of the project. `goppi baseline` has only the native route.

### Private data access in a result

A result shows whether the evaluated program could read the private data. The private data are the
hidden answers and the signing key. The human output has one line, `Private data access`. The JSON
output has one field, `private_data_access`:

| Value | When Goppi shows it |
| --- | --- |
| `possible` | The run was native. This includes Pi, Claude Code, fixed programs and each baseline. |
| `blocked` | The run was a Docker run of `goppi cycle` or `goppi aa`. |
| `unknown` | The record does not tell. An example is a Docker run that has no runner receipt. |

- These commands show it: `goppi cycle`, `report`, `measure`, `gate`, `run show`,
  `baseline execute`, `baseline inspect` and `aa`. The MCP tools that return the same views have the
  field too, and so does `goppi try --json`. Other commands do not show it, for example `goppi task`,
  `goppi try --human`, `goppi assessment` and `run verify-paired`. `run show` shows it only for a run
  with a stored result. Read a missing value as `unknown`.
- `goppi report --cost-records` does not show it. That report reads only the records file that you give.
- When one comparison has more than one value, Goppi shows the worst: `possible`, then `unknown`,
  then `blocked`.
- The value is a fact, not a verdict. It does not change the comparison result or the exit code. It
  does not say that the program read the data.
- Claude Code runs are `possible`, although Goppi turns off the tools of Claude Code. That is a
  setting of the evaluated program, not a boundary of the system.
- `blocked` is about the files that Goppi gives to the container of the model. Goppi does not look
  for private data in the image, in the harness or on the network that the container can reach. If
  the answers are there, the model can read them. A container of a Pi run has a network, so it can
  also reach a file server on your computer or in your local network. The value is also not about the
  verifier. A verifier that runs code from an answer has the expected result near
  that code.
- Goppi computes the value from the stored record each time. The stored formats do not change, and
  the baseline records of earlier versions show it too.

## The installed eosa

`goppi try` and `goppi gate` find the installed `eosa` and run it to check a comparison (policy v3). Goppi
looks in the absolute directories of `PATH` in their order, and then in `.local/bin` in your
home directory. It runs the file itself, without a shell, in `/`. No other Goppi command starts `eosa`.

For a Docker comparison with policy v3, `goppi gate` does not start `eosa`, because there is no
export for it yet. The gate then exits with 3 (`export_unsupported_backend`), also if the result is
`better`.

It does not run an `eosa` from these places:

- the working directory, the Git repositories around it, the project and the record that it checks
- a `node_modules` directory, because `npx` puts one in front of `PATH`
- a file or a directory that belongs to another user, or that every user can write. Goppi accepts a
  directory such as `/tmp`, where users cannot replace the files of other users

This applies to the file and to each link on the way to it. If one of these directories holds the
home directory of your account, Goppi refuses only an `eosa` directly in that directory.

`eosa` gets only `HOME`, a fixed `PATH`, and fixed language and Python settings. It does not get a
provider key, a proxy setting or `PYTHONPATH`. Goppi limits its time and its output. If it stops
`eosa`, it also stops the programs that `eosa` started in the same process group. Ctrl-C does not
reach `eosa`, so `goppi try` and `goppi gate` stop it.

Goppi cannot stop these cases:

- A program that runs as your user can replace `eosa`, or put another `eosa` in a directory of `PATH`
  outside the project. Goppi does not check who made the file.
- A file can change between the check and the start.
- A group can write a directory, for example on a shared computer. Goppi accepts this, because on
  Ubuntu your own group can write the directory where uv puts `eosa`.
- In a Linux user namespace, for example in a sandbox, Goppi cannot see which other user owns a file.
  It accepts these files.
- If the system ends Goppi with SIGKILL, `eosa` continues until it finishes.
- `eosa` runs as your user and is not isolated. It can read your files and use the network.
- The answer shows what `eosa` calculated from the record. It does not show that the run occurred.

Goppi does not use a shim of a tool manager that is a link to a program with another name. A shim that
reads its own environment variables possibly does not start. If you run Goppi as root, it refuses an
`eosa` that belongs to your usual user. In these cases, install `eosa` with uv as the user who runs
Goppi.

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
own container and records the attempt `interrupted_before_start`. A v4 attempt is recorded so only
when Docker's evidence shows that its container never ran; otherwise it is
`outcome_unknown_after_start`. A malformed answer is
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
recovery, and if that kill fails too it can keep running until recovery. A new attempt records the
Docker context name and the daemon's engine ID before it creates anything. Its later Docker calls,
also those of its recovery, use that context and check the engine ID before and after each call. If
the context now names another daemon, or the ID cannot be read, Goppi answers `DOCKER_UNAVAILABLE`
and does not conclude the attempt from that answer. The container on the first daemon can keep
running, a v1 or v2 agent with its key and network, until the context names that daemon again and
recovery ends it, or until it is stopped by hand. An unfinished attempt recorded before this check
existed is only read, not recovered. A process started after the
host name changed treats attempts recorded under the old name as another host's and only reads them.
