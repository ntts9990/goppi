/**
 * Reads one stored local run and everything the summary table needs, refusing loudly on
 * anything that is not a completed, self-consistent run.
 *
 * Every read goes through the product's own loaders, so this export inherits their
 * integrity checks rather than reimplementing them: the alias reservation, the
 * authentication tag over the stored result, the plan's content digest, the repeated
 * evidence reverification, and the declared-policy binding between plan and stage
 * receipts. A tool that parsed `.goppi/**` by hand would render a table for artifacts the
 * product itself would reject, which is the failure mode this file exists to prevent.
 *
 * Four derivations happen here, each with its own check:
 *
 * - Per-case outcomes are read from the verifier evidence bundles the measurement receipt
 *   names, and each bundle's content digest must equal the digest that named it.
 * - Pair counts are read from each evaluated stage's measurement receipt
 *   (`accounting`), and the run view's point estimate from `accounting.observed_effect`,
 *   which the view schema passes through without declaring, so it is parsed here and a
 *   view without it is refused.
 * - The review report is rendered with `renderReviewReport`, the same product function
 *   `goppi report` calls, on the same stored cycle result. That rendering is reuse, not an
 *   independent derivation, and the comparison against the run view's `report_digest` does
 *   not make it one: this path stores no sealed report artifact, and the view's digest is
 *   itself the result of the same call. The comparison is a drift guard over a duplicated
 *   call site — see it at the check below. The digest the table prints is the view's; the
 *   rendered payload supplies the values the view does not carry (the classification, the
 *   report counts, the gate reasons), and those values are a rendering, not something read
 *   back from a sealed file.
 * - Where each case and its grader came from is read from the approved evalset the plan
 *   names (`approved_draft`), through the product's `loadApprovedEvalset`, which checks the
 *   approval receipt, the partition receipt and the evalset's own content digest. Every
 *   evidence bundle read above must name that evalset's digest, so the provenance printed is
 *   the provenance of the cases this run measured.
 *
 * The line between "absent" and "refuse": a field the schema simply does not carry is
 * absent and the table names it as absent, because that is the same in every project. An
 * artifact the run references but that does not load is a refusal, because rendering
 * around it would put an absent cell where the reader cannot tell a value the run never
 * recorded from a file somebody deleted.
 *
 * Nothing here executes a workload, resolves a credential, or writes to the project.
 */

import { readdir } from "node:fs/promises"
import { join } from "node:path"

import { z } from "zod"

import { HumanLocalRunViewSchema } from "../../src/application/command-presentation.js"
import { loadLocalIntegrityKey } from "../../src/application/live-execution/integrity-key.js"
import { loadLocalCyclePlan } from "../../src/application/live-execution/local-plan.js"
import { assertGatePlan } from "../../src/application/live-execution/plan-policy.js"
import {
  loadLocalRunReservation,
  loadLocalRunResult,
} from "../../src/application/live-execution/run-store.js"
import { loadAuthenticatedLocalRunView } from "../../src/application/live-execution/run-view.js"
import {
  type VerifierEvidenceBundle,
  VerifierEvidenceBundleSchema,
} from "../../src/binding/types.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { DigestSchema } from "../../src/contracts/common.js"
import { LocalAliasSchema } from "../../src/contracts/local-alias.js"
import { partitionForDevelopmentStage } from "../../src/evalset/stage-partition.js"
import { loadApprovedEvalset } from "../../src/evalset/storage.js"
import { readProjectFile } from "../../src/project/artifacts.js"
import { renderReviewReport } from "../../src/report/render.js"
import { RunSummaryError } from "./errors.js"
import type {
  ClosedStageSource,
  EvaluatedStageSource,
  LocalRunView,
  ObservedEffect,
  RunSummarySource,
} from "./table.js"

/** The shape `latestObservedEffect` (src/application/live-execution/run-view.ts) returns. */
const ObservedEffectSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("not_measured") }).strict(),
  z
    .object({
      status: z.literal("observed"),
      stage: z.string().min(1),
      complete_pairs: z.number().int().nonnegative(),
      estimate: z.number().finite(),
    })
    .strict(),
])

export function parseAlias(input: string): string {
  const parsed = LocalAliasSchema.safeParse(input)
  if (!parsed.success) {
    throw new RunSummaryError(
      `"${input}" is not a valid run alias; aliases match [A-Za-z0-9][A-Za-z0-9._-]{0,127}`,
    )
  }
  return parsed.data
}

