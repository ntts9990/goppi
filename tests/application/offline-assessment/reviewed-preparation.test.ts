import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { loadLocalIntegrityKey } from "../../../src/application/live-execution/integrity-key.js"
import {
  calculateReviewedOperatorAnswerSetSpecDigest,
  readAssessmentPrivateCapture,
  sealReviewedOfflineAssessmentIntent,
} from "../../../src/application/offline-assessment/reviewed-contracts.js"
import {
  loadReviewedAssessmentReviewPacket,
  prepareReviewedOfflineAssessment,
  ReviewedPreparationDeclarationTemplateSchema,
  reviewPreparedOfflineAssessment,
} from "../../../src/application/offline-assessment/reviewed-preparation.js"
import { createOfflineAssessmentStore } from "../../../src/application/offline-assessment/store.js"
import { createCaseInventoryStore } from "../../../src/case-inventory/storage.js"

const roots = new Set<string>()
const assessmentId = "assessment-one"
const sourcePath = "answers/final.txt"
const resources = {
  workload_timeout_ms: 1_000,
  termination_grace_ms: 1_000 as const,
  stdout_bytes: 64 * 1024,
  stderr_bytes: 64 * 1024,
}
const producerClaim = { id: "operator-result", version: "v1" }

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("reviewed offline assessment preparation", () => {
  it("prepares one immutable pending worksheet and preserves exact newline and NUL bytes", async () => {
    const fixture = await projectWithSource("answer with newline\n\0tail")
    const first = await prepare(fixture.root)
    const retry = await prepare(fixture.root)

    expect(retry).toEqual(first)
    expect(first).toMatchObject({
      assessment_id: assessmentId,
      inventory_id: "inventory-one",
      declaration_template_path: `.goppi/authoring/offline-assessment-declaration-${assessmentId}.json`,
      ready_for_assessment: false,
      assessment_started: false,
    })
    const worksheet = await readFile(join(fixture.root, first.worksheet_path), "utf8")
    expect(worksheet).toContain('"status":"pending_human_review"')
    expect(worksheet).not.toContain("answer with newline")
    expect(worksheet).not.toContain("private expected material")
    expect(worksheet).not.toContain("reviewed verifier source")

    const key = await loadLocalIntegrityKey(fixture.root, { create: false })
    const store = assessmentStore(fixture.root, key)
    const authored = await createCaseInventoryStore({
      projectRoot: fixture.root,
      key,
      budget: budget(),
    }).readInventory("inventory-one")
    expect(authored.inventory).toMatchObject({
      inventory_id: "inventory-one",
      private_closure_tag: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
      cases: [{ case_id: "case-one", family: "reviewed-fixture", source_group: null }],
    })
    expect(authored.inventory).not.toHaveProperty("private_closure_digest")
    expect(authored.inventory.private_closure_tag).not.toBe(authored.private_closure.content_digest)
    expect(JSON.stringify(authored.inventory)).not.toContain(
      authored.private_closure.content_digest,
    )
    expect(JSON.stringify(authored.inventory)).not.toContain(
      authored.private_closure.cases[0]?.private_material_digest,
    )
    await expectPathMissing(
      fixture.root,
      ".goppi/case-inventory/by-id/inventory-one/inventory.json",
    )
    const capture = await store.readPrivateCapture()
    expect(capture).toBeDefined()
    expect(readAssessmentPrivateCapture(capture, key).decoded_string).toBe(
      "answer with newline\n\0tail",
    )
    await expectPathMissing(fixture.root, store.paths.inputBinding)
    await expectPathMissing(fixture.root, store.paths.reviewedSpec)
    await expectPathMissing(fixture.root, store.paths.intent)
    await expectPathMissing(fixture.root, store.paths.lease)
    await expectPathMissing(fixture.root, ".goppi/cache/workspaces-v2")
  })

  it("creates an unapproved declaration template and derives one explicit private review packet", async () => {
    const fixture = await projectWithSource("private selected answer\n\0exact")
    const prepared = await prepare(fixture.root)
    const template = ReviewedPreparationDeclarationTemplateSchema.parse(
      JSON.parse(await readFile(join(fixture.root, prepared.declaration_template_path), "utf8")),
    )

    expect(template).toMatchObject({
      schema: "goppi.reviewed_assessment_declaration.v1",
      assessment_id: assessmentId,
      worksheet_path: prepared.worksheet_path,
      reviewer_id: null,
      reviewed_at: null,
      approved: false,
      instructions_and_private_material_reviewed: false,
      controls_reviewed: false,
      verifier_source_reviewed: false,
      source_claims_reviewed: false,
      source_and_mapping_reviewed: false,
      resources_reviewed: false,
      producer_claim_reviewed: false,
      verifier_reference_reviewed: false,
      control_references_reviewed: false,
      trusted_local_verifier_filesystem_and_network_access_acknowledged: false,
      subject_answer_seen_before_decision: null,
      external_exposure: null,
    })
    expect(template.worksheet_digest).toMatch(/^sha256:[a-f0-9]{64}$/u)

    const packet = await loadReviewedAssessmentReviewPacket({
      projectRoot: fixture.root,
      assessmentId,
    })
    expect(packet).toMatchObject({
      schema: "goppi.reviewed_assessment_review_packet.v1",
      privacy: "private_human_review_only",
      assessment_id: assessmentId,
      worksheet: {
        path: prepared.worksheet_path,
        content_digest: template.worksheet_digest,
      },
      case: {
        case_id: "case-one",
        instruction: "Return the reviewed answer.",
        private_material: "private expected material\n",
        source: { kind: "synthetic", reference: "fixture/case-one" },
        controls: [
          {
            control_id: "correct-one",
            assistant_output: "known correct\n",
            assistant_output_utf8_base64: Buffer.from("known correct\n").toString("base64"),
            expected_binary: true,
          },
          {
            control_id: "wrong-one",
            assistant_output: "known wrong\n",
            assistant_output_utf8_base64: Buffer.from("known wrong\n").toString("base64"),
            expected_binary: false,
          },
        ],
      },
      verifier: { verifier_body: "reviewed verifier source\n", outcome: "binary" },
      selected_final_answer: {
        source_path: sourcePath,
        text: "private selected answer\n\0exact",
      },
      resources,
      producer_claim: producerClaim,
    })
    expect(packet.selected_final_answer.raw_bytes_base64).toBe(
      Buffer.from("private selected answer\n\0exact").toString("base64"),
    )
    const key = await loadLocalIntegrityKey(fixture.root, { create: false })
    const store = assessmentStore(fixture.root, key)
    await expectPathMissing(fixture.root, store.paths.inputBinding)
    await expectPathMissing(fixture.root, store.paths.reviewedSpec)

    const worksheetPath = join(fixture.root, prepared.worksheet_path)
    const worksheet = JSON.parse(await readFile(worksheetPath, "utf8")) as Record<string, unknown>
    await writeFile(worksheetPath, `${JSON.stringify({ ...worksheet, status: "tampered" })}\n`, {
      mode: 0o600,
    })
    await expect(
      loadReviewedAssessmentReviewPacket({ projectRoot: fixture.root, assessmentId }),
    ).rejects.toMatchObject({ code: "REVIEWED_PREPARATION_WORKSHEET_INVALID" })
  })

  it("publishes one composed human review without starting assessment work", async () => {
    const fixture = await projectWithSource("exact reviewed answer\n")
    await prepare(fixture.root)

    const first = await reviewPreparedOfflineAssessment({
      projectRoot: fixture.root,
      assessmentId,
      declaration: await declaration(fixture.root),
    })
    const retry = await reviewPreparedOfflineAssessment({
      projectRoot: fixture.root,
      assessmentId,
      declaration: await declaration(fixture.root),
    })

    expect(retry).toMatchObject({
      assessment_id: first.assessment_id,
      inventory_review_digest: first.inventory_review_digest,
      input_binding_digest: first.input_binding_digest,
      reviewed_spec_digest: first.reviewed_spec_digest,
      case_review: { ...first.case_review, reused: true },
    })
    expect(first).toMatchObject({
      assessment_id: assessmentId,
      ready_for_assessment: true,
      assessment_started: false,
    })
    const key = await loadLocalIntegrityKey(fixture.root, { create: false })
    const inventory = await createCaseInventoryStore({
      projectRoot: fixture.root,
      key,
      budget: budget(),
    }).readReviewedInventory("inventory-one")
    const store = assessmentStore(fixture.root, key)
    const binding = await store.readInputBinding()
    const record = await store.readReviewedSpec()
    expect(inventory.review).toMatchObject({
      reviewer_id: "reviewer-one",
      decision: "approved",
      private_closure_tag: inventory.inventory.private_closure_tag,
      control_references: [{ case_id: "case-one", control_ids: ["correct-one", "wrong-one"] }],
      exposure: { subject_answer_seen_before_decision: true, external_exposure: "unknown" },
    })
    expect(inventory.review).not.toHaveProperty("verifier_identity_digest")
    expect(JSON.stringify(inventory.review)).not.toContain(
      inventory.private_closure.cases[0]?.controls[0].output_digest,
    )
    expect(binding).toMatchObject({
      review: {
        reviewer_id: "reviewer-one",
        source_and_mapping_reviewed: true,
      },
    })
    expect(record).toMatchObject({
      reviewer_id: "reviewer-one",
      spec: {
        case_source: { review_receipt_tag: inventory.review.authentication_tag },
        input_binding_digest: binding?.content_digest,
        producer_claim: producerClaim,
        resources,
      },
    })
    await expect(prepare(fixture.root)).rejects.toMatchObject({
      code: "REVIEWED_PREPARATION_ALREADY_REVIEWED",
    })
    await expectPathMissing(fixture.root, store.paths.intent)
    await expectPathMissing(fixture.root, store.paths.lease)
    await expectPathMissing(fixture.root, ".goppi/cache/workspaces-v2")
  })

  it("refuses preparation and review after authenticated intent publication", async () => {
    const fixture = await projectWithSource("started assessment\n")
    await prepare(fixture.root)
    await reviewPreparedOfflineAssessment({
      projectRoot: fixture.root,
      assessmentId,
      declaration: await declaration(fixture.root),
    })
    await publishIntent(fixture.root)

    await expect(prepare(fixture.root)).rejects.toMatchObject({
      code: "REVIEWED_PREPARATION_ADVANCED_STATE",
    })
    await expect(
      reviewPreparedOfflineAssessment({
        projectRoot: fixture.root,
        assessmentId,
        declaration: await declaration(fixture.root),
      }),
    ).rejects.toMatchObject({ code: "REVIEWED_PREPARATION_ADVANCED_STATE" })
  })

  it("preflights a conflicting worksheet before publishing a new inventory identity", async () => {
    const fixture = await projectWithSource("one assessment identity\n")
    await prepare(fixture.root)

    await expect(
      prepare(
        fixture.root,
        caseSpec({ inventoryId: "inventory-two", cases: [oneCase("case-two", "two")] }),
      ),
    ).rejects.toMatchObject({ code: "REVIEWED_PREPARATION_IMMUTABLE_CONFLICT" })
    await expectPathMissing(fixture.root, ".goppi/case-inventory/by-id/inventory-two")
  })

  it("recovers an authenticated capture-before-worksheet crash prefix", async () => {
    const fixture = await projectWithSource("recover old prefix\n")
    const first = await prepare(fixture.root)
    await rm(join(fixture.root, first.worksheet_path))

    await expect(prepare(fixture.root)).resolves.toEqual(first)
    await expect(readFile(join(fixture.root, first.worksheet_path), "utf8")).resolves.toContain(
      '"status":"pending_human_review"',
    )
  })

  it("atomically claims one assessment identity before concurrent inventory publication", async () => {
    const fixture = await projectWithSource("concurrent identity\n")
    const beforeWorksheetClaim = twoPartyBarrier()
    const one = prepare(fixture.root, caseSpec(), { beforeWorksheetClaim })
    const two = prepare(
      fixture.root,
      caseSpec({ inventoryId: "inventory-two", cases: [oneCase("case-two", "two")] }),
      { beforeWorksheetClaim },
    )

    const settled = await Promise.allSettled([one, two])
    const winner = settled.find(
      (result): result is PromiseFulfilledResult<Awaited<typeof one>> =>
        result.status === "fulfilled",
    )
    const loser = settled.find((result) => result.status === "rejected")
    expect(winner).toBeDefined()
    expect(loser).toMatchObject({
      status: "rejected",
      reason: { code: "REVIEWED_PREPARATION_IMMUTABLE_CONFLICT" },
    })
    const loserInventory =
      winner?.value.inventory_id === "inventory-one" ? "inventory-two" : "inventory-one"
    await expectPathMissing(fixture.root, `.goppi/case-inventory/by-id/${loserInventory}`)
  })

  it("refuses source drift before publishing review, binding, or reviewed spec", async () => {
    const fixture = await projectWithSource("first source\n")
    await prepare(fixture.root)
    await writePrivateSource(fixture.root, "changed source\n")

    await expect(
      reviewPreparedOfflineAssessment({
        projectRoot: fixture.root,
        assessmentId,
        declaration: await declaration(fixture.root),
      }),
    ).rejects.toThrow("REVIEWED_PREPARATION_SOURCE_DRIFT")
    await expect(prepare(fixture.root)).rejects.toMatchObject({
      code: "REVIEWED_PREPARATION_IMMUTABLE_CONFLICT",
    })
    await expectNoReviewPublications(fixture.root)
  })

  it("does not treat an incomplete declaration as approval", async () => {
    const fixture = await projectWithSource("pending review\n")
    await prepare(fixture.root)

    await expect(
      reviewPreparedOfflineAssessment({
        projectRoot: fixture.root,
        assessmentId,
        declaration: await declaration(fixture.root, { resources_reviewed: false }),
      }),
    ).rejects.toBeDefined()
    await expectNoReviewPublications(fixture.root)
  })

  it("requires explicit case review for a case without an existing authenticated review", async () => {
    const fixture = await projectWithSource("new case review\n")
    await prepare(fixture.root)

    await expect(
      reviewPreparedOfflineAssessment({
        projectRoot: fixture.root,
        assessmentId,
        declaration: await declaration(fixture.root, { controls_reviewed: false }),
      }),
    ).rejects.toMatchObject({ code: "REVIEWED_PREPARATION_CASE_REVIEW_REQUIRED" })
    await expectNoReviewPublications(fixture.root)
  })

  it("rejects a direct-service retrospective declaration that denies seeing the selected answer", async () => {
    const fixture = await projectWithSource("retrospective answer\n")
    await prepare(fixture.root)

    await expect(
      reviewPreparedOfflineAssessment({
        projectRoot: fixture.root,
        assessmentId,
        declaration: await declaration(fixture.root, {
          subject_answer_seen_before_decision: false,
        }),
      }),
    ).rejects.toBeDefined()
    await expectNoReviewPublications(fixture.root)
  })

  it("binds an approved declaration to the current authenticated worksheet", async () => {
    const fixture = await projectWithSource("worksheet binding\n")
    await prepare(fixture.root)
    const approved = await declaration(fixture.root, {
      worksheet_digest: `sha256:${"0".repeat(64)}`,
    })

    await expect(
      reviewPreparedOfflineAssessment({
        projectRoot: fixture.root,
        assessmentId,
        declaration: approved,
      }),
    ).rejects.toMatchObject({ code: "REVIEWED_PREPARATION_BINDING_MISMATCH" })
    await expectNoReviewPublications(fixture.root)
  })

  it("refuses a missing or tampered capture before publication", async () => {
    const missing = await projectWithSource("missing capture\n")
    await prepare(missing.root)
    const missingKey = await loadLocalIntegrityKey(missing.root, { create: false })
    const missingStore = assessmentStore(missing.root, missingKey)
    await rm(join(missing.root, missingStore.paths.privateCapture))
    await expect(
      reviewPreparedOfflineAssessment({
        projectRoot: missing.root,
        assessmentId,
        declaration: await declaration(missing.root),
      }),
    ).rejects.toThrow("REVIEWED_PREPARATION_CAPTURE_MISSING")
    await expectNoReviewPublications(missing.root)

    const tampered = await projectWithSource("tampered capture\n")
    await prepare(tampered.root)
    const tamperedKey = await loadLocalIntegrityKey(tampered.root, { create: false })
    const tamperedStore = assessmentStore(tampered.root, tamperedKey)
    const capturePath = join(tampered.root, tamperedStore.paths.privateCapture)
    const raw = JSON.parse(await readFile(capturePath, "utf8")) as Record<string, unknown>
    await writeFile(
      capturePath,
      `${JSON.stringify({ ...raw, raw_sha256: `sha256:${"0".repeat(64)}` })}\n`,
      {
        mode: 0o600,
      },
    )
    await expect(
      reviewPreparedOfflineAssessment({
        projectRoot: tampered.root,
        assessmentId,
        declaration: await declaration(tampered.root),
      }),
    ).rejects.toMatchObject({ code: "AUTHENTICATED_ARTIFACT_INVALID" })
    await expectNoReviewPublications(tampered.root)
  })

  it("refuses a stale conflicting human review and preserves the approved records", async () => {
    const fixture = await projectWithSource("review once\n")
    await prepare(fixture.root)
    const accepted = await reviewPreparedOfflineAssessment({
      projectRoot: fixture.root,
      assessmentId,
      declaration: await declaration(fixture.root),
    })

    await expect(
      reviewPreparedOfflineAssessment({
        projectRoot: fixture.root,
        assessmentId,
        declaration: await declaration(fixture.root, {
          reviewed_at: "2026-11-03T01:00:00.000Z",
        }),
      }),
    ).rejects.toMatchObject({ code: "IMMUTABLE_CONFLICT" })
    const key = await loadLocalIntegrityKey(fixture.root, { create: false })
    await expect(assessmentStore(fixture.root, key).readReviewedSpec()).resolves.toMatchObject({
      content_digest: accepted.reviewed_spec_digest,
      reviewed_at: "2026-11-03T00:00:00.000Z",
    })
  })

  it("reuses one authenticated case review while recording a distinct second answer review", async () => {
    const fixture = await projectWithSource("first answer\n")
    await prepare(fixture.root)
    const first = await reviewPreparedOfflineAssessment({
      projectRoot: fixture.root,
      assessmentId,
      declaration: await declaration(fixture.root),
    })
    expect(first.case_review).toMatchObject({ reused: false, reviewer_id: "reviewer-one" })

    const secondId = "assessment-two"
    const secondAnswerPath = "answers/second.txt"
    await writeFile(join(fixture.root, secondAnswerPath), "second answer\n", { mode: 0o600 })
    const prepared = await prepareReviewedOfflineAssessment({
      projectRoot: fixture.root,
      assessmentId: secondId,
      caseSpec: caseSpec(),
      finalAnswerPath: secondAnswerPath,
      resources,
      producerClaim,
    })
    const packet = await loadReviewedAssessmentReviewPacket({
      projectRoot: fixture.root,
      assessmentId: secondId,
    })
    expect(packet.existing_case_review).toMatchObject({
      reviewer_id: "reviewer-one",
      decided_at: "2026-11-03T00:00:00.000Z",
      identity_authenticated: false,
    })
    const worksheet = JSON.parse(
      await readFile(join(fixture.root, prepared.worksheet_path), "utf8"),
    ) as { content_digest: string }
    const second = await reviewPreparedOfflineAssessment({
      projectRoot: fixture.root,
      assessmentId: secondId,
      declaration: {
        ...(await declaration(fixture.root)),
        assessment_id: secondId,
        worksheet_path: prepared.worksheet_path,
        worksheet_digest: worksheet.content_digest,
        reviewer_id: "reviewer-two",
        reviewed_at: "2026-11-03T02:00:00.000Z",
        external_exposure: "known",
        instructions_and_private_material_reviewed: false,
        controls_reviewed: false,
        verifier_source_reviewed: false,
        source_claims_reviewed: false,
      },
    })
    expect(second.case_review).toMatchObject({
      reused: true,
      reviewer_id: "reviewer-one",
      decided_at: "2026-11-03T00:00:00.000Z",
    })
    const key = await loadLocalIntegrityKey(fixture.root, { create: false })
    await expect(assessmentStore(fixture.root, key).readReviewedSpec()).resolves.toMatchObject({
      content_digest: first.reviewed_spec_digest,
    })
    const secondStore = createOfflineAssessmentStore({
      projectRoot: fixture.root,
      assessmentId: secondId,
      key,
      budget: budget(),
    })
    await expect(secondStore.readReviewedSpec()).resolves.toMatchObject({
      reviewer_id: "reviewer-two",
      reviewed_at: "2026-11-03T02:00:00.000Z",
      review_exposure: {
        subject_answer_seen_before_decision: true,
        external_exposure: "known",
      },
      review_scope: {
        instructions_and_private_material_reviewed: false,
        controls_reviewed: false,
        verifier_source_reviewed: false,
        source_claims_reviewed: false,
      },
    })
  })

  it("keeps the immutable case review while completing a distinct answer review after a crash", async () => {
    const fixture = await projectWithSource("partial review\n")
    const prepared = await prepare(fixture.root)
    const first = await declaration(fixture.root)
    const templatePath = join(fixture.root, prepared.declaration_template_path)
    await writeFile(templatePath, `${JSON.stringify(first)}\n`, { mode: 0o600 })

    await expect(
      reviewPreparedOfflineAssessment({
        projectRoot: fixture.root,
        assessmentId,
        declaration: first,
        testHooks: {
          afterInventoryReview: () => {
            throw new Error("simulated review crash")
          },
        },
      }),
    ).rejects.toThrow("simulated review crash")

    const modified = { ...first, reviewed_at: "2026-11-03T02:00:00.000Z" }
    await writeFile(templatePath, `${JSON.stringify(modified)}\n`, { mode: 0o600 })
    const completed = await reviewPreparedOfflineAssessment({
      projectRoot: fixture.root,
      assessmentId,
      declaration: modified,
    })
    expect(completed.case_review).toMatchObject({
      reused: true,
      reviewer_id: first.reviewer_id,
      decided_at: first.reviewed_at,
    })
    const key = await loadLocalIntegrityKey(fixture.root, { create: false })
    const store = assessmentStore(fixture.root, key)
    await expect(store.readReviewedSpec()).resolves.toMatchObject({
      reviewer_id: modified.reviewer_id,
      reviewed_at: modified.reviewed_at,
    })
  })

  it.each([
    ["more than one case", caseSpec({ cases: [oneCase(), secondCase()] })],
    ["a scalar verifier", caseSpec({ outcome: "scalar" })],
  ])("rejects %s before preparation artifacts are published", async (_label, invalidSpec) => {
    const fixture = await projectWithSource("not published\n")

    await expect(prepare(fixture.root, invalidSpec)).rejects.toBeDefined()
    await expectPathMissing(fixture.root, ".goppi/case-inventory/by-id/inventory-one")
    await expectPathMissing(fixture.root, `.goppi/offline-assessments/${assessmentId}`)
    await expectPathMissing(fixture.root, ".goppi/local-integrity/key.json")
    await expectPathMissing(
      fixture.root,
      `.goppi/authoring/offline-assessment-review-${assessmentId}.json`,
    )
  })
})

