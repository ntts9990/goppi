import { describe, expect, expectTypeOf, it } from "vitest"
import type {
  ArmExecutionInput,
  FinalArmExecutionInput,
  FinalArmExecutionResult,
  FinalArmParsedOutcomeFact,
  FinalArmProcessFact,
  FinalArmUnitTerminalFact,
} from "../../../src/application/live-execution/arm-execution-contracts.js"
import {
  assertFinalArmVerifierRequestsAdmissible,
  createFinalArmPendingVerifierExpected,
  type FinalArmVerifierPreflightInput,
  inspectFinalArmVerifierRequest,
} from "../../../src/application/live-execution/arm-verifier-preflight.js"
import type { LocalDockerStageError } from "../../../src/application/live-execution/paired-errors.js"
import {
  deriveFinalVerifierArmRunId,
  type FinalVerifierEvidenceBundle,
  type FinalVerifierEvidenceOutcome,
} from "../../../src/binding/final-verifier-evidence.js"
import type { HarnessManifest } from "../../../src/contracts/common.js"
import type { LocalPrivateCase } from "../../../src/evalset/local-authoring.js"
import { calculateVerifierLogicDigest } from "../../../src/evalset/private-explore-contracts.js"
import { calculateHarnessManifestDigest } from "../../../src/proposals/digests.js"
import {
  calculateLocalVerifierInstructionDigest,
  type FinalVerifierExpectedV2,
} from "../../../src/verifier/local-protocol.js"
import { calculateNativeVerifierRuntimeDigest } from "../../../src/verifier/native-runtime-identity.js"

