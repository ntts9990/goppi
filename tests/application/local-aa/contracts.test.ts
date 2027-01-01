import { createHmac } from "node:crypto"

import { describe, expect, it } from "vitest"

import {
  createLocalAaPairPlan,
  createLocalAaPairSummary,
  createLocalAaRequestCommitment,
  deriveLocalAaAttemptId,
  deriveLocalAaExpectedPublicIdentityDigest,
  LocalAaPairPlanAuthoringV1Schema,
  sealLocalAaOwnerRelease,
  sealLocalAaOwnerReservation,
  sealLocalAaPairCompletion,
  sealLocalAaPairResult,
  serializeLocalAaPairSummary,
  verifyLocalAaPairEnrollment,
  verifyLocalAaPairPlan,
} from "../../../src/application/local-aa/contracts.js"
import {
  deriveLocalAaRunId,
  LOCAL_AA_DOMAINS,
} from "../../../src/application/local-aa/identity-contracts.js"
import {
  createLocalAaExecutionAssurance,
  createLocalAaLimitations,
  projectLocalAaPair,
} from "../../../src/application/local-aa/projector.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../../src/content-addressing/length-prefixed-sha256.js"
import { calculateEvalsetApprovalReceiptDigest } from "../../../src/evalset/authoring.js"
import { calculateHarnessManifestDigest } from "../../../src/proposals/digests.js"
import {
  type DockerProcessRequest,
  validateDockerProcessRequest,
} from "../../../src/runtime/docker-contracts.js"
import {
  createCompletedLocalAaFacts,
  createFrozenLocalAaEnrollment,
  createLocalAaAuthoring,
} from "./contract-fixtures.js"
import {
  LOCAL_AA_BASE_GOLDEN_VECTORS,
  LOCAL_AA_COMPLETE_GOLDEN_VECTORS,
  LOCAL_AA_GOLDEN_KEY,
} from "./golden-vectors.js"

