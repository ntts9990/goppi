import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import {
  lstat,
  readdir,
  readFile,
  rm,
  symlink,
  truncate,
  unlink,
  writeFile,
} from "node:fs/promises"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"
import { sealBaselineResult } from "../../../src/application/baseline-discovery/contracts.js"
import { selectRecordedBaselineFailureCases } from "../../../src/application/baseline-discovery/projection.js"
import {
  executeBaselineDiscovery,
  prepareBaselineDiscovery,
} from "../../../src/application/baseline-discovery/service.js"
import { sealApplicationCommandResult } from "../../../src/application/command-contracts.js"
import { renderApplicationCommand } from "../../../src/application/command-presentation.js"
import { baselineFailureSource } from "../../../src/application/live-execution/baseline-failure-source-binding.js"
import { createLocalCommandPort } from "../../../src/application/live-execution/command.js"
import { loadLocalIntegrityKey } from "../../../src/application/live-execution/integrity-key.js"
import {
  authorProposalDraft,
  ProposalDraftError,
  ProposalDraftResultSchema,
} from "../../../src/application/live-execution/proposal-authoring.js"
import {
  importLocalProposal,
  LocalProposalImportSpecV2Schema,
} from "../../../src/application/live-execution/proposal-import.js"
import { readBaselineObservationManifest } from "../../../src/application/observations/store.js"
import {
  type VerifierEvidenceBundle,
  VerifierEvidenceBundleSchema,
} from "../../../src/binding/types.js"
import { calculateVerifierEvidenceDigest } from "../../../src/binding/verifier-evidence-digest.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import { createNativeAaFixture } from "../local-aa/native-fixtures.js"

