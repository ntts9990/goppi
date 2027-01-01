import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { z } from "zod"

import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { type CampaignPlan, parseAmount, reservedTime, type Unit } from "./campaign-plan.js"
import { digestOf } from "./digest.js"
import {
  EXTENSION_PATH,
  extensionSource,
  type ProjectInput,
  type Task,
  verifierSource,
} from "./goppi-project.js"
import { UNLOAD_LIMIT_MS } from "./local-model.js"

/**
 * The frozen files of one study, and the plan that they give. The formats of the assignment table
 * and of the values belong to `experiments/aa-rate`, and its own commands check them.
 */
const Digest = z.string().regex(/^sha256:[0-9a-f]{64}$/)
const Money = z.object({ amount: z.string(), currency: z.string() })
/** A file with its path from the top directory of a checkout or of a harness. */
const FileSchema = z.strictObject({ path: z.string(), sha256: Digest })

const AssignmentSchema = z.object({
  study_id: z.string(),
  sessions: z.array(
    z.object({
      session_id: z.string(),
      bundle_id: z.string(),
      arm: z.string(),
      task_id: z.string(),
      sequence: z.number(),
    }),
  ),
})
const ValuesSchema = z.object({
  purpose: z.enum(["pilot", "main"]),
  pins_digest: Digest,
  execution: z.object({
    evidence: z.enum(["synthetic", "fake_provider", "local_model", "paid_provider"]),
    approval: z.object({ status: z.string(), reference: z.string().optional() }),
  }),
  configuration: z.object({
    goppi: z.object({ version: z.string(), revision: z.string() }),
    harness: z.object({ digest: Digest, request_extension: FileSchema }),
    agent_cli: z.object({ name: z.string(), version: z.string(), executable_sha256: Digest }),
    model: z.string(),
    sampling: z.array(z.object({ name: z.string(), value: z.string() })),
    evaluator: z.object({ digest: Digest }),
  }),
  tasks: z.array(z.object({ id: z.string(), source: z.string(), digest: Digest })),
  // The result file carries a copy of the limits, with every field that the format has.
  limits: z.looseObject({
    campaign: z.looseObject({
      sessions: z.number(),
      turns: z.number(),
      duration_ms: z.number(),
      /** The time that must be left before a bundle starts. */
      bundle_reserve_ms: z.number(),
      cost: Money,
    }),
    session: z.looseObject({
      turns: z.number(),
      duration_ms: z.number(),
      cost: Money,
      worst_case_cost: Money,
      worst_case: z.enum(["verified", "not_verified"]),
    }),
  }),
})
export type Values = z.infer<typeof ValuesSchema>

/** Everything outside the study formats that decides what a session does. */
const PinsSchema = z
  .strictObject({
    schema: z.literal("goppi.aa_campaign_pins.v1"),
    /** When these values were fixed. Goppi gets it as the creation time of the tasks. */
    created_at: z.iso.datetime(),
    /** The goppi checkout that runs, and the in-toto `dirHash` of its built `dist` directory. */
    goppi: z.strictObject({ revision: z.string(), dist_dir_hash: z.string() }),
    /** The program of the agent CLI, as a path in the goppi checkout. */
    agent_cli: FileSchema,
    node: z.strictObject({ version: z.string(), sha256: Digest }),
    model: z.strictObject({
      name: z.string(),
      /** The digest that Ollama lists for the model. */
      digest: z.string().regex(/^[0-9a-f]{64}$/),
      port: z.number().int().positive(),
      /** The name and version of the server, for example `ollama 0.40.21`. */
      server: z.string(),
    }),
    /** The settings of every request. A request carries no other setting and no tool. */
    request: z.record(z.string(), z.union([z.string(), z.number()])),
    /** The settings that no request carries. `not_set` says that the server chooses the value. */
    server_settings: z.looseObject({
      seed: z.literal("not_set"),
      server_context_length: z.number().int().positive(),
    }),
    system_prompt: z.string(),
    tasks: FileSchema,
    grader: FileSchema,
    /** The program that goppi runs for each answer: the grader, and goppi's protocol around it. */
    verifier_program_sha256: Digest,
    /** The time of goppi itself and of one load of the model, for a run of so many sessions. */
    goppi_time_ms: z.record(z.string().regex(/^[1-9]\d*$/), z.number().int().positive()),
    /** The two checks that go with a pilot. A main measurement has the same file, and no checks. */
    model_checks: z
      .strictObject({
        /** The most time for the checks and the pilot together, from the first start of any of them. */
        total_duration_ms: z.number().int().positive(),
        /** Some tasks of the study, and how many goppi runs do all of them. */
        path_check: z.strictObject({
          tasks: z.array(z.string()).min(1),
          runs: z.number().int().positive(),
        }),
        /** Each of the first tasks of the study is one pair. */
        paired_cycle: z.strictObject({
          pairs: z.number().int().positive(),
          goppi_time_ms: z.number().int().positive(),
        }),
      })
      .optional(),
  })
  .readonly()
export type Pins = z.infer<typeof PinsSchema>

