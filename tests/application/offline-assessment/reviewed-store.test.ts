import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { loadLocalIntegrityKey } from "../../../src/application/live-execution/integrity-key.js"
import {
  calculateReviewedOperatorAnswerSetSpecDigest,
  createAssessmentInputBinding,
  createAssessmentPrivateCapture,
  createReviewedAnswerSetRecord,
  createReviewedOfflineAssessmentPublicView,
  sealReviewedOfflineAssessmentIntent,
  sealReviewedOfflineAssessmentResult,
} from "../../../src/application/offline-assessment/reviewed-contracts.js"
import { createOfflineAssessmentStore } from "../../../src/application/offline-assessment/store.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import { materializeLegacyOfflineAssessmentFixture } from "./legacy-fixture-helper.js"

const KEY = Uint8Array.from({ length: 32 }, (_, index) => index)
const WRONG_KEY = new Uint8Array(32).fill(9)
const ASSESSMENT_ID = "reviewed-assessment"
const digest = (value: string) => `sha256:${value.repeat(64)}`
const fingerprint = `hmac-sha256:${"a".repeat(64)}`
const roots = new Set<string>()

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("reviewed offline assessment store", () => {
  it("round-trips the authenticated reviewed preparation, intent, and result", async () => {
    const fixture = await reviewedFixture()
    const store = assessmentStore(fixture.root)

    expect(store.paths).toMatchObject({
      privateCapture: `.goppi/offline-assessments/${ASSESSMENT_ID}/private-capture.json`,
      inputBinding: `.goppi/offline-assessments/${ASSESSMENT_ID}/input-binding.json`,
      reviewedSpec: `.goppi/offline-assessments/${ASSESSMENT_ID}/reviewed-spec.json`,
    })
    await store.writePrivateCapture(fixture.capture)
    await expect(store.assertLayout()).resolves.toBeUndefined()
    await store.writeInputBinding(fixture.binding)
    await expect(store.assertLayout()).resolves.toBeUndefined()
    await store.writeReviewedSpec(fixture.record)
    await expect(store.assertLayout()).resolves.toBeUndefined()
    await store.writeReviewedIntent(fixture.intent)
    await store.writeReviewedResult(fixture.result)

    await expect(store.assertLayout()).resolves.toBeUndefined()
    await expect(store.readPrivateCapture()).resolves.toEqual(fixture.capture)
    await expect(store.readInputBinding()).resolves.toEqual(fixture.binding)
    await expect(store.readReviewedSpec()).resolves.toEqual(fixture.record)
    await expect(store.readReviewedIntent()).resolves.toEqual(fixture.intent)
    await expect(store.readAnyIntent()).resolves.toEqual(fixture.intent)
    await expect(store.readReviewedResult()).resolves.toEqual(fixture.result)
    await expect(store.readAnyResult()).resolves.toEqual(fixture.result)
  })

  it("persists and reloads a contract-valid maximum-size private capture", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-reviewed-store-max-capture-"))
    roots.add(root)
    const capture = createAssessmentPrivateCapture(
      { assessment_id: ASSESSMENT_ID, raw_bytes: new Uint8Array(1024 * 1024).fill(0x78) },
      KEY,
    )

    await assessmentStore(root).writePrivateCapture(capture)
    const reloaded = await assessmentStore(root).readPrivateCapture()

    expect(reloaded).toEqual(capture)
    expect(reloaded?.source_byte_length).toBe(1024 * 1024)
  })

  it("rejects tampering, a wrong key, and immutable replacement", async () => {
    const fixture = await reviewedFixture()
    const store = assessmentStore(fixture.root)
    await store.writePrivateCapture(fixture.capture)

    await expect(
      store.writePrivateCapture(
        createAssessmentPrivateCapture(
          { assessment_id: ASSESSMENT_ID, raw_bytes: new TextEncoder().encode("replacement") },
          KEY,
        ),
      ),
    ).rejects.toMatchObject({ code: "IMMUTABLE_CONFLICT" })
    await expect(
      assessmentStore(fixture.root, WRONG_KEY).readPrivateCapture(),
    ).rejects.toMatchObject({ code: "AUTHENTICATED_ARTIFACT_INVALID" })

    const path = join(fixture.root, store.paths.privateCapture)
    const raw = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>
    await writeFile(path, `${canonicalJson({ ...raw, raw_sha256: digest("0") })}\n`, {
      mode: 0o600,
    })
    await expect(store.readPrivateCapture()).rejects.toMatchObject({
      code: "AUTHENTICATED_ARTIFACT_INVALID",
    })
  })

  it("accepts only a reviewed preparation prefix before intent and requires it at v2 intent", async () => {
    const fixture = await reviewedFixture()
    const store = assessmentStore(fixture.root)
    await store.writeInputBinding(fixture.binding)
    await expect(store.assertLayout()).rejects.toMatchObject({
      code: "OFFLINE_ASSESSMENT_ARTIFACT_INVALID",
    })

    const missing = await reviewedFixture()
    const missingStore = assessmentStore(missing.root)
    await missingStore.writePrivateCapture(missing.capture)
    await missingStore.writeReviewedIntent(missing.intent)
    await expect(missingStore.assertLayout()).rejects.toMatchObject({
      code: "OFFLINE_ASSESSMENT_ARTIFACT_INVALID",
    })

    const unknown = await reviewedFixture()
    const unknownStore = assessmentStore(unknown.root)
    await unknownStore.writePrivateCapture(unknown.capture)
    await writeFile(join(unknown.root, unknownStore.paths.root, "unknown.json"), "{}\n", {
      mode: 0o600,
    })
    await expect(unknownStore.assertLayout()).rejects.toMatchObject({
      code: "OFFLINE_ASSESSMENT_ARTIFACT_INVALID",
    })
  })

  it("atomically admits only one distinct assessment at the 64-ID boundary", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-reviewed-store-capacity-"))
    roots.add(root)
    const store = (assessmentId: string) =>
      createOfflineAssessmentStore({
        projectRoot: root,
        assessmentId,
        key: KEY,
        budget: { remainingBytes: 16 * 1024 * 1024 },
      })

    for (let index = 0; index < 63; index += 1)
      await store(`existing-${String(index).padStart(3, "0")}`).claimAdmission()

    const outcomes = await Promise.allSettled([
      store("capacity-a").claimAdmission(),
      store("capacity-b").claimAdmission(),
    ])
    expect(outcomes.filter(({ status }) => status === "fulfilled")).toHaveLength(1)
    expect(outcomes.find(({ status }) => status === "rejected")).toMatchObject({
      status: "rejected",
      reason: { code: "OFFLINE_ASSESSMENT_ADMISSION_CAPACITY" },
    })
    await expect(store("existing-000").claimAdmission()).resolves.toBeUndefined()
    expect(await readdir(join(root, ".goppi/offline-assessments/.admissions"))).toHaveLength(64)
  }, 30_000)

  it("dispatches v1 and v2 strictly by schema without fallback or mixed layouts", async () => {
    const legacyRoot = await materializeLegacyOfflineAssessmentFixture()
    roots.add(legacyRoot)
    const legacyKey = await loadLocalIntegrityKey(legacyRoot, { create: false })
    const legacyStore = createOfflineAssessmentStore({
      projectRoot: legacyRoot,
      assessmentId: "legacy-v1-terminal",
      key: legacyKey,
      budget: { remainingBytes: 16 * 1024 * 1024 },
    })
    const legacyIntent = await legacyStore.readIntent()
    const legacyResult = await legacyStore.readResult()
    expect(legacyIntent?.schema).toBe("goppi.offline_answer_assessment_intent.v1")
    expect(legacyResult?.schema).toBe("goppi.offline_answer_assessment_result.v1")
    await expect(legacyStore.readAnyIntent()).resolves.toEqual(legacyIntent)
    await expect(legacyStore.readAnyResult()).resolves.toEqual(legacyResult)
    await expect(legacyStore.readReviewedIntent()).rejects.toMatchObject({
      code: "AUTHENTICATED_ARTIFACT_INVALID",
    })
    await expect(legacyStore.assertLayout()).resolves.toBeUndefined()

    const reviewed = await reviewedFixture(legacyRoot, legacyKey)
    const reviewedStore = assessmentStore(reviewed.root, legacyKey)
    await reviewedStore.writePrivateCapture(reviewed.capture)
    await reviewedStore.writeInputBinding(reviewed.binding)
    await reviewedStore.writeReviewedSpec(reviewed.record)
    await reviewedStore.writeReviewedIntent(reviewed.intent)
    await expect(reviewedStore.readIntent()).rejects.toMatchObject({
      code: "AUTHENTICATED_ARTIFACT_INVALID",
    })
    await writeFile(
      join(reviewed.root, reviewedStore.paths.result),
      await readFile(join(legacyRoot, legacyStore.paths.result)),
      { mode: 0o600 },
    )
    await expect(reviewedStore.assertLayout()).rejects.toMatchObject({
      code: "OFFLINE_ASSESSMENT_ARTIFACT_INVALID",
    })
  })
})