describe("final arm contracts", () => {
  it("keeps development and final inputs statically disjoint", () => {
    expectTypeOf<ArmExecutionInput>().not.toMatchTypeOf<FinalArmExecutionInput>()
    expectTypeOf<ArmExecutionInput["verifierVariantIds"]>().toEqualTypeOf<readonly string[]>()
    expectTypeOf<ArmExecutionInput["runnerStartIndex"]>().toEqualTypeOf<number | undefined>()
    expectTypeOf<FinalArmExecutionInput["verifierVariantIds"]>().toEqualTypeOf<undefined>()
    expectTypeOf<FinalArmExecutionInput["recordResumeReplay"]>().toEqualTypeOf<undefined>()
    expectTypeOf<FinalArmExecutionInput["privateEnvironment"]>().toEqualTypeOf<undefined>()
    expectTypeOf<
      FinalArmExecutionInput["runner"]["profile"]
    >().toEqualTypeOf<"deterministic_node_conformance">()
    expectTypeOf<FinalArmExecutionResult>().toMatchTypeOf<
      | Readonly<{ kind: "completed"; arm: string; bundle: FinalVerifierEvidenceBundle }>
      | Readonly<{
          kind: "stopped"
          arm: string
          reason: "budget" | "partial"
          limitation: string
          partialOutcomes: readonly FinalVerifierEvidenceOutcome[]
        }>
    >()
    expectTypeOf<
      NonNullable<FinalArmProcessFact["expectedPublicIdentity"]>
    >().toEqualTypeOf<FinalVerifierExpectedV2>()
    expectTypeOf<
      Extract<FinalArmParsedOutcomeFact["outcome"]["outcome"], { kind: "unknown" }>["reason"]
    >().toEqualTypeOf<string>()
    expectTypeOf<
      NonNullable<
        Extract<FinalArmUnitTerminalFact, { terminalKind: "verifier_result" }>["safeSourceOutcome"]
      >
    >().toEqualTypeOf<FinalArmParsedOutcomeFact["outcome"]>()
  })

  it("constructs and canonically inspects a strict final request with no development identity", () => {
    const fixture = finalFixture()
    const expected = createFinalArmPendingVerifierExpected(
      fixture.input,
      fixture.privateCase,
      digest("trace"),
    )

    expect(expected).toMatchObject({
      schema: "goppi.final_verifier_outcome.v1",
      data_role: "final",
      split: "sealed_test",
      context_digest: fixture.input.finalMaterial.context.source_context_digest,
      version_config_digest: fixture.input.finalMaterial.context.versions[1]?.config_digest,
      verifier_runtime_digest: fixture.runtimeDigest,
    })
    expect(expected).not.toHaveProperty("evalset_digest")
    expect(expected).not.toHaveProperty("split_policy_digest")
    expect(expected).not.toHaveProperty("assignment_digest")

    const inspected = inspectFinalArmVerifierRequest(
      fixture.input,
      fixture.privateCase,
      "answer",
      expected,
    )
    expect(inspected).toMatchObject({ overflow: "none", expected })
    expect(() => assertFinalArmVerifierRequestsAdmissible(fixture.input)).not.toThrow()
  })

  it("rejects a final context whose committed runtime cannot execute the verifier", () => {
    const fixture = finalFixture()
    const mismatched = {
      ...fixture.input,
      finalMaterial: {
        context: {
          ...fixture.input.finalMaterial.context,
          cases: fixture.input.finalMaterial.context.cases.map((studyCase) => ({
            ...studyCase,
            verifier_runtime_digest: digest("different-runtime"),
          })),
        },
      },
    } satisfies FinalArmVerifierPreflightInput<"H1", 1>
    expect(() =>
      createFinalArmPendingVerifierExpected(mismatched, fixture.privateCase, digest("trace")),
    ).toThrow(
      expect.objectContaining<Partial<LocalDockerStageError>>({
        code: "PRIVATE_CASE_IDENTITY_MISMATCH",
      }),
    )
  })

  it("rejects an instruction substituted after final context binding", () => {
    const fixture = finalFixture()
    const substituted = {
      ...fixture.input,
      privateCases: [{ ...fixture.privateCase, instruction: "substituted private task" }],
    } satisfies FinalArmVerifierPreflightInput<"H1", 1>

    expect(() => assertFinalArmVerifierRequestsAdmissible(substituted)).toThrow(
      expect.objectContaining<Partial<LocalDockerStageError>>({
        code: "PRIVATE_CASE_IDENTITY_MISMATCH",
      }),
    )
  })

  it("rejects a run ID that is not derived from the final context and arm", () => {
    const fixture = finalFixture()
    const mismatched = {
      ...fixture.input,
      identity: { ...fixture.input.identity, evidenceRunId: digest("wrong-run") },
    } satisfies FinalArmVerifierPreflightInput<"H1", 1>

    expect(() =>
      createFinalArmPendingVerifierExpected(mismatched, fixture.privateCase, digest("trace")),
    ).toThrow(
      expect.objectContaining<Partial<LocalDockerStageError>>({
        code: "PRIVATE_CASE_IDENTITY_MISMATCH",
      }),
    )
  })

  it("rejects a substituted harness manifest before any final request is admitted", () => {
    const fixture = finalFixture()
    const mismatched = {
      ...fixture.input,
      identity: {
        ...fixture.input.identity,
        harness: {
          ...fixture.input.identity.harness,
          manifest: { ...harnessManifest, memory: digest("substituted-memory") },
        },
      },
    } satisfies FinalArmVerifierPreflightInput<"H1", 1>

    expect(() => assertFinalArmVerifierRequestsAdmissible(mismatched)).toThrow(
      expect.objectContaining<Partial<LocalDockerStageError>>({
        code: "PRIVATE_CASE_IDENTITY_MISMATCH",
      }),
    )
  })

  it("rejects a paid final runner before inspecting any private case", () => {
    const fixture = finalFixture()
    const paidRunner = {
      ...fixture.input,
      privateCases: [],
      runner: { ...fixture.input.runner, profile: "pi_1_5_0" },
    } as unknown as FinalArmVerifierPreflightInput<"H1", 1>

    expect(() => assertFinalArmVerifierRequestsAdmissible(paidRunner)).toThrow(
      expect.objectContaining<Partial<LocalDockerStageError>>({ code: "EXECUTION_CONFLICT" }),
    )
  })

  it.each([
    ["runner resume", { runnerStartIndex: 1 }],
    ["caller verifier variants", { verifierVariantIds: ["H1"] }],
    ["transport port", { transportWait: { probe: async () => true } }],
    ["resume replay sink", { recordResumeReplay: () => undefined }],
    ["transport wait sink", { recordTransportWait: () => undefined }],
    ["private environment", { privateEnvironment: () => ({ TOKEN: "secret" }) }],
  ])("rejects a forged final %s parameter", (_name, extra) => {
    const fixture = finalFixture()
    const forged = { ...fixture.input, ...extra } as unknown as FinalArmVerifierPreflightInput<
      "H1",
      1
    >

    expect(() => assertFinalArmVerifierRequestsAdmissible(forged)).toThrow(
      expect.objectContaining<Partial<LocalDockerStageError>>({ code: "EXECUTION_CONFLICT" }),
    )
  })

  it("rejects dirty final replay and transport ledger state", () => {
    const fixture = finalFixture()
    const forged = {
      ...fixture.input,
      budgetLedger: {
        ...fixture.input.budgetLedger,
        pendingTransportOutage: "outage-1",
        transportFailures: 1,
        recordedAttempts: new Map(),
      },
    } as unknown as FinalArmVerifierPreflightInput<"H1", 1>

    expect(() => assertFinalArmVerifierRequestsAdmissible(forged)).toThrow(
      expect.objectContaining<Partial<LocalDockerStageError>>({ code: "EXECUTION_CONFLICT" }),
    )
  })

  it("rejects runner and verifier attempt ID collisions before request construction", () => {
    const fixture = finalFixture()
    const colliding = {
      ...fixture.input,
      identity: {
        ...fixture.input.identity,
        attemptId: () => "1".repeat(64),
      },
    } satisfies FinalArmVerifierPreflightInput<"H1", 1>

    expect(() => assertFinalArmVerifierRequestsAdmissible(colliding)).toThrow(
      expect.objectContaining<Partial<LocalDockerStageError>>({ code: "EXECUTION_CONFLICT" }),
    )
  })

  it("rejects verifier attempt ID reuse across final cases", () => {
    const fixture = finalFixture()
    const second = { ...fixture.privateCase, case_id: "t-case-2" }
    const firstContextCase = fixture.input.finalMaterial.context.cases[0]
    if (firstContextCase === undefined) throw new Error("fixture case missing")
    const colliding = {
      ...fixture.input,
      privateCases: [fixture.privateCase, second],
      finalMaterial: {
        context: {
          ...fixture.input.finalMaterial.context,
          cases: [firstContextCase, { ...firstContextCase, case_id: second.case_id }],
        },
      },
      identity: {
        ...fixture.input.identity,
        attemptId: (caseId: string, operation: "runner" | "verifier") =>
          operation === "verifier"
            ? "3".repeat(64)
            : (caseId === second.case_id ? "2" : "1").repeat(64),
      },
    } satisfies FinalArmVerifierPreflightInput<"H1", 1>

    expect(() => assertFinalArmVerifierRequestsAdmissible(colliding)).toThrow(
      expect.objectContaining<Partial<LocalDockerStageError>>({ code: "EXECUTION_CONFLICT" }),
    )
  })

  it("admits only internally consistent cumulative deterministic ledger state", () => {
    const fixture = finalFixture()
    const cumulative = {
      ...fixture.input,
      budgetLedger: {
        ...fixture.input.budgetLedger,
        attempts: 1,
        attemptIds: new Set(["f".repeat(64)]),
      },
    } satisfies FinalArmVerifierPreflightInput<"H1", 1>

    expect(() => assertFinalArmVerifierRequestsAdmissible(cumulative)).not.toThrow()

    const inconsistent = {
      ...cumulative,
      budgetLedger: { ...cumulative.budgetLedger, attempts: 2 },
    } satisfies FinalArmVerifierPreflightInput<"H1", 1>
    expect(() => assertFinalArmVerifierRequestsAdmissible(inconsistent)).toThrow(
      expect.objectContaining<Partial<LocalDockerStageError>>({ code: "EXECUTION_CONFLICT" }),
    )
  })

  it("rejects a current verifier attempt ID already reserved by an earlier arm", () => {
    const fixture = finalFixture()
    const priorId = fixture.input.identity.attemptId(fixture.privateCase.case_id, "verifier")
    const reused = {
      ...fixture.input,
      budgetLedger: {
        ...fixture.input.budgetLedger,
        attempts: 1,
        attemptIds: new Set([priorId]),
      },
    } satisfies FinalArmVerifierPreflightInput<"H1", 1>

    expect(() => assertFinalArmVerifierRequestsAdmissible(reused)).toThrow(
      expect.objectContaining<Partial<LocalDockerStageError>>({ code: "EXECUTION_CONFLICT" }),
    )
  })
})

