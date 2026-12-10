import { z } from "zod"

import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { HarnessComponentSchema } from "../../contracts/common.js"
import { HarnessPathSchema } from "../../contracts/harness-path.js"
import { LocalAliasSchema } from "../../contracts/local-alias.js"
import { type ReadProjectByteBudget, readProjectFile } from "../../project/artifacts.js"
import { RelativeProjectPathSchema } from "../../project/contracts.js"
import type { ProposalResult, ProviderProposal } from "../../proposals/contracts.js"
import { ProposalError, type ProposalFieldPath } from "../../proposals/errors.js"
import { digestProviderValue } from "../../proposals/provenance.js"
import { createImportedProposalProvider } from "../../proposals/providers.js"
import { proposeReviewArtifact } from "../../proposals/service.js"
import { createFileProposalStore } from "../../proposals/store.js"
import type { BaselineFailureSource, BaselineFailureView } from "./baseline-failure-source.js"
import { inventoryHarness } from "./harness-snapshot.js"

const MeaningfulTextSchema = z
  .string()
  .trim()
  .min(1)
  .refine(
    (value) => !/^(?:todo|tbd|placeholder|replace-me|unknown)$/i.test(value),
    "value must not be a placeholder",
  )

const PROPOSAL_EVIDENCE_MAX_BYTES = 32 * 1024 * 1024
const PROPOSAL_EVIDENCE_READ_BUDGET_BYTES = 64 * 1024 * 1024
const SENSITIVE_CONTENT_REMEDIATION =
  "A proposal author must neither see nor mention confirm or held-out cases, their solutions, or evaluation-set paths. Rewrite the listed fields (up to the first eight; others may remain) without the words confirm or solution, held out (also held-out, held_out or heldout, inside words too) or an /evalset/ path segment, in any letter case, even where the text says that material was not used; a listed path or case label may itself contain such a word, so rename it. Then import the spec again. Nothing was stored."

const EvidenceReferenceAuthoringSchema = z
  .object({
    kind: z.enum(["trace", "evidence", "decision"]),
    path: RelativeProjectPathSchema.refine((path) => path.startsWith(".goppi/"), {
      message: "evidence must be a private project artifact",
    }),
  })
  .strict()
  .readonly()

export const LocalProposalImportSpecSchema = z
  .object({
    schema: z.literal("goppi.proposal_import_spec.v1"),
    proposal_id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/),
    created_at: z.string().datetime(),
    failure_summary: z
      .object({
        summary_id: z.string().trim().min(1),
        evidence_strength: z.literal("strong"),
        failure_code: z.string().regex(/^[a-z][a-z0-9_]*$/),
        hypothesis: MeaningfulTextSchema.max(1_000),
        evidence_refs: z.array(EvidenceReferenceAuthoringSchema).min(1).max(64).readonly(),
      })
      .strict()
      .readonly(),
    target: z
      .object({
        component: HarnessComponentSchema,
        path: HarnessPathSchema,
        evolve_block: z
          .object({
            id: z.string().regex(/^[a-z][a-z0-9_-]*$/),
            start_marker: MeaningfulTextSchema,
            end_marker: MeaningfulTextSchema,
          })
          .strict()
          .readonly()
          .refine((value) => value.start_marker !== value.end_marker, {
            message: "evolve markers must differ",
          }),
        replacement: z.string().min(1).max(128_000),
      })
      .strict()
      .readonly(),
    prediction: z
      .object({
        benefit: MeaningfulTextSchema.max(1_000),
        regressions: z
          .array(
            z
              .object({
                risk: MeaningfulTextSchema.max(1_000),
                case_ids: z
                  .array(z.string().regex(/^explore:[a-zA-Z0-9._-]+$/))
                  .min(1)
                  .readonly(),
              })
              .strict()
              .readonly(),
          )
          .min(1)
          .max(32)
          .readonly(),
      })
      .strict()
      .readonly(),
    rollout_budget: z
      .object({
        max_runs: z.number().int().positive().max(10_000),
        max_cost_usd: z.number().nonnegative().max(1_000_000),
      })
      .strict()
      .readonly(),
    provider: z
      .object({ configuration_label: MeaningfulTextSchema.max(128) })
      .strict()
      .readonly(),
  })
  .strict()
  .readonly()
  .superRefine((spec, context) => {
    const paths = spec.failure_summary.evidence_refs.map(({ path }) => path)
    if (new Set(paths).size !== paths.length) {
      context.addIssue({ code: "custom", message: "evidence artifact paths must be unique" })
    }
  })

export type LocalProposalImportSpec = z.infer<typeof LocalProposalImportSpecSchema>

