import { randomBytes } from "node:crypto"
import { isAbsolute } from "node:path"
import { z } from "zod"
import { cliErrorText, koreanCliGuidance } from "../application/cli-error.js"
import { guidedCliError } from "../application/command-presentation.js"
import {
  createTaskWorldAcceptanceCandidate,
  listTaskWorldAcceptance,
  readTaskWorldAcceptance,
  readTaskWorldAcceptanceSummary,
  reviewTaskWorldAcceptanceCandidate,
  sealTaskWorldAcceptance,
  TaskWorldAcceptanceError,
  type TaskWorldAcceptancePublicSummary,
} from "../application/task-world/acceptance-service.js"
import {
  calibrateTaskWorldAcceptance,
  readTaskWorldCalibration,
  readTaskWorldCalibrationEvidence,
  TaskWorldCalibrationError,
  TaskWorldCalibrationPrivateInputSchema,
  type TaskWorldCalibrationView,
} from "../application/task-world/calibration-service.js"
import { TaskWorldTestIdSchema } from "../contracts/task-world-acceptance.js"
import { TaskWorldTaskIdSchema } from "../contracts/task-world-task.js"
import { printableText } from "../project/display-text.js"
import {
  type PrivateJsonInputReason,
  privateJsonInputReason,
  readPrivateJsonInput,
} from "./private-json-input.js"
import { runHoldingTerminalSignals } from "./signal-cancellation.js"
import type { TaskCliContext } from "./task.js"
import type { WorldCliContext } from "./world.js"

const USAGE = [
  "Usage: goppi task test create --project <evidence-directory> --task <id> --file <private-absolute-json-path> [--test <existing-id>] [--human]",
  "       goppi task test list --project <evidence-directory> --task <id> [--human]",
  "       goppi task test show --project <evidence-directory> --task <id> --test <id> [--private] [--human]",
  "       goppi task test review --project <evidence-directory> --task <id> --test <id> --file <private-absolute-json-path> [--human]",
  "       goppi task test seal --project <evidence-directory> --task <id> --test <id> [--human]",
  "       goppi task test calibrate --project <evidence-directory> --task <id> --test <id> --workspace-root <separate-private-directory> --file <private-absolute-json-path> [--docker <executable>] [--human]",
  "       goppi task test result --project <evidence-directory> --task <id> --test <id> [--private] [--human]",
  "",
  "Create captures a private requirement-based test of two Node ESM scripts and pins an image and timeout. It does not run the test. The exercise script runs the candidate's code in /work and prints only observations; the hidden judge script runs afterwards in a separate container that holds only those observations (/work/stdout, /work/stderr, /work/observation.json) and prints the verdict line. The candidate's code can steer or fake the observations; the judge's source stays hidden from it. The image needs Node's module.registerHooks (added in Node 22.15.0 and 23.5.0) for calibration's hostile controls; without it calibration stays unknown. A changed test gets a new opaque test ID.",
  "Review records a separate caller-declared reviewer decision, including that the exercise prints observations only: no verdict, no pass or fail token, no exit code standing for one and no expected value. Distinct labels do not authenticate separate people. Seal freezes an approved test before calibration; it does not prove calibration or authorize an agent.",
  "Input files must be absolute, owner-only regular JSON files (mode 0600 or stricter). Create input schema: goppi.task_world_acceptance_input.v2 with requirement, exercise_script, judge_script, image_repo_digest, timeout_ms, author_label. A v1 input with one test_script is refused: that retired profile ran the hidden test in the candidate code's process.",
  "Review input schema: goppi.task_world_acceptance_review_input.v2 with reviewer_label, decision (approve|hold), reason, requirement_and_source_reviewed:true, target_patch_seen:false, reference_fix_seen:false, exercise_reports_observations_only:true.",
  "Show is public-status-only by default. --private prints hidden test source and review notes to stdout for the evaluator; never give that output to the candidate agent.",
  "Calibrate runs the sealed test in isolated local Docker controls: base must reject, reference must accept, known wrong must reject, and a preselected valid alternative must accept or be declared not_available. It also checks the test against candidates that game it: the judge must reject a forged accept observation, the test must reject the known wrong one with the first file it changed that the exercise imports as an ES module made slow by the test's timeout or exiting 0 while it is imported, and an exercise that prints the verdict protocol fails calibration. Those controls change only that one load, so calibration does not check a candidate that is slow or exits elsewhere: in a call after the import, in a module the known wrong commit did not change, in a later load of a changed file, in a changed file read as data or loaded as CommonJS, in a slow require(esm) load, in a copy, or in a worker or child process. Nor does it check an exercise that blocks process.exit, tell a time window from a timeout, or record whether either control reached the code the exercise ran; review such tests. A known wrong commit that changes more than 32 selected files is refused (known_wrong_too_broad). It uses goppi.task_world_calibration_input.v1 from an owner-only file. Docker can consume local resources; it does not run a coding agent or grant execution authority.",
  "Result reads stored control status without Docker. --private prints evaluator-only commits and raw test output; never give it to the candidate agent.",
  "",
].join("\n")

