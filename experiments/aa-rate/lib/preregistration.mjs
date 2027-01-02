import { createHash } from "node:crypto"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { micros } from "./amount.mjs"
import { documentDigest } from "./canonical.mjs"
import { schemaErrors } from "./json-schema-subset.mjs"
import { limitErrors } from "./result.mjs"

export const PREREGISTRATION_SCHEMA = JSON.parse(
  readFileSync(new URL("../schemas/preregistration.v1.schema.json", import.meta.url), "utf8"),
)

/**
 * The folder of goppi that gives the judgement of a bundle: the Tango score interval, the pass
 * rule of the `target_improvement` claim, the stable measurement provider that the analysis
 * calls and the pairing of the outcomes. Its files also read files of other folders of goppi.
 * The digest does not include those files.
 */
export const RULE_SOURCE_DIRECTORY = "src/measurement"

/** The folder of the study. Its commands, `lib` and `schemas` are the analysis code. */
export const ANALYSIS_DIRECTORY = "experiments/aa-rate"
export const DOCUMENT_PATH = `${ANALYSIS_DIRECTORY}/PREREGISTRATION.md`

/** A study against a model, local or paid, is a measurement. The other kinds test the tools. */
export const MEASUREMENT_EVIDENCE = Object.freeze(["local_model", "paid_provider"])

const REPOSITORY = new URL("../../../", import.meta.url)

/** The configuration that PREREGISTRATION.md freezes for the pilot and the main measurement. */
const DOCUMENT_CONFIGURATION = Object.freeze({
  goppi: { revision: "094ed76671572b7fe4731565d7b9a37ba8a3fc37" },
  agent_cli: { version: "1.8.0" },
})

/** The sampling settings of the document. A request carries the first six. */
const DOCUMENT_SAMPLING = Object.freeze({
  max_tokens: "512",
  temperature: "1",
  top_p: "1",
  presence_penalty: "0",
  frequency_penalty: "0",
  reasoning_effort: "none",
  seed: "not_set",
  server_top_k: "20",
})

/**
 * The numbers that PREREGISTRATION.md gives for a measurement: the frozen configuration, the
 * rules that decide a judgement or a conclusion, the limits of one session and the time that
 * one bundle needs. The values of a measurement must have them. A new number needs a new
 * version of the document and of this list, and the digest of the analysis code then changes.
 */
const DOCUMENT_VALUES = Object.freeze({
  pilot: {
    configuration: DOCUMENT_CONFIGURATION,
    limits: {
      campaign: { bundle_reserve_ms: 5_290_000 },
      session: { turns: 1, duration_ms: 120_000 },
    },
    task_selection: {
      bundles: 10,
      minimum_complete_bundles: 8,
      first_range: { minimum_pass_rate: "0.3", maximum_pass_rate: "0.7" },
      fallback_range: { minimum_pass_rate: "0.2", maximum_pass_rate: "0.8" },
      order: "nearest_to_half_then_list_order",
      tasks_needed: 12,
    },
    main_size: {
      sessions_per_bundle: 24,
      duration_ms: 172_800_000,
      run_overhead_ms: 75_000,
      review_session_duration_ms: 30_000,
      bundle_counts: [150, 91],
    },
  },
  main: {
    configuration: DOCUMENT_CONFIGURATION,
    limits: {
      campaign: { bundle_reserve_ms: 3_200_000 },
      session: { turns: 1, duration_ms: 120_000 },
    },
    judgement: { alpha: "0.05", minimum_meaningful_improvement: "0.05", minimum_pairs: 12 },
    counting: {
      interval: { method: "clopper_pearson", confidence: "0.95" },
      maximum_not_available_share: "0.05",
    },
    theory: { excess_test_level: "0.05" },
  },
})

/**
 * The limits of one campaign. The maintainer approved 3,600 sessions or 48 hours for the main
 * measurement, and 480 sessions or 8 hours for the full pilot (decision of 2026-12-22). The study
 * design divides the limits of the pilot: 400 sessions and 6 hours are the part of the pilot table.
 */
const APPROVED_LIMITS = Object.freeze({
  pilot: { sessions: 400, duration_ms: 21_600_000 },
  main: { sessions: 3_600, duration_ms: 172_800_000 },
})