async function reviewedFixture(root?: string, key: Uint8Array = KEY) {
  const projectRoot = root ?? (await mkdtemp(join(tmpdir(), "goppi-reviewed-store-")))
  if (root === undefined) roots.add(projectRoot)
  const capture = createAssessmentPrivateCapture(
    { assessment_id: ASSESSMENT_ID, raw_bytes: new TextEncoder().encode("exact answer\n") },
    key,
  )
  const binding = createAssessmentInputBinding(
    {
      assessment_id: ASSESSMENT_ID,
      case_id: "case-one",
      private_capture: capture,
      reviewer_id: "reviewer-one",
      reviewed_at: "2026-11-03T00:00:00.000Z",
    },
    key,
  )
  const spec = reviewedSpec(binding.content_digest, binding.source.decoded_string_identity)
  const record = createReviewedAnswerSetRecord(
    {
      schema: "goppi.reviewed_answer_set_record.v1",
      spec,
      reviewer_id: "reviewer-one",
      reviewed_at: "2026-11-03T00:00:00.000Z",
      review_scope: {
        instructions_and_private_material_reviewed: true,
        controls_reviewed: true,
        verifier_source_reviewed: true,
        source_claims_reviewed: true,
        resources_reviewed: true,
        producer_claim_reviewed: true,
        case_source_and_input_mapping_reviewed: true,
        verifier_reference_reviewed: true,
        control_references_reviewed: true,
        trusted_local_verifier_filesystem_and_network_access_acknowledged: true,
      },
      review_exposure: {
        subject_answer_seen_before_decision: true,
        external_exposure: "unknown",
      },
    },
    key,
  )
  const intent = sealReviewedOfflineAssessmentIntent(
    reviewedIntent(binding.content_digest, calculateReviewedOperatorAnswerSetSpecDigest(spec)),
    key,
  )
  const view = createReviewedOfflineAssessmentPublicView(reviewedPublicView())
  const result = sealReviewedOfflineAssessmentResult(
    {
      schema: "goppi.reviewed_answer_assessment_result.v1",
      assessment_id: ASSESSMENT_ID,
      intent_digest: intent.content_digest,
      lease_digest: digest("b"),
      row_digests: [digest("c"), digest("d"), digest("e")],
      public_view: view,
    },
    key,
  )
  return { root: projectRoot, capture, binding, record, intent, result }
}

