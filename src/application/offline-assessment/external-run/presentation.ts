import { z } from "zod"

import { printableText } from "../../../project/display-text.js"

const Slot = z.object({
  stage: z.string().optional(),
  case_id: z.string(),
  arm: z.string(),
  repeat: z.number(),
})
const Shape = z.literal("staged").optional()
const Findings = z.array(z.object({ mismatch: z.boolean() }))
const slotText = (slot: z.infer<typeof Slot>) =>
  [slot.stage, slot.case_id, slot.arm, `repeat ${slot.repeat}`]
    .filter((part) => part !== undefined)
    .map(printableText)
    .join(", ")
const command = (shape: z.infer<typeof Shape>, action: string) =>
  `goppi external ${shape === undefined ? "" : "staged-"}${action}`
const importText = (data: { import_alias: string; stage?: string | undefined }) =>
  data.stage === undefined
    ? printableText(data.import_alias)
    : `${printableText(data.import_alias)}, stage ${printableText(data.stage)},`
const mismatches = (findings: z.infer<typeof Findings>) =>
  findings.filter((item) => item.mismatch).length

function view<Schema extends z.ZodType>(
  schema: Schema,
  lines: (data: z.infer<Schema>) => readonly string[],
) {
  return (data: unknown) => {
    const parsed = schema.safeParse(data)
    return parsed.success ? `${lines(parsed.data).join("\n")}\n` : undefined
  }
}

