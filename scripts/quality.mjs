import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { fileURLToPath } from "node:url"
import { isDirectRun } from "./direct-run.mjs"
import {
  checkQualityReceipt,
  createVerificationSnapshot,
  removeQualityReceipt,
  writeQualityReceipt,
} from "./quality-receipt.mjs"
import { isSupportedBuildNodeVersion, supportedBuildNodeText } from "./supported-node.mjs"

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url))
const acceptanceScopeVariables = [
  "GOPPI_ACCEPTANCE_TARBALL",
  "GOPPI_ACCEPTANCE_SCENARIOS",
  "GOPPI_ACCEPTANCE_REPEATS",
]
const nativeAcceptanceScenarioSelectorMaxLength = 512
const usage =
  "Usage: node scripts/quality.mjs <quick|full|acceptance> [--list|--reuse-full|--ci-stages|--ci-stage=STAGE]"
export const stageTerminationGraceMs = 5_000

export const nativeAcceptanceScenarioGroups = Object.freeze({
  policy: Object.freeze(["better", "worse", "unchanged", "incomplete", "holdout-receipt"]),
  interruption: Object.freeze(["signal-int-human", "signal-term-json", "controller-kill"]),
})

export const nativeAcceptanceScenarios = Object.freeze([
  ...nativeAcceptanceScenarioGroups.policy,
  ...nativeAcceptanceScenarioGroups.interruption,
])

const commands = {
  "format:check": 2 * 60_000,
  typecheck: 2 * 60_000,
  // Stops a stage that hangs. On two cores the tests alone take over two minutes.
  "quality:test": 5 * 60_000,
  "architecture:check": 2 * 60_000,
  build: 5 * 60_000,
  "test:e2e": 30 * 60_000,
  "test:native": 15 * 60_000,
  "test:e2e:preview": 10 * 60_000,
  "test:e2e:native": 10 * 60_000,
  "test:e2e:pi-install": 10 * 60_000,
  "test:e2e:aa-install": 10 * 60_000,
  "test:e2e:answers": 5 * 60_000,
  "test:e2e:pi-host": 10 * 60_000,
}

const localProductShardCount = 12
const localProductReportRoot = "qa-evidence/local-vitest-shards"

function pnpmScript(script) {
  return {
    label: script,
    command: "pnpm",
    args: ["run", script],
    timeoutMs: commands[script],
  }
}

function localProductShard(index) {
  return {
    label: `test:vitest/${index}/${localProductShardCount}`,
    command: "pnpm",
    args: [
      "run",
      "test:vitest",
      `--shard=${index}/${localProductShardCount}`,
      "--reporter=default",
      "--reporter=blob",
      `--outputFile.blob=${localProductReportRoot}/blobs/blob-${index}-${localProductShardCount}.json`,
    ],
    // Match the bounded remote product-shard job rather than extending the old 30-minute check.
    timeoutMs: 27 * 60_000,
  }
}