const CreateFileSchema = z.union([
  z
    .object({
      schema: z.literal("goppi.task_world_acceptance_input.v2"),
      requirement: z.string().trim().min(1).max(4_000),
      exercise_script: z.string().min(1).max(32_768),
      judge_script: z.string().min(1).max(32_768),
      image_repo_digest: z.string().min(1).max(512),
      timeout_ms: z.number().int().min(1_000).max(600_000),
      author_label: z.string().trim().min(1).max(200),
    })
    .strict(),
  // The retired profile's input, read only to refuse it by name.
  z.object({ schema: z.literal("goppi.task_world_acceptance_input.v1") }).passthrough(),
])
const ReviewFileSchema = z
  .object({
    schema: z.literal("goppi.task_world_acceptance_review_input.v2"),
    reviewer_label: z.string().trim().min(1).max(200),
    decision: z.enum(["approve", "hold"]),
    reason: z.string().trim().min(1).max(2_000),
    requirement_and_source_reviewed: z.literal(true),
    target_patch_seen: z.literal(false),
    reference_fix_seen: z.literal(false),
    exercise_reports_observations_only: z.literal(true),
  })
  .strict()

export async function runTaskTestCli(
  argv: readonly string[],
  context: TaskCliContext,
): Promise<0 | 3 | 130 | 143> {
  if (argv.length === 0 || (argv.length === 1 && argv[0] === "--help")) {
    context.stdout(USAGE)
    return 0
  }
  const action = argv[0]
  if (
    action !== "create" &&
    action !== "list" &&
    action !== "show" &&
    action !== "review" &&
    action !== "seal" &&
    action !== "calibrate" &&
    action !== "result"
  )
    return usageError(context, argv.includes("--human"))
  if (argv.length === 2 && argv[1] === "--help") {
    context.stdout(USAGE)
    return 0
  }
  const parsed = parse(argv.slice(1))
  if (parsed === null) return usageError(context, argv.includes("--human"))
  const { values, human, privateView } = parsed
  const project = values.get("--project")
  const taskId = values.get("--task")
  if (
    project === undefined ||
    taskId === undefined ||
    !TaskWorldTaskIdSchema.safeParse(taskId).success
  )
    return usageError(context, human)
  const testId = values.get("--test")
  if (testId !== undefined && !TaskWorldTestIdSchema.safeParse(testId).success)
    return usageError(context, human)
  if (privateView && ((action !== "show" && action !== "result") || human))
    return usageError(context, human)
  try {
    if (action === "list") {
      if (values.size !== 2) return usageError(context, human)
      const summaries = await listTaskWorldAcceptance(project, taskId)
      context.stdout(
        human
          ? `Tests for ${taskId}: ${summaries.length === 0 ? "none" : summaries.map((item) => `${item.test_id} ${item.state}`).join(", ")}. Agent execution is not authorized.\n`
          : `${JSON.stringify(summaries)}\n`,
      )
      return 0
    }
    if (action === "show") {
      if (values.size !== 3 || testId === undefined) return usageError(context, human)
      const stored = await readTaskWorldAcceptance(project, taskId, testId)
      if (privateView) {
        context.stdout(`${JSON.stringify(stored)}\n`)
        return 0
      }
      return output(context, await readTaskWorldAcceptanceSummary(project, taskId, testId), human)
    }
    if (action === "result") {
      if (values.size !== 3 || testId === undefined) return usageError(context, human)
      if (privateView) {
        context.stdout(
          `${JSON.stringify(await readTaskWorldCalibrationEvidence(project, taskId, testId))}\n`,
        )
        return 0
      }
      return outputCalibration(
        context,
        await readTaskWorldCalibration(project, taskId, testId),
        human,
        false,
      )
    }
    if (action === "seal") {
      if (values.size !== 3 || testId === undefined) return usageError(context, human)
      return output(context, await sealTaskWorldAcceptance(project, taskId, testId), human)
    }
    if (action === "calibrate") {
      if (
        testId === undefined ||
        values.get("--workspace-root") === undefined ||
        values.get("--file") === undefined ||
        (values.size !== 5 && values.size !== 6) ||
        (values.size === 6 && !values.has("--docker"))
      )
        return usageError(context, human)
      // The signals are held from the input read on: a signal before the calibration call runs
      // nothing, and a control run that Docker started is stopped and recorded through the
      // executor's own end.
      return await runHoldingTerminalSignals(
        "test calibrate",
        context.stderr,
        async (signal) => {
          try {
            const privateInput = await readTestInput(
              values.get("--file") ?? "",
              TaskWorldCalibrationPrivateInputSchema,
              8_192,
            )
            if (signal.aborted) {
              context.stderr("Interrupted before the calibration started; nothing was run.\n")
              return 3
            }
            return outputCalibration(
              context,
              await calibrateTaskWorldAcceptance(
                {
                  project_root: project,
                  workspace_root: values.get("--workspace-root"),
                  task_id: taskId,
                  test_id: testId,
                  input: privateInput,
                  docker_executable: values.get("--docker") ?? "docker",
                },
                { signal },
              ),
              human,
              true,
            )
          } catch (cause) {
            return testActionError(context, action, taskId, testId, cause, human)
          }
        },
        context.signalSource,
      )
    }
    const filePath = values.get("--file")
    if (
      filePath === undefined ||
      values.size !== (action === "review" || testId !== undefined ? 4 : 3)
    )
      return usageError(context, human)
    if (action === "review") {
      if (testId === undefined) return usageError(context, human)
      const privateInput = await readTestInput(filePath, ReviewFileSchema, 8_192)
      return output(
        context,
        await reviewTaskWorldAcceptanceCandidate({
          project_root: project,
          task_id: taskId,
          test_id: testId,
          reviewer_label: privateInput.reviewer_label,
          decision: privateInput.decision,
          reason: privateInput.reason,
          requirement_and_source_reviewed: true,
          target_patch_seen: false,
          reference_fix_seen: false,
          exercise_reports_observations_only: true,
        }),
        human,
      )
    }
    const existing = await listTaskWorldAcceptance(project, taskId)
    if (testId !== undefined && !existing.some((item) => item.test_id === testId))
      throw new TaskWorldAcceptanceError("test_not_found")
    const newTestId = testId ?? `test-${randomBytes(16).toString("hex")}`
    const privateInput = await readTestInput(filePath, CreateFileSchema, 128 * 1024)
    if (privateInput.schema === "goppi.task_world_acceptance_input.v1")
      throw new TaskWorldAcceptanceError("test_profile_retired")
    return output(
      context,
      await createTaskWorldAcceptanceCandidate({
        project_root: project,
        task_id: taskId,
        test_id: newTestId,
        requirement: privateInput.requirement,
        exercise_script: privateInput.exercise_script,
        judge_script: privateInput.judge_script,
        image_repo_digest: privateInput.image_repo_digest,
        timeout_ms: privateInput.timeout_ms,
        author_label: privateInput.author_label,
      }),
      human,
    )
  } catch (cause) {
    return testActionError(context, action, taskId, testId, cause, human)
  }
}

