/**
 * Drives the shipped synthetic example through the public CLI commands. The service refuses
 * credentials, passes only bounded host environment names, and fills approval only for generated
 * synthetic cases. Native processes are the default; the caller may select optional Docker.
 */

import { refuseLiveCommand } from "../application/live-command.js"
import type { LocalExecutionProgressEvent } from "../application/live-execution/cancellation.js"
import { createLocalCommandPort } from "../application/live-execution/command.js"
import {
  assertLocalExampleUnchanged,
  fillLocalExampleApproval,
  type LocalExampleApproval,
  type LocalExampleResult,
  type LocalExampleScenario,
} from "../application/live-execution/example.js"
import {
  type ApplicationCommandService,
  createApplicationCommandService,
} from "../application/orchestration/command-service.js"
import { DigestSchema } from "../contracts/common.js"
import { LocalAliasSchema } from "../contracts/local-alias.js"
import { runCli } from "./run.js"
import { type SignalSource, withLocalExecutionSignalHandlers } from "./signal-cancellation.js"

/**
 * `HOME` and `TMPDIR` are what Docker's own CLI needs to find its socket and scratch space, and
 * `PATH` is what finds the executable. `GOPPI_DOCKER_EXECUTABLE` travels here as well as to the
 * command port, so the value the run sees and the value the port uses cannot drift apart.
 */
const SYNTHETIC_EXAMPLE_ENVIRONMENT_NAMES = [
  "HOME",
  "PATH",
  "TMPDIR",
  "GOPPI_DOCKER_EXECUTABLE",
] as const

