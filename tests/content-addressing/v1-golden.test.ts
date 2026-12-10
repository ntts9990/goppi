import { createHash } from "node:crypto"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { adaptPiJson } from "../../src/adapters/pi-json.js"
import {
  approveEvalset,
  draftEvalset,
  partitionEvalset as loadPartition,
  showEvalsetAuthoring,
} from "../../src/application/evalset.js"
import {
  createOfflineAssessmentCommandOutput,
  OfflineAssessmentCommandOutputSchema,
} from "../../src/application/offline-assessment/command-output.js"
import { calculateTraceDigest } from "../../src/binding/trace-digest.js"
import { calculateVerifierEvidenceDigest } from "../../src/binding/verifier-evidence-digest.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../src/content-addressing/length-prefixed-sha256.js"
import { EvalTraceSchema } from "../../src/contracts/trace.js"
import {
  calculateAssignmentDigest,
  calculateEvalsetDigest,
  calculateSplitPolicyDigest,
} from "../../src/evalset/digests.js"
import { partitionEvalset } from "../../src/evalset/split.js"
import { createSyntheticPrivateConfirmArtifact } from "../fixtures/pilot/private-confirm.js"
import { createSyntheticPilotEvalset } from "../fixtures/pilot/synthetic-evalset.js"
import {
  V1_APPROVAL_RECEIPT_BYTES,
  V1_APPROVAL_RECEIPT_DIGEST,
  V1_APPROVED_PILOT_DRAFT_DIGEST,
  V1_APPROVED_PILOT_STORED_BYTES_SHA256,
  V1_ASSIGNMENT_DIGEST,
  V1_DIGEST_PARTS,
  V1_DIGEST_PARTS_INPUT,
  V1_EVALSET_DIGEST,
  V1_EVALSET_INPUT,
  V1_MUTATED_TRACE_DIGEST,
  V1_NORMALIZED_ADAPTER_TRACE_JSON,
  V1_OFFLINE_ASSESSMENT_COMMAND_OUTPUTS,
  V1_PARTITION_RECEIPT,
  V1_PI_JSON_EVENTS,
  V1_PI_TRACE_CONTEXT,
  V1_REVIEWED_EXPLORE_CASE_IDS,
  V1_SPLIT_POLICY,
  V1_SPLIT_POLICY_DIGEST,
  V1_TRACE_DIGEST,
  V1_VERIFIER_EVIDENCE_DIGEST,
  V1_VERIFIER_EVIDENCE_DIGEST_INPUT,
} from "./fixtures/v1-golden.js"

