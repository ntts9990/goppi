import type {
  TaskWorldAttemptEvaluationReason,
  TaskWorldAttemptEvaluationRefusal,
  TaskWorldPatchIneligibility,
  TaskWorldPatchSealRefusalReason,
} from "../../contracts/task-world-attempt-evaluation.js"
import { TASK_WORLD_PI_EXPECTED_VERSION } from "../../contracts/task-world-execution.js"
import type { TaskWorldHostAuthorizationUnknownCause } from "../../contracts/task-world-host-authorization.js"
import type {
  TaskWorldAttemptOutcome,
  TaskWorldExecutionGate,
} from "../../contracts/task-world-task.js"
import type { DockerErrorCode, TaskWorldPiDockerErrorCode } from "../../runtime/docker-contracts.js"
import type { TaskWorldWorkspaceRosterRefusal } from "../../runtime/task-world-workspace-volume.js"
import type { TaskWorldLiveRunRefusal } from "./execution-run-live.js"

/** One remedy: what the person does next, in each language the short task output prints. */
export type RemedyText = Readonly<{ en: string; ko: string }>
type Texts<Code extends string> = Readonly<Record<Code, RemedyText>>

/*
 * The sentences only; `task-remedy.ts` chooses one. Each names a command, a file or a value, and
 * none tells the person to repeat what cannot succeed: a used grant always needs a new task. A
 * sentence for a state that gives its code again after the step it names is wrong. The
 * tables name their codes by type, so a new code fails the type check until it has a sentence.
 */

/**
 * Where each image a sentence can name comes from, by the field that holds its digest. A person can
 * pull only a `pulled` image. The Pi image exists only where its script built it, and two builds can
 * give two digests, so a policy may never find its image again.
 */
export const TASK_IMAGE_SOURCES = {
  pi_image_repo_digest: {
    source: "built",
    script: `docker/pi-${TASK_WORLD_PI_EXPECTED_VERSION}/build-and-inspect.sh`,
  },
  gateway_image_repo_digest: { source: "pulled" },
  /** The image of an acceptance test. */
  image_repo_digest: { source: "pulled" },
} as const satisfies Readonly<
  Record<string, Readonly<{ source: "pulled" } | { source: "built"; script: string }>>
>

/** The build command as docs/TASK_QUICKSTART.md gives it. */
const PI_IMAGE_BUILD = `bash node_modules/@ntts9990/goppi/${TASK_IMAGE_SOURCES.pi_image_repo_digest.script}`

/** Codes the commands share; only the sentence differs between them. */
export const SHARED_REMEDIES = {
  run: {
    task_usage_invalid: {
      en: "Check --project, --task, --workspace-root and --grant-file, and leave out --json-envelope. Run goppi task --help to see how to write them.",
      ko: "--project, --task, --workspace-root, --grant-file를 확인하고 --json-envelope는 빼세요. 쓰는 방법은 goppi task --help에 있습니다.",
    },
    task_not_found: {
      en: "Check the --project path. Then find the task ID with goppi task list --project <evidence-directory>.",
      ko: "--project 경로가 맞는지 확인하세요. 그다음 goppi task list --project <증거 폴더>로 과제 ID를 찾으세요.",
    },
    task_read_failed: {
      en: "Go to the evidence directory of this task and pass the path that pwd -P prints there with --project. If the error stays, keep the directory unchanged and create a new task in a new one.",
      ko: "이 과제의 증거 폴더에서 pwd -P로 나온 경로를 --project에 지정하세요. 그래도 같은 오류가 나면 그 폴더는 그대로 두고, 새 폴더에 새 과제를 만드세요.",
    },
    output_invalid: {
      en: "Run goppi task show --human for this task before you run anything again. It shows how far the task went.",
      ko: "다시 실행하기 전에 이 과제에 goppi task show --human을 실행하세요. 과제가 어디까지 진행됐는지 나옵니다.",
    },
    output_record_failed: {
      en: "Free some disk space or set TMPDIR to a directory that you can write to. Then read the result with goppi task result --human.",
      ko: "디스크 공간을 늘리거나 TMPDIR을 쓰기 가능한 폴더로 바꾸세요. 그다음 goppi task result --human으로 결과를 보세요.",
    },
    interrupted_sigint: {
      en: "Run goppi task show --human for this task and follow its next step. The attempt may already have started.",
      ko: "이 과제에 goppi task show --human을 실행하고 다음 단계를 따르세요. 시도가 이미 시작됐을 수 있습니다.",
    },
    interrupted_sigterm: {
      en: "Run goppi task show --human for this task and follow its next step. The attempt may already have started.",
      ko: "이 과제에 goppi task show --human을 실행하고 다음 단계를 따르세요. 시도가 이미 시작됐을 수 있습니다.",
    },
  },
  evaluate: {
    task_usage_invalid: {
      en: "Check --project, --task and --workspace-root, and leave out --json-envelope. Run goppi task --help to see how to write them.",
      ko: "--project, --task, --workspace-root를 확인하고 --json-envelope는 빼세요. 쓰는 방법은 goppi task --help에 있습니다.",
    },
    task_not_found: {
      en: "Check the --project path. Then find the task ID with goppi task list --project <evidence-directory>.",
      ko: "--project 경로가 맞는지 확인하세요. 그다음 goppi task list --project <증거 폴더>로 과제 ID를 찾으세요.",
    },
    task_read_failed: {
      en: "Go to the evidence directory of this task and pass the path that pwd -P prints there with --project. If the error stays, keep the directory unchanged and create a new task in a new one.",
      ko: "이 과제의 증거 폴더에서 pwd -P로 나온 경로를 --project에 지정하세요. 그래도 같은 오류가 나면 그 폴더는 그대로 두고, 새 폴더에 새 과제를 만드세요.",
    },
    output_invalid: {
      en: "Run goppi task show --human for this task before you run anything again. It shows how far the task went.",
      ko: "다시 실행하기 전에 이 과제에 goppi task show --human을 실행하세요. 과제가 어디까지 진행됐는지 나옵니다.",
    },
    output_record_failed: {
      en: "Free some disk space or set TMPDIR to a directory that you can write to. Then read the result with goppi task result --human.",
      ko: "디스크 공간을 늘리거나 TMPDIR을 쓰기 가능한 폴더로 바꾸세요. 그다음 goppi task result --human으로 결과를 보세요.",
    },
    interrupted_sigint: {
      en: "Run the same goppi task evaluate command again. A test that already started is not run a second time.",
      ko: "같은 goppi task evaluate 명령을 다시 실행하세요. 이미 시작된 시험을 두 번 실행하지는 않습니다.",
    },
    interrupted_sigterm: {
      en: "Run the same goppi task evaluate command again. A test that already started is not run a second time.",
      ko: "같은 goppi task evaluate 명령을 다시 실행하세요. 이미 시작된 시험을 두 번 실행하지는 않습니다.",
    },
  },
  check: {
    task_usage_invalid: {
      en: "Check --project and --task, and do not use --human together with --json-envelope. Run goppi task --help to see how to write them.",
      ko: "--project와 --task를 확인하고, --human과 --json-envelope는 함께 쓰지 마세요. 쓰는 방법은 goppi task --help에 있습니다.",
    },
    task_not_found: {
      en: "Check the --project path. Then find the task ID with goppi task list --project <evidence-directory>.",
      ko: "--project 경로가 맞는지 확인하세요. 그다음 goppi task list --project <증거 폴더>로 과제 ID를 찾으세요.",
    },
    task_read_failed: {
      en: "Go to the evidence directory of this task and pass the path that pwd -P prints there with --project. If the error stays, keep the directory unchanged and create a new task in a new one.",
      ko: "이 과제의 증거 폴더에서 pwd -P로 나온 경로를 --project에 지정하세요. 그래도 같은 오류가 나면 그 폴더는 그대로 두고, 새 폴더에 새 과제를 만드세요.",
    },
    output_invalid: {
      en: "Run goppi task show --human for this task before you run anything again. It shows how far the task went.",
      ko: "다시 실행하기 전에 이 과제에 goppi task show --human을 실행하세요. 과제가 어디까지 진행됐는지 나옵니다.",
    },
    output_record_failed: {
      en: "Free some disk space or set TMPDIR to a directory that you can write to. Then run goppi task check again.",
      ko: "디스크 공간을 늘리거나 TMPDIR을 쓰기 가능한 폴더로 바꾸세요. 그다음 goppi task check를 다시 실행하세요.",
    },
    interrupted_sigint: {
      en: "Run the same goppi task check command again.",
      ko: "같은 goppi task check 명령을 다시 실행하세요.",
    },
    interrupted_sigterm: {
      en: "Run the same goppi task check command again.",
      ko: "같은 goppi task check 명령을 다시 실행하세요.",
    },
  },
} as const satisfies Record<
  "run" | "evaluate" | "check",
  Texts<
    | "task_usage_invalid"
    | "task_not_found"
    | "task_read_failed"
    | "output_invalid"
    | "output_record_failed"
    | "interrupted_sigint"
    | "interrupted_sigterm"
  >
>

