import { readdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { z } from "zod"

import type { NativeProcessReceipt } from "../../src/runtime/native-contracts.js"
import {
  overStop,
  readCampaigns,
  readStoppedCampaign,
  requireRightTimes,
  settledStop,
  startRefusal,
  whileStopped,
} from "./campaign.js"
import type { CampaignPlan, Unit } from "./campaign-plan.js"
import { digestOf } from "./digest.js"
import {
  CREDENTIAL,
  NULL_CHANGE_PATH,
  type ProjectInput,
  type Task,
  type Template,
  writeProjectFile,
} from "./goppi-project.js"
import {
  attemptOfRunDirectory,
  endCause,
  endedSession,
  type GoppiProviderInput,
  prepareFrozenRun,
  readReceipt,
  silentSession,
} from "./goppi-provider.js"
import type { CampaignState, Stop } from "./journal.js"
import { studyLedger } from "./ledger.js"
import { clockWentBack, usageOf } from "./limits.js"
import { openModelGate } from "./model-gate.js"
import { type CampaignProvider, earlyEnd, type SessionReport, taskOutcome } from "./provider.js"
import { runGoppi } from "./sandbox.js"
import { goppiTime, type Pins, type Study, StudyError, timeLimits } from "./study.js"
import { stopOf } from "./study-result.js"

/**
 * Two small campaigns that go with a pilot. They have its model, its settings and its approval, and
 * the three share one time limit in the frozen pins. No rate and no task selection uses their
 * sessions.
 *
 * The path check runs a few tasks some times before the pilot, so that a wrong setting costs a few
 * sessions and not the pilot. The paired cycle is one bundle of goppi's own paired comparison, up
 * to its held-in judgement. It shows that the way of a goppi user works with the model.
 */
const PATH_CHECK = "path-check"
const PAIRED_CYCLE = "paired-cycle"
const GATE_FLAG = "--for-self-improvement-gate"
/** Goppi runs both sides of each task in its same-batch stage, and again in its held-in stage. */
const SESSIONS_PER_PAIR = 4

type Checks = NonNullable<Pins["model_checks"]>

function checksOf({ pins }: Study): Checks {
  if (pins.model_checks === undefined)
    throw new StudyError("only a pilot with model_checks in its pins.json has these two checks")
  return pins.model_checks
}

/** The study with the plan and the tasks of one of its checks. */
function checkOf(study: Study, name: string, tasks: Task[], units: Unit[]): Study {
  const durationMs = checksOf(study).total_duration_ms
  const sessions = units.reduce((sum, unit) => sum + unit.sessions.length, 0)
  const turns = sessions * study.plan.session.turns
  const plan: CampaignPlan = {
    ...study.plan,
    id: `${study.id}-${name}`,
    caps: { ...study.plan.caps, sessions, turns, durationMs },
    needsEveryUnit: true,
    units,
  }
  return { ...study, plan, project: { ...study.project, tasks } }
}

export function pathCheck(study: Study): Study {
  const { tasks: names, runs } = checksOf(study).path_check
  const tasks = names.map((name) => {
    const task = study.project.tasks.find(({ id }) => id === name)
    if (task === undefined) throw new StudyError(`the path check has an unknown task: ${name}`)
    return task
  })
  const goppiMs = goppiTime(study.pins, tasks.length)
  const units = Array.from({ length: runs }, (_, index): Unit => {
    const batchId = `${PATH_CHECK}-${index + 1}`
    return {
      ...{ index: index + 1, batchId, arm: "a" },
      sessions: tasks.map(({ id }) => ({ id: `${batchId}+a+${id}`, taskId: id })),
      ...timeLimits(tasks.length, study.project.sessionTimeoutMs, goppiMs),
    }
  })
  return checkOf(study, PATH_CHECK, tasks, units)
}

export function pairedCycle(study: Study): Study {
  const { pairs, goppi_time_ms } = checksOf(study).paired_cycle
  const tasks = study.project.tasks.slice(0, pairs)
  if (tasks.length < pairs) throw new StudyError(`the study has fewer than ${pairs} tasks`)
  const sessions = pairs * SESSIONS_PER_PAIR
  const unit: Unit = {
    ...{ index: 1, batchId: PAIRED_CYCLE, arm: "both" },
    // Goppi chooses the order, so a session has the number of its start and no task.
    sessions: Array.from({ length: sessions }, (_, index) => ({
      id: `${PAIRED_CYCLE}+${String(index + 1).padStart(2, "0")}`,
      taskId: "",
    })),
    ...timeLimits(sessions, study.project.sessionTimeoutMs, goppi_time_ms),
  }
  return checkOf(study, PAIRED_CYCLE, tasks, [unit])
}

/** A pilot and its two checks. Another study has only itself. */
export function partsOf(study: Study): Study[] {
  return study.pins.model_checks === undefined
    ? [study]
    : [pathCheck(study), pairedCycle(study), study]
}

/** The parts of a study, each with its ledger. */
export function campaignsOf(study: Study, records: string) {
  return partsOf(study).map((part) => ({ ...part, ledger: studyLedger(part, records) }))
}
type Part = Study & Readonly<{ state: CampaignState }>

/** What stands before a start of a part: its records, the time that is left, and a refusal. */
export type Start = Readonly<{
  plan: CampaignPlan
  state: CampaignState
  /** When the time of a pilot and its checks is over, or undefined when none of them started. */
  deadline: Date | undefined
  /** Why nothing starts now, or undefined. */
  refused: Stop | undefined
}>

/**
 * Looks if a part of the study can start at the time `now`. The parts share one time limit. So all
 * of their records must be in this directory and agree with their ledgers, also when only one part
 * starts. Without a good path check, no other part starts.
 */
export async function startOf(
  study: Study,
  { plan }: Study,
  records: string,
  now = new Date(),
): Promise<Start> {
  const parts = await readCampaigns(records, campaignsOf(study, records), now)
  const [first] = parts
  const own = parts.find((part) => part.plan.id === plan.id)
  if (first === undefined || own === undefined)
    throw new Error(`${plan.id} is no part of ${study.id}`)
  // An end is the reason that counts, also after a bad path check.
  const wrong = own === first || settledStop(plan, own.state) ? undefined : pathRefusal(first)
  if (wrong !== undefined) throw new Error(wrong)
  const deadline = sharedDeadline(study, parts)
  const back = parts.map(({ state }) => clockWentBack(state, now)).find((stop) => stop)
  const refused = startRefusal(plan, own.state, now, deadline) ?? back
  return { plan, state: own.state, deadline, refused }
}

function sharedDeadline({ pins }: Study, parts: readonly Part[]): Date | undefined {
  const starts = parts.flatMap(({ state }) => state.times[0]?.startedAt.getTime() ?? [])
  if (pins.model_checks === undefined || starts.length === 0) return undefined
  return new Date(Math.min(...starts) + pins.model_checks.total_duration_ms)
}

/**
 * Reads the records of the study for its result file. Fails while a later start can go on, because
 * the study has no result before its end. `now` is before the read: when no time is left then, no
 * runner can start after it and change the records.
 */
export async function readOverStudy(study: Study, records: string, now = new Date()) {
  const { plan } = study
  const state = await readStoppedCampaign(records, plan, studyLedger(study, records))
  // Only a pilot that still has room needs the time of its other parts.
  const settled = settledStop(plan, state) !== undefined
  const parts = settled ? [] : await readCampaigns(records, campaignsOf(study, records), now)
  overStop(plan, state, now, sharedDeadline(study, parts))
  return state
}

/** Why no other part starts, or undefined. A wrong setting must cost only these sessions. */
function pathRefusal(path: Part): string | undefined {
  const stop = settledStop(path.plan, path.state)
  const problems =
    stop?.reason === "completed"
      ? pathFindings(path, path.state).problems
      : [stop?.detail ?? stop?.reason ?? "it is not complete"]
  if (problems.length === 0) return undefined
  return `PATH_CHECK_NOT_PASSED: ${problems.join("; ")}. No other part of the pilot starts`
}

/**
 * What the path check found. The pilot must not start while `problems` has an entry. `notes` is for
 * the reader. A wrong answer is no problem of the path, and the context length has its check when
 * the model loads.
 */
export function pathFindings({ project }: Study, { units }: CampaignState) {
  const problems: string[] = []
  const long: string[] = []
  const answers = new Map<string, Set<string>>()
  for (const { unit, start, result } of units) {
    if (start === undefined) continue
    if (result === undefined) problems.push(`${unit.batchId} has no result`)
    const violation = result?.report.violation
    if (violation) problems.push(`${unit.batchId}: ${violation.code}: ${violation.detail}`)
    for (const [index, session] of (result?.report.sessions ?? []).entries()) {
      const task = project.tasks.find(({ id }) => id === unit.sessions[index]?.taskId)
      const found = sessionProblems(session, project.sessionTimeoutMs)
      problems.push(...found.map((problem) => `${session.session_id}: ${problem}`))
      const tooLong = longAnswer(session, task?.expected ?? "")
      if (tooLong !== undefined) long.push(`${session.session_id}: ${tooLong}`)
      if (task === undefined || session.state !== "ended" || session.model_request === null)
        continue
      const others = answers.get(task.id) ?? []
      answers.set(task.id, new Set([...others, session.model_request.answer_sha256]))
    }
  }
  const everyRunEnded = units.every(({ result }) => result !== undefined)
  if (everyRunEnded && units.length > 1 && [...answers.values()].every(({ size }) => size === 1))
    problems.push("no task got two different answers, so a fixed seed is possible")
  // A wrong setting makes nearly every answer longer. A few long ones are answers of the model.
  const sessions = units.reduce((sum, { unit }) => sum + unit.sessions.length, 0)
  return 2 * long.length > sessions
    ? { problems: [...problems, ...long], notes: [] }
    : { problems, notes: long }
}

/** Says when an answer has more than the prompt asks for, which is the final answer only. */
function longAnswer(session: SessionReport, expected: string): string | undefined {
  if (session.state !== "ended") return undefined
  const { end_reason, model_request: request } = session
  if (end_reason === "session_output_cap" || request?.finish_reason === "length")
    return "the limit of output tokens cut the answer"
  const characters = request?.answer_characters ?? 0
  if (characters <= 1.1 * expected.length + 10) return undefined
  return `the answer has ${characters} characters, and the expected one has ${expected.length}`
}

/** What one session is enough for. An answer that the token limit cut counts as a long answer only. */
function sessionProblems(session: SessionReport, limitMs: number): string[] {
  if (session.state === "not_started") return ["it did not start"]
  const { end_reason, model_request: request } = session
  if (request === null) return [`it made no request, and its end reason is ${end_reason}`]
  const rules: [boolean, string][] = [
    [!["finished", "session_output_cap"].includes(end_reason), `the end reason is ${end_reason}`],
    [taskOutcome(session) === undefined, "goppi has no outcome"],
    [
      !["stop", "length"].includes(`${request.finish_reason}`),
      `the finish reason is ${request.finish_reason}`,
    ],
    [request.reasoning, "the answer has reasoning text"],
    [request.answer_characters === 0, "the answer is empty"],
    [
      (request.first_byte_ms ?? limitMs) > limitMs / 4,
      `the first byte came after ${request.first_byte_ms} ms`,
    ],
  ]
  return rules.filter(([broken]) => broken).map(([, problem]) => problem)
}

/** Goppi can end the cycle before all of its sessions ran, for example when the server is down. */
export function cycleProblems({ units }: CampaignState): string[] {
  return units.flatMap(({ result }) => result?.report.early_end?.detail ?? [])
}

/**
 * Every record of the two checks, and goppi's own view of the paired cycle, in one object. The
 * values of the main measurement hold the digest of this file, so nothing of it may change later: it
 * exists only when neither check can start again. A cycle that did not start has the reason in it.
 */
export async function modelChecks(study: Study, records: string, now = new Date()) {
  const limits = checksOf(study)
  const campaigns = campaignsOf(study, records)
  const ledgers = campaigns.map(({ ledger }) => ledger)
  return whileStopped(ledgers, async () => {
    const parts = await readCampaigns(records, campaigns, now)
    const [path, cycle] = parts
    if (path === undefined || cycle === undefined) throw new StudyError("a pilot has two checks")
    for (const { state } of [path, cycle]) requireRightTimes(state)
    const checked = settledStop(path.plan, path.state)
    if (checked === undefined) throw new Error(`${path.plan.id} is not over`)
    const compared = cycleStop(path, cycle, now, sharedDeadline(study, parts))
    const recorded = ({ plan, state }: Part, stop: Stop) => ({
      ...{ sessions_started: usageOf(plan, state.units).sessions, stop, state },
    })
    return {
      schema: "goppi.aa_campaign_model_checks.v1",
      study_id: study.id,
      preregistration_digest: study.preregistrationDigest,
      pins_digest: study.values.pins_digest,
      path_check: {
        ...{ limits: limits.path_check, ...pathFindings(path, path.state) },
        ...recorded(path, checked),
      },
      paired_cycle: {
        ...{ limits: limits.paired_cycle, problems: cycleProblems(cycle.state) },
        goppi_view: await cycleView(cycle, records),
        ...recorded(cycle, compared),
      },
    }
  })
}

/** Why the paired cycle is over or never starts. Fails while it can still start. */
function cycleStop(path: Part, { plan, state }: Part, now: Date, deadline: Date | undefined): Stop {
  const settled = settledStop(plan, state)
  if (settled !== undefined) return settled
  const wrong = pathRefusal(path)
  if (wrong !== undefined) return { reason: "runner_error", detail: wrong }
  const late = overStop(plan, state, now, deadline)
  return state.shifts.length === 0 ? late : stopOf(plan, state)
}

/** Goppi's own view, or null when goppi did not end the cycle. */
async function cycleView({ plan, state }: Part, records: string): Promise<unknown> {
  const file = state.units[0]?.result?.report.goppi_file
  if (!file) return null
  const view = await readFile(viewFile(join(records, "units", plan.id)), "utf8")
  if (digestOf(view) !== file.sha256)
    throw new Error(`${file.name} has another digest than the records`)
  return JSON.parse(view)
}

const ShownSchema = z.object({ view: z.looseObject({ classification: z.string() }) })

/** Runs the unit as one `goppi cycle` run, in the sandbox and behind the gate of a baseline run. */
export function createCycleProvider(input: GoppiProviderInput): CampaignProvider {
  const project = join(input.units, PAIRED_CYCLE, "project")
  const sandbox = { ...input.sandbox, project }
  return {
    async prepare(_unit, signal) {
      const { tasks } = input.project
      // This baseline run never starts. It only makes goppi say which harness it finds.
      const { harness } = await prepareFrozenRun(input, project, "harness", tasks.length, signal)
      await writeProjectFile(project, spec("evidence"), { statement: "A declared null change." })
      await writeProjectFile(project, spec("proposal"), proposal(input.project))
      await runGoppi(sandbox, ["propose", "import", "--spec", spec("proposal")], signal)
      await writeProjectFile(project, spec("plan"), cyclePlan(input.template, input.project))
      await runGoppi(sandbox, ["config", "plan", "seal", "--spec", spec("plan"), GATE_FLAG], signal)
      return { harness_digest: harness.harness_version }
    },

    async run(unit, signal) {
      const { rule, port } = input.project
      const sessions = unit.sessions.length
      const gate = await openModelGate({
        ...{ port, upstreamPort: input.upstreamPort, rule, sessions },
        attemptOf: (name) => attemptOfRunDirectory(project, name),
      })
      try {
        const names = ["--plan", PAIRED_CYCLE, "--run", PAIRED_CYCLE, "--pause-after", "held_in"]
        const model = { socketPath: gate.socketPath, port, environment: CREDENTIAL }
        await runGoppi(sandbox, ["cycle", ...names, GATE_FLAG], signal, model)
        const show = ["run", "show", "--run", PAIRED_CYCLE]
        const { view } = ShownSchema.parse(await runGoppi(sandbox, show, signal))
        const text = `${JSON.stringify(view, null, 2)}\n`
        await writeFile(viewFile(input.units), text, { mode: 0o600 })

        const receipts = await agentReceipts(
          project,
          input.template.verifier.profile_identity_digest,
        )
        const requestsOf = ({ attempt_id }: NativeProcessReceipt) =>
          gate.requests.filter(({ attemptId }) => attemptId === attempt_id)
        const seen = receipts.reduce((sum, receipt) => sum + requestsOf(receipt).length, 0)
        if (receipts.length > sessions || seen < gate.requests.length)
          throw new Error("GOPPI_RECEIPT_MISSING: the receipts and the requests do not agree")
        const reports = unit.sessions.map(({ id }, index): SessionReport => {
          const receipt = receipts[index]
          if (receipt === undefined) return { state: "not_started", session_id: id }
          return endedSession(id, undefined, receipt, requestsOf(receipt))
        })
        const silent = receipts.map((receipt, index) =>
          silentSession(`${unit.sessions[index]?.id}`, receipt, requestsOf(receipt)),
        )
        const cause = `goppi ended the cycle, and its class is "${view.classification}"`
        return {
          sessions: reports,
          early_end: earlyEnd(reports, (last) => endCause(cause, last)),
          goppi_file: { name: `${PAIRED_CYCLE}/view.json`, sha256: digestOf(text) },
          violation: gate.violation() ?? silent.find((violation) => violation !== null) ?? null,
        }
      } finally {
        await gate.close()
      }
    },
  }
}

/** Goppi's own view of the cycle: its judgement, the pairs, the effects and the cost. */
export function viewFile(units: string): string {
  return join(units, PAIRED_CYCLE, "view.json")
}

/** Goppi's records of the agent processes in the order of their start, without the graders. */
async function agentReceipts(project: string, grader: string) {
  const attempts = await readdir(join(project, ".goppi/native-attempts"))
  const receipts = await Promise.all(attempts.map((id) => readReceipt(project, id)))
  const startOf = (receipt: NativeProcessReceipt) => receipt.observed_started_at ?? ""
  return receipts
    .filter((receipt) => receipt !== undefined)
    .filter(({ profile_identity_digest }) => profile_identity_digest !== grader)
    .toSorted((a, b) => startOf(a).localeCompare(startOf(b)))
}

function spec(name: string): string {
  return `.goppi/authoring/${PAIRED_CYCLE}-${name}.json`
}

function proposal({ tasks, createdAt }: ProjectInput) {
  return {
    schema: "goppi.proposal_import_spec.v1",
    proposal_id: PAIRED_CYCLE,
    created_at: createdAt,
    failure_summary: {
      summary_id: PAIRED_CYCLE,
      evidence_strength: "strong",
      failure_code: "null_change",
      hypothesis: "A declared null change. Pi never reads this file.",
      evidence_refs: [{ kind: "evidence", path: spec("evidence") }],
    },
    target: {
      component: "middleware",
      path: NULL_CHANGE_PATH,
      evolve_block: {
        id: "null-change",
        start_marker: "null-change:start",
        end_marker: "null-change:end",
      },
      replacement: "B",
    },
    prediction: {
      benefit: "None. Both sides send the same requests.",
      regressions: [{ risk: "None.", case_ids: tasks.map(({ id }) => `explore:${id}`) }],
    },
    // Goppi also counts the two sides of its confirm task, which run only after the pause.
    rollout_budget: { max_runs: tasks.length * SESSIONS_PER_PAIR + 2, max_cost_usd: 1 },
    provider: { configuration_label: "null-change" },
  }
}

/** The plan of a real goppi user: the default error rate, and every pair complete. */
function cyclePlan({ draft_digest, runner, verifier, resources }: Template, input: ProjectInput) {
  const validity = { claim_id: "data_completeness", effect: "validity" }
  const catastrophe = { claim_id: "catastrophe_absence", effect: "disqualifying" }
  return {
    schema: "goppi.local_native_cycle_plan_authoring.v2",
    backend: "native",
    plan_id: PAIRED_CYCLE,
    approved_draft: draft_digest,
    proposal: PAIRED_CYCLE,
    ...{ runner, verifier, resources },
    repeats: 1,
    measurement_policy: {
      schema: "goppi.measurement_policy.v2",
      profile: "stable",
      expected_repeats: 1,
      stable_claims: [
        ...["catastrophe_absence", "target_improvement", "non_regression"],
        ...["confirmation_readiness", "evaluation_reliability", "data_completeness"],
        "selection_validity",
      ],
      primary_inference_repeat_index: 0,
      confirmation: { mode: "disabled" },
      primary_metric: {
        kind: "paired_binary_task_success_rate",
        success_source: "independent_verifier",
        analysis_unit: "case",
        contrast: "candidate_minus_baseline",
      },
      fixed_horizon: {
        alpha: 0.05,
        non_inferiority_margin: 0.1,
        minimum_pairs: input.tasks.length,
        minimum_meaningful_improvement: 0.05,
      },
      completeness: { maximum_case_drop_rate: 0 },
      aa: { alpha: 0.05, minimum_splits: 20, minimum_agreement: 0.8 },
    },
    gate_policy: {
      schema: "goppi.gate_claim_policy.v1",
      required_claims: {
        same_batch: [catastrophe, validity],
        held_in: [
          ...[catastrophe, validity],
          { claim_id: "target_improvement", effect: "disqualifying" },
        ],
        held_out: [
          validity,
          { claim_id: "non_regression", effect: "disqualifying" },
          { claim_id: "confirmation_readiness", effect: "validity" },
        ],
      },
    },
  }
}