const quickStages = [
  ...["format:check", "typecheck", "architecture:check", "quality:test"].map(pnpmScript),
  {
    // The full gate runs this file in its product test shards.
    label: "test:exchange-contract",
    command: "pnpm",
    args: ["exec", "vitest", "run", "tests/contracts/exchange-contract.test.ts"],
    timeoutMs: 3 * 60_000,
  },
]
const fullStages = [
  pnpmScript("quality:test"),
  pnpmScript("architecture:check"),
  pnpmScript("format:check"),
  pnpmScript("typecheck"),
  pnpmScript("build"),
  {
    label: "test:vitest/prepare",
    command: "node",
    args: ["scripts/prepare-local-vitest-reports.mjs"],
    timeoutMs: 2 * 60_000,
  },
  ...Array.from({ length: localProductShardCount }, (_, index) => localProductShard(index + 1)),
  {
    label: "test:vitest/merge",
    command: "pnpm",
    args: [
      "exec",
      "vitest",
      `--merge-reports=${localProductReportRoot}/blobs`,
      "--reporter=default",
      "--reporter=json",
      `--outputFile.json=${localProductReportRoot}/merged/report.json`,
    ],
    timeoutMs: 12 * 60_000,
  },
  {
    label: "test:vitest/coverage",
    command: "node",
    args: [
      "scripts/check-vitest-shards.mjs",
      `${localProductReportRoot}/blobs`,
      `${localProductReportRoot}/merged/report.json`,
    ],
    timeoutMs: 2 * 60_000,
  },
  pnpmScript("test:e2e"),
]
const acceptanceOnlyStages = [
  "test:native",
  "test:e2e:preview",
  "test:e2e:native",
  "test:e2e:pi-install",
  "test:e2e:aa-install",
  "test:e2e:answers",
  "test:e2e:pi-host",
].map(pnpmScript)
acceptanceOnlyStages.push({
  label: "test:e2e:statistics-paired",
  command: "node",
  args: ["tests/e2e/statistics-paired-installed.mjs"],
  timeoutMs: 10 * 60_000,
})
acceptanceOnlyStages.push({
  label: "test:e2e:statistics-cross",
  command: "node",
  args: ["tests/e2e/statistics-cross-installed.mjs"],
  timeoutMs: 10 * 60_000,
})
const gateStages = {
  quick: quickStages,
  full: fullStages,
  acceptance: [...fullStages, ...acceptanceOnlyStages],
}

export const gateNames = Object.freeze(Object.keys(gateStages))

export function getGate(name) {
  if (!Object.hasOwn(gateStages, name)) {
    throw new Error(usage)
  }
  return gateStages[name].map((stage) => ({
    ...stage,
    args: [...stage.args],
    ...(stage.environment === undefined ? {} : { environment: { ...stage.environment } }),
  }))
}

export function getGateIdentity(name) {
  return createHash("sha256")
    .update(JSON.stringify(getGate(name)))
    .digest("hex")
}

/** The stages acceptance runs after its complete full gate. */
export function getAcceptanceStagesAfterFull() {
  const full = getGate("full")
  const acceptance = getGate("acceptance")
  if (JSON.stringify(acceptance.slice(0, full.length)) !== JSON.stringify(full))
    throw new Error("acceptance no longer contains the complete full gate")
  return acceptance.slice(full.length)
}

/**
 * The stages after the full gate as manual CI runs them, one job each. test:e2e:native runs once
 * per scenario: all eight in one job outlast its stage limit on a 2-vCPU runner.
 */
export function getAcceptanceCiStages() {
  return getAcceptanceStagesAfterFull().flatMap((stage) =>
    stage.label === "test:e2e:native"
      ? nativeAcceptanceScenarios.map((scenario) => ({
          ...stage,
          label: `${stage.label}/${scenario}`,
          environment: { GOPPI_ACCEPTANCE_SCENARIOS: scenario },
        }))
      : [stage],
  )
}

export function parseArguments(args) {
  const [gate, option, ...extra] = args
  if (!Object.hasOwn(gateStages, gate) || extra.length > 0) throw new Error(usage)
  if (option === undefined || option === "--list") return { gate, list: option === "--list" }
  if (gate === "acceptance") {
    if (option === "--reuse-full") return { gate, list: false, reuseFull: true }
    if (option === "--ci-stages") return { gate, list: false, ciStages: true }
    const ciStage = /^--ci-stage=(.+)$/.exec(option)?.[1]
    if (getAcceptanceCiStages().some(({ label }) => label === ciStage))
      return { gate, list: false, ciStage }
  }
  throw new Error(usage)
}

export function assertSupportedNode(version = process.versions.node) {
  if (!isSupportedBuildNodeVersion(version)) {
    throw new Error(
      `${supportedBuildNodeText} is required. Use .nvmrc (for example: fnm exec --using .nvmrc pnpm run quality:quick).`,
    )
  }
}

export function assertAcceptanceScope(gate, environment = process.env) {
  if (gate !== "acceptance") return
  const defined = acceptanceScopeVariables.filter((variable) => environment[variable] !== undefined)
  if (defined.length > 0) {
    throw new Error(
      `quality:acceptance verifies the current checkout with complete default coverage. Remove ${defined.join(", ")} from this command's environment; use standalone acceptance checks for deliberately supplied artifacts, scenarios, or repeat counts.`,
    )
  }
}