export function syntheticExampleEnvironment(
  host: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string>> {
  const environment: Record<string, string> = {}
  for (const name of SYNTHETIC_EXAMPLE_ENVIRONMENT_NAMES) {
    const value = host[name]
    if (value !== undefined) environment[name] = value
  }
  return environment
}

export class SyntheticExampleCredentialRefusedError extends Error {
  readonly code = "SYNTHETIC_EXAMPLE_CREDENTIAL_REFUSED"

  constructor() {
    super("SYNTHETIC_EXAMPLE_CREDENTIAL_REFUSED")
    this.name = "SyntheticExampleCredentialRefusedError"
  }
}

/**
 * The example runs a pinned Node binary with no network, so a credential request means the plan
 * is not the one this driver drives. The command port reports the code as the run's failure.
 */
export async function refuseSyntheticExampleCredential(): Promise<never> {
  throw new SyntheticExampleCredentialRefusedError()
}

export type SyntheticExampleServiceOptions = Readonly<{
  /** The Docker CLI the run should use; a missing binary is refused, never replaced by `docker`. */
  backend?: "native" | "docker"
  dockerExecutable?: string
  /** When present, the cycle and gate are cancelled through the CLI's own signal path (129 / 130 / 143). */
  cancellation?: Readonly<{ controller: AbortController; source?: SignalSource }>
  onProgress?: (event: LocalExecutionProgressEvent) => void
  onEosaWait?: (
    wait: Readonly<{ step: string; text: Readonly<{ ko: string; en: string }> }>,
  ) => void
  /** @internal Test seam to isolate eosa trust checks from host `/tmp/.git`. */
  eosaAccountHome?: string
}>

/** Built per call, so the run uses the Docker executable this caller asks for. */
export function createSyntheticExampleCommandService(
  options: SyntheticExampleServiceOptions,
): ApplicationCommandService {
  const cancellation = options.cancellation
  const port = createLocalCommandPort({
    resolveCredential: refuseSyntheticExampleCredential,
    ...(options.onProgress === undefined ? {} : { onProgress: options.onProgress }),
    ...(options.onEosaWait === undefined ? {} : { onEosaWait: options.onEosaWait }),
    ...(options.eosaAccountHome === undefined ? {} : { eosaAccountHome: options.eosaAccountHome }),
    ...(options.dockerExecutable === undefined
      ? {}
      : { dockerExecutable: options.dockerExecutable }),
    ...(cancellation === undefined ? {} : { signal: cancellation.controller.signal }),
  })
  return createApplicationCommandService({
    executeLiveCommand: refuseLiveCommand,
    executeLocalCommand:
      cancellation === undefined
        ? port
        : withLocalExecutionSignalHandlers(port, cancellation.controller, cancellation.source),
  })
}

export type CommandRecord = Readonly<{ argv: readonly string[]; exitCode: number }>

export type CommandInvocation = Readonly<{
  argv: readonly string[]
  exitCode: number
  stdout: string
  stderr: string
  /** The parsed JSON body, or an empty object when the command printed none. */
  payload: Readonly<Record<string, unknown>>
}>

export type SyntheticExampleErrorCode =
  /** A command exited non-zero; `invocation` carries what it printed. */
  | "SYNTHETIC_EXAMPLE_STEP_REFUSED"
  /** A command succeeded but did not report a value the next step needs. */
  | "SYNTHETIC_EXAMPLE_OUTPUT_INVALID"

export class SyntheticExampleError extends Error {
  readonly code: SyntheticExampleErrorCode
  readonly invocation: CommandInvocation | undefined

  constructor(code: SyntheticExampleErrorCode, message: string, invocation?: CommandInvocation) {
    super(message)
    this.name = "SyntheticExampleError"
    this.code = code
    this.invocation = invocation
  }
}

export type SyntheticExampleStep =
  | "init"
  | "init_example"
  | "approval"
  | "evalset_draft"
  | "evalset_approve"
  | "proposal_import"
  | "plan_seal"
  | "cycle"

export type SyntheticExampleRequest = Readonly<{
  scenario: LocalExampleScenario
  backend?: "native" | "docker"
  /**
   * `comparison` seals and runs `measurement_policy.v3` without `--for-self-improvement-gate`.
   * `self_improvement_gate` (default for direct v2 callers) keeps the v2 gate workflow.
   */
  policyMode?: "comparison" | "self_improvement_gate"
  projectRoot: string
  alias: string
  approval: LocalExampleApproval
  /**
   * Refuse with `EXAMPLE_TEMPLATE_CHANGED` unless every generated example file is still exactly
   * what `goppi init example` wrote, for a caller that reports the run as the shipped example.
   * The same-condition export leaves it off: it rewrites the plan's declared criteria itself.
   */
  requireUnchangedExample?: boolean
  service: ApplicationCommandService
  environment: Readonly<Record<string, string | undefined>>
  /** Runs after the approval is filled and before the evalset is drafted or the plan sealed. */
  beforeDraft?: (paths: LocalExampleResult["paths"]) => Promise<void>
  /**
   * Awaited before each step starts. Throwing stops the drive there, with every earlier step
   * complete and this one not begun.
   */
  onStep?: (step: SyntheticExampleStep) => void | Promise<void>
  /** Called after each command returns, refused or not, in order. */
  onCommand?: (record: CommandRecord) => void
}>

export type SyntheticExampleRun = Readonly<{
  paths: LocalExampleResult["paths"]
  approvedEvalset: Readonly<{ alias: string; draftDigest: string }>
  planAlias: string
  planDigest: string
  /** The seal command's own report of whether sealing contacted a model. */
  modelContacted: boolean
  /** Every invocation in order, with its exit code. */
  commands: readonly CommandRecord[]
}>

export async function driveSyntheticExample(
  request: SyntheticExampleRequest,
): Promise<SyntheticExampleRun> {
  const commands: CommandRecord[] = []
  const invoke = async (step: SyntheticExampleStep, argv: readonly string[]) => {
    await request.onStep?.(step)
    const invocation = await invokeCli(
      request.projectRoot,
      argv,
      request.service,
      request.environment,
    )
    const record = { argv, exitCode: invocation.exitCode }
    commands.push(record)
    request.onCommand?.(record)
    // `cycle` exits 0 for a run it completes, whatever the run was classified as: only `gate` maps
    // the quality exit code onto the process (`src/cli/run.ts`). There are two exceptions: a completed
    // run without any complete pair exits 3 with `RUN_MEASURED_NOTHING`, and one whose view cannot be
    // read exits 3 with `LOCAL_RUN_VIEW_UNREADABLE`. They have no result to show, so they end the
    // example as a refused command does, and accepting only 0 keeps each from being read as a result.
    if (invocation.exitCode !== 0) {
      throw new SyntheticExampleError(
        "SYNTHETIC_EXAMPLE_STEP_REFUSED",
        `\`goppi ${argv.join(" ")}\` in ${request.projectRoot} exited ${invocation.exitCode}: ` +
          `${invocation.stderr.trim() || invocation.stdout.trim() || "no output"}`,
        invocation,
      )
    }
    return commandData(argv, invocation.payload)
  }

  await invoke("init", ["init", "--target", "harness", "--json"])
  const example = await invoke("init_example", [
    "init",
    "example",
    "--scenario",
    request.scenario,
    "--json",
  ])
  const paths = examplePaths(example)

  await request.onStep?.("approval")
  await fillLocalExampleApproval(request.projectRoot, {
    scenario: request.scenario,
    approval: request.approval,
  })
  const assertUnchanged = async () => {
    if (request.requireUnchangedExample !== true) return
    await assertLocalExampleUnchanged(request.projectRoot, {
      scenario: request.scenario,
      approval: request.approval,
    })
  }
  await assertUnchanged()
  await request.beforeDraft?.(paths)

  const drafted = await invoke("evalset_draft", [
    "evalset",
    "draft",
    "--spec",
    paths.evalset_authoring,
    "--json",
  ])
  const draftAlias = stringField(drafted, "alias", "evalset draft")
  const draftDigest = stringField(drafted, "draft_digest", "evalset draft")
  if (
    drafted["schema"] !== "goppi.local_command_output.v1" ||
    drafted["action"] !== "evalset_draft" ||
    !LocalAliasSchema.safeParse(draftAlias).success ||
    !DigestSchema.safeParse(draftDigest).success
  )
    throw new SyntheticExampleError(
      "SYNTHETIC_EXAMPLE_OUTPUT_INVALID",
      "`goppi evalset draft` reported an invalid draft identity.",
    )
  const approved = await invoke("evalset_approve", [
    "evalset",
    "approve",
    "--draft",
    draftAlias,
    "--spec",
    paths.evalset_approval,
    "--json",
  ])
  if (
    approved["schema"] !== "goppi.local_command_output.v1" ||
    approved["action"] !== "evalset_approve" ||
    approved["decision"] !== "approved" ||
    approved["alias"] !== draftAlias ||
    approved["draft_digest"] !== draftDigest
  )
    throw new SyntheticExampleError(
      "SYNTHETIC_EXAMPLE_OUTPUT_INVALID",
      "`goppi evalset approve` did not bind the drafted evaluation set.",
    )
  await invoke("proposal_import", ["propose", "import", "--spec", paths.proposal_import, "--json"])
  const comparison = request.policyMode === "comparison"
  const planSpecPath =
    request.backend === "docker"
      ? comparison
        ? paths.comparison_docker_plan_authoring
        : paths.docker_plan_authoring
      : comparison
        ? paths.comparison_native_plan_authoring
        : paths.native_plan_authoring
  const gateFlag = comparison ? [] : ["--for-self-improvement-gate"]
  const sealed = await invoke("plan_seal", [
    "config",
    request.backend === "docker" ? "docker-plan" : "plan",
    "seal",
    ...gateFlag,
    "--spec",
    planSpecPath,
    "--json",
  ])
  const sealCommand = request.backend === "docker" ? "config docker-plan seal" : "config plan seal"
  const planAlias = stringField(sealed, "alias", sealCommand)
  const planDigest = stringField(sealed, "plan_digest", sealCommand)
  const modelContacted = sealed["model_contacted"]
  if (typeof modelContacted !== "boolean") {
    throw new SyntheticExampleError(
      "SYNTHETIC_EXAMPLE_OUTPUT_INVALID",
      `goppi ${sealCommand} did not report model_contacted.`,
    )
  }
  // The draft, approve, import and seal commands read the files again, so an edit made while they
  // ran would otherwise be sealed. Checking again before the cycle refuses one that is still
  // there; an edit undone before this check is not seen.
  await assertUnchanged()
  await invoke("cycle", [
    "cycle",
    request.backend === "docker" ? "--docker-plan" : "--plan",
    planAlias,
    ...gateFlag,
    "--run",
    request.alias,
    "--json",
  ])

  return {
    paths,
    approvedEvalset: { alias: draftAlias, draftDigest },
    planAlias,
    planDigest,
    modelContacted,
    commands,
  }
}

/** Runs one CLI command in `projectRoot` and parses the JSON body it printed, if any. */
export async function invokeCli(
  projectRoot: string,
  argv: readonly string[],
  service: ApplicationCommandService,
  environment: Readonly<Record<string, string | undefined>>,
): Promise<CommandInvocation> {
  const out: string[] = []
  const err: string[] = []
  const exitCode = await runCli(
    argv,
    {
      cwd: projectRoot,
      env: environment,
      platform: process.platform,
      nodeVersion: process.versions.node,
      stdout: (text) => out.push(text),
      stderr: (text) => err.push(text),
    },
    service,
  )
  const stdout = out.join("")
  // A non-JSON body is reported by the caller's exit-code check with the raw text.
  return { argv, exitCode, stdout, stderr: err.join(""), payload: parseJsonObject(stdout) ?? {} }
}

export function parseJsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text)
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

