import { z } from "zod"

import {
  RepoHeadArtifactSchema,
  ExternalSubmissionTextSchema as text,
} from "../../contracts/external-paired-submission.js"
import { PORTABLE_PATH_SEGMENT } from "../../contracts/path-segment.js"
import { dockerImageRepoDigest } from "../../runtime/docker-contracts.js"
import { ISOLATED_PROGRAM_STDIN_MAX_BYTES } from "../../runtime/isolated-program.js"

// The stored shapes of a `repo_head` case: what a plan seals, what a submission record keeps and
// what a report row states. Every shape here is new. A plan, a submission record or a report with
// no `repo_head` case holds none of them and keeps its earlier form.

const id = z.string().regex(PORTABLE_PATH_SEGMENT)
const MIB = 1024 * 1024

/**
 * The largest bundle file. As base64 text inside a submission record it stays below the 64 MiB
 * limit of a project file.
 */
export const REPO_HEAD_BUNDLE_MAX_BYTES = 32 * MIB
export const REPO_HEAD_BUNDLE_BASE64_MAX_LENGTH = 4 * Math.ceil(REPO_HEAD_BUNDLE_MAX_BYTES / 3)

/** The largest observation: 16 exercises with 512 KiB of output in all, as base64 below 1 MiB. */
export const REPO_HEAD_MAX_EXERCISES = 16
const REPO_HEAD_OBSERVED_OUTPUT_MAX_BYTES = 524_288

const exerciseSchema = z
  .object({
    id,
    /** The program and its arguments. A name without a slash is searched on the image's PATH. */
    argv: z
      .array(
        z
          .string()
          .min(1)
          .max(4_096)
          .refine((value) => value.isWellFormed() && !value.includes("\0")),
      )
      .min(1)
      .max(64),
    stdin: text.refine((value) => Buffer.byteLength(value) <= ISOLATED_PROGRAM_STDIN_MAX_BYTES, {
      message: "stdin is longer than 16,384 bytes",
    }),
  })
  .strict()

const limitsSchema = z
  .object({
    build_timeout_ms: z.number().int().min(1_000).max(3_600_000).default(600_000),
    exercise_timeout_ms: z.number().int().min(1_000).max(600_000).default(60_000),
    /** The working set of one container; the workspace volume is added to it. */
    memory_bytes: z
      .number()
      .int()
      .min(64 * MIB)
      .max(8_192 * MIB)
      .default(1_024 * MIB),
    cpu_count: z.number().int().min(1).max(64).default(2),
    pids: z.number().int().min(16).max(4_096).default(256),
    tmpfs_bytes: z
      .number()
      .int()
      .min(MIB)
      .max(1_024 * MIB)
      .default(64 * MIB),
    build_output_bytes: z
      .number()
      .int()
      .min(1_024)
      .max(16 * MIB)
      .default(MIB),
    exercise_output_bytes: z
      .number()
      .int()
      .min(1)
      .max(REPO_HEAD_OBSERVED_OUTPUT_MAX_BYTES)
      .default(16_384),
  })
  .strict()

const controlFileSchema = z
  .object({ path: z.string().min(1).max(512), text, executable: z.boolean().default(false) })
  .strict()

/**
 * A case whose submissions are repository heads. The hidden test is the sealed exercises and the
 * sealed verifier: Goppi builds a submission and runs each exercise in a container, and the
 * verifier, which never enters a container, judges one observation of those runs. The control
 * submission is a small repository inside the plan. It must build, run and pass before each
 * submission, in the same image with the same limits.
 */
export const RepoHeadCaseSchema = z
  .object({
    case_id: id,
    grader: z.literal("repo_head"),
    instruction: text.min(1),
    private_material: text,
    verifier_source: text.max(65_536),
    /** A local image by repository digest. Goppi never pulls it. */
    image: z
      .string()
      .regex(/^[a-zA-Z0-9][\x21-\x7e]{0,511}$/)
      .refine(dockerImageRepoDigest, "image is not a repository digest"),
    exercises: z.array(exerciseSchema).min(1).max(REPO_HEAD_MAX_EXERCISES),
    // `prefault` reads an absent object through the schema, so the seal holds every default.
    limits: limitsSchema.prefault({}),
    control_submission: z
      .object({
        build_script: RepoHeadArtifactSchema.shape.build_script,
        files: z.array(controlFileSchema).min(1).max(256),
      })
      .strict(),
    /** An observation that the verifier must fail. */
    control_fail_observation: text,
  })
  .strict()
  .superRefine((item, context) => {
    if (new Set(item.exercises.map((exercise) => exercise.id)).size !== item.exercises.length)
      context.addIssue({ code: "custom", message: "duplicate exercise ID" })
    if (
      item.exercises.length * item.limits.exercise_output_bytes >
      REPO_HEAD_OBSERVED_OUTPUT_MAX_BYTES
    )
      context.addIssue({ code: "custom", message: "exercise output limit exceeds 512 KiB in all" })
  })
