import { createHash } from "node:crypto"
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import {
  executeLocalArm,
  type FinalArmExecutionInput,
  type FinalArmProcessFact,
  type FinalArmUnitTerminalFact,
} from "../../../src/application/live-execution/arm-execution.js"
import { deriveFinalVerifierArmRunId } from "../../../src/binding/final-verifier-evidence.js"
import type { HarnessManifest } from "../../../src/contracts/common.js"
import type { LocalPrivateCase } from "../../../src/evalset/local-authoring.js"
import { calculateVerifierLogicDigest } from "../../../src/evalset/private-explore-contracts.js"
import { calculateHarnessManifestDigest } from "../../../src/proposals/digests.js"
import { createLocalNativeExecutor } from "../../../src/runtime/native-executor.js"
import { calculateLocalVerifierInstructionDigest } from "../../../src/verifier/local-protocol.js"
import { calculateNativeVerifierRuntimeDigest } from "../../../src/verifier/native-runtime-identity.js"

const roots = new Set<string>()

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("final native arm execution", () => {
  it("executes one real native runner and verifier while publishing only final evidence", async () => {
    const fixture = await finalFixture()
    const observations: FinalArmProcessFact<"H1", 1>[] = []
    const terminals: FinalArmUnitTerminalFact<"H1", 1>[] = []
    const callbackOrder: string[] = []
    const parsedAnswers: string[] = []
    let captured = ""

    const executionInput: FinalArmExecutionInput<"H1", 1> = {
      ...fixture.input,
      recordObservation: (fact) => {
        observations.push(fact)
        callbackOrder.push(`observation:${fact.operation}`)
      },
      recordSettledAnswer: (fact) => {
        parsedAnswers.push(fact.answer)
        callbackOrder.push("settled")
      },
      recordParsedOutcome: (fact) => {
        parsedAnswers.push(fact.answer)
        callbackOrder.push("parsed")
      },
      recordTerminalUnit: (fact) => {
        terminals.push(fact)
        callbackOrder.push("terminal")
      },
      recordArmCapture: (fact) => {
        captured = JSON.stringify(fact)
        callbackOrder.push("capture")
      },
    }
    const result = await executeLocalArm(executionInput)

    expect(result.kind, JSON.stringify(result)).toBe("completed")
    if (result.kind !== "completed") throw new Error("final arm did not complete")
    expect(observations.map((fact) => fact.operation)).toEqual(["runner", "verifier"])
    expect(observations.every((fact) => fact.receipt.backend === "native")).toBe(true)
    expect(observations[1]?.expectedPublicIdentity).toMatchObject({
      schema: "goppi.final_verifier_outcome.v1",
      data_role: "final",
      split: "sealed_test",
    })
    expect(callbackOrder).toEqual([
      "observation:runner",
      "settled",
      "observation:verifier",
      "parsed",
      "terminal",
      "capture",
    ])
    expect(terminals).toHaveLength(1)
    expect(terminals[0]).toMatchObject({
      terminalKind: "verifier_result",
      answerSettlement: "present",
      outcome: { outcome: { kind: "binary", value: true } },
    })
    expect(result.bundle).toMatchObject({
      data_role: "final",
      split: "sealed_test",
      source_authenticity: "not_established",
      execution_finality: "not_established",
    })
    expect(parsedAnswers).toEqual([fixture.answer, fixture.answer])
    for (const publicBytes of [JSON.stringify(result), JSON.stringify(terminals), captured]) {
      expect(publicBytes).not.toContain(fixture.answer)
      expect(publicBytes).not.toMatch(/evalset_digest|split_policy_digest|assignment_digest/u)
    }
  })

  it("keeps a false final verifier source on final-only identity while retaining attempt binding", async () => {
    const fixture = await finalFixture({ answer: "NOT_THE_FINAL_CANARY" })
    const terminals: FinalArmUnitTerminalFact<"H1", 1>[] = []
    const finalCase = fixture.input.finalMaterial.context.cases[0]
    if (finalCase === undefined) throw new Error("missing final case")

    const result = await executeLocalArm({
      ...fixture.input,
      recordTerminalUnit: (fact) => {
        terminals.push(fact)
      },
    })

    expect(result.kind).toBe("completed")
    expect(terminals).toHaveLength(1)
    const terminal = terminals[0]
    if (terminal === undefined) throw new Error("missing final terminal fact")
    expect(terminal).toMatchObject({
      terminalKind: "verifier_result",
      answerSettlement: "present",
      verifier: { kind: "attempted" },
      safeSourceOutcome: {
        schema: "goppi.final_verifier_outcome.v1",
        data_role: "final",
        split: "sealed_test",
        outcome: { kind: "binary", value: false },
      },
    })
    expect(terminal.safeSourceOutcome).not.toHaveProperty("verifier_runtime_digest")
    expect(terminal.safeSourceOutcome?.verifier).not.toHaveProperty("verifier_runtime_digest")
    expect(terminal.verifier).toMatchObject({
      kind: "attempted",
      expectedPublicIdentity: {
        schema: "goppi.final_verifier_outcome.v1",
        data_role: "final",
        verifier_runtime_digest: finalCase.verifier_runtime_digest,
      },
    })
    expect(result.kind === "completed" && result.bundle.outcomes[0]?.outcome).toEqual({
      kind: "binary",
      value: false,
    })
  })

  it("fails identity, budget, and cancellation branches before an inadmissible spend", async () => {
    const fixture = await finalFixture()
    const observations: FinalArmProcessFact<"H1", 1>[] = []
    const recordObservation = (fact: FinalArmProcessFact<"H1", 1>) => {
      observations.push(fact)
    }

    await expect(
      executeLocalArm({
        ...fixture.input,
        harness: {
          ...fixture.input.harness,
          reference: {
            ...fixture.input.harness.reference,
            source_digest: digest("wrong-snapshot"),
          },
        },
        recordObservation,
      } as FinalArmExecutionInput<"H1", 1>),
    ).rejects.toMatchObject({ code: "PRIVATE_CASE_IDENTITY_MISMATCH" })
    expect(observations).toEqual([])

    const budgetResult = await executeLocalArm({
      ...fixture.input,
      budget: { maxRunnerAttempts: 0, maxCostUsd: 1 },
      recordObservation,
    } as FinalArmExecutionInput<"H1", 1>)
    expect(budgetResult).toMatchObject({ kind: "stopped", reason: "budget", partialOutcomes: [] })
    expect(observations).toEqual([])

    const controller = new AbortController()
    controller.abort()
    await expect(
      executeLocalArm({
        ...fixture.input,
        signal: controller.signal,
        recordObservation,
      } as FinalArmExecutionInput<"H1", 1>),
    ).rejects.toMatchObject({ code: "LOCAL_EXECUTION_CANCELLED" })
    expect(observations).toEqual([])
  })

  it("rejects dirty replay and transport state before probing or spending", async () => {
    const fixture = await finalFixture()
    const ledger = fixture.input.budgetLedger
    let probes = 0
    let observations = 0
    const forged = {
      ...fixture.input,
      budgetLedger: { ...ledger, pendingTransportOutage: "prior-outage" },
      transportWait: {
        probe: async () => {
          probes += 1
          return { kind: "connected" as const }
        },
      },
      recordObservation: () => {
        observations += 1
      },
    } as unknown as FinalArmExecutionInput<"H1", 1>

    await expect(executeLocalArm(forged)).rejects.toMatchObject({ code: "EXECUTION_CONFLICT" })
    expect(probes).toBe(0)
    expect(observations).toBe(0)
    expect(ledger.attempts).toBe(0)

    await expect(
      executeLocalArm({
        ...fixture.input,
        runnerStartIndex: 1,
      } as unknown as FinalArmExecutionInput<"H1", 1>),
    ).rejects.toMatchObject({ code: "EXECUTION_CONFLICT" })
    expect(ledger.attempts).toBe(0)
  })

  it("rejects a stale recorded runner without recovery or public observation", async () => {
    const fixture = await finalFixture()
    const first = await executeLocalArm(fixture.input)
    expect(first.kind).toBe("completed")

    const recover = vi.fn(fixture.input.execute.recover)
    const recordObservation = vi.fn()
    await expect(
      executeLocalArm({
        ...fixture.input,
        budgetLedger: freshBudgetLedger(),
        execute: { execute: fixture.input.execute.execute, recover },
        recordObservation,
      }),
    ).rejects.toMatchObject({ code: "EXECUTION_CONFLICT" })

    expect(recover).not.toHaveBeenCalled()
    expect(recordObservation).not.toHaveBeenCalled()
  })

  it("rejects an in-progress runner without recovery or public observation", async () => {
    const fixture = await finalFixture()
    const execute = vi.fn(async () => ({
      kind: "unavailable" as const,
      code: "ATTEMPT_IN_PROGRESS" as const,
      retryable: true,
    }))
    const recover = vi.fn(fixture.input.execute.recover)
    const recordObservation = vi.fn()

    await expect(
      executeLocalArm({
        ...fixture.input,
        execute: { execute, recover },
        recordObservation,
      }),
    ).rejects.toMatchObject({ code: "EXECUTION_CONFLICT" })

    expect(execute).toHaveBeenCalledTimes(1)
    expect(recover).not.toHaveBeenCalled()
    expect(recordObservation).not.toHaveBeenCalled()
  })

  it("rejects an in-progress verifier without recovery or verifier observation", async () => {
    const fixture = await finalFixture()
    const execute = vi.fn(async (...args: Parameters<typeof fixture.input.execute.execute>) =>
      args[0].operation === "verifier"
        ? ({
            kind: "unavailable" as const,
            code: "ATTEMPT_IN_PROGRESS" as const,
            retryable: true,
          } as const)
        : fixture.input.execute.execute(...args),
    )
    const recover = vi.fn(fixture.input.execute.recover)
    const recordObservation = vi.fn()

    await expect(
      executeLocalArm({
        ...fixture.input,
        execute: { execute, recover },
        recordObservation,
      }),
    ).rejects.toMatchObject({ code: "EXECUTION_CONFLICT" })

    expect(execute).toHaveBeenCalledTimes(2)
    expect(recover).not.toHaveBeenCalled()
    expect(recordObservation).toHaveBeenCalledTimes(1)
    expect(recordObservation.mock.calls[0]?.[0]).toMatchObject({ operation: "runner" })
    expect(JSON.stringify(recordObservation.mock.calls)).not.toContain(fixture.answer)
  })

  it("uses one immutable final attempt-ID plan from preflight through receipts", async () => {
    const fixture = await finalFixture()
    const runnerId = "a".repeat(64)
    const verifierId = "b".repeat(64)
    let callbackCalls = 0
    const observations: FinalArmProcessFact<"H1", 1>[] = []

    const result = await executeLocalArm({
      ...fixture.input,
      identity: {
        ...fixture.input.identity,
        attemptId: () => {
          callbackCalls += 1
          return callbackCalls === 1 ? runnerId : callbackCalls === 2 ? verifierId : runnerId
        },
      },
      recordObservation: (fact) => {
        observations.push(fact)
      },
    })

    expect(result.kind).toBe("completed")
    expect(callbackCalls).toBe(2)
    expect(observations.map((fact) => fact.request.attempt_id)).toEqual([runnerId, verifierId])
    expect(observations.map((fact) => fact.receipt.attempt_id)).toEqual([runnerId, verifierId])
    expect([...fixture.input.budgetLedger.attemptIds]).toEqual([runnerId])
  })

  it("rejects an invalid ID in a later final case before any executor call", async () => {
    const fixture = await finalFixture()
    const firstCase = fixture.input.privateCases[0]
    const firstContextCase = fixture.input.finalMaterial.context.cases[0]
    if (firstCase === undefined || firstContextCase === undefined)
      throw new Error("fixture case missing")
    const secondCase = { ...firstCase, case_id: "t-case-2" }
    const execute = vi.fn(fixture.input.execute.execute)
    await expect(
      executeLocalArm({
        ...fixture.input,
        privateCases: [firstCase, secondCase],
        finalMaterial: {
          context: {
            ...fixture.input.finalMaterial.context,
            cases: [firstContextCase, { ...firstContextCase, case_id: secondCase.case_id }],
          },
        },
        identity: {
          ...fixture.input.identity,
          attemptId: (caseId, operation) =>
            caseId === secondCase.case_id && operation === "verifier"
              ? "not a valid native attempt ID"
              : digest(`${caseId}-${operation}`).slice(7),
        },
        execute: { ...fixture.input.execute, execute },
      }),
    ).rejects.toMatchObject({ code: "EXECUTION_CONFLICT" })
    expect(execute).not.toHaveBeenCalled()
    expect(fixture.input.budgetLedger.attempts).toBe(0)
  })

  it("keeps an oversized private answer out of the verifier and public evidence", async () => {
    const privateAnswer = "P".repeat(1_048_577)
    const fixture = await finalFixture({ answer: privateAnswer })
    const observations: FinalArmProcessFact<"H1", 1>[] = []

    const result = await executeLocalArm({
      ...fixture.input,
      recordObservation: (fact) => {
        observations.push(fact)
      },
    } as FinalArmExecutionInput<"H1", 1>)

    expect(result.kind).toBe("completed")
    if (result.kind !== "completed") throw new Error("overflow arm did not complete")
    expect(observations.map((fact) => fact.operation)).toEqual(["runner"])
    expect(result.bundle.outcomes[0]?.outcome).toEqual({
      kind: "unknown",
      reason: "agent_answer",
      detail: "answer_byte_limit",
    })
    expect(JSON.stringify(result)).not.toContain(privateAnswer)
  })

  it.each([
    ["process", "process.exit(7)", "verifier_process_failure"],
    ["protocol", "process.stdout.write('not-json')", "verifier_protocol_failure"],
  ] as const)(
    "closes a verifier %s failure through the shared process owner",
    async (_, source, terminalKind) => {
      const fixture = await finalFixture()
      await writeFile(fixture.verifierPath, source)
      const observations: FinalArmProcessFact<"H1", 1>[] = []
      const terminals: FinalArmUnitTerminalFact<"H1", 1>[] = []

      const result = await executeLocalArm({
        ...fixture.input,
        recordObservation: (fact) => {
          observations.push(fact)
        },
        recordTerminalUnit: (fact) => {
          terminals.push(fact)
        },
      } as FinalArmExecutionInput<"H1", 1>)

      expect(result.kind).toBe("completed")
      expect(observations.map((fact) => fact.operation)).toEqual(["runner", "verifier"])
      expect(terminals[0]).toMatchObject({ terminalKind, verifier: { kind: "attempted" } })
      if (result.kind !== "completed") throw new Error("failure arm did not complete")
      expect(result.bundle.outcomes[0]?.outcome).toEqual({
        kind: "unknown",
        reason: "verifier_infra",
      })
    },
  )

  it("rejects a case-level verifier overflow before the runner starts", async () => {
    const fixture = await finalFixture({ verifierBody: '"'.repeat(600_000) })
    const observations: FinalArmProcessFact<"H1", 1>[] = []

    await expect(
      executeLocalArm({
        ...fixture.input,
        recordObservation: (fact) => {
          observations.push(fact)
        },
      } as FinalArmExecutionInput<"H1", 1>),
    ).rejects.toMatchObject({ code: "VERIFIER_CASE_INPUT_LIMIT" })
    expect(observations).toEqual([])
    expect(fixture.input.budgetLedger.attempts).toBe(0)
  })

  it("does not publish an arm capture when the asynchronous terminal sink fails", async () => {
    const fixture = await finalFixture()
    const sinkFailure = new Error("terminal sink failed")
    let captures = 0

    await expect(
      executeLocalArm({
        ...fixture.input,
        recordTerminalUnit: async () => {
          await Promise.resolve()
          throw sinkFailure
        },
        recordArmCapture: () => {
          captures += 1
        },
      } as FinalArmExecutionInput<"H1", 1>),
    ).rejects.toBe(sinkFailure)
    expect(captures).toBe(0)
  })

  it("executes H0 and H1 through one native executor with four bound receipts", async () => {
    const fixture = await finalFixture()
    const observations: FinalArmProcessFact<"H0" | "H1", 0 | 1>[] = []
    const h0 = finalArmInput(fixture.input, "H0", 0)
    const h1 = finalArmInput(fixture.input, "H1", 1)

    const first = await executeLocalArm({
      ...h0,
      recordObservation: (fact) => {
        observations.push(fact)
      },
    })
    const second = await executeLocalArm({
      ...h1,
      recordObservation: (fact) => {
        observations.push(fact)
      },
    })

    expect([first.kind, second.kind]).toEqual(["completed", "completed"])
    expect(observations.map((fact) => `${fact.arm}:${fact.operation}`)).toEqual([
      "H0:runner",
      "H0:verifier",
      "H1:runner",
      "H1:verifier",
    ])
    expect(new Set(observations.map((fact) => fact.receipt.attempt_id)).size).toBe(4)
    expect(observations.every((fact) => fact.receipt.backend === "native")).toBe(true)
  })

  it("shares one cumulative runner-attempt cap across final arms", async () => {
    const fixture = await finalFixture()
    const budgetLedger = freshBudgetLedger()
    const observations: FinalArmProcessFact<"H0" | "H1", 0 | 1>[] = []
    const h0 = {
      ...finalArmInput(fixture.input, "H0", 0),
      budget: { maxRunnerAttempts: 1, maxCostUsd: 1 },
      budgetLedger,
    }
    const h1 = {
      ...finalArmInput(fixture.input, "H1", 1),
      budget: { maxRunnerAttempts: 1, maxCostUsd: 1 },
      budgetLedger,
    }

    const first = await executeLocalArm({
      ...h0,
      recordObservation: (fact) => {
        observations.push(fact)
      },
    })
    const second = await executeLocalArm({
      ...h1,
      recordObservation: (fact) => {
        observations.push(fact)
      },
    })

    expect(first.kind).toBe("completed")
    expect(second).toMatchObject({ kind: "stopped", reason: "budget", partialOutcomes: [] })
    expect(observations.map((fact) => `${fact.arm}:${fact.operation}`)).toEqual([
      "H0:runner",
      "H0:verifier",
    ])
    expect(budgetLedger.attempts).toBe(1)
    expect(budgetLedger.attemptIds.size).toBe(1)
  })

  it("rejects a current-arm runner attempt ID already present in the final ledger", async () => {
    const fixture = await finalFixture()
    const budgetLedger = freshBudgetLedger()
    const h0 = {
      ...finalArmInput(fixture.input, "H0", 0),
      budget: { maxRunnerAttempts: 2, maxCostUsd: 1 },
      budgetLedger,
    }
    let observations = 0

    const first = await executeLocalArm({
      ...h0,
      recordObservation: () => {
        observations += 1
      },
    })
    expect(first.kind).toBe("completed")
    expect(observations).toBe(2)

    await expect(
      executeLocalArm({
        ...h0,
        recordObservation: () => {
          observations += 1
        },
      }),
    ).rejects.toMatchObject({ code: "EXECUTION_CONFLICT" })
    expect(observations).toBe(2)
    expect(budgetLedger.attempts).toBe(1)
    expect(budgetLedger.attemptIds.size).toBe(1)
  })
})

