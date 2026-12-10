import { z } from "zod"

export const ConditionAuditSchema = z
  .object({
    status: z.enum(["pass", "fail", "not_measured"]),
    expected_pairs: z.number().int().nonnegative(),
    audited_pairs: z.number().int().nonnegative(),
    mismatched_pairs: z
      .array(
        z
          .object({
            case_id: z.string().trim().min(1),
            repeat_index: z.number().int().nonnegative(),
          })
          .strict()
          .readonly(),
      )
      .readonly(),
  })
  .strict()
  .readonly()
  .superRefine((audit, context) => {
    if (audit.audited_pairs > audit.expected_pairs) {
      context.addIssue({ code: "custom", message: "audited pairs must not exceed expected pairs" })
    }
    const mismatchKeys = audit.mismatched_pairs.map(
      (pair) => `${pair.case_id}\u0000${pair.repeat_index}`,
    )
    if (new Set(mismatchKeys).size !== mismatchKeys.length) {
      context.addIssue({ code: "custom", message: "mismatched pair keys must be unique" })
    }
    switch (audit.status) {
      case "pass":
        if (audit.audited_pairs !== audit.expected_pairs || audit.mismatched_pairs.length !== 0) {
          context.addIssue({ code: "custom", message: "passing condition audit must be complete" })
        }
        break
      case "fail":
        if (audit.mismatched_pairs.length === 0) {
          context.addIssue({ code: "custom", message: "failed condition audit needs a mismatch" })
        }
        break
      case "not_measured":
        if (audit.audited_pairs === audit.expected_pairs) {
          context.addIssue({ code: "custom", message: "complete condition audit must have a read" })
        }
        break
      default:
        assertNever(audit.status)
    }
  })

export type ConditionAudit = z.infer<typeof ConditionAuditSchema>

function assertNever(value: never): never {
  throw new TypeError(`unexpected condition audit status: ${value}`)
}