describe("local A/A contracts", () => {
  it("AA-CON-001 seals and verifies a deterministic strict plan", () => {
    const authoring = createLocalAaAuthoring()
    const input = {
      authoring,
      approvedDraftDigest: `sha256:${"a".repeat(64)}`,
      integrityKey: LOCAL_AA_GOLDEN_KEY,
    }
    expect(() => createLocalAaPairPlan(input)).toThrow(
      expect.objectContaining({ code: "VERSION_ONLY_FOR_THE_GATE" }),
    )
    const first = createLocalAaPairPlan({ ...input, forSelfImprovementGate: true })
    const second = createLocalAaPairPlan({ ...input, forSelfImprovementGate: true })
    expect(first).toEqual(second)
    expect(verifyLocalAaPairPlan(first, LOCAL_AA_GOLDEN_KEY)).toEqual(first)
    expect(() => verifyLocalAaPairPlan(first, new Uint8Array(32))).toThrow()
  })

  it("AA-CON-002 accepts exactly the two legal arm orders", () => {
    expect(LocalAaPairPlanAuthoringV1Schema.safeParse(createLocalAaAuthoring()).success).toBe(true)
    expect(
      LocalAaPairPlanAuthoringV1Schema.safeParse(createLocalAaAuthoring(["candidate", "baseline"]))
        .success,
    ).toBe(true)
    expect(
      LocalAaPairPlanAuthoringV1Schema.safeParse({
        ...createLocalAaAuthoring(),
        arm_order: ["baseline", "baseline"],
      }).success,
    ).toBe(false)
  })

  it("AA-CON-005 locks the independent UTF-8 registry anchors", () => {
    const runC = `sha256:${"c".repeat(64)}`
    expect(deriveLocalAaAttemptId(runC, 1, "candidate", "사례-1", "verifier")).toBe(
      LOCAL_AA_BASE_GOLDEN_VECTORS.unicode_attempt_candidate_position_1_case_사례_1_verifier,
    )
    const request = goldenRequest()
    expect(Buffer.byteLength(request.stdin.content, "utf8")).toBe(
      LOCAL_AA_BASE_GOLDEN_VECTORS.stdin_한글_newline_A_utf8_bytes,
    )
    expect(createLocalAaRequestCommitment(request, LOCAL_AA_GOLDEN_KEY).stdin_fingerprint).toBe(
      LOCAL_AA_BASE_GOLDEN_VECTORS.stdin_한글_newline_A_key_00_to_1f,
    )
  })

  it("AA-LEG-007 accepts the conformance runner request without rewriting its operation", () => {
    const request = { ...goldenRequest(), operation: "conformance" as const }
    const commitment = createLocalAaRequestCommitment(request, LOCAL_AA_GOLDEN_KEY)
    expect(commitment.request_digest).toBe(LOCAL_AA_BASE_GOLDEN_VECTORS.conformance_request_digest)
    expect(commitment.public_identity_digest).toBe(
      LOCAL_AA_BASE_GOLDEN_VECTORS.conformance_public_identity_digest,
    )
    expect(commitment).not.toHaveProperty("expected_public_identity_digest")
    expect(() =>
      createLocalAaRequestCommitment(request, LOCAL_AA_GOLDEN_KEY, { verifier: true }),
    ).toThrow("LOCAL_AA_INPUT_INVALID")
  })

  it("refuses a valid candidate-output request in the A/A runner/verifier protocol", () => {
    const request = goldenRequest()
    if (request.schema !== "goppi.docker_process_request.v1")
      throw new Error("golden request must be Docker V1")
    const { schema: _oldSchema, ...base } = request
    const candidateOutput = {
      ...base,
      schema: "goppi.docker_process_request.v2" as const,
      operation: "candidate_output" as const,
      harness_snapshot: {
        source_leaf_relative: ".goppi/workspaces/aa/baseline",
        source_digest: `sha256:${"a".repeat(64)}`,
        target: "/goppi/harness" as const,
        mode: "readonly" as const,
      },
      work_tmpfs_bytes: 1,
      private_environment_names: [],
    }
    expect(validateDockerProcessRequest(candidateOutput).ok).toBe(true)
    expect(() => createLocalAaRequestCommitment(candidateOutput, LOCAL_AA_GOLDEN_KEY)).toThrow(
      "LOCAL_AA_INPUT_INVALID",
    )
  })

  it("AA-CON-008 verifies frozen enrollment authentication and semantic bindings", () => {
    const { enrollment } = createFrozenLocalAaEnrollment()
    expect(verifyLocalAaPairEnrollment(enrollment, LOCAL_AA_GOLDEN_KEY)).toEqual(enrollment)
    expect(() =>
      verifyLocalAaPairEnrollment(
        { ...enrollment, ordered_case_ids: [...enrollment.ordered_case_ids].reverse() },
        LOCAL_AA_GOLDEN_KEY,
      ),
    ).toThrow()
  })

  it("AA-CON-008 rejects signed enrollment metadata with a partial approval case set", () => {
    const { enrollment } = createFrozenLocalAaEnrollment()
    const approvalPayload = {
      ...enrollment.approved.approval_receipt,
      case_ids: enrollment.approved.approval_receipt.case_ids.slice(0, -1),
      content_digest: undefined,
    }
    const { content_digest: _omitted, ...withoutDigest } = approvalPayload
    const approvalReceipt = {
      ...withoutDigest,
      content_digest: calculateEvalsetApprovalReceiptDigest(withoutDigest),
    }
    const approved = { ...enrollment.approved, approval_receipt: approvalReceipt }
    const aaRunId = deriveLocalAaRunId({
      alias: enrollment.alias,
      planDigest: enrollment.plan_digest,
      approvalReceiptDigest: approvalReceipt.content_digest,
      evalsetDigest: enrollment.approved.evalset.content_digest,
      assignmentDigest: enrollment.approved.partition_receipt.assignment_digest,
      configDigest: enrollment.project_config.content_digest,
      snapshotSourceDigest: enrollment.harness.snapshot_bind.source_digest,
      orderedCaseIds: enrollment.ordered_case_ids,
      armOrder: enrollment.arm_order,
    })
    expect(() =>
      verifyLocalAaPairEnrollment(
        signEnrollment({
          ...enrollmentPayload(enrollment),
          approved,
          aa_run_id: aaRunId,
        }),
        LOCAL_AA_GOLDEN_KEY,
      ),
    ).toThrow()
  })

  it("AA-CON-008 rejects a signed harness manifest not derived from its files", () => {
    const { enrollment } = createFrozenLocalAaEnrollment()
    const manifest = {
      ...enrollment.harness.manifest,
      system_prompt: `sha256:${"f".repeat(64)}`,
    }
    expect(() =>
      verifyLocalAaPairEnrollment(
        signEnrollment({
          ...enrollmentPayload(enrollment),
          harness: {
            ...enrollment.harness,
            manifest,
            harness_version: calculateHarnessManifestDigest(manifest),
          },
        }),
        LOCAL_AA_GOLDEN_KEY,
      ),
    ).toThrow()
  })

  it("AA-CON-005 locks every sealed artifact registry domain to committed literals", () => {
    const { plan, enrollment } = createFrozenLocalAaEnrollment()
    const count = enrollment.ordered_case_ids.length
    const facts = createCompletedLocalAaFacts(enrollment, {
      baseline: Array.from({ length: count }, () => false),
      candidate: Array.from({ length: count }, () => true),
    })
    const projection = projectLocalAaPair({ enrollment, ...facts })
    const assurance = createLocalAaExecutionAssurance(facts.processObservations, enrollment)
    const limitations = createLocalAaLimitations({
      projection,
      executionAssurance: assurance,
      terminalReason: "completed",
    })
    const result = sealLocalAaPairResult(
      {
        schema: "goppi.local_aa_pair_result.v1",
        alias: enrollment.alias,
        aa_run_id: enrollment.aa_run_id,
        plan_digest: plan.content_digest,
        enrollment_digest: enrollment.content_digest,
        status: "complete",
        terminal_reason: "completed",
        process_observation_references: facts.processObservations.map((value) => ({
          attempt_id: value.receipt.attempt_id,
          observation_digest: value.content_digest,
        })),
        parsed_outcome_references: facts.parsedOutcomes.map((value) => ({
          verifier_attempt_id: value.verifier_attempt_id,
          outcome_digest: value.content_digest,
        })),
        projection,
        execution_assurance: assurance,
        limitations,
      },
      LOCAL_AA_GOLDEN_KEY,
    )
    const ownerBinding = {
      alias: enrollment.alias,
      aa_run_id: enrollment.aa_run_id,
      enrollment_digest: enrollment.content_digest,
      arm_order: enrollment.arm_order,
      generation: 0,
    }
    const owner = sealLocalAaOwnerReservation(
      {
        schema: "goppi.local_aa_pair_owner_reservation.v1",
        ...ownerBinding,
        owner: { pid: 1, hostname: "fixture", instance_id: `sha256:${"d".repeat(64)}` },
      },
      LOCAL_AA_GOLDEN_KEY,
    )
    const release = sealLocalAaOwnerRelease(
      {
        schema: "goppi.local_aa_pair_owner_release.v1",
        ...ownerBinding,
        owner_instance_id: owner.owner.instance_id,
      },
      LOCAL_AA_GOLDEN_KEY,
    )
    const completion = sealLocalAaPairCompletion(
      {
        schema: "goppi.local_aa_pair_completion.v1",
        alias: enrollment.alias,
        aa_run_id: enrollment.aa_run_id,
        plan_digest: plan.content_digest,
        enrollment_digest: enrollment.content_digest,
        result_digest: result.content_digest,
        state: "committed",
      },
      LOCAL_AA_GOLDEN_KEY,
    )
    const requestCommitment = createLocalAaRequestCommitment(goldenRequest(), LOCAL_AA_GOLDEN_KEY)
    expect({
      authoring_digest: plan.authoring_digest,
      plan_content: plan.content_digest,
      plan_auth: plan.authentication_tag,
      workspace: enrollment.workspace_namespace,
      run_id: enrollment.aa_run_id,
      enrollment_content: enrollment.content_digest,
      enrollment_auth: enrollment.authentication_tag,
      request_digest: requestCommitment.request_digest,
      request_public_identity: requestCommitment.public_identity_digest,
      request_argv: requestCommitment.argv_digest,
      request_environment: requestCommitment.environment_digest,
      expected_identity: deriveLocalAaExpectedPublicIdentityDigest({ vector: "expected" }),
      observation_content: facts.processObservations[0]?.content_digest,
      observation_auth: facts.processObservations[0]?.authentication_tag,
      outcome_content: facts.parsedOutcomes[0]?.content_digest,
      outcome_auth: facts.parsedOutcomes[0]?.authentication_tag,
      result_content: result.content_digest,
      result_auth: result.authentication_tag,
      owner_content: owner.content_digest,
      owner_auth: owner.authentication_tag,
      release_content: release.content_digest,
      release_auth: release.authentication_tag,
      completion_content: completion.content_digest,
      completion_auth: completion.authentication_tag,
    }).toMatchObject(LOCAL_AA_COMPLETE_GOLDEN_VECTORS)
    const summary = createLocalAaPairSummary(result, completion)
    expect(JSON.parse(serializeLocalAaPairSummary(summary))).toEqual(summary)
    expect(serializeLocalAaPairSummary(summary).endsWith("\n")).toBe(true)
  })
})

