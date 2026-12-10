# Optional Linux x64 validation in Codespaces

Use this source-only guide for a separate validation session. It does not create a
Codespace, start a GitHub job, change billing, or establish a passing platform result.
The [local quality runner](LOCAL_CI.md) remains the owner of verification commands.
Do not weaken assertions, extend product deadlines, or substitute a focused test pass
for full acceptance.

## Choose the environment

Create a Codespace from the reviewed Goppi commit only when ready to run it. In
[GitHub's creation options](https://docs.github.com/en/codespaces/developing-in-a-codespace/creating-a-codespace-for-a-repository),
check the branch/commit, payer and available machine types. Start with the smallest
available machine suitable for diagnosis; record its resources rather than assuming
it matches an Actions runner. Use the default development container; this alternative
adds no repository prebuild or automatic setup/test command. Model credentials are
not needed for these tests.

Check actual architecture inside the Codespace. A machine name or core count does not
prove x64. The following blocks use Bash in the repository root. Start a dedicated
terminal, and stop if any prerequisite fails:

```bash
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
test "$(uname -s)" = Linux
test "$(uname -m)" = x86_64
test "$(id -u)" -ne 0
```

Select the Node version in `.nvmrc` with the environment's installed version manager
(for nvm: `nvm install && nvm use`). Enable the existing Corepack pnpm shim if needed
with `corepack enable pnpm`; Corepack reads `packageManager` from this checkout.
Do not accept a different runtime just because the container already has Node.
If the default image lacks these tools, resolve setup first using the
[default-container documentation](https://docs.github.com/en/codespaces/setting-up-your-project-for-codespaces/adding-a-dev-container-configuration/introduction-to-dev-containers).

```bash
test "$(node -p 'process.platform + "/" + process.arch')" = linux/x64
test "$(node -p 'process.versions.node')" = "$(cat .nvmrc)"
test "pnpm@$(pnpm --version)" = "$(node -p 'require("./package.json").packageManager')"
command -v /usr/bin/time
command -v timeout
command -v zsh
test -z "$(git status --porcelain --untracked-files=all)"
pnpm install --frozen-lockfile --ignore-scripts
umask 077
mkdir -p qa-evidence
GOPPI_X64_EVIDENCE="$(mktemp -d "$PWD/qa-evidence/codespaces-x64.XXXXXX")"
export GOPPI_X64_EVIDENCE
git rev-parse HEAD > "$GOPPI_X64_EVIDENCE/source-commit.txt"
git rev-parse 'HEAD^{tree}' > "$GOPPI_X64_EVIDENCE/source-tree.txt"
{
  date -u
  uname -a
  node -p 'JSON.stringify({node:process.version,platform:process.platform,arch:process.arch,cpus:require("node:os").availableParallelism(),visibleMemory:require("node:os").totalmem()})'
  pnpm --version
  cat /etc/os-release
  cat /proc/1/comm
  df -h . /tmp
  for resource in /sys/fs/cgroup/cpu.max /sys/fs/cgroup/memory.max; do
    printf '\n%s\n' "$resource"
    if test -r "$resource"; then cat "$resource"; else printf 'not available\n'; fi
  done
} > "$GOPPI_X64_EVIDENCE/environment.txt"
printf 'Evidence: %s\n' "$GOPPI_X64_EVIDENCE"
```

The visible CPU/memory values are observations, not guaranteed capacity or absence of
contention. Keep the Codespace size fixed during comparison. PID 1 must reap exited
children for parent-loss tests; if those checks fail, inspect the container setup as
explained in [Local CI](LOCAL_CI.md#linux-validation-inside-a-container).
Do not dump environment variables or copy local `.env` files into diagnostic logs.

## Diagnose before a full run

The following bounded slice covers the broad timeout pattern previously seen on
hosted x64. Build first, then compare two and one workers on the **same host and
commit**, preserving both exit codes. The second run has warmer caches: this is a
screening comparison, not proof that worker count caused a timing difference.

```bash
pnpm run build > "$GOPPI_X64_EVIDENCE/build.log" 2>&1
GOPPI_X64_TESTS=(
  tests/application/baseline-verifier-controls-adversarial.test.ts
  tests/application/legacy-terminal-closure.test.ts
  tests/binding/paired-trajectory.test.ts
  tests/application/live-execution/native-cycle.test.ts
  tests/application/baseline-verifier-controls.test.ts
  tests/application/baseline-harness-prerequisite.test.ts
)
for workers in 2 1; do
  status=0
  timeout --signal=TERM --kill-after=15s 10m \
    /usr/bin/time -v pnpm exec vitest run "${GOPPI_X64_TESTS[@]}" --maxWorkers="$workers" \
    > "$GOPPI_X64_EVIDENCE/workers-$workers.log" 2>&1 || status=$?
  printf '%s\n' "$status" > "$GOPPI_X64_EVIDENCE/workers-$workers.exit"
  if test "$status" -ne 0; then break; fi
done
test "$status" -eq 0
```

The first failure stops the comparison. The 10-minute diagnostic ceiling does not
change any product or test deadline; exit 124/137 is incomplete work, not a pass.
After a timeout, inspect owned processes and cleanup before starting another run;
the wrapper does not prove every detached descendant stopped.
Read the logs and exit files before continuing. A failure is diagnostic evidence,
not permission to suppress a test, grow every timeout, or blindly rerun full CI.
Compare per-test durations, peak memory and CPU time; investigate interrupted work
and cleanup if timeouts occur. A focused pass does not validate all x64 behavior.

## Run complete acceptance when the diagnostic is understood

Keep the source unchanged and use the existing selector-free gate. Do not set
`GOPPI_ACCEPTANCE_TARBALL`, `GOPPI_ACCEPTANCE_SCENARIOS` or `GOPPI_ACCEPTANCE_REPEATS`.
The runner rejects them rather than silently accepting partial coverage.

```bash
test "$(cat "$GOPPI_X64_EVIDENCE/workers-2.exit")" -eq 0
test "$(cat "$GOPPI_X64_EVIDENCE/workers-1.exit")" -eq 0
test "$(git rev-parse HEAD)" = "$(cat "$GOPPI_X64_EVIDENCE/source-commit.txt")"
test -z "$(git status --porcelain --untracked-files=all)"
status=0
GOPPI_PREVIEW_EVIDENCE_DIR="$GOPPI_X64_EVIDENCE/retained-package" \
  pnpm run quality:acceptance > "$GOPPI_X64_EVIDENCE/acceptance.log" 2>&1 || status=$?
printf '%s\n' "$status" > "$GOPPI_X64_EVIDENCE/acceptance.exit"
git status --porcelain --untracked-files=all > "$GOPPI_X64_EVIDENCE/source-after.txt"
test "$(git rev-parse HEAD)" = "$(cat "$GOPPI_X64_EVIDENCE/source-commit.txt")"
test ! -s "$GOPPI_X64_EVIDENCE/source-after.txt"
test "$status" -eq 0
```

Record the actual stage results, passed/skipped tests, source commit/tree and package
hashes. `retained-package/summary.json` and its tarball identify preview's installed
bytes; check the other installed-flow hashes before claiming all flows used the same
package. Follow [Releasing](RELEASING.md) for release evidence: a Codespaces result
alone is neither publication authority nor proof that a different Actions host works.
A failed or unfinished gate leaves x64 acceptance unverified.

## Save evidence and stop the environment

Download the private evidence directory before deleting a Codespace. From your local
machine, `gh codespace stop --codespace NAME` stops the selected instance; verify its
state afterwards. Closing a browser tab alone does not stop compute. Stopped
Codespaces still use storage; delete an unneeded instance only after its work and
logs have been preserved. See GitHub's [lifecycle guidance](https://docs.github.com/en/codespaces/developing-in-a-codespace/stopping-and-starting-a-codespace)
and [billing rules](https://docs.github.com/en/billing/concepts/product-billing/github-codespaces).
Included quota and remaining usage must be checked on the actual payer's account;
this guide makes no assumption that the run is free.
