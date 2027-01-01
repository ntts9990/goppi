import { isMissing } from "../../project/private-filesystem.js"
import type { ApplicationCommandResult } from "../command-contracts.js"
import { refuseLiveCommand } from "../live-command.js"
import type { LocalExecutionProgressEvent } from "../live-execution/cancellation.js"
import { createLocalCommandPort } from "../live-execution/command.js"
import { resolveLocalProviderCredential } from "../live-execution/credentials.js"
import { resolveLocalPlanReference } from "../live-execution/references.js"
import { createApplicationCommandService } from "../orchestration/command-service.js"
import { AgentArgumentError } from "./envelope.js"

export type { LocalExecutionProgressEvent }

/** One sealed-plan evaluation as the evaluation tool runs it; tests replace it. */
export type AgentPlanEvaluation = (
  input: Readonly<{
    readonly plan: string
    readonly run_alias: string
    readonly for_self_improvement_gate?: boolean | undefined
  }>,
  options: Readonly<{
    readonly signal: AbortSignal
    readonly onProgress: (event: LocalExecutionProgressEvent) => void
  }>,
) => Promise<ApplicationCommandResult>

/**
 * The evaluation the MCP server's execution profile runs: the cycle command over the plan's own
 * backend, with the host's credentials and Docker executable, and no live command. It stops when
 * the call or the server is cancelled. The host passes its environment and runtime facts. A plan
 * alias no sealed plan has is invalid input, refused before anything starts.
 */
export function createPlanEvaluation(
  host: Readonly<{
    projectRoot: string
    shutdownSignal: AbortSignal
    environment: Readonly<Record<string, string | undefined>>
    nodeVersion: string
    platform: string
  }>,
): AgentPlanEvaluation {
  const { projectRoot, shutdownSignal, environment } = host
  const dockerExecutable = environment["GOPPI_DOCKER_EXECUTABLE"]
  return async (input, options) => {
    const signal = AbortSignal.any([options.signal, shutdownSignal])
    const executeLocalCommand = createLocalCommandPort({
      resolveCredential: (credentialInput) =>
        resolveLocalProviderCredential({ ...credentialInput, environment }),
      signal,
      onProgress: options.onProgress,
      ...(dockerExecutable === undefined ? {} : { dockerExecutable }),
    })
    const execute = createApplicationCommandService({
      executeLiveCommand: refuseLiveCommand,
      executeLocalCommand,
    })
    const plan = await resolveLocalPlanReference(projectRoot, input.plan).catch((cause) => {
      if (isMissing(cause)) throw new AgentArgumentError("plan", "no sealed plan in this project")
      throw cause
    })
    return execute({
      schema: "goppi.command_request.v2",
      command: "cycle",
      args: [
        plan.backend === "native" ? "--plan" : "--docker-plan",
        input.plan,
        "--run",
        input.run_alias,
        ...(input.for_self_improvement_gate === true ? ["--for-self-improvement-gate"] : []),
      ],
      format: "json",
      host: { kind: "mcp", trusted: true, has_ui: false },
      system: {
        cwd: projectRoot,
        env: {},
        node_version: host.nodeVersion,
        platform: host.platform,
      },
    })
  }
}

/** A progress event as one MCP progress message: phase, stage and wait tokens only. */
export function evaluationProgressMessage(event: LocalExecutionProgressEvent): string {
  switch (event.phase) {
    case "preparing":
      return "preparing"
    case "stage_started":
      return `stage_started:${event.stage}`
    case "stage_completed":
      return `stage_completed:${event.stage}`
    case "transport_wait":
      return `transport_wait:${event.stage}:${event.outcome}:${event.probes}:${event.waited_seconds}s`
  }
}