/** A run refused before or at the claim. A code with a cause table falls back to its sentence here. */
export const RUN_REFUSAL_REMEDIES = {
  task_run_failed: {
    en: "Go to the evidence directory of this task and pass the path that pwd -P prints there with --project. If the error stays, treat the grant as used and run goppi task show --human.",
    ko: "이 과제의 증거 폴더에서 pwd -P로 나온 경로를 --project에 지정하세요. 그래도 같은 오류가 나면 grant는 이미 쓴 것으로 보고 goppi task show --human을 실행하세요.",
  },
  grant_file_invalid: {
    en: "Pass the file that goppi task grant made for this task with --grant-file. Do not change the file.",
    ko: "goppi task grant가 이 과제용으로 만든 파일을 --grant-file에 지정하세요. 파일 내용은 바꾸지 마세요.",
  },
  grant_invalid: {
    en: "Pass the file that goppi task grant made for this task with --grant-file. Do not change the file.",
    ko: "goppi task grant가 이 과제용으로 만든 파일을 --grant-file에 지정하세요. 파일 내용은 바꾸지 마세요.",
  },
  grant_not_yet_valid: {
    en: "Correct the clock of this computer: it is earlier than the time in the grant. Then run the same command again.",
    ko: "컴퓨터 시계가 grant에 적힌 시각보다 이르니 시계를 맞추세요. 그다음 같은 명령을 다시 실행하세요.",
  },
  grant_expired: {
    en: "Make a new grant with goppi task grant. Then pass the new file with --grant-file.",
    ko: "goppi task grant로 새 grant를 만드세요. 그다음 새 파일을 --grant-file에 지정하세요.",
  },
  grant_conflict: {
    en: "Another grant already holds the only attempt of this task. To try again, create a new task with goppi task create.",
    ko: "이 과제의 하나뿐인 시도는 이미 다른 grant에 묶여 있습니다. 다시 시도하려면 goppi task create로 새 과제를 만드세요.",
  },
  grant_already_claimed: {
    en: "This grant is already used. See the result with goppi task show --human, or create a new task to try again.",
    ko: "이 grant는 이미 썼습니다. goppi task show --human으로 결과를 보거나, 다시 시도하려면 새 과제를 만드세요.",
  },
  policy_missing: {
    en: "Make the policy with goppi task policy. Then make a grant with goppi task grant.",
    ko: "goppi task policy로 정책을 만드세요. 그다음 goppi task grant로 grant를 만드세요.",
  },
  policy_model_retired: {
    en: "Create a new task with goppi task create. In its policy file, set provider to openai_compatible.",
    ko: "goppi task create로 새 과제를 만드세요. 새 정책 파일의 provider에는 openai_compatible을 쓰세요.",
  },
  task_not_ready: {
    en: 'Run goppi task check --human for this task. Do the step that it shows after "next".',
    ko: "이 과제에 goppi task check --human을 실행하세요. 출력에서 next 뒤에 나온 단계를 먼저 끝내세요.",
  },
  attempt_conflict: {
    en: "This task already has files or containers of an attempt. To try again, create a new task with goppi task create.",
    ko: "이 과제에는 시도의 파일이나 컨테이너가 이미 있습니다. 다시 시도하려면 goppi task create로 새 과제를 만드세요.",
  },
  candidate_identity_unsupported: {
    en: "Run the command from the user account that made the policy. The account with user ID 61000 is only for the agent.",
    ko: "정책을 만든 사용자 계정에서 실행하세요. 사용자 ID가 61000인 계정은 에이전트 전용입니다.",
  },
  host_binding_mismatch: {
    en: "Run the command on the computer, user account and Docker engine that you used to make the policy. A computer whose host name changed counts as another computer.",
    ko: "정책을 만들 때 쓴 컴퓨터, 사용자 계정, Docker에서 실행하세요. 호스트 이름이 바뀐 컴퓨터는 다른 컴퓨터로 봅니다.",
  },
  host_unsupported: {
    en: "Run the command on the computer and user account that you used to make the policy. It must be macOS or Linux.",
    ko: "정책을 만들 때 쓴 컴퓨터와 사용자 계정에서 실행하세요. macOS나 Linux여야 합니다.",
  },
  authorization_state_unknown: {
    en: "Do not delete or change the goppi files in your home directory. To try again, create a new task with goppi task create.",
    ko: "홈 폴더에 있는 goppi 파일을 지우거나 바꾸지 마세요. 다시 시도하려면 goppi task create로 새 과제를 만드세요.",
  },
  claim_unrecorded_after_consumption: {
    en: "The grant is used. Check the free disk space and the write permission of the --project directory, then create a new task.",
    ko: "grant는 이미 썼습니다. --project 폴더의 디스크 공간과 쓰기 권한을 확인한 뒤 새 과제를 만드세요.",
  },
  execution_evidence_invalid: {
    en: "Run the same command once more. If the error stays, keep the --project directory unchanged and create a new task in a new evidence directory.",
    ko: "같은 명령을 한 번 더 실행하세요. 그래도 같은 오류가 나면 --project 폴더는 그대로 두고 새 증거 폴더에 새 과제를 만드세요.",
  },
  workspace_roster_refused: {
    en: "Create a new task with fewer or smaller files in --include.",
    ko: "--include의 파일을 줄이거나 더 작은 파일로 새 과제를 만드세요.",
  },
  attempt_root_invalid: {
    en: "Make a new directory with mkdir -m 700, outside the project and the source. Pass the path that pwd -P prints there with --workspace-root.",
    ko: "프로젝트와 소스 밖에 mkdir -m 700으로 새 폴더를 만드세요. 그 안에서 pwd -P로 나온 경로를 --workspace-root에 지정하세요.",
  },
  credential_missing: {
    en: "Put the provider key in the environment variable that credential_env names in the policy file. Then run the same command again.",
    ko: "정책 파일의 credential_env에 적은 환경 변수에 공급자 키를 넣으세요. 그다음 같은 명령을 다시 실행하세요.",
  },
  credential_invalid: {
    en: "Copy the full provider key again, 16 to 4096 ASCII letters, digits or symbols with no space or line break anywhere in it, into the environment variable that credential_env names; if that variable is not set, goppi reads .env in the --project directory, which needs chmod 600. Then run the same command again.",
    ko: "credential_env에 적은 환경 변수에 공급자 키 전체를 다시 넣으세요(공백과 줄바꿈 없이 ASCII 영문자, 숫자, 기호로만 16~4096자). 그 변수가 없으면 goppi는 --project 폴더의 .env를 읽으니 그 파일에 chmod 600을 실행한 뒤 같은 명령을 다시 실행하세요.",
  },
  docker_unavailable: {
    en: "Start Docker, or pass the path of the docker program with --docker. Then run the same command again.",
    ko: "Docker를 켜거나 docker 실행 파일 경로를 --docker에 지정하세요. 그다음 같은 명령을 다시 실행하세요.",
  },
  pi_image_unavailable: {
    en: `Run ${PI_IMAGE_BUILD} again where you installed goppi. If the value that it prints equals pi_image_repo_digest in the policy file, run the same command again; if not, create a new task with the new value.`,
    ko: `goppi를 설치한 폴더에서 ${PI_IMAGE_BUILD}를 다시 실행하세요. 출력된 값이 정책 파일의 pi_image_repo_digest와 같으면 같은 명령을 다시 실행하고, 다르면 그 값으로 새 과제를 만드세요.`,
  },
  gateway_image_unavailable: {
    en: "Run docker pull with the gateway_image_repo_digest value from the policy file. Then run the same command again.",
    ko: "정책 파일의 gateway_image_repo_digest 값으로 docker pull을 실행하세요. 그다음 같은 명령을 다시 실행하세요.",
  },
  pi_image_mismatch: {
    en: `Run ${PI_IMAGE_BUILD} again where you installed goppi. If the value that it prints equals pi_image_repo_digest in the policy file, run the same command again; if not, create a new task with the new value.`,
    ko: `goppi를 설치한 폴더에서 ${PI_IMAGE_BUILD}를 다시 실행하세요. 출력된 값이 정책 파일의 pi_image_repo_digest와 같으면 같은 명령을 다시 실행하고, 다르면 그 값으로 새 과제를 만드세요.`,
  },
  gateway_image_mismatch: {
    en: "Run docker pull with the gateway_image_repo_digest value from the policy file. Then run the same command again.",
    ko: "정책 파일의 gateway_image_repo_digest 값으로 docker pull을 실행하세요. 그다음 같은 명령을 다시 실행하세요.",
  },
  pi_version_mismatch: {
    en: `Create a new task. In its policy file, set pi_image_repo_digest to an image with Pi ${TASK_WORLD_PI_EXPECTED_VERSION}.`,
    ko: `새 과제를 만드세요. 정책 파일의 pi_image_repo_digest에는 Pi ${TASK_WORLD_PI_EXPECTED_VERSION}이 든 이미지를 지정하세요.`,
  },
  pi_version_unobserved: {
    en: "Create a new task with goppi task create. The stored version check of this policy does not match and stays as it is.",
    ko: "goppi task create로 새 과제를 만드세요. 이 정책의 저장된 버전 확인 기록이 맞지 않으며, 다시 확인해도 바뀌지 않습니다.",
  },
  pi_version_probe_exhausted: {
    en: "Check that the Pi image starts with docker run. Then create a new task, because this policy has no version check left.",
    ko: "Pi 이미지가 docker run으로 실행되는지 확인하세요. 이 정책은 버전 확인 횟수를 다 썼으니 그다음 새 과제를 만드세요.",
  },
  pi_version_unavailable: {
    en: "Check that Docker runs and that the disk has free space. Then run the same command again.",
    ko: "Docker가 켜져 있는지, 디스크 공간이 남았는지 확인하세요. 그다음 같은 명령을 다시 실행하세요.",
  },
  interrupted: {
    en: "Run the same command again. This run stopped before it used the grant.",
    ko: "같은 명령을 다시 실행하세요. 이번 실행은 grant를 쓰기 전에 멈췄습니다.",
  },
  claim_outcome_unknown: {
    en: "Treat the grant as used and do not delete any goppi records. To try again, create a new task with goppi task create.",
    ko: "grant는 이미 쓴 것으로 보고 goppi 기록은 지우지 마세요. 다시 시도하려면 goppi task create로 새 과제를 만드세요.",
  },
  attempt_inputs_unavailable: {
    en: "The grant is used. Check the free disk space and the write permission of the --workspace-root directory, then create a new task.",
    ko: "grant는 이미 썼습니다. --workspace-root 폴더의 디스크 공간과 쓰기 권한을 확인한 뒤 새 과제를 만드세요.",
  },
} as const satisfies Texts<Exclude<TaskWorldLiveRunRefusal, "task_not_found"> | "task_run_failed">