async function prepare(
  root: string,
  caseSpecInput: unknown = caseSpec(),
  testHooks?: Readonly<{ beforeWorksheetClaim?: () => void | Promise<void> }>,
) {
  return prepareReviewedOfflineAssessment({
    projectRoot: root,
    assessmentId,
    caseSpec: caseSpecInput,
    finalAnswerPath: sourcePath,
    resources,
    producerClaim,
    ...(testHooks === undefined ? {} : { testHooks }),
  })
}

function twoPartyBarrier() {
  let arrivals = 0
  let release: (() => void) | undefined
  const open = new Promise<void>((resolve) => {
    release = resolve
  })
  return async () => {
    arrivals += 1
    if (arrivals === 2) release?.()
    await open
  }
}

async function declaration(root: string, overrides: Record<string, unknown> = {}) {
  const template = JSON.parse(
    await readFile(
      join(root, `.goppi/authoring/offline-assessment-declaration-${assessmentId}.json`),
      "utf8",
    ),
  ) as Record<string, unknown>
  return {
    ...template,
    reviewer_id: "reviewer-one",
    reviewed_at: "2026-11-03T00:00:00.000Z",
    approved: true,
    instructions_and_private_material_reviewed: true,
    controls_reviewed: true,
    verifier_source_reviewed: true,
    source_claims_reviewed: true,
    source_and_mapping_reviewed: true,
    resources_reviewed: true,
    producer_claim_reviewed: true,
    verifier_reference_reviewed: true,
    control_references_reviewed: true,
    trusted_local_verifier_filesystem_and_network_access_acknowledged: true,
    subject_answer_seen_before_decision: true,
    external_exposure: "unknown",
    ...overrides,
  }
}

