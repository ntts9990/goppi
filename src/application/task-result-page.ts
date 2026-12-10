import { z } from "zod"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../contracts/common.js"
import { TASK_WORLD_RESULT_PATH_LIMIT } from "../contracts/task-world-execution.js"
import {
  type TaskWorldTaskResult,
  TaskWorldTaskResultSchema,
} from "../contracts/task-world-task-result.js"
import { printableJsonString } from "../project/display-text.js"

/** A page holds at most this many candidate-chosen paths of each list. */
export const TASK_RESULT_PAGE_PATHS = 100
/**
 * A page holds at most this many characters of candidate-chosen paths, across both lists and as
 * the agent result's text writes them, escaped; a page ends at whichever bound it reaches first,
 * but always holds the paths at its offset. The candidate chooses the names, up to 512 characters
 * that each escape to as many as six, so a count alone lets one page fill a reader's context
 * (AX-1 security review M2). With the rest of a result, about 5,000 characters, a page's text
 * stays within the agent surface's 40,000-character result bound and, even at 1.5 characters a
 * token for escaped text, below its 25,000-token bound; the worst page the
 * workspace scan admits measured 20,730 characters.
 */
export const TASK_RESULT_PAGE_PATH_CHARACTERS = 16_000
const PAGE_DOMAIN = "goppi:task-world-task-result-page:v1"
const PATHS_DIGEST_DOMAIN = "goppi:task-result-paths:v1"
const PathCount = z.number().int().min(0).max(TASK_WORLD_RESULT_PATH_LIMIT)

const PageObject = z
  .object({
    schema: z.literal("goppi.task_world_task_result_page.v1"),
    /** The content digest of the sealed whole result this page is part of. */
    result_digest: DigestSchema,
    paths_offset: PathCount,
    paths_limit: z.literal(TASK_RESULT_PAGE_PATHS),
    path_characters_limit: z.literal(TASK_RESULT_PAGE_PATH_CHARACTERS),
    paths_total: PathCount,
    scope_violations_total: PathCount,
    /** Both whole lists, `goppi:task-result-paths:v1` over their canonical JSON. */
    paths_digest: DigestSchema,
    next_paths_offset: PathCount.nullable(),
    /** The sealed result without its digest, each path list cut to this page. */
    result: TaskWorldTaskResultSchema.unwrap().omit({ content_digest: true }).readonly(),
    content_digest: DigestSchema,
  })
  .strict()

/**
 * A page of a task result whose path lists do not fit one page: what `goppi_get_task` and `goppi
 * task result --json-envelope` return as their subject from a path offset. It is a projection for
 * the agent surface and is never stored; its digest names this page and `result_digest` the whole.
 */
export const TaskWorldTaskResultPageSchema = PageObject.readonly()
export type TaskWorldTaskResultPage = z.infer<typeof TaskWorldTaskResultPageSchema>

/** How many path offsets a result has: the length of its longer path list. */
export function taskWorldTaskResultPathTotal(result: TaskWorldTaskResult): number {
  const { changed_paths: changed, scope_violations: violations } = result.attempt.delta
  return Math.max(changed.length, violations.length)
}

/**
 * The page of `result` that starts at `offset`, or null when the whole result is one page from
 * offset 0. An offset at or past the path total is the caller's to refuse.
 */
export function pageTaskWorldTaskResult(
  result: TaskWorldTaskResult,
  offset: number,
): TaskWorldTaskResultPage | null {
  const { changed_paths: changed, scope_violations: violations } = result.attempt.delta
  const end = pageEnd([changed, violations], offset)
  const total = taskWorldTaskResultPathTotal(result)
  if (offset === 0 && end >= total) return null
  const { content_digest: resultDigest, ...sealed } = result
  const payload = {
    schema: "goppi.task_world_task_result_page.v1",
    result_digest: resultDigest,
    paths_offset: offset,
    paths_limit: TASK_RESULT_PAGE_PATHS,
    path_characters_limit: TASK_RESULT_PAGE_PATH_CHARACTERS,
    paths_total: changed.length,
    scope_violations_total: violations.length,
    paths_digest: calculateLengthPrefixedSha256([
      PATHS_DIGEST_DOMAIN,
      canonicalJson({ changed_paths: changed, scope_violations: violations }),
    ]),
    next_paths_offset: end < total ? end : null,
    result: {
      ...sealed,
      attempt: {
        ...sealed.attempt,
        delta: {
          ...sealed.attempt.delta,
          changed_paths: changed.slice(offset, end),
          scope_violations: violations.slice(offset, end),
        },
      },
    },
  }
  return TaskWorldTaskResultPageSchema.parse({
    ...payload,
    content_digest: calculateLengthPrefixedSha256([PAGE_DOMAIN, canonicalJson(payload)]),
  })
}

/** The end of the page from `offset`: 100 paths or 16,000 escaped characters, never empty. */
function pageEnd(lists: readonly (readonly string[])[], offset: number): number {
  let end = offset
  let characters = 0
  while (end - offset < TASK_RESULT_PAGE_PATHS && lists.some((list) => end < list.length)) {
    const index = end
    const added = lists.reduce(
      (sum, list) =>
        sum + (index < list.length ? printableJsonString(list[index] ?? "").length : 0),
      0,
    )
    if (end > offset && characters + added > TASK_RESULT_PAGE_PATH_CHARACTERS) break
    characters += added
    end += 1
  }
  return end
}