/** `grant_file_invalid` by the CLI's private file reasons. A sealed grant is never edited: only its original file can work. */
export const GRANT_FILE_REMEDIES = {
  path_not_absolute: {
    en: "Pass the full path of the file with --grant-file, without /./, /../ or //.",
    ko: "--grant-file 뒤에 파일의 절대 경로를 쓰세요. 경로에서 /./, /../ 또는 연속된 /를 제거하세요.",
  },
  missing: {
    en: "Check that the file exists. Write its full path after --grant-file.",
    ko: "파일이 있는지 확인하세요. --grant-file 뒤에 그 파일의 절대 경로를 쓰세요.",
  },
  link: {
    en: "Pass the regular file itself, not a link to it.",
    ko: "링크 대신 본인 소유의 일반 파일을 지정하세요.",
  },
  not_regular: {
    en: "Pass the file that goppi task grant made, not a directory or a pipe.",
    ko: "폴더나 파이프가 아니라 goppi task grant가 만든 파일을 지정하세요.",
  },
  hardlinked: {
    en: "Copy the file to a new file with mode 600, and pass the new file.",
    ko: "내용을 새 일반 파일에 복사하고 그 파일을 지정하세요. 새 파일에는 chmod 600을 실행하세요.",
  },
  not_owner: {
    en: "Run the command from the user account that made the grant file.",
    ko: "grant 파일을 만든 사용자 계정에서 명령을 실행하세요.",
  },
  mode_not_private: {
    en: "Run chmod 600 <file> on your grant file. Then try again.",
    ko: "본인 소유 파일에서 chmod 600 <파일>을 실행하세요. 그 뒤 다시 시도하세요.",
  },
  empty: {
    en: "Pass the original file that goppi task grant made. Do not repair the file by hand.",
    ko: "goppi task grant가 만든 원본 파일을 지정하세요. 파일을 직접 고치지 마세요.",
  },
  too_large: {
    en: "Pass the original file that goppi task grant made. Do not repair the file by hand.",
    ko: "goppi task grant가 만든 원본 파일을 지정하세요. 파일을 직접 고치지 마세요.",
  },
  changed: {
    en: "Wait until no program writes to the file. Then run the same command again.",
    ko: "파일을 쓰는 작업이 끝날 때까지 기다리세요. 그다음 같은 명령을 다시 실행하세요.",
  },
  not_utf8: {
    en: "Pass the original file that goppi task grant made. Do not repair the file by hand.",
    ko: "goppi task grant가 만든 원본 파일을 지정하세요. 파일을 직접 고치지 마세요.",
  },
  json_invalid: {
    en: "Pass the original file that goppi task grant made. Do not repair the file by hand.",
    ko: "goppi task grant가 만든 원본 파일을 지정하세요. 파일을 직접 고치지 마세요.",
  },
  unreadable: {
    en: "Check that you can read the file and its directory. Then pass the file that goppi task grant made.",
    ko: "파일과 그 폴더를 읽을 수 있는지 확인하세요. 그다음 goppi task grant가 만든 파일을 지정하세요.",
  },
} as const satisfies Readonly<Record<string, RemedyText>>

/** `host_unsupported` by cause. */
export const HOST_REMEDIES = {
  platform_unsupported: {
    en: "Run the command on the computer and user account that you used to make the policy. It must be macOS or Linux.",
    ko: "정책을 만들 때 쓴 컴퓨터와 사용자 계정에서 실행하세요. macOS나 Linux여야 합니다.",
  },
  docker_unavailable: {
    en: "Start Docker, or pass the path of the docker program with --docker. Then run the same command again.",
    ko: "Docker를 켜거나 docker 실행 파일 경로를 --docker에 지정하세요. 그다음 같은 명령을 다시 실행하세요.",
  },
  engine_api_refused: {
    en: "With docker context use, select the local Docker engine that you used to make the policy; its API version must be 1.44 or later. Then run the same command again.",
    ko: "docker context use로 정책을 만들 때 쓴 이 컴퓨터의 Docker를 고르세요(API 버전 1.44 이상). 그다음 같은 명령을 다시 실행하세요.",
  },
  engine_api_unavailable: {
    en: "Restart Docker and check that docker version shows a server. Then run the same command again.",
    ko: "Docker를 다시 켜고 docker version에 서버 정보가 나오는지 확인하세요. 그다음 같은 명령을 다시 실행하세요.",
  },
  workspace_volume_unavailable: {
    en: "Restart Docker, and check that it runs Linux containers. Then run the same command again.",
    ko: "Docker를 다시 켜고 Linux 컨테이너를 쓰는지 확인하세요. 그다음 같은 명령을 다시 실행하세요.",
  },
  workspace_holder_unavailable: {
    en: "Check that the image in gateway_image_repo_digest starts on this computer. Then run the same command again.",
    ko: "gateway_image_repo_digest의 이미지가 이 컴퓨터에서 실행되는지 확인하세요. 그다음 같은 명령을 다시 실행하세요.",
  },
  workspace_mount_mismatch: {
    en: "Update Docker and start it again. Then run the same command again.",
    ko: "Docker를 업데이트하고 다시 켜세요. 그다음 같은 명령을 다시 실행하세요.",
  },
  docker_daemon_changed: {
    en: "Do not restart or change Docker while goppi runs. Run the same command again.",
    ko: "goppi가 실행되는 동안 Docker를 다시 켜거나 바꾸지 마세요. 같은 명령을 다시 실행하세요.",
  },
} as const satisfies Readonly<Record<string, RemedyText>>

/** `authorization_state_unknown` by cause. */
export const HOST_STATE_REMEDIES = {
  host_state_unsafe: {
    en: "Run chmod go-w on the directory under your home directory that location names in the record; it must be yours and not a link. Then run the same command again.",
    ko: "홈 폴더 아래에서 기록 파일의 location에 나온 폴더에 chmod go-w를 실행하세요. 링크가 아닌 본인 소유 폴더인지도 확인한 뒤 같은 명령을 다시 실행하세요.",
  },
  publication_unsettled: {
    en: "Wait until no other goppi command runs, then run goppi task show --human. Run the same command again only if it shows policy_prepared.",
    ko: "다른 goppi 명령이 끝나면 goppi task show --human을 실행하세요. policy_prepared가 나올 때만 같은 명령을 다시 실행하세요.",
  },
  host_binding_mismatch: {
    en: "Run the command on the computer, user account and Docker engine that you used to make the policy. A computer whose host name changed counts as another computer.",
    ko: "정책을 만들 때 쓴 컴퓨터, 사용자 계정, Docker에서 실행하세요. 호스트 이름이 바뀐 컴퓨터는 다른 컴퓨터로 봅니다.",
  },
  publication_failed: {
    en: "Check the free disk space and the write permission of your home directory. Then run goppi task show --human for this task.",
    ko: "홈 폴더의 디스크 공간과 쓰기 권한을 확인하세요. 그다음 이 과제에 goppi task show --human을 실행하세요.",
  },
  key_unavailable: {
    en: "The goppi key of this user account cannot be used, so a new task is refused too. Do not delete it, and work from another user account or computer.",
    ko: "이 사용자 계정의 goppi 키를 쓸 수 없어 새 과제도 거부됩니다. 키 파일을 지우지 말고 다른 사용자 계정이나 컴퓨터에서 작업하세요.",
  },
  record_invalid: {
    en: "Do not delete or change the goppi files in your home directory. To try again, create a new task with goppi task create.",
    ko: "홈 폴더에 있는 goppi 파일을 지우거나 바꾸지 마세요. 다시 시도하려면 goppi task create로 새 과제를 만드세요.",
  },
  publication_residue: {
    en: "Do not delete or change the goppi files in your home directory. To try again, create a new task with goppi task create.",
    ko: "홈 폴더에 있는 goppi 파일을 지우거나 바꾸지 마세요. 다시 시도하려면 goppi task create로 새 과제를 만드세요.",
  },
  record_partial: {
    en: "Do not delete or change the goppi files in your home directory. To try again, create a new task with goppi task create.",
    ko: "홈 폴더에 있는 goppi 파일을 지우거나 바꾸지 마세요. 다시 시도하려면 goppi task create로 새 과제를 만드세요.",
  },
  record_conflict: {
    en: "Do not delete or change the goppi files in your home directory. To try again, create a new task with goppi task create.",
    ko: "홈 폴더에 있는 goppi 파일을 지우거나 바꾸지 마세요. 다시 시도하려면 goppi task create로 새 과제를 만드세요.",
  },
} as const satisfies Texts<TaskWorldHostAuthorizationUnknownCause>

/** `host_state_unsafe` at one of the three directories that must have mode 700. */
export const PRIVATE_HOST_STATE_REMEDY: RemedyText = {
  en: "Run chmod 700 on the directory under your home directory that location names in the record; it must be yours and not a link. Then run the same command again.",
  ko: "홈 폴더 아래에서 기록 파일의 location에 나온 폴더에 chmod 700을 실행하세요. 링크가 아닌 본인 소유 폴더인지도 확인한 뒤 같은 명령을 다시 실행하세요.",
}

/** `host_state_unsafe` without a location: the walk could not name the directory. */
export const UNNAMED_HOST_STATE_REMEDY: RemedyText = {
  en: "Check that your home directory exists, is yours, is not a link, and that no other user can write to it. Then run the same command again.",
  ko: "홈 폴더가 링크가 아닌 본인 소유의 폴더인지, 다른 사용자가 쓸 수 없는지 확인하세요. 그다음 같은 명령을 다시 실행하세요.",
}

/** The short output could not store the record that the sentence would send the person to. */
export const RECORD_NEEDED_REMEDY: RemedyText = {
  en: "Free some disk space or set TMPDIR to a directory that you can write to. Then run the same command again: the record names what to correct.",
  ko: "디스크 공간을 늘리거나 TMPDIR을 쓰기 가능한 폴더로 바꾸세요. 그다음 같은 명령을 다시 실행하면 무엇을 고칠지 기록 파일에 나옵니다.",
}

