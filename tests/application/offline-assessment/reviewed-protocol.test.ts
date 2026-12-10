import { describe, expect, it } from "vitest"

import type { PreparedOfflineVerifier } from "../../../src/application/offline-assessment/protocol.js"
import {
  executeOfflineVerifierAttempt,
  planReviewedOfflineVerifierAttempt,
} from "../../../src/application/offline-assessment/protocol.js"
import {
  authorCaseInventory,
  createCaseInventoryReview,
} from "../../../src/case-inventory/authoring.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../../src/content-addressing/length-prefixed-sha256.js"
import type { AnyLocalNativeExecutor } from "../../../src/runtime/native-contracts.js"
import {
  type AnyNativeProcessRequest,
  calculateAnyNativeRequestDigest,
  sealNativeProcessReceipt,
} from "../../../src/runtime/native-contracts.js"
import {
  type AssessmentVerifierRequest,
  inspectAssessmentVerifierRequest,
} from "../../../src/verifier/assessment-protocol.js"
import { calculateNativeVerifierRuntimeDigest } from "../../../src/verifier/native-runtime-identity.js"
import { capturedOutput } from "../../runtime/captured-output.js"

const KEY = Uint8Array.from({ length: 32 }, (_, index) => index)
const fingerprint = `hmac-sha256:${"a".repeat(64)}`
const digest = (character: string) => `sha256:${character.repeat(64)}`
const resources = {
  workload_timeout_ms: 1_000,
  termination_grace_ms: 1_000 as const,
  stdout_bytes: 1_048_576,
  stderr_bytes: 1_048_576,
}

describe("reviewed offline assessment verifier protocol", () => {
  it("plans distinct controls and subject with exact neutral stdin bytes", () => {
    const fixture = reviewedFixture()
    const plans = [
      plan(fixture, 0, "control", "control-correct", "known correct\n"),
      plan(fixture, 1, "control", "control-wrong", "known wrong\n"),
      plan(fixture, 2, "subject", "case-one", "subject answer with newline\n"),
    ]

    expect(plans.map(({ attemptId }) => attemptId)).toHaveLength(3)
    expect(new Set(plans.map(({ attemptId }) => attemptId))).toHaveLength(3)
    expect(new Set(plans.map(({ requestDigest }) => requestDigest))).toHaveLength(3)
    expect(new Set(plans.map(({ runtimeDigest }) => runtimeDigest))).toHaveLength(1)

    const observed = plans.map(({ request }) =>
      inspectAssessmentVerifierRequest(request.stdin.content),
    )
    expect(observed.map(({ slot_kind: kind, slot_id: id }) => [kind, id])).toEqual([
      ["control", "control-correct"],
      ["control", "control-wrong"],
      ["subject", "case-one"],
    ])
    expect(observed.map(({ task }) => task.assistant_output)).toEqual([
      "known correct\n",
      "known wrong\n",
      "subject answer with newline\n",
    ])
    for (const [index, request] of observed.entries()) {
      expect(plans[index]?.request.stdin.content).toBe(canonicalJson(request))
      expect(request).toMatchObject({
        schema: "goppi.assessment_verifier_request.v1",
        assessment_id: "assessment-one",
        case_id: "case-one",
        input_binding_digest: digest("9"),
        case_source: fixture.caseSource,
        submission_fingerprint: fingerprint,
        verifier: {
          verifier_id: fixture.verifierReference.verifier_id,
          verifier_identity_digest: fixture.verifierReference.verifier_identity_digest,
          source_digest: fixture.verifierReference.source_digest,
          profile_identity_digest: fixture.verifierReference.profile_identity_digest,
        },
        material: {
          instruction: "Return the reviewed answer.",
          private_material: "private expected material\n",
        },
      })
      expect(request).not.toHaveProperty("same_batch")
      expect(request).not.toHaveProperty("trace_digest")
      expect(request).not.toHaveProperty("evalset_digest")
      expect(request).not.toHaveProperty("split_policy_digest")
      expect(request).not.toHaveProperty("assignment_digest")
    }

    expect(plans[0]?.runtimeDigest).toBe(
      calculateLengthPrefixedSha256([
        "goppi:native-assessment-verifier-runtime-digest:v1",
        "json_stdio_assessment_v1",
        fixture.verifierReference.verifier_identity_digest,
        fixture.verifierReference.source_digest,
        fixture.verifierReference.profile_identity_digest,
        fixture.prepared.executable.content_digest,
        fixture.prepared.profileIdentityDigest,
        fixture.prepared.executable.path,
        canonicalJson(fixture.prepared.argv),
      ]),
    )
    expect(() => plan(fixture, 3, "control", "control-correct", "changed bytes\n")).toThrow(
      "OFFLINE_ASSESSMENT_ARTIFACT_INVALID",
    )
  })

  it("executes the neutral parser through the shared disposition path", async () => {
    const fixture = reviewedFixture()
    const planned = plan(fixture, 2, "subject", "case-one", "subject answer\n")
    const calls: AnyNativeProcessRequest[] = []
    const stdout = neutralResponse(planned.expected, { kind: "binary", value: true })

    const result = await executeOfflineVerifierAttempt({
      planned,
      executor: executorFor(stdout, calls),
    })

    expect(calls).toEqual([planned.request])
    expect(result).toMatchObject({
      observation: {
        assessment_id: "assessment-one",
        slot_kind: "subject",
        slot_id: "case-one",
        case_id: "case-one",
        disposition: "verifier_binary_true",
        reason_code: "binary_true",
      },
      verifier_process_start: "observed",
    })
  })

  it.each(["request", "runtime"] as const)(
    "classifies a wrong %s echo as an operational identity failure",
    async (wrongEcho) => {
      const fixture = reviewedFixture()
      const planned = plan(fixture, 2, "subject", "case-one", "subject answer\n")
      const response = responseObject(planned.expected, { kind: "binary", value: true })
      const stdout = canonicalJson({
        ...response,
        ...(wrongEcho === "request"
          ? { request_digest: digest("0") }
          : { verifier_runtime_digest: digest("1") }),
      })

      await expect(
        executeOfflineVerifierAttempt({ planned, executor: executorFor(stdout, []) }),
      ).resolves.toMatchObject({
        observation: {
          disposition: "operational_failure",
          reason_code: "verifier_identity_mismatch",
        },
      })
    },
  )

  it("keeps the legacy json_stdio_v2 runtime digest stable", () => {
    expect(
      calculateNativeVerifierRuntimeDigest({
        verifierLogicDigest: digest("1"),
        executable: { path: "/usr/bin/node", content_digest: digest("2") },
        profileIdentityDigest: digest("3"),
        argv: ["../../../cache/workspaces-v2/example/tools/verifier.cjs"],
      }),
    ).toBe("sha256:3821668b3ddbfcc9fe5281029ba89e35e5ac21749b05699195c35d8e484e4dc1")
  })
})

