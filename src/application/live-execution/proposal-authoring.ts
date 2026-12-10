import { z } from "zod"

import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../../contracts/common.js"
import { LocalAliasSchema } from "../../contracts/local-alias.js"
import {
  ensurePrivateProjectJsonTemplate,
  type ReadProjectByteBudget,
  readProjectFile,
} from "../../project/artifacts.js"
import { shellSingleQuote } from "../../project/display-text.js"
import { LocalAaCaseIdSchema } from "../local-aa/identity-contracts.js"
import type { BaselineFailureSource, RecordedFailureSelection } from "./baseline-failure-source.js"
import { loadCurrentBaselineFailureHarness } from "./proposal-import.js"

const MIB = 1_024 * 1_024
const ADMISSION_MS = 90_000
const MAX_TEMPLATE_BYTES = MIB
const MAX_EXISTING_BYTES = 8 * MIB
const DRAFT_DOMAIN = "goppi:proposal-authoring-draft:v1"
const AuthoringPathSchema = z
  .string()
  .regex(/^\.goppi\/authoring\/proposal-draft-[a-f0-9]{64}\.json$/u)

export const PROPOSAL_DRAFT_REVIEW_FIELDS = [
  "failure_summary.evidence_strength",
  "failure_summary.failure_code",
  "failure_summary.hypothesis",
  "target.component",
  "target.path",
  "target.evolve_block.id",
  "target.evolve_block.start_marker",
  "target.evolve_block.end_marker",
  "target.replacement",
  "prediction.benefit",
  "prediction.regressions",
  "rollout_budget.max_runs",
  "rollout_budget.max_cost_usd",
  "provider.configuration_label",
] as const

const CommonResult = z.object({
  schema: z.literal("goppi.proposal_draft_result.v1"),
  action: z.literal("proposal_draft"),
  run: LocalAliasSchema,
  next_command: z.string().min(1),
})
const PublishedResult = CommonResult.extend({
  draft_status: z.enum(["created", "existing_preserved"]),
  source_result_digest: DigestSchema,
  case_id: LocalAaCaseIdSchema,
  proposal_id: z.string().min(1),
  summary_id: z.string().min(1),
  output_path: AuthoringPathSchema,
  import_readiness: z.literal("not_checked"),
  review_fields: z
    .array(z.enum(PROPOSAL_DRAFT_REVIEW_FIELDS))
    .length(PROPOSAL_DRAFT_REVIEW_FIELDS.length)
    .refine((fields) =>
      fields.every((field, index) => field === PROPOSAL_DRAFT_REVIEW_FIELDS[index]),
    ),
}).strict()
const ChoiceResult = CommonResult.extend({
  draft_status: z.literal("case_choice_required"),
  output_path: z.null(),
  recorded_binary_false_case_ids: z.array(LocalAaCaseIdSchema).min(2).max(200).readonly(),
}).strict()
const NoRecordedResult = CommonResult.extend({
  draft_status: z.literal("no_recorded_binary_failure"),
  output_path: z.null(),
}).strict()
const UnindexedResult = CommonResult.extend({
  draft_status: z.literal("explicit_case_required_unindexed"),
  output_path: z.null(),
}).strict()
const ExistingBindingSchema = z
  .object({
    schema: z.literal("goppi.proposal_import_spec.v2"),
    proposal_id: z.string(),
    failure_summary: z
      .object({
        summary_id: z.string(),
        baseline_failure: z.object({ run: z.string(), case_id: z.string() }).passthrough(),
      })
      .passthrough(),
  })
  .passthrough()

export const ProposalDraftResultSchema = z.discriminatedUnion("draft_status", [
  PublishedResult,
  ChoiceResult,
  NoRecordedResult,
  UnindexedResult,
])
export type ProposalDraftResult = z.infer<typeof ProposalDraftResultSchema>

export class ProposalDraftError extends Error {
  readonly name = "ProposalDraftError"
  constructor(
    readonly code:
      | "PROPOSAL_DRAFT_LIMIT_EXCEEDED"
      | "PROPOSAL_DRAFT_OUTPUT_INVALID"
      | "PROPOSAL_DRAFT_SOURCE_INVALID",
    options?: ErrorOptions,
  ) {
    super(code, options)
  }
}

