import { execFileSync, spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { once } from "node:events"
import { createReadStream, createWriteStream } from "node:fs"
import { mkdir, open, rename, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { finished } from "node:stream/promises"
import { fileURLToPath } from "node:url"
import {
  gateNames,
  parseArguments as parseQualityArguments,
  stageTerminationGraceMs,
} from "./quality.mjs"
import { createVerificationSnapshot } from "./quality-receipt.mjs"

const root = fileURLToPath(new URL("..", import.meta.url))
const qualityScript = fileURLToPath(new URL("./quality.mjs", import.meta.url))
const schema = "goppi.development_verification_result.v1"
const usage =
  "Usage: node scripts/record-verification.mjs [--output-dir DIR] LABEL -- COMMAND [ARG ...]"

function parse(args) {
  let outputDirectory = join(root, "qa-evidence/verification-runs")
  let remaining = args
  if (args[0] === "--output-dir") {
    if (!args[1]) throw new Error(usage)
    outputDirectory = resolve(args[1])
    remaining = args.slice(2)
  }
  const separator = remaining.indexOf("--")
  if (separator !== 1 || !/^[a-zA-Z0-9:_-]{1,80}$/.test(remaining[0] ?? "") || remaining.length < 3)
    throw new Error(usage)
  return { outputDirectory, label: remaining[0], command: remaining.slice(2) }
}

async function writeRecord(path, value) {
  const temporary = `${path}.${randomUUID()}.tmp`
  let handle
  try {
    handle = await open(temporary, "wx", 0o600)
    await handle.writeFile(`${JSON.stringify(value)}\n`)
    await handle.sync()
    await handle.close()
    handle = undefined
    await rename(temporary, path)
  } finally {
    await handle?.close().catch(() => {})
    await rm(temporary, { force: true }).catch(() => {})
  }
}

async function digestFile(path) {
  const digest = createHash("sha256")
  let bytes = 0
  for await (const chunk of createReadStream(path)) {
    digest.update(chunk)
    bytes += chunk.length
  }
  return { sha256: digest.digest("hex"), bytes }
}

function exitStatus(code, signal, requestedSignal) {
  if (requestedSignal || signal === "SIGINT" || signal === "SIGTERM") return "interrupted"
  return code === 0 ? "passed" : "failed"
}

/**
 * Whether a command is a verification run to record (true), a listing to run without a record
 * (false), or a command to refuse (an error). A quality:<gate> label is that gate's own record: it
 * needs a run of scripts/quality.mjs, past any node flags, whose arguments scripts/quality.mjs
 * reads as that whole gate. Every other label records whatever its command runs.
 */
export function isVerificationRun(label, command) {
  if (!label.startsWith("quality:")) return true
  const script = command.findIndex((arg, index) => index > 0 && !arg.startsWith("-"))
  if (script === -1 || resolve(root, command[script]) !== qualityScript) {
    const gate = label.slice("quality:".length)
    if (gateNames.includes(gate))
      throw new Error(`${label} records only runs of node scripts/quality.mjs ${gate}.`)
    return true
  }
  const run = parseQualityArguments(command.slice(script + 1))
  if (label !== `quality:${run.gate}`)
    throw new Error(
      `${label} cannot record the ${run.gate} gate; its label is quality:${run.gate}.`,
    )
  if (run.ciStage !== undefined)
    throw new Error(
      `${label} records whole gates, and one CI stage is not a gate; run node scripts/quality.mjs acceptance --ci-stage=${run.ciStage} directly.`,
    )
  return !run.list && !run.ciStages
}

export async function main(args, options = {}) {
  const { outputDirectory, label, command } = parse(args)
  // Listing a gate is not a verification run.
  if (!isVerificationRun(label, command)) {
    const child = spawn(command[0], command.slice(1), { cwd: root, stdio: "inherit", shell: false })
    const [code] = await once(child, "close")
    process.exitCode = code ?? 1
    return
  }
  const runId = randomUUID()
  const runDirectory = join(outputDirectory, runId)
  await mkdir(runDirectory, { recursive: true, mode: 0o700 })
  const resultPath = join(runDirectory, "result.json")
  const logPath = join(runDirectory, "output.log")
  const gateIdentity = createHash("sha256")
    .update(JSON.stringify([label, command]))
    .digest("hex")
  const started = performance.now()
  const record = {
    schema,
    run_id: runId,
    label,
    command,
    status: "running",
    started_at: new Date().toISOString(),
    finished_at: null,
    duration_ms: null,
    exit_code: null,
    signal: null,
    source: {
      git_head: null,
      start_digest: null,
      end_digest: null,
      toolchain_digest: null,
      dependencies_digest: null,
    },
    test_counts: null,
    log: null,
  }
  await writeRecord(resultPath, record)
  try {
    const before = await createVerificationSnapshot({ root, gateIdentity })
    record.source.git_head = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: root,
      encoding: "utf8",
    }).trim()
    record.source.start_digest = before.source
    record.source.toolchain_digest = before.toolchain
    record.source.dependencies_digest = before.dependencies
    await writeRecord(resultPath, record)
    let child
    let childClosed = false
    let logFailure
    let forceKill
    let terminating = false
    const signalChild = (signal) => {
      if (child?.pid === undefined || childClosed) return
      try {
        if (process.platform === "win32") child.kill(signal)
        else process.kill(-child.pid, signal)
      } catch (error) {
        if (error.code !== "ESRCH") child.kill(signal)
      }
    }
    const beginTermination = (signal) => {
      if (terminating) return
      terminating = true
      signalChild(signal)
      // The quality runner owns detached stages. Let its force-cleanup window finish
      // before the recorder kills the runner and loses access to that stage group.
      const grace = options.forceDelayMs ?? stageTerminationGraceMs
      forceKill = setTimeout(() => signalChild("SIGKILL"), grace * 2)
      forceKill.unref?.()
    }
    const log = (options.createLogStream ?? createWriteStream)(logPath, {
      flags: "wx",
      mode: 0o600,
    })
    log.on("error", (error) => {
      logFailure ??= error
      if (child !== undefined && !childClosed) {
        child.stdout?.resume()
        child.stderr?.resume()
        beginTermination("SIGTERM")
      }
    })
    let requestedSignal
    const onInterrupt = () => {
      requestedSignal = "SIGINT"
      beginTermination("SIGINT")
    }
    const onTerminate = () => {
      requestedSignal = "SIGTERM"
      beginTermination("SIGTERM")
    }
    // Listen before the check exists. A signal that arrives while it starts would otherwise end
    // this process alone and leave the detached check running.
    process.on("SIGINT", onInterrupt)
    process.on("SIGTERM", onTerminate)
    let code
    let signal
    try {
      child = spawn(command[0], command.slice(1), {
        cwd: root,
        stdio: ["inherit", "pipe", "pipe"],
        shell: false,
        detached: process.platform !== "win32",
      })
      child.once("close", () => {
        childClosed = true
      })
      if (logFailure !== undefined) beginTermination("SIGTERM")
      const forward = (target) => (chunk) => {
        target.write(chunk)
        if (logFailure !== undefined) return
        if (!log.write(chunk)) {
          const source = target === process.stdout ? child.stdout : child.stderr
          source.pause()
          log.once("drain", () => source.resume())
        }
      }
      child.stdout.on("data", forward(process.stdout))
      child.stderr.on("data", forward(process.stderr))
      ;[code, signal] = await once(child, "close")
    } finally {
      process.off("SIGINT", onInterrupt)
      process.off("SIGTERM", onTerminate)
      clearTimeout(forceKill)
      log.end()
      try {
        await finished(log)
      } catch (error) {
        logFailure ??= error
      }
    }
    if (logFailure !== undefined)
      throw new Error("verification log write failed", { cause: logFailure })
    record.log = { path: "output.log", ...(await digestFile(logPath)) }
    const after = await createVerificationSnapshot({ root, gateIdentity })
    record.source.end_digest = after.source
    record.status =
      before.digest !== after.digest
        ? "verification_changed"
        : exitStatus(code, signal, requestedSignal)
    record.exit_code = code
    record.signal = requestedSignal ?? signal
    process.exitCode =
      record.status === "passed"
        ? 0
        : record.status === "verification_changed"
          ? 1
          : record.status === "interrupted"
            ? record.signal === "SIGINT"
              ? 130
              : 143
            : code && code > 0
              ? code
              : 1
  } catch (error) {
    record.status = "failed"
    process.exitCode = 1
    console.error(`verification recording failed: ${error.message}`)
  } finally {
    record.finished_at = new Date().toISOString()
    record.duration_ms = Math.round(performance.now() - started)
    await writeRecord(resultPath, record)
    console.error(`Verification record: ${resultPath}`)
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}
