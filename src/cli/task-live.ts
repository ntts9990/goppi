import { z } from "zod"
import {
  prepareTaskWorldLivePolicyForHosts,
  runTaskWorldLiveAttemptForHosts,
  sealTaskWorldLiveGrantForHosts,
  TASK_WORLD_LIVE_INPUT_MAX_BYTES,
  type TaskWorldLiveHostDependencies,
  type TaskWorldLiveInputRead,
  type TaskWorldLiveReport,
  type TaskWorldLiveRunReport,
} from "../application/assembly/task-world.js"
import { privateJsonInputReason, readPrivateJsonInput } from "./private-json-input.js"
import type { WorldCliContext } from "./world.js"

// `goppi task policy`, `goppi task grant` and `goppi task run`: the operator-facing preparation and
// run of one live attempt. Each reads a private owner-only JSON file, never a key or grant bytes
// from argv, and prints the application's one report: JSON, or its text with --human.

type Values = ReadonlyMap<string, string>

export type { TaskWorldLiveHostDependencies }

/** Seals and records the task's live policy; 0 means recorded, 3 a refusal. */
export async function runTaskPolicyCli(
  context: WorldCliContext,
  values: Values,
  human: boolean,
  signal: AbortSignal,
  live?: TaskWorldLiveHostDependencies,
): Promise<0 | 3> {
  const report = await prepareTaskWorldLivePolicyForHosts(
    {
      project_root: values.get("--project") ?? "",
      task_id: values.get("--task") ?? "",
      docker_executable: values.get("--docker") ?? "docker",
      policy: await readInput(
        values.get("--policy-file") ?? "",
        TASK_WORLD_LIVE_INPUT_MAX_BYTES.policy,
      ),
    },
    { signal, ...(live === undefined ? {} : { live }) },
  )
  return print(context, report, human)
}

/** Seals the operator's grant into a new owner-only file; 0 means the declaration is recorded. */
export async function runTaskGrantCli(
  context: WorldCliContext,
  values: Values,
  human: boolean,
  live?: TaskWorldLiveHostDependencies,
): Promise<0 | 3> {
  const report = await sealTaskWorldLiveGrantForHosts(
    {
      project_root: values.get("--project") ?? "",
      task_id: values.get("--task") ?? "",
      grant_out: values.get("--grant-out") ?? "",
      authorization: await readInput(
        values.get("--authorization-file") ?? "",
        TASK_WORLD_LIVE_INPUT_MAX_BYTES.authorization,
      ),
    },
    live === undefined ? {} : { live },
  )
  return print(context, report, human)
}

/**
 * Runs the task's live attempt under the sealed grant file. 0 means a durable terminal record with
 * a complete provider turn was read, never acceptance or a billed amount; 3 anything else.
 */
export async function runTaskRunCli(
  context: WorldCliContext & {
    fullText?: (text: string) => void
    failureReason?: (reason: string) => void
    providerError?: (error: string) => void
  },
  values: Values,
  human: boolean,
  signal: AbortSignal,
  live?: TaskWorldLiveHostDependencies,
): Promise<0 | 3> {
  const report: TaskWorldLiveRunReport = await runTaskWorldLiveAttemptForHosts(
    {
      project_root: values.get("--project") ?? "",
      task_id: values.get("--task") ?? "",
      workspace_root: values.get("--workspace-root") ?? "",
      docker_executable: values.get("--docker") ?? "docker",
      grant: await readInput(
        values.get("--grant-file") ?? "",
        TASK_WORLD_LIVE_INPUT_MAX_BYTES.grant,
      ),
    },
    { signal, ...(live === undefined ? {} : { live }) },
  )
  const write = report.stream === "stdout" ? context.stdout : context.stderr
  context.fullText?.(report.text)
  if (report.failure_reason !== undefined) context.failureReason?.(report.failure_reason)
  if (report.provider_error !== undefined) context.providerError?.(report.provider_error)
  write(`${human ? report.text : report.json}\n`)
  return report.status
}

/** The file's JSON value, or the file owner's reason it cannot be used. */
async function readInput(path: string, maxBytes: number): Promise<TaskWorldLiveInputRead> {
  try {
    return { state: "read", value: await readPrivateJsonInput(path, z.unknown(), maxBytes) }
  } catch (cause) {
    return { state: "invalid", cause: privateJsonInputReason(cause) }
  }
}

function print(context: WorldCliContext, report: TaskWorldLiveReport, human: boolean): 0 | 3 {
  const write = report.status === 0 ? context.stdout : context.stderr
  write(`${human ? report.text : report.json}\n`)
  return report.status
}