/** The number of candidate tasks of the pilot. */
const PILOT_TASKS = 40

/**
 * Returns one message for each fault in the pre-registration values. `assignment` is the valid
 * assignment table that the values name. No message means that the values can be frozen.
 */
export function preregistrationErrors(document, assignment) {
  const errors = schemaErrors(PREREGISTRATION_SCHEMA, document)
  if (errors.length > 0) return errors
  if (document.study_id !== assignment.study_id)
    errors.push("$.study_id: must be the study_id of the assignment table")
  if (document.assignment_digest !== documentDigest(assignment))
    errors.push("$.assignment_digest: must be the digest of the assignment table")
  if (document.purpose !== assignment.purpose)
    errors.push("$.purpose: must be the purpose of the assignment table")
  const ids = document.tasks.map((task) => task.id)
  if (JSON.stringify(ids) !== JSON.stringify(assignment.tasks))
    errors.push("$.tasks: must name the tasks of the assignment table in the same order")
  const settings = document.configuration.sampling.map((setting) => setting.name)
  if (new Set(settings).size !== settings.length)
    errors.push("$.configuration.sampling: must not name a setting two times")
  errors.push(...limitErrors(document.limits, "$.limits"))
  const { campaign } = document.limits
  if (assignment.sessions.length > campaign.sessions)
    errors.push(
      `$.limits.campaign.sessions: the assignment table has ${assignment.sessions.length} sessions, more than this limit`,
    )
  if (campaign.bundle_reserve_ms > campaign.duration_ms)
    errors.push("$.limits.campaign.bundle_reserve_ms: must not be more than duration_ms")
  if (MEASUREMENT_EVIDENCE.includes(document.execution.evidence)) {
    if (document.execution.approval.status !== "approved")
      errors.push("$.execution.approval: a study against a model needs approved limits")
    if (document.purpose === "main" && document.pilot === undefined)
      errors.push("$.pilot: a main measurement names the pilot that selected its tasks")
  }
  if (errors.length > 0) return errors
  if (document.purpose === "pilot") pilotErrors(document, assignment, errors)
  else mainErrors(document, assignment, errors)
  return errors
}

function pilotErrors({ task_selection: selection, main_size: size }, assignment, errors) {
  // A pilot has one arm, so each bundle gives a task one session.
  if (selection.bundles !== assignment.bundle_count)
    errors.push("$.task_selection.bundles: must be the number of bundles of the assignment table")
  if (selection.minimum_complete_bundles > selection.bundles)
    errors.push("$.task_selection.minimum_complete_bundles: must not be more than bundles")
  const { first_range: first, fallback_range: fallback } = selection
  const ends = [
    ["fallback_range.minimum_pass_rate", fallback.minimum_pass_rate],
    ["first_range.minimum_pass_rate", first.minimum_pass_rate],
    ["first_range.maximum_pass_rate", first.maximum_pass_rate],
    ["fallback_range.maximum_pass_rate", fallback.maximum_pass_rate],
    ["1", "1"],
  ]
  for (const [index, [name, value]] of ends.entries())
    if (index > 0 && micros(ends[index - 1][1]) > micros(value))
      errors.push(`$.task_selection.${ends[index - 1][0]}: must not be more than ${name}`)
  if (selection.tasks_needed > assignment.tasks.length)
    errors.push("$.task_selection.tasks_needed: must not be more than the number of tasks")
  if (size.sessions_per_bundle !== 2 * selection.tasks_needed)
    errors.push("$.main_size.sessions_per_bundle: must be two times task_selection.tasks_needed")
  if (
    size.bundle_counts.some((count, index) => index > 0 && count >= size.bundle_counts[index - 1])
  )
    errors.push("$.main_size.bundle_counts: the values must fall")
}

