import { resolve } from "node:path"
import {
  type ApplicationCommandRequest,
  type ApplicationCommandResult,
  sealApplicationCommandResult,
} from "./application/command-contracts.js"
import {
  CurrentLocalRunViewSchema,
  refuseUnreadableLocalRunView,
  renderApplicationCommand,
  unreadableLocalRunView,
} from "./application/command-presentation.js"
import { refuseLiveCommand } from "./application/live-command.js"
import { createLocalCommandPort } from "./application/live-execution/command.js"
import { resolveLocalProviderCredential } from "./application/live-execution/credentials.js"
import {
  createApplicationCommandService,
  executeApplicationCommand,
} from "./application/orchestration/command-service.js"
import { startPackageMeasurement } from "./application/package-measurement.js"
import { exactRunAliasOption } from "./application/required-options.js"
import { safeHostEnvironment } from "./commands/environment.js"
import { tokenizeExtensionArguments } from "./extension/arguments.js"

export type GoppiExtensionCommandContext = Readonly<{
  cwd: string
  hasUI: boolean
  isProjectTrusted?: unknown
  signal?: AbortSignal | undefined
  ui?: Readonly<{
    notify: (message: string, level?: "info" | "warning" | "error") => void
    setStatus?: (key: string, text: string | undefined) => void
  }>
}>

export type GoppiExtensionCommand = Readonly<{
  description: string
  handler: (args: string, context: GoppiExtensionCommandContext) => Promise<void>
}>

export type GoppiExtensionApi = Readonly<{
  registerCommand: (name: string, command: GoppiExtensionCommand) => void
  on?: (event: "session_shutdown", handler: () => Promise<void>) => void
  sendMessage: (
    message: { customType: string; content: string; display: boolean; details?: unknown },
    options?: { triggerTurn?: boolean },
  ) => void
}>

type InvocationOptions = Readonly<{
  signal?: AbortSignal
  onProgress?: (
    event:
      | Readonly<{ phase: "preparing" }>
      | Readonly<{
          phase: "stage_started" | "stage_completed"
          stage: "same_batch" | "held_in" | "held_out"
          run_id: string
        }>
      | Readonly<{
          phase: "transport_wait"
          stage: "same_batch" | "held_in" | "held_out"
          outcome: "waiting" | "connected" | "budget_exhausted"
          probes: number
          waited_seconds: number
        }>,
  ) => void
}>
export type GoppiExtensionExecutor = (
  request: ApplicationCommandRequest,
  options: InvocationOptions,
) => Promise<ApplicationCommandResult>
type RunningEvaluation = Readonly<{
  controller: AbortController
  settled: Promise<ApplicationCommandResult>
}>
type CancelState =
  | "cancelled"
  | "not_running"
  | "cleanup_pending"
  | "completed"
  /** Completed, but this version cannot read the view of the run. */
  | "unreadable"
  | "failed"

const COMMANDS = [
  ["goppi-init", "init", "Initialize a goppi project or example"],
  ["goppi-doctor", "doctor", "Check goppi project readiness"],
  ["goppi-evaluate", "cycle", "Evaluate a sealed local plan"],
  ["goppi-report", "report", "Show stored evaluation evidence"],
  ["goppi-runs", "run", "List stored runs or show one run by alias"],
  ["goppi-external", "external", "List or show external import evidence"],
] as const

