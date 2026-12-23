import { z } from "zod"

import { PORTABLE_PATH_SEGMENT } from "./path-segment.js"
import { RELATIVE_PROJECT_PATH_MAX_LENGTH } from "./relative-project-path.js"

/** The largest external submission file, and so the largest artifact text inside one. */
export const EXTERNAL_SUBMISSION_MAX_BYTES = 1_048_576

const id = z.string().regex(PORTABLE_PATH_SEGMENT)
export const ExternalSubmissionTextSchema = z
  .string()
  .max(EXTERNAL_SUBMISSION_MAX_BYTES)
  .refine(
    (value) => value.isWellFormed() && Buffer.byteLength(value) <= EXTERNAL_SUBMISSION_MAX_BYTES,
  )

/** The earlier format: an answer or a patch only. */
export const ExternalPairedSubmissionSchema = z
  .object({
    schema: z.literal("goppi.external_paired_submission.v1"),
    artifact_kind: z.enum(["final_answer", "patch"]),
    answer: ExternalSubmissionTextSchema,
  })
  .strict()

/** The submitter wrote the value. Goppi did not observe it, so no verdict may rest on it. */
const provenance = z.literal("operator_declared_unverified")
// Printable ASCII without outer spaces. The pattern avoids `\p{}` classes, which JSON Schema
// validators outside JavaScript do not all support.
const label = z.string().regex(/^[!-~](?:[ -~]{0,126}[!-~])?$/)
const time = z.string().datetime()
// Python reads `Infinity` and `1e309` as a number. The maximum lets a schema validator refuse them.
const amount = z.number().nonnegative().max(Number.MAX_VALUE)

/**
 * The HEAD of one repository, whatever agents or harness produced it. The bundle is the file that
 * `git bundle create <file> HEAD` writes. The build script is a path in the tree of `commit`: later
 * code runs it, so the grammar has no space, no leading `-` and no `.` or `..` segment.
 */
export const RepoHeadArtifactSchema = z
  .object({
    kind: z.literal("repo_head"),
    commit: z.string().regex(/^[a-f0-9]{40}$/),
    bundle_digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    build_script: z
      .string()
      .max(RELATIVE_PROJECT_PATH_MAX_LENGTH)
      .regex(/^(?![/-])(?!(?:.*\/)?\.{0,2}(?:\/|$))[A-Za-z0-9._/-]+$/),
  })
  .strict()

/**
 * `model` is the name that the submitter wrote, not a name that Goppi got from a provider. A
 * submitter that does not know it leaves it out, and then it is unknown.
 */
export const ExternalSubmissionToolSchema = z
  .object({ provenance, name: label, version: label, model: label.optional() })
  .strict()

export const ExternalSubmissionExecutionSchema = z
  .object({
    provenance,
    agent_count: z.number().int().positive().optional(),
    agent_hours: amount.optional(),
    cost: z
      .object({ currency: z.string().regex(/^[A-Z]{3}$/), amount })
      .strict()
      .optional(),
    started_at: time.optional(),
    finished_at: time.optional(),
  })
  .strict()
  .refine(
    ({ started_at, finished_at }) =>
      started_at === undefined ||
      finished_at === undefined ||
      Date.parse(started_at) <= Date.parse(finished_at),
    "finished_at is before started_at",
  )

/**
 * One external result for one planned slot. The format has no verdict, score or isolation field,
 * and every object is strict, so a submission that carries one is a format error. A producer that
 * does not know an execution value leaves it out; zero is a declared zero.
 */
export const ExternalPairedSubmissionV2Schema = z
  .object({
    schema: z.literal("goppi.external_paired_submission.v2"),
    case_id: id,
    arm: z.enum(["baseline", "candidate"]),
    repeat_index: z.number().int().nonnegative(),
    artifact: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("final_answer"), text: ExternalSubmissionTextSchema }).strict(),
      z.object({ kind: z.literal("patch"), text: ExternalSubmissionTextSchema }).strict(),
      RepoHeadArtifactSchema,
    ]),
    tool: ExternalSubmissionToolSchema,
    execution: ExternalSubmissionExecutionSchema.optional(),
  })
  .strict()

export type ExternalPairedSubmissionV2 = z.infer<typeof ExternalPairedSubmissionV2Schema>
export type RepoHeadArtifact = z.infer<typeof RepoHeadArtifactSchema>