function reviewedFixture() {
  const authored = authorCaseInventory(
    {
      schema: "goppi.case_inventory_authoring_spec.v1",
      inventory_id: "inventory-one",
      created_at: "2026-11-03T00:00:00.000Z",
      classification: "synthetic_fixture",
      verifier: {
        verifier_id: "reviewed-verifier",
        outcome: "binary",
        protocol: "json_stdio_assessment_v1",
        verifier_body: "reviewed verifier source\n",
      },
      cases: [
        {
          case_id: "case-one",
          family: "reviewed-fixture",
          source_group: null,
          source: { kind: "synthetic", reference: "fixture/case-one" },
          instruction: "Return the reviewed answer.",
          private_material: "private expected material\n",
          controls: [
            {
              control_id: "control-correct",
              assistant_output: "known correct\n",
              expected_binary: true,
            },
            {
              control_id: "control-wrong",
              assistant_output: "known wrong\n",
              expected_binary: false,
            },
          ],
        },
      ],
    },
    KEY,
  )
  const review = createCaseInventoryReview(
    authored,
    {
      schema: "goppi.case_inventory_review_input.v1",
      inventory_id: authored.inventory.inventory_id,
      inventory_digest: authored.inventory.content_digest,
      private_closure_tag: authored.inventory.private_closure_tag,
      case_ids: ["case-one"],
      reviewer_id: "reviewer-one",
      decided_at: "2026-11-03T01:00:00.000Z",
      decision: "approved",
      review_scope: {
        instructions_and_private_material_reviewed: true,
        controls_reviewed: true,
        verifier_source_reviewed: true,
        source_claims_reviewed: true,
      },
      exposure: {
        subject_answer_seen_before_decision: false,
        external_exposure: "unknown",
      },
    },
    KEY,
  )
  const caseSource = {
    kind: "reviewed_inventory" as const,
    inventory_id: authored.inventory.inventory_id,
    inventory_digest: authored.inventory.content_digest,
    private_closure_tag: authored.inventory.private_closure_tag,
    review_receipt_tag: review.authentication_tag,
  }
  const verifierReference = {
    verifier_id: authored.private_closure.verifier.verifier_id,
    verifier_identity_digest: authored.private_closure.cases[0]?.verifier_identity_digest ?? "",
    source_digest: authored.private_closure.verifier.source_digest,
    profile_identity_digest: authored.private_closure.verifier.profile_identity_digest,
    protocol: "json_stdio_assessment_v1" as const,
  }
  const prepared = preparedVerifier()
  const spec = {
    schema: "goppi.reviewed_answer_set.v1" as const,
    assessment_id: "assessment-one",
    case_source: caseSource,
    input_binding_digest: digest("9"),
    verifier: verifierReference,
    resources,
    producer_claim: { id: "operator-result", version: "v1" },
    subject: {
      case_id: "case-one",
      mapping_index: 0 as const,
      decoded_string_identity: digest("5"),
    },
    control_ids: ["control-correct", "control-wrong"] as const,
  }
  return {
    reviewedInventory: { ...authored, review },
    caseSource,
    verifierReference,
    prepared,
    spec,
  }
}