const BaselineFailureSummaryV2Schema = LocalProposalImportSpecSchema.unwrap()
  .shape.failure_summary.unwrap()
  .omit({ evidence_refs: true })
  .extend({
    baseline_failure: z
      .object({ run: LocalAliasSchema, case_id: z.string().min(1) })
      .strict()
      .readonly(),
  })
  .strict()
  .readonly()

export const LocalProposalImportSpecV2Schema = LocalProposalImportSpecSchema.unwrap()
  .extend({
    schema: z.literal("goppi.proposal_import_spec.v2"),
    failure_summary: BaselineFailureSummaryV2Schema,
  })
  .strict()
  .readonly()

export const AnyLocalProposalImportSpecSchema = z.discriminatedUnion("schema", [
  LocalProposalImportSpecSchema,
  LocalProposalImportSpecV2Schema,
])
export type LocalProposalImportSpecV2 = z.infer<typeof LocalProposalImportSpecV2Schema>
export type AnyLocalProposalImportSpec = z.infer<typeof AnyLocalProposalImportSpecSchema>

export async function importLocalProposal(
  projectRoot: string,
  specInput: unknown,
  baselineSource: Pick<BaselineFailureSource, "loadFailureProjection">,
): Promise<ProposalResult> {
  const spec = AnyLocalProposalImportSpecSchema.parse(specInput)
  const source =
    spec.schema === "goppi.proposal_import_spec.v1"
      ? undefined
      : await loadCurrentBaselineFailureHarness(
          {
            projectRoot,
            alias: spec.failure_summary.baseline_failure.run,
            caseId: spec.failure_summary.baseline_failure.case_id,
          },
          baselineSource,
        )
  const inventory = source?.inventory ?? (await inventoryHarness(projectRoot, "harness"))
  const target = inventory.files.find((file) => file.path === spec.target.path)
  if (
    spec.schema === "goppi.proposal_import_spec.v1" &&
    (target === undefined || target.component !== spec.target.component)
  )
    throw new LocalProposalImportError("TARGET_NOT_IN_HARNESS")
  let evidenceRefs: readonly Readonly<{ kind: "trace" | "evidence" | "decision"; digest: string }>[]
  if (spec.schema === "goppi.proposal_import_spec.v1") {
    const readBudget: ReadProjectByteBudget = {
      remainingBytes: PROPOSAL_EVIDENCE_READ_BUDGET_BYTES,
    }
    const importedEvidence: Array<{
      kind: "trace" | "evidence" | "decision"
      digest: string
    }> = []
    for (const reference of spec.failure_summary.evidence_refs) {
      importedEvidence.push({
        kind: reference.kind,
        digest: calculateLengthPrefixedSha256([
          "goppi:local-proposal-evidence:v1",
          reference.kind,
          reference.path,
          await readProjectFile(projectRoot, reference.path, {
            maxBytes: PROPOSAL_EVIDENCE_MAX_BYTES,
            budget: readBudget,
          }),
        ]),
      })
    }
    evidenceRefs = importedEvidence
  } else {
    if (source === undefined) throw new LocalProposalImportError("BASELINE_FAILURE_INVALID")
    const failure = source.failure
    evidenceRefs = [
      {
        kind: "evidence",
        digest: calculateBaselineFailureEvidenceDigest(failure),
      },
    ]
  }
  if (target === undefined || target.component !== spec.target.component) {
    throw new LocalProposalImportError("TARGET_NOT_IN_HARNESS")
  }
  const output: ProviderProposal = {
    schema: "goppi.provider_proposal.v1",
    component: spec.target.component,
    path: spec.target.path,
    evolve_block_id: spec.target.evolve_block.id,
    root_cause_hypothesis: spec.failure_summary.hypothesis,
    replacement: spec.target.replacement,
    prediction: spec.prediction,
    rollout_budget: spec.rollout_budget,
  }
  const imported = createImportedProposalProvider(output)
  const provider = {
    ...imported,
    identity: {
      kind: "imported" as const,
      config_digest: digestProviderValue("imported-config", {
        mode: "explicit",
        configuration_label: spec.provider.configuration_label,
      }),
    },
  }
  try {
    return await proposeReviewArtifact({
      request: {
        schema: "goppi.proposal_request.v1",
        proposal_id: spec.proposal_id,
        created_at: spec.created_at,
        parent: { harness_version: inventory.harness_version, manifest: inventory.manifest },
        failure_summary: {
          schema: "goppi.redacted_failure_summary.v1",
          summary_id: spec.failure_summary.summary_id,
          evidence_strength: spec.failure_summary.evidence_strength,
          failure_code: spec.failure_summary.failure_code,
          hypothesis: spec.failure_summary.hypothesis,
          attributions: [
            {
              component: spec.target.component,
              evidence_refs: evidenceRefs.map(({ digest }) => digest),
            },
          ],
          evidence_refs: evidenceRefs,
          redaction: {
            status: "redacted",
            confirm_material: false,
            solution_material: false,
          },
        },
        target: {
          component: spec.target.component,
          path: target.path,
          content: target.content,
          component_files: inventory.files
            .filter((file) => file.component === spec.target.component)
            .map(({ path, digest }) => ({ path, digest })),
          evolve_blocks: [spec.target.evolve_block],
        },
        limits: spec.rollout_budget,
      },
      provider,
      store: createFileProposalStore(projectRoot),
    })
  } catch (cause) {
    if (cause instanceof ProposalError && cause.code === "SENSITIVE_CONTENT")
      throw new LocalProposalImportError("SENSITIVE_CONTENT", {
        cause,
        fieldPaths: cause.fieldPaths.map(specFieldPath),
        remediation: SENSITIVE_CONTENT_REMEDIATION,
      })
    throw cause
  }
}

