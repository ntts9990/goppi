import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { afterEach, describe, expect, it } from "vitest"
import { loadLocalIntegrityKey } from "../../../src/application/live-execution/integrity-key.js"
import { sealOfflineAssessmentLease } from "../../../src/application/offline-assessment/contracts.js"
import { createReviewedAnswerSetRecord } from "../../../src/application/offline-assessment/reviewed-contracts.js"
import {
  prepareReviewedOfflineAssessment,
  reviewPreparedOfflineAssessment,
} from "../../../src/application/offline-assessment/reviewed-preparation.js"
import {
  assessReviewedOperatorAnswerSet,
  compareAuthenticatedStoredOperatorAnswerAssessments,
  inspectReviewedOperatorAnswerAssessment,
} from "../../../src/application/offline-assessment/service.js"
import { createOfflineAssessmentStore } from "../../../src/application/offline-assessment/store.js"
import {
  authorCaseInventory,
  createCaseInventoryReview,
} from "../../../src/case-inventory/authoring.js"
import { createCaseInventoryStore } from "../../../src/case-inventory/storage.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import type { AnyNativeProcessRequest } from "../../../src/runtime/native-contracts.js"
import {
  calculateAnyNativeRequestDigest,
  sealNativeProcessReceipt,
} from "../../../src/runtime/native-contracts.js"
import type { createLocalNativeExecutor } from "../../../src/runtime/native-executor.js"
import { inspectAssessmentVerifierRequest } from "../../../src/verifier/assessment-protocol.js"
import { capturedOutput } from "../../runtime/captured-output.js"
import { materializeLegacyOfflineAssessmentFixture } from "./legacy-fixture-helper.js"
import {
  completedSingleCaseDeclaration,
  createSingleCaseAssessmentFixture,
  SINGLE_CASE_ANSWER,
  SINGLE_CASE_ASSESSMENT_ID,
  singleCaseAuthoringSpec,
} from "./single-case-fixture.js"