function preparedVerifier(): PreparedOfflineVerifier {
  const workspaceDigest = digest("a")
  return {
    sourceDigest: digest("b"),
    harnessVersion: "test-harness",
    manifest: [],
    bind: {
      schema: "goppi.native_harness_snapshot_bind.v2",
      source_leaf_relative: `.goppi/cache/workspaces-v2/${workspaceDigest.slice(7)}`,
      source_digest: workspaceDigest,
      graph_digest: digest("c"),
      materialization_binding_digest: digest("d"),
      data_identity_digest: digest("e"),
    },
    graphDigest: digest("c"),
    bindingDigest: digest("d"),
    dataIdentityDigest: digest("e"),
    executable: { path: process.execPath, content_digest: digest("f") },
    profileIdentityDigest: digest("8"),
    argv: ["../../../cache/workspaces-v2/example/tools/verifier.cjs"],
  } as unknown as PreparedOfflineVerifier
}

function plan(
  fixture: ReturnType<typeof reviewedFixture>,
  ordinal: number,
  slotKind: "control" | "subject",
  slotId: string,
  assistantOutput: string,
) {
  return planReviewedOfflineVerifierAttempt({
    spec: fixture.spec,
    ordinal,
    slotKind,
    slotId,
    submissionFingerprint: fingerprint,
    assistantOutput,
    reviewedInventory: fixture.reviewedInventory,
    verifier: fixture.prepared,
  })
}

function neutralResponse(
  request: AssessmentVerifierRequest,
  outcome: { readonly kind: "binary"; readonly value: boolean },
) {
  return canonicalJson(responseObject(request, outcome))
}

function responseObject(
  request: AssessmentVerifierRequest,
  outcome: { readonly kind: "binary"; readonly value: boolean },
) {
  return {
    schema: "goppi.assessment_verifier_response.v1" as const,
    request_digest: request.request_digest,
    verifier_runtime_digest: request.verifier.runtime_digest,
    outcome,
  }
}

function executorFor(stdout: string, calls: AnyNativeProcessRequest[]): AnyLocalNativeExecutor {
  return {
    execute: async (request) => {
      calls.push(request)
      return {
        kind: "observed" as const,
        process: { kind: "completed" as const, exitCode: 0, stdout, stderr: "" },
        output: capturedOutput(stdout),
        cleanup: "complete" as const,
        receipt: sealNativeProcessReceipt({
          schema: "goppi.native_process_receipt.v1",
          backend: "native",
          evidence_class: "trusted_local_operator_observation",
          attempt_id: request.attempt_id,
          request_digest: calculateAnyNativeRequestDigest(request),
          executable_digest: request.executable.content_digest,
          executable_source: "verified_host_system_path",
          profile_identity_digest: request.profile_identity_digest,
          snapshot_digest: request.harness_snapshot.source_digest,
          platform: "darwin",
          architecture: "arm64",
          process_instance_id: "00000000-0000-4000-8000-000000000001",
          observed_pid: 100,
          observed_pgid: 100,
          observed_start_token: "start-token",
          termination_reason: "completed",
          exit_code: 0,
          exit_signal: null,
          output_available: true,
          stdout: {
            bytes: Buffer.byteLength(stdout),
            digest: digest("6"),
            truncated: false,
          },
          stderr: { bytes: 0, digest: digest("7"), truncated: false },
          observed_started_at: "2026-11-03T02:00:00.000Z",
          observed_finished_at: "2026-11-03T02:00:01.000Z",
          duration_ms: 1_000,
        }),
      }
    },
    recover: async () => ({ kind: "unavailable", code: "INVALID_REQUEST", retryable: false }),
  }
}