function mainErrors(document, assignment, errors) {
  const { judgement, counting, theory, gate_budget: budget } = document
  if (judgement.minimum_pairs !== assignment.tasks.length)
    errors.push("$.judgement.minimum_pairs: must be the number of tasks of the assignment table")
  rangeErrors(judgement.alpha, "$.judgement.alpha", 0.5, errors)
  for (const key of ["minimum_meaningful_improvement", "non_inferiority_margin"])
    rangeErrors(judgement[key], `$.judgement.${key}`, 1, errors)
  rangeErrors(
    counting.maximum_not_available_share,
    "$.counting.maximum_not_available_share",
    1,
    errors,
  )
  for (const key of ["maximum_signal_probability", "planning_signal_probability"])
    rangeErrors(theory[key], `$.theory.${key}`, 1, errors)
  if (Number(theory.planning_signal_probability) > Number(theory.maximum_signal_probability))
    errors.push("$.theory.planning_signal_probability: must not be more than the maximum")
  rangeErrors(theory.excess_test_level, "$.theory.excess_test_level", 0.5, errors)
  rangeErrors(budget.per_call_charge, "$.gate_budget.per_call_charge", 1, errors)
  for (const [index, value] of budget.loop_budgets.entries()) {
    rangeErrors(value, `$.gate_budget.loop_budgets[${index}]`, 1, errors)
    if (index > 0 && Number(value) <= Number(budget.loop_budgets[index - 1]))
      errors.push("$.gate_budget.loop_budgets: the values must rise")
  }
  if (budget.minimum_calls > budget.maximum_calls)
    errors.push("$.gate_budget.minimum_calls: must not be more than maximum_calls")
}

function rangeErrors(value, path, limit, errors) {
  if (!(Number(value) > 0 && Number(value) < limit))
    errors.push(`${path}: must be more than 0 and less than ${limit}`)
}

function fileDigest(path) {
  return `sha256:${createHash("sha256").update(readFileSync(path)).digest("hex")}`
}

/**
 * The files of a folder of the repository that `select` keeps. `list` holds each file with the
 * SHA-256 of its bytes, in the order of the paths. `sha256` is the digest of that list, so one
 * value names the bytes of all the files.
 */
function sources(directory, select = () => true) {
  const folder = fileURLToPath(new URL(`${directory}/`, REPOSITORY))
  const list = readdirSync(folder, { recursive: true })
    .map((name) => name.split(sep).join("/"))
    .filter((name) => select(name) && statSync(join(folder, name)).isFile())
    .sort()
    .map((name) => ({ path: `${directory}/${name}`, sha256: fileDigest(join(folder, name)) }))
  return { path: directory, files: list.length, sha256: documentDigest(list), list }
}

/** The judgement source files of this checkout: each file of the folder. */
export function ruleSources() {
  return sources(RULE_SOURCE_DIRECTORY)
}

/**
 * The analysis code and the pre-registration document of this checkout. The code is each
 * command of the study folder and each file of its `lib` and `schemas`.
 */
export function analysisSources() {
  return {
    sources: sources(
      ANALYSIS_DIRECTORY,
      (name) => /^[^/]+\.mjs$/.test(name) || /^(lib|schemas)\//.test(name),
    ),
    document: {
      path: DOCUMENT_PATH,
      sha256: fileDigest(fileURLToPath(new URL(DOCUMENT_PATH, REPOSITORY))),
    },
  }
}

/** True when the judgement source files of this checkout are the frozen files. */
export function hasFrozenRule(document) {
  const { files, sha256 } = ruleSources()
  return document.judgement.sources.files === files && document.judgement.sources.sha256 === sha256
}

/** True when the analysis code and the document of this checkout are the frozen files. */
export function hasFrozenAnalysis(document) {
  const { sources: code, document: text } = analysisSources()
  const frozen = document.analysis
  return (
    frozen.sources.files === code.files &&
    frozen.sources.sha256 === code.sha256 &&
    frozen.document.sha256 === text.sha256
  )
}

/**
 * A measurement must be judged with the frozen code. Returns a message when the judgement source
 * files of this checkout are not the frozen files. The values of a study that is not a
 * measurement can hold an example digest, so this check does not apply to them.
 */
export function ruleSourceErrors(document) {
  if (
    document.purpose !== "main" ||
    !MEASUREMENT_EVIDENCE.includes(document.execution.evidence) ||
    hasFrozenRule(document)
  )
    return []
  const { files, sha256 } = ruleSources()
  return [
    `$.judgement.sources: ${RULE_SOURCE_DIRECTORY} in this checkout has ${files} files and the digest ${sha256}, not the frozen values`,
  ]
}