function assessmentStore(root: string, key: Uint8Array = KEY) {
  return createOfflineAssessmentStore({
    projectRoot: root,
    assessmentId: ASSESSMENT_ID,
    key,
    budget: { remainingBytes: 16 * 1024 * 1024 },
  })
}

const caseSource = {
  kind: "reviewed_inventory" as const,
  inventory_id: "inventory-one",
  inventory_digest: digest("1"),
  private_closure_tag: digest("2"),
  review_receipt_tag: digest("3"),
}
const resources = {
  workload_timeout_ms: 1_000,
  termination_grace_ms: 1_000 as const,
  stdout_bytes: 1024,
  stderr_bytes: 1024,
}
const producerClaim = { id: "operator-claim", version: "v2" }
const verifier = {
  verifier_id: "reviewed-binary-verifier",
  verifier_identity_digest: digest("4"),
  source_digest: digest("5"),
  profile_identity_digest: digest("6"),
  protocol: "json_stdio_assessment_v1" as const,
}

function reviewedSpec(bindingDigest: string, decodedIdentity: string) {
  return {
    schema: "goppi.reviewed_answer_set.v1" as const,
    assessment_id: ASSESSMENT_ID,
    case_source: caseSource,
    input_binding_digest: bindingDigest,
    verifier,
    resources,
    producer_claim: producerClaim,
    subject: {
      case_id: "case-one",
      mapping_index: 0 as const,
      decoded_string_identity: decodedIdentity,
    },
    control_ids: ["control-correct", "control-wrong"] as const,
  }
}

