import { describe, expect, it } from "vitest"

import { OfflineAssessmentCommandOutputSchema } from "../../../src/application/offline-assessment/command-output.js"
import {
  createReviewedOfflineAssessmentCommandOutput,
  parseOfflineAssessmentCommandOutput,
  ReviewedOfflineAssessmentCommandOutputSchema,
} from "../../../src/application/offline-assessment/reviewed-command-output.js"
import {
  AssessmentInputBindingSchema,
  AssessmentPrivateCaptureSchema,
  calculateAssessmentInputBindingDigest,
  calculateReviewedOperatorAnswerSetSpecDigest,
  createAssessmentInputBinding,
  createAssessmentPrivateCapture,
  createReviewedAnswerSetRecord,
  createReviewedOfflineAssessmentPublicView,
  REVIEWED_ASSESSMENT_PRIVATE_CAPTURE_ARTIFACT_MAX_BYTES,
  ReviewedOfflineAssessmentIntentSchema,
  ReviewedOfflineAssessmentPublicViewSchema,
  ReviewedOfflineAssessmentStoredResultSchema,
  ReviewedOperatorAnswerSetSpecSchema,
  readAssessmentPrivateCapture,
  sealAssessmentInputBinding,
  sealReviewedOfflineAssessmentIntent,
  sealReviewedOfflineAssessmentResult,
  verifyAssessmentInputBinding,
  verifyAssessmentPrivateCapture,
  verifyReviewedAnswerSetRecord,
  verifyReviewedOfflineAssessmentIntent,
  verifyReviewedOfflineAssessmentResult,
} from "../../../src/application/offline-assessment/reviewed-contracts.js"
import { calculateCapturedDecodedStringIdentity } from "../../../src/content-addressing/decoded-string-identity.js"

const KEY = Uint8Array.from({ length: 32 }, (_, index) => index)
const digest = (value: string) => `sha256:${value.repeat(64)}`
const fingerprint = `hmac-sha256:${"a".repeat(64)}`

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

function inputBindingPayload() {
  return {
    schema: "goppi.assessment_input_binding.v1" as const,
    assessment_id: "reviewed-assessment",
    source: {
      private_capture_digest: digest("7"),
      raw_sha256: digest("8"),
      source_byte_length: 23,
      decoded_string_identity: digest("9"),
    },
    decode_profile: "utf8_strict_v1" as const,
    read_profile: "single_utf8_final_message" as const,
    mapping_origin: "explicit_operator_binding" as const,
    mappings: [
      {
        case_id: "case-one",
        submission: { kind: "answer" as const, decoded_string_identity: digest("9") },
      },
    ] as const,
    review: {
      reviewer_id: "reviewer-one",
      reviewed_at: "2026-11-03T00:00:00.000Z",
      source_and_mapping_reviewed: true as const,
    },
    authentication_scope: "project_local_integrity_only" as const,
  }
}

function spec(bindingDigest: string) {
  return {
    schema: "goppi.reviewed_answer_set.v1" as const,
    assessment_id: "reviewed-assessment",
    case_source: caseSource,
    input_binding_digest: bindingDigest,
    verifier,
    resources,
    producer_claim: producerClaim,
    subject: {
      case_id: "case-one",
      mapping_index: 0 as const,
      decoded_string_identity: digest("9"),
    },
    control_ids: ["control-correct", "control-wrong"] as const,
  }
}

function intentPayload(bindingDigest: string, specDigest: string) {
  return {
    schema: "goppi.reviewed_answer_assessment_intent.v1" as const,
    assessment_id: "reviewed-assessment",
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
      {
        slot_kind: "control" as const,
        slot_id: "control-correct",
        case_id: "case-one",
        submission_kind: "answer" as const,
        submission_fingerprint: fingerprint,
        expected_binary: true,
        attempt_id: "1".repeat(64),
        request_digest: digest("1"),
      },
      {
        slot_kind: "control" as const,
        slot_id: "control-wrong",
        case_id: "case-one",
        submission_kind: "answer" as const,
        submission_fingerprint: fingerprint,
        expected_binary: false,
        attempt_id: "2".repeat(64),
        request_digest: digest("2"),
      },
      {
        slot_kind: "subject" as const,
        slot_id: "case-one",
        case_id: "case-one",
        submission_kind: "answer" as const,
        submission_fingerprint: fingerprint,
        expected_binary: null,
        attempt_id: "3".repeat(64),
        request_digest: digest("3"),
      },
    ] as const,
  }
}

