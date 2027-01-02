// The ledger of one plan. It counts each started run and its usage, so a later start of the example
// goes on from the same totals. The usage unit is a whole number: tokens, or millionths of a dollar.
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { dirname, join } from "node:path"

import { ExampleError } from "./support.mjs"

const SCHEMA = "external_submission_example_ledger.v1"
const OUTCOMES = ["started", "failed", "finished", "refused"]
const isCount = (value) => Number.isSafeInteger(value) && value >= 0

/** Only one example can hold a plan, so two starts cannot both use the last permitted run. */
export function lockPlan(directory) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const path = join(directory, "ledger.lock")
  try {
    closeSync(openSync(path, "wx", 0o600))
  } catch (error) {
    if (error.code !== "EEXIST") throw error
    throw new ExampleError(
      `Another example uses this plan, or an earlier example had no time to clean up. Nothing was started.\nIf no example and no CLI of this plan runs, delete ${path}.`,
    )
  }
  return () => rmSync(path, { force: true })
}

/**
 * Opens the ledger, or makes it for a plan that has no seal and no result.
 * - `conditions`: `{ model, artifact }` from the command line. They are the same for all runs of a
 *   plan. `model` is null without `--model`.
 * - `limits`: `{ runs, usage }` from the command line. They apply to all starts of the plan together.
 * - `strict`: whether a run with unknown usage counts with its part of the limit. If not, it counts
 *   with all that remained.
 * - `hasHistory`: whether this plan was sealed before.
 * - `slots`: `{ name, saved }` for each slot. `saved` tells whether the slot has a result file.
 */