function caseSpec(
  overrides: { inventoryId?: string; outcome?: "binary" | "scalar"; cases?: unknown[] } = {},
) {
  return {
    schema: "goppi.case_inventory_authoring_spec.v1",
    inventory_id: overrides.inventoryId ?? "inventory-one",
    created_at: "2026-11-03T00:00:00.000Z",
    classification: "synthetic_fixture",
    verifier: {
      verifier_id: "reviewed-verifier",
      outcome: overrides.outcome ?? "binary",
      protocol: "json_stdio_assessment_v1",
      verifier_body: "reviewed verifier source\n",
    },
    cases: overrides.cases ?? [oneCase()],
  }
}

function oneCase(caseId = "case-one", suffix = "one") {
  return {
    case_id: caseId,
    family: "reviewed-fixture",
    source_group: null,
    source: { kind: "synthetic", reference: `fixture/${caseId}` },
    instruction: "Return the reviewed answer.",
    private_material: "private expected material\n",
    controls: [
      {
        control_id: `correct-${suffix}`,
        assistant_output: "known correct\n",
        expected_binary: true,
      },
      {
        control_id: `wrong-${suffix}`,
        assistant_output: "known wrong\n",
        expected_binary: false,
      },
    ],
  }
}

function secondCase() {
  return oneCase("case-two", "two")
}

