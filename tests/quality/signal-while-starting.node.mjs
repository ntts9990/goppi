import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { EventEmitter, once } from "node:events"
import { access, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { runStages, stageTerminationGraceMs } from "../../scripts/quality.mjs"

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

/** Node code that is true once `path` exists. */
const exists = (path) => `require("node:fs").existsSync(${JSON.stringify(path)})`

const stageCode = {
  /** Ignores `signal`, and on the first one sends the second to the owner. */
  deaf: (signal, directory) => `
    let first = true
    process.on(${JSON.stringify(signal)}, () => {
      if (!first) return
      first = false
      process.kill(Number(process.env.OWNER_PID), ${JSON.stringify(signal)})
      require("node:fs").writeFileSync(${JSON.stringify(join(directory, "second"))}, "")
    })
    require("node:fs").writeFileSync(${JSON.stringify(join(directory, "ready"))}, "")
    setInterval(() => {}, 1000)`,
  ending: () => "",
  next: () => idle,
}

/**
 * A quality runner of `stages` that lists each stage it starts. When a stage named `ending` exits,
 * the runner signals the owner before it learns of the exit itself, and waits until the signal has
 * reached this process: at once from itself, or through the recorder, which then says so.
 */
function runnerSource({ stages, signal, directory, recorded, timeoutMs }) {
  return `
    import childProcess from "node:child_process"
    import { createRequire, syncBuiltinESMExports } from "node:module"
    const require = createRequire(import.meta.url)
    const owner = ${recorded ? "process.ppid" : "process.pid"}
    const { spawn } = childProcess
    childProcess.spawn = (command, args, options) => {
      const child = spawn(command, args, options)
      const name = options.env.STAGE
      require("node:fs").appendFileSync(${JSON.stringify(join(directory, "started"))}, name + " " + child.pid + "\\n")
      if (name === "ending") child.once("exit", () => {
        process.kill(owner, ${JSON.stringify(signal)})
        while (${recorded === true} && !${exists(join(directory, "forwarded"))})
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5)
      })
      return child
    }
    syncBuiltinESMExports()
    const { runStages } = await import(${JSON.stringify(qualityUrl)})
    await runStages(${JSON.stringify(
      stages.map((name) => ({
        label: name,
        command: process.execPath,
        args: ["-e", stageCode[name](signal, directory)],
        timeoutMs,
        environment: { STAGE: name },
      })),
    )}.map((stage) => ({ ...stage, environment: { ...stage.environment, OWNER_PID: String(owner) } })),
      { log() {}, stdio: "ignore", forceDelayMs: 1_000 })
      .catch((error) => {
        process.exitCode = error.signal === "SIGINT" ? 130 : error.signal === "SIGTERM" ? 143 : 1
      })
  `
}

/** The recorder around the runner; it says when it has forwarded a signal to the runner. */
function recorderSource(directory, runner) {
  return `
    import { writeFileSync } from "node:fs"
    const kill = process.kill
    process.kill = (pid, signal) => {
      const sent = kill.call(process, pid, signal)
      if (pid < 0) writeFileSync(${JSON.stringify(join(directory, "forwarded"))}, "")
      return sent
    }
    const { main } = await import(${JSON.stringify(recorderUrl)})
    await main(["--output-dir", ${JSON.stringify(join(directory, "records"))}, "focused", "--",
      process.execPath, ${JSON.stringify(runner)}])
  `
}

function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error.code === "ESRCH") return false
    throw error
  }
}

const present = (path) =>
  access(path).then(
    () => true,
    () => false,
  )