class TestPrivateInputFailure extends Error {
  constructor(
    readonly underlying: unknown,
    readonly path: string,
  ) {
    super("TEST_PRIVATE_INPUT_FAILED")
  }
}

async function readTestInput<T>(path: string, schema: z.ZodType<T>, maxBytes: number): Promise<T> {
  try {
    return await readPrivateJsonInput(path, schema, maxBytes)
  } catch (cause) {
    throw new TestPrivateInputFailure(cause, path)
  }
}

const INPUT_GUIDANCE: Readonly<
  Record<PrivateJsonInputReason, Readonly<{ message: string; remediation: string }>>
> = {
  path_not_absolute: {
    message: "입력 파일 경로가 절대 경로가 아닙니다.",
    remediation: "--file 뒤에 파일의 절대 경로를 쓰세요.",
  },
  missing: {
    message: "입력 파일을 찾을 수 없습니다.",
    remediation: "파일이 있는지 확인하세요. --file 뒤에 그 파일의 절대 경로를 쓰세요.",
  },
  link: {
    message: "입력 경로가 링크를 가리킵니다.",
    remediation: "링크 대신 본인 소유의 일반 파일을 지정하세요.",
  },
  not_regular: {
    message: "입력 경로가 일반 파일이 아닙니다.",
    remediation: "JSON 내용을 일반 파일에 저장하고 그 파일을 지정하세요.",
  },
  hardlinked: {
    message: "입력 파일에 하드 링크가 있습니다.",
    remediation: "내용을 새 일반 파일에 복사하고 그 파일을 지정하세요.",
  },
  not_owner: {
    message: "입력 파일의 소유자가 현재 사용자와 다릅니다.",
    remediation: "본인 소유의 새 파일을 만들고 그 경로를 지정하세요.",
  },
  mode_not_private: {
    message:
      "입력 파일에서 그룹 또는 다른 사용자에게 읽기·쓰기·실행 중 하나 이상의 권한이 허용됩니다.",
    remediation: "본인 소유 파일에서 chmod 600 <파일>을 실행하세요. 그 뒤 다시 시도하세요.",
  },
  empty: {
    message: "입력 파일이 비어 있습니다.",
    remediation: "goppi task test --help의 필수 JSON 항목을 파일에 쓰세요.",
  },
  too_large: {
    message: "입력 파일이 허용 크기를 넘었습니다.",
    remediation: "필수 항목은 유지하고 불필요한 내용을 줄인 새 파일을 지정하세요.",
  },
  changed: {
    message: "읽는 동안 입력 파일이 바뀌었습니다.",
    remediation: "파일을 쓰는 작업을 끝낸 뒤 바뀌지 않는 새 파일로 다시 시도하세요.",
  },
  not_utf8: {
    message: "입력 파일을 UTF-8로 읽을 수 없습니다.",
    remediation: "JSON을 UTF-8로 저장한 새 파일을 지정하세요.",
  },
  json_invalid: {
    message: "입력 파일에 올바르지 않은 JSON 문법이 있습니다.",
    remediation: "JSON 문법을 고친 뒤 같은 파일을 다시 지정하세요.",
  },
  unreadable: {
    message: "입력 파일을 읽을 수 없습니다.",
    remediation: "본인 소유의 읽을 수 있는 JSON 파일을 지정하세요.",
  },
}