export function openLedger({
  directory,
  plan,
  tool,
  conditions,
  limits,
  raise,
  strict,
  hasHistory,
  slots,
  show,
}) {
  const path = join(directory, "ledger.json")
  const saved = slots.filter((slot) => slot.saved)
  const refuse = (reason) => {
    throw new ExampleError(`${reason} Nothing was started.`)
  }
  const restart = "Make a plan with a new `id` to start again."
  let ledger
  const isNew = !existsSync(path)
  if (!isNew) {
    ledger = readLedger(path)
    if (
      ledger?.plan !== plan ||
      saved.some(({ name }) => !ledger.runs.some((run) => run.slot === name))
    )
      refuse(`The ledger ${path} is damaged, so the earlier runs are unknown. ${restart}`)
    if (ledger.tool !== tool)
      refuse(`This plan already has runs of ${ledger.tool}. Use one CLI for one plan.`)
    if (ledger.runs.length > 0) requireSameConditions()
  } else {
    if (hasHistory || saved.length > 0)
      refuse(
        `The plan is sealed or has results, but its ledger ${path} is missing, so the earlier runs are unknown. ${restart}`,
      )
    ledger = {
      schema: SCHEMA,
      plan,
      tool,
      ...conditions,
      max_runs: limits.runs,
      max_usage: limits.usage,
      runs: [],
    }
  }
  // Before the first run, nothing used the earlier values.
  Object.assign(ledger, conditions)
  if (!raise && (limits.runs > ledger.max_runs || limits.usage > ledger.max_usage))
    refuse(
      `The limits of this plan are ${ledger.max_runs} runs and ${show(ledger.max_usage)}. To permit more, add --raise-limits.`,
    )
  const findRefusal = (slot) =>
    ledger.runs.findLast((run) => run.slot === slot && run.outcome === "refused")?.refusal
  const needed = slots.filter((slot) => !slot.saved && findRefusal(slot.name) === undefined).length
  if (ledger.runs.length + needed > limits.runs)
    refuse(
      `${needed} more runs are necessary, and ${ledger.runs.length} were started before. --max-runs permits ${limits.runs} in total. To permit them, use --max-runs ${ledger.runs.length + needed}${isNew ? "" : " and --raise-limits"}.`,
    )
  ledger.max_runs = limits.runs
  ledger.max_usage = limits.usage
  save()

  function requireSameConditions() {
    if (ledger.model === undefined || ledger.artifact === undefined)
      refuse(
        `The ledger ${path} does not show which --model and --artifact the earlier runs used, because an older version of this example made it. To complete this plan, use that version with the same options. Or grade the submissions that you have. The grading closes the empty slots, and no later run can fill them. ${restart}`,
      )
    if (ledger.model !== conditions.model || ledger.artifact !== conditions.artifact)
      refuse(
        `The runs of one plan must have the same model and the same artifact.\nEarlier runs: ${showConditions(ledger)}\nThis start: ${showConditions(conditions)}\nUse the values of the earlier runs. If they are not correct, make a plan with a new \`id\`.`,
      )
  }
  function save() {
    const partial = `${path}.partial`
    writeFileSync(partial, `${JSON.stringify(ledger, null, 2)}\n`, { mode: 0o600, flush: true })
    renameSync(partial, path)
    const parent = openSync(dirname(path), "r")
    fsyncSync(parent)
    closeSync(parent)
  }
  // A run with no known usage counts with all that was reserved for it.
  const used = () => ledger.runs.reduce((sum, run) => sum + (run.used ?? run.reserved), 0)
  const part = Math.floor(ledger.max_usage / ledger.max_runs)

  return {
    /** The usage that each run may have. It is the same for the two arms. */
    part,
    /** Why no other run may start, or undefined. */
    blocked() {
      if (ledger.runs.length >= ledger.max_runs) return "the plan reached --max-runs"
      if (part < 1 || used() + part > ledger.max_usage)
        return `the plan reached its usage limit (${show(used())} of ${show(ledger.max_usage)})`
      return undefined
    },
    /**
     * What a later start must raise before it can run `needed` more slots: `runs` is the necessary
     * --max-runs, or undefined, and `usage` tells whether the usage limit is too low for one more run.
     */
    shortfall(needed) {
      if (needed === 0) return { runs: undefined, usage: false }
      const runs = Math.max(ledger.max_runs, ledger.runs.length + needed)
      const nextPart = Math.floor(ledger.max_usage / runs)
      return {
        runs: runs > ledger.max_runs ? runs : undefined,
        usage: nextPart < 1 || used() + nextPart > ledger.max_usage,
      }
    },
    /** Records a run before it starts. */
    start(slot) {
      const run = { slot, started_at: new Date().toISOString(), outcome: "started" }
      const reserved = strict ? part : ledger.max_usage - used()
      ledger.runs.push({ ...run, reserved, used: null })
      save()
      const entry = ledger.runs.at(-1)
      return (outcome, usage, detail) => {
        Object.assign(entry, { outcome, used: usage ?? null, ...detail })
        save()
      }
    },
    /** Why an earlier result of this slot could not be filed, or undefined. */
    refusal: findRefusal,
    refuse(slot, refusal) {
      Object.assign(
        ledger.runs.findLast((run) => run.slot === slot),
        { outcome: "refused", refusal },
      )
      save()
    },
    summary: () =>
      `Runs started for this plan: ${ledger.runs.length} of ${ledger.max_runs}. Counted usage: ${show(used())} of ${show(ledger.max_usage)}.`,
  }
}

/** The quotes and escapes keep each value on its line and apart from the text. */
const showConditions = ({ model, artifact }) =>
  `${model === null ? "no --model" : `--model ${JSON.stringify(model)}`}, --artifact ${JSON.stringify(artifact)}`

/** Undefined if the file is not a complete ledger. */
function readLedger(path) {
  let ledger
  try {
    ledger = JSON.parse(readFileSync(path, "utf8"))
  } catch {
    return undefined
  }
  const complete =
    ledger?.schema === SCHEMA &&
    isCount(ledger.max_runs) &&
    isCount(ledger.max_usage) &&
    Array.isArray(ledger.runs) &&
    ledger.runs.every(
      (run) =>
        typeof run?.slot === "string" &&
        OUTCOMES.includes(run.outcome) &&
        isCount(run.reserved) &&
        (run.used === null || isCount(run.used)) &&
        // An older ledger, a failed run, and a run that has not ended have no model.
        (run.model === undefined || run.model === null || typeof run.model === "string"),
    )
  return complete ? ledger : undefined
}