function publicViewPayload() {
  return {
    schema: "goppi.reviewed_answer_assessment.v1" as const,
    action: "execute" as const,
    assessment_id: "reviewed-assessment",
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

describe("reviewed inventory assessment contracts", () => {
  it("preserves the captured answer's exact decoded-string identity domain", () => {
    expect(calculateCapturedDecodedStringIdentity("final answer\n\0")).toBe(
      "sha256:2a61b10b80857a04d922b54b3a74617f7a59306c2e287bc2f4df2cbbaa9ae027",
    )
  })
  it("stores a maximum-size answer once as authenticated exact bytes", () => {
    const capture = createAssessmentPrivateCapture(
      {
        assessment_id: "reviewed-assessment",
        raw_bytes: new Uint8Array(1024 * 1024).fill(0x78),
      },
      KEY,
    )
    expect(capture.source_byte_length).toBe(1024 * 1024)
    expect("decoded_string" in capture).toBe(false)
    expect(Buffer.byteLength(JSON.stringify(capture), "utf8")).toBeLessThan(
      REVIEWED_ASSESSMENT_PRIVATE_CAPTURE_ARTIFACT_MAX_BYTES,
    )
    expect(verifyAssessmentPrivateCapture(capture, KEY)).toEqual(capture)
  })

  it("authenticates exact source and decoded identities with one explicit case mapping", () => {
    const rawBytes = new TextEncoder().encode("exact final answer\n")
    const capture = createAssessmentPrivateCapture(
      { assessment_id: "reviewed-assessment", raw_bytes: rawBytes },
      KEY,
    )
    expect(verifyAssessmentPrivateCapture(capture, KEY)).toEqual(capture)
    expect(Buffer.from(capture.raw_bytes_base64, "base64")).toEqual(Buffer.from(rawBytes))
    expect(readAssessmentPrivateCapture(capture, KEY).decoded_string).toBe("exact final answer\n")

    const binding = createAssessmentInputBinding(
      {
        assessment_id: "reviewed-assessment",
        case_id: "case-one",
        private_capture: capture,
        reviewer_id: "reviewer-one",
        reviewed_at: "2026-11-03T00:00:00.000Z",
      },
      KEY,
    )
    expect(verifyAssessmentInputBinding(binding, KEY)).toEqual(binding)
    expect(calculateAssessmentInputBindingDigest(binding)).toBe(binding.content_digest)
    expect(binding.source.raw_sha256).not.toBe(binding.source.decoded_string_identity)

    expect(() =>
      sealAssessmentInputBinding(
        {
          ...inputBindingPayload(),
          mappings: [
            {
              ...inputBindingPayload().mappings[0],
              submission: { kind: "answer", decoded_string_identity: digest("0") },
            },
          ],
        },
        KEY,
      ),
    ).toThrow()
    expect(
      AssessmentInputBindingSchema.safeParse({ ...binding, raw_answer: "secret" }).success,
    ).toBe(false)
    expect(
      AssessmentPrivateCaptureSchema.safeParse({
        ...capture,
        raw_bytes_base64: Buffer.from("changed").toString("base64"),
      }).success,
    ).toBe(false)
    expect(() =>
      createAssessmentPrivateCapture(
        { assessment_id: "reviewed-assessment", raw_bytes: Uint8Array.of(0xff) },
        KEY,
      ),
    ).toThrow()
    const nulCapture = createAssessmentPrivateCapture(
      {
        assessment_id: "reviewed-assessment",
        raw_bytes: Uint8Array.from([
          0xef,
          0xbb,
          0xbf,
          ...new TextEncoder().encode("exact\0answer\n"),
        ]),
      },
      KEY,
    )
    expect(readAssessmentPrivateCapture(nulCapture, KEY).decoded_string).toBe(
      "\uFEFFexact\0answer\n",
    )
    expect(() => verifyAssessmentInputBinding(binding, new Uint8Array(32).fill(9))).toThrow()
    expect(() =>
      createAssessmentInputBinding(
        {
          assessment_id: "other-assessment",
          case_id: "case-one",
          private_capture: capture,
          reviewer_id: "reviewer-one",
          reviewed_at: "2026-11-03T00:00:00.000Z",
        },
        KEY,
      ),
    ).toThrow("ASSESSMENT_PRIVATE_CAPTURE_BINDING_MISMATCH")
    expect(() =>
      createAssessmentInputBinding(
        {
          assessment_id: "reviewed-assessment",
          case_id: "case-one",
          private_capture: capture,
          reviewer_id: "unknown",
          reviewed_at: "2026-11-03T00:00:00.000Z",
        },
        KEY,
      ),
    ).toThrow()
  })

  it("accepts a reference-only v2 spec and rejects legacy, comparative, and raw control fields", () => {
    const binding = sealAssessmentInputBinding(inputBindingPayload(), KEY)
    const value = spec(binding.content_digest)
    expect(ReviewedOperatorAnswerSetSpecSchema.parse(value)).toEqual(value)
    expect(calculateReviewedOperatorAnswerSetSpecDigest(value)).toMatch(/^sha256:/u)

    for (const forbidden of [
      { approved_draft: digest("0") },
      { partition: "explore" },
      { split_policy_digest: digest("0") },
      { verifier_controls: [{ assistant_output: "known correct" }] },
      { submissions: [{ assistant_output: "subject answer" }] },
    ])
      expect(
        ReviewedOperatorAnswerSetSpecSchema.safeParse({ ...value, ...forbidden }).success,
      ).toBe(false)
    expect(
      ReviewedOperatorAnswerSetSpecSchema.safeParse({
        ...value,
        control_ids: ["same-control", "same-control"],
      }).success,
    ).toBe(false)
    expect(
      ReviewedOperatorAnswerSetSpecSchema.safeParse({
        ...value,
        case_source: { ...value.case_source, inventory_id: "inventory:invalid" },
      }).success,
    ).toBe(false)
    expect(
      ReviewedOperatorAnswerSetSpecSchema.safeParse({
        ...value,
        verifier: { ...value.verifier, verifier_id: "singlepart" },
      }).success,
    ).toBe(false)
    expect(
      ReviewedOperatorAnswerSetSpecSchema.safeParse({
        ...value,
        control_ids: ["control valid?", "control-wrong"],
      }).success,
    ).toBe(false)
  })

  it("uses the inventory's UTF-8 case-ID boundary through binding, spec, and intent", () => {
    const maximumCaseId = `${"가".repeat(42)}ab`
    const oversizedCaseId = "가".repeat(43)
    const binding = sealAssessmentInputBinding(
      {
        ...inputBindingPayload(),
        mappings: [{ ...inputBindingPayload().mappings[0], case_id: maximumCaseId }],
      },
      KEY,
    )
    const reviewedSpec = ReviewedOperatorAnswerSetSpecSchema.parse({
      ...spec(binding.content_digest),
      subject: { ...spec(binding.content_digest).subject, case_id: maximumCaseId },
    })
    const intent = intentPayload(
      binding.content_digest,
      calculateReviewedOperatorAnswerSetSpecDigest(reviewedSpec),
    )
    const slots = intent.slots.map((slot) => ({
      ...slot,
      case_id: maximumCaseId,
      slot_id: slot.slot_kind === "subject" ? maximumCaseId : slot.slot_id,
    }))
    expect(sealReviewedOfflineAssessmentIntent({ ...intent, slots }, KEY).slots[2]?.slot_id).toBe(
      maximumCaseId,
    )
    expect(
      ReviewedOperatorAnswerSetSpecSchema.safeParse({
        ...reviewedSpec,
        subject: { ...reviewedSpec.subject, case_id: oversizedCaseId },
      }).success,
    ).toBe(false)
    expect(
      AssessmentInputBindingSchema.safeParse({
        ...binding,
        mappings: [{ ...binding.mappings[0], case_id: oversizedCaseId }],
      }).success,
    ).toBe(false)
  })

  it("authenticates the exact reviewed v2 spec before intent publication", () => {
    const binding = sealAssessmentInputBinding(inputBindingPayload(), KEY)
    const reviewedSpec = spec(binding.content_digest)
    const record = createReviewedAnswerSetRecord(
      {
        schema: "goppi.reviewed_answer_set_record.v1",
        spec: reviewedSpec,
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
      KEY,
    )
    expect(verifyReviewedAnswerSetRecord(record, KEY)).toEqual(record)
    expect(calculateReviewedOperatorAnswerSetSpecDigest(record.spec)).toBe(
      calculateReviewedOperatorAnswerSetSpecDigest(reviewedSpec),
    )
    expect(() =>
      verifyReviewedAnswerSetRecord(
        { ...record, spec: { ...record.spec, resources: { ...resources, stdout_bytes: 2048 } } },
        KEY,
      ),
    ).toThrow()
    expect(() =>
      verifyReviewedAnswerSetRecord(
        {
          ...record,
          spec: {
            ...record.spec,
            case_source: { ...record.spec.case_source, review_receipt_tag: digest("0") },
          },
        },
        KEY,
      ),
    ).toThrow()
    expect(() =>
      verifyReviewedAnswerSetRecord({ ...record, reviewer_id: "reviewer-two" }, KEY),
    ).toThrow()
    expect(() =>
      createReviewedAnswerSetRecord(
        {
          schema: "goppi.reviewed_answer_set_record.v1",
          spec: reviewedSpec,
          reviewer_id: "unknown",
          reviewed_at: "2026-11-03T00:00:00.000Z",
          review_scope: record.review_scope,
          review_exposure: record.review_exposure,
        },
        KEY,
      ),
    ).toThrow()
    expect(() =>
      createReviewedAnswerSetRecord(
        {
          schema: "goppi.reviewed_answer_set_record.v1",
          spec: reviewedSpec,
          reviewer_id: "reviewer-one",
          reviewed_at: "2026-11-03T00:00:00.000Z",
          review_scope: { ...record.review_scope, resources_reviewed: false },
          review_exposure: record.review_exposure,
        },
        KEY,
      ),
    ).toThrow()
  })

  it("seals one subject and two distinct reviewed controls in an independent intent domain", () => {
    const binding = sealAssessmentInputBinding(inputBindingPayload(), KEY)
    const specDigest = calculateReviewedOperatorAnswerSetSpecDigest(spec(binding.content_digest))
    const intent = sealReviewedOfflineAssessmentIntent(
      intentPayload(binding.content_digest, specDigest),
      KEY,
    )
    expect(verifyReviewedOfflineAssessmentIntent(intent, KEY)).toEqual(intent)
    expect(intent.content_digest).not.toBe(binding.content_digest)
    expect(intent.authentication_tag).not.toBe(binding.authentication_tag)

    const wrongCase = intentPayload(binding.content_digest, specDigest)
    expect(() =>
      sealReviewedOfflineAssessmentIntent(
        {
          ...wrongCase,
          slots: [
            wrongCase.slots[0],
            wrongCase.slots[1],
            { ...wrongCase.slots[2], case_id: "other" },
          ],
        },
        KEY,
      ),
    ).toThrow()
    const rawIntent = intentPayload(binding.content_digest, specDigest)
    const wrongSubjectSlot = {
      ...rawIntent,
      slots: [
        rawIntent.slots[0],
        rawIntent.slots[1],
        { ...rawIntent.slots[2], slot_id: "different" },
      ],
    }
    expect(() => sealReviewedOfflineAssessmentIntent(wrongSubjectSlot, KEY)).toThrow(
      /reviewed intent slot binding mismatch/u,
    )
    const malformedStored = ReviewedOfflineAssessmentIntentSchema.safeParse({
      ...intent,
      slots: wrongSubjectSlot.slots,
    })
    expect(malformedStored.success).toBe(false)
    if (!malformedStored.success)
      expect(
        malformedStored.error.issues.some(({ message }) => message.includes("slot binding")),
      ).toBe(true)
    expect(
      ReviewedOfflineAssessmentIntentSchema.safeParse({ ...intent, approved: {} }).success,
    ).toBe(false)
  })

  it("creates and authenticates a single-case v2 public result without comparative claims", () => {
    const view = createReviewedOfflineAssessmentPublicView(publicViewPayload())
    expect(ReviewedOfflineAssessmentPublicViewSchema.parse(view)).toEqual(view)
    expect(view.assessment_scope).toEqual({
      case_count: 1,
      outcome: "binary",
      comparative_design_available: false,
    })
    expect(view.confirmation_case_access).toBe(false)
    expect(view.paired_effect_available).toBe(false)

    expect(() =>
      createReviewedOfflineAssessmentPublicView({
        ...publicViewPayload(),
        counts: {
          ...publicViewPayload().counts,
          submissions_provided: 0,
          cases_not_provided: 1,
          binary_true: 0,
        },
        cases: [
          {
            case_id: "case-one",
            disposition: "not_provided",
            reason_code: "not_provided",
            submission_fingerprint: null,
          },
        ],
      }),
    ).toThrow()
    expect(() =>
      createReviewedOfflineAssessmentPublicView({
        ...publicViewPayload(),
        cases: [{ ...publicViewPayload().cases[0], submission_fingerprint: null }],
      }),
    ).toThrow()

    const prefix = createReviewedOfflineAssessmentPublicView({
      ...publicViewPayload(),
      action: "show",
      view_state: "activity_unknown",
      terminal_status: null,
      counts: {
        ...publicViewPayload().counts,
        count_scope: "authenticated_prefix",
        binary_true: 0,
      },
      cases: [],
      next_command: null,
      next_action: "investigate_unresolved_activity",
    })
    expect(prefix.counts.submissions_provided).toBe(1)
    const { public_projection_digest: _publicProjectionDigest, ...prefixPayload } = prefix
    expect(() =>
      createReviewedOfflineAssessmentPublicView({
        ...prefixPayload,
        counts: { ...prefix.counts, submissions_provided: 0, cases_not_provided: 1 },
      }),
    ).toThrow()

    const result = sealReviewedOfflineAssessmentResult(
      {
        schema: "goppi.reviewed_answer_assessment_result.v1",
        assessment_id: "reviewed-assessment",
        intent_digest: digest("a"),
        lease_digest: digest("b"),
        row_digests: [digest("c"), digest("d"), digest("e")],
        public_view: view,
      },
      KEY,
    )
    expect(verifyReviewedOfflineAssessmentResult(result, KEY)).toEqual(result)
    expect(ReviewedOfflineAssessmentStoredResultSchema.safeParse(result).success).toBe(true)
    expect(
      ReviewedOfflineAssessmentStoredResultSchema.safeParse({
        ...result,
        row_digests: [digest("c"), digest("d")],
      }).success,
    ).toBe(false)
  })

  it("dispatches command output by schema first and records zero-start replay exactly", () => {
    const view = createReviewedOfflineAssessmentPublicView(publicViewPayload())
    const replay = createReviewedOfflineAssessmentCommandOutput({
      assessment: view,
      invocation: {
        mode: "completed_replay",
        verifier_process_starts: {
          observed: 0,
          observed_not_started: 0,
          unresolved: 0,
          completeness: "complete",
        },
      },
    })
    expect(parseOfflineAssessmentCommandOutput(replay)).toEqual(replay)
    expect(OfflineAssessmentCommandOutputSchema.safeParse(replay).success).toBe(false)
    expect(
      ReviewedOfflineAssessmentCommandOutputSchema.safeParse({
        ...replay,
        invocation: {
          ...replay.invocation,
          verifier_process_starts: {
            ...replay.invocation.verifier_process_starts,
            observed: 1,
          },
        },
      }).success,
    ).toBe(false)
    expect(() =>
      parseOfflineAssessmentCommandOutput({
        ...replay,
        schema: "goppi.offline_answer_assessment_command.v1",
      }),
    ).toThrow()
    expect(() =>
      parseOfflineAssessmentCommandOutput({ ...replay, schema: "goppi.unknown.v1" }),
    ).toThrow()
  })
})