function goldenRequest(): DockerProcessRequest {
  return {
    schema: "goppi.docker_process_request.v1",
    attempt_id: "fixture",
    operation: "runner",
    image_repo_digest: `node@sha256:${"c".repeat(64)}`,
    executable: "/usr/local/bin/node",
    argv: [],
    working_directory: "/goppi/harness",
    stdin: { content: "한글\nA", max_bytes: 8 },
    environment: {},
    network: "none",
    limits: {
      workload_timeout_ms: 1,
      docker_cli_timeout_ms: 1,
      output_bytes: 1,
      memory_bytes: 1,
      cpu_count: 1,
      pids: 1,
      tmpfs_bytes: 1,
    },
  }
}

function enrollmentPayload(
  enrollment: ReturnType<typeof createFrozenLocalAaEnrollment>["enrollment"],
) {
  const { content_digest: _contentDigest, authentication_tag: _tag, ...payload } = enrollment
  return payload
}

function signEnrollment(payload: ReturnType<typeof enrollmentPayload>) {
  const content_digest = calculateLengthPrefixedSha256([
    LOCAL_AA_DOMAINS.enrollment,
    canonicalJson(payload),
  ])
  const authenticated = { ...payload, content_digest }
  const authentication_tag = `sha256:${createHmac("sha256", LOCAL_AA_GOLDEN_KEY)
    .update(LOCAL_AA_DOMAINS.enrollmentAuth, "utf8")
    .update(Buffer.from([0]))
    .update(canonicalJson(authenticated), "utf8")
    .digest("hex")}`
  return { ...authenticated, authentication_tag }
}