/** `workspace_roster_refused` by cause. */
export const ROSTER_REMEDIES = {
  initial_quota_exceeded: {
    en: "Create a new task with fewer files in --include. The limit is 64 MiB and 5,000 files and directories.",
    ko: "--include의 파일을 줄여 새 과제를 만드세요. 한도는 64 MiB, 파일과 폴더 합계 5,000개입니다.",
  },
  path_unsupported: {
    en: "Create a new task, and leave out files with unusual characters in their path from --include.",
    ko: "새 과제를 만들 때 경로에 특수한 문자가 있는 파일은 --include에서 빼세요.",
  },
  git_alias: {
    en: "Create a new task, and leave out paths named .git or similar from --include.",
    ko: "새 과제를 만들 때 .git이나 비슷한 이름의 경로는 --include에서 빼세요.",
  },
  path_collision: {
    en: "Create a new task without files whose paths differ only in letter case or accents.",
    ko: "대소문자나 글자 표기만 다른 경로를 빼고 새 과제를 만드세요.",
  },
  file_directory_conflict: {
    en: "Create a new task without the file that has the same path as a directory.",
    ko: "폴더와 경로가 같은 파일을 빼고 새 과제를 만드세요.",
  },
  size_invalid: {
    en: "Create a new task with goppi task create. A stored file size of this task is not valid.",
    ko: "goppi task create로 새 과제를 만드세요. 이 과제에 저장된 파일 크기가 올바르지 않습니다.",
  },
} as const satisfies Texts<TaskWorldWorkspaceRosterRefusal>

/** An image mismatch Docker answered with other references: a sealed policy cannot take one. */
export const REPORTED_IMAGE_REMEDIES = {
  pi_image_mismatch: {
    en: "Create a new task. In its policy file, set pi_image_repo_digest to a value from reported_repo_digests in the record.",
    ko: "새 과제를 만드세요. 정책 파일의 pi_image_repo_digest에는 기록 파일의 reported_repo_digests에 나온 값을 쓰세요.",
  },
  gateway_image_mismatch: {
    en: "Create a new task. In its policy file, set gateway_image_repo_digest to a value from reported_repo_digests in the record.",
    ko: "새 과제를 만드세요. 정책 파일의 gateway_image_repo_digest에는 기록 파일의 reported_repo_digests에 나온 값을 쓰세요.",
  },
} as const satisfies Readonly<Record<string, RemedyText>>

/** The executor stopped a run whose grant is used. */
export const RUN_DOCKER_REMEDIES = {
  DOCKER_UNAVAILABLE: {
    en: "Start Docker and check it with docker version. Then create a new task with goppi task create.",
    ko: "Docker를 켜고 docker version으로 확인하세요. 그다음 goppi task create로 새 과제를 만드세요.",
  },
  IMAGE_UNAVAILABLE: {
    en: `Run docker pull with the gateway_image_repo_digest value from the policy file, and run ${PI_IMAGE_BUILD} again where you installed goppi. Then create a new task whose pi_image_repo_digest is the value that the script prints.`,
    ko: `정책 파일의 gateway_image_repo_digest 값으로 docker pull을 실행하고, goppi를 설치한 폴더에서 ${PI_IMAGE_BUILD}를 다시 실행하세요. 그다음 스크립트가 출력한 값을 pi_image_repo_digest에 써서 새 과제를 만드세요.`,
  },
  IMAGE_IDENTITY_MISMATCH: {
    en: `Run docker pull with the gateway_image_repo_digest value from the policy file, and run ${PI_IMAGE_BUILD} again where you installed goppi. Then create a new task whose pi_image_repo_digest is the value that the script prints.`,
    ko: `정책 파일의 gateway_image_repo_digest 값으로 docker pull을 실행하고, goppi를 설치한 폴더에서 ${PI_IMAGE_BUILD}를 다시 실행하세요. 그다음 스크립트가 출력한 값을 pi_image_repo_digest에 써서 새 과제를 만드세요.`,
  },
  INVALID_REQUEST: {
    en: "Check the provider key and the limits in the policy file. Then create a new task with goppi task create.",
    ko: "공급자 키와 정책 파일의 한도 값을 확인하세요. 그다음 goppi task create로 새 과제를 만드세요.",
  },
  INPUT_LIMIT: {
    en: "Create a new task with fewer or smaller files in --include.",
    ko: "--include의 파일을 줄이거나 더 작은 파일로 새 과제를 만드세요.",
  },
  ATTEMPT_IN_PROGRESS: {
    en: "Wait until the other run ends. Then see the result with goppi task show --human.",
    ko: "다른 실행이 끝날 때까지 기다리세요. 그다음 goppi task show --human으로 결과를 보세요.",
  },
  ATTEMPT_CONFLICT: {
    en: "Keep the --project directory unchanged. To try again, create a new task with goppi task create.",
    ko: "--project 폴더는 그대로 두세요. 다시 시도하려면 goppi task create로 새 과제를 만드세요.",
  },
  OWNER_ALIVE: {
    en: "Wait until the other run ends. Then see the result with goppi task show --human.",
    ko: "다른 실행이 끝날 때까지 기다리세요. 그다음 goppi task show --human으로 결과를 보세요.",
  },
  FOREIGN_OWNER: {
    en: "Run goppi task recover on the computer that started this attempt. A computer whose host name changed counts as another computer.",
    ko: "이 시도를 시작한 컴퓨터에서 goppi task recover를 실행하세요. 호스트 이름이 바뀐 컴퓨터는 다른 컴퓨터로 봅니다.",
  },
  RECOVERY_IN_PROGRESS: {
    en: "Wait until the running goppi task recover ends. Then see the result with goppi task show --human.",
    ko: "실행 중인 goppi task recover가 끝날 때까지 기다리세요. 그다음 goppi task show --human으로 결과를 보세요.",
  },
  CONTAINER_IDENTITY_MISMATCH: {
    en: "Do not change the containers of goppi while it runs. To try again, create a new task with goppi task create.",
    ko: "goppi가 실행되는 동안 goppi 컨테이너를 바꾸지 마세요. 다시 시도하려면 goppi task create로 새 과제를 만드세요.",
  },
  WORKSPACE_SOURCE_INVALID: {
    en: "Stop programs that change files in the --workspace-root directory. Then create a new task with goppi task create.",
    ko: "--workspace-root 폴더의 파일을 바꾸는 프로그램을 끄세요. 그다음 goppi task create로 새 과제를 만드세요.",
  },
  CONTROLS_SOURCE_INVALID: {
    en: "Stop programs that change files in the --workspace-root directory. Then create a new task with goppi task create.",
    ko: "--workspace-root 폴더의 파일을 바꾸는 프로그램을 끄세요. 그다음 goppi task create로 새 과제를 만드세요.",
  },
  TEST_SOURCE_INVALID: {
    en: "Stop programs that change files in the --workspace-root directory. Then create a new task with goppi task create.",
    ko: "--workspace-root 폴더의 파일을 바꾸는 프로그램을 끄세요. 그다음 goppi task create로 새 과제를 만드세요.",
  },
  GATEWAY_UNAVAILABLE: {
    en: "Check that the image in gateway_image_repo_digest starts on this computer. Then create a new task with goppi task create.",
    ko: "gateway_image_repo_digest의 이미지가 이 컴퓨터에서 실행되는지 확인하세요. 그다음 goppi task create로 새 과제를 만드세요.",
  },
  INPUT_BINDING_MISMATCH: {
    en: "The grant expired, or the task or Docker changed, before the agent could start. Create a new task, and run it soon after goppi task grant without changing its files.",
    ko: "에이전트가 시작되기 전에 grant가 만료됐거나 과제나 Docker가 바뀌었습니다. 새 과제를 만들고, goppi task grant 뒤에 과제 파일을 바꾸지 말고 바로 실행하세요.",
  },
  INPUT_CHECK_INCOMPLETE: {
    en: "Check that Docker runs without errors. Then create a new task with goppi task create.",
    ko: "Docker가 오류 없이 실행되는지 확인하세요. 그다음 goppi task create로 새 과제를 만드세요.",
  },
  MOUNT_POLICY_MISMATCH: {
    en: "Update Docker, or select another local engine with docker context use. Then create a new task with goppi task create.",
    ko: "Docker를 업데이트하거나 docker context use로 다른 로컬 Docker를 고르세요. 그다음 goppi task create로 새 과제를 만드세요.",
  },
  RESOURCE_OWNERSHIP_MISMATCH: {
    en: "Find goppi containers or volumes that you made or changed, with docker ps -a and docker volume ls. Then create a new task with goppi task create.",
    ko: "docker ps -a와 docker volume ls로 직접 만들거나 바꾼 goppi 이름의 컨테이너와 볼륨을 찾으세요. 그다음 goppi task create로 새 과제를 만드세요.",
  },
  STORAGE_FAILED: {
    en: "Check the free disk space and the write permission of the --project directory. Then run goppi task show --human for this task.",
    ko: "--project 폴더의 디스크 공간과 쓰기 권한을 확인하세요. 그다음 이 과제에 goppi task show --human을 실행하세요.",
  },
  ABORTED: {
    en: "This attempt was stopped and cannot run again. To try again, create a new task with goppi task create.",
    ko: "이 시도는 중단되어 다시 실행할 수 없습니다. 다시 시도하려면 goppi task create로 새 과제를 만드세요.",
  },
  STOP_UNCONFIRMED: {
    en: "Run goppi task recover for this task now. Its containers may still run and use the provider.",
    ko: "지금 이 과제에 goppi task recover를 실행하세요. 컨테이너가 계속 실행되며 공급자를 쓰고 있을 수 있습니다.",
  },
  CONCLUSION_PENDING: {
    en: "Run goppi task recover for this task to finish its record. Then see the result with goppi task show --human.",
    ko: "이 과제에 goppi task recover를 실행해 기록을 마무리하세요. 그다음 goppi task show --human으로 결과를 보세요.",
  },
} as const satisfies Texts<TaskWorldPiDockerErrorCode>

