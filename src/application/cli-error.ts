import { z } from "zod"

import { TaskWorldLiveProviderContactSchema } from "../contracts/task-world-live-attempt.js"
import { printableJson } from "../project/display-text.js"

type KoreanGuidance = Readonly<{ message: string; remediation: string }>

/** The one locale rule for operator text: LC_ALL, then LC_MESSAGES, then LANG names Korean. */
export function isKoreanLocale(): boolean {
  const locale = process.env["LC_ALL"] || process.env["LC_MESSAGES"] || process.env["LANG"] || ""
  return /^ko(?:[_\-.]|$)/iu.test(locale)
}

/** Korean guidance is selected by the operator's locale; default output stays unchanged. */
export function koreanCliGuidance(code: string, nextAction?: string): KoreanGuidance | null {
  if (!isKoreanLocale()) return null
  switch (code) {
    case "task_test_usage_invalid":
      return {
        message: "시험 명령의 입력이 올바르지 않습니다.",
        remediation: "goppi task test --help를 실행하세요. 필수 옵션을 확인하세요.",
      }
    case "test_input_invalid":
      return {
        message: "시험 입력 파일의 형식이 올바르지 않습니다.",
        remediation:
          "비공개 JSON 파일의 필수 항목을 확인하세요. goppi task test --help를 실행하세요.",
      }
    default:
      return nextAction === "inspect_test_evidence"
        ? {
            message: "시험 명령을 완료하지 못했습니다.",
            remediation:
              "오류 코드를 확인하세요. 비공개 프로젝트 기록을 보존하고 시험 입력을 확인하세요.",
          }
        : null
  }
}

export const CLI_ERROR_SCHEMA = "goppi.cli_error.v2" as const

export const CliErrorV2Schema = z
  .object({
    schema: z.literal(CLI_ERROR_SCHEMA),
    error: z
      .object({
        code: z.string().min(1),
        remediation: z.string().min(1),
        next_action: z.string().optional(),
        task_id: z.string().optional(),
        test_id: z.string().nullable().optional(),
        attempt_id: z.string().nullable().optional(),
        attempt_path: z.string().optional(),
        underlying_code: z.string().optional(),
        partial_workspace_path: z.string().optional(),
        partial_output_directory: z.string().optional(),
        option: z.string().optional(),
        message: z.string().optional(),
        cause: z.string().optional(),
        docker_code: z.string().optional(),
        location: z.string().optional(),
        reported_repo_digests: z.array(z.string()).optional(),
        host_capability: z
          .object({
            state: z.enum(["supported", "unsupported", "interrupted", "not_checked"]),
            duration_ms: z.number().nullable(),
            cleanup: z.enum(["not_needed", "removed", "unconfirmed"]),
            resources: z.object({ volume: z.string(), holder: z.string() }).strict().optional(),
          })
          .strict()
          .optional(),
        grant_consumption: z.enum(["consumed", "not_consumed", "unknown"]).optional(),
        grant_consumed: z.boolean().nullable().optional(),
        provider_contact: TaskWorldLiveProviderContactSchema.optional(),
        limit: z
          .object({ name: z.string(), value: z.number(), limit: z.number() })
          .strict()
          .optional(),
      })
      .strict(),
  })
  .strict()
  .readonly()

/** Keep operator guidance independent of untrusted argument and error text. */
export function guidedCliError<T extends { error: { code: string; next_action?: string } }>(
  value: T,
): string {
  const korean = koreanCliGuidance(value.error.code, value.error.next_action)
  if (korean !== null) {
    return cliErrorText(
      { ...value, error: { ...value.error, message: korean.message } },
      korean.remediation,
    )
  }
  return cliErrorText(value, refusalGuidance(value.error.code, value.error.next_action))
}

/** Render only the declared error fields with a fixed remediation. */
export function cliErrorText<T extends { error: { code: string } }>(
  value: T,
  remediation: string,
): string {
  const output = {
    schema: CLI_ERROR_SCHEMA,
    ...value,
    error: { ...value.error, remediation },
  }
  CliErrorV2Schema.parse(output)
  return printableJson(output)
}