const roots = new Set<string>()

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("reviewed one-case assessment service", () => {
  it.each([
    ["container-required", "NATIVE_POLICY_REQUIRES_CONTAINER"],
    ["missing", "NATIVE_POLICY_MISSING"],
    ["invalid", "NATIVE_POLICY_INVALID"],
  ] as const)("refuses %s policy before an intent or verifier start", async (state, code) => {
    const { root } = await fixture()
    await setNativePolicy(root, state)
    const calls: AnyNativeProcessRequest[] = []

    await expect(
      assessReviewedOperatorAnswerSet({
        projectRoot: root,
        assessmentId: SINGLE_CASE_ASSESSMENT_ID,
        createExecutor: executorFactory(calls),
      }),
    ).rejects.toMatchObject({ code })
    expect(calls).toHaveLength(0)
    await expect(
      stat(join(root, `.goppi/offline-assessments/${SINGLE_CASE_ASSESSMENT_ID}/intent.json`)),
    ).rejects.toMatchObject({ code: "ENOENT" })
    await expect(readdir(join(root, ".goppi/native-attempts"))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it("rechecks policy before each reviewed verifier dispatch and preserves the stopped prefix", async () => {
    const { root } = await fixture()
    const calls: AnyNativeProcessRequest[] = []
    const dispatches: number[] = []
    await expect(
      assessReviewedOperatorAnswerSet({
        projectRoot: root,
        assessmentId: SINGLE_CASE_ASSESSMENT_ID,
        createExecutor: executorFactory(calls),
        testHooks: {
          beforeVerifierDispatch: async (ordinal) => {
            dispatches.push(ordinal)
            if (ordinal === 1) await setNativePolicy(root, "container-required")
          },
        },
      }),
    ).rejects.toMatchObject({ code: "NATIVE_POLICY_REQUIRES_CONTAINER" })
    expect(dispatches).toEqual([0, 1])
    expect(calls).toHaveLength(1)
    await expect(
      inspectReviewedOperatorAnswerAssessment({
        projectRoot: root,
        assessmentId: SINGLE_CASE_ASSESSMENT_ID,
      }),
    ).resolves.toMatchObject({
      assessment: {
        view_state: "activity_unknown",
        controls: { controls_matched: 1, controls_unstarted: 1 },
        cases: [],
      },
      invocation: { verifier_process_starts: { observed: 0 } },
    })
  })

  it("executes the reviewed verifier through the real native executor and replays with zero starts", async () => {
    const { root } = await fixture()
    const fresh = await assessReviewedOperatorAnswerSet({
      projectRoot: root,
      assessmentId: SINGLE_CASE_ASSESSMENT_ID,
    })
    expect(fresh).toMatchObject({
      assessment: { terminal_status: "complete" },
      invocation: {
        mode: "new_assessment",
        verifier_process_starts: {
          observed: 3,
          observed_not_started: 0,
          unresolved: 0,
          completeness: "complete",
        },
      },
    })
    await expect(
      assessReviewedOperatorAnswerSet({
        projectRoot: root,
        assessmentId: SINGLE_CASE_ASSESSMENT_ID,
      }),
    ).resolves.toMatchObject({
      assessment: fresh.assessment,
      invocation: {
        mode: "completed_replay",
        verifier_process_starts: { observed: 0, observed_not_started: 0, unresolved: 0 },
      },
    })
  })

  it("executes exactly two controls and one subject, then replays and inspects without starts", async () => {
    const { root } = await fixture()
    const calls: AnyNativeProcessRequest[] = []
    const fresh = await assessReviewedOperatorAnswerSet({
      projectRoot: root,
      assessmentId: SINGLE_CASE_ASSESSMENT_ID,
      createExecutor: executorFactory(calls),
    })

    expect(fresh).toMatchObject({
      assessment: {
        schema: "goppi.reviewed_answer_assessment.v1",
        view_state: "terminal",
        terminal_status: "complete",
        input_binding_authenticated: true,
        inventory_review_authenticated: true,
        control_expectations_authenticated: true,
        assessment_scope: { case_count: 1, comparative_design_available: false },
        controls: { controls_planned: 2, controls_matched: 2 },
        counts: { cases_planned: 1, submissions_provided: 1, binary_true: 1 },
      },
      invocation: {
        mode: "new_assessment",
        verifier_process_starts: { observed: 3, unresolved: 0, completeness: "complete" },
      },
    })
    const requests = calls.map(({ stdin }) => inspectAssessmentVerifierRequest(stdin.content))
    expect(requests.map(({ task }) => task.assistant_output)).toEqual([
      "known correct\n",
      "known wrong\n",
      SINGLE_CASE_ANSWER,
    ])
    for (const request of requests) {
      expect(request).not.toHaveProperty("same_batch")
      expect(request).not.toHaveProperty("split_policy_digest")
      expect(request).not.toHaveProperty("assignment_digest")
      expect(request).not.toHaveProperty("trace_digest")
      expect(request).not.toHaveProperty("evalset_digest")
    }

    await expect(
      assessReviewedOperatorAnswerSet({
        projectRoot: root,
        assessmentId: SINGLE_CASE_ASSESSMENT_ID,
      }),
    ).resolves.toMatchObject({
      assessment: fresh.assessment,
      invocation: { mode: "completed_replay", verifier_process_starts: { observed: 0 } },
    })
    await expect(
      inspectReviewedOperatorAnswerAssessment({
        projectRoot: root,
        assessmentId: SINGLE_CASE_ASSESSMENT_ID,
      }),
    ).resolves.toMatchObject({
      assessment: { action: "show", next_action: "review_terminal_evidence" },
      invocation: { mode: "read_only_inspection", verifier_process_starts: { observed: 0 } },
    })
  })

  it("assesses a second answer against one reused case review without borrowing the first answer review", async () => {
    const { root } = await fixture()
    const verifierBody = await readFile(
      join(dirname(fileURLToPath(import.meta.url)), "fixtures/single-case-verifier.cjs"),
      "utf8",
    )
    const secondId = "reviewed-assessment-two"
    await writeFile(join(root, "answers/second.txt"), SINGLE_CASE_ANSWER, { mode: 0o600 })
    const prepared = await prepareReviewedOfflineAssessment({
      projectRoot: root,
      assessmentId: secondId,
      caseSpec: singleCaseAuthoringSpec(verifierBody),
      finalAnswerPath: "answers/second.txt",
      resources: {
        workload_timeout_ms: 5_000,
        termination_grace_ms: 1_000,
        stdout_bytes: 64 * 1024,
        stderr_bytes: 64 * 1024,
      },
      producerClaim: { id: "operator-result", version: "v1" },
    })
    const declaration = {
      ...(await completedSingleCaseDeclaration(root, prepared.declaration_template_path)),
      reviewer_id: "reviewer-two",
      reviewed_at: "2026-11-03T02:00:00.000Z",
      external_exposure: "known",
      instructions_and_private_material_reviewed: false,
      controls_reviewed: false,
      verifier_source_reviewed: false,
      source_claims_reviewed: false,
    }
    const review = await reviewPreparedOfflineAssessment({
      projectRoot: root,
      assessmentId: secondId,
      declaration,
    })
    expect(review.case_review).toMatchObject({
      reused: true,
      reviewer_id: "reviewer-one",
      decided_at: "2026-11-03T01:00:00.000Z",
    })
    const calls: AnyNativeProcessRequest[] = []
    const result = await assessReviewedOperatorAnswerSet({
      projectRoot: root,
      assessmentId: secondId,
      createExecutor: executorFactory(calls),
    })
    expect(result).toMatchObject({
      assessment: { terminal_status: "complete", counts: { binary_true: 1 } },
      invocation: { verifier_process_starts: { observed: 3 } },
    })
    expect(calls).toHaveLength(3)
  })

  it("blocks the subject without a process start after a control mismatch", async () => {
    const { root } = await fixture()
    const calls: AnyNativeProcessRequest[] = []
    const outcome = await assessReviewedOperatorAnswerSet({
      projectRoot: root,
      assessmentId: SINGLE_CASE_ASSESSMENT_ID,
      createExecutor: executorFactory(calls, true),
    })
    expect(outcome).toMatchObject({
      assessment: {
        terminal_status: "blocked_controls",
        controls: { controls_mismatched: 1 },
        counts: { not_started: 1 },
        cases: [{ reason_code: "not_started_after_control_mismatch" }],
      },
      invocation: { verifier_process_starts: { observed: 2 } },
    })
  })

  it("keeps an unknown control distinct from a wrong binary answer and blocks the subject", async () => {
    const { root } = await fixture()
    const calls: AnyNativeProcessRequest[] = []
    const result = await assessReviewedOperatorAnswerSet({
      projectRoot: root,
      assessmentId: SINGLE_CASE_ASSESSMENT_ID,
      createExecutor: executorFactory(calls, false, (ordinal) =>
        ordinal === 0 ? { kind: "unknown", reason: "insufficient evidence" } : undefined,
      ),
    })
    expect(result).toMatchObject({
      assessment: {
        terminal_status: "blocked_controls",
        controls: { controls_matched: 1, controls_mismatched: 1, controls_operational: 0 },
        counts: { not_started: 1 },
        cases: [{ reason_code: "not_started_after_control_mismatch" }],
      },
      invocation: { verifier_process_starts: { observed: 2 } },
    })
    expect(calls).toHaveLength(2)
  })

  it.each(["unknown", "indeterminate"] as const)(
    "preserves a subject %s outcome without calling it a binary success or failure",
    async (kind) => {
      const { root } = await fixture()
      const result = await assessReviewedOperatorAnswerSet({
        projectRoot: root,
        assessmentId: SINGLE_CASE_ASSESSMENT_ID,
        createExecutor: executorFactory([], false, (ordinal) =>
          ordinal === 2 ? { kind, reason: "insufficient evidence" } : undefined,
        ),
      })
      expect(result).toMatchObject({
        assessment: {
          terminal_status: "complete",
          counts: {
            binary_true: 0,
            binary_false: 0,
            [kind]: 1,
          },
          cases: [{ disposition: `verifier_${kind}`, reason_code: `verifier_${kind}` }],
        },
        invocation: { verifier_process_starts: { observed: 3 } },
      })
    },
  )

  it.each(["already_aborted", "between_controls"] as const)(
    "records reviewed cancellation as operational at %s",
    async (mode) => {
      const { root } = await fixture()
      const controller = new AbortController()
      if (mode === "already_aborted") controller.abort()

      const result = await assessReviewedOperatorAnswerSet({
        projectRoot: root,
        assessmentId: SINGLE_CASE_ASSESSMENT_ID,
        signal: controller.signal,
        ...(mode === "between_controls"
          ? {
              testHooks: {
                afterRow: (ordinal: number) => {
                  if (ordinal === 0) controller.abort()
                },
              },
            }
          : {}),
      })

      expect(result).toMatchObject({
        assessment: {
          view_state: "terminal",
          terminal_status: "partial_operational",
          controls: { controls_mismatched: 0 },
        },
        invocation: {
          verifier_process_starts:
            mode === "already_aborted"
              ? { observed: 0, observed_not_started: 1, unresolved: 0, completeness: "complete" }
              : { observed: 1, observed_not_started: 1, unresolved: 0, completeness: "complete" },
        },
      })
      expect(result.assessment.controls.controls_operational).toBeGreaterThanOrEqual(1)
    },
  )

  it("serializes concurrent reviewed callers for the same assessment identity", async () => {
    const { root } = await fixture()
    let intentReached: (() => void) | undefined
    const published = new Promise<void>((resolve) => {
      intentReached = resolve
    })
    let continueFirst: (() => void) | undefined
    const held = new Promise<void>((resolve) => {
      continueFirst = resolve
    })
    const first = assessReviewedOperatorAnswerSet({
      projectRoot: root,
      assessmentId: SINGLE_CASE_ASSESSMENT_ID,
      createExecutor: executorFactory([]),
      testHooks: {
        afterIntent: async () => {
          intentReached?.()
          await held
        },
      },
    })
    await published

    await expect(
      assessReviewedOperatorAnswerSet({
        projectRoot: root,
        assessmentId: SINGLE_CASE_ASSESSMENT_ID,
        createExecutor: executorFactory([]),
      }),
    ).rejects.toMatchObject({ code: "OFFLINE_ASSESSMENT_ACTIVITY_UNKNOWN" })
    await expect(
      inspectReviewedOperatorAnswerAssessment({
        projectRoot: root,
        assessmentId: SINGLE_CASE_ASSESSMENT_ID,
      }),
    ).resolves.toMatchObject({
      assessment: { view_state: "activity_unknown", cases: [] },
      invocation: { verifier_process_starts: { observed: 0 } },
    })

    continueFirst?.()
    await expect(first).resolves.toMatchObject({
      assessment: { terminal_status: "complete" },
      invocation: { mode: "new_assessment" },
    })
  })

  it("refuses a competing reviewed lease before constructing an executor", async () => {
    const { root } = await fixture()
    const leasePath = join(
      root,
      ".goppi/offline-assessments",
      SINGLE_CASE_ASSESSMENT_ID,
      "lease.json",
    )
    let winnerBytes = ""
    let executorConstructed = false

    await expect(
      assessReviewedOperatorAnswerSet({
        projectRoot: root,
        assessmentId: SINGLE_CASE_ASSESSMENT_ID,
        createExecutor: (() => {
          executorConstructed = true
          throw new Error("a losing lease must not construct an executor")
        }) as typeof createLocalNativeExecutor,
        testHooks: {
          instanceId: "00000000-0000-4000-8000-000000000002",
          afterIntent: async () => {
            const key = await loadLocalIntegrityKey(root, { create: false })
            const store = createOfflineAssessmentStore({
              projectRoot: root,
              assessmentId: SINGLE_CASE_ASSESSMENT_ID,
              key,
              budget: { remainingBytes: 1024 * 1024 },
            })
            const intent = await store.readReviewedIntent()
            if (intent === undefined) throw new Error("expected reviewed intent")
            await store.writeLease(
              sealOfflineAssessmentLease(
                {
                  schema: "goppi.offline_answer_assessment_lease.v1",
                  assessment_id: SINGLE_CASE_ASSESSMENT_ID,
                  intent_digest: intent.content_digest,
                  owner: {
                    pid: process.pid,
                    hostname: "competing-owner",
                    instance_id: "00000000-0000-4000-8000-000000000001",
                  },
                },
                key,
              ),
            )
            winnerBytes = await readFile(leasePath, "utf8")
          },
        },
      }),
    ).rejects.toMatchObject({ code: "OFFLINE_ASSESSMENT_ACTIVITY_UNKNOWN" })
    expect(executorConstructed).toBe(false)
    expect(winnerBytes).not.toBe("")
    expect(await readFile(leasePath, "utf8")).toBe(winnerBytes)
  })

  it.each(["afterResult", "afterRelease"] as const)(
    "keeps a reviewed %s prefix unresolved and never replays it",
    async (hook) => {
      const { root } = await fixture()
      const calls: AnyNativeProcessRequest[] = []
      await expect(
        assessReviewedOperatorAnswerSet({
          projectRoot: root,
          assessmentId: SINGLE_CASE_ASSESSMENT_ID,
          createExecutor: executorFactory(calls),
          testHooks: {
            [hook]: () => {
              throw new Error(`interrupted ${hook}`)
            },
          },
        }),
      ).rejects.toMatchObject({ code: "OFFLINE_ASSESSMENT_ARTIFACT_INVALID" })
      expect(calls).toHaveLength(3)

      await expect(
        inspectReviewedOperatorAnswerAssessment({
          projectRoot: root,
          assessmentId: SINGLE_CASE_ASSESSMENT_ID,
        }),
      ).resolves.toMatchObject({
        assessment: {
          view_state: "activity_unknown",
          cases: [],
          next_action: "investigate_unresolved_activity",
        },
        invocation: { mode: "read_only_inspection", verifier_process_starts: { observed: 0 } },
      })
      await expect(
        assessReviewedOperatorAnswerSet({
          projectRoot: root,
          assessmentId: SINGLE_CASE_ASSESSMENT_ID,
          createExecutor: executorFactory(calls),
        }),
      ).rejects.toMatchObject({ code: "OFFLINE_ASSESSMENT_ACTIVITY_UNKNOWN" })
      expect(calls).toHaveLength(3)
    },
  )

  it("keeps reviewed private answer and verifier canaries out of public and row evidence", async () => {
    const verifierCanary = "REVIEWED_PRIVATE_VERIFIER_CANARY"
    const { root } = await fixture(`// ${verifierCanary}\nmodule.exports = () => true\n`)
    const outcome = await assessReviewedOperatorAnswerSet({
      projectRoot: root,
      assessmentId: SINGLE_CASE_ASSESSMENT_ID,
      createExecutor: executorFactory([]),
    })
    const rowRoot = join(root, ".goppi/offline-assessments", SINGLE_CASE_ASSESSMENT_ID, "rows")
    const rowText = (
      await Promise.all(
        (await readdir(rowRoot)).map((name) => readFile(join(rowRoot, name), "utf8")),
      )
    ).join("\n")
    for (const canary of [SINGLE_CASE_ANSWER, verifierCanary, "private expected material"]) {
      expect(JSON.stringify(outcome.assessment)).not.toContain(canary)
      expect(rowText).not.toContain(canary)
    }
  })

  it("treats an unknown reviewed process outcome after start as unresolved activity", async () => {
    const { root } = await fixture()
    const calls: AnyNativeProcessRequest[] = []
    await expect(
      assessReviewedOperatorAnswerSet({
        projectRoot: root,
        assessmentId: SINGLE_CASE_ASSESSMENT_ID,
        createExecutor: unknownAfterStartExecutor(calls),
      }),
    ).rejects.toMatchObject({ code: "OFFLINE_ASSESSMENT_ACTIVITY_UNKNOWN" })
    expect(calls).toHaveLength(1)
    await expect(
      inspectReviewedOperatorAnswerAssessment({
        projectRoot: root,
        assessmentId: SINGLE_CASE_ASSESSMENT_ID,
      }),
    ).resolves.toMatchObject({
      assessment: { view_state: "activity_unknown", cases: [] },
      invocation: { verifier_process_starts: { observed: 0 } },
    })
  })

  it("reports a cross-kind assessment alias as an identity conflict before new work", async () => {
    const root = await materializeLegacyOfflineAssessmentFixture()
    roots.add(root)
    const calls: AnyNativeProcessRequest[] = []
    await expect(
      assessReviewedOperatorAnswerSet({
        projectRoot: root,
        assessmentId: "legacy-v1-terminal",
        createExecutor: executorFactory(calls),
      }),
    ).rejects.toMatchObject({ code: "OFFLINE_ASSESSMENT_IDENTITY_CONFLICT" })
    expect(calls).toHaveLength(0)
  })

  it("refuses a mixed historical/reviewed comparison without rerunning either assessment", async () => {
    const root = await materializeLegacyOfflineAssessmentFixture()
    roots.add(root)
    await setNativePolicy(root, "allowed")
    await mkdir(join(root, "answers"), { mode: 0o700 })
    await writeFile(join(root, "answers/final.txt"), SINGLE_CASE_ANSWER, { mode: 0o600 })
    const verifierBody = await readFile(
      join(dirname(fileURLToPath(import.meta.url)), "fixtures/single-case-verifier.cjs"),
      "utf8",
    )
    const reviewedId = "reviewed-for-mixed"
    const prepared = await prepareReviewedOfflineAssessment({
      projectRoot: root,
      assessmentId: reviewedId,
      caseSpec: singleCaseAuthoringSpec(verifierBody),
      finalAnswerPath: "answers/final.txt",
      resources: {
        workload_timeout_ms: 5_000,
        termination_grace_ms: 1_000,
        stdout_bytes: 64 * 1024,
        stderr_bytes: 64 * 1024,
      },
      producerClaim: { id: "operator-result", version: "v1" },
    })
    await reviewPreparedOfflineAssessment({
      projectRoot: root,
      assessmentId: reviewedId,
      declaration: await completedSingleCaseDeclaration(root, prepared.declaration_template_path),
    })
    const calls: AnyNativeProcessRequest[] = []
    await assessReviewedOperatorAnswerSet({
      projectRoot: root,
      assessmentId: reviewedId,
      createExecutor: executorFactory(calls),
    })
    for (const historicalId of ["legacy-v1-terminal", "legacy-v1-partial"] as const)
      for (const [baselineAssessmentId, candidateAssessmentId] of [
        [historicalId, reviewedId],
        [reviewedId, historicalId],
      ] as const)
        await expect(
          compareAuthenticatedStoredOperatorAnswerAssessments({
            projectRoot: root,
            baselineAssessmentId,
            candidateAssessmentId,
          }),
        ).rejects.toMatchObject({ code: "ASSESSMENT_COMPARISON_VERSION_MISMATCH" })
    expect(calls).toHaveLength(3)
  })

  it.each(["multiple", "scalar"] as const)(
    "preserves the explicit %s capability refusal before verifier publication",
    async (mode) => {
      const { root } = await fixture()
      await installUnsupportedInventory(root, mode)
      await expect(
        assessReviewedOperatorAnswerSet({
          projectRoot: root,
          assessmentId: SINGLE_CASE_ASSESSMENT_ID,
        }),
      ).rejects.toMatchObject({
        code:
          mode === "multiple"
            ? "ASSESSMENT_CASE_COUNT_UNSUPPORTED"
            : "ASSESSMENT_OUTCOME_UNSUPPORTED",
      })
      await expect(
        readFile(
          join(root, ".goppi/offline-assessments", SINGLE_CASE_ASSESSMENT_ID, "intent.json"),
        ),
      ).rejects.toMatchObject({ code: "ENOENT" })
      await expect(readdir(join(root, ".goppi/native-attempts"))).rejects.toMatchObject({
        code: "ENOENT",
      })
    },
  )

  it("reports activity unknown after interruption and never resumes the partial lifecycle", async () => {
    const { root } = await fixture()
    await expect(
      assessReviewedOperatorAnswerSet({
        projectRoot: root,
        assessmentId: SINGLE_CASE_ASSESSMENT_ID,
        createExecutor: executorFactory([]),
        testHooks: {
          afterRow: (ordinal) => (ordinal === 0 ? Promise.reject(new Error("stop")) : undefined),
        },
      }),
    ).rejects.toMatchObject({ code: "OFFLINE_ASSESSMENT_ARTIFACT_INVALID" })
    await expect(
      assessReviewedOperatorAnswerSet({
        projectRoot: root,
        assessmentId: SINGLE_CASE_ASSESSMENT_ID,
      }),
    ).rejects.toMatchObject({ code: "OFFLINE_ASSESSMENT_ACTIVITY_UNKNOWN" })
    await expect(
      inspectReviewedOperatorAnswerAssessment({
        projectRoot: root,
        assessmentId: SINGLE_CASE_ASSESSMENT_ID,
      }),
    ).resolves.toMatchObject({
      assessment: {
        view_state: "activity_unknown",
        next_action: "investigate_unresolved_activity",
      },
      invocation: { verifier_process_starts: { observed: 0 } },
    })
  })

  it("refuses authenticated preparation tampering before starting verifier work", async () => {
    const { root } = await fixture()
    const path = join(
      root,
      `.goppi/offline-assessments/${SINGLE_CASE_ASSESSMENT_ID}/reviewed-spec.json`,
    )
    const original = await readFile(path, "utf8")
    await writeFile(path, original.replace('"reviewer-one"', '"reviewer-two"'))
    await expect(
      assessReviewedOperatorAnswerSet({
        projectRoot: root,
        assessmentId: SINGLE_CASE_ASSESSMENT_ID,
      }),
    ).rejects.toMatchObject({ code: "OFFLINE_ASSESSMENT_ARTIFACT_INVALID" })
    await expect(readdir(join(root, ".goppi/native-attempts"))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it.each([
    "private-capture.json",
    "input-binding.json",
    "reviewed-spec.json",
    "inventory/private.json",
    "inventory/review.json",
  ] as const)("refuses stored read after %s is corrupted", async (artifact) => {
    const { root } = await fixture()
    const calls: AnyNativeProcessRequest[] = []
    await assessReviewedOperatorAnswerSet({
      projectRoot: root,
      assessmentId: SINGLE_CASE_ASSESSMENT_ID,
      createExecutor: executorFactory(calls),
    })
    expect(calls).toHaveLength(3)
    const path = artifact.startsWith("inventory/")
      ? join(root, ".goppi/case-inventory/by-id/reviewed-inventory-one", artifact.slice(10))
      : join(root, ".goppi/offline-assessments", SINGLE_CASE_ASSESSMENT_ID, artifact)
    await writeFile(path, '{"tampered":true}\n', { mode: 0o600 })

    await expect(
      inspectReviewedOperatorAnswerAssessment({
        projectRoot: root,
        assessmentId: SINGLE_CASE_ASSESSMENT_ID,
      }),
    ).rejects.toMatchObject({ code: "OFFLINE_ASSESSMENT_ARTIFACT_INVALID" })
    await expect(
      assessReviewedOperatorAnswerSet({
        projectRoot: root,
        assessmentId: SINGLE_CASE_ASSESSMENT_ID,
        createExecutor: executorFactory(calls),
      }),
    ).rejects.toMatchObject({ code: "OFFLINE_ASSESSMENT_ARTIFACT_INVALID" })
    expect(calls).toHaveLength(3)
  })
})

async function fixture(verifierBody?: string) {
  const value = await createSingleCaseAssessmentFixture({
    ...(verifierBody === undefined ? {} : { verifierBody }),
  })
  roots.add(value.root)
  return value
}

async function installUnsupportedInventory(root: string, mode: "multiple" | "scalar") {
  const key = await loadLocalIntegrityKey(root, { create: false })
  const budget = { remainingBytes: 64 * 1024 * 1024 }
  const inventoryStore = createCaseInventoryStore({ projectRoot: root, key, budget })
  const controls = (caseId: string) =>
    [
      { control_id: `${caseId}-true`, assistant_output: "known correct\n", expected_binary: true },
      { control_id: `${caseId}-false`, assistant_output: "known wrong\n", expected_binary: false },
    ] as const
  const caseInput = (caseId: string) => ({
    case_id: caseId,
    family: "unsupported-fixture",
    source_group: null,
    source: { kind: "synthetic" as const, reference: `fixture/${caseId}` },
    instruction: "Return the reviewed answer.",
    private_material: "private expected material\n",
    controls: controls(caseId),
  })
  const authored = authorCaseInventory(
    {
      schema: "goppi.case_inventory_authoring_spec.v1",
      inventory_id: `unsupported-${mode}`,
      created_at: "2026-11-03T00:00:00.000Z",
      classification: "synthetic_fixture",
      verifier: {
        verifier_id: "reviewed-neutral-verifier",
        outcome: mode === "scalar" ? "scalar" : "binary",
        protocol: "json_stdio_assessment_v1",
        verifier_body: "module.exports = () => true\n",
      },
      cases:
        mode === "multiple"
          ? [caseInput("case-one"), caseInput("case-two")]
          : [caseInput("case-one")],
    },
    key,
  )
  await inventoryStore.writeInventory(authored)
  const review = createCaseInventoryReview(
    authored,
    {
      schema: "goppi.case_inventory_review_input.v1",
      inventory_id: authored.inventory.inventory_id,
      inventory_digest: authored.inventory.content_digest,
      private_closure_tag: authored.inventory.private_closure_tag,
      case_ids: authored.inventory.cases.map(({ case_id }) => case_id),
      reviewer_id: "reviewer-one",
      decided_at: "2026-11-03T01:00:00.000Z",
      decision: "approved",
      review_scope: {
        instructions_and_private_material_reviewed: true,
        controls_reviewed: true,
        verifier_source_reviewed: true,
        source_claims_reviewed: true,
      },
      exposure: { subject_answer_seen_before_decision: true, external_exposure: "unknown" },
    },
    key,
  )
  await inventoryStore.writeReview(review)
  const assessmentStore = createOfflineAssessmentStore({
    projectRoot: root,
    assessmentId: SINGLE_CASE_ASSESSMENT_ID,
    key,
    budget,
  })
  const originalRecord = await assessmentStore.readReviewedSpec()
  if (originalRecord === undefined) throw new Error("missing reviewed fixture spec")
  const replacement = createReviewedAnswerSetRecord(
    {
      schema: "goppi.reviewed_answer_set_record.v1",
      spec: {
        ...originalRecord.spec,
        case_source: {
          kind: "reviewed_inventory",
          inventory_id: authored.inventory.inventory_id,
          inventory_digest: authored.inventory.content_digest,
          private_closure_tag: authored.inventory.private_closure_tag,
          review_receipt_tag: review.authentication_tag,
        },
      },
      reviewer_id: originalRecord.reviewer_id,
      reviewed_at: originalRecord.reviewed_at,
      review_scope: originalRecord.review_scope,
      review_exposure: originalRecord.review_exposure,
    },
    key,
  )
  await rm(join(root, assessmentStore.paths.reviewedSpec), { force: true })
  await assessmentStore.writeReviewedSpec(replacement)
}

function executorFactory(
  calls: AnyNativeProcessRequest[],
  forceTrue = false,
  outcomeByOrdinal?: (ordinal: number) => Readonly<Record<string, unknown>> | undefined,
): typeof createLocalNativeExecutor {
  return (() => ({
    execute: async (request: AnyNativeProcessRequest) => {
      calls.push(request)
      const parsed = inspectAssessmentVerifierRequest(request.stdin.content)
      const value =
        forceTrue ||
        parsed.task.assistant_output === "known correct\n" ||
        parsed.task.assistant_output === SINGLE_CASE_ANSWER
      const stdout = canonicalJson({
        schema: "goppi.assessment_verifier_response.v1",
        request_digest: parsed.request_digest,
        verifier_runtime_digest: parsed.verifier.runtime_digest,
        outcome: outcomeByOrdinal?.(calls.length - 1) ?? { kind: "binary", value },
      })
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
            digest: `sha256:${"6".repeat(64)}`,
            truncated: false,
          },
          stderr: { bytes: 0, digest: `sha256:${"7".repeat(64)}`, truncated: false },
          observed_started_at: "2026-11-03T02:00:00.000Z",
          observed_finished_at: "2026-11-03T02:00:01.000Z",
          duration_ms: 1_000,
        }),
      }
    },
    recover: async () => ({
      kind: "unavailable" as const,
      code: "INVALID_REQUEST" as const,
      retryable: false,
    }),
  })) as typeof createLocalNativeExecutor
}

function unknownAfterStartExecutor(
  calls: AnyNativeProcessRequest[],
): typeof createLocalNativeExecutor {
  return ((input) => {
    const delegate = executorFactory(calls)(input)
    return {
      ...delegate,
      execute: async (request, options) => {
        const observed = await delegate.execute(request, options)
        if (observed.kind !== "observed") return observed
        const { content_digest: _digest, ...payload } = observed.receipt
        return {
          ...observed,
          process: {
            kind: "spawn_error" as const,
            code: "EIO",
            stdout: "" as const,
            stderr: "" as const,
          },
          receipt: sealNativeProcessReceipt({
            ...payload,
            termination_reason: "outcome_unknown_after_start",
            exit_code: null,
            exit_signal: null,
            output_available: false,
            stdout: { bytes: 0, digest: null, truncated: false },
            stderr: { bytes: 0, digest: null, truncated: false },
          }),
        }
      },
    }
  }) as typeof createLocalNativeExecutor
}

async function setNativePolicy(
  root: string,
  state: "allowed" | "container-required" | "missing" | "invalid",
): Promise<void> {
  const path = join(root, ".goppi/policy.json")
  if (state === "missing") return rm(path)
  await writeFile(
    path,
    state === "invalid"
      ? "{\n"
      : JSON.stringify({
          schema: "goppi.policy.v1",
          scheduler: { enabled: false },
          sandbox: { container_required_for_automation: state === "container-required" },
        }),
    { mode: 0o600 },
  )
}