/**
 * The values of a measurement must have the numbers of the pre-registration document, and its
 * campaign limits must not be more than the approved limits. The assignment table of a main
 * measurement must have a bundle count of the size rule. Returns a message for each value that
 * is different. The check does not apply to a study that is not a measurement.
 */
export function documentValueErrors(document, assignment) {
  if (!MEASUREMENT_EVIDENCE.includes(document.execution.evidence)) return []
  const errors = []
  fixedValueErrors(document, DOCUMENT_VALUES[document.purpose], "$", errors)
  samplingErrors(document.configuration.sampling, errors)
  if (document.configuration.harness.request_extension === undefined)
    errors.push(
      "$.configuration.harness.request_extension: a measurement names the harness file that puts the sampling values into the request",
    )
  if (document.purpose === "pilot" && document.tasks.length !== PILOT_TASKS)
    errors.push(
      `$.tasks: must hold ${PILOT_TASKS} tasks, the number of the pre-registration document`,
    )
  const { bundle_counts: counts } = DOCUMENT_VALUES.pilot.main_size
  if (document.purpose === "main" && !counts.includes(assignment.bundle_count))
    errors.push(
      `$.assignment_digest: the assignment table has the bundle count ${assignment.bundle_count}, not ${counts.join(" or ")}, the counts of the pre-registration document`,
    )
  for (const [key, limit] of Object.entries(APPROVED_LIMITS[document.purpose]))
    if (document.limits.campaign[key] > limit)
      errors.push(`$.limits.campaign.${key}: must not be more than ${limit}, the approved limit`)
  return errors
}

/**
 * The sampling settings of a measurement are the settings of the document. Two decimal texts of
 * one number are equal. A setting that the document does not name records a value of the model
 * server, so its name starts with `server_`.
 */
function samplingErrors(sampling, errors) {
  const path = "$.configuration.sampling"
  const found = new Map(sampling.map(({ name, value }) => [name, value]))
  const decimal = /^[0-9]+(\.[0-9]+)?$/
  const same = (value, fixed) =>
    value === fixed ||
    (decimal.test(value ?? "") && decimal.test(fixed) && Number(value) === Number(fixed))
  for (const [name, fixed] of Object.entries(DOCUMENT_SAMPLING))
    if (!same(found.get(name), fixed))
      errors.push(
        `${path}: the setting ${name} must be ${fixed}, the value of the pre-registration document`,
      )
  for (const name of found.keys())
    if (!(name in DOCUMENT_SAMPLING) && !name.startsWith("server_"))
      errors.push(`${path}: the setting ${name} is not a setting of the pre-registration document`)
}

function fixedValueErrors(actual, fixed, path, errors) {
  for (const [key, value] of Object.entries(fixed)) {
    const at = `${path}.${key}`
    if (typeof value === "object" && !Array.isArray(value))
      fixedValueErrors(actual[key], value, at, errors)
    else if (JSON.stringify(actual[key]) !== JSON.stringify(value))
      errors.push(
        `${at}: must be ${JSON.stringify(value)}, the value of the pre-registration document`,
      )
  }
}

/**
 * A measurement must be analysed with the frozen analysis code and under the frozen document.
 * Returns a message for each of the two that is different in this checkout. As for the
 * judgement code, the check does not apply to a study that is not a measurement.
 */
export function analysisSourceErrors(document) {
  if (!MEASUREMENT_EVIDENCE.includes(document.execution.evidence)) return []
  const { sources: code, document: text } = analysisSources()
  const frozen = document.analysis
  const errors = []
  if (frozen.sources.files !== code.files || frozen.sources.sha256 !== code.sha256)
    errors.push(
      `$.analysis.sources: the analysis code in this checkout has ${code.files} files and the digest ${code.sha256}, not the frozen values`,
    )
  if (frozen.document.sha256 !== text.sha256)
    errors.push(
      `$.analysis.document: ${DOCUMENT_PATH} in this checkout has the SHA-256 ${text.sha256}, not the frozen value`,
    )
  return errors
}
