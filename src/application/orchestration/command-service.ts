import { DocumentVersionError } from "../../measurement/document-version.js"
import { ProjectError } from "../../project/errors.js"
import { ProjectDataIdentityError } from "../../project/project-identity-store.js"
import { WorkspaceAuthorityError } from "../../project/workspace-authority-store.js"
import { SUPPORTED_NODE_TEXT } from "../../runtime/node-version.js"
import {
  type ApplicationCommandRequest,
  type ApplicationCommandResult,
  evalsetHelpTopic,
  InternalApplicationCommandRequestSchema,
  sealApplicationCommandResult,
} from "../command-contracts.js"
import { commandUsage } from "../command-usage.js"
import { checkConfigMigration } from "../config.js"
import { executeCostScoreCommand, isCostScoreCommand } from "../cost-score-command.js"
import { diagnoseProject } from "../doctor.js"
import { ApplicationError } from "../errors.js"
import { inspectApprovedEvalset, isEvalsetInspectionCommand } from "../evalset-inspection.js"
import { inventoryEvalset, isEvalsetInventoryCommand } from "../evalset-inventory.js"
import { executeFixtureCommand, isFixtureCommand } from "../fixture-pilot/service.js"
import { executeIdentityCommand } from "../identity-command.js"
import { initializeProject } from "../init.js"
import {
  type LiveCommandOutcome,
  type LiveCommandPort,
  parseLiveCommandOutcome,
  refuseLiveCommand,
} from "../live-command.js"
import { isLocalCommand, type LocalCommandPort, sealLocalCommandOutcome } from "../local-command.js"
import {
  executeObservationCommand,
  isObservationCommand,
  observationFailureCode,
  observationFailureDetails,
} from "../observation-command.js"
import { executeExternalCommand } from "../offline-assessment/external-run/command.js"
import { ExternalRunError, externalRemediation } from "../offline-assessment/external-run/errors.js"
import { ProjectAdoptionError } from "../project-adoption.js"
import { executeReadQuery } from "../run-query.js"
import type { ReadQueryInput } from "../usability-contracts.js"

const AUTHORITY = {
  human_review: "required",
  merge_authorized: false,
  revert_authorized: false,
} as const

const LIVE_EXECUTION_UNAVAILABLE_DATA = {
  spawn_attempted: false,
  remediation: "Complete project setup and use the fixture pilot before live execution.",
} as const

export type ApplicationCommandService = (
  request: ApplicationCommandRequest,
) => Promise<ApplicationCommandResult>

export async function executeApplicationCommand(input: unknown): Promise<ApplicationCommandResult> {
  return executeApplicationCommandWith(input, refuseLiveCommand)
}

export function createApplicationCommandService({
  executeLiveCommand,
  executeLocalCommand,
}: {
  readonly executeLiveCommand: LiveCommandPort
  readonly executeLocalCommand?: LocalCommandPort
}): ApplicationCommandService {
  return (request) =>
    executeApplicationCommandWith(request, executeLiveCommand, executeLocalCommand)
}