/** Run `stages` under the owner to its end, and check what every interruption has in common. */
async function interruptedRun({ stages, signal, recorded, timeoutMs = 120_000 }, check) {
  // A stage that reaches its limit gets SIGTERM from the runner, and its result is a timeout.
  const timesOut = timeoutMs < 60_000
  const directory = await mkdtemp(join(tmpdir(), "goppi-signal-"))
  const started = async () =>
    (await readFile(join(directory, "started"), "utf8").catch(() => ""))
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split(" "))
      .map(([name, pid]) => ({ name, pid: Number(pid) }))
  let owner
  // Only a hang reaches this limit.
  const limit = setTimeout(() => owner?.kill("SIGKILL"), 60_000)
  try {
    const runner = join(directory, "runner.mjs")
    const recorder = join(directory, "recorder.mjs")
    await writeFile(runner, runnerSource({ stages, signal, directory, recorded, timeoutMs }))
    await writeFile(recorder, recorderSource(directory, runner))
    owner = spawn(process.execPath, [recorded ? recorder : runner], { cwd: root, stdio: "ignore" })
    const closed = once(owner, "close")
    if (stages.includes("deaf") && !timesOut) {
      while (owner.exitCode === null && !(await present(join(directory, "ready"))))
        await new Promise((resolve) => setTimeout(resolve, 5))
      owner.kill(signal)
    }
    const [code, endedBy] = await closed
    assert.equal(endedBy, null, "the signal ended the owner, which left its stage")
    assert.equal(code, timesOut ? 1 : signal === "SIGINT" ? 130 : 143)
    await check({ directory, started: await started() })
    for (const { name, pid } of await started()) assert.ok(!alive(pid), `${name} is left`)
    if (recorded) {
      const [record] = await readdir(join(directory, "records"))
      const result = await readFile(join(directory, "records", record, "result.json"), "utf8")
      assert.equal(JSON.parse(result).status, "interrupted")
    }
  } finally {
    clearTimeout(limit)
    // `ending` has exited by itself; the others run until something stops them.
    for (const { name, pid } of await started())
      if (name !== "ending" && alive(pid)) process.kill(pid, "SIGKILL")
    await rm(directory, { recursive: true, force: true })
  }
}

for (const recorded of [false, true])
  for (const signal of ["SIGINT", "SIGTERM"]) {
    const skip = process.platform === "win32"
    const owner = recorded ? "the recorder" : "the quality runner"
    test(`a second ${signal} to ${owner} leaves no stage that ignores the first`, { skip }, () =>
      interruptedRun({ stages: ["deaf", "next"], signal, recorded }, async (run) => {
        assert.ok(await present(join(run.directory, "second")), "the second signal was sent")
        assert.deepEqual(
          run.started.map(({ name }) => name),
          ["deaf"],
        )
      }),
    )
    test(`no stage starts after a ${signal} to ${owner} in the moment a stage ends`, { skip }, () =>
      interruptedRun({ stages: ["ending", "next"], signal, recorded }, (run) =>
        assert.deepEqual(
          run.started.map(({ name }) => name),
          ["ending"],
        ),
      ),
    )
    test(
      `a ${signal} to ${owner} in the moment the last stage ends still interrupts`,
      { skip },
      () => interruptedRun({ stages: ["ending"], signal, recorded }, () => {}),
    )
  }

test(
  "a signal to the quality runner while it stops a timed-out stage leaves no stage",
  {
    skip: process.platform === "win32",
  },
  () =>
    // The limit is long enough for the stage to start listening first.
    interruptedRun(
      { stages: ["deaf", "next"], signal: "SIGTERM", timeoutMs: 3_000 },
      async (run) => {
        assert.ok(await present(join(run.directory, "second")), "the signal was sent")
        assert.equal(run.started.length, 1)
      },
    ),
)

const stage = (code, timeoutMs = 60_000) => ({
  label: "stage",
  command: process.execPath,
  args: ["-e", code],
  timeoutMs,
})

for (const [outcome, stages, expected] of [
  ["success", [stage(""), stage("")], undefined],
  ["a failure", [stage("process.exit(3)"), stage("")], /failed \(exit 3\)/],
  ["a timeout", [stage(idle, 50), stage("")], /timed out/],
  ["an interruption", [stage(idle), stage("")], /interrupted by SIGTERM/],
])
  test(`the runner listens for signals once and stops listening after ${outcome}`, async () => {
    const signalSource = new EventEmitter()
    const listeners = () => ["SIGINT", "SIGTERM"].map((name) => signalSource.listenerCount(name))
    const during = []
    const run = runStages(stages, {
      log: () => during.push(listeners()),
      stdio: "ignore",
      signalSource,
    })
    if (outcome === "an interruption") signalSource.emit("SIGTERM")
    if (expected === undefined) await run
    else await assert.rejects(run, expected)
    assert.ok(during.length > 0)
    for (const counts of during) assert.deepEqual(counts, [1, 1])
    assert.deepEqual(listeners(), [0, 0])
  })

test("the runner forces a stage to stop after the grace period that the recorder doubles", async (t) => {
  assert.equal(stageTerminationGraceMs, 5_000)
  const signalSource = new EventEmitter()
  const timers = t.mock.method(globalThis, "setTimeout").mock
  const run = runStages([stage(idle)], { log() {}, stdio: "ignore", signalSource })
  const before = timers.callCount()
  signalSource.emit("SIGTERM")
  const delays = timers.calls.slice(before).map((call) => call.arguments[1])
  await assert.rejects(run, /interrupted by SIGTERM/)
  assert.deepEqual(delays, [stageTerminationGraceMs])
})
