import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  truncate,
  unlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"
import { exportBaselineDiscoveryV2 } from "../../../src/application/baseline-discovery/export-v2.js"
import {
  baselineOutcomeMap,
  baselineRunnerContext,
  loadAuthenticatedBaselineFailureProjection,
  parseBaselineObservationOutcome,
  parseSelectedBaselineOutcome,
  validateBaselineExchangeReceiptV2,
  validateSelectedBaselineFailureFact,
} from "../../../src/application/baseline-discovery/projection.js"
import { createBaselineCaseExchangeScope } from "../../../src/application/baseline-discovery/scope.js"
import {
  executeBaselineDiscovery,
  loadAuthenticatedBaselineDiscoveryControlSource,
  prepareBaselineDiscovery,
} from "../../../src/application/baseline-discovery/service.js"
import { sealApplicationCommandResult } from "../../../src/application/command-contracts.js"
import { renderApplicationCommand } from "../../../src/application/command-presentation.js"
import { baselineFailureSource } from "../../../src/application/live-execution/baseline-failure-source-binding.js"
import { createLocalCommandPort } from "../../../src/application/live-execution/command.js"
import { initLocalExample } from "../../../src/application/live-execution/example.js"
import { inventoryHarness } from "../../../src/application/live-execution/harness-snapshot.js"
import {
  AnyLocalProposalImportSpecSchema,
  calculateBaselineFailureEvidenceDigest,
  importLocalProposal,
  LocalProposalImportSpecSchema,
  LocalProposalImportSpecV2Schema,
} from "../../../src/application/live-execution/proposal-import.js"
import {
  readBaselineObservationEvidence,
  readBaselineObservationManifest,
} from "../../../src/application/observations/store.js"
import { VerifierEvidenceBundleSchema } from "../../../src/binding/types.js"
import { calculateLengthPrefixedSha256 } from "../../../src/content-addressing/length-prefixed-sha256.js"
import {
  ProjectArtifactTooLargeError,
  ProjectReadBudgetExceededError,
} from "../../../src/project/artifacts.js"
import { generateEvolveBlockEdit } from "../../../src/proposals/diff.js"
import { calculateHarnessFileDigest } from "../../../src/proposals/digests.js"
import { createNativeAaFixture } from "../local-aa/native-fixtures.js"