/** The state of an attempt that has no record of its end. */
export const RUN_GATE_REMEDIES = {
  attempt_in_progress: {
    en: "Wait until the other run ends. Then see the result with goppi task show --human.",
    ko: "다른 실행이 끝날 때까지 기다리세요. 그다음 goppi task show --human으로 결과를 보세요.",
  },
  attempt_owner_other_host: {
    en: "Run goppi task recover on the computer that started this attempt. A computer whose host name changed counts as another computer.",
    ko: "이 시도를 시작한 컴퓨터에서 goppi task recover를 실행하세요. 호스트 이름이 바뀐 컴퓨터는 다른 컴퓨터로 봅니다.",
  },
  attempt_recovery_needed: {
    en: "Run goppi task recover for this task. Then see the result with goppi task show --human.",
    ko: "이 과제에 goppi task recover를 실행하세요. 그다음 goppi task show --human으로 결과를 보세요.",
  },
  grant_claimed_not_started: {
    en: "The grant is used, but the attempt did not start. To try again, create a new task with goppi task create.",
    ko: "grant는 이미 썼지만 시도는 시작되지 않았습니다. 다시 시도하려면 goppi task create로 새 과제를 만드세요.",
  },
  grant_consumed_claim_unrecorded: {
    en: "The grant is used. Check the free disk space and the write permission of the --project directory, then create a new task.",
    ko: "grant는 이미 썼습니다. --project 폴더의 디스크 공간과 쓰기 권한을 확인한 뒤 새 과제를 만드세요.",
  },
  policy_prepared: {
    en: "Treat the grant as used, and run goppi task show --human for this task.",
    ko: "grant는 이미 쓴 것으로 보고 이 과제에 goppi task show --human을 실행하세요.",
  },
  not_prepared: {
    en: "Treat the grant as used, and run goppi task show --human for this task.",
    ko: "grant는 이미 쓴 것으로 보고 이 과제에 goppi task show --human을 실행하세요.",
  },
  execution_evidence_invalid: {
    en: "Keep the --project directory unchanged. To try again, create a new task in a new evidence directory.",
    ko: "--project 폴더는 그대로 두세요. 다시 시도하려면 새 증거 폴더에 새 과제를 만드세요.",
  },
} as const satisfies Texts<Exclude<TaskWorldExecutionGate, "attempt_recorded">>

/** How a recorded attempt ended. */
export const RUN_OUTCOME_REMEDIES = {
  timeout: {
    en: "The attempt reached a time limit, but goppi does not know which one. Create a new task with smaller work, or a larger workload_timeout_ms in its policy file.",
    ko: "시도가 시간 한도에서 끝났지만 어느 한도인지는 알 수 없습니다. 일을 더 작게 나누거나 정책 파일의 workload_timeout_ms를 늘려 새 과제를 만드세요.",
  },
  aborted: {
    en: "This attempt was stopped and cannot run again. To try again, create a new task with goppi task create.",
    ko: "이 시도는 중단되어 다시 실행할 수 없습니다. 다시 시도하려면 goppi task create로 새 과제를 만드세요.",
  },
  output_limit: {
    en: "The agent printed too much output. Create a new task with smaller work.",
    ko: "에이전트의 출력이 너무 많았습니다. 일을 더 작게 나눠 새 과제를 만드세요.",
  },
  stdin_error: {
    en: "Check that Docker runs without errors. Then create a new task with goppi task create.",
    ko: "Docker가 오류 없이 실행되는지 확인하세요. 그다음 goppi task create로 새 과제를 만드세요.",
  },
  start_failed: {
    en: "Check that the image in pi_image_repo_digest starts on this computer. Then create a new task with goppi task create.",
    ko: "pi_image_repo_digest의 이미지가 이 컴퓨터에서 실행되는지 확인하세요. 그다음 goppi task create로 새 과제를 만드세요.",
  },
  transport_failed: {
    en: "Check that Docker runs without errors. Then create a new task with goppi task create.",
    ko: "Docker가 오류 없이 실행되는지 확인하세요. 그다음 goppi task create로 새 과제를 만드세요.",
  },
  oom: {
    en: "The attempt ran out of memory. Create a new task with fewer files or smaller work.",
    ko: "시도 중에 메모리가 부족했습니다. 파일을 줄이거나 일을 더 작게 나눠 새 과제를 만드세요.",
  },
  interrupted_before_start: {
    en: "The attempt stopped before the agent started. To try again, create a new task with goppi task create.",
    ko: "에이전트가 시작되기 전에 시도가 멈췄습니다. 다시 시도하려면 goppi task create로 새 과제를 만드세요.",
  },
  outcome_unknown_after_start: {
    en: "The agent started, but its end was not recorded. To try again, create a new task with goppi task create.",
    ko: "에이전트는 시작됐지만 끝난 기록이 없습니다. 다시 시도하려면 goppi task create로 새 과제를 만드세요.",
  },
  killed_cause_unknown: {
    en: "Check the memory limit of Docker. Then create a new task with fewer files or smaller work.",
    ko: "Docker의 메모리 한도를 확인하세요. 그다음 파일이나 일을 줄여 새 과제를 만드세요.",
  },
  outcome_unknown: {
    en: "The end of the attempt was not recorded. To try again, create a new task with goppi task create.",
    ko: "시도가 끝난 기록이 없습니다. 다시 시도하려면 goppi task create로 새 과제를 만드세요.",
  },
} as const satisfies Texts<Exclude<TaskWorldAttemptOutcome, "completed"> | "outcome_unknown">

/** The provider turn of a completed attempt. Its reasons are open tokens, so this list is not closed. */
export const RUN_PROVIDER_REMEDIES = {
  ledger_unavailable: {
    en: "The record of the provider requests cannot be read. Check the provider's usage page, then create a new task.",
    ko: "공급자 요청 기록을 읽을 수 없습니다. 공급자 사용량 화면을 확인한 뒤 새 과제를 만드세요.",
  },
  contact_unknown_after_forward: {
    en: "A request was sent, but no answer was recorded. Check the provider's usage page, then create a new task.",
    ko: "요청은 보냈지만 응답 기록이 없습니다. 공급자 사용량 화면을 확인한 뒤 새 과제를 만드세요.",
  },
  provider_not_contacted: {
    en: "The agent ended before it sent a request. Check pi_image_repo_digest in the policy file, then create a new task.",
    ko: "에이전트가 요청을 보내기 전에 끝났습니다. 정책 파일의 pi_image_repo_digest를 확인한 뒤 새 과제를 만드세요.",
  },
  request_limit_reached: {
    en: "Create a new task with a larger max_gateway_requests in its policy and authorization files. The maximum is 100.",
    ko: "정책과 승인 입력 파일의 max_gateway_requests를 늘려 새 과제를 만드세요. 최댓값은 100입니다.",
  },
  request_bytes: {
    en: "Create a new task with a larger max_gateway_request_bytes in its policy file, or with smaller work.",
    ko: "정책 파일의 max_gateway_request_bytes를 늘리거나 일을 더 작게 나눠 새 과제를 만드세요.",
  },
  normalized_request_bytes: {
    en: "Create a new task with a larger max_gateway_request_bytes in its policy file, or with smaller work.",
    ko: "정책 파일의 max_gateway_request_bytes를 늘리거나 일을 더 작게 나눠 새 과제를 만드세요.",
  },
  exchange_budget_exceeded: {
    en: "Split the work into smaller tasks. No setting raises this limit.",
    ko: "일을 더 작은 과제 여러 개로 나누세요. 이 한도는 설정으로 늘릴 수 없습니다.",
  },
  oversize: {
    en: "Split the work into smaller tasks. No setting raises this limit.",
    ko: "일을 더 작은 과제 여러 개로 나누세요. 이 한도는 설정으로 늘릴 수 없습니다.",
  },
  deadline: {
    en: "Create a new task with smaller work, or a larger workload_timeout_ms in its policy file. The maximum is 600000.",
    ko: "일을 더 작게 나누거나 정책 파일의 workload_timeout_ms를 늘려 새 과제를 만드세요. 최댓값은 600000입니다.",
  },
  credential_withheld: {
    en: "The provider's answer contained your key. Replace the key at the provider, then create a new task.",
    ko: "공급자 응답에 키가 들어 있었습니다. 공급자에서 키를 새로 발급받은 뒤 새 과제를 만드세요.",
  },
  scan_failed: {
    en: "Check that the endpoint supports streamed chat completions. Then create a new task with goppi task create.",
    ko: "endpoint가 스트리밍 chat completions를 지원하는지 확인하세요. 그다음 goppi task create로 새 과제를 만드세요.",
  },
  unsupported_content_encoding: {
    en: "Turn off compressed answers at the endpoint, or use another endpoint. Then create a new task with goppi task create.",
    ko: "endpoint에서 응답 압축을 끄거나 다른 endpoint를 쓰세요. 그다음 goppi task create로 새 과제를 만드세요.",
  },
  malformed_stream: {
    en: "Check that the endpoint supports streamed chat completions. Then create a new task with goppi task create.",
    ko: "endpoint가 스트리밍 chat completions를 지원하는지 확인하세요. 그다음 goppi task create로 새 과제를 만드세요.",
  },
  missing_terminal_event: {
    en: "Check that the endpoint supports streamed chat completions. Then create a new task with goppi task create.",
    ko: "endpoint가 스트리밍 chat completions를 지원하는지 확인하세요. 그다음 goppi task create로 새 과제를 만드세요.",
  },
  missing_finish_reason: {
    en: "Check that the endpoint supports streamed chat completions. Then create a new task with goppi task create.",
    ko: "endpoint가 스트리밍 chat completions를 지원하는지 확인하세요. 그다음 goppi task create로 새 과제를 만드세요.",
  },
  provider_finish_reason: {
    en: "The provider stopped the answer, most likely with its content filter. Change the task text or the model, then create a new task.",
    ko: "공급자가 콘텐츠 필터 등으로 응답을 중단했습니다. 과제 설명이나 모델을 바꿔 새 과제를 만드세요.",
  },
  timeout: {
    en: "Check the provider's status and your network. Then create a new task, with a larger workload_timeout_ms in its policy file if the provider is only slow.",
    ko: "공급자 상태와 네트워크를 확인하세요. 그다음 새 과제를 만들고, 공급자가 느릴 뿐이면 정책 파일의 workload_timeout_ms를 늘리세요.",
  },
  truncated: {
    en: "Check the provider's status and your network. Then create a new task with goppi task create.",
    ko: "공급자 상태와 네트워크를 확인하세요. 그다음 goppi task create로 새 과제를 만드세요.",
  },
  request_json: {
    en: "goppi does not accept the requests of this Pi image. Create a new task with another image in pi_image_repo_digest.",
    ko: "goppi가 이 Pi 이미지의 요청을 받아들이지 않았습니다. pi_image_repo_digest에 다른 이미지를 지정해 새 과제를 만드세요.",
  },
  request_policy: {
    en: "goppi does not accept the requests of this Pi image. Create a new task with another image in pi_image_repo_digest.",
    ko: "goppi가 이 Pi 이미지의 요청을 받아들이지 않았습니다. pi_image_repo_digest에 다른 이미지를 지정해 새 과제를 만드세요.",
  },
  response_commit_failed: {
    en: "Check that Docker runs without errors and has free disk space. Then create a new task with goppi task create.",
    ko: "Docker가 오류 없이 실행되고 디스크 공간이 남았는지 확인하세요. 그다음 goppi task create로 새 과제를 만드세요.",
  },
  request_commit_failed: {
    en: "Check that Docker runs without errors and has free disk space. Then create a new task with goppi task create.",
    ko: "Docker가 오류 없이 실행되고 디스크 공간이 남았는지 확인하세요. 그다음 goppi task create로 새 과제를 만드세요.",
  },
  exchange_conflict: {
    en: "Check that Docker runs without errors and has free disk space. Then create a new task with goppi task create.",
    ko: "Docker가 오류 없이 실행되고 디스크 공간이 남았는지 확인하세요. 그다음 goppi task create로 새 과제를 만드세요.",
  },
  exception: {
    en: "Check that Docker runs without errors and has free disk space. Then create a new task with goppi task create.",
    ko: "Docker가 오류 없이 실행되고 디스크 공간이 남았는지 확인하세요. 그다음 goppi task create로 새 과제를 만드세요.",
  },
  settlement_missing: {
    en: "Check that Docker runs without errors and has free disk space. Then create a new task with goppi task create.",
    ko: "Docker가 오류 없이 실행되고 디스크 공간이 남았는지 확인하세요. 그다음 goppi task create로 새 과제를 만드세요.",
  },
  model_not_reached: {
    en: "The model did not answer. Check endpoint and model in the policy file, then create a new task.",
    ko: "모델이 응답하지 않았습니다. 정책 파일의 endpoint와 model을 확인한 뒤 새 과제를 만드세요.",
  },
  model_unknown: {
    en: "See what was recorded with goppi task result --human. To try again, create a new task with goppi task create.",
    ko: "goppi task result --human으로 기록된 내용을 보세요. 다시 시도하려면 goppi task create로 새 과제를 만드세요.",
  },
  model_pending: {
    en: "See what was recorded with goppi task result --human. To try again, create a new task with goppi task create.",
    ko: "goppi task result --human으로 기록된 내용을 보세요. 다시 시도하려면 goppi task create로 새 과제를 만드세요.",
  },
  not_run: {
    en: "See what was recorded with goppi task result --human. To try again, create a new task with goppi task create.",
    ko: "goppi task result --human으로 기록된 내용을 보세요. 다시 시도하려면 goppi task create로 새 과제를 만드세요.",
  },
  unknown: {
    en: "See what was recorded with goppi task result --human. To try again, create a new task with goppi task create.",
    ko: "goppi task result --human으로 기록된 내용을 보세요. 다시 시도하려면 goppi task create로 새 과제를 만드세요.",
  },
  pending: {
    en: "See what was recorded with goppi task result --human. To try again, create a new task with goppi task create.",
    ko: "goppi task result --human으로 기록된 내용을 보세요. 다시 시도하려면 goppi task create로 새 과제를 만드세요.",
  },
  run_incomplete: {
    en: "See what was recorded with goppi task result --human. To try again, create a new task with goppi task create.",
    ko: "goppi task result --human으로 기록된 내용을 보세요. 다시 시도하려면 goppi task create로 새 과제를 만드세요.",
  },
} as const satisfies Readonly<Record<string, RemedyText>>