function reviewedIntent(bindingDigest: string, specDigest: string) {
  return {
    schema: "goppi.reviewed_answer_assessment_intent.v1" as const,
    assessment_id: ASSESSMENT_ID,
    spec_digest: specDigest,
    input_binding_digest: bindingDigest,
    case_source: caseSource,
    producer_claim: producerClaim,
    verifier: {
      ...verifier,
      workspace_source_digest: digest("a"),
      graph_digest: digest("b"),
      materialization_binding_digest: digest("c"),
      data_identity_digest: digest("d"),
      executable_digest: digest("e"),
      runtime_digest_set: digest("f"),
    },
    resources,
    slots: [
      reviewedSlot("control", "control-correct", true, "1"),
      reviewedSlot("control", "control-wrong", false, "2"),
      reviewedSlot("subject", "case-one", null, "3"),
    ] as const,
  }
}

function reviewedSlot(
  slot_kind: "control" | "subject",
  slot_id: string,
  expected_binary: boolean | null,
  identity: string,
) {
  return {
    slot_kind,
    slot_id,
    case_id: "case-one",
    submission_kind: "answer" as const,
    submission_fingerprint: fingerprint,
    expected_binary,
    attempt_id: identity.repeat(64),
    request_digest: digest(identity),
  }
}

function reviewedPublicView() {
  return {
    schema: "goppi.reviewed_answer_assessment.v1" as const,
    action: "execute" as const,
    assessment_id: ASSESSMENT_ID,
    view_state: "terminal" as const,
    terminal_status: "complete" as const,
    case_source: { kind: "reviewed_inventory" as const, inventory_id: caseSource.inventory_id },
    assessment_scope: {
      case_count: 1 as const,
      outcome: "binary" as const,
      comparative_design_available: false as const,
    },
    producer_claim: producerClaim,
    controls: {
      controls_planned: 2 as const,
      controls_matched: 2,
      controls_mismatched: 0,
      controls_operational: 0,
      controls_unstarted: 0,
    },
    counts: {
      count_scope: "terminal_complete" as const,
      cases_planned: 1,
      submissions_provided: 1,
      cases_not_provided: 0,
      binary_true: 1,
      binary_false: 0,
      unknown: 0,
      indeterminate: 0,
      operational_failure: 0,
      not_started: 0,
    },
    cases: [
      {
        case_id: "case-one",
        disposition: "verifier_binary_true" as const,
        reason_code: "binary_true" as const,
        submission_fingerprint: fingerprint,
      },
    ] as const,
    submission_source: "operator_submitted" as const,
    input_binding_authenticated: true as const,
    inventory_review_authenticated: true as const,
    review_authority: "operator_declaration_unverified_identity" as const,
    reviewer_identity_authenticated: false as const,
    producer_execution_authenticated: false as const,
    runner_started_by_goppi: false as const,
    goppi_model_or_provider_port_called: false as const,
    credential_resolver_called: false as const,
    grant_consumed: false as const,
    runtime_performance_measured: false as const,
    provider_cost_measured: false as const,
    paired_effect_available: false as const,
    confirmation_case_access: false as const,
    control_expectations_authenticated: true as const,
    verifier_external_network_or_model_contact: "not_observed" as const,
    human_review: "required" as const,
    merge_authorized: false as const,
    revert_authorized: false as const,
    next_command: "goppi assessment show --assessment reviewed-assessment --human",
  }
}