const roots = new Set<string>()
afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("local proposal import", () => {
  it("derives the proposal from current harness bytes and private evidence", async () => {
    const root = await createExampleRoot()
    const paths = (await initLocalExample(root, { scenario: "better" })).paths
    const spec = LocalProposalImportSpecSchema.parse(
      JSON.parse(await readFile(join(root, paths.proposal_import), "utf8")),
    )
    const inventory = await inventoryHarness(root, "harness")
    const target = required(
      inventory.files.find((file) => file.path === "harness/tools/task-runner.mjs"),
    )
    const expectedEdit = generateEvolveBlockEdit({
      path: spec.target.path,
      content: target.content,
      startMarker: spec.target.evolve_block.start_marker,
      endMarker: spec.target.evolve_block.end_marker,
      replacement: spec.target.replacement,
    })

    const result = await importLocalProposal(root, spec, baselineFailureSource)

    expect(result.kind).toBe("proposal")
    if (result.kind !== "proposal") return
    expect(result.artifact.target.before_digest).toBe(calculateHarnessFileDigest(target.content))
    expect(result.artifact.target.after_digest).toBe(
      calculateHarnessFileDigest(expectedEdit.afterContent),
    )
    expect(result.artifact.manifest.parent).toEqual({
      harness_version: inventory.harness_version,
      manifest: inventory.manifest,
    })
    expect(result.artifact.provider.identity.kind).toBe("imported")
    expect(result.artifact.content_digest).toBe(
      "sha256:a2fa033933dd2e01ee314f7d157f33e88cc8dd0ebc06574e03f9c384637ac15c",
    )
    expect(result.artifact.manifest.content_digest).toBe(
      "sha256:333f999379a2df1bfce9d39bb4ae456f7308313aec0f6fca06b5d9ee2533286f",
    )
    expect(result.artifact.manifest.evidence_refs).toEqual([
      {
        kind: "evidence",
        digest: "sha256:414786c1d071e58e0726e99717fc974efc19e8258f79e5a3a12d07e153b440b6",
      },
    ])
    expect(result.artifact.authority).toEqual({
      human_review: "required",
      apply_authorized: false,
      merge_authorized: false,
    })
    expect(await readFile(result.diffPath, "utf8")).toBe(result.artifact.unified_diff)
    expect(
      JSON.parse(await readFile(result.artifactPath, "utf8")) as { content_digest: string },
    ).toMatchObject({ content_digest: result.artifact.content_digest })
    expect(await readFile(join(root, paths.task_runner), "utf8")).toBe(target.content)
  })

  it("binds the imported provider label and actual local evidence bytes", async () => {
    const baseline = await importFixture()
    const changedLabel = await importFixture((spec) => {
      spec.provider.configuration_label = "different-import-configuration"
    })
    const changedEvidence = await importFixture(undefined, async (root, path) => {
      await writeFile(
        join(root, path),
        JSON.stringify({
          schema: "goppi.synthetic_hypothesis_fixture.v1",
          scenario: "better",
          classification: "synthetic_conformance",
          statement: "Different predeclared synthetic evidence; no execution or approval claim.",
        }),
        "utf8",
      )
    })

    expect(changedLabel.provider.identity).not.toEqual(baseline.provider.identity)
    expect(changedLabel.content_digest).not.toBe(baseline.content_digest)
    expect(changedEvidence.manifest.evidence_refs).not.toEqual(baseline.manifest.evidence_refs)
    expect(changedEvidence.content_digest).not.toBe(baseline.content_digest)
  })

  it("reads evidence sequentially in declared order within per-file and aggregate bounds", async () => {
    const root = await createExampleRoot()
    const paths = (await initLocalExample(root, { scenario: "better" })).paths
    const spec = LocalProposalImportSpecSchema.parse(
      JSON.parse(await readFile(join(root, paths.proposal_import), "utf8")),
    )
    const firstPath = ".goppi/c81-evidence-first.bin"
    const secondPath = ".goppi/c81-evidence-second.bin"
    const finalBytePath = ".goppi/c81-evidence-final-byte.bin"
    const oversizedPath = ".goppi/c81-evidence-oversized.bin"
    const maxEvidenceBytes = 32 * 1024 * 1024
    await Promise.all([
      writeSizedPrivateEvidence(root, firstPath, maxEvidenceBytes),
      writeSizedPrivateEvidence(root, secondPath, maxEvidenceBytes),
      writeSizedPrivateEvidence(root, finalBytePath, 1),
      writeSizedPrivateEvidence(root, oversizedPath, maxEvidenceBytes + 1),
    ])
    const exactReferences = [
      { kind: "decision" as const, path: firstPath },
      { kind: "trace" as const, path: secondPath },
    ]
    const exact = await importLocalProposal(
      root,
      {
        ...spec,
        proposal_id: "c81-exact-evidence-budget",
        failure_summary: { ...spec.failure_summary, evidence_refs: exactReferences },
      },
      baselineFailureSource,
    )
    expect(exact.kind).toBe("proposal")
    if (exact.kind !== "proposal") throw new Error("exact-boundary proposal was declined")
    expect(exact.artifact.manifest.evidence_refs).toEqual(
      exactReferences.map((reference) => ({
        kind: reference.kind,
        digest: calculateLengthPrefixedSha256([
          "goppi:local-proposal-evidence:v1",
          reference.kind,
          reference.path,
          "\0".repeat(maxEvidenceBytes),
        ]),
      })),
    )

    const proposalsBeforeAggregateRefusal = await readdir(join(root, ".goppi/proposals"))
    await expect(
      importLocalProposal(
        root,
        {
          ...spec,
          proposal_id: "c81-over-aggregate-evidence-budget",
          failure_summary: {
            ...spec.failure_summary,
            evidence_refs: [...exactReferences, { kind: "evidence" as const, path: finalBytePath }],
          },
        },
        baselineFailureSource,
      ),
    ).rejects.toBeInstanceOf(ProjectReadBudgetExceededError)
    expect(await readdir(join(root, ".goppi/proposals"))).toEqual(proposalsBeforeAggregateRefusal)

    const proposalsBeforeFileRefusal = await readdir(join(root, ".goppi/proposals"))
    await expect(
      importLocalProposal(
        root,
        {
          ...spec,
          proposal_id: "c81-over-evidence-file-limit",
          failure_summary: {
            ...spec.failure_summary,
            evidence_refs: [{ kind: "evidence" as const, path: oversizedPath }],
          },
        },
        baselineFailureSource,
      ),
    ).rejects.toBeInstanceOf(ProjectArtifactTooLargeError)
    expect(await readdir(join(root, ".goppi/proposals"))).toEqual(proposalsBeforeFileRefusal)
  }, 60_000)

  it("rejects user-authored digests, missing targets, and unsafe evidence paths", async () => {
    const root = await createExampleRoot()
    const paths = (await initLocalExample(root, { scenario: "better" })).paths
    const spec = JSON.parse(await readFile(join(root, paths.proposal_import), "utf8"))

    expect(
      LocalProposalImportSpecSchema.safeParse({
        ...spec,
        content_digest: `sha256:${"a".repeat(64)}`,
      }).success,
    ).toBe(false)
    await expect(
      importLocalProposal(
        root,
        {
          ...spec,
          target: { ...spec.target, path: "harness/tools/missing.mjs" },
          failure_summary: {
            ...spec.failure_summary,
            evidence_refs: [{ kind: "evidence", path: ".goppi/missing-evidence.json" }],
          },
        },
        baselineFailureSource,
      ),
    ).rejects.toMatchObject({ code: "TARGET_NOT_IN_HARNESS" })
    await expect(
      importLocalProposal(
        root,
        {
          ...spec,
          failure_summary: {
            ...spec.failure_summary,
            evidence_refs: [{ kind: "evidence", path: "harness/tools/task-runner.mjs" }],
          },
        },
        baselineFailureSource,
      ),
    ).rejects.toBeDefined()
  })

  it("imports an authenticated binary-false explore case without exposing stored evidence", async () => {
    const value = await baselineFailureFixture()
    const spec = proposalV2(value.alias, value.caseId)
    expect(value.caseId).not.toMatch(/^explore:/u)
    const manifest = await readBaselineObservationManifest(
      value.fixture.root,
      value.failure.observation_id,
    )
    if (manifest === undefined) throw new Error("missing selected manifest")
    await unlink(
      join(
        value.fixture.root,
        ".goppi/observations/private/objects/sha256",
        `${manifest.artifacts.answer.content_digest.slice(7)}.json`,
      ),
    )

    expect(LocalProposalImportSpecV2Schema.parse(spec)).toEqual(spec)
    expect(AnyLocalProposalImportSpecSchema.parse(spec)).toEqual(spec)
    const result = await importLocalProposal(value.fixture.root, spec, baselineFailureSource)

    expect(result.kind).toBe("proposal")
    if (result.kind !== "proposal") return
    expect(result.artifact.schema).toBe("goppi.review_proposal.v1")
    expect(result.artifact.authority).toEqual({
      human_review: "required",
      apply_authorized: false,
      merge_authorized: false,
    })
    expect(result.artifact.manifest.evidence_refs).toEqual([
      { kind: "evidence", digest: calculateBaselineFailureEvidenceDigest(value.failure) },
    ])
    const serialized = JSON.stringify(result.artifact)
    expect(serialized).not.toContain(value.failure.observation_id)
    expect(serialized).not.toContain(value.failure.observation_manifest_digest)
    expect(serialized).not.toContain("AA_PRIVATE_VERIFIER_CANARY")
    expect(serialized).not.toContain(".goppi/")

    const specPath = ".goppi/c4-proposal-spec.json"
    await writeFile(join(value.fixture.root, specPath), JSON.stringify(spec), { mode: 0o600 })
    const outcome = await createLocalCommandPort({})(
      commandRequest(value.fixture.root, ["import", "--spec", specPath]),
    )
    expect(outcome).toMatchObject({
      status: "success",
      data: {
        action: "proposal_import",
        alias: spec.proposal_id,
        proposal_digest: result.artifact.content_digest,
        next_command: `goppi config plan draft --proposal ${result.artifact.content_digest} --run '${value.alias}' --case '${value.caseId}' --repeats REVIEWED_REPEAT_COUNT --human`,
      },
    })
    expect(JSON.stringify(outcome)).not.toMatch(
      /observation_id|observation_manifest_digest|AA_PRIVATE_VERIFIER_CANARY|\.goppi\/observations/u,
    )
    const exportParent = await createExampleRoot()
    await expect(
      exportBaselineDiscoveryV2({
        projectRoot: value.fixture.root,
        alias: value.alias,
        outputRoot: join(exportParent, "exchange"),
      }),
    ).rejects.toThrow("BASELINE_EXCHANGE_SOURCE_INVALID")
  }, 30_000)

  it("keeps v2 strict and binds every recorded failure identity into the evidence digest", async () => {
    const value = await baselineFailureFixture()
    const mixed = proposalV2(value.alias, value.caseId)
    expect(
      LocalProposalImportSpecV2Schema.safeParse({
        ...mixed,
        failure_summary: { ...mixed.failure_summary, evidence_refs: [] },
      }).success,
    ).toBe(false)
    expect(LocalProposalImportSpecSchema.safeParse(mixed).success).toBe(false)

    const original = calculateBaselineFailureEvidenceDigest(value.failure)
    const digest = `sha256:${"f".repeat(64)}`
    const mutations = [
      { source_result_digest: digest },
      { run_id: digest },
      { preparation_digest: digest },
      { evalset_digest: digest },
      { split_policy_digest: digest },
      { assignment_digest: digest },
      { harness_version: digest },
      {
        harness_manifest: { ...value.failure.harness_manifest, memory: digest },
      },
      { snapshot_source_digest: digest },
      { case_id: `${value.failure.case_id}-changed` },
      { verifier_id: `${value.failure.verifier_id}-changed` },
      { verifier_digest: digest },
      { observation_id: digest },
      { observation_manifest_digest: digest },
      { receipt_artifact_digest: digest },
      { verifier_result_artifact_digest: digest },
      { outcome: "binary_true" },
    ]
    for (const mutation of mutations)
      expect(
        calculateBaselineFailureEvidenceDigest({ ...value.failure, ...mutation } as never),
      ).not.toBe(original)
  }, 30_000)

  it("requires the persisted binary-false fact and both bound successful receipts", async () => {
    const value = await baselineFailureFixture()
    const fact = await selectedFactFixture(value)
    expect(() => validateSelectedBaselineFailureFact(fact)).not.toThrow()
    expect(() => parseSelectedBaselineOutcome({ outcome: fact.artifactOutcome })).toThrow(
      "BASELINE_EXCHANGE_SOURCE_INVALID",
    )
    const digest = `sha256:${"f".repeat(64)}`
    const mutations = [
      { artifactOutcome: undefined },
      { artifactOutcome: { ...fact.artifactOutcome, outcome: { kind: "binary", value: true } } },
      { artifactOutcome: { ...fact.artifactOutcome, outcome: { kind: "scalar", value: 0 } } },
      {
        artifactOutcome: {
          ...fact.artifactOutcome,
          outcome: { kind: "unknown", reason: "agent_answer", detail: "no_answer" },
        },
      },
      { bundleOutcome: undefined },
      {
        bundleOutcome: { ...fact.bundleOutcome, trace_digest: digest },
      },
      { receipt: { ...fact.receipt, verifier: undefined } },
      {
        receipt: {
          ...fact.receipt,
          runner: { ...fact.receipt.runner, executable_digest: digest },
        },
      },
      {
        receipt: {
          ...fact.receipt,
          runner: { ...fact.receipt.runner, snapshot_digest: digest },
        },
      },
      {
        receipt: {
          ...fact.receipt,
          runner: { ...fact.receipt.runner, profile_identity_digest: digest },
        },
      },
      {
        receipt: {
          ...fact.receipt,
          runner: { ...fact.receipt.runner, output_available: false },
        },
      },
      {
        receipt: {
          ...fact.receipt,
          runner: {
            ...fact.receipt.runner,
            termination_reason: "timeout",
            exit_code: null,
          },
        },
      },
      {
        receipt: {
          ...fact.receipt,
          verifier: { ...fact.receipt.verifier, profile_identity_digest: digest },
        },
      },
      {
        receipt: {
          ...fact.receipt,
          verifier: { ...fact.receipt.verifier, executable_digest: digest },
        },
      },
      {
        receipt: {
          ...fact.receipt,
          verifier: { ...fact.receipt.verifier, snapshot_digest: digest },
        },
      },
      {
        receipt: {
          ...fact.receipt,
          verifier: { ...fact.receipt.verifier, output_available: false },
        },
      },
      {
        receipt: {
          ...fact.receipt,
          verifier: {
            ...fact.receipt.verifier,
            termination_reason: "timeout",
            exit_code: null,
          },
        },
      },
    ]
    for (const mutation of mutations)
      expect(() => validateSelectedBaselineFailureFact({ ...fact, ...mutation } as never)).toThrow(
        "BASELINE_EXCHANGE_SOURCE_INVALID",
      )
  }, 30_000)

  it("refuses wrong selectors, stale harnesses and invalid inventories before proposal publication", async () => {
    const value = await baselineFailureFixture()
    const root = value.fixture.root
    const proposalDirectory = join(root, ".goppi/proposals")
    const proposalsBefore = await readdir(proposalDirectory)
    await expect(
      importLocalProposal(root, proposalV2("wrong-run", value.caseId), baselineFailureSource),
    ).rejects.toMatchObject({ code: "BASELINE_FAILURE_INVALID" })
    await expect(
      importLocalProposal(root, proposalV2(value.alias, "unknown-case"), baselineFailureSource),
    ).rejects.toMatchObject({ code: "BASELINE_FAILURE_INVALID" })
    const confirmCase = value.fixture.approved.partition.confirm_case_ids[0]
    if (confirmCase === undefined) throw new Error("fixture has no confirm case")
    await expect(
      importLocalProposal(root, proposalV2(value.alias, confirmCase), baselineFailureSource),
    ).rejects.toMatchObject({ code: "BASELINE_FAILURE_INVALID" })
    const invalidSpecPath = ".goppi/c4-invalid-proposal-spec.json"
    await writeFile(
      join(root, invalidSpecPath),
      JSON.stringify(proposalV2(value.alias, "unknown-case")),
      { mode: 0o600 },
    )
    const refused = await createLocalCommandPort({})(
      commandRequest(root, ["import", "--spec", invalidSpecPath]),
    )
    expect(refused).toMatchObject({
      status: "refused",
      data: { failure_code: "BASELINE_FAILURE_INVALID" },
    })
    expect(JSON.stringify(refused)).not.toMatch(
      /observation_id|verifier_result|AA_PRIVATE_VERIFIER_CANARY|\.goppi\/observations/u,
    )
    await expect(
      importLocalProposal(
        root,
        {
          ...proposalV2(value.alias, value.caseId),
          target: {
            ...proposalV2(value.alias, value.caseId).target,
            path: "harness/tools/missing.mjs",
          },
        },
        baselineFailureSource,
      ),
    ).rejects.toMatchObject({ code: "TARGET_NOT_IN_HARNESS" })
    expect(await readdir(proposalDirectory)).toEqual(proposalsBefore)

    await writeFile(join(root, "harness/tools/task-runner.mjs"), "export const changed=true\n")
    await expect(
      importLocalProposal(root, proposalV2(value.alias, value.caseId), baselineFailureSource),
    ).rejects.toMatchObject({ code: "BASELINE_FAILURE_INVALID" })
    await rm(join(root, "harness"), { recursive: true, force: true })
    await expect(
      importLocalProposal(root, proposalV2(value.alias, value.caseId), baselineFailureSource),
    ).rejects.toMatchObject({ code: "BASELINE_FAILURE_INVALID" })
    expect(await readdir(proposalDirectory)).toEqual(proposalsBefore)
  }, 30_000)

  it("names the spec fields that mention protected evaluation material without repeating them", async () => {
    const value = await baselineFailureFixture()
    const root = value.fixture.root
    const proposalDirectory = join(root, ".goppi/proposals")
    const proposalsBefore = await readdir(proposalDirectory)
    const valid = proposalV2(value.alias, value.caseId)
    // Each refused field carries its own canary beside the refused word, so no excerpt of a
    // field's text, before or after that word, can reach either output unnoticed.
    const canary = (field: string) => `zq${field}canary`
    const risk = `Other explore cases may depend on this runner; the ${canary("risk")} confirm ${canary("risk")} case is not visible to this proposal.`
    const specPath = ".goppi/c4-sensitive-proposal-spec.json"
    await writeFile(
      join(root, specPath),
      JSON.stringify({
        ...valid,
        prediction: {
          ...valid.prediction,
          regressions: [{ risk, case_ids: [`explore:${value.caseId}`] }],
        },
      }),
      { mode: 0o600 },
    )

    const refused = await createLocalCommandPort({})(
      commandRequest(root, ["import", "--spec", specPath]),
    )

    expect(refused).toMatchObject({
      status: "refused",
      code: "COMMAND_FAILED",
      exit_code: 3,
      data: {
        failure_code: "SENSITIVE_CONTENT",
        invalid_fields: ["prediction.regressions[0].risk"],
      },
    })
    const remediation = String(Reflect.get(Object(refused.data), "remediation"))
    expect(remediation).not.toContain("Inspect the referenced local artifact")
    expect(remediation).toContain("evaluation-set paths")
    expect(remediation).toContain("listed fields")
    const human = humanView(refused)
    expect(human).toContain("Invalid fields: prediction.regressions[0].risk")
    expect(human).toContain(`Remediation: ${remediation}`)
    for (const output of [JSON.stringify(refused), human]) {
      expect(output).not.toContain(canary("risk"))
      expect(output).not.toContain("not visible to this proposal")
    }
    expect(await readdir(proposalDirectory)).toEqual(proposalsBefore)

    const caseCanaries = Array.from({ length: 8 }, (_, index) => canary(`case${index}`))
    await writeFile(
      join(root, specPath),
      JSON.stringify({
        ...valid,
        failure_summary: {
          ...valid.failure_summary,
          hypothesis: `The ${canary("hypothesis")} held-out ${canary("hypothesis")} cases share the failing runner branch.`,
        },
        target: {
          ...valid.target,
          replacement: `return JSON.parse(instruction).${canary("replacement")}.solution.${canary("replacement")}`,
        },
        prediction: {
          benefit: `Keep the ${canary("benefit")} confirm ${canary("benefit")} split unseen.`,
          regressions: [
            {
              risk: "Other explore cases may depend on this runner.",
              case_ids: caseCanaries.map((label) => `explore:${label}-confirm-${label}`),
            },
          ],
        },
      }),
      { mode: 0o600 },
    )
    const renamed = await createLocalCommandPort({})(
      commandRequest(root, ["import", "--spec", specPath]),
    )
    expect(renamed).toMatchObject({
      status: "refused",
      code: "COMMAND_FAILED",
      exit_code: 3,
      data: {
        failure_code: "SENSITIVE_CONTENT",
        invalid_fields: [
          "failure_summary.hypothesis",
          "target.replacement",
          "prediction.benefit",
          ...Array.from(
            { length: 5 },
            (_, index) => `prediction.regressions[0].case_ids[${index}]`,
          ),
        ],
      },
    })
    for (const output of [JSON.stringify(renamed), humanView(renamed)])
      for (const planted of [
        canary("hypothesis"),
        canary("replacement"),
        canary("benefit"),
        ...caseCanaries,
      ])
        expect(output).not.toContain(planted)
    expect(await readdir(proposalDirectory)).toEqual(proposalsBefore)
  }, 30_000)

  it("names a target path that holds protected evaluation material", async () => {
    const root = await createExampleRoot()
    const paths = (await initLocalExample(root, { scenario: "better" })).paths
    const targetPath = "harness/tools/solution/task-runner.mjs"
    await mkdir(join(root, "harness/tools/solution"))
    await writeFile(join(root, targetPath), await readFile(join(root, paths.task_runner), "utf8"))
    const spec = JSON.parse(await readFile(join(root, paths.proposal_import), "utf8"))
    await writeFile(
      join(root, paths.proposal_import),
      JSON.stringify({ ...spec, target: { ...spec.target, path: targetPath } }),
    )

    const refused = await createLocalCommandPort({})(
      commandRequest(root, ["import", "--spec", paths.proposal_import]),
    )

    expect(refused).toMatchObject({
      status: "refused",
      code: "COMMAND_FAILED",
      exit_code: 3,
      data: { failure_code: "SENSITIVE_CONTENT", invalid_fields: ["target.path"] },
    })
    for (const output of [JSON.stringify(refused), humanView(refused)])
      expect(output).not.toContain(targetPath)
  })
})