async function publishIntent(root: string) {
  const key = await loadLocalIntegrityKey(root, { create: false })
  const store = assessmentStore(root, key)
  const binding = await store.readInputBinding()
  const record = await store.readReviewedSpec()
  if (binding === undefined || record === undefined) throw new Error("reviewed preparation missing")
  const digest = (character: string) => `sha256:${character.repeat(64)}`
  const fingerprint = `hmac-sha256:${"a".repeat(64)}`
  const slot = (
    slotKind: "control" | "subject",
    slotId: string,
    expectedBinary: boolean | null,
    identity: string,
  ) => ({
    slot_kind: slotKind,
    slot_id: slotId,
    case_id: record.spec.subject.case_id,
    submission_kind: "answer" as const,
    submission_fingerprint: fingerprint,
    expected_binary: expectedBinary,
    attempt_id: identity.repeat(64),
    request_digest: digest(identity),
  })
  await store.writeReviewedIntent(
    sealReviewedOfflineAssessmentIntent(
      {
        schema: "goppi.reviewed_answer_assessment_intent.v1",
        assessment_id: assessmentId,
        spec_digest: calculateReviewedOperatorAnswerSetSpecDigest(record.spec),
        input_binding_digest: binding.content_digest,
        case_source: record.spec.case_source,
        producer_claim: record.spec.producer_claim,
        verifier: {
          ...record.spec.verifier,
          workspace_source_digest: digest("1"),
          graph_digest: digest("2"),
          materialization_binding_digest: digest("3"),
          data_identity_digest: digest("4"),
          executable_digest: digest("5"),
          runtime_digest_set: digest("6"),
        },
        resources: record.spec.resources,
        slots: [
          slot("control", record.spec.control_ids[0], true, "1"),
          slot("control", record.spec.control_ids[1], false, "2"),
          slot("subject", record.spec.subject.case_id, null, "3"),
        ],
      },
      key,
    ),
  )
  await store.assertLayout()
}

