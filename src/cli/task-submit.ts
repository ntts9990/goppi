import {
  submitTaskWorldExternalPatchForHosts,
  type TaskWorldExternalSubmissionReport,
} from "../application/assembly/task-world.js"
import type { WorldCliContext } from "./world.js"

/**
 * `goppi task submit`: seals an externally prepared local workspace patch against a reviewed task
 * and calibrated acceptance test without calling a model, reading a credential, or using Docker.
 */
export async function runTaskSubmitCli(
  context: WorldCliContext,
  values: ReadonlyMap<string, string>,
  allowedNewPaths: readonly string[],
  human: boolean,
): Promise<0 | 3> {
  const producerLabel = values.get("--producer-label")
  const report: TaskWorldExternalSubmissionReport = await submitTaskWorldExternalPatchForHosts({
    project_root: values.get("--project") ?? "",
    task_id: values.get("--task") ?? "",
    test_id: values.get("--test") ?? "",
    workspace_path: values.get("--workspace") ?? "",
    allowed_new_paths: allowedNewPaths,
    ...(producerLabel === undefined ? {} : { producer_label: producerLabel }),
  })
  const write = report.status === 0 ? context.stdout : context.stderr
  write(`${human ? report.text : report.json}\n`)
  return report.status
}