function humanView(outcome: Awaited<ReturnType<ReturnType<typeof createLocalCommandPort>>>) {
  return renderApplicationCommand(
    sealApplicationCommandResult({
      schema: "goppi.command_result.v1",
      command: "propose",
      ...outcome,
      human_review: "required",
      merge_authorized: false,
      revert_authorized: false,
    }),
  )
}

async function importFixture(
  mutateSpec?: (spec: MutableProposalSpec) => void,
  mutateEvidence?: (root: string, path: string) => Promise<void>,
) {
  const root = await createExampleRoot()
  const paths = (await initLocalExample(root, { scenario: "better" })).paths
  const spec = JSON.parse(
    await readFile(join(root, paths.proposal_import), "utf8"),
  ) as MutableProposalSpec
  mutateSpec?.(spec)
  await mutateEvidence?.(root, paths.synthetic_evidence)
  const result = await importLocalProposal(root, spec, baselineFailureSource)
  if (result.kind !== "proposal") throw new Error("proposal fixture unexpectedly declined")
  return result.artifact
}

async function createExampleRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "goppi-local-proposal-"))
  roots.add(root)
  return root
}

async function writeSizedPrivateEvidence(root: string, path: string, bytes: number): Promise<void> {
  const target = join(root, path)
  await writeFile(target, "", { mode: 0o600 })
  await truncate(target, bytes)
}

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("required fixture value is missing")
  return value
}