export function parseNativeAcceptanceSelectors(environment = process.env) {
  const scenarioSelector = environment.GOPPI_ACCEPTANCE_SCENARIOS
  let scenarios = nativeAcceptanceScenarios
  if (scenarioSelector !== undefined) {
    if (
      typeof scenarioSelector !== "string" ||
      scenarioSelector.length === 0 ||
      scenarioSelector.length > nativeAcceptanceScenarioSelectorMaxLength
    ) {
      throw new Error(
        `GOPPI_ACCEPTANCE_SCENARIOS must be a nonempty comma-separated subset no longer than ${nativeAcceptanceScenarioSelectorMaxLength} characters.`,
      )
    }
    const requested = scenarioSelector.split(",")
    if (
      requested.some(
        (scenario) => scenario.length === 0 || !nativeAcceptanceScenarios.includes(scenario),
      ) ||
      new Set(requested).size !== requested.length
    ) {
      throw new Error(
        "GOPPI_ACCEPTANCE_SCENARIOS must contain unique exact native scenario names separated by commas.",
      )
    }
    const requestedSet = new Set(requested)
    scenarios = nativeAcceptanceScenarios.filter((scenario) => requestedSet.has(scenario))
  }

  const repeatSelector = environment.GOPPI_ACCEPTANCE_REPEATS
  if (repeatSelector !== undefined && repeatSelector !== "1" && repeatSelector !== "2") {
    throw new Error("GOPPI_ACCEPTANCE_REPEATS must be exactly 1 or 2.")
  }
  return { scenarios, repeats: repeatSelector === undefined ? 2 : Number(repeatSelector) }
}

function attemptSignal(action, child, signal, falseMeansGone = false) {
  if (child.pid === undefined) return { status: "gone" }
  try {
    if (action(child, signal) === false) {
      if (falseMeansGone) return { status: "gone" }
      return {
        status: "failed",
        error: Object.assign(new Error(`${signal} was not sent to the owned process`), {
          code: "SIGNAL_NOT_SENT",
        }),
      }
    }
    return { status: "sent" }
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ESRCH") {
      return { status: "gone" }
    }
    return {
      status: "failed",
      error: error instanceof Error ? error : new Error(String(error), { cause: error }),
    }
  }
}

function cleanupFailure(stage, trigger, phase, attempt, fallback) {
  const cause =
    typeof attempt.error.code === "string"
      ? `${attempt.error.code}: ${attempt.error.message}`
      : attempt.error.message
  const fallbackSummary =
    fallback === undefined
      ? ""
      : fallback.status === "failed"
        ? `; exact-child fallback failed (${typeof fallback.error.code === "string" ? `${fallback.error.code}: ` : ""}${fallback.error.message})`
        : `; exact-child fallback ${fallback.status}`
  const error = new Error(
    `${stage.label} cleanup failed during ${phase} for ${trigger}: ${cause}${fallbackSummary}`,
    { cause: attempt.error },
  )
  error.cleanupTrigger = trigger
  error.cleanupPhase = phase
  if (fallback !== undefined) error.cleanupFallback = fallback
  return error
}