/** What stopped a contact whose answer is unknown, where the gateway's reason says more than the code. */
export const PROVIDER_CONTACT_REMEDIES = {
  relay_connect_failed: {
    en: "Check that Docker runs without errors: the connection failed before it left Docker. Then create a new task with goppi task create.",
    ko: "연결이 Docker 안에서 끊겼으니 Docker가 오류 없이 실행되는지 확인하세요. 그다음 goppi task create로 새 과제를 만드세요.",
  },
  tunnel_refused: {
    en: "Check endpoint in the policy file and your network: no request reached the provider. Then create a new task with goppi task create.",
    ko: "공급자에 닿은 요청이 없으니 정책 파일의 endpoint와 네트워크를 확인하세요. 그다음 goppi task create로 새 과제를 만드세요.",
  },
  tls_failed: {
    en: "Check endpoint in the policy file and its certificate: no request reached the provider. Then create a new task with goppi task create.",
    ko: "공급자에 닿은 요청이 없으니 정책 파일의 endpoint와 그 인증서를 확인하세요. 그다음 goppi task create로 새 과제를 만드세요.",
  },
  unexpected_upgrade: {
    en: "Check that the endpoint supports streamed chat completions. Then create a new task with goppi task create.",
    ko: "endpoint가 스트리밍 chat completions를 지원하는지 확인하세요. 그다음 goppi task create로 새 과제를 만드세요.",
  },
  timeout: {
    en: "Check the provider's status and usage page. Then create a new task, with a larger workload_timeout_ms in its policy file if the provider is only slow.",
    ko: "공급자 상태와 사용량 화면을 확인하세요. 그다음 새 과제를 만들고, 공급자가 느릴 뿐이면 정책 파일의 workload_timeout_ms를 늘리세요.",
  },
  deadline: {
    en: "Check the provider's status and usage page. Then create a new task, with a larger workload_timeout_ms in its policy file if the provider is only slow.",
    ko: "공급자 상태와 사용량 화면을 확인하세요. 그다음 새 과제를 만들고, 공급자가 느릴 뿐이면 정책 파일의 workload_timeout_ms를 늘리세요.",
  },
} as const satisfies Readonly<Record<string, RemedyText>>

/** `http_<status>` by status, then by class. */
export const HTTP_REMEDIES = {
  "400": {
    en: "Check in the provider's documents that the model exists and accepts max_tokens with your max_output_tokens value; this command never sends max_completion_tokens. Then create a new task with goppi task create.",
    ko: "공급자 문서에서 모델 이름이 맞는지, 그 모델이 max_tokens와 정책의 max_output_tokens 값을 받는지 확인하세요(이 명령은 max_completion_tokens를 보내지 않습니다). 그다음 goppi task create로 새 과제를 만드세요.",
  },
  "401": {
    en: "Check that the provider key is valid and can use this model. Then create a new task with goppi task create.",
    ko: "공급자 키가 유효한지, 이 모델을 쓸 수 있는지 확인하세요. 그다음 goppi task create로 새 과제를 만드세요.",
  },
  "402": {
    en: "Check the balance and billing of your provider account. Then create a new task with goppi task create.",
    ko: "공급자 계정의 잔액과 결제 상태를 확인하세요. 그다음 goppi task create로 새 과제를 만드세요.",
  },
  "403": {
    en: "Check that the provider key is valid and can use this model. Then create a new task with goppi task create.",
    ko: "공급자 키가 유효한지, 이 모델을 쓸 수 있는지 확인하세요. 그다음 goppi task create로 새 과제를 만드세요.",
  },
  "404": {
    en: "Check endpoint and model in the policy file. Then create a new task with goppi task create.",
    ko: "정책 파일의 endpoint와 model을 확인하세요. 그다음 goppi task create로 새 과제를 만드세요.",
  },
  "408": {
    en: "Check the provider's status and your network. Then create a new task with goppi task create.",
    ko: "공급자 상태와 네트워크를 확인하세요. 그다음 goppi task create로 새 과제를 만드세요.",
  },
  "413": {
    en: "Create a new task with fewer or smaller files in --include, or with smaller work.",
    ko: "--include의 파일을 줄이거나 일을 더 작게 나눠 새 과제를 만드세요.",
  },
  "429": {
    en: "Wait, or raise the usage limit at the provider. Then create a new task with goppi task create.",
    ko: "잠시 기다리거나 공급자에서 사용 한도를 늘리세요. 그다음 goppi task create로 새 과제를 만드세요.",
  },
  "3xx": {
    en: "Set endpoint to the final address: goppi does not follow a redirect. Then create a new task with goppi task create.",
    ko: "goppi는 다른 주소로 넘어가지 않습니다. endpoint에 최종 주소를 써서 새 과제를 만드세요.",
  },
  "5xx": {
    en: "Check the provider's status and wait until it works again. Then create a new task with goppi task create.",
    ko: "공급자 상태를 확인하고 정상으로 돌아올 때까지 기다리세요. 그다음 goppi task create로 새 과제를 만드세요.",
  },
  other: {
    en: "Look up this HTTP code in the provider's documents. Then create a new task with goppi task create.",
    ko: "공급자 문서에서 이 HTTP 코드를 찾아보세요. 그다음 goppi task create로 새 과제를 만드세요.",
  },
} as const satisfies Readonly<Record<string, RemedyText>>

/** A run code no table names. */
export const RUN_FALLBACK_REMEDY: RemedyText = {
  en: "See what was recorded with goppi task result --human. To try again, create a new task with goppi task create.",
  ko: "goppi task result --human으로 기록된 내용을 보세요. 다시 시도하려면 goppi task create로 새 과제를 만드세요.",
}

/** The step the task view names after the grant is used, where it comes before a new task. */
export const ATTEMPT_STEP_REMEDIES = {
  recover_attempt: {
    en: "Run goppi task recover for this task. Then see the result with goppi task show --human.",
    ko: "이 과제에 goppi task recover를 실행하세요. 그다음 goppi task show --human으로 결과를 보세요.",
  },
  wait_for_attempt: {
    en: "Wait until the other run ends. Then see the result with goppi task show --human.",
    ko: "다른 실행이 끝날 때까지 기다리세요. 그다음 goppi task show --human으로 결과를 보세요.",
  },
  recover_on_owner_host: {
    en: "Run goppi task recover on the computer that started this attempt. A computer whose host name changed counts as another computer.",
    ko: "이 시도를 시작한 컴퓨터에서 goppi task recover를 실행하세요. 호스트 이름이 바뀐 컴퓨터는 다른 컴퓨터로 봅니다.",
  },
} as const satisfies Readonly<Record<string, RemedyText>>