export type RepoHeadCase = z.infer<typeof RepoHeadCaseSchema>

/**
 * Why Goppi could not take the commit from a bundle file. The bundle has another form, its hash
 * names another commit, or Git ended with an error while it read the pack or the tree. A Git
 * process can also end like that because of this host, and the file is one that the operator made.
 * So none of these is recorded against a submission: nothing is stored and the slot stays open.
 */
export const REPO_HEAD_BUNDLE_REFUSALS = [
  "bundle_header_unsupported",
  "bundle_unreadable",
  "commit_missing",
  "tree_unreadable",
] as const
export type RepoHeadBundleRefusal = (typeof REPO_HEAD_BUNDLE_REFUSALS)[number]

/**
 * Why the tree of the commit is refused. Git read the whole tree, and each file had the bytes
 * that its object ID names, so each of these is a property of the submitted files. The slot
 * records a format error with this reason.
 */
export const REPO_HEAD_TREE_REFUSALS = [
  "tree_entry_unsupported",
  "tree_limit_exceeded",
  "path_unsupported",
  "git_alias",
  "path_collision",
  "file_directory_conflict",
  "workspace_limit_exceeded",
  "build_script_missing",
  "build_script_not_executable",
] as const
export type RepoHeadTreeRefusal = (typeof REPO_HEAD_TREE_REFUSALS)[number]

export type RepoHeadStaticRefusal = RepoHeadBundleRefusal | RepoHeadTreeRefusal
const bundleRefusals: ReadonlySet<string> = new Set(REPO_HEAD_BUNDLE_REFUSALS)
export const isRepoHeadBundleRefusal = (
  refusal: RepoHeadStaticRefusal,
): refusal is RepoHeadBundleRefusal => bundleRefusals.has(refusal)

/** What each refusal means, for the person who made the submission or the plan. */
export const REPO_HEAD_STATIC_REFUSAL_TEXT = {
  bundle_header_unsupported:
    "The file is not a version 2 Git bundle that has HEAD as its only reference and no prerequisite. Make it with: git bundle create <file> HEAD.",
  bundle_unreadable:
    "Git could not read the pack in the bundle. Make the bundle again, and examine it with: git bundle verify <file>.",
  commit_missing:
    "HEAD of the bundle is not the commit that the submission names. Use the SHA that git rev-parse HEAD printed when you made the bundle.",
  tree_unreadable: "Git could not read the tree of the commit.",
  tree_entry_unsupported:
    "The tree has an entry that Goppi does not take: an entry that is not a regular file (for example a symbolic link or a submodule), a path that is not supported (for example a path in .git), or a path that occurs two times.",
  tree_limit_exceeded:
    "The tree is above a limit: 5,000 files, 8 MiB for one file, or 64 MiB for all files.",
  path_unsupported:
    "A path in the tree is not supported. Use paths that are valid on all file systems.",
  git_alias: "A path in the tree has a name that a file system can read as .git.",
  path_collision:
    "Two paths in the tree are the same on a file system that ignores letter case or Unicode form.",
  file_directory_conflict: "A path in the tree is a file and also a directory of another path.",
  workspace_limit_exceeded:
    "The tree does not fit the workspace: 64 MiB and 5,000 entries, directories included.",
  build_script_missing: "The build script is not a file in the tree.",
  build_script_not_executable:
    "The build script is not executable in the tree. Run git update-index --chmod=+x on it, and commit.",
} as const satisfies Record<RepoHeadStaticRefusal, string>

/**
 * What a submission record keeps of a `repo_head` artifact whose bundle digest matched. An
 * accepted bundle is inside the record itself, so the one file of a slot holds the whole
 * submission: no second file can be left behind, changed or lost apart from it.
 */
export const RepoHeadCaptureSchema = z
  .object({
    commit: RepoHeadArtifactSchema.shape.commit,
    bundle_digest: RepoHeadArtifactSchema.shape.bundle_digest,
    build_script: RepoHeadArtifactSchema.shape.build_script,
    bundle_bytes: z.number().int().nonnegative().max(REPO_HEAD_BUNDLE_MAX_BYTES),
    /** Null when the static read accepted the tree. */
    refusal: z.enum(REPO_HEAD_TREE_REFUSALS).nullable(),
    /** The accepted bundle as base64; null for a refused one, which is never built. */
    bundle: z
      .string()
      .max(REPO_HEAD_BUNDLE_BASE64_MAX_LENGTH)
      .regex(/^[A-Za-z0-9+/]*={0,2}$/)
      .nullable(),
  })
  .strict()
  .refine((capture) => (capture.refusal === null) === (capture.bundle !== null), {
    message: "a record holds the bundle exactly when the static read accepted it",
  })