type FinalFixtureOptions = Readonly<{ answer?: string; verifierBody?: string }>

async function finalFixture(options: FinalFixtureOptions = {}) {
  const answer = options.answer ?? "PRIVATE_FINAL_ANSWER_CANARY"
  const root = await mkdtemp(join(tmpdir(), "goppi-final-arm-"))
  roots.add(root)
  const harnessRelative = `.goppi/workspaces/${"a".repeat(64)}/candidate` as const
  const harnessRoot = join(root, harnessRelative)
  await mkdir(join(harnessRoot, "tools"), { recursive: true })
  for (const relative of [".goppi", ".goppi/workspaces", `.goppi/workspaces/${"a".repeat(64)}`]) {
    await chmod(join(root, relative), 0o700)
  }
  await writeFile(
    join(harnessRoot, "tools", "task-runner.mjs"),
    `export async function runTask(){return ${JSON.stringify(answer)}}\n`,
  )
  await writeFile(
    join(harnessRoot, "verifier.mjs"),
    [
      'import fs from "node:fs";',
      'const input=JSON.parse(fs.readFileSync(0,"utf8"));',
      "const expected=input.expected;",
      "process.stdout.write(JSON.stringify({schema:'goppi.verifier_response.v2',case_id:expected.case_id,run_id:expected.run_id,variant_id:expected.variant_id,config_hash:expected.config_hash,trace_digest:expected.trace_digest,verifier:expected.verifier,verifier_runtime_digest:expected.verifier_runtime_digest,outcome:{kind:'binary',value:input.task.assistant_output==='PRIVATE_FINAL_ANSWER_CANARY'}}));",
    ].join(""),
  )
  const executableDigest = `sha256:${createHash("sha256")
    .update(await readFile(process.execPath))
    .digest("hex")}`
  const executable = { path: process.execPath, content_digest: executableDigest }
  const verifierBody =
    options.verifierBody ??
    "export default ({ answer }) => answer === 'PRIVATE_FINAL_ANSWER_CANARY'"
  const verifierId = "final-exact-canary-v1"
  const verifierDigest = calculateVerifierLogicDigest({
    verifier_id: verifierId,
    outcome: "binary",
    protocol: "json_stdio_v2",
    verifier_body: verifierBody,
  })
  const verifier = {
    executable,
    profile_identity_digest: digest("verifier-profile"),
    argv: [join(harnessRoot, "verifier.mjs")],
    protocol: "json_stdio_v2" as const,
  }
  const runtimeDigest = calculateNativeVerifierRuntimeDigest({
    verifierLogicDigest: verifierDigest,
    executable,
    profileIdentityDigest: verifier.profile_identity_digest,
    argv: verifier.argv,
  })
  const privateCase: LocalPrivateCase = {
    case_id: "t-case-1",
    instruction: "return the private final canary",
    verifier_body: verifierBody,
    verifier_digest: verifierDigest,
    outcome: "binary",
  }
  const contextDigest = digest("final-context")
  const projectDigest = digest("project")
  const snapshotDigest = digest("snapshot-H1")
  const harnessVersion = calculateHarnessManifestDigest(harnessManifest)
  const context = {
    schema: "goppi.final_verifier_binding_context.v1" as const,
    data_role: "final" as const,
    study_id: "native-final-study",
    source_context_digest: contextDigest,
    project_config_digest: projectDigest,
    versions: (["H0", "H1", "H2"] as const).map((versionId) => ({
      version_id: versionId,
      config_digest: digest(`config-${versionId}`),
      harness_version: harnessVersion,
      snapshot_digest: versionId === "H1" ? snapshotDigest : digest(`snapshot-${versionId}`),
    })),
    cases: [
      {
        case_id: privateCase.case_id,
        verifier_id: verifierId,
        verifier_digest: verifierDigest,
        verifier_runtime_digest: runtimeDigest,
        task_instruction_digest: calculateLocalVerifierInstructionDigest(privateCase.instruction),
        budget: { max_steps: 2, max_tokens: 100, max_cost_usd: 1, timeout_ms: 5_000 },
      },
    ],
  }
  const nativeExecutor = createLocalNativeExecutor({
    projectRoot: root,
    snapshotValidator: async () => ({ sourcePath: harnessRoot }),
  })
  const executor = {
    execute: async (...args: Parameters<typeof nativeExecutor.execute>) => {
      const result = await nativeExecutor.execute(...args)
      if (result.kind === "unavailable") throw new Error(`native unavailable: ${result.code}`)
      return result
    },
    recover: nativeExecutor.recover,
  }
  const input = {
    evaluation: "final" as const,
    finalMaterial: { context },
    projectRoot: root,
    privateCases: [privateCase],
    arm: "H1" as const,
    armPosition: 1 as const,
    identity: {
      evidenceRunId: deriveFinalVerifierArmRunId(contextDigest, "H1"),
      progressRunId: digest("progress"),
      logicalStage: "sealed_test" as const,
      projectConfigDigest: projectDigest,
      harness: { harnessVersion, manifest: harnessManifest },
      attemptId: (_caseId: string, operation: "runner" | "verifier") =>
        operation === "runner" ? "1".repeat(64) : "2".repeat(64),
    },
    budget: { maxRunnerAttempts: 1, maxCostUsd: 1 },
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
      executable,
      profile_identity_digest: digest("runner-profile"),
      ordinary_environment_names: [],
      credential_environment_names: [],
    },
    verifier,
    resources: {
      workload_timeout_ms: 10_000,
      termination_grace_ms: 100,
      stdout_bytes: 2 * 1024 * 1024,
      stderr_bytes: 65_536,
    },
    harness: {
      reference: { source_leaf_relative: harnessRelative, source_digest: snapshotDigest },
      harness_version: harnessVersion,
      manifest: harnessManifest,
    },
    execute: executor,
  } satisfies FinalArmExecutionInput<"H1", 1>
  return { input, answer, verifierPath: join(harnessRoot, "verifier.mjs") }
}