type MutableProposalSpec = {
  provider: { configuration_label: string }
}

async function baselineFailureFixture() {
  const fixture = await createNativeAaFixture()
  roots.add(fixture.root)
  await writeFile(
    join(fixture.root, "harness/tools/task-runner.mjs"),
    [
      "export function runTask(instruction){",
      "// GOPPI:EVOLVE:runner:START",
      'return "recorded-baseline-failure"',
      "// GOPPI:EVOLVE:runner:END",
      "}",
      "",
    ].join("\n"),
  )
  const alias = `proposal-baseline-${crypto.randomUUID()}`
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
        max_fresh_runner_attempts: fixture.approved.partition.explore_case_ids.length,
        max_reported_cost_usd: 0,
        reported_cost_is_not_provider_billing_cap: true,
      },
      retention_profile: "audit_private",
    },
  })
  const result = await executeBaselineDiscovery({
    projectRoot: fixture.root,
    alias,
    authorization: {
      schema: "goppi.baseline_execution_grant.v1",
      authorization_id: `${alias}-grant`,
      run_alias: alias,
      input_binding_digest: preparation.input_binding_digest,
      authorized_by: "proposal-test-reviewer",
      authorized_at: "2026-10-11T00:00:00.000Z",
      expires_at: "2026-10-12T00:00:00.000Z",
      max_fresh_runner_attempts: preparation.approved.explore_case_ids.length,
      max_reported_cost_usd: 0,
      reported_cost_is_not_provider_billing_cap: true,
    },
    now: new Date("2026-10-11T01:00:00.000Z"),
  })
  const bundle = VerifierEvidenceBundleSchema.parse(result.baseline_evidence)
  const failed = bundle.outcomes.find(
    (outcome) => outcome.outcome.kind === "binary" && !outcome.outcome.value,
  )
  if (failed === undefined) throw new Error("baseline fixture has no observed binary failure")
  const failure = await loadAuthenticatedBaselineFailureProjection({
    projectRoot: fixture.root,
    alias,
    caseId: failed.case_id,
  })
  return { fixture, alias, caseId: failed.case_id, failure }
}

