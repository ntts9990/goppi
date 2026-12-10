import { z } from "zod"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { RelativeProjectPathSchema } from "../contracts/relative-project-path.js"

/**
 * Machine-readable promotion label. The prefix travels inside every case digest and
 * verifier receipt, so a companion-test result can never be mistaken for an
 * independently authored verifier.
 */
export const COMPANION_TEST_VERIFIER_ID = "companion-test-vitest-v1"

/**
 * Fixed vitest arguments. The repository has no `vitest.config.ts`, so the container
 * calls vitest with explicit flags only; the script appends `--outputFile` and the
 * pinned test paths itself.
 */
export const COMPANION_TEST_VITEST_ARGS = Object.freeze([
  "run",
  "--maxWorkers=1",
  "--reporter=json",
])

const GitObjectIdSchema = z
  .string()
  .regex(/^[a-f0-9]{40}$/u, "git object ids must be lowercase 40-character hex")

const Sha256HexSchema = z
  .string()
  .regex(/^[a-f0-9]{64}$/u, "file digests must be lowercase 64-character hex")

const PinnedTestSchema = z
  .object({
    path: RelativeProjectPathSchema,
    sha256: Sha256HexSchema,
    test_count: z.number().int().positive(),
  })
  .strict()
  .readonly()

/**
 * A support file is a non-test file under `tests/` that a pinned test imports: a helper,
 * a worker or a fixture. This pattern names the files that are tests themselves, which
 * belong in `pinned_tests` and never here. It covers every spelling vitest collects by
 * default, `.spec` as well as `.test` and every js/ts extension, so a renamed suite
 * cannot enter through the support list and escape its test count.
 *
 * The container script carries the same pattern textually; keep the two aligned.
 */
export const COMPANION_TEST_FILE_PATTERN = /\.(test|spec)\.[cm]?[jt]sx?$/u

/** The schema ceiling and the container's own re-check read the same number. */
export const COMPANION_TEST_SUPPORT_FILE_LIMIT = 64

const SupportPathSchema = RelativeProjectPathSchema.refine(
  (value) => value.startsWith("tests/"),
  "support file paths must stay under tests/",
).refine(
  (value) => !COMPANION_TEST_FILE_PATTERN.test(value),
  "a test file belongs in pinned_tests, not in support_files",
)

/**
 * Head bytes of the helpers and fixtures a pinned test imports. They carry no test count
 * because they register no suite: the container overlays them and the report never names
 * them. Like a pinned test they are digest-pinned and absent from the runner image.
 */
const SupportFileSchema = z
  .object({ path: SupportPathSchema, sha256: Sha256HexSchema })
  .strict()
  .readonly()

/**
 * The allowed set is the exact file list already published in the instruction, so it
 * adds no leakage while closing the path that overwrites an unrelated file to disable
 * the pinned tests.
 */
const AllowedWritePathSchema = RelativeProjectPathSchema.refine(
  (value) => value.startsWith("src/"),
  "allowed write paths must stay under src/",
)

const VitestArgumentSchema = z
  .string()
  .min(1)
  .refine((value) => !value.includes("\0"), "vitest arguments cannot contain NUL")

export const CompanionTestVerifierBodySchema = z
  .object({
    schema: z.literal("goppi.companion_test_verifier_body.v1"),
    case_id: z
      .string()
      .regex(
        /^git-[a-f0-9]{12}$/u,
        "case ids are `git-` plus twelve lowercase hex characters of the commit",
      ),
    parent_commit: GitObjectIdSchema,
    parent_tree: GitObjectIdSchema,
    lockfile_blob: GitObjectIdSchema,
    pinned_tests: z.array(PinnedTestSchema).min(1).readonly(),
    support_files: z
      .array(SupportFileSchema)
      .max(COMPANION_TEST_SUPPORT_FILE_LIMIT)
      .readonly()
      .optional(),
    allowed_write_paths: z.array(AllowedWritePathSchema).min(1).readonly(),
    vitest_args: z.array(VitestArgumentSchema).min(1).readonly(),
  })
  .strict()
  .readonly()
  .superRefine((body, context) => {
    const pinnedPaths = body.pinned_tests.map(({ path }) => path)
    if (!strictlyAscending(pinnedPaths)) {
      context.addIssue({
        code: "custom",
        message: "pinned tests must be sorted by path and unique",
      })
    }
    if (!strictlyAscending(body.allowed_write_paths)) {
      context.addIssue({
        code: "custom",
        message: "allowed write paths must be sorted and unique",
      })
    }
    const pinned = new Set(pinnedPaths)
    if (body.allowed_write_paths.some((path) => pinned.has(path))) {
      context.addIssue({
        code: "custom",
        message: "allowed write paths must not include a pinned test path",
      })
    }
    const supportPaths = (body.support_files ?? []).map(({ path }) => path)
    if (!strictlyAscending(supportPaths)) {
      context.addIssue({
        code: "custom",
        message: "support files must be sorted by path and unique",
      })
    }
    if (supportPaths.some((path) => pinned.has(path))) {
      context.addIssue({
        code: "custom",
        message: "support files must not include a pinned test path",
      })
    }
  })

export type CompanionTestVerifierBody = z.infer<typeof CompanionTestVerifierBodySchema>

/**
 * Deterministic one-line serialization. Object keys are sorted and arrays keep the
 * schema's required ascending order, so the same logical body always produces the same
 * bytes and therefore the same `verifier_digest`.
 *
 * `support_files` is an additive optional field, so a body that carries none serializes
 * to exactly the bytes it did before the field existed: an absent list and an empty list
 * both drop the key. Bodies authored before this field keep their digest.
 */
export function serializeCompanionTestVerifierBody(input: unknown): string {
  const body = CompanionTestVerifierBodySchema.parse(input)
  const { support_files: supportFiles, ...withoutSupportFiles } = body
  return canonicalJson(
    supportFiles === undefined || supportFiles.length === 0 ? withoutSupportFiles : body,
  )
}

export function parseCompanionTestVerifierBody(text: string): CompanionTestVerifierBody {
  return CompanionTestVerifierBodySchema.parse(JSON.parse(text))
}

function strictlyAscending(values: readonly string[]): boolean {
  return values.every((value, index) => index === 0 || compareText(values[index - 1], value) < 0)
}

function compareText(left: string | undefined, right: string): number {
  if (left === undefined) return -1
  if (left < right) return -1
  return left > right ? 1 : 0
}