export async function loadRunSummarySource(options: {
  readonly projectRoot: string
  readonly alias: string
  readonly generatedAt: string
}): Promise<RunSummarySource> {
  const alias = parseAlias(options.alias)
  const root = options.projectRoot
  const readPaths = [`.goppi/runs/by-alias/${alias}.json`]

  const key = await attempt(
    () => loadLocalIntegrityKey(root, { create: false }),
    (cause) =>
      `cannot read the local integrity key under ${root}: ${describe(cause)}. ` +
      "Without it a stored result cannot be authenticated, so no table is written.",
  )
  const result = await attempt(
    () => loadLocalRunResult(root, alias, key),
    async (cause) =>
      (await unsealedRunMessage(root, alias)) ??
      `cannot load run "${alias}" from ${root}: ${describe(cause)}. ` +
        "A run whose alias does not resolve, whose result is missing or unreadable, or whose " +
        "authentication tag does not verify is not a completed run, so no table is written.",
  )
  readPaths.push(`.goppi/runs/${result.cycle.run_id.slice("sha256:".length)}/local-result.json`)

  const plan = await attempt(
    () =>
      loadLocalCyclePlan(
        root,
        result.reservation.plan_digest,
        result.reservation.backend ?? "docker",
      ),
    (cause) =>
      `run "${alias}" names sealed plan ${result.reservation.plan_digest}, which cannot be ` +
      `loaded from ${root}: ${describe(cause)}. The table would have to omit every declared ` +
      "value, so no table is written.",
  )
  assertGatePlan(plan)
  readPaths.push(
    `.goppi/${result.reservation.backend === "native" ? "native-plans" : "docker-plans"}/${plan.content_digest.slice("sha256:".length)}.json`,
  )

  // Without it the caveat block would have to guess whether the grader is the case commit's
  // own tests, and a guess printed there is a claim about independence the run never made.
  const approved = await attempt(
    () => loadApprovedEvalset(`${root}/goppi.project.json`, plan.approved_draft),
    (cause) =>
      `run "${alias}" names approved evalset ${plan.approved_draft} in its sealed plan, which ` +
      `cannot be loaded from ${root}: ${describe(cause)}. Where the cases and their grader ` +
      "came from cannot be read, so no table is written.",
  )
  const approvedRoot = `.goppi/evalset/approved/${plan.approved_draft.slice("sha256:".length)}`
  readPaths.push(
    ...["evalset", "approval-receipt", "partition-receipt", "authoring"].map(
      (name) => `${approvedRoot}/${name}.json`,
    ),
  )

  const view = await attempt(
    async () => {
      const loaded = await loadAuthenticatedLocalRunView(root, alias, "report")
      if (canonicalJson(loaded.result) !== canonicalJson(result))
        throw new RunSummaryError("authenticated run changed between summary reads")
      return parseView(loaded.view)
    },
    (cause) =>
      `run "${alias}" does not pass the checks \`goppi report\` performs: ${describe(cause)}. ` +
      "A table built past that point would claim more than the run did, so no table is written.",
  )
  // Rendered with the product's own report function on the run's own stored cycle result;
  // this is reuse of `goppi report`'s rendering, not an independent check of it.
  const rendered = renderReviewReport({
    schema:
      result.cycle.schema === "goppi.manual_cycle_result.v2"
        ? "goppi.review_report_request.v2"
        : "goppi.review_report_request.v1",
    cycle: result.cycle,
    condition_audits: [],
    proposal: { status: "available", proposal_digest: plan.proposal },
  })
  // Bracket access is required: `report_digest` is not declared in `HumanLocalRunViewSchema`.
  // It reaches the parsed view through that schema's `.passthrough()`
  // (src/application/command-presentation.ts) because the authenticated local report
  // view adds it only for `action === "report"` (src/application/live-execution/run-view.ts). A dotted access
  // does not type-check, so this is not a style choice to be "fixed" away.
  const viewReportDigest = view["report_digest"]
  // A drift guard over a duplicated call site, and no more than that. The local view
  // renderer (src/application/live-execution/run-view.ts) and the call above pass the same
  // schema choice, the same `cycle`, the same empty `condition_audits` and the same proposal
  // to the same pure function, and both resolve the plan from
  // `result.reservation.plan_digest`, so today they cannot disagree. Nor does agreement prove
  // anything is sealed: this path writes no report artifact (`.goppi/reports/` is filled only
  // by src/application/fixture-pilot/service.ts:190) and the view's `report_digest` is that
  // same live render. What the check buys is the day someone changes one of the two calls and
  // not the other — say by filling `condition_audits` — when the table refuses instead of
  // printing a rendering that disagrees with the run's own view. Skipped when the view carries
  // no digest, which is a different, already-named absence.
  if (typeof viewReportDigest === "string" && rendered.report.content_digest !== viewReportDigest) {
    throw new RunSummaryError(
      `run "${alias}" reports report digest ${viewReportDigest} in its own view, but rendering ` +
        `the same stored cycle result here produces ${rendered.report.content_digest}. Two ` +
        "renderings of one run disagree, so the classification, counts and gate reasons this " +
        "table takes from its own rendering are not the ones the run's own view describes; no " +
        "table is written.",
    )
  }

  const evaluatedStages: EvaluatedStageSource[] = []
  const closedStages: ClosedStageSource[] = []
  for (const artifact of result.cycle.stage_artifacts) {
    if (artifact.status === "closed") {
      closedStages.push({
        stage: artifact.stage,
        partition: partitionForDevelopmentStage(artifact.stage),
        classification: artifact.classification,
        stopReason: artifact.stop_receipt.reason,
        reasonCodes: artifact.reason_codes,
        limitations: artifact.limitations,
      })
      continue
    }
    const receipt = artifact.measurement_receipt
    // A v2 receipt seals one entry per repeat and pins these two scalars to `repeats[0]`
    // (src/measurement/receipts.ts:359), so the bundles read here are the primary
    // inference repeat's. `sealedRepeats` is what lets the table say so instead of
    // presenting one repeat's cases as the whole run.
    const sealedRepeats = "repeats" in receipt ? receipt.repeats.length : 1
    const baselineDigest = receipt.baseline_evidence_digest
    const candidateDigest = receipt.candidate_evidence_digest
    const baseline = await readEvidenceBundle(root, baselineDigest, alias, artifact.stage)
    const candidate = await readEvidenceBundle(root, candidateDigest, alias, artifact.stage)
    readPaths.push(evidencePath(baselineDigest), evidencePath(candidateDigest))
    evaluatedStages.push({
      stage: artifact.stage,
      partition: partitionForDevelopmentStage(artifact.stage),
      classification: artifact.decision.classification,
      reasonCodes: artifact.decision.reason_codes,
      measurementReceiptDigest: artifact.measurement_reference.receipt_digest,
      decisionDigest: artifact.decision.content_digest,
      caseIds: artifact.execution_attestation.case_ids,
      sealedRepeats,
      sealedPairs: {
        plannedPrimaryPairs: receipt.accounting.planned_primary_pairs,
        primaryCompletePairs: receipt.accounting.primary_complete_pairs,
        allCompletePairs: receipt.accounting.all_complete_pairs,
      },
      baselineEvidenceDigest: baselineDigest,
      candidateEvidenceDigest: candidateDigest,
      baseline,
      candidate,
    })
  }

  assertMeasuredAgainst(approved.evalset.content_digest, evaluatedStages, alias)

  return {
    projectRoot: root,
    alias,
    generatedAt: options.generatedAt,
    result,
    plan,
    report: rendered.report,
    reportDigest: typeof viewReportDigest === "string" ? viewReportDigest : null,
    view,
    evalset: approved.evalset,
    observedEffect: observedEffect(view),
    evaluatedStages,
    closedStages,
    readPaths,
  }
}