const PATH_NOT_NORMALIZED_GUIDANCE = {
  message: "절대 경로 표기가 정리되지 않았습니다.",
  remediation:
    "--file 경로에서 /./, /../ 또는 연속된 /를 제거하세요. 같은 파일을 가리키는지 확인하세요.",
} as const

function testActionError(
  context: WorldCliContext,
  action: string,
  taskId: string,
  testId: string | undefined,
  cause: unknown,
  human: boolean,
): 3 {
  const inputFailure = cause instanceof TestPrivateInputFailure ? cause : null
  const inputCause = inputFailure?.underlying ?? null
  const source = inputCause ?? cause
  const code =
    source instanceof TaskWorldAcceptanceError
      ? source.code
      : source instanceof TaskWorldCalibrationError
        ? source.code
        : source instanceof z.ZodError
          ? "test_input_invalid"
          : "test_read_failed"
  const korean = koreanCliGuidance(code, "inspect_test_evidence")
  const inputReason = inputCause === null ? null : privateJsonInputReason(inputCause)
  const guidance =
    inputReason !== null && korean !== null && !(source instanceof z.ZodError)
      ? inputReason === "path_not_absolute" && isAbsolute(inputFailure?.path ?? "")
        ? PATH_NOT_NORMALIZED_GUIDANCE
        : INPUT_GUIDANCE[inputReason]
      : korean
  const error = {
    code,
    task_id: taskId,
    test_id: testId ?? null,
    next_action: "inspect_test_evidence",
  }
  context.stderr(
    human
      ? guidance === null
        ? `Could not ${action} test for task ${printableText(taskId)}: ${code}. Inspect the private project evidence.\n`
        : `ERROR: ${code}\n${guidance.message}\n고칠 방법: ${guidance.remediation}\n`
      : `${guidance === null ? guidedCliError({ error }) : cliErrorText({ error: { ...error, message: guidance.message } }, guidance.remediation)}\n`,
  )
  return 3
}

