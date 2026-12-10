import { z } from "zod"

import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { DigestSchema } from "../../contracts/common.js"
import { LocalAliasSchema } from "../../contracts/local-alias.js"
import { shellSingleQuote } from "../../project/display-text.js"
import type { BaselineDiscoveryResult } from "./contracts.js"

const common = {
  schema: z.literal("goppi.baseline_next_discovery.v1"),
  run_alias: LocalAliasSchema,
  source_result_digest: DigestSchema,
  eligibility: z.literal("not_checked"),
}

export const BaselineNextDiscoverySchema = z
  .discriminatedUnion("state", [
    z
      .object({
        ...common,
        state: z.literal("check_recorded_failure"),
        next_command: z.string().min(1),
      })
      .strict()
      .readonly(),
    z
      .object({ ...common, state: z.literal("review_missingness") })
      .strict()
      .readonly(),
    z
      .object({ ...common, state: z.literal("review_coverage") })
      .strict()
      .readonly(),
    z
      .object({ ...common, state: z.literal("unavailable") })
      .strict()
      .readonly(),
  ])
  .readonly()

export type BaselineNextDiscovery = z.infer<typeof BaselineNextDiscoverySchema>

/** A diagnostic next step from stored counts, never a judgment about proposal eligibility. */
export function projectBaselineNextDiscovery(
  result: BaselineDiscoveryResult,
): BaselineNextDiscovery {
  const base = {
    schema: "goppi.baseline_next_discovery.v1" as const,
    run_alias: result.alias,
    source_result_digest: result.content_digest,
    eligibility: "not_checked" as const,
  }
  if (result.status === "partial" || result.missing > 0)
    return BaselineNextDiscoverySchema.parse({ ...base, state: "review_missingness" })
  if (result.status !== "complete") throw new TypeError("BASELINE_NEXT_DISCOVERY_STATUS_INVALID")
  if (result.observed_false > 0)
    return BaselineNextDiscoverySchema.parse({
      ...base,
      state: "check_recorded_failure",
      next_command: `goppi propose draft --run ${shellSingleQuote(result.alias)} --human`,
    })
  return BaselineNextDiscoverySchema.parse({ ...base, state: "review_coverage" })
}

/** A display aid may fail, but it cannot undo a stored and consumed baseline execution. */
export function safeBaselineNextDiscovery(result: BaselineDiscoveryResult): BaselineNextDiscovery {
  try {
    return projectBaselineNextDiscovery(result)
  } catch {
    return {
      schema: "goppi.baseline_next_discovery.v1",
      run_alias: result.alias,
      source_result_digest: result.content_digest,
      eligibility: "not_checked",
      state: "unavailable",
    }
  }
}

/** Reject forged semantic states while preserving the adjacent baseline summary. */
export function validatedBaselineNextDiscovery(
  input: unknown,
  result: BaselineDiscoveryResult,
): BaselineNextDiscovery | undefined {
  const parsed = BaselineNextDiscoverySchema.safeParse(input)
  if (!parsed.success) return undefined
  const value = parsed.data
  if (value.run_alias !== result.alias || value.source_result_digest !== result.content_digest)
    return undefined
  if (value.state === "unavailable") return value
  try {
    return canonicalJson(value) === canonicalJson(projectBaselineNextDiscovery(result))
      ? value
      : undefined
  } catch {
    return undefined
  }
}