export function evidencePath(digest: string): string {
  return `.goppi/evidence/verifier/${digest.slice("sha256:".length)}.json`
}

/**
 * Refuses unless both arms of every evaluated stage were measured against the approved evalset
 * the plan names. The cycle already refuses a mismatch when it seals a stage, so this fires
 * only on stored artifacts that changed afterwards; each arm is checked because either can be.
 */
export function assertMeasuredAgainst(
  evalsetDigest: string,
  stages: readonly Pick<EvaluatedStageSource, "baseline" | "candidate">[],
  alias: string,
): void {
  for (const bundle of stages.flatMap((stage) => [stage.baseline, stage.candidate])) {
    if (bundle.evalset_digest !== evalsetDigest) {
      throw new RunSummaryError(
        `${evidencePath(bundle.content_digest)} was measured against evalset ` +
          `${bundle.evalset_digest}, but run "${alias}" names approved evalset ${evalsetDigest}. ` +
          "The provenance this table would print is not that of the cases the run measured, so " +
          "no table is written.",
      )
    }
  }
}

/**
 * Reads one arm's sealed verifier evidence. A receipt that names a bundle which is absent,
 * unparseable or carries a different digest describes a run whose per-case results cannot
 * be shown, and a table without those rows would read as a run that had none. `goppi report`'s
 * own checks reopen the same evidence first, so this fires only when it changed in between.
 */
