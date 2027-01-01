# Claude Code versions

This guide is for maintainers. It gives the rule for the Claude Code versions that Goppi runs, and
the procedure to add a version. You do not need a Claude account or an API key for the procedure.
Users find the accepted versions in the [support matrix](SUPPORT_MATRIX.md#claude-code-versions).

## The rule

Goppi keeps a list of tested versions in `src/runner/claude-code-native-versions.ts`. A new native run
starts only with a version on this list. The rest of the product code takes the versions from it. The
release gate pins the oldest and the newest version of the list in `scripts/release-gate.mjs` and runs
both ([agent run](release/RELEASE_GATE.md#agent-run)). Step 4 below changes these pins.

The rule is not a minimum version, for these reasons:

- Goppi reads the tool list, the stream events and the sign-in report of the CLI. A later version can
  change these without notice.
- npm gets new versions often. A test of one version does not show how the next one operates.
- The cost of the list is low. To add a version is one line and one test run.

A stored record can name a version that is not on the list. Goppi reads and verifies that record, but it
starts no new run with that version. If you remove a version from the list, its records stay readable.

`claude_code_2_1_341_native` is the name of the run protocol, not of the CLI version. Do not rename it for
a new version. Make a new protocol name only when Goppi must start the CLI or read its output in a
different way.

## Compare a new version

Compare the new version with the newest version on the list, after step 3 of the procedure below. To see
what the CLI gets and prints, make a short script that keeps its arguments, starts the CLI and keeps its
standard output. Build Goppi, and give the script as `--executable` to a baseline run in a room without a
network (step 5). An administrator setting in that room, `ANTHROPIC_BASE_URL` in
`/etc/claude-code/managed-settings.json`, sends the model request to a fake provider that keeps it.

This table shows the result for the first and the last version of the current list. `2.1.341` was
compared with `2.1.354` on macOS arm64, and `2.1.354` with `2.1.355` and `2.1.355` with `2.1.356` on
Linux x64:

| Checked item | `2.1.341` | `2.1.356` | Effect on Goppi |
| --- | --- | --- | --- |
| Output of `--version` | `2.1.341 (Claude Code)` | `2.1.356 (Claude Code)` | Same format |
| Flags that Goppi uses, in `--help` | Present, but for `--max-turns`. `--system-prompt-file` is there only as `--system-prompt[-file]` | Same; only the help text of `--strict-mcp-config` changed | None. The tests of step 5 use the two flags |
| Sequence and keys of the stream events | Baseline | Same | None |
| `tools` in the `init` event | `StructuredOutput` only | `StructuredOutput` only | None |
| `apiKeySource` in the `init` event | `ANTHROPIC_API_KEY` | `ANTHROPIC_API_KEY` | None |
| Other `init` fields | Baseline | Other `capabilities`, two more built-in plugins, another order of `slash_commands` | Goppi does not use them |
| Model request body | Baseline | Same, but for the version text | None |
| Failed request (HTTP 401, 429, 500, 529) with `CLAUDE_CODE_MAX_RETRIES=0` | One request, then a `result` event with the status | Same | Goppi sets this value. Without it, the CLI repeats the request until the time limit of the case |
| Size of the executable, macOS arm64 | 313,691,088 bytes | 339,644,816 bytes | Below the limit; see step 2 |
| Size of the executable, Linux x64 | 300,528,488 bytes | 326,394,544 bytes | Below the limit; see step 2 |

## Add a version

Use the Node.js version of `.nvmrc`. Do not change your own Claude Code: do not use `npm install -g`.

1. Install the new version in a new folder.

   ```sh
   CLI_DIR="$(mktemp -d)"
   npm install --prefix "$CLI_DIR" @anthropic-ai/claude-code@<version>
   node "$CLI_DIR/node_modules/@anthropic-ai/claude-code/install.cjs"
   ```

   npm 12 does not run install scripts by default. The second command runs the script of Claude Code.

2. Compare the size of the executable with `CLAUDE_CODE_MAX_EXECUTABLE_BYTES` (536,870,912 bytes) in
   `src/runner/claude-code-native-versions.ts`. Goppi refuses a larger file. Each platform has its own
   file. For `2.1.356`, the Linux arm64 package is the largest (350,611,610 bytes unpacked).

   ```sh
   wc -c < "$CLI_DIR/node_modules/.bin/claude"
   for platform in darwin-arm64 darwin-x64 linux-arm64 linux-x64; do
     npm view "@anthropic-ai/claude-code-$platform@<version>" name dist.unpackedSize
   done
   ```

   When a file comes near the limit, increase the limit in a separate change. Write the new file sizes
   in its comment, and measure the time that Goppi needs for one case.
3. Add the version to `CLAUDE_CODE_NATIVE_VERSIONS`, oldest first. If it is the newest version, change
   `CLAUDE_CODE_NEWEST_NATIVE_VERSION` also. Correct the file sizes in the comment of
   `CLAUDE_CODE_MAX_EXECUTABLE_BYTES`.
4. If the oldest or the newest version of the list changed, change its pin in `AGENT_RUN.claude` in
   `scripts/release-gate.mjs`: `version`, the version in `url`, and `sha256`. The release gate runs on
   Linux x64. Take the SHA-256 from the npm package for that platform, on any computer:

   ```sh
   PIN_DIR="$(mktemp -d)"
   npm pack --pack-destination "$PIN_DIR" @anthropic-ai/claude-code-linux-x64@<version>
   tar -xzf "$PIN_DIR"/*.tgz -C "$PIN_DIR"
   shasum -a 256 "$PIN_DIR/package/claude"
   curl -fsSL https://downloads.claude.ai/claude-code-releases/<version>/manifest.json
   ```

   The `checksum` of `linux-x64` in the last output must be the same value: the gate downloads the file
   from that address, not from npm. A test of the quick checks fails while the pins and the list are
   different. It does not compare the SHA-256 with a file; the gate does that.
5. Run the real-CLI tests. They give Goppi the file of step 1 itself, not a script that starts it. Goppi
   reads its profile, makes its private copy and starts the copy, as in a real run. The only addition is
   the address of a fake provider on the loopback device. The key is fake and the HOME is private, so
   the tests do not read your login. The fake provider answers with a long thinking, then text, then
   the output tool, as a model often does. The CLI prints one event for each of these blocks, and many
   progress lines for the thinking.

   The tests run only in a process that cannot connect to another address. They try it first, and stop
   when the connection is possible. On macOS, `sandbox-exec` blocks the network:

   ```sh
   sandbox-exec -p '(version 1)(allow default)(deny network-outbound)
     (allow network-outbound (remote ip "localhost:*"))' \
     env GOPPI_CLAUDE_LOOPBACK_ISOLATED=1 \
     GOPPI_CLAUDE_BIN="$CLI_DIR/node_modules/.bin/claude" \
     pnpm exec vitest run \
       tests/application/baseline-discovery.test.ts \
       tests/application/live-execution/native-cycle.test.ts \
       -t "installed Claude CLI" --maxWorkers=1
   ```

   On Linux, `bwrap` (the `bubblewrap` package) makes a room that has only the loopback device. The room
   has an empty HOME and none of your environment variables. Your home folder is not visible, but for the
   folders that the command names. `/tmp` in the room is the new folder `$ROOM`, which keeps the temporary
   path short. `unshare --net` does not work on Ubuntu 24.04 and later: AppArmor
   blocks it. In the room, a program cannot start `bwrap` and cannot make a namespace. Thus the tests also
   show that Claude Code starts on a computer without bubblewrap. Do not remove
   `--ro-bind /dev/null /usr/bin/bwrap`. The command needs bubblewrap 0.8 or later in `/usr/bin`.

   ```sh
   NODE_ROOT="$(dirname "$(dirname "$(realpath "$(command -v node)")")")"
   ROOM="$(mktemp -d)"
   mkdir "$ROOM/home"
   bwrap --ro-bind / / --ro-bind /dev/null /usr/bin/bwrap --dev /dev --proc /proc --tmpfs "$HOME" --bind "$ROOM" /tmp \
     --ro-bind "$NODE_ROOT" "$NODE_ROOT" --ro-bind "$CLI_DIR" "$CLI_DIR" --bind "$PWD" "$PWD" \
     --unshare-net --unshare-pid --unshare-user --disable-userns --die-with-parent --clearenv \
     --setenv HOME /tmp/home --setenv TMPDIR /tmp --setenv LANG C.UTF-8 \
     --setenv PATH "$NODE_ROOT/bin:/usr/bin:/bin" \
     --setenv GOPPI_CLAUDE_LOOPBACK_ISOLATED 1 \
     --setenv GOPPI_CLAUDE_BIN "$CLI_DIR/node_modules/.bin/claude" \
     node node_modules/vitest/vitest.mjs run \
       tests/application/baseline-discovery.test.ts \
       tests/application/live-execution/native-cycle.test.ts \
       -t "installed Claude CLI" --maxWorkers=1
   ```

6. Make sure that six tests passed: the baseline, the refused key (also the refused
   payment and the unknown model), the overloaded provider (HTTP 529),
   the case that the model refuses, the case at its turn limit and the paired comparison. A skipped test is not a pass. Record the version, the operating system and the commit.
7. If a test fails, remove the version from the list and put the earlier pin of step 4 back. Do not make
   a check weaker to accept a version. If the CLI changed its tools or its output, change the runner and
   its tests in a separate review.
8. Write the version in the [support matrix](SUPPORT_MATRIX.md#claude-code-versions), in both READMEs, in the
   install command of [Claude native execution](BASELINE_DISCOVERY.md#claude-native-execution) and in
   `CHANGELOG.md`. A test compares these documents, but not `CHANGELOG.md`, with the list. Correct the
   comparison table in this guide and the versions in the Linux test record by hand.
9. Run the checks of `CONTRIBUTING.md`. Delete the folders of steps 1 and 4. On Linux, also run
   `chmod -R u+rwX "$ROOM"` and then `rm -rf "$ROOM"`.

## What the procedure does not show

- The fake provider does not check a real key, billing, rate limits or answer quality.
- The tests do not include the settings, plugins and hooks that an administrator installs. These apply
  to each Claude Code run on that computer, also with `--safe-mode`.
- A test on one operating system does not show the result on another one.