export async function runStages(stages, options = {}) {
  const {
    cwd = repositoryRoot,
    log = console.log,
    stdio = "inherit",
    signalSource = process,
    forceDelayMs = stageTerminationGraceMs,
    attemptGroupSignal = (child, signal) => process.kill(-child.pid, signal),
    attemptChildSignal = (child, signal) => child.kill(signal),
  } = options
  let interruptedBy
  let stopStage
  const interrupt = (signal) => {
    interruptedBy ??= signal
    stopStage?.(signal)
  }
  const onSigint = () => interrupt("SIGINT")
  const onSigterm = () => interrupt("SIGTERM")
  const nextTurn = () => new Promise((resolve) => setImmediate(resolve))
  // Listen once for the whole run. Without a listener, a second signal would end this process
  // alone and leave the detached stage running, and a signal between two stages would be lost.
  signalSource.on("SIGINT", onSigint)
  signalSource.on("SIGTERM", onSigterm)
  try {
    for (const stage of stages) {
      log(`→ ${stage.label} (${Math.ceil(stage.timeoutMs / 60_000)} min limit)`)
      const started = Date.now()
      await new Promise((resolve, reject) => {
        let child
        let timedOut = false
        let forceKill
        let timeout
        let settled = false
        let terminating = false
        let signalAttemptActive = false
        let signalAttemptError
        const primarySignal = process.platform === "win32" ? attemptChildSignal : attemptGroupSignal
        const clear = () => {
          clearTimeout(timeout)
          clearTimeout(forceKill)
          stopStage = undefined
        }
        const rejectOnce = (error) => {
          if (settled) return
          settled = true
          clear()
          reject(error)
        }
        const resolveOnce = () => {
          if (settled) return
          settled = true
          clear()
          resolve()
        }
        const trySignal = (action, signal, falseMeansGone = false) => {
          signalAttemptActive = true
          signalAttemptError = undefined
          const attempt = attemptSignal(action, child, signal, falseMeansGone)
          signalAttemptActive = false
          if (signalAttemptError !== undefined) {
            return { status: "failed", error: signalAttemptError }
          }
          return attempt
        }
        const onChildError = (error) => {
          if (signalAttemptActive) {
            signalAttemptError ??=
              error instanceof Error ? error : new Error(String(error), { cause: error })
            return
          }
          if (settled) return
          rejectOnce(
            new Error(`${stage.label} could not start: ${error.message}`, { cause: error }),
          )
        }
        const failCleanup = (trigger, phase, attempt, allowFallback) => {
          let fallback
          if (allowFallback && process.platform !== "win32") {
            fallback = trySignal(attemptChildSignal, "SIGKILL")
          }
          rejectOnce(cleanupFailure(stage, trigger, phase, attempt, fallback))
        }
        function beginTermination(trigger, signal) {
          if (settled || terminating) return
          terminating = true
          clearTimeout(timeout)
          const initial = trySignal(primarySignal, signal)
          if (initial.status === "failed") {
            failCleanup(trigger, "initial", initial, true)
            return
          }
          forceKill = setTimeout(() => {
            if (settled) return
            const forced = trySignal(primarySignal, "SIGKILL")
            if (forced.status === "failed") {
              failCleanup(trigger, "delayed-force", forced, true)
            }
          }, forceDelayMs)
          forceKill.unref?.()
        }
        // Before the stage exists, so that a signal that arrives while it starts stops it too.
        stopStage = (signal) => beginTermination(signal, signal)
        try {
          child = spawn(stage.command, stage.args, {
            cwd,
            stdio,
            shell: false,
            detached: process.platform !== "win32",
            ...(stage.environment === undefined
              ? {}
              : { env: { ...process.env, ...stage.environment } }),
          })
        } catch (error) {
          rejectOnce(error)
          return
        }
        child.on("error", onChildError)
        timeout = setTimeout(() => {
          timedOut = true
          beginTermination("timeout", "SIGTERM")
        }, stage.timeoutMs)
        child.once("close", (code, signal) => {
          try {
            if (settled) return
            if (timedOut) {
              const final = trySignal(primarySignal, "SIGKILL", process.platform === "win32")
              if (final.status === "failed") failCleanup("timeout", "final-close", final, false)
              else rejectOnce(new Error(`${stage.label} timed out after ${stage.timeoutMs} ms`))
            } else if (interruptedBy) {
              const final = trySignal(primarySignal, "SIGKILL", process.platform === "win32")
              if (final.status === "failed") {
                failCleanup(interruptedBy, "final-close", final, false)
                return
              }
              rejectOnce(
                Object.assign(new Error(`${stage.label} interrupted by ${interruptedBy}`), {
                  signal: interruptedBy,
                }),
              )
            } else if (code !== 0)
              rejectOnce(new Error(`${stage.label} failed (${signal ?? `exit ${code}`})`))
            else resolveOnce()
          } finally {
            child.off("error", onChildError)
          }
        })
      })
      log(`✓ ${stage.label} (${((Date.now() - started) / 1000).toFixed(1)} s)`)
      // A signal that arrived as the stage ended reaches its listener in a later turn of the event
      // loop. The first wait ends this turn; between it and the second, Node delivers the signal.
      await nextTurn()
      await nextTurn()
      if (interruptedBy !== undefined)
        throw Object.assign(new Error(`interrupted by ${interruptedBy} after ${stage.label}`), {
          signal: interruptedBy,
        })
    }
  } finally {
    signalSource.off("SIGINT", onSigint)
    signalSource.off("SIGTERM", onSigterm)
  }
}