function finalArmInput<A extends "H0" | "H1", P extends 0 | 1>(
  source: FinalArmExecutionInput<"H1", 1>,
  arm: A,
  armPosition: P,
): FinalArmExecutionInput<A, P> {
  const {
    recordArmCapture: _recordArmCapture,
    recordObservation: _recordObservation,
    recordParsedOutcome: _recordParsedOutcome,
    recordSettledAnswer: _recordSettledAnswer,
    recordTerminalUnit: _recordTerminalUnit,
    onProgress: _onProgress,
    ...base
  } = source
  const version = source.finalMaterial.context.versions.find(
    (candidate) => candidate.version_id === arm,
  )
  if (version === undefined) throw new Error(`missing ${arm} version`)
  return {
    ...base,
    arm,
    armPosition,
    budgetLedger: freshBudgetLedger(),
    harness: {
      ...source.harness,
      reference: { ...source.harness.reference, source_digest: version.snapshot_digest },
    },
    identity: {
      ...source.identity,
      evidenceRunId: deriveFinalVerifierArmRunId(
        source.finalMaterial.context.source_context_digest,
        arm,
      ),
      attemptId: (_caseId, operation) => digest(`${arm}-${operation}`).slice("sha256:".length),
    },
  }
}

function freshBudgetLedger(): FinalArmExecutionInput["budgetLedger"] {
  return {
    attempts: 0,
    piReportedCostUsd: 0,
    attemptIds: new Set<string>(),
    usageKnownAttemptIds: new Set<string>(),
    costUnknown: false,
    pendingTransportOutage: undefined,
    consecutiveTransportFailures: 0,
    transportFailures: 0,
    transportWaitedSeconds: 0,
  }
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
  return `sha256:${createHash("sha256").update(value).digest("hex")}`
}