async function executeApplicationCommandWith(
  input: unknown,
  executeLiveCommand: LiveCommandPort,
  executeLocalCommand?: LocalCommandPort,
): Promise<ApplicationCommandResult> {
  const request = InternalApplicationCommandRequestSchema.parse(input)
  if (!request.host.trusted) {
    return result(request, "refused", "PROJECT_UNTRUSTED", 3, { access: "denied" })
  }
  if (request.args.includes("--help")) {
    const topic = request.command === "evalset" ? evalsetHelpTopic(request.args[0]) : undefined
    return result(request, "success", "COMMAND_HELP", 0, {
      help: true,
      ...(topic === undefined ? {} : { topic }),
    })
  }
  try {
    return await executeTrustedCommand(request, executeLiveCommand, executeLocalCommand)
  } catch (cause) {
    const inputGuidance =
      request.command === "doctor" || request.command === "report"
        ? {
            remediation: `Check the required options: ${commandUsage(request.command).split("\n")[0]}`,
          }
        : {}
    const failureGuidance =
      request.command === "doctor"
        ? {
            remediation:
              "Preserve the project files. Check .goppi/config.json and run goppi doctor --human.",
          }
        : request.command === "report"
          ? {
              remediation:
                "Preserve the project evidence. Run goppi run list --human to inspect saved aliases.",
            }
          : {}
    if (cause instanceof DocumentVersionError)
      return result(request, "refused", "COMMAND_INPUT_INVALID", 3, {
        failure_code: cause.code,
        message: cause.message,
        remediation: cause.remediation,
      })
    if (
      cause instanceof ProjectDataIdentityError ||
      cause instanceof WorkspaceAuthorityError ||
      cause instanceof ProjectAdoptionError
    )
      return result(request, "refused", "COMMAND_FAILED", 3, {
        identity_code: cause.code,
        ...failureGuidance,
      })
    const observationCode = observationFailureCode(cause)
    if (observationCode !== undefined) {
      return result(request, "refused", "COMMAND_FAILED", 3, {
        storage_code: observationCode,
        ...failureGuidance,
        ...observationFailureDetails(cause),
      })
    }
    if (cause instanceof ApplicationError) {
      if (cause.code === "NODE_VERSION_UNSUPPORTED")
        return result(request, "refused", "COMMAND_FAILED", 3, {
          failure_code: cause.code,
          remediation: `Use ${SUPPORTED_NODE_TEXT} before initializing this project; the default config binds the exact host executable. No project files were written.`,
        })
      return result(request, "refused", "COMMAND_INPUT_INVALID", 3, {
        application_code: cause.code,
        ...inputGuidance,
      })
    }
    if (cause instanceof ProjectError) {
      return result(request, "refused", "COMMAND_FAILED", 3, {
        project_code: cause.code,
        ...failureGuidance,
      })
    }
    if (cause instanceof ExternalRunError)
      return result(
        request,
        cause.incomplete ? "setup_incomplete" : "refused",
        cause.incomplete ? "COMMAND_COMPLETED" : "COMMAND_FAILED",
        cause.incomplete ? 2 : 3,
        {
          failure_code: cause.code,
          remediation: externalRemediation(
            cause.code,
            request.args[0]?.startsWith("staged-") === true,
          ),
        },
      )
    return result(request, "refused", "COMMAND_FAILED", 3, {
      failure: "redacted",
      ...failureGuidance,
    })
  }
}