function refusalGuidance(code: string, nextAction?: string): string {
  if (code === "CLI_USAGE_INVALID") return "Run goppi try --help and check the required options."
  if (code === "MCP_INPUT_INVALID")
    return "Run goppi world show-check --help and pass a valid attempt ID."
  if (code === "WORLD_CHECK_INCOMPLETE")
    return "Run the same command again in a moment. Preserve the project if the check remains incomplete."
  if (code === "task_not_found")
    return "Run goppi task list --project <evidence-directory> to find a stored task ID."
  if (code === "task_retry_id_not_found")
    return "Run goppi task create --help and create a new task with reviewed inputs."
  if (nextAction === "fix_review_file")
    return "Check the private review file and run goppi task review --help before retrying."
  if (nextAction === "list_task_files")
    return "Run goppi task files --project <evidence-directory> --task <id> and use its current manifest."
  if (nextAction === "check_task")
    return "Run goppi task check --project <evidence-directory> --task <id> and inspect the workspace."
  if (nextAction === "show_task")
    return "Run goppi task show --project <evidence-directory> --task <id> to inspect the stored task."
  if (nextAction === "preserve_evidence")
    return "Preserve the project directory for diagnosis. Do not replace stored records."
  if (nextAction === "fix_policy_file")
    return "Review the private policy file and run goppi task policy --help before retrying."
  if (nextAction === "fix_authorization_file")
    return "Review the private authorization file and run goppi task grant --help before retrying."
  if (nextAction === "choose_new_grant_path")
    return "Choose a new grant output path. Goppi does not replace an existing file."
  if (nextAction === "prepare_grant_directory")
    return "Create an owner-only grant directory and choose a new output file outside the project."
  if (nextAction === "configure_credential")
    return "Set the policy's declared credential environment variable or protected .env file before retrying. Do not pass a key as an option."
  if (nextAction === "fix_grant_file")
    return "Pass the unchanged sealed grant file that goppi task grant created."
  if (nextAction === "seal_new_grant")
    return "Inspect the expired grant, then seal a new grant with goppi task grant."
  if (nextAction === "prepare_policy")
    return "Run goppi task policy --help and prepare a live policy for this task."
  if (nextAction === "prepare_policy_again" || nextAction === "seal_grant")
    return "Check the task and host authorization state before repeating the command."
  if (
    nextAction === "prepare_on_policy_host" ||
    nextAction === "seal_grant_on_policy_host" ||
    nextAction === "run_on_policy_host"
  )
    return "Use the account, host, Docker daemon and host key bound to the policy."
  if (nextAction === "fix_host_prerequisite")
    return "Check the local host prerequisites and pinned images before retrying."
  if (nextAction === "inspect_host_state")
    return "Preserve and inspect this account's host authorization records. Do not reset them."
  if (nextAction === "create_new_task")
    return "Inspect the existing task before creating a new task for another attempt."
  if (nextAction === "complete_acceptance")
    return "Complete the required independent acceptance before preparing a live policy."
  if (nextAction === "reduce_task_files")
    return "Create a task with fewer or smaller files before preparing the live workspace."
  if (nextAction === "use_another_account")
    return "The dedicated candidate account cannot authorize this command. Inspect the task policy."
  if (nextAction === "prepare_attempt_root")
    return "Use an owner-only workspace root outside the evidence project and source repository."
  if (nextAction === "run_again")
    return "Confirm the grant is unused in host records before repeating the command."
  if (nextAction === "inspect_partial_workspace")
    return "Inspect the partial workspace and preserve its evidence before another attempt."
  if (nextAction === "review_file_selection")
    return "Run goppi world select-files --help, review the selected files, and use the new scope digest."
  if (code === "fixture_attempt_changed" || code === "world_attempt_changed")
    return "A folder changed while Goppi was looking for this attempt. Run the same command again."
  if (code === "world_attempt_not_found")
    return "Start a new goppi world check-docker attempt with a new attempt ID."
  if (code === "world_observation_not_found")
    return "Run goppi world show-attempt --project <evidence-directory> --attempt <id> to inspect the attempt."
  if (code === "world_attempt_read_failed" || code === "world_observation_read_failed")
    return "Preserve the project directory for diagnosis. Do not replace the saved attempt."
  if (code === "world_docker_check_failed")
    return "Preserve the project and workspace evidence, then inspect the attempt with goppi world show-attempt."
  if (code === "world_check_usage_invalid")
    return "Run goppi world check-docker --help and provide the required project and workspace options."
  if (code === "world_prediction_usage_invalid" || code === "world_prediction_request_invalid")
    return "Run goppi world predict --help and check the required state, source, line, and observation inputs."
  if (code === "world_file_selection_usage_invalid" || code === "world_file_selection_invalid")
    return "Run goppi world select-files --help and provide at least one --include path."
  if (code === "world_workspace_usage_invalid" || code === "world_workspace_input_invalid")
    return "Run goppi world make-workspace --help and provide --scope-digest and --output."
  if (code === "world_usage_invalid" || code === "world_request_invalid")
    return "Run goppi world --help and provide the required --fix commit and task description."
  if (code === "task_test_usage_invalid" || code === "test_input_invalid")
    return "Run goppi task test --help and check the required task and test inputs."
  if (code === "task_usage_invalid" || code === "task_input_invalid")
    return "Run goppi task --help and provide the required task or project options."
  if (code.startsWith("world_") || code === "resource_limit" || code === "git_read_failed")
    return "Inspect the source repository and selected paths; run goppi world --help before retrying."
  if (code.startsWith("task_") || code.startsWith("test_"))
    return "Preserve the project evidence; run goppi task show --project <evidence-directory> --task <id> to inspect the task."
  return "Preserve the project evidence and inspect the reported failure before retrying."
}