function proposalV2(run: string, caseId: string) {
  return {
    schema: "goppi.proposal_import_spec.v2" as const,
    proposal_id: `baseline-proposal-${crypto.randomUUID()}`,
    created_at: "2026-10-12T00:00:00.000Z",
    failure_summary: {
      summary_id: "authenticated-baseline-failure",
      evidence_strength: "strong" as const,
      failure_code: "binary_task_failure",
      hypothesis: "The current deterministic runner returns a value that the verifier rejects.",
      baseline_failure: { run, case_id: caseId },
    },
    target: {
      component: "tool_implementations" as const,
      path: "harness/tools/task-runner.mjs",
      evolve_block: {
        id: "runner",
        start_marker: "// GOPPI:EVOLVE:runner:START",
        end_marker: "// GOPPI:EVOLVE:runner:END",
      },
      replacement: "return JSON.parse(instruction).answer",
    },
    prediction: {
      benefit: "The selected explore case should return the expected deterministic value.",
      regressions: [
        {
          risk: "Other explore cases may depend on the current runner behavior.",
          case_ids: [`explore:${caseId}`],
        },
      ],
    },
    rollout_budget: { max_runs: 1, max_cost_usd: 0 },
    provider: { configuration_label: "authenticated-baseline-import" },
  }
}