async function executeTrustedCommand(
  request: ApplicationCommandRequest,
  executeLiveCommand: LiveCommandPort,
  executeLocalCommand?: LocalCommandPort,
): Promise<ApplicationCommandResult> {
  if (isCostScoreCommand(request))
    return sealLocalCommandOutcome(request, await executeCostScoreCommand(request.args))
  if (
    request.command === "run" &&
    (request.args[0] === "list" ||
      request.args[0] === "show" ||
      request.args[0] === "diagnose" ||
      request.args[0] === "state")
  ) {
    return executeRunQuery(request)
  }
  if (request.command === "run" && isObservationCommand(request.args)) {
    return result(
      request,
      "success",
      "COMMAND_COMPLETED",
      0,
      await executeObservationCommand(request),
    )
  }
  if (request.command === "external") {
    const data = await executeExternalCommand(request)
    const incomplete =
      typeof data === "object" && data !== null && "state" in data && data.state === "incomplete"
    return result(
      request,
      incomplete ? "setup_incomplete" : "success",
      "COMMAND_COMPLETED",
      incomplete ? 2 : 0,
      data,
    )
  }
  if (executeLocalCommand !== undefined && isLocalCommand(request) && !isFixtureCommand(request)) {
    return sealLocalCommandOutcome(request, await executeLocalCommand(request))
  }
  switch (request.command) {
    case "init":
      return initialize(request)
    case "doctor":
      return doctor(request)
    case "config":
      return config(request)
    case "evalset": {
      if (
        request.args[0] === "answer-template" ||
        request.args[0] === "assess-answers" ||
        request.args[0] === "inspect-assessment"
      )
        return result(request, "refused", "COMMAND_INPUT_INVALID", 3, {
          failure_code: "ASSESSMENT_COMMAND_RETIRED",
          remediation:
            "Use goppi assessment author with explicit component files, or prepare with an existing canonical case spec; then review-material, review, execute and show. Use goppi assessment show to read a historical assessment.",
        })
      if (isEvalsetInspectionCommand(request.args)) {
        const inspection = await inspectApprovedEvalset(request.system.cwd, request.args)
        return result(
          request,
          inspection.status,
          inspection.code,
          inspection.exit_code,
          inspection.data,
        )
      }
      if (isEvalsetInventoryCommand(request.args)) {
        const gitExecutable = environmentValue(request.system.env, "GOPPI_GIT_EXECUTABLE")
        return result(
          request,
          "success",
          "COMMAND_COMPLETED",
          0,
          await inventoryEvalset({
            root: request.system.cwd,
            args: request.args,
            ...(gitExecutable === undefined ? {} : { gitExecutable }),
          }),
        )
      }
      if (isFixtureCommand(request)) {
        return result(
          request,
          "success",
          "COMMAND_COMPLETED",
          0,
          await executeFixtureCommand(request),
        )
      }
      return liveResult(request, parseLiveCommandOutcome(await executeLiveCommand(request)))
    }
    case "run":
    case "measure":
    case "gate":
    case "propose":
    case "report":
    case "cycle": {
      if (isFixtureCommand(request)) {
        return result(
          request,
          "success",
          "COMMAND_COMPLETED",
          0,
          await executeFixtureCommand(request),
        )
      }
      return liveResult(request, parseLiveCommandOutcome(await executeLiveCommand(request)))
    }
    case "baseline":
      return liveResult(request, parseLiveCommandOutcome(await executeLiveCommand(request)))
    case "assessment":
    case "setup":
      throw new ApplicationError("CLI_USAGE_INVALID", { command: request.command })
  }
}

function executeRunQuery(request: ApplicationCommandRequest): Promise<ApplicationCommandResult> {
  return executeReadQuery(request.system.cwd, runReadQuery(request.args), {
    node_version: request.system.node_version,
    platform: request.system.platform,
  })
}

/**
 * The read query of `goppi run list|show|diagnose|state` arguments, which the command runs and
 * whose agent result `--json-envelope` prints. Malformed arguments are a usage error.
 */
export function runReadQuery(args: readonly string[]): ReadQueryInput {
  const [action, ...rest] = args
  const allowed = action === "list" ? ["--limit", "--cursor"] : ["--run"]
  const options = new Map<string, string>()
  let includeAttempts = false
  for (let index = 0; index < rest.length; ) {
    const name = rest[index]
    if (name === "--include-attempts") {
      if (action !== "show" || includeAttempts) {
        throw new ApplicationError("CLI_USAGE_INVALID", { command: "run" })
      }
      includeAttempts = true
      index += 1
      continue
    }
    const value = rest[index + 1]
    if (
      name === undefined ||
      !allowed.includes(name) ||
      options.has(name) ||
      value === undefined ||
      value.startsWith("--")
    ) {
      throw new ApplicationError("CLI_USAGE_INVALID", { command: "run" })
    }
    options.set(name, value)
    index += 2
  }
  if (action === "show" || action === "diagnose" || action === "state") {
    const alias = options.get("--run")
    if (alias === undefined) throw new ApplicationError("CLI_USAGE_INVALID", { command: "run" })
    return {
      action:
        action === "show"
          ? "get_run"
          : action === "diagnose"
            ? "diagnose_run"
            : "get_execution_state",
      run_alias: alias,
      ...(action === "show" && includeAttempts ? { include_attempts: true } : {}),
    }
  }
  const limit = options.get("--limit")
  if (limit !== undefined && !/^[1-9][0-9]*$/.test(limit)) {
    throw new ApplicationError("CLI_USAGE_INVALID", { command: "run" })
  }
  return {
    action: "list_runs",
    ...(limit === undefined ? {} : { limit: Number(limit) }),
    ...(options.has("--cursor") ? { cursor: options.get("--cursor") } : {}),
  }
}