/** The step for an attempt an earlier run already finished. */
export const FINISHED_ATTEMPT_REMEDIES = {
  evaluate_attempt: {
    en: "This attempt already ran. Test its result with goppi task evaluate.",
    ko: "이 시도는 이미 실행됐습니다. goppi task evaluate로 결과를 시험하세요.",
  },
  inspect_attempt_result: {
    en: "This attempt already ran. See its result with goppi task result --human.",
    ko: "이 시도는 이미 실행됐습니다. goppi task result --human으로 결과를 보세요.",
  },
} as const satisfies Readonly<Record<string, RemedyText>>

/** Whether the grant was used is unknown, so the same command is not repeated. */
export const GRANT_UNKNOWN_REMEDY: RemedyText = {
  en: "Treat the grant as used, and run goppi task show --human for this task.",
  ko: "grant는 이미 쓴 것으로 보고 이 과제에 goppi task show --human을 실행하세요.",
}

/** An interrupted evaluation whose test has a final state. Running it again changes nothing. */
export const ENDED_TEST_REMEDIES = {
  unknown: {
    en: "This test cannot run again, and its verdict stays unknown. To test again, create a new task.",
    ko: "이 시험은 다시 실행할 수 없고 판정은 '알 수 없음'으로 남습니다. 다시 시험하려면 새 과제를 만드세요.",
  },
  observed_accept_local_unverified: {
    en: "The test already ended. See the result with goppi task result --human.",
    ko: "시험은 이미 끝났습니다. goppi task result --human으로 결과를 보세요.",
  },
  observed_reject: {
    en: "The test already ended. See the result with goppi task result --human.",
    ko: "시험은 이미 끝났습니다. goppi task result --human으로 결과를 보세요.",
  },
  apply_failed: {
    en: "The test already ended. See the result with goppi task result --human.",
    ko: "시험은 이미 끝났습니다. goppi task result --human으로 결과를 보세요.",
  },
} as const satisfies Readonly<Record<string, RemedyText>>

/** Why an evaluation sealed or ran nothing, or has no verdict yet. */
export const EVALUATE_REMEDIES = {
  task_input_invalid: {
    en: "Write a path after --workspace-root, and after --docker if you use it. An empty value is not allowed.",
    ko: "--workspace-root 뒤에 경로를 쓰세요. --docker를 쓴다면 그 뒤에도 빈 값이 아닌 경로가 있어야 합니다.",
  },
  interrupted_before_evaluation: {
    en: "Run the same goppi task evaluate command again. No test started.",
    ko: "같은 goppi task evaluate 명령을 다시 실행하세요. 시험은 시작되지 않았습니다.",
  },
  policy_missing: {
    en: "There is no patch to test yet. Start with goppi task policy, or send your own change with goppi task submit.",
    ko: "아직 시험할 변경이 없습니다. goppi task policy부터 시작하거나, 직접 고친 내용을 goppi task submit으로 제출하세요.",
  },
  attempt_not_recorded: {
    en: "Run goppi task show --human for this task and do its next step. The attempt has no result yet.",
    ko: "이 과제에 goppi task show --human을 실행하고 다음 단계를 따르세요. 아직 시도의 결과가 없습니다.",
  },
  execution_evidence_invalid: {
    en: "Run the same command once more. If the error stays, keep the --project directory unchanged and create a new task in a new evidence directory.",
    ko: "같은 명령을 한 번 더 실행하세요. 그래도 같은 오류가 나면 --project 폴더는 그대로 두고 새 증거 폴더에 새 과제를 만드세요.",
  },
  provider_profile_not_enabled: {
    en: "This version of goppi cannot test this attempt. Create a new task with goppi task create.",
    ko: "이 버전의 goppi로는 이 시도를 시험할 수 없습니다. goppi task create로 새 과제를 만드세요.",
  },
  attempt_not_eligible: {
    en: "See why with goppi task result --human. To try again, create a new task with goppi task create.",
    ko: "goppi task result --human으로 이유를 보세요. 다시 시도하려면 goppi task create로 새 과제를 만드세요.",
  },
  cleanup_not_removed: {
    en: "The cleanup of this attempt is final, so its result cannot be tested. Create a new task with goppi task create.",
    ko: "이 시도의 정리 상태는 더 바뀌지 않으므로 결과를 시험할 수 없습니다. goppi task create로 새 과제를 만드세요.",
  },
  attempt_not_completed: {
    en: "The attempt did not finish. See why with goppi task result --human, then create a new task.",
    ko: "시도가 끝까지 실행되지 않았습니다. goppi task result --human으로 이유를 본 뒤 새 과제를 만드세요.",
  },
  attempt_exit_nonzero: {
    en: "The agent ended with an error. See its output, in base64, with goppi task result --private, then create a new task.",
    ko: "에이전트가 오류로 끝났습니다. goppi task result --private로 출력(base64)을 본 뒤 새 과제를 만드세요.",
  },
  delta_unavailable: {
    en: "The changes of the attempt cannot be read, or they touch too many files. Create a new task with smaller work.",
    ko: "시도의 변경 내용을 읽을 수 없거나 바뀐 파일이 너무 많습니다. 일을 더 작게 나눠 새 과제를 만드세요.",
  },
  workspace_identity_changed: {
    en: "The workspace of the attempt was replaced after the run. Create a new task and leave the --workspace-root directory alone.",
    ko: "실행 뒤에 시도의 작업 폴더가 바뀌었습니다. 새 과제를 만들고 --workspace-root 폴더는 건드리지 마세요.",
  },
  scope_violation: {
    en: "The agent changed files outside the allowed paths; goppi task result --human lists them under Scope violations. Create a new task: add only the paths that the work needs with --include or allowed_new_paths, or say in its text to leave the others alone.",
    ko: "에이전트가 허용되지 않은 파일을 바꿨으니 goppi task result --human의 Scope violations에서 정말 필요한 변경인지 먼저 보세요. 필요한 경로만 --include나 allowed_new_paths에 추가해 새 과제를 만들고, 필요 없으면 새 과제의 설명에 건드리지 말라고 쓰세요.",
  },
  patch_too_large: {
    en: "Create a new task with smaller work. The changes of one attempt can be at most 16 MiB.",
    ko: "일을 더 작게 나눠 새 과제를 만드세요. 한 시도의 변경은 16 MiB까지입니다.",
  },
  provider_turn_incomplete: {
    en: "The model did not finish its answer. See why with goppi task result --human, then create a new task.",
    ko: "모델이 응답을 끝내지 못했습니다. goppi task result --human으로 이유를 본 뒤 새 과제를 만드세요.",
  },
  workspace_not_collected: {
    en: "The files of the attempt were not saved. To try again, create a new task with goppi task create.",
    ko: "시도의 파일이 저장되지 않았습니다. 다시 시도하려면 goppi task create로 새 과제를 만드세요.",
  },
  workspace_quota_exceeded: {
    en: "The files of the attempt were over the limit, or goppi could not measure them. See which with goppi task result --human, then create a new task, with smaller work if they were over the limit.",
    ko: "시도의 파일이 한도를 넘었거나 goppi가 크기를 재지 못했습니다. goppi task result --human으로 어느 쪽인지 보고 새 과제를 만들되, 한도를 넘었으면 일을 더 작게 나누세요.",
  },
  test_profile_not_live_evidence: {
    en: "This attempt did not use a real provider, so it cannot be tested. Create a new task with goppi task create.",
    ko: "이 시도는 실제 공급자를 쓰지 않아 시험할 수 없습니다. goppi task create로 새 과제를 만드세요.",
  },
  request_limit_reached: {
    en: "Create a new task with a larger max_gateway_requests in its policy and authorization files. The maximum is 100.",
    ko: "정책과 승인 입력 파일의 max_gateway_requests를 늘려 새 과제를 만드세요. 최댓값은 100입니다.",
  },
  request_bytes_exceeded: {
    en: "Create a new task with a larger max_gateway_request_bytes in its policy file, or with smaller work.",
    ko: "정책 파일의 max_gateway_request_bytes를 늘리거나 일을 더 작게 나눠 새 과제를 만드세요.",
  },
  exchange_budget_exceeded: {
    en: "Split the work into smaller tasks. No setting raises this limit.",
    ko: "일을 더 작은 과제 여러 개로 나누세요. 이 한도는 설정으로 늘릴 수 없습니다.",
  },
  attempt_copy_changed: {
    en: "Files of the attempt changed after the run. Create a new task and leave the --workspace-root directory of the run alone.",
    ko: "실행 뒤에 시도의 파일이 바뀌었습니다. 새 과제를 만들고 실행에 쓴 --workspace-root 폴더는 건드리지 마세요.",
  },
  unexpected_git_entry: {
    en: "Create a new task, and do not run git in the --workspace-root directory of the run.",
    ko: "새 과제를 만들고, 실행에 쓴 --workspace-root 폴더 안에서는 git을 실행하지 마세요.",
  },
  controls_changed: {
    en: "Files of the attempt changed after the run. Create a new task and leave the --workspace-root directory of the run alone.",
    ko: "실행 뒤에 시도의 파일이 바뀌었습니다. 새 과제를 만들고 실행에 쓴 --workspace-root 폴더는 건드리지 마세요.",
  },
  collected_workspace_changed: {
    en: "Files of the attempt changed after the run. Create a new task and leave the --workspace-root directory of the run alone.",
    ko: "실행 뒤에 시도의 파일이 바뀌었습니다. 새 과제를 만들고 실행에 쓴 --workspace-root 폴더는 건드리지 마세요.",
  },
  task_workspace_changed: {
    en: "If you changed files in the task workspace yourself, first copy them to another place. Then undo the changes until goppi task check --human shows matches_record, and run goppi task evaluate again.",
    ko: "과제 작업 폴더에서 직접 고친 파일이 있으면 먼저 다른 곳에 복사해 두세요. 그다음 goppi task check --human에 matches_record가 나올 때까지 변경을 되돌리고 goppi task evaluate를 다시 실행하세요.",
  },
  evaluation_evidence_invalid: {
    en: "Keep the --project directory unchanged. To test again, create a new task in a new evidence directory.",
    ko: "--project 폴더는 그대로 두세요. 다시 시험하려면 새 증거 폴더에 새 과제를 만드세요.",
  },
  evaluation_root_invalid: {
    en: "Make a new directory with mkdir -m 700, outside the project and the source, and pass the path that pwd -P prints there with --workspace-root. If this test already started, pass the directory that you used first.",
    ko: "프로젝트와 소스 밖에 mkdir -m 700으로 새 폴더를 만들고, 그 안에서 pwd -P로 나온 경로를 --workspace-root에 지정하세요. 이미 시작한 시험이면 처음에 쓴 폴더를 지정하세요.",
  },
  evaluation_inputs_unavailable: {
    en: "Check that you can read --project and the task workspace that goppi task create made, and that --workspace-root has free space. Then run goppi task evaluate again, with a new --workspace-root directory if the error stays.",
    ko: "--project 폴더와 goppi task create가 만든 과제 작업 폴더를 읽을 수 있는지, --workspace-root에 공간이 남았는지 확인하세요. 그다음 goppi task evaluate를 다시 실행하고, 같은 오류가 나면 --workspace-root에 새 폴더를 지정하세요.",
  },
  patch_seal_unavailable: {
    en: "Check that you can read the --workspace-root directory of the run, and that the disk has free space. Then run goppi task evaluate again.",
    ko: "실행에 쓴 --workspace-root 폴더를 읽을 수 있는지, 디스크 공간이 남았는지 확인하세요. 그다음 goppi task evaluate를 다시 실행하세요.",
  },
  evaluation_record_unavailable: {
    en: "Check the free disk space and the write permission of the --project directory. Then run goppi task evaluate again.",
    ko: "--project 폴더의 디스크 공간과 쓰기 권한을 확인하세요. 그다음 goppi task evaluate를 다시 실행하세요.",
  },
  test_profile_retired: {
    en: "Create a new task, and make its test again with goppi task test create. This version does not run the old test format.",
    ko: "새 과제를 만들고 goppi task test create로 시험도 다시 만드세요. 이 버전은 예전 형식의 시험을 실행하지 않습니다.",
  },
  evaluation_infrastructure_unobserved: {
    en: "Check that Docker runs without errors, then run goppi task evaluate again. Each stage gets at most three start attempts, and a test that already started is not run a second time.",
    ko: "Docker가 오류 없이 실행되는지 확인한 뒤 goppi task evaluate를 다시 실행하세요. 각 단계는 세 번까지 시작을 시도할 수 있고, 이미 시작된 시험은 다시 실행하지 않습니다.",
  },
  evaluation_incomplete: {
    en: "Run the same goppi task evaluate command again. A test that already started is not run a second time.",
    ko: "같은 goppi task evaluate 명령을 다시 실행하세요. 이미 시작된 시험을 두 번 실행하지는 않습니다.",
  },
} as const satisfies Texts<
  | TaskWorldPatchIneligibility
  | TaskWorldPatchSealRefusalReason
  | TaskWorldAttemptEvaluationRefusal
  | Extract<TaskWorldAttemptEvaluationReason, "evaluation_infrastructure_unobserved">
  | "task_input_invalid"
  | "interrupted_before_evaluation"
  | "evaluation_incomplete"