async function projectWithSource(content: string) {
  const root = await mkdtemp(join(tmpdir(), "goppi-reviewed-preparation-"))
  roots.add(root)
  await writePrivateSource(root, content)
  return { root }
}

async function writePrivateSource(root: string, content: string) {
  await mkdir(join(root, "answers"), { recursive: true, mode: 0o700 })
  await chmod(join(root, "answers"), 0o700)
  await writeFile(join(root, sourcePath), content, { mode: 0o600 })
  await chmod(join(root, sourcePath), 0o600)
}

function assessmentStore(root: string, key: Uint8Array) {
  return createOfflineAssessmentStore({
    projectRoot: root,
    assessmentId,
    key,
    budget: budget(),
  })
}

function budget() {
  return { remainingBytes: 64 * 1024 * 1024 }
}

async function expectNoReviewPublications(root: string) {
  const key = await loadLocalIntegrityKey(root, { create: false })
  const store = assessmentStore(root, key)
  await expectPathMissing(root, store.paths.inputBinding)
  await expectPathMissing(root, store.paths.reviewedSpec)
  await expectPathMissing(root, store.paths.intent)
  await expectPathMissing(root, store.paths.lease)
  await expect(
    createCaseInventoryStore({ projectRoot: root, key, budget: budget() }).readReviewedInventory(
      "inventory-one",
    ),
  ).rejects.toMatchObject({ code: "CASE_INVENTORY_REVIEW_MISSING" })
}

async function expectPathMissing(root: string, relativePath: string) {
  await expect(access(join(root, relativePath))).rejects.toMatchObject({ code: "ENOENT" })
}