function liveResult(
  request: ApplicationCommandRequest,
  outcome: LiveCommandOutcome,
): ApplicationCommandResult {
  return result(
    request,
    outcome.status,
    outcome.code,
    outcome.exit_code,
    request.command === "report"
      ? {
          ...LIVE_EXECUTION_UNAVAILABLE_DATA,
          remediation: `Check the required options: ${commandUsage("report").split("\n")[0]}`,
        }
      : LIVE_EXECUTION_UNAVAILABLE_DATA,
  )
}

function environmentValue(
  environment: Readonly<Record<string, string | undefined>>,
  name: string,
): string | undefined {
  return environment[name]
}

async function initialize(request: ApplicationCommandRequest): Promise<ApplicationCommandResult> {
  const target = optionValue(request.args, "--target")
  if (request.args.length !== 2) {
    throw new ApplicationError("CLI_USAGE_INVALID", { command: request.command })
  }
  const output = await initializeProject(request.system.cwd, target)
  return result(request, "success", "COMMAND_COMPLETED", 0, output)
}

async function doctor(request: ApplicationCommandRequest): Promise<ApplicationCommandResult> {
  if (request.args.length !== 0) {
    throw new ApplicationError("CLI_USAGE_INVALID", { command: request.command })
  }
  const output = await diagnoseProject({
    root: request.system.cwd,
    env: request.system.env,
    platform: parsePlatform(request.system.platform),
    nodeVersion: request.system.node_version,
  })
  return result(
    request,
    output.status === "ready"
      ? "success"
      : output.status === "setup_incomplete"
        ? "setup_incomplete"
        : "refused",
    "COMMAND_COMPLETED",
    output.exit_code,
    output,
  )
}

async function config(request: ApplicationCommandRequest): Promise<ApplicationCommandResult> {
  if (request.args[0] === "identity")
    return result(request, "success", "COMMAND_COMPLETED", 0, await executeIdentityCommand(request))
  if (request.args.length !== 2 || request.args[0] !== "migrate" || request.args[1] !== "--check") {
    throw new ApplicationError("CLI_USAGE_INVALID", { command: request.command })
  }
  const output = await checkConfigMigration(request.system.cwd)
  return result(
    request,
    output.kind === "up_to_date" ? "success" : "setup_incomplete",
    "COMMAND_COMPLETED",
    output.kind === "up_to_date" ? 0 : 2,
    output,
  )
}

function result(
  request: ApplicationCommandRequest,
  status: "success" | "setup_incomplete" | "refused",
  code:
    | "COMMAND_COMPLETED"
    | "COMMAND_FAILED"
    | "COMMAND_HELP"
    | "COMMAND_INPUT_INVALID"
    | "ISOLATED_EXECUTION_UNAVAILABLE"
    | "PROJECT_UNTRUSTED",
  exitCode: 0 | 2 | 3,
  data: unknown,
): ApplicationCommandResult {
  return sealApplicationCommandResult({
    schema: "goppi.command_result.v1",
    command: request.command,
    status,
    code,
    exit_code: exitCode,
    data,
    ...AUTHORITY,
  })
}

function optionValue(args: readonly string[], option: string): string {
  const index = args.indexOf(option)
  const value = index < 0 ? undefined : args[index + 1]
  if (value === undefined || value.startsWith("--")) {
    throw new ApplicationError("CLI_USAGE_INVALID", { option })
  }
  return value
}

function parsePlatform(input: string): NodeJS.Platform {
  if (
    input === "aix" ||
    input === "android" ||
    input === "darwin" ||
    input === "freebsd" ||
    input === "haiku" ||
    input === "linux" ||
    input === "openbsd" ||
    input === "sunos" ||
    input === "win32" ||
    input === "cygwin" ||
    input === "netbsd"
  ) {
    return input
  }
  throw new ApplicationError("CLI_USAGE_INVALID", { platform: input })
}