export async function runQualityGate(gate, stages, options = {}) {
  const {
    root = repositoryRoot,
    environment = process.env,
    reuseFull = false,
    run = (selectedStages) => runStages(selectedStages, { cwd: root }),
  } = options
  if (reuseFull && gate !== "acceptance") throw new Error("--reuse-full requires acceptance")
  if (gate === "quick") {
    await run(stages)
    return { receiptWritten: false }
  }

  const fullIdentity = getGateIdentity("full")
  const stagesAfterFull = gate === "acceptance" ? getAcceptanceStagesAfterFull() : []
  if (reuseFull && JSON.stringify(stages) !== JSON.stringify(getGate("acceptance")))
    throw new Error("--reuse-full requires the complete canonical acceptance gate")
  let reusedSnapshot
  let selectedStages = stages
  if (reuseFull) {
    const receipt = await checkQualityReceipt({
      root,
      requiredGate: "full",
      gateIdentity: fullIdentity,
      completedGateIdentities: {
        full: fullIdentity,
        acceptance: getGateIdentity("acceptance"),
      },
      environment,
    })
    if (receipt.reusable) {
      reusedSnapshot = receipt.snapshot
      selectedStages = stagesAfterFull
      console.log(
        `goppi: reusing unchanged ${receipt.completedGate} receipt for full coverage; running acceptance-only stages`,
      )
    } else {
      console.log(
        `goppi: no matching full receipt (${receipt.reason}); running complete acceptance`,
      )
    }
  }
  await removeQualityReceipt(root)
  try {
    const before =
      reusedSnapshot ??
      (await createVerificationSnapshot({ root, gateIdentity: fullIdentity, environment }))
    await run(selectedStages)
    const after = await createVerificationSnapshot({
      root,
      gateIdentity: fullIdentity,
      environment,
    })
    if (before.digest !== after.digest) {
      throw new Error(
        `${gate} verification finished, but the source or environment changed while it ran; freeze the worktree and rerun the gate`,
      )
    }
    await writeQualityReceipt({
      root,
      completedGate: gate,
      completedGateIdentity: getGateIdentity(gate),
      snapshot: after,
    })
    return { receiptWritten: true }
  } catch (error) {
    try {
      await removeQualityReceipt(root)
    } catch (cleanupError) {
      throw new Error(
        `quality gate failed and its stale receipt could not be removed: ${cleanupError.message}`,
        {
          cause: error,
        },
      )
    }
    throw error
  }
}

async function main(args) {
  const { gate, list, reuseFull = false, ciStages = false, ciStage } = parseArguments(args)
  const stages = getGate(gate)
  if (list) {
    for (const stage of stages) {
      console.log(`${stage.command} ${stage.args.join(" ")} (${stage.timeoutMs / 60_000} min)`)
    }
    return
  }
  if (ciStages) {
    console.log(JSON.stringify(getAcceptanceCiStages().map(({ label }) => label)))
    return
  }
  assertSupportedNode()
  assertAcceptanceScope(gate)
  if (ciStage !== undefined) {
    // One CI stage is not a gate, so it neither writes nor removes a receipt.
    await runStages(getAcceptanceCiStages().filter(({ label }) => label === ciStage))
    return
  }
  await runQualityGate(gate, stages, { reuseFull })
}

if (isDirectRun(import.meta)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message)
    process.exitCode = error.signal === "SIGINT" ? 130 : error.signal === "SIGTERM" ? 143 : 1
  })
}