async function selectedFactFixture(value: Awaited<ReturnType<typeof baselineFailureFixture>>) {
  const source = await loadAuthenticatedBaselineDiscoveryControlSource({
    projectRoot: value.fixture.root,
    alias: value.alias,
  })
  const scope = await createBaselineCaseExchangeScope(value.fixture.root, source.preparation)
  const scopeCase = scope.cases.find((item) => item.case_id === value.caseId)
  if (scopeCase === undefined) throw new Error("missing selected scope case")
  let selected: NonNullable<Awaited<ReturnType<typeof readBaselineObservationEvidence>>> | undefined
  for (const reference of source.result.observation_refs) {
    const manifest = await readBaselineObservationManifest(
      value.fixture.root,
      reference.observation_id,
    )
    if (manifest?.identity.case_id === value.caseId) {
      selected = await readBaselineObservationEvidence(value.fixture.root, reference.observation_id)
      break
    }
  }
  if (selected === undefined) throw new Error("missing selected observation")
  const runner = baselineRunnerContext(source)
  const receipt = validateBaselineExchangeReceiptV2(selected.artifacts.receipt, runner.profile)
  const artifactOutcome = parseBaselineObservationOutcome(selected.artifacts.verifier_result)
  const bundleOutcome = baselineOutcomeMap(source.result.baseline_evidence).get(value.caseId)
  return {
    source,
    scopeCase,
    splitPolicyDigest: scope.approved.split_policy_digest,
    manifest: selected.manifest,
    receipt,
    artifactOutcome,
    bundleOutcome,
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