/** Runtime state belongs to one host activation, never to a process-wide singleton. */
export function createGoppiExtension(
  execute: GoppiExtensionExecutor = executeLocal,
): (api: GoppiExtensionApi) => void {
  return (api) => {
    // A host process may seal stages for a long time; its package is measured from activation on.
    void startPackageMeasurement()
    const running = new Map<string, RunningEvaluation>()
    let closing = false
    api.on?.("session_shutdown", async () => {
      closing = true
      const jobs = [...running.values()]
      for (const job of jobs) job.controller.abort()
      await Promise.allSettled(jobs.map((job) => job.settled))
    })

    for (const [name, command, description] of COMMANDS) {
      api.registerCommand(name, {
        description,
        handler: async (text, context) => {
          const trusted = projectTrust(context)
          let request: ApplicationCommandRequest
          try {
            request = extensionRequest(
              command,
              trusted
                ? (command === "run" || command === "external") && text.trim() === ""
                  ? ["list"]
                  : tokenizeExtensionArguments(text)
                : [],
              context,
              trusted,
            )
          } catch {
            publish(
              api,
              context,
              failure(command, "COMMAND_INPUT_INVALID", "EXTENSION_ARGUMENTS_INVALID"),
            )
            return
          }
          const alias =
            command === "cycle" &&
            (request.args.includes("--docker-plan") || request.args.includes("--plan"))
              ? exactRunAliasOption(request.args)
              : undefined
          if (!trusted || alias === undefined) {
            publish(api, context, await guardedExecute(execute, request, {}))
            return
          }
          if (closing || typeof api.on !== "function" || typeof api.sendMessage !== "function") {
            publish(
              api,
              context,
              failure(
                command,
                "COMMAND_FAILED",
                closing ? "PI_SESSION_CLOSING" : "PI_HOST_CAPABILITY_UNAVAILABLE",
              ),
            )
            return
          }
          const key = evaluationKey(context.cwd, alias)
          if (running.has(key)) {
            publish(
              api,
              context,
              failure(command, "COMMAND_FAILED", "LOCAL_EVALUATION_ALREADY_RUNNING"),
            )
            return
          }
          const controller = new AbortController()
          const signal =
            context.signal === undefined
              ? controller.signal
              : AbortSignal.any([controller.signal, context.signal])
          const statusKey = `goppi:${alias}`
          const settled = Promise.resolve()
            .then(() =>
              guardedExecute(execute, request, {
                signal,
                onProgress: (event) =>
                  status(
                    context,
                    statusKey,
                    event.phase === "preparing"
                      ? `${alias}: preparing`
                      : event.phase === "transport_wait"
                        ? `${alias}: ${event.stage} waiting for the provider (${event.outcome}, ${event.probes} probes, ${event.waited_seconds}s)`
                        : `${alias}: ${event.stage} ${event.phase}`,
                  ),
              }),
            )
            .then((result) => {
              publish(api, context, result)
              return result
            })
            .finally(() => {
              if (running.get(key)?.controller === controller) {
                running.delete(key)
                status(context, statusKey, undefined)
              }
            })
          running.set(key, { controller, settled })
          status(context, statusKey, `${alias}: starting`)
          await settled
        },
      })
    }

    api.registerCommand("goppi-cancel", {
      description: "Cancel an active evaluation in this project",
      handler: async (text, context) => {
        if (!projectTrust(context)) {
          publish(api, context, failure("cycle", "PROJECT_UNTRUSTED", "PROJECT_UNTRUSTED"))
          return
        }
        let args: readonly string[]
        try {
          args = tokenizeExtensionArguments(text)
        } catch {
          publish(
            api,
            context,
            failure("cycle", "COMMAND_INPUT_INVALID", "EXTENSION_ARGUMENTS_INVALID"),
          )
          return
        }
        const alias =
          args.length === 2 && args[0] === "--run" ? exactRunAliasOption(args) : undefined
        if (alias === undefined) {
          publish(
            api,
            context,
            failure("cycle", "COMMAND_INPUT_INVALID", "LOCAL_CANCEL_ARGUMENTS_INVALID"),
          )
          return
        }
        const job = running.get(evaluationKey(context.cwd, alias))
        if (job === undefined) {
          cancelMessage(api, context, alias, "not_running")
          return
        }
        job.controller.abort()
        const result = await job.settled
        const code = failureCode(result)
        let state: CancelState
        if (code === "LOCAL_EXECUTION_CANCELLED") state = "cancelled"
        else if (code === "LOCAL_CANCELLATION_CLEANUP_PENDING") state = "cleanup_pending"
        else if (refuseUnreadableLocalRunView(result) !== undefined) state = "unreadable"
        else if (result.status === "success") state = "completed"
        else state = "failed"
        cancelMessage(api, context, alias, state)
      },
    })
  }
}

async function executeLocal(
  request: ApplicationCommandRequest,
  options: InvocationOptions,
): Promise<ApplicationCommandResult> {
  if (!request.host.trusted) return executeApplicationCommand(request)
  const environment = process.env
  const dockerExecutable = environment["GOPPI_DOCKER_EXECUTABLE"]
  return createApplicationCommandService({
    executeLiveCommand: refuseLiveCommand,
    executeLocalCommand: createLocalCommandPort({
      ...options,
      resolveCredential: (input) => resolveLocalProviderCredential({ ...input, environment }),
      ...(dockerExecutable === undefined ? {} : { dockerExecutable }),
    }),
  })(request)
}

async function guardedExecute(
  execute: GoppiExtensionExecutor,
  request: ApplicationCommandRequest,
  options: InvocationOptions,
) {
  try {
    return await execute(request, options)
  } catch {
    return failure(request.command, "COMMAND_FAILED", "EXTENSION_EXECUTION_FAILED")
  }
}

function extensionRequest(
  command: ApplicationCommandRequest["command"],
  args: readonly string[],
  context: GoppiExtensionCommandContext,
  trusted: boolean,
): ApplicationCommandRequest {
  return {
    schema: "goppi.command_request.v1",
    command,
    args,
    format: "human",
    host: { kind: "pi_extension", trusted, has_ui: context.hasUI },
    system: {
      cwd: context.cwd,
      env: trusted ? safeHostEnvironment(process.env) : {},
      node_version: process.versions.node,
      platform: process.platform,
    },
  }
}