const TaskSchema = z.looseObject({
  id: z.string(),
  source: z.string(),
  instruction: z.string(),
  /** Not empty, because an empty answer would pass. */
  expected: z.string().regex(/\S/),
})
const TasksSchema = z.object({ tasks: z.array(TaskSchema) })

export type Study = Readonly<{
  id: string
  preregistrationDigest: string
  assignmentDigest: string
  values: Values
  pins: Pins
  project: ProjectInput
  plan: CampaignPlan
}>

export class StudyError extends Error {
  constructor(message: string) {
    super(`STUDY_INVALID: ${message}`)
    this.name = "StudyError"
  }
}

export const REPOSITORY = fileURLToPath(new URL("../../", import.meta.url))
/** How long the runner waits for goppi to end after the time limit of a unit. */
const ABORT_GRACE_MS = 10_000

/**
 * Reads `assignment.json`, `preregistration.json` and `pins.json` of one study. The directory of a
 * main measurement also has a directory `pilot` with the first two and the `result.json` of its
 * pilot, because the frozen values name these files.
 */
export async function readStudy(directory: string): Promise<Study> {
  const assignmentPath = join(directory, "assignment.json")
  const valuesPath = join(directory, "preregistration.json")
  const pilot = join(directory, "pilot")
  const pilotFiles = existsSync(pilot) ? ["preregistration", "assignment", "result"] : []
  const said = await studyCommand(
    ...["freeze.mjs", valuesPath, "--assignment", assignmentPath],
    ...pilotFiles.flatMap((name) => [`--pilot-${name}`, join(pilot, `${name}.json`)]),
  )
  const assignment = AssignmentSchema.parse(JSON.parse(await readFile(assignmentPath, "utf8")))
  const values = ValuesSchema.parse(JSON.parse(await readFile(valuesPath, "utf8")))
  const pinned = await readFile(join(directory, "pins.json"))
  if (digestOf(pinned) !== values.pins_digest)
    throw new StudyError("pins.json has another digest than the frozen values")
  const all = PinsSchema.parse(JSON.parse(pinned.toString("utf8")))
  // The checks and their time limit belong to the pilot, whose pins the main measurement has.
  const pins = values.purpose === "main" ? { ...all, model_checks: undefined } : all
  const taskIds = [...new Set(assignment.sessions.map(({ task_id }) => task_id))]
  const tasks = await readTasks(pins, taskIds)
  const project = await projectInput(pins, tasks, values.limits.session)
  requireFrozen(values, pins, tasks, project)
  requireApproval(values)

  const preregistrationDigest = printedDigest(said, "preregistration_digest")
  return {
    id: assignment.study_id,
    preregistrationDigest,
    assignmentDigest: printedDigest(said, "assignment_digest"),
    values,
    pins,
    project,
    plan: campaignPlan(assignment, preregistrationDigest, values, pins),
  }
}

/** Runs a documented command of the study formats and returns what it prints. */
export async function studyCommand(name = "", ...args: string[]): Promise<string> {
  const script = join(REPOSITORY, "experiments/aa-rate", name)
  try {
    return (await promisify(execFile)(process.execPath, [script, ...args])).stdout
  } catch (cause) {
    const { stdout = "", stderr = "" } = cause as { stdout?: string; stderr?: string }
    throw new StudyError(`${name}: ${stdout}${stderr}`.trim())
  }
}

function printedDigest(text: string, name: string): string {
  const digest = new RegExp(`^${name} (sha256:[0-9a-f]{64})$`, "m").exec(text)?.[1]
  if (digest === undefined) throw new StudyError(`freeze.mjs printed no ${name}`)
  return digest
}

/** What the runner would do must be what the frozen values say. */
function requireFrozen(
  { configuration, tasks: frozenTasks }: Values,
  pins: Pins,
  tasks: readonly z.infer<typeof TaskSchema>[],
  project: ProjectInput,
): void {
  const { harness } = configuration
  const frozen: Record<string, string> = {
    model: configuration.model,
    "goppi revision": configuration.goppi.revision,
    "agent CLI": configuration.agent_cli.executable_sha256,
    "path of the request extension": harness.request_extension.path,
    "request extension": harness.request_extension.sha256,
    evaluator: configuration.evaluator.digest,
    "verifier program": pins.verifier_program_sha256,
    ...Object.fromEntries(configuration.sampling.map(({ name, value }) => [name, value])),
    ...Object.fromEntries(frozenTasks.map(({ id, digest }) => [`task ${id}`, digest])),
  }
  const planned: Record<string, unknown> = {
    model: pins.model.name,
    "goppi revision": pins.goppi.revision,
    "agent CLI": pins.agent_cli.sha256,
    "path of the request extension": EXTENSION_PATH,
    "request extension": digestOf(extensionSource(project)),
    evaluator: pins.grader.sha256,
    "verifier program": digestOf(verifierSource(project.graderSource)),
    ...pins.request,
    ...pins.server_settings,
    ...Object.fromEntries(tasks.map((task) => [`task ${task.id}`, digestOf(canonicalJson(task))])),
  }
  const names = [...new Set([...Object.keys(frozen), ...Object.keys(planned)])]
  const different = names.filter((name) => frozen[name] !== String(planned[name]))
  if (different.length > 0)
    throw new StudyError(`the runner would not use the frozen value of: ${different.join(", ")}`)
}

