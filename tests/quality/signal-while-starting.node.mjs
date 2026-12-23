import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../..", import.meta.url))
const qualityUrl = new URL("../../scripts/quality.mjs", import.meta.url).href
const recorderUrl = new URL("../../scripts/record-verification.mjs", import.meta.url).href
const idle = "setInterval(() => {}, 1000)"

/** Both owners start their child in its own process group, so the child outlives a dead owner. */
const owners = {
  "the quality runner": () => `
    const { runStages } = await import(${JSON.stringify(qualityUrl)});
    await runStages([{ label: "starting", command: process.execPath,
      args: ["-e", ${JSON.stringify(idle)}], timeoutMs: 120_000 }], { log() {}, stdio: "ignore" })
      .catch((error) => {
        process.exitCode = error.signal === "SIGINT" ? 130 : error.signal === "SIGTERM" ? 143 : 1;
      });
  `,
  "the recorder": (output) => `
    const { main } = await import(${JSON.stringify(recorderUrl)});
    await main(["--output-dir", ${JSON.stringify(output)}, "focused", "--",
      process.execPath, "-e", ${JSON.stringify(idle)}]);
  `,
}

/** Signal the owner in the same turn in which it starts its child. */
function signalOnStart(signal) {
  return `
    import childProcess from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    const { spawn } = childProcess;
    childProcess.spawn = (command, args, options) => {
      const child = spawn(command, args, options);
      if (args.includes(${JSON.stringify(idle)})) {
        console.log("child-pid=" + child.pid);
        process.kill(process.pid, ${JSON.stringify(signal)});
      }
      return child;
    };
    syncBuiltinESMExports();
  `
}

for (const [owner, source] of Object.entries(owners)) {
  for (const [signal, exitCode] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ]) {
    test(`${signal} that arrives while ${owner} starts its child still stops the child`, {
      skip: process.platform === "win32",
    }, async () => {
      const output = await mkdtemp(join(tmpdir(), "goppi-signal-while-starting-"))
      let childPid
      try {
        const run = spawnSync(
          process.execPath,
          ["--input-type=module", "-e", `${signalOnStart(signal)}${source(output)}`],
          // Only a hang reaches this limit.
          { cwd: root, encoding: "utf8", timeout: 60_000 },
        )
        childPid = Number(/child-pid=(\d+)/.exec(run.stdout)?.[1])
        // At the limit spawnSync sends SIGTERM, which must not stand in for the lost signal.
        assert.ifError(run.error)
        assert.ok(Number.isSafeInteger(childPid) && childPid > 0, run.stderr)
        assert.equal(run.signal, null, `${owner} died and left its child`)
        assert.equal(run.status, exitCode, run.stderr)
        assert.throws(() => process.kill(childPid, 0), { code: "ESRCH" })
      } finally {
        if (childPid) {
          try {
            process.kill(childPid, "SIGKILL")
          } catch {}
        }
        await rm(output, { recursive: true, force: true })
      }
    })
  }
}