describe("v1 content-addressing golden vectors", () => {
  it("preserves every serialized digest and partition receipt", () => {
    // Given
    const expected = V1_PARTITION_RECEIPT

    // When
    const actualReceipt = partitionEvalset(V1_EVALSET_INPUT).receipt

    // Then
    expect(calculateLengthPrefixedSha256(V1_DIGEST_PARTS_INPUT)).toBe(V1_DIGEST_PARTS)
    expect(calculateSplitPolicyDigest(V1_SPLIT_POLICY)).toBe(V1_SPLIT_POLICY_DIGEST)
    expect(calculateEvalsetDigest(V1_EVALSET_INPUT)).toBe(V1_EVALSET_DIGEST)
    expect(
      calculateAssignmentDigest(
        V1_EVALSET_DIGEST,
        V1_SPLIT_POLICY_DIGEST,
        V1_PARTITION_RECEIPT.assignments,
      ),
    ).toBe(V1_ASSIGNMENT_DIGEST)
    expect(actualReceipt).toEqual(expected)
  })

  it("preserves approved evalset storage bytes and reviewed explore order", async () => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "goppi-v1-approved-golden-"))
    try {
      const projectFile = join(root, "goppi.json")
      await writeFile(projectFile, "{}\n", "utf8")
      const evalset = createSyntheticPilotEvalset()
      const draft = await draftEvalset({
        projectFile,
        evalset,
        privateConfirm: createSyntheticPrivateConfirmArtifact(),
      })

      // When
      const approved = await approveEvalset({
        projectFile,
        draft_digest: draft.content_digest,
        reviewer_id: "reviewer-42",
        leakage_checklist: {
          no_solution_diffs: true,
          no_hidden_verifier_in_authoring: true,
          split_fixed_before_candidate_results: true,
          private_confirm_separated: true,
        },
        case_ids: evalset.cases.map(({ case_id: caseId }) => caseId),
        decided_at: "2026-08-27T12:00:00.000Z",
      })
      const partition = await loadPartition({ projectFile, draft_digest: draft.content_digest })
      const authoring = await showEvalsetAuthoring({
        projectFile,
        draft_digest: draft.content_digest,
      })
      const digestName = draft.content_digest.slice("sha256:".length)
      const approvedRoot = join(root, ".goppi", "evalset", "approved", digestName)
      const stored = {
        draft: {
          path: join(root, ".goppi", "evalset", "draft", `${digestName}.json`),
          value: draft,
        },
        evalset: { path: join(approvedRoot, "evalset.json"), value: evalset },
        approval: { path: join(approvedRoot, "approval-receipt.json"), value: approved.receipt },
        partition: { path: join(approvedRoot, "partition-receipt.json"), value: partition },
        authoring: { path: join(approvedRoot, "authoring.json"), value: authoring },
      } as const

      // Then
      expect(draft.content_digest).toBe(V1_APPROVED_PILOT_DRAFT_DIGEST)
      expect(approved.receipt.content_digest).toBe(V1_APPROVAL_RECEIPT_DIGEST)
      expect(authoring.cases.map(({ case_id: caseId }) => caseId)).toEqual(
        V1_REVIEWED_EXPLORE_CASE_IDS,
      )
      for (const [name, artifact] of Object.entries(stored)) {
        const bytes = await readFile(artifact.path, "utf8")
        expect(bytes).toBe(`${canonicalJson(artifact.value)}\n`)
        expect(rawSha256(bytes)).toBe(
          V1_APPROVED_PILOT_STORED_BYTES_SHA256[
            name as keyof typeof V1_APPROVED_PILOT_STORED_BYTES_SHA256
          ],
        )
      }
      expect(await readFile(stored.approval.path, "utf8")).toBe(V1_APPROVAL_RECEIPT_BYTES)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("preserves the Pi adapter serialization and trace digest", () => {
    // Given
    const expectedJson = V1_NORMALIZED_ADAPTER_TRACE_JSON

    // When
    const trace = adaptPiJson(V1_PI_TRACE_CONTEXT, V1_PI_JSON_EVENTS)

    // Then
    expect(JSON.stringify(trace)).toBe(expectedJson)
    expect(calculateTraceDigest(trace)).toBe(V1_TRACE_DIGEST)
  })

  it("preserves verifier-evidence content addressing", () => {
    // Given
    const input = V1_VERIFIER_EVIDENCE_DIGEST_INPUT

    // When
    const digest = calculateVerifierEvidenceDigest(input)

    // Then
    expect(digest).toBe(V1_VERIFIER_EVIDENCE_DIGEST)
  })

  it.each(V1_OFFLINE_ASSESSMENT_COMMAND_OUTPUTS)(
    "preserves the $mode offline assessment command output bytes",
    ({ mode, bytes, digest }) => {
      // Given
      const parsed: unknown = JSON.parse(bytes)

      // When
      const existing = OfflineAssessmentCommandOutputSchema.parse(parsed)
      const output = createOfflineAssessmentCommandOutput({
        assessment: existing.assessment,
        invocation: existing.invocation,
      })

      // Then
      expect(output.invocation.mode).toBe(mode)
      expect(canonicalJson(output)).toBe(bytes)
      expect(rawSha256(canonicalJson(output))).toBe(digest)
    },
  )

  it("normalizes fixed trace permutations without hiding semantic mutations", () => {
    // Given
    const parsed: unknown = JSON.parse(V1_NORMALIZED_ADAPTER_TRACE_JSON)
    const trace = EvalTraceSchema.parse(parsed)
    const resourceSpan = trace.resourceSpans[0]
    const scopeSpan = resourceSpan?.scopeSpans[0]
    if (resourceSpan === undefined || scopeSpan === undefined) {
      throw new Error("v1 golden trace must contain one resource span and scope span")
    }
    const permuted = {
      schema: trace.schema,
      resourceSpans: [
        {
          resource: { attributes: [...resourceSpan.resource.attributes].reverse() },
          scopeSpans: [
            {
              spans: [...scopeSpan.spans].reverse().map((span) => ({
                ...span,
                attributes: [...span.attributes].reverse(),
              })),
            },
          ],
        },
      ],
    }
    const mutated = {
      schema: trace.schema,
      resourceSpans: [
        {
          resource: resourceSpan.resource,
          scopeSpans: [
            {
              spans: scopeSpan.spans.map((span, index) =>
                index === 0 ? { ...span, spanId: "b697ddad02bc65d3db95715610839004" } : span,
              ),
            },
          ],
        },
      ],
    }

    // When
    const permutedDigest = calculateTraceDigest(permuted)
    const mutatedDigest = calculateTraceDigest(mutated)

    // Then
    expect(permutedDigest).toBe(V1_TRACE_DIGEST)
    expect(mutatedDigest).toBe(V1_MUTATED_TRACE_DIGEST)
    expect(mutatedDigest).not.toBe(V1_TRACE_DIGEST)
  })
})

function rawSha256(bytes: string): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`
}