/**
 * A session against a model needs the approval of the limits. Nothing here can approve it. The
 * check of the values asks for the approval too, and this rule must hold without that check.
 */
export function requireApproval({ execution }: Pick<Values, "execution">): void {
  if (execution.evidence === "fake_provider") return
  if (execution.evidence !== "local_model")
    throw new StudyError(`this runner has no way to run a ${execution.evidence} study`)
  if (execution.approval.status !== "approved")
    throw new StudyError("the limits of a local_model study need an approval")
}

/** Reads a pinned file of a checkout, and refuses other bytes than the pinned ones. */
export async function readPinned(checkout: string, file: z.infer<typeof FileSchema>) {
  const bytes = await readFile(join(checkout, file.path))
  if (digestOf(bytes) !== file.sha256) throw new StudyError(`${file.path} has another digest`)
  return bytes.toString("utf8")
}

/** The entries of the pinned task file, in the order of the assignment table. */
async function readTasks(pins: Pins, taskIds: readonly string[]) {
  const { tasks } = TasksSchema.parse(JSON.parse(await readPinned(REPOSITORY, pins.tasks)))
  return taskIds.map((id) => {
    const task = tasks.find((candidate) => candidate.id === id)
    if (task === undefined) throw new StudyError(`no task has the name ${id}`)
    return task
  })
}

async function projectInput(
  pins: Pins,
  tasks: readonly z.infer<typeof TaskSchema>[],
  session: Values["limits"]["session"],
): Promise<ProjectInput> {
  const outputTokens = pins.request["max_tokens"]
  if (typeof outputTokens !== "number") throw new StudyError("pins.json has no max_tokens")
  return {
    tasks: tasks.map(
      ({ id, source, instruction, expected }): Task => ({ id, source, instruction, expected }),
    ),
    graderSource: await readPinned(REPOSITORY, pins.grader),
    systemPrompt: pins.system_prompt,
    rule: {
      model: pins.model.name,
      settings: pins.request,
      requestsPerSession: session.turns,
    },
    port: pins.model.port,
    outputTokens,
    contextLength: pins.server_settings.server_context_length,
    sessionTimeoutMs: session.duration_ms,
    createdAt: pins.created_at,
  }
}

function campaignPlan(
  assignment: z.infer<typeof AssignmentSchema>,
  digest: string,
  { limits }: Values,
  pins: Pins,
): CampaignPlan {
  const { campaign, session } = limits
  const units: Omit<Unit, keyof ReturnType<typeof timeLimits>>[] = []
  for (const planned of assignment.sessions.toSorted((a, b) => a.sequence - b.sequence)) {
    const entry = { id: planned.session_id, taskId: planned.task_id }
    const last = units.at(-1)
    if (last?.batchId === planned.bundle_id && last.arm === planned.arm)
      units[units.length - 1] = { ...last, sessions: [...last.sessions, entry] }
    else
      units.push({
        index: units.length + 1,
        batchId: planned.bundle_id,
        arm: planned.arm,
        sessions: [entry],
      })
  }
  const plan: CampaignPlan = {
    id: assignment.study_id,
    digest,
    currency: campaign.cost.currency,
    caps: {
      sessions: campaign.sessions,
      turns: campaign.turns,
      durationMs: campaign.duration_ms,
      costMicros: parseAmount(campaign.cost.amount),
    },
    session: {
      turns: session.turns,
      costMicros: parseAmount(session.worst_case_cost.amount),
      worstCaseVerified: session.worst_case === "verified",
    },
    abortGraceMs: ABORT_GRACE_MS,
    releaseMs: UNLOAD_LIMIT_MS,
    units: units.map((unit) => ({
      ...unit,
      ...timeLimits(
        unit.sessions.length,
        session.duration_ms,
        goppiTime(pins, unit.sessions.length),
      ),
    })),
  }
  // The check of the result uses the frozen reserve, and the runner uses its own. They are one value.
  for (const units of Map.groupBy(plan.units, ({ batchId }) => batchId).values()) {
    const reserve = units.reduce((sum, unit) => sum + reservedTime(plan, unit), 0)
    if (reserve !== campaign.bundle_reserve_ms)
      throw new StudyError(
        `a bundle reserves ${reserve} ms, and the frozen bundle_reserve_ms is ${campaign.bundle_reserve_ms}`,
      )
  }
  return plan
}

/**
 * Every session at its time cap, and two times the time of goppi itself with one load of the model.
 * No session runs during the load and the preparation, so they get only the second part.
 */
export function timeLimits(sessions: number, sessionMs: number, goppiMs: number) {
  return { timeLimitMs: sessions * sessionMs + 2 * goppiMs, prepareLimitMs: 2 * goppiMs }
}

export function goppiTime(pins: Pins, sessions: number): number {
  const goppiMs = pins.goppi_time_ms[String(sessions)]
  if (goppiMs === undefined)
    throw new StudyError(`pins.json has no measured goppi time for ${sessions} sessions`)
  return goppiMs
}