function parse(argv: readonly string[]): Readonly<{
  values: Map<string, string>
  human: boolean
  privateView: boolean
}> | null {
  const values = new Map<string, string>()
  let human = false
  let privateView = false
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index]
    if (key === "--human" && !human) {
      human = true
      continue
    }
    if (key === "--private" && !privateView) {
      privateView = true
      continue
    }
    const value = argv[index + 1]
    if (
      key === undefined ||
      value === undefined ||
      !["--project", "--task", "--test", "--file", "--workspace-root", "--docker"].includes(key) ||
      values.has(key)
    )
      return null
    values.set(key, value)
    index += 1
  }
  return { values, human, privateView }
}

function output(
  context: WorldCliContext,
  value: TaskWorldAcceptancePublicSummary,
  human: boolean,
): 0 {
  context.stdout(
    human
      ? `Test ${value.test_id}: ${value.state}; reviewer separation ${value.reviewer_separation}; calibration ${value.calibration}. Next: ${value.next_action}. No agent execution or acceptance result is authorized.\n`
      : `${JSON.stringify(value)}\n`,
  )
  return 0
}

function outputCalibration(
  context: WorldCliContext,
  value: TaskWorldCalibrationView,
  human: boolean,
  asCheck: boolean,
): 0 | 3 {
  context.stdout(
    human
      ? `Test ${value.test_id}: ${value.state}; ${value.recorded_controls}/${value.planned_controls} controls recorded, ${value.observed_verdicts} observed verdicts. Reviewer identity is not authenticated. Next: ${value.next_action}. Agent execution remains blocked.\n`
      : `${JSON.stringify(value)}\n`,
  )
  return asCheck && value.state !== "controls_match_local_unverified" ? 3 : 0
}

function usageError(context: WorldCliContext, human: boolean): 3 {
  const korean = koreanCliGuidance("task_test_usage_invalid")
  context.stderr(
    human
      ? korean === null
        ? "Invalid task test arguments. Run goppi task test --help.\n"
        : `ERROR: task_test_usage_invalid\n${korean.message}\n고칠 방법: ${korean.remediation}\n`
      : `${guidedCliError({ error: { code: "task_test_usage_invalid" } })}\n`,
  )
  return 3
}