/**
 * The spec field that `importLocalProposal` copied into a provider proposal field. `prediction`
 * is copied whole, so its paths are already spec paths; an unknown field is named as the spec.
 */
function specFieldPath(path: ProposalFieldPath): ProposalFieldPath {
  switch (path[0]) {
    case "path":
      return ["target", "path"]
    case "root_cause_hypothesis":
      return ["failure_summary", "hypothesis"]
    case "replacement":
      return ["target", "replacement"]
    case "prediction":
      return path
    default:
      return []
  }
}

export function calculateBaselineFailureEvidenceDigest(failure: BaselineFailureView): string {
  return calculateLengthPrefixedSha256([
    "goppi:proposal-baseline-failure-evidence:v1",
    canonicalJson({
      source_result_digest: failure.source_result_digest,
      run_id: failure.run_id,
      preparation_digest: failure.preparation_digest,
      evalset_digest: failure.evalset_digest,
      split_policy_digest: failure.split_policy_digest,
      assignment_digest: failure.assignment_digest,
      harness_version: failure.harness_version,
      harness_manifest: failure.harness_manifest,
      snapshot_source_digest: failure.snapshot_source_digest,
      case_id: failure.case_id,
      verifier_id: failure.verifier_id,
      verifier_digest: failure.verifier_digest,
      observation_id: failure.observation_id,
      observation_manifest_digest: failure.observation_manifest_digest,
      receipt_artifact_digest: failure.receipt_artifact_digest,
      verifier_result_artifact_digest: failure.verifier_result_artifact_digest,
      outcome: failure.outcome,
    }),
  ])
}

export async function loadCurrentBaselineFailureHarness(
  input: Readonly<{
    projectRoot: string
    alias: string
    caseId: string
    harnessReadBudget?: ReadProjectByteBudget
    admissionCheck?: () => void
  }>,
  baselineSource: Pick<BaselineFailureSource, "loadFailureProjection">,
) {
  let failure: BaselineFailureView
  try {
    failure = await baselineSource.loadFailureProjection({
      projectRoot: input.projectRoot,
      alias: input.alias,
      caseId: input.caseId,
    })
  } catch (cause) {
    throw new LocalProposalImportError("BASELINE_FAILURE_INVALID", { cause })
  }
  input.admissionCheck?.()
  let inventory: Awaited<ReturnType<typeof inventoryHarness>>
  try {
    inventory = await inventoryHarness(input.projectRoot, "harness", {
      ...(input.harnessReadBudget === undefined ? {} : { readBudget: input.harnessReadBudget }),
    })
  } catch (cause) {
    throw new LocalProposalImportError("BASELINE_FAILURE_INVALID", { cause })
  }
  input.admissionCheck?.()
  if (
    failure.harness_version !== inventory.harness_version ||
    canonicalJson(failure.harness_manifest) !== canonicalJson(inventory.manifest)
  )
    throw new LocalProposalImportError("BASELINE_FAILURE_INVALID")
  return { failure, inventory }
}

export type LocalProposalImportErrorCode =
  | "TARGET_NOT_IN_HARNESS"
  | "BASELINE_FAILURE_INVALID"
  | "SENSITIVE_CONTENT"

export class LocalProposalImportError extends Error {
  readonly code: LocalProposalImportErrorCode
  /** The import spec fields to rewrite; empty when a refusal names none. */
  readonly fieldPaths: readonly ProposalFieldPath[]
  /** Import-specific guidance, shown instead of the shared per-code remediation. */
  readonly context?: Readonly<{ remediation: string }>

  constructor(
    code: LocalProposalImportErrorCode,
    options?: ErrorOptions &
      Readonly<{ fieldPaths?: readonly ProposalFieldPath[]; remediation?: string }>,
  ) {
    super(code, options)
    this.name = "LocalProposalImportError"
    this.code = code
    this.fieldPaths = options?.fieldPaths ?? []
    if (options?.remediation !== undefined)
      this.context = Object.freeze({ remediation: options.remediation })
  }
}