const roots = new Set<string>()

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("proposal draft authoring", () => {
  it("points to invalid author fields without reflecting private proposal values", async () => {
    const value = await baselineFixture("one")
    const draft = await requiredCreatedDraft(value)
    const path = join(value.root, draft.output_path)
    const spec = JSON.parse(await readFile(path, "utf8")) as DraftTemplate
    const privateCanary = "SECRET_AGENT_ARGUMENT_DO_NOT_DISPLAY"
    spec.failure_summary.failure_code = privateCanary
    await writeFile(path, JSON.stringify(spec), { mode: 0o600 })

    const result = await createLocalCommandPort({})(
      commandRequest(value.root, ["import", "--spec", draft.output_path]),
    )
    expect(result).toMatchObject({
      status: "refused",
      code: "COMMAND_INPUT_INVALID",
      exit_code: 3,
      data: {
        failure_code: "LOCAL_COMMAND_INPUT_INVALID",
        invalid_fields: expect.arrayContaining([
          "failure_summary.evidence_strength",
          "failure_summary.failure_code",
          "target.component",
        ]),
      },
    })
    if (typeof result.data !== "object" || result.data === null)
      throw new Error("expected a structured refusal")
    expect(Reflect.get(result.data, "invalid_fields")).toHaveLength(8)
    const human = renderApplicationCommand(
      sealApplicationCommandResult({
        schema: "goppi.command_result.v1",
        command: "propose",
        ...result,
        human_review: "required",
        merge_authorized: false,
        revert_authorized: false,
      }),
    )
    expect(human).toContain("Invalid fields: failure_summary.evidence_strength")
    expect(JSON.stringify(result.data)).not.toContain(privateCanary)
    expect(human).not.toContain(privateCanary)
    expect(await readFile(path, "utf8")).toContain(privateCanary)

    spec.failure_summary.evidence_strength = "strong"
    spec.failure_summary.failure_code = "synthetic_wrong_answer"
    spec.failure_summary.hypothesis = "The reviewed synthetic tool branch returns a wrong answer."
    spec.target = {
      component: "tool_implementations",
      path: "harness/tools/task-runner.mjs",
      evolve_block: {
        id: "runner",
        start_marker: "// GOPPI:EVOLVE:runner:START",
        end_marker: "// GOPPI:EVOLVE:runner:END",
      },
      replacement: "return JSON.parse(instruction).answer",
    }
    spec.prediction.benefit = "The reviewed synthetic failure should return its declared answer."
    spec.rollout_budget = { max_runs: 1, max_cost_usd: 0 }
    spec.provider.configuration_label = "synthetic-reviewed-change"
    await writeFile(path, JSON.stringify(spec), { mode: 0o600 })
    const next = await createLocalCommandPort({})(
      commandRequest(value.root, ["import", "--spec", draft.output_path]),
    )
    expect(next).toMatchObject({
      status: "refused",
      data: { invalid_fields: ["prediction.regressions"] },
    })
  }, 30_000)

  it("reports a completed publication even when its admitted writer crosses the deadline", async () => {
    const value = await baselineFixture("one")
    const input = { projectRoot: value.root, alias: value.alias, caseId: value.failedCaseId }
    const first = await authorProposalDraft(input, baselineFailureSource)
    if (first.draft_status !== "created") throw new Error("expected the initial draft")
    const target = join(value.root, first.output_path)
    await unlink(target)

    // The writer is admitted while the file is absent. Once it publishes the file, the
    // cooperative clock has expired; the command must still report what it actually wrote.
    const clock = vi
      .spyOn(performance, "now")
      .mockImplementation(() => (existsSync(target) ? 100_000 : 0))
    try {
      const published = await authorProposalDraft(input, baselineFailureSource)
      expect(published.draft_status).toBe("created")
      expect(await readFile(target, "utf8")).toContain('"goppi.proposal_import_spec.v2"')
      expect(performance.now()).toBe(100_000)
    } finally {
      clock.mockRestore()
    }
  }, 30_000)

  it("creates one source-bound incomplete worksheet and preserves reviewed author fields", async () => {
    const value = await baselineFixture("one")
    const created = ProposalDraftResultSchema.parse(
      await authorProposalDraft(
        {
          projectRoot: value.root,
          alias: value.alias,
          caseId: value.failedCaseId,
        },
        baselineFailureSource,
      ),
    )
    if (created.draft_status !== "created") throw new Error("expected a newly created draft")

    expect(created).toMatchObject({
      schema: "goppi.proposal_draft_result.v1",
      draft_status: "created",
      source_result_digest: value.result.content_digest,
      case_id: value.failedCaseId,
      import_readiness: "not_checked",
    })
    expect(created.output_path).toMatch(/^\.goppi\/authoring\/proposal-draft-[a-f0-9]{64}\.json$/u)
    expect(created.next_command).toBe(
      `goppi propose import --spec '${created.output_path}' --human`,
    )
    expect(created.review_fields).toEqual([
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
    ])
    const createdHuman = renderProposalOutcome(created, "success", 0)
    expect(createdHuman).toContain("goppi propose draft: created")
    expect(createdHuman).toContain(`Next: ${created.next_command}`)
    expect(createdHuman).toContain("does not assert cause, improvement, provider attribution")
    expect(createdHuman).not.toMatch(/\bapproved\b|merge authorized: true/iu)

    const output = required(created.output_path)
    const outputAbsolute = join(value.root, output)
    expect((await lstat(join(value.root, ".goppi/authoring"))).mode & 0o777).toBe(0o700)
    expect((await lstat(outputAbsolute)).mode & 0o777).toBe(0o600)
    const initial = JSON.parse(await readFile(outputAbsolute, "utf8")) as DraftTemplate
    expect(initial).toMatchObject({
      schema: "goppi.proposal_import_spec.v2",
      proposal_id: created.proposal_id,
      failure_summary: {
        summary_id: created.summary_id,
        evidence_strength: null,
        failure_code: null,
        hypothesis: null,
        baseline_failure: { run: value.alias, case_id: value.failedCaseId },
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
    })
    expect(LocalProposalImportSpecV2Schema.safeParse(initial).success).toBe(false)
    await expect(
      importLocalProposal(value.root, initial, baselineFailureSource),
    ).rejects.toBeDefined()

    initial.failure_summary.hypothesis = "A reviewed hypothesis that must survive a repeated draft."
    const editedBytes = `${JSON.stringify(initial, null, 2)}\n`
    await writeFile(outputAbsolute, editedBytes, { mode: 0o600 })
    const repeated = ProposalDraftResultSchema.parse(
      await authorProposalDraft(
        {
          projectRoot: value.root,
          alias: value.alias,
          caseId: value.failedCaseId,
        },
        baselineFailureSource,
      ),
    )
    if (repeated.draft_status !== "existing_preserved")
      throw new Error("expected the existing draft to be preserved")
    expect(repeated).toMatchObject({
      draft_status: "existing_preserved",
      output_path: output,
      proposal_id: created.proposal_id,
      summary_id: created.summary_id,
      import_readiness: "not_checked",
    })
    expect(await readFile(outputAbsolute, "utf8")).toBe(editedBytes)
  }, 30_000)

  it("lets a synthetic author complete the worksheet for the existing importer", async () => {
    const value = await baselineFixture("one")
    const drafted = await authorProposalDraft(
      {
        projectRoot: value.root,
        alias: value.alias,
        caseId: value.failedCaseId,
      },
      baselineFailureSource,
    )
    if (drafted.draft_status !== "created") throw new Error("expected a newly created draft")
    const path = join(value.root, required(drafted.output_path))
    const template = JSON.parse(await readFile(path, "utf8")) as DraftTemplate
    const completed = {
      ...template,
      failure_summary: {
        ...template.failure_summary,
        evidence_strength: "strong",
        failure_code: "binary_task_failure",
        hypothesis: "The deterministic fixture returns the wrong value for one explore case.",
      },
      target: {
        component: "tool_implementations",
        path: "harness/tools/task-runner.mjs",
        evolve_block: {
          id: "runner",
          start_marker: "// GOPPI:EVOLVE:runner:START",
          end_marker: "// GOPPI:EVOLVE:runner:END",
        },
        replacement: "return JSON.parse(instruction).answer",
      },
      prediction: {
        benefit: "The selected synthetic explore case should return its declared answer.",
        regressions: [
          {
            risk: "The changed branch may affect the other synthetic explore case.",
            case_ids: [`explore:${value.failedCaseId}`],
          },
        ],
      },
      rollout_budget: { max_runs: 1, max_cost_usd: 0 },
      provider: { configuration_label: "synthetic-proposal-draft-test" },
    }
    expect(LocalProposalImportSpecV2Schema.parse(completed)).toEqual(completed)

    const imported = await importLocalProposal(value.root, completed, baselineFailureSource)
    expect(imported.kind).toBe("proposal")
    if (imported.kind !== "proposal") return
    expect(imported.artifact.authority).toEqual({
      human_review: "required",
      apply_authorized: false,
      merge_authorized: false,
    })
    expect(imported.artifact.proposal_id).toBe(drafted.proposal_id)
  }, 30_000)

  it("auto-selects exactly one recorded binary failure", async () => {
    const value = await baselineFixture("one")
    const result = ProposalDraftResultSchema.parse(
      await authorProposalDraft(
        { projectRoot: value.root, alias: value.alias },
        baselineFailureSource,
      ),
    )
    if (result.draft_status !== "created") throw new Error("expected automatic case selection")

    expect(result).toMatchObject({
      draft_status: "created",
      source_result_digest: value.result.content_digest,
      case_id: value.failedCaseId,
      import_readiness: "not_checked",
    })
    expect(result.output_path).not.toBeNull()
  }, 30_000)

  it("exposes a diagnostic next step on read-only baseline inspection without drafting", async () => {
    const value = await baselineFixture("one")
    const resultPath = join(value.root, `.goppi/baseline-discoveries/${value.alias}/result.json`)
    const storedBytes = await readFile(resultPath, "utf8")
    const inspected = await createLocalCommandPort({})({
      ...commandRequest(value.root, ["inspect", "--run", value.alias]),
      command: "baseline",
    })
    expect(inspected).toMatchObject({
      status: "success",
      data: {
        result: { content_digest: value.result.content_digest },
        fresh_attempts_started_by_inspection: 0,
        next_discovery: {
          state: "check_recorded_failure",
          eligibility: "not_checked",
          source_result_digest: value.result.content_digest,
          next_command: `goppi propose draft --run '${value.alias}' --human`,
        },
      },
    })
    expect(await readFile(resultPath, "utf8")).toBe(storedBytes)
    expect(await proposalDraftFiles(value.root)).toEqual([])
  }, 30_000)

  it("returns bounded read-only states for multiple, zero, and unindexed outcomes", async () => {
    const multiple = await baselineFixture("multiple")
    const authoringBefore = await authoringEntries(multiple.root)
    // The curated draft left its split salt there, so the comparison covers file bytes.
    expect(authoringBefore.some(([, hash]) => hash !== null)).toBe(true)
    const choice = ProposalDraftResultSchema.parse(
      await authorProposalDraft(
        { projectRoot: multiple.root, alias: multiple.alias },
        baselineFailureSource,
      ),
    )
    expect(choice).toMatchObject({
      draft_status: "case_choice_required",
      output_path: null,
      recorded_binary_false_case_ids: multiple.exploreCaseIds,
    })
    expect(await authoringEntries(multiple.root)).toEqual(authoringBefore)

    const zero = await baselineFixture("zero")
    const noFailure = ProposalDraftResultSchema.parse(
      await authorProposalDraft(
        { projectRoot: zero.root, alias: zero.alias },
        baselineFailureSource,
      ),
    )
    expect(noFailure).toMatchObject({
      draft_status: "no_recorded_binary_failure",
      output_path: null,
    })

    const partial = await baselineFixture("partial")
    const unindexed = ProposalDraftResultSchema.parse(
      await authorProposalDraft(
        { projectRoot: partial.root, alias: partial.alias },
        baselineFailureSource,
      ),
    )
    expect(unindexed).toMatchObject({
      draft_status: "explicit_case_required_unindexed",
      output_path: null,
    })
    const selected = await authorProposalDraft(
      {
        projectRoot: partial.root,
        alias: partial.alias,
        caseId: partial.failedCaseId,
      },
      baselineFailureSource,
    )
    expect(selected).toMatchObject({
      draft_status: "created",
      case_id: partial.failedCaseId,
      source_result_digest: partial.result.content_digest,
    })
  }, 60_000)

  it("refuses malformed or fixed-identity changes without replacing the existing worksheet", async () => {
    for (const damage of ["malformed", "proposal_id", "source_case"] as const) {
      const value = await baselineFixture("one")
      const created = await authorProposalDraft(
        {
          projectRoot: value.root,
          alias: value.alias,
          caseId: value.failedCaseId,
        },
        baselineFailureSource,
      )
      if (created.draft_status !== "created") throw new Error("expected a newly created draft")
      const path = join(value.root, required(created.output_path))
      const original = await readFile(path, "utf8")
      const parsed = JSON.parse(original) as DraftTemplate
      const damaged =
        damage === "malformed"
          ? "{\n"
          : `${JSON.stringify(
              damage === "proposal_id"
                ? { ...parsed, proposal_id: `${parsed.proposal_id}-changed` }
                : {
                    ...parsed,
                    failure_summary: {
                      ...parsed.failure_summary,
                      baseline_failure: {
                        ...parsed.failure_summary.baseline_failure,
                        case_id: `${value.failedCaseId}-changed`,
                      },
                    },
                  },
            )}\n`
      await writeFile(path, damaged, { mode: 0o600 })

      await expect(
        authorProposalDraft(
          {
            projectRoot: value.root,
            alias: value.alias,
            caseId: value.failedCaseId,
          },
          baselineFailureSource,
        ),
      ).rejects.toBeDefined()
      expect(await readFile(path, "utf8")).toBe(damaged)
    }
  }, 60_000)

  it("refuses oversized and symlinked existing worksheets without replacement", async () => {
    const oversized = await baselineFixture("one")
    const created = await requiredCreatedDraft(oversized)
    const oversizedPath = join(oversized.root, created.output_path)
    await truncate(oversizedPath, 8 * 1_024 * 1_024 + 1)
    await expect(
      authorProposalDraft(
        {
          projectRoot: oversized.root,
          alias: oversized.alias,
          caseId: oversized.failedCaseId,
        },
        baselineFailureSource,
      ),
    ).rejects.toMatchObject({ code: "PROPOSAL_DRAFT_OUTPUT_INVALID" })
    expect((await lstat(oversizedPath)).size).toBe(8 * 1_024 * 1_024 + 1)

    const linked = await baselineFixture("one")
    const linkedDraft = await requiredCreatedDraft(linked)
    const linkedPath = join(linked.root, linkedDraft.output_path)
    const outside = join(linked.root, "outside-proposal.json")
    const canary = "outside-proposal-canary\n"
    await writeFile(outside, canary, { mode: 0o600 })
    await unlink(linkedPath)
    await symlink(outside, linkedPath)
    await expect(
      authorProposalDraft(
        {
          projectRoot: linked.root,
          alias: linked.alias,
          caseId: linked.failedCaseId,
        },
        baselineFailureSource,
      ),
    ).rejects.toMatchObject({ code: "PROPOSAL_DRAFT_OUTPUT_INVALID" })
    expect((await lstat(linkedPath)).isSymbolicLink()).toBe(true)
    expect(await readFile(outside, "utf8")).toBe(canary)
  }, 60_000)

  it("refuses current harness drift before publishing a worksheet", async () => {
    const value = await baselineFixture("one")
    await writeFile(
      join(value.root, "harness/tools/task-runner.mjs"),
      "export function runTask(){return 'changed after baseline'}\n",
    )

    await expect(
      authorProposalDraft(
        {
          projectRoot: value.root,
          alias: value.alias,
          caseId: value.failedCaseId,
        },
        baselineFailureSource,
      ),
    ).rejects.toMatchObject({ code: "PROPOSAL_DRAFT_SOURCE_INVALID" })
    expect(await proposalDraftFiles(value.root)).toEqual([])
  }, 30_000)

  it("preserves selector admission-limit errors instead of reclassifying the source", async () => {
    const value = await baselineFixture("one")
    const limit = new ProposalDraftError("PROPOSAL_DRAFT_LIMIT_EXCEEDED")
    let checks = 0

    await expect(
      selectRecordedBaselineFailureCases({
        projectRoot: value.root,
        alias: value.alias,
        admissionCheck() {
          checks += 1
          throw limit
        },
      }),
    ).rejects.toBe(limit)
    expect(checks).toBe(1)
    expect(await proposalDraftFiles(value.root)).toEqual([])
  }, 30_000)

  it("rejects malformed auto-index rosters and does not count scalar or endpoint rows as binary failures", async () => {
    const malformed = await baselineFixture("multiple")
    const originalBundle = VerifierEvidenceBundleSchema.parse(malformed.result.baseline_evidence)
    const first = required(originalBundle.outcomes[0])
    const second = required(originalBundle.outcomes[1])
    const malformedRosters = [
      [first, first],
      [{ ...first, case_id: "foreign-case" }, second],
      [first],
    ] as const
    for (const outcomes of malformedRosters) {
      await replaceBaselineBundle(malformed, outcomes)
      await expect(
        authorProposalDraft(
          { projectRoot: malformed.root, alias: malformed.alias },
          baselineFailureSource,
        ),
      ).rejects.toMatchObject({ code: "PROPOSAL_DRAFT_SOURCE_INVALID" })
      expect(await proposalDraftFiles(malformed.root)).toEqual([])
    }

    const nonBinary = await baselineFixture("one")
    const binaryBundle = VerifierEvidenceBundleSchema.parse(nonBinary.result.baseline_evidence)
    const failedIndex = binaryBundle.outcomes.findIndex(
      (outcome) => outcome.case_id === nonBinary.failedCaseId,
    )
    expect(failedIndex).toBeGreaterThanOrEqual(0)
    for (const outcome of [
      { kind: "scalar" as const, value: 0 },
      { kind: "unknown" as const, reason: "agent_endpoint" },
    ]) {
      const outcomes = binaryBundle.outcomes.map((row, index) =>
        index === failedIndex ? { ...row, outcome } : row,
      )
      await replaceBaselineBundle(nonBinary, outcomes)
      const result = await authorProposalDraft(
        {
          projectRoot: nonBinary.root,
          alias: nonBinary.alias,
        },
        baselineFailureSource,
      )
      expect(result).toMatchObject({
        draft_status: "no_recorded_binary_failure",
        output_path: null,
      })
      expect(await proposalDraftFiles(nonBinary.root)).toEqual([])
    }
  }, 60_000)

  it("keeps CLI no-write discovery states distinct from refusal", async () => {
    const value = await baselineFixture("multiple")
    const outcome = await createLocalCommandPort({})(
      commandRequest(value.root, ["draft", "--run", value.alias]),
    )
    expect(outcome).toMatchObject({
      status: "setup_incomplete",
      code: "COMMAND_COMPLETED",
      exit_code: 2,
      data: {
        schema: "goppi.proposal_draft_result.v1",
        draft_status: "case_choice_required",
        output_path: null,
        recorded_binary_false_case_ids: value.exploreCaseIds,
      },
    })
    const result = ProposalDraftResultSchema.parse(outcome.data)
    if (result.draft_status !== "case_choice_required")
      throw new Error("expected a case-choice result")
    const human = renderProposalOutcome(result, "setup_incomplete", 2)
    expect(human).toContain("goppi propose draft: case_choice_required")
    expect(human).toContain("Recorded binary-false cases (not yet artifact-verified)")
    expect(human).toContain("Choose one case; no draft was written.")
    expect(human).toContain(`Next: ${result.next_command}`)
    expect(human).not.toMatch(/verified eligible|\bapproved\b|approval granted/iu)
  }, 30_000)
})

type DraftTemplate = {
  schema: "goppi.proposal_import_spec.v2"
  proposal_id: string
  created_at: string
  failure_summary: {
    summary_id: string
    evidence_strength: string | null
    failure_code: string | null
    hypothesis: string | null
    baseline_failure: { run: string; case_id: string }
  }
  target: {
    component: string | null
    path: string | null
    evolve_block: { id: string | null; start_marker: string | null; end_marker: string | null }
    replacement: string | null
  }
  prediction: {
    benefit: string | null
    regressions: readonly unknown[] | null
  }
  rollout_budget: { max_runs: number | null; max_cost_usd: number | null }
  provider: { configuration_label: string | null }
}

async function baselineFixture(mode: "zero" | "one" | "multiple" | "partial") {
  const fixture = await createNativeAaFixture()
  roots.add(fixture.root)
  const exploreCaseIds = [...fixture.approved.partition.explore_case_ids]
  const failedCaseId = required(exploreCaseIds[0])
  const runner =
    mode === "zero"
      ? "return JSON.parse(instruction).answer"
      : mode === "one" || mode === "partial"
        ? `const task=JSON.parse(instruction);return task.answer===${JSON.stringify(`answer:${failedCaseId}`)}?"wrong":task.answer`
        : 'return "wrong"'
  await writeFile(
    join(fixture.root, "harness/tools/task-runner.mjs"),
    [
      "export function runTask(instruction){",
      "// GOPPI:EVOLVE:runner:START",
      runner,
      "// GOPPI:EVOLVE:runner:END",
      "}",
      "",
    ].join("\n"),
  )
  const alias = `proposal-draft-${mode}-${crypto.randomUUID()}`
  const preparation = await prepareBaselineDiscovery({
    projectRoot: fixture.root,
    alias,
    plan: {
      schema: "goppi.baseline_discovery_plan_authoring.v1",
      plan_id: `${alias}-plan`,
      approved_draft: fixture.authored.draft.content_digest,
      backend: "native",
      runner: fixture.plan.runner,
      verifier: fixture.plan.verifier,
      resources: fixture.plan.resources,
      rollout_budget: {
        max_fresh_runner_attempts: exploreCaseIds.length,
        max_reported_cost_usd: 0,
        reported_cost_is_not_provider_billing_cap: true,
      },
      retention_profile: "audit_private",
    },
  })
  let result = await executeBaselineDiscovery({
    projectRoot: fixture.root,
    alias,
    authorization: {
      schema: "goppi.baseline_execution_grant.v1",
      authorization_id: `${alias}-grant`,
      run_alias: alias,
      input_binding_digest: preparation.input_binding_digest,
      authorized_by: "proposal-draft-test-reviewer",
      authorized_at: "2026-10-11T00:00:00.000Z",
      expires_at: "2026-10-12T00:00:00.000Z",
      max_fresh_runner_attempts: exploreCaseIds.length,
      max_reported_cost_usd: 0,
      reported_cost_is_not_provider_billing_cap: true,
    },
    now: new Date("2026-10-11T01:00:00.000Z"),
  })
  if (mode === "partial") {
    const selectedReference = await failureObservationReference(
      fixture.root,
      result.observation_refs,
      failedCaseId,
    )
    const {
      content_digest: _contentDigest,
      authentication_tag: _authenticationTag,
      baseline_evidence: _baselineEvidence,
      ...completePayload
    } = result
    const key = await loadLocalIntegrityKey(fixture.root, { create: false })
    result = sealBaselineResult(
      {
        ...completePayload,
        status: "partial",
        terminal_reason: "partial",
        observed_cases: 1,
        observed_true: 0,
        observed_false: 1,
        missing: exploreCaseIds.length - 1,
        observation_refs: [selectedReference],
      },
      key,
    )
    await writeFile(
      join(fixture.root, `.goppi/baseline-discoveries/${alias}/result.json`),
      `${canonicalJson(result)}\n`,
      { mode: 0o600 },
    )
    expect(result.status).toBe("partial")
    expect(result.baseline_evidence).toBeUndefined()
  } else expect(result.status).toBe("complete")
  return { root: fixture.root, alias, exploreCaseIds, failedCaseId, result }
}

async function failureObservationReference(
  root: string,
  references: readonly Readonly<{ observation_id: string; manifest_digest: string }>[],
  failedCaseId: string,
) {
  for (const reference of references) {
    const manifest = await readBaselineObservationManifest(root, reference.observation_id)
    if (manifest?.identity.case_id === failedCaseId) return reference
  }
  throw new Error("completed fixture has no retained failure observation")
}

async function requiredCreatedDraft(value: Awaited<ReturnType<typeof baselineFixture>>) {
  const result = await authorProposalDraft(
    {
      projectRoot: value.root,
      alias: value.alias,
      caseId: value.failedCaseId,
    },
    baselineFailureSource,
  )
  if (result.draft_status !== "created") throw new Error("expected a newly created draft")
  return result
}

async function replaceBaselineBundle(
  value: Awaited<ReturnType<typeof baselineFixture>>,
  outcomes: readonly VerifierEvidenceBundle["outcomes"][number][],
) {
  const original = VerifierEvidenceBundleSchema.parse(value.result.baseline_evidence)
  const bundleWithoutDigest = { ...original, outcomes }
  const baselineEvidence = {
    ...bundleWithoutDigest,
    content_digest: calculateVerifierEvidenceDigest(bundleWithoutDigest),
  }
  const {
    content_digest: _contentDigest,
    authentication_tag: _authenticationTag,
    ...payload
  } = value.result
  const key = await loadLocalIntegrityKey(value.root, { create: false })
  const result = sealBaselineResult({ ...payload, baseline_evidence: baselineEvidence }, key)
  await writeFile(
    join(value.root, `.goppi/baseline-discoveries/${value.alias}/result.json`),
    `${canonicalJson(result)}\n`,
    { mode: 0o600 },
  )
}

async function proposalDraftFiles(root: string) {
  try {
    return (await readdir(join(root, ".goppi/authoring"))).filter((name) =>
      name.startsWith("proposal-draft-"),
    )
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return []
    throw cause
  }
}

function commandRequest(root: string, args: readonly string[]) {
  return {
    schema: "goppi.command_request.v1" as const,
    command: "propose" as const,
    args,
    format: "json" as const,
    host: { kind: "cli" as const, trusted: true, has_ui: false },
    system: { cwd: root, env: {}, node_version: process.version, platform: process.platform },
  }
}

function renderProposalOutcome(
  data: unknown,
  status: "success" | "setup_incomplete",
  exitCode: 0 | 2,
) {
  return renderApplicationCommand(
    sealApplicationCommandResult({
      schema: "goppi.command_result.v1",
      command: "propose",
      status,
      code: "COMMAND_COMPLETED",
      exit_code: exitCode,
      data,
      human_review: "required",
      merge_authorized: false,
      revert_authorized: false,
    }),
  )
}

function required<T>(value: T | null | undefined): T {
  if (value === undefined || value === null) throw new Error("required fixture value is missing")
  return value
}

/**
 * Each entry under `.goppi/authoring` with the SHA-256 of a file's bytes (null for a directory).
 * Drafting a curated evalset keeps its split salt under `.goppi/authoring/private/split-salts/`,
 * so a refused or read-only command must leave these paths and bytes as it found them rather
 * than leave no directory at all.
 */
async function authoringEntries(
  root: string,
): Promise<readonly (readonly [string, string | null])[]> {
  const base = join(root, ".goppi/authoring")
  let names: string[]
  try {
    names = (await readdir(base, { recursive: true })).sort()
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return []
    throw cause
  }
  return Promise.all(
    names.map(async (name) => {
      const path = join(base, name)
      if (!(await lstat(path)).isFile()) return [name, null] as const
      return [
        name,
        createHash("sha256")
          .update(await readFile(path))
          .digest("hex"),
      ] as const
    }),
  )
}
