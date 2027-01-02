import { createHmac } from "node:crypto"
import { mkdir, readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import { z } from "zod"

import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../src/content-addressing/length-prefixed-sha256.js"
import {
  type NativeProcessReceipt,
  verifyNativeProcessReceipt,
} from "../../src/runtime/native-contracts.js"
import type { Unit } from "./campaign-plan.js"
import { digestOf } from "./digest.js"
import {
  CREDENTIAL,
  copyProject,
  type ProjectInput,
  type Template,
  writeProjectFile,
} from "./goppi-project.js"
import { type GateRequest, type ModelGate, openModelGate } from "./model-gate.js"
import {
  type CampaignProvider,
  type EndedSession,
  earlyEnd,
  type ModelRequest,
  type SessionReport,
  type UnitReport,
} from "./provider.js"
import { PROJECT_IN_SANDBOX, runGoppi, type Sandbox } from "./sandbox.js"

export type GoppiProviderInput = Readonly<{
  template: Template
  project: ProjectInput
  sandbox: Omit<Sandbox, "project">
  /** Where each unit gets its own directory, with a copy of the project and the export. */
  units: string
  /** The port of the server that gets the requests. */
  upstreamPort: number
  /** The digest that goppi must give the harness of every run. */
  harnessDigest: string
  /** Who approved the sessions, for the grant that goppi asks for. */
  authorizedBy: string
}>

function unitName(unit: Unit): string {
  return `${unit.batchId}-${unit.arm}`
}

/** Runs each unit as one `goppi baseline` run, in a sandbox and in its own copy of the project. */
export function createGoppiProvider(input: GoppiProviderInput): CampaignProvider {
  const prepared = new Map<number, Preparation>()

  return {
    async prepare(unit, signal) {
      const alias = unitName(unit)
      const project = join(input.units, alias, "project")
      const sessions = unit.sessions.length
      const preparation = await prepareFrozenRun(input, project, alias, sessions, signal)
      const now = Date.now()
      await writeProjectFile(project, grantPath(alias), {
        schema: "goppi.baseline_execution_grant.v1",
        authorization_id: `grant-${alias}`,
        run_alias: alias,
        input_binding_digest: preparation.input_binding_digest,
        authorized_by: input.authorizedBy,
        authorized_at: new Date(now).toISOString(),
        // The runner ends the unit itself after this time.
        expires_at: new Date(now + 2 * unit.timeLimitMs).toISOString(),
        ...rolloutBudget(sessions),
      })
      prepared.set(unit.index, preparation)
      return { harness_digest: preparation.harness.harness_version }
    },

    async run(unit, signal) {
      const preparation = prepared.get(unit.index)
      if (preparation === undefined) throw new Error(`UNIT_NOT_PREPARED: unit ${unit.index}`)
      const alias = unitName(unit)
      const project = join(input.units, alias, "project")
      const output = join(input.units, alias, "export")
      const sandbox = { ...input.sandbox, project }
      const { rule, port } = input.project
      const gate = await openModelGate({
        ...{ port, upstreamPort: input.upstreamPort, rule, sessions: unit.sessions.length },
        attemptIds: unit.sessions.map(({ taskId }) => attemptIdOf(preparation.run_id, taskId)),
        attemptOf: (name) => attemptOfRunDirectory(project, name),
      })
      try {
        const command = ["baseline", "execute", "--run", alias, "--authorization", grantPath(alias)]
        const model = { socketPath: gate.socketPath, port, environment: CREDENTIAL }
        const executed = await runGoppi(sandbox, command, signal, model, NOTHING_MEASURED)
        const { result } = ExecutedSchema.parse(executed)
        await mkdir(output, { mode: 0o700 })
        const exported = ["run", "export-baseline", "--run", alias, "--output", "/output/rows"]
        await runGoppi({ ...sandbox, output }, exported, signal)
        const rows = await readFile(join(output, "rows/rows.jsonl"))
        // The gate must not close before a failure in the report has its handler.
        return await unitReport(unit, project, preparation, result.terminal_reason, rows, gate)
      } finally {
        await gate.close()
      }
    },
  }
}

/** Prepares a run, and refuses another harness than the frozen one. */
export async function prepareFrozenRun(
  input: GoppiProviderInput,
  project: string,
  alias: string,
  sessions: number,
  signal: AbortSignal,
): Promise<Preparation> {
  const preparation = await prepareRun(input, project, alias, sessions, signal)
  const { harness_version } = preparation.harness
  if (harness_version !== input.harnessDigest)
    throw new Error(`HARNESS_CHANGED: goppi has ${harness_version}`)
  return preparation
}

/**
 * Makes the copy of the project for one goppi run, and prepares the run. Goppi starts no session
 * here, and it says which harness it found.
 */
export async function prepareRun(
  { template, sandbox }: Pick<GoppiProviderInput, "template" | "sandbox">,
  project: string,
  alias: string,
  sessions: number,
  signal: AbortSignal,
): Promise<Preparation> {
  await copyProject(template, project)
  const spec = `.goppi/authoring/${alias}.json`
  await writeProjectFile(project, spec, {
    schema: "goppi.baseline_discovery_plan_authoring.v2",
    plan_id: alias,
    approved_draft: template.draft_digest,
    backend: "native",
    runner: template.runner,
    verifier: template.verifier,
    resources: template.resources,
    rollout_budget: rolloutBudget(sessions),
    retention_profile: "audit_private",
  })
  const command = ["baseline", "prepare", "--spec", spec, "--run", alias]
  return PreparedSchema.parse(await runGoppi({ ...sandbox, project }, command, signal)).preparation
}

/** Goppi wants a cost limit. It holds nothing here, because goppi reads no cost of this model. */
function rolloutBudget(sessions: number) {
  return {
    max_fresh_runner_attempts: sessions,
    max_reported_cost_usd: 0.01,
    reported_cost_is_not_provider_billing_cap: true,
  }
}

function grantPath(alias: string): string {
  return `.goppi/authoring/grant-${alias}.json`
}

/**
 * How a goppi after 0.0.5 fails when no session of a run has an outcome. The run is complete, and
 * its rows tell what happened, as in 0.0.5, which reports no failure.
 */
const NOTHING_MEASURED = "RUN_MEASURED_NOTHING"

const PreparedSchema = z.object({
  preparation: z.object({
    run_id: z.string(),
    input_binding_digest: z.string(),
    harness: z.object({ harness_version: z.string() }),
  }),
})
export type Preparation = z.infer<typeof PreparedSchema>["preparation"]
const ExecutedSchema = z.object({ result: z.object({ terminal_reason: z.string() }) })
const RowSchema = z.object({
  case_id: z.string(),
  attempt: z.object({ attempt_id: z.string().nullish(), status: z.string() }).nullish(),
  outcome: z.object({ primary_status: z.string(), reason: z.string() }),
})
type Row = z.infer<typeof RowSchema>

async function unitReport(
  unit: Unit,
  project: string,
  preparation: Preparation,
  terminalReason: string,
  exported: Buffer,
  gate: ModelGate,
): Promise<UnitReport> {
  const rows = exported
    .toString("utf8")
    .trim()
    .split("\n")
    .map((line) => RowSchema.parse(JSON.parse(line)))
  const sessions: SessionReport[] = []
  let silent: UnitReport["violation"] = null
  for (const session of unit.sessions) {
    const attemptId = attemptIdOf(preparation.run_id, session.taskId)
    const row = rows.find(({ case_id }) => case_id === session.taskId)
    if (row === undefined) throw new Error(`GOPPI_ROW_MISSING: ${session.id}`)
    const recorded = row.attempt?.attempt_id
    if (typeof recorded === "string" && recorded !== attemptId)
      throw new Error(`GOPPI_ATTEMPT_UNKNOWN: ${session.id}`)
    const receipt = await readReceipt(project, attemptId)
    const requests = gate.requests.filter((request) => request.attemptId === attemptId)
    if (receipt !== undefined) {
      sessions.push(endedSession(session.id, row, receipt, requests))
      silent ??= silentSession(session.id, receipt, requests)
      continue
    }
    // For example, the disk was full. Nobody knows how this session ended.
    if (requests.length > 0) throw new Error(`GOPPI_RECEIPT_MISSING: ${session.id}`)
    sessions.push({ state: "not_started", session_id: session.id })
  }
  return {
    sessions,
    early_end: earlyEnd(sessions, (last) =>
      endCause(`goppi ended the run with "${terminalReason}"`, last),
    ),
    goppi_file: { name: `${unitName(unit)}/rows.jsonl`, sha256: digestOf(exported) },
    violation: gate.violation() ?? silent,
  }
}

/** Goppi derives the id of an attempt from the run and the task. */
export function attemptIdOf(runId: string, taskId: string): string {
  const parts = ["goppi:baseline-discovery-attempt:v2", runId, taskId, "runner"]
  return calculateLengthPrefixedSha256(parts).slice("sha256:".length)
}

const KeySchema = z.object({ key: z.string().regex(/^[0-9a-f]{64}$/) })

/**
 * The attempt of the project whose run directory has this name, or undefined. A goppi after 0.0.5
 * makes the name from the id with the key of the project (`runDirectoryName` in
 * `src/runtime/native-store.ts`), and reserves the attempt before it starts the agent.
 */
export async function attemptOfRunDirectory(
  project: string,
  name: string,
): Promise<string | undefined> {
  const file = await readFile(join(project, ".goppi/native-authentication-key.json"), "utf8")
  const key = Buffer.from(KeySchema.parse(JSON.parse(file)).key, "hex")
  const nameOf = (attempt_id: string) => {
    const payload = { schema: "goppi.native_run_directory_name.v1", attempt_id }
    const named = { root: PROJECT_IN_SANDBOX, artifact: "native-run-directory", payload }
    return createHmac("sha256", key).update(canonicalJson(named)).digest("hex").slice(0, 16)
  }
  return (await readdir(join(project, ".goppi/native-attempts"))).find((id) => nameOf(id) === name)
}

/** Goppi's record of the agent process, or undefined when it started none for this attempt. */
export async function readReceipt(
  project: string,
  attemptId: string,
): Promise<NativeProcessReceipt | undefined> {
  const directory = join(project, ".goppi/native-attempts", attemptId)
  try {
    const text = await readFile(join(directory, "receipt.json"), "utf8")
    return verifyNativeProcessReceipt((JSON.parse(text) as { payload: unknown }).payload)
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw cause
  }
}

export function endedSession(
  sessionId: string,
  row: Pick<Row, "attempt" | "outcome"> | undefined,
  receipt: NativeProcessReceipt,
  requests: readonly GateRequest[],
): SessionReport {
  if (receipt.observed_started_at === null) throw new Error(`GOPPI_START_UNKNOWN: ${sessionId}`)
  return {
    state: "ended",
    session_id: sessionId,
    end_reason: endReason(row, receipt, requests),
    goppi: row?.outcome ?? null,
    started_at: receipt.observed_started_at,
    ended_at: receipt.observed_finished_at,
    duration_ms: receipt.duration_ms === null ? "unknown" : Math.round(receipt.duration_ms),
    turns: requests.length,
    internal_requests: requests.length,
    model_request: requests[0] === undefined ? null : withoutId(requests[0]),
    charge: { source: "no_charge" },
  }
}

function endReason(
  row: Pick<Row, "attempt"> | undefined,
  receipt: NativeProcessReceipt,
  requests: readonly GateRequest[],
): EndedSession["end_reason"] {
  if (receipt.termination_reason === "timeout") return "session_time_cap"
  // After a failure of the model server, goppi exports the session without its attempt. A paired
  // cycle has no export, and the gate saw the failure too.
  const failed =
    row === undefined
      ? requests.some(({ status, finish_reason }) => status !== 200 || finish_reason === null)
      : !row.attempt?.attempt_id
  if (receipt.exit_code !== 0 || failed) return "error"
  const cut = requests.some(({ finish_reason }) => finish_reason === "length")
  return cut ? "session_output_cap" : "finished"
}

function withoutId({ attemptId: _id, receivedAt: _at, ...request }: GateRequest): ModelRequest {
  return request
}

export function endCause(ended: string, last: EndedSession | undefined): string {
  if (last === undefined) return `${ended} before its first session`
  const { status, finish_reason } = last.model_request ?? {}
  const answer = `the HTTP status ${status ?? "none"} and the finish reason ${finish_reason ?? "none"}`
  return `${ended} after ${last.session_id}, whose answer had ${answer}`
}

/**
 * An agent that ends by itself and never asked the model has another model or no extension. One
 * that ran into its time cap or was killed can have ended before its request.
 */
export function silentSession(
  sessionId: string,
  { termination_reason }: NativeProcessReceipt,
  requests: readonly GateRequest[],
): UnitReport["violation"] {
  return termination_reason === "completed" && requests.length === 0
    ? { code: "no_model_request", detail: `${sessionId} made no request at the gate` }
    : null
}