/** The human view of each result, first match first. It shows what the next step needs. */
const VIEWS = [
  view(
    z.object({ slot: Slot, nonce: z.string(), reservation_count: z.number() }),
    ({ slot, nonce, reservation_count }) => [
      `Slot reserved: ${slotText(slot)}. Reservation: ${reservation_count}.`,
      `Nonce: ${printableText(nonce)}`,
      "Save the nonce now. Goppi stores only its digest. Your runner must write it into the result file.",
    ],
  ),
  view(
    z.object({ slot: Slot, disposition: z.string(), file_sha256: z.string() }),
    ({ slot, disposition, file_sha256 }) => [
      `Result attached: ${slotText(slot)} (${printableText(disposition)}). File: ${printableText(file_sha256)}.`,
      "The run that made this file is an operator declaration. Goppi did not observe it.",
    ],
  ),
  view(
    z.object({
      import_alias: z.string(),
      shape: Shape,
      state: z.literal("pending_human_review"),
      disposition: z.string(),
      spec_digest: z.string(),
      planned_slots: z.number(),
    }),
    (data) => [
      `External import declared: ${printableText(data.import_alias)} (${printableText(data.disposition)}). Planned slots: ${data.planned_slots}.`,
      `Spec digest: ${printableText(data.spec_digest)}`,
      `Next: a person inspects the private spec, writes this digest into a review file, and runs ${command(data.shape, "review")}.`,
    ],
  ),
  view(
    z.object({
      import_alias: z.string(),
      shape: Shape,
      state: z.literal("reviewed"),
      identity_authenticated: z.literal(false),
    }),
    (data) => [
      `External import reviewed: ${printableText(data.import_alias)}. Goppi did not authenticate the reviewer.`,
      `Next: run ${command(data.shape, "reserve")} for each planned slot.`,
    ],
  ),
  view(
    z.object({
      import_alias: z.string(),
      stage: z.string().optional(),
      state: z.literal("incomplete"),
      missing_slots: z.number(),
    }),
    (data) => [
      `External import ${importText(data)} is open. Unattached slots: ${data.missing_slots}.`,
      "Next: attach them, or add --close-unattached to record them as missing. Goppi accepts no attachment after closure.",
    ],
  ),
  view(
    z.object({
      import_alias: z.string(),
      stage: z.string().optional(),
      state: z.literal("closed"),
      observed_slots: z.number(),
      verifier_missing_slots: z.number(),
      missing_slots: z.number(),
    }),
    (data) => [
      `External import ${importText(data)} is closed. Slots: observed ${data.observed_slots}; no verifier verdict ${data.verifier_missing_slots}; unattached ${data.missing_slots}.`,
      ...(data.stage === undefined ? [] : ["Next: run goppi external staged-gate for this stage."]),
    ],
  ),
  view(
    z.object({ input_path: z.string(), condition_findings: Findings }),
    ({ input_path, condition_findings }) => [
      `Common paired input written: ${printableText(input_path)}. Fixed-condition mismatches: ${mismatches(condition_findings)}.`,
      "Next: run goppi run statistics-paired with this input and a separately reviewed policy.",
    ],
  ),
  view(
    z.object({
      schema: z.literal("goppi.external_paired_export.v1"),
      output: z.string(),
      row_count: z.number(),
    }),
    ({ output, row_count }) => [
      `External paired exchange written: ${printableText(output)}. Rows: ${row_count}. Goppi did not observe the external execution.`,
      "Next: run goppi run verify-paired with this directory.",
    ],
  ),
  view(
    z.object({
      import_alias: z.string(),
      state: z.string(),
      attachment_count: z.number(),
      grade_count: z.number(),
      // The CLI gives the findings, and Pi gives only their count.
      condition_findings: Findings.optional(),
      condition_mismatch_count: z.number().optional(),
    }),
    (data) => [
      `External import: ${printableText(data.import_alias)} (${printableText(data.state)}). Attachments: ${data.attachment_count}; grades: ${data.grade_count}; fixed-condition mismatches: ${data.condition_mismatch_count ?? mismatches(data.condition_findings ?? [])}. External execution and reviewer identity remain unverified.`,
    ],
  ),
  view(
    z.object({
      schema: z.literal("goppi.external_import_list.v1"),
      items: z.array(z.object({ import_alias: z.string() })),
    }),
    ({ items }) => [
      `External imports: ${items.length}.`,
      ...items.map((item) => printableText(item.import_alias)),
      "External execution is not observed by Goppi.",
    ],
  ),
  view(
    z.object({
      stage: z.string(),
      classification: z.string(),
      reason_codes: z.array(z.string()),
      next_stage: z.string().nullable(),
      not_run_reason: z.string().nullable(),
      confirmed: z.literal(false),
      unreachable_effect: z
        .object({ planned_cases: z.number(), smallest_p_value: z.number(), alpha: z.number() })
        .optional(),
    }),
    ({
      stage,
      classification,
      reason_codes,
      next_stage,
      not_run_reason,
      unreachable_effect: unreachable,
    }) => [
      `Stage ${printableText(stage)}: ${printableText(classification)}. Reasons: ${reason_codes.map(printableText).join(", ")}. This does not confirm a change.`,
      ...(unreachable === undefined
        ? []
        : [
            `The effect was not measured. This stage has ${unreachable.planned_cases} planned cases. If every case improves, the p-value is ${unreachable.smallest_p_value}, and alpha is ${unreachable.alpha}. To measure the effect, declare a new import with more cases.`,
          ]),
      ...(next_stage !== null && not_run_reason === null
        ? [`Next: run goppi external staged-reserve for stage ${printableText(next_stage)}.`]
        : [
            next_stage === null
              ? "This was the last stage."
              : `Later stages do not run: ${printableText(not_run_reason ?? "unknown")}.`,
            "Next: run goppi external staged-export to write the exchange that a person can check.",
          ]),
    ],
  ),
  view(
    z.object({
      schema: z.literal("goppi.external_staged_state.v1"),
      import_alias: z.string(),
      stages: z.array(
        z.object({
          stage: z.string(),
          state: z.string(),
          classification: z.string().nullable(),
          reason_codes: z.array(z.string()),
          not_run_reason: z.string().nullable(),
        }),
      ),
    }),
    ({ import_alias, stages }) => [
      `External staged import: ${printableText(import_alias)}.`,
      ...stages.map(
        (item) =>
          `${printableText(item.stage)}: ${printableText(item.state)}; classification ${printableText(item.classification ?? "unavailable")}; reasons ${item.reason_codes.map(printableText).join(", ") || "none"}; not run reason ${printableText(item.not_run_reason ?? "none")}.`,
      ),
      "External execution is not observed by Goppi. Held-out evidence alone cannot confirm a change.",
    ],
  ),
  view(
    z.object({
      schema: z.literal("goppi.external_staged_export.v1"),
      output: z.string(),
      row_count: z.number(),
      assignment_commitment: z.string(),
    }),
    ({ output, row_count, assignment_commitment }) => [
      `External staged exchange written: ${printableText(output)}. Rows: ${row_count}. Assignment commitment: ${printableText(assignment_commitment)}.`,
      "Keep the separate assignment salt private. External execution is not observed; this exchange does not confirm a change.",
    ],
  ),
] as const

export function renderExternalRun(data: unknown): string | undefined {
  for (const render of VIEWS) {
    const text = render(data)
    if (text !== undefined) return text
  }
  return undefined
}