export type RepoHeadCapture = z.infer<typeof RepoHeadCaptureSchema>

/**
 * Why one build-and-run ended as it did. The first group is what submitted code can cause. The
 * second group is what only Docker or the host can cause.
 */
export const REPO_HEAD_RUN_REASONS = [
  "build_failed",
  "build_time_limit",
  "build_memory_limit",
  "build_output_limit",
  "build_killed",
  "build_script_not_started",
  "workspace_limit_exceeded",
  "program_not_started",
  "exercise_time_limit",
  "exercise_memory_limit",
  "exercise_output_limit",
  "exercise_killed",
  "workspace_unavailable",
  "workspace_measure_failed",
  "container_create_failed",
  "container_mismatch",
  "container_start_failed",
  "docker_transport_failed",
  "end_unconfirmed",
  "cleanup_unresolved",
] as const
export type RepoHeadRunReason = (typeof REPO_HEAD_RUN_REASONS)[number]

/**
 * One build-and-run of a control or of a submission. `completed`: the build ended with 0 and every
 * exercise started and ended with an exit code or a signal, which the observation states.
 * `build_failure`: the build did not end with 0 inside its limits, or its files are above the limit
 * of the workspace. `run_stopped`: the build ended with 0 and the exercises stopped at one that
 * gave nothing to judge, because its program did not start or because a limit or a kill ended it.
 * `unavailable`: Docker or the host failed. The times are Docker's own, from the start of a
 * container to its end; they are a record for a reader and no verdict comes from them. `cleanup` is
 * `unresolved` when Docker did not confirm that a container or the volume is gone.
 */
const runSchema = z
  .object({
    outcome: z.enum(["completed", "build_failure", "run_stopped", "unavailable"]),
    reason: z.enum(REPO_HEAD_RUN_REASONS).nullable(),
    build_ms: z.number().int().nonnegative().nullable(),
    exercise_ms: z.array(z.number().int().nonnegative().nullable()).max(REPO_HEAD_MAX_EXERCISES),
    cleanup: z.enum(["complete", "unresolved"]),
  })
  .strict()
export type RepoHeadRunRecord = z.infer<typeof runSchema>

/** Why a row of a `repo_head` case that was not judged by the verifier ended. */
export const REPO_HEAD_ROW_REASONS = [
  "judged",
  ...REPO_HEAD_TREE_REFUSALS,
  ...REPO_HEAD_RUN_REASONS,
  "submission_format_invalid",
  "control_failed",
  "control_not_passed",
  "control_fail_observation_not_failed",
  "verifier_failed",
  "bundle_read_failed",
] as const

/**
 * What a report row of a `repo_head` case states beside its status. `cause` is null when the
 * sealed verifier judged the submission. `submission`: the submitted repository, its build script
 * or its program ended the slot, and the control had passed first. `environment`: anything else,
 * so a submission is never blamed for it.
 */
export const RepoHeadRowSchema = z
  .object({
    cause: z.enum(["submission", "environment"]).nullable(),
    reason: z.enum(REPO_HEAD_ROW_REASONS),
    control: runSchema.nullable(),
    submission: runSchema.nullable(),
  })
  .strict()
export type RepoHeadRow = z.infer<typeof RepoHeadRowSchema>

const outcomeCounts = z
  .object({
    observed: z.number(),
    missing: z.number(),
    format_error: z.number(),
    grader_failure: z.number(),
    build_failure: z.number(),
    infrastructure_failure: z.number(),
  })
  .strict()
/** Every outcome for each side, so that a build failure is never shown as one total only. */
export const RepoHeadCountsByArmSchema = z
  .object({ baseline: outcomeCounts, candidate: outcomeCounts })
  .strict()

/**
 * The one document the sealed verifier judges for a `repo_head` submission or control. One of
 * `exit_code` and `signal` is null: a program that a signal ended has no exit code, so a crash does
 * not pass an exercise that expects 128 plus the number of that signal.
 */
export type RepoHeadObservation = Readonly<{
  schema: "goppi.repo_head_observation.v1"
  exercises: readonly Readonly<{
    id: string
    exit_code: number | null
    /** The signal's name, for example `SIGSEGV`; `unknown` for a signal without a name. */
    signal: string | null
    stdout_base64: string
    stderr_base64: string
  }>[]
}>