export async function authorProposalDraft(
  input: Readonly<{
    projectRoot: string
    alias: string
    caseId?: string
  }>,
  baselineSource: Pick<
    BaselineFailureSource,
    "loadFailureProjection" | "selectRecordedFailureCases"
  >,
): Promise<ProposalDraftResult> {
  const alias = LocalAliasSchema.parse(input.alias)
  const deadline = performance.now() + ADMISSION_MS
  const checkAdmission = () => {
    if (performance.now() > deadline) throw new ProposalDraftError("PROPOSAL_DRAFT_LIMIT_EXCEEDED")
  }
  let caseId = input.caseId
  if (caseId === undefined) {
    let selection: RecordedFailureSelection
    try {
      selection = await baselineSource.selectRecordedFailureCases({
        projectRoot: input.projectRoot,
        alias,
        admissionCheck: checkAdmission,
      })
    } catch (cause) {
      if (cause instanceof ProposalDraftError) throw cause
      throw new ProposalDraftError("PROPOSAL_DRAFT_SOURCE_INVALID", { cause })
    }
    checkAdmission()
    if (selection.kind === "choice")
      return ProposalDraftResultSchema.parse({
        schema: "goppi.proposal_draft_result.v1",
        action: "proposal_draft",
        run: alias,
        draft_status: "case_choice_required",
        output_path: null,
        recorded_binary_false_case_ids: selection.case_ids,
        next_command: `goppi propose draft --run ${shellSingleQuote(alias)} --case <one-recorded-case-id> --human`,
      })
    if (selection.kind === "none")
      return ProposalDraftResultSchema.parse({
        schema: "goppi.proposal_draft_result.v1",
        action: "proposal_draft",
        run: alias,
        draft_status: "no_recorded_binary_failure",
        output_path: null,
        next_command: `goppi baseline inspect --run ${shellSingleQuote(alias)} --human`,
      })
    if (selection.kind === "unindexed")
      return ProposalDraftResultSchema.parse({
        schema: "goppi.proposal_draft_result.v1",
        action: "proposal_draft",
        run: alias,
        draft_status: "explicit_case_required_unindexed",
        output_path: null,
        next_command: `goppi baseline inspect --run ${shellSingleQuote(alias)} --human`,
      })
    if (selection.kind !== "one") throw new ProposalDraftError("PROPOSAL_DRAFT_SOURCE_INVALID")
    caseId = selection.case_id
  }
  if (!LocalAaCaseIdSchema.safeParse(caseId).success)
    throw new ProposalDraftError("PROPOSAL_DRAFT_SOURCE_INVALID")
  let source: Awaited<ReturnType<typeof loadCurrentBaselineFailureHarness>>
  try {
    const harnessReadBudget: ReadProjectByteBudget = { remainingBytes: 64 * MIB }
    source = await loadCurrentBaselineFailureHarness(
      {
        projectRoot: input.projectRoot,
        alias,
        caseId,
        harnessReadBudget,
        admissionCheck: checkAdmission,
      },
      baselineSource,
    )
  } catch (cause) {
    if (cause instanceof ProposalDraftError) throw cause
    throw new ProposalDraftError("PROPOSAL_DRAFT_SOURCE_INVALID", { cause })
  }
  checkAdmission()
  const { failure, inventory } = source
  const hex = calculateLengthPrefixedSha256([
    DRAFT_DOMAIN,
    failure.source_result_digest,
    failure.case_id,
    inventory.harness_version,
    canonicalJson(inventory.manifest),
  ]).slice("sha256:".length)
  const outputPath = AuthoringPathSchema.parse(`.goppi/authoring/proposal-draft-${hex}.json`)
  const proposalId = `proposal-draft-${hex}`
  const summaryId = `baseline-failure-${hex}`
  const scaffold = {
    schema: "goppi.proposal_import_spec.v2",
    proposal_id: proposalId,
    created_at: new Date().toISOString(),
    failure_summary: {
      summary_id: summaryId,
      evidence_strength: null,
      failure_code: null,
      hypothesis: null,
      baseline_failure: { run: alias, case_id: failure.case_id },
    },
    target: {
      component: null,
      path: null,
      evolve_block: { id: null, start_marker: null, end_marker: null },
      replacement: null,
    },
    prediction: { benefit: null, regressions: null },
    rollout_budget: { max_runs: null, max_cost_usd: null },
    provider: { configuration_label: null },
  }
  if (Buffer.byteLength(`${canonicalJson(scaffold)}\n`, "utf8") > MAX_TEMPLATE_BYTES)
    throw new ProposalDraftError("PROPOSAL_DRAFT_LIMIT_EXCEEDED")
  let state: "created" | "existing"
  try {
    checkAdmission()
    state = await ensurePrivateProjectJsonTemplate(input.projectRoot, outputPath, scaffold, {
      beforePublish: checkAdmission,
    })
    if (state === "existing") {
      const stored = JSON.parse(
        await readProjectFile(input.projectRoot, outputPath, {
          maxBytes: MAX_EXISTING_BYTES,
          budget: { remainingBytes: MAX_EXISTING_BYTES },
        }),
      ) as unknown
      if (!matchesFixedFields(stored, alias, failure.case_id, proposalId, summaryId)) {
        throw new ProposalDraftError("PROPOSAL_DRAFT_OUTPUT_INVALID")
      }
    }
  } catch (cause) {
    if (cause instanceof ProposalDraftError) throw cause
    throw new ProposalDraftError("PROPOSAL_DRAFT_OUTPUT_INVALID", { cause })
  }
  return ProposalDraftResultSchema.parse({
    schema: "goppi.proposal_draft_result.v1",
    action: "proposal_draft",
    run: alias,
    draft_status: state === "created" ? "created" : "existing_preserved",
    source_result_digest: failure.source_result_digest,
    case_id: failure.case_id,
    proposal_id: proposalId,
    summary_id: summaryId,
    output_path: outputPath,
    import_readiness: "not_checked",
    review_fields: [...PROPOSAL_DRAFT_REVIEW_FIELDS],
    next_command: `goppi propose import --spec ${shellSingleQuote(outputPath)} --human`,
  })
}

function matchesFixedFields(
  value: unknown,
  run: string,
  caseId: string,
  proposalId: string,
  summaryId: string,
): boolean {
  const parsed = ExistingBindingSchema.safeParse(value)
  if (!parsed.success) return false
  const spec = parsed.data
  return (
    spec.proposal_id === proposalId &&
    spec.failure_summary.summary_id === summaryId &&
    spec.failure_summary.baseline_failure.run === run &&
    spec.failure_summary.baseline_failure.case_id === caseId
  )
}