export async function readEvidenceBundle(
  root: string,
  digest: string,
  alias: string,
  stage: string,
): Promise<VerifierEvidenceBundle> {
  const path = evidencePath(DigestSchema.parse(digest))
  const bundle = await attempt(
    async () => VerifierEvidenceBundleSchema.parse(JSON.parse(await readProjectFile(root, path))),
    (cause) =>
      `run "${alias}" seals stage ${stage} against verifier evidence ${digest}, which cannot ` +
      `be read from ${path}: ${describe(cause)}. Per-case results are unavailable, so no ` +
      "table is written.",
  )
  if (bundle.content_digest !== digest) {
    throw new RunSummaryError(
      `${path} carries content digest ${bundle.content_digest} but run "${alias}" seals stage ` +
        `${stage} against ${digest}. The stored evidence is not the evidence this run measured, ` +
        "so no table is written.",
    )
  }
  return bundle
}

function parseView(input: unknown): LocalRunView {
  const parsed = HumanLocalRunViewSchema.safeParse(input)
  if (!parsed.success) {
    throw new Error(`the run view does not match goppi.local_run_view.*: ${parsed.error.message}`)
  }
  if (parsed.data.action !== "report") {
    throw new Error(`the run view describes a ${parsed.data.action} command, not a report`)
  }
  return parsed.data
}

/**
 * The view declares `accounting` as passthrough, so the point estimate reaches it untyped.
 * `localRunView` always writes it; a view without a readable one is not the view this tool
 * was written against, and printing `측정 없음` in its place would be a guess.
 *
 * The schema is strict on purpose. If the product adds a field (an interval, say), every run
 * is refused until this tool is taught what the field means; loosening the schema to make the
 * refusal go away would print an effect line that ignores it.
 */
export function observedEffect(view: LocalRunView): ObservedEffect {
  // Bracket access for the reason given at `report_digest` above: the key is passthrough.
  const parsed = ObservedEffectSchema.safeParse(view.accounting["observed_effect"])
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${["observed_effect", ...issue.path].join(".")}: ${issue.message}`)
      .join("; ")
    throw new RunSummaryError(
      `the run view for "${view.run_alias}" carries no readable accounting.observed_effect ` +
        `(${issues}). The effect line cannot be written from the run's own view, so no table ` +
        "is written.",
    )
  }
  return parsed.data
}

/**
 * "This run never sealed a result" and "this run's result is unreadable" are different
 * answers to a presenter's "why did that fail?", and the filesystem distinguishes them: the
 * alias reservation exists from the moment the run is reserved, while `local-result.json`
 * appears only when the run seals its result. A live run is the common case and its partial
 * artifacts are named, but the tool cannot tell a running run from a removed result, so the
 * message offers both rather than asserting one. Returns null when the alias does not
 * resolve at all, or when a result file is present but did not load — those stay generic.
 */
async function unsealedRunMessage(root: string, alias: string): Promise<string | null> {
  let runId: string
  try {
    runId = (await loadLocalRunReservation(root, alias)).run_id
  } catch {
    return null
  }
  const directory = join(root, ".goppi/runs", runId.slice("sha256:".length))
  let partial: readonly string[] = []
  try {
    partial = await readdir(directory)
  } catch {
    // A reserved run that never wrote anything: still unsealed, just with nothing to name.
  }
  if (partial.includes("local-result.json")) return null
  return (
    `run "${alias}" is reserved (run ${runId}) but has sealed no result: ` +
    `${directory}/local-result.json does not exist. ` +
    (partial.length === 0
      ? "The run directory holds no artifacts either. "
      : `The run directory holds ${partial.slice().sort().join(", ")}, which is work in progress. `) +
    "The run is still running, was interrupted, or had its result removed; either way it is " +
    "not a completed run, so no table is written."
  )
}

async function attempt<T>(
  action: () => Promise<T> | T,
  message: (cause: unknown) => string | Promise<string>,
): Promise<T> {
  try {
    return await action()
  } catch (cause) {
    throw new RunSummaryError(await message(cause), { cause })
  }
}

function describe(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}