function failure(
  command: ApplicationCommandRequest["command"],
  code: "COMMAND_FAILED" | "COMMAND_INPUT_INVALID" | "PROJECT_UNTRUSTED",
  failureCode: string,
): ApplicationCommandResult {
  return sealApplicationCommandResult({
    schema: "goppi.command_result.v1",
    command,
    status: "refused",
    code,
    exit_code: 3,
    data: {
      failure_code: failureCode,
      remediation:
        "Check project trust, command arguments and the evaluation status before retrying.",
    },
    human_review: "required",
    merge_authorized: false,
    revert_authorized: false,
  })
}

function publish(
  api: GoppiExtensionApi,
  context: GoppiExtensionCommandContext,
  result: ApplicationCommandResult,
): void {
  const refusal = refuseUnreadableLocalRunView(result)
  if (refusal !== undefined) {
    sendHostMessage(api, context, {
      customType: "goppi-result",
      content: `${unreadableLocalRunView(result)}\n`,
      display: true,
      details: refusal,
    })
    const toast =
      failureCode(refusal) === "VERSION_NOT_READ"
        ? `goppi ${result.command}: refused (VERSION_NOT_READ)`
        : `goppi ${result.command}: the local run view cannot be read`
    notify(context, toast, "error")
    return
  }
  const content = renderApplicationCommand(result)
  sendHostMessage(api, context, {
    customType: "goppi-result",
    content,
    display: true,
    details: result,
  })
  const view = CurrentLocalRunViewSchema.safeParse(result.data)
  const quality = view.success ? view.data.quality_exit_code : result.exit_code
  const summary = view.success
    ? `goppi ${result.command}: ${view.data.classification}`
    : "goppi " +
      result.command +
      ": " +
      result.status +
      " (" +
      String(failureCode(result) ?? result.code) +
      ")"
  notify(
    context,
    summary,
    quality === 0 ? "info" : quality === 2 || quality === 4 ? "warning" : "error",
  )
}

function cancelMessage(
  api: GoppiExtensionApi,
  context: GoppiExtensionCommandContext,
  alias: string,
  state: CancelState,
): void {
  const unreadable = state === "unreadable"
  const status = unreadable ? "completed" : state
  const content = `goppi ${alias}: ${status}${unreadable ? ". The run finished before the cancellation took effect. Its result cannot be read, so there is no decision." : ""}`
  sendHostMessage(api, context, {
    customType: "goppi-cancel",
    content,
    display: true,
    details: {
      run_alias: alias,
      status,
      ...(unreadable ? { failure_code: "LOCAL_RUN_VIEW_UNREADABLE" } : {}),
    },
  })
  const isError = unreadable || state === "cleanup_pending" || state === "failed"
  notify(context, content, isError ? "error" : "info")
}

function sendHostMessage(
  api: GoppiExtensionApi,
  context: GoppiExtensionCommandContext,
  message: Parameters<GoppiExtensionApi["sendMessage"]>[0],
): void {
  try {
    api.sendMessage(message, { triggerTurn: false })
  } catch {
    notify(
      context,
      "goppi could not display the command result. Inspect CLI output or stored evidence as applicable.",
      "error",
    )
    throw new Error("GOPPI_MESSAGE_PUBLICATION_FAILED")
  }
}

function notify(
  context: GoppiExtensionCommandContext,
  message: string,
  level: "info" | "warning" | "error",
): void {
  if (!context.hasUI) return
  try {
    context.ui?.notify(message, level)
  } catch {
    /* UI failure is not an execution failure. */
  }
}

function status(
  context: GoppiExtensionCommandContext,
  key: string,
  text: string | undefined,
): void {
  if (!context.hasUI) return
  try {
    context.ui?.setStatus?.(key, text)
  } catch {
    /* UI failure is not an execution failure. */
  }
}

function evaluationKey(cwd: string, alias: string): string {
  return JSON.stringify([resolve(cwd), alias])
}

function failureCode(result: ApplicationCommandResult): unknown {
  return typeof result.data === "object" && result.data !== null && "failure_code" in result.data
    ? result.data["failure_code"]
    : undefined
}

function projectTrust(context: GoppiExtensionCommandContext): boolean {
  if (typeof context.isProjectTrusted !== "function") return false
  try {
    return Reflect.apply(context.isProjectTrusted, context, []) === true
  } catch {
    return false
  }
}

export const goppiExtension = createGoppiExtension()
// biome-ignore lint/style/noDefaultExport: Pi loads the package extension default export.
export { goppiExtension as default }