function finalFixture() {
  const verifierBody = "export default () => true"
  const verifierId = "final-binary-v1"
  const verifierDigest = calculateVerifierLogicDigest({
    verifier_id: verifierId,
    outcome: "binary",
    protocol: "json_stdio_v2",
    verifier_body: verifierBody,
  })
  const verifier = {
    executable: { path: "/usr/bin/node", content_digest: digest("executable") },
    profile_identity_digest: digest("profile"),
    argv: ["verifier.mjs"],
    protocol: "json_stdio_v2" as const,
  }
  const runtimeDigest = calculateNativeVerifierRuntimeDigest({
    verifierLogicDigest: verifierDigest,
    executable: verifier.executable,
    profileIdentityDigest: verifier.profile_identity_digest,
    argv: verifier.argv,
  })
  const privateCase: LocalPrivateCase = {
    case_id: "t-case-1",
    instruction: "private task",
    verifier_body: verifierBody,
    verifier_digest: verifierDigest,
    outcome: "binary",
  }
  const harnessVersion = calculateHarnessManifestDigest(harnessManifest)
  const sourceContextDigest = digest("context")
  const runId = deriveFinalVerifierArmRunId(sourceContextDigest, "H1")
  const input = {
    evaluation: "final" as const,
    finalMaterial: {
      context: {
        schema: "goppi.final_verifier_binding_context.v1" as const,
        data_role: "final" as const,
        study_id: "study-1",
        source_context_digest: sourceContextDigest,
        project_config_digest: digest("project"),
        versions: (["H0", "H1", "H2"] as const).map((versionId) => ({
          version_id: versionId,
          config_digest: digest(`config-${versionId}`),
          harness_version: versionId === "H1" ? harnessVersion : digest(`harness-${versionId}`),
          snapshot_digest: digest(`snapshot-${versionId}`),
        })),
        cases: [
          {
            case_id: privateCase.case_id,
            verifier_id: verifierId,
            verifier_digest: verifierDigest,
            verifier_runtime_digest: runtimeDigest,
            task_instruction_digest: calculateLocalVerifierInstructionDigest(
              privateCase.instruction,
            ),
            budget: { max_steps: 2, max_tokens: 100, max_cost_usd: 1, timeout_ms: 1_000 },
          },
        ],
      },
    },
    privateCases: [privateCase],
    arm: "H1" as const,
    armPosition: 1 as const,
    identity: {
      evidenceRunId: runId,
      progressRunId: digest("progress"),
      logicalStage: "sealed_test" as const,
      projectConfigDigest: digest("project"),
      harness: { harnessVersion, manifest: harnessManifest },
      attemptId: (caseId: string, operation: "runner" | "verifier") => `${caseId}-${operation}`,
    },
    budgetLedger: {
      attempts: 0,
      piReportedCostUsd: 0,
      attemptIds: new Set<string>(),
      usageKnownAttemptIds: new Set<string>(),
      costUnknown: false,
      pendingTransportOutage: undefined,
      consecutiveTransportFailures: 0,
      transportFailures: 0,
      transportWaitedSeconds: 0,
    },
    backend: "native" as const,
    runner: {
      profile: "deterministic_node_conformance" as const,
      executable: { path: "/usr/bin/node", content_digest: digest("runner-executable") },
      profile_identity_digest: digest("runner-profile"),
      ordinary_environment_names: [],
      credential_environment_names: [] as const,
    },
    verifier,
  } satisfies FinalArmVerifierPreflightInput<"H1", 1>
  return { input, privateCase, runtimeDigest }
}

const harnessManifest: HarnessManifest = {
  system_prompt: digest("system"),
  tool_descriptions: digest("descriptions"),
  tool_implementations: digest("implementations"),
  middleware: digest("middleware"),
  skills: digest("skills"),
  subagents: digest("subagents"),
  memory: digest("memory"),
}

function digest(value: string): string {
  const hex = Buffer.from(value).toString("hex").padEnd(64, "0").slice(0, 64)
  return `sha256:${hex}`
}