function examplePaths(example: Readonly<Record<string, unknown>>): LocalExampleResult["paths"] {
  const paths = example["paths"]
  if (typeof paths !== "object" || paths === null) {
    throw new SyntheticExampleError(
      "SYNTHETIC_EXAMPLE_OUTPUT_INVALID",
      "`goppi init example` reported no `paths`, so the example's own files cannot be located.",
    )
  }
  const record = paths as Record<string, unknown>
  return {
    evalset_authoring: stringField(record, "evalset_authoring", "init example"),
    evalset_approval: stringField(record, "evalset_approval", "init example"),
    proposal_import: stringField(record, "proposal_import", "init example"),
    aa_plan_authoring: stringField(record, "aa_plan_authoring", "init example"),
    native_plan_authoring: stringField(record, "native_plan_authoring", "init example"),
    docker_plan_authoring: stringField(record, "docker_plan_authoring", "init example"),
    comparison_native_plan_authoring: stringField(
      record,
      "comparison_native_plan_authoring",
      "init example",
    ),
    comparison_docker_plan_authoring: stringField(
      record,
      "comparison_docker_plan_authoring",
      "init example",
    ),
    synthetic_evidence: stringField(record, "synthetic_evidence", "init example"),
    task_runner: stringField(record, "task_runner", "init example"),
  }
}

/** Unwraps the envelope the view commands use; the local output commands print it bare. */
function commandData(
  argv: readonly string[],
  payload: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const status = payload["status"]
  if (status === undefined) return payload
  const inner = payload["data"]
  if (status !== "success" || typeof inner !== "object" || inner === null) {
    throw new SyntheticExampleError(
      "SYNTHETIC_EXAMPLE_OUTPUT_INVALID",
      `\`goppi ${argv.join(" ")}\` reported status "${String(status)}" with no data body.`,
    )
  }
  return inner as Record<string, unknown>
}

function stringField(
  record: Readonly<Record<string, unknown>>,
  name: string,
  command: string,
): string {
  const value = record[name]
  if (typeof value !== "string" || value.length === 0) {
    throw new SyntheticExampleError(
      "SYNTHETIC_EXAMPLE_OUTPUT_INVALID",
      `\`goppi ${command}\` reported no \`${name}\`.`,
    )
  }
  return value
}