>

/** The executor stopped an evaluation. A test that did not start can run again. */
export const EVALUATE_DOCKER_REMEDIES = {
  docker_unavailable: {
    en: "Start Docker, or pass the path of the docker program with --docker. Then run goppi task evaluate again.",
    ko: "Docker를 켜거나 docker 실행 파일 경로를 --docker에 지정하세요. 그다음 goppi task evaluate를 다시 실행하세요.",
  },
  image_unavailable: {
    en: "Run docker pull with the image_repo_digest value of the test. Then run goppi task evaluate again.",
    ko: "시험의 image_repo_digest 값으로 docker pull을 실행하세요. 그다음 goppi task evaluate를 다시 실행하세요.",
  },
  image_identity_mismatch: {
    en: "Run docker pull with the image_repo_digest value of the test. Then run goppi task evaluate again.",
    ko: "시험의 image_repo_digest 값으로 docker pull을 실행하세요. 그다음 goppi task evaluate를 다시 실행하세요.",
  },
  invalid_request: {
    en: "Keep the --project directory unchanged. To test again, create a new task with goppi task create.",
    ko: "--project 폴더는 그대로 두세요. 다시 시험하려면 goppi task create로 새 과제를 만드세요.",
  },
  input_limit: {
    en: "Create a new task with fewer or smaller files in --include.",
    ko: "--include의 파일을 줄이거나 더 작은 파일로 새 과제를 만드세요.",
  },
  // Also the code of a test whose recovery could not finish, with no other evaluation at work.
  attempt_in_progress: {
    en: "Wait until the other goppi task evaluate ends, then run the same command again. If no other one runs, first check that Docker runs and, with docker ps -a, that no goppi container was renamed.",
    ko: "다른 goppi task evaluate가 끝날 때까지 기다린 뒤 같은 명령을 다시 실행하세요. 그런 실행이 없으면 먼저 Docker가 켜져 있는지, goppi 컨테이너의 이름이 바뀌지 않았는지 docker ps -a로 확인하세요.",
  },
  attempt_conflict: {
    en: "Another goppi task evaluate started this test with a different --workspace-root directory. Wait until it ends, then run goppi task evaluate again with the directory that it used.",
    ko: "다른 goppi task evaluate가 다른 --workspace-root 폴더로 이 시험을 먼저 시작했습니다. 그 명령이 끝날 때까지 기다린 뒤, 그 명령이 쓴 폴더로 goppi task evaluate를 다시 실행하세요.",
  },
  owner_alive: {
    en: "Wait until the other goppi task evaluate ends. Then run the same command again.",
    ko: "다른 goppi task evaluate가 끝날 때까지 기다리세요. 그다음 같은 명령을 다시 실행하세요.",
  },
  foreign_owner: {
    en: "Run the same goppi task evaluate command on the computer that started this test. A computer whose host name changed counts as another computer.",
    ko: "이 시험을 시작한 컴퓨터에서 같은 goppi task evaluate 명령을 실행하세요. 호스트 이름이 바뀐 컴퓨터는 다른 컴퓨터로 봅니다.",
  },
  recovery_in_progress: {
    en: "Wait until the other goppi task evaluate ends. Then run the same command again.",
    ko: "다른 goppi task evaluate가 끝날 때까지 기다리세요. 그다음 같은 명령을 다시 실행하세요.",
  },
  container_identity_mismatch: {
    en: "With docker ps -a, find the goppi container that was changed: give it back its old name, or remove it if goppi did not make it. Then run goppi task evaluate again.",
    ko: "docker ps -a로 바뀐 goppi 컨테이너를 찾아 원래 이름으로 되돌리고, goppi가 만든 것이 아니면 지우세요. 그다음 goppi task evaluate를 다시 실행하세요.",
  },
  workspace_source_invalid: {
    en: "Stop programs that change files in the --workspace-root directory. Then run goppi task evaluate again, with a new --workspace-root directory if the error stays; one attempt gets at most three test runs.",
    ko: "--workspace-root 폴더의 파일을 바꾸는 프로그램을 끄세요. 그다음 goppi task evaluate를 다시 실행하고, 같은 오류가 나면 --workspace-root에 새 폴더를 지정하세요(시험 실행은 시도마다 세 번까지).",
  },
  controls_source_invalid: {
    en: "Stop programs that change files in the --workspace-root directory. Then run goppi task evaluate again, with a new --workspace-root directory if the error stays; one attempt gets at most three test runs.",
    ko: "--workspace-root 폴더의 파일을 바꾸는 프로그램을 끄세요. 그다음 goppi task evaluate를 다시 실행하고, 같은 오류가 나면 --workspace-root에 새 폴더를 지정하세요(시험 실행은 시도마다 세 번까지).",
  },
  test_source_invalid: {
    en: "Stop programs that change files in the --workspace-root directory. Then run goppi task evaluate again, with a new --workspace-root directory if the error stays; one attempt gets at most three test runs.",
    ko: "--workspace-root 폴더의 파일을 바꾸는 프로그램을 끄세요. 그다음 goppi task evaluate를 다시 실행하고, 같은 오류가 나면 --workspace-root에 새 폴더를 지정하세요(시험 실행은 시도마다 세 번까지).",
  },
  gateway_unavailable: {
    en: "Check that Docker runs without errors. Then run goppi task evaluate again.",
    ko: "Docker가 오류 없이 실행되는지 확인하세요. 그다음 goppi task evaluate를 다시 실행하세요.",
  },
  input_binding_mismatch: {
    en: "Let Docker share the --workspace-root directory in its file sharing settings. Then run goppi task evaluate again.",
    ko: "Docker의 파일 공유 설정에 --workspace-root 폴더를 추가하세요. 그다음 goppi task evaluate를 다시 실행하세요.",
  },
  input_check_incomplete: {
    en: "Check that Docker runs without errors. Then run goppi task evaluate again.",
    ko: "Docker가 오류 없이 실행되는지 확인하세요. 그다음 goppi task evaluate를 다시 실행하세요.",
  },
  mount_policy_mismatch: {
    en: "Update Docker, or select another local engine with docker context use. Then run goppi task evaluate again; one attempt gets at most three test runs.",
    ko: "Docker를 업데이트하거나 docker context use로 다른 로컬 Docker를 고르세요. 그다음 goppi task evaluate를 다시 실행하세요(시험 실행은 시도마다 세 번까지).",
  },
  resource_ownership_mismatch: {
    en: "Find goppi containers or volumes that you made or changed, with docker ps -a and docker volume ls. Then run goppi task evaluate again.",
    ko: "docker ps -a와 docker volume ls로 직접 만들거나 바꾼 goppi 이름의 컨테이너와 볼륨을 찾으세요. 그다음 goppi task evaluate를 다시 실행하세요.",
  },
  storage_failed: {
    en: "Check the free disk space and the write permission of the --project directory. Then run goppi task evaluate again.",
    ko: "--project 폴더의 디스크 공간과 쓰기 권한을 확인하세요. 그다음 goppi task evaluate를 다시 실행하세요.",
  },
  aborted: {
    en: "Run the same goppi task evaluate command again. A test that already started is not run a second time.",
    ko: "같은 goppi task evaluate 명령을 다시 실행하세요. 이미 시작된 시험을 두 번 실행하지는 않습니다.",
  },
} as const satisfies Texts<Lowercase<DockerErrorCode>>
