import type { Dirent } from "node:fs"
import type { ZodType } from "zod"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { LocalAliasSchema } from "../../contracts/local-alias.js"
import { assertGateStatement } from "../../measurement/document-version.js"
import {
  type ReadProjectByteBudget,
  readObservedProjectDirectory,
  resolveOptionalProjectDirectoryWithIdentity,
} from "../../project/artifacts.js"
import {
  publishAuthenticatedArtifact,
  readAuthenticatedArtifact as readProjectAuthenticatedArtifact,
  writeAuthenticatedArtifact as writeProjectAuthenticatedArtifact,
} from "../../project/authenticated-artifacts.js"
import { ProjectError } from "../../project/errors.js"
import { writeImmutableProjectJson } from "../../project/immutable-artifacts.js"
import { calculateVerifierRuntimeDigest } from "../../verifier/docker-protocol.js"
import { calculateNativeVerifierRuntimeDigest } from "../../verifier/native-runtime-identity.js"
import { type GateStatement, gateRecord, hasGateRecord } from "../live-execution/plan-policy.js"
import {
  type LocalAaPairCompletion,
  LocalAaPairCompletionSchema,
  type LocalAaPairEnrollment,
  LocalAaPairEnrollmentSchema,
  type LocalAaPairPlan,
  LocalAaPairPlanSchema,
  type LocalAaPairResult,
  LocalAaPairResultSchema,
  type LocalAaParsedOutcome,
  LocalAaParsedOutcomeSchema,
  type LocalAaProcessObservation,
  LocalAaProcessObservationSchema,
  verifyLocalAaPairCompletion,
  verifyLocalAaPairEnrollment,
  verifyLocalAaPairPlan,
  verifyLocalAaPairResult,
  verifyLocalAaParsedOutcome,
  verifyLocalAaProcessObservation,
} from "./backend-contracts.js"
import { deriveLocalAaAttemptId, deriveLocalAaExpectedPublicIdentityDigest } from "./contracts.js"
import { LocalAaError, type LocalAaErrorCode } from "./errors.js"
import { LOCAL_AA_LIMITS } from "./identity-contracts.js"

type ArtifactVerifier<T> = (input: unknown, key: Uint8Array) => T

export type LocalAaFrozenFacts = Readonly<{
  alias: string
  aaRunId: string
  planDigest: string
  enrollmentDigest: string
  processObservations: readonly LocalAaProcessObservation[]
  parsedOutcomes: readonly LocalAaParsedOutcome[]
}>

export type LocalAaStore = Readonly<{
  paths: Readonly<{
    root: string
    gate: string
    plan: string
    enrollment: string
    result: string
    completion: string
  }>
  readPlan(): Promise<LocalAaPairPlan | undefined>
  writePlan(value: LocalAaPairPlan, statement?: GateStatement): Promise<void>
  readEnrollment(): Promise<LocalAaPairEnrollment | undefined>
  writeEnrollment(value: LocalAaPairEnrollment): Promise<void>
  readProcessObservation(attemptId: string): Promise<LocalAaProcessObservation | undefined>
  writeProcessObservation(value: LocalAaProcessObservation): Promise<void>
  readParsedOutcome(verifierAttemptId: string): Promise<LocalAaParsedOutcome | undefined>
  writeParsedOutcome(value: LocalAaParsedOutcome): Promise<void>
  readResult(): Promise<LocalAaPairResult | undefined>
  writeResult(value: LocalAaPairResult): Promise<void>
  readCompletion(): Promise<LocalAaPairCompletion | undefined>
  writeCompletion(value: LocalAaPairCompletion): Promise<void>
  loadFacts(plan: LocalAaPairPlan, enrollment: LocalAaPairEnrollment): Promise<LocalAaFrozenFacts>
  validateResultReferences(result: LocalAaPairResult, facts: LocalAaFrozenFacts): void
  validateCompletionReference(
    completion: LocalAaPairCompletion,
    plan: LocalAaPairPlan,
    enrollment: LocalAaPairEnrollment,
    result: LocalAaPairResult,
  ): void
}>

export type CreateLocalAaStoreInput = Readonly<{
  projectRoot: string
  alias: string
  key: Uint8Array
  budget: ReadProjectByteBudget
}>

export function createLocalAaStore(input: CreateLocalAaStoreInput): LocalAaStore {
  const alias = LocalAliasSchema.parse(input.alias)
  assertIntegrityKey(input.key)
  const pairRoot = `.goppi/aa-pairs/${alias}`
  const paths = Object.freeze({
    root: pairRoot,
    plan: `${pairRoot}/plan.json`,
    gate: `${pairRoot}/plan.gate.json`,
    enrollment: `${pairRoot}/enrollment.json`,
    result: `${pairRoot}/result.json`,
    completion: `${pairRoot}/completed.json`,
  })
  const read = <T>(
    path: string,
    schema: ZodType<T>,
    verifier: ArtifactVerifier<T>,
    maxBytes: number,
  ): Promise<T | undefined> =>
    readAuthenticatedArtifact(input.projectRoot, path, schema, verifier, input.key, {
      maxBytes,
      budget: input.budget,
    })
  const write = <T>(
    path: string,
    schema: ZodType<T>,
    verifier: ArtifactVerifier<T>,
    maxBytes: number,
    value: T,
  ): Promise<void> =>
    writeAuthenticatedArtifact(
      input.projectRoot,
      path,
      schema,
      verifier,
      input.key,
      maxBytes,
      value,
      input.budget,
    )

  return Object.freeze({
    paths,
    readPlan: () =>
      read(paths.plan, LocalAaPairPlanSchema, verifyLocalAaPairPlan, LOCAL_AA_LIMITS.maxPlanBytes),
    writePlan: async (value, statement: GateStatement = {}) => {
      assertGateStatement("lock", statement.forSelfImprovementGate)
      const state = await publishAuthenticatedArtifact(
        input.projectRoot,
        paths.plan,
        LocalAaPairPlanSchema,
        verifyLocalAaPairPlan,
        input.key,
        LOCAL_AA_LIMITS.maxPlanBytes,
        value,
        input.budget,
      ).catch((cause) => {
        throw localAaArtifactFailure(cause)
      })
      if (state === "created")
        await writeImmutableProjectJson(input.projectRoot, paths.gate, gateRecord(value))
      else
        assertGateStatement(
          "continue",
          statement.forSelfImprovementGate,
          await hasGateRecord(input.projectRoot, value.content_digest, paths.gate, {
            budget: input.budget,
          }),
        )
    },
    readEnrollment: async () =>
      assertArtifactAlias(
        await read(
          paths.enrollment,
          LocalAaPairEnrollmentSchema,
          verifyLocalAaPairEnrollment,
          LOCAL_AA_LIMITS.maxEnrollmentBytes,
        ),
        alias,
        "alias",
      ),
    writeEnrollment: async (value) => {
      assertArtifactAlias(value, alias, "alias")
      await write(
        paths.enrollment,
        LocalAaPairEnrollmentSchema,
        verifyLocalAaPairEnrollment,
        LOCAL_AA_LIMITS.maxEnrollmentBytes,
        value,
      )
    },
    readProcessObservation: (attemptId) =>
      read(
        observationPath(pairRoot, attemptId),
        LocalAaProcessObservationSchema,
        verifyLocalAaProcessObservation,
        LOCAL_AA_LIMITS.maxObservationBytes,
      ),
    writeProcessObservation: (value) =>
      write(
        observationPath(pairRoot, value.receipt.attempt_id),
        LocalAaProcessObservationSchema,
        verifyLocalAaProcessObservation,
        LOCAL_AA_LIMITS.maxObservationBytes,
        value,
      ),
    readParsedOutcome: (verifierAttemptId) =>
      read(
        outcomePath(pairRoot, verifierAttemptId),
        LocalAaParsedOutcomeSchema,
        verifyLocalAaParsedOutcome,
        LOCAL_AA_LIMITS.maxParsedOutcomeBytes,
      ),
    writeParsedOutcome: (value) =>
      write(
        outcomePath(pairRoot, value.verifier_attempt_id),
        LocalAaParsedOutcomeSchema,
        verifyLocalAaParsedOutcome,
        LOCAL_AA_LIMITS.maxParsedOutcomeBytes,
        value,
      ),
    readResult: async () =>
      assertArtifactAlias(
        await read(
          paths.result,
          LocalAaPairResultSchema,
          verifyLocalAaPairResult,
          LOCAL_AA_LIMITS.maxResultBytes,
        ),
        alias,
        "alias",
      ),
    writeResult: async (value) => {
      assertArtifactAlias(value, alias, "alias")
      await write(
        paths.result,
        LocalAaPairResultSchema,
        verifyLocalAaPairResult,
        LOCAL_AA_LIMITS.maxResultBytes,
        value,
      )
    },
    readCompletion: async () =>
      assertArtifactAlias(
        await read(
          paths.completion,
          LocalAaPairCompletionSchema,
          verifyLocalAaPairCompletion,
          LOCAL_AA_LIMITS.maxControlArtifactBytes,
        ),
        alias,
        "alias",
      ),
    writeCompletion: async (value) => {
      assertArtifactAlias(value, alias, "alias")
      await write(
        paths.completion,
        LocalAaPairCompletionSchema,
        verifyLocalAaPairCompletion,
        LOCAL_AA_LIMITS.maxControlArtifactBytes,
        value,
      )
    },
    loadFacts: async (plan, enrollment) => {
      assertEnrollmentBinding(alias, plan, enrollment)
      const expectedProcessNames = new Set<string>()
      const expectedOutcomeNames = new Set<string>()
      const processObservations: LocalAaProcessObservation[] = []
      const parsedOutcomes: LocalAaParsedOutcome[] = []

      for (const [armPosition, arm] of enrollment.arm_order.entries()) {
        for (const caseId of enrollment.ordered_case_ids) {
          for (const operation of ["runner", "verifier"] as const) {
            const attemptId = deriveLocalAaAttemptId(
              enrollment.aa_run_id,
              armPosition as 0 | 1,
              arm,
              caseId,
              operation,
              enrollment.schema === "goppi.local_aa_pair_enrollment.v2" ? "native" : "docker",
            )
            expectedProcessNames.add(`${attemptId}.json`)
            const observation = await read(
              observationPath(pairRoot, attemptId),
              LocalAaProcessObservationSchema,
              verifyLocalAaProcessObservation,
              LOCAL_AA_LIMITS.maxObservationBytes,
            )
            if (observation !== undefined) {
              assertObservationBinding(
                observation,
                enrollment,
                armPosition as 0 | 1,
                arm,
                caseId,
                operation,
                attemptId,
              )
              processObservations.push(observation)
            }
            if (operation === "verifier") {
              expectedOutcomeNames.add(`${attemptId}.json`)
              const outcome = await read(
                outcomePath(pairRoot, attemptId),
                LocalAaParsedOutcomeSchema,
                verifyLocalAaParsedOutcome,
                LOCAL_AA_LIMITS.maxParsedOutcomeBytes,
              )
              if (outcome !== undefined) {
                if (observation === undefined) throw localAaFailure("LOCAL_AA_HISTORY_INVALID")
                assertOutcomeBinding(
                  outcome,
                  observation,
                  plan,
                  enrollment,
                  armPosition as 0 | 1,
                  arm,
                  caseId,
                  attemptId,
                )
                parsedOutcomes.push(outcome)
              }
            }
          }
        }
      }
      await assertExactDirectoryMembership(
        input.projectRoot,
        `${pairRoot}/observations`,
        expectedProcessNames,
        LOCAL_AA_LIMITS.maxObservations,
      )
      await assertExactDirectoryMembership(
        input.projectRoot,
        `${pairRoot}/outcomes`,
        expectedOutcomeNames,
        LOCAL_AA_LIMITS.maxParsedOutcomes,
      )
      return Object.freeze({
        alias,
        aaRunId: enrollment.aa_run_id,
        planDigest: plan.content_digest,
        enrollmentDigest: enrollment.content_digest,
        processObservations: Object.freeze(processObservations),
        parsedOutcomes: Object.freeze(parsedOutcomes),
      })
    },
    validateResultReferences: (result, facts) => {
      if (
        result.alias !== facts.alias ||
        result.aa_run_id !== facts.aaRunId ||
        result.plan_digest !== facts.planDigest ||
        result.enrollment_digest !== facts.enrollmentDigest
      )
        throw localAaFailure("LOCAL_AA_HISTORY_INVALID")
      const expectedProcess = facts.processObservations.map((observation) => ({
        attempt_id: observation.receipt.attempt_id,
        observation_digest: observation.content_digest,
      }))
      const expectedOutcomes = facts.parsedOutcomes.map((outcome) => ({
        verifier_attempt_id: outcome.verifier_attempt_id,
        outcome_digest: outcome.content_digest,
      }))
      if (
        canonicalJson(result.process_observation_references) !== canonicalJson(expectedProcess) ||
        canonicalJson(result.parsed_outcome_references) !== canonicalJson(expectedOutcomes)
      )
        throw localAaFailure("LOCAL_AA_HISTORY_INVALID")
    },
    validateCompletionReference: (completion, plan, enrollment, result) => {
      if (
        completion.alias !== alias ||
        completion.aa_run_id !== enrollment.aa_run_id ||
        completion.plan_digest !== plan.content_digest ||
        completion.enrollment_digest !== enrollment.content_digest ||
        completion.result_digest !== result.content_digest
      )
        throw localAaFailure("LOCAL_AA_COMMITTED_RESULT_INVALID")
    },
  })
}

export async function readAuthenticatedArtifact<T>(
  ...args: Parameters<typeof readProjectAuthenticatedArtifact<T>>
): Promise<T | undefined> {
  try {
    return await readProjectAuthenticatedArtifact(...args)
  } catch (cause) {
    throw localAaArtifactFailure(cause)
  }
}

export async function writeAuthenticatedArtifact<T>(
  ...args: Parameters<typeof writeProjectAuthenticatedArtifact<T>>
): Promise<void> {
  try {
    await writeProjectAuthenticatedArtifact(...args)
  } catch (cause) {
    throw localAaArtifactFailure(cause)
  }
}

function localAaArtifactFailure(cause: unknown): unknown {
  if (!(cause instanceof ProjectError)) return cause
  switch (cause.code) {
    case "AUTHENTICATED_ARTIFACT_INVALID":
      if (cause.cause instanceof LocalAaError && cause.cause.code === "LOCAL_AA_ARTIFACT_INVALID")
        return cause.cause
      return localAaFailure("LOCAL_AA_ARTIFACT_INVALID", cause.cause)
    case "INTEGRITY_KEY_INVALID":
      return localAaFailure("LOCAL_AA_INPUT_INVALID")
    case "IMMUTABLE_CONFLICT":
      return localAaFailure("LOCAL_AA_IDENTITY_CONFLICT")
    default:
      return cause
  }
}

function assertIntegrityKey(key: Uint8Array): void {
  if (!(key instanceof Uint8Array) || key.byteLength !== 32)
    throw localAaFailure("LOCAL_AA_INPUT_INVALID")
}

function assertArtifactAlias<T extends object>(
  value: T | undefined,
  alias: string,
  key: "alias",
): T | undefined {
  if (value !== undefined) {
    const record = value as Readonly<Record<string, unknown>>
    if (record[key] !== alias) throw localAaFailure("LOCAL_AA_IDENTITY_CONFLICT")
  }
  return value
}

function observationPath(root: string, attemptId: string): string {
  return `${root}/observations/${safeAttemptId(attemptId)}.json`
}

function outcomePath(root: string, attemptId: string): string {
  return `${root}/outcomes/${safeAttemptId(attemptId)}.json`
}

function safeAttemptId(input: string): string {
  if (!/^[a-f0-9]{64}$/.test(input)) throw localAaFailure("LOCAL_AA_HISTORY_INVALID")
  return input
}

async function assertExactDirectoryMembership(
  projectRoot: string,
  path: string,
  allowed: ReadonlySet<string>,
  maxEntries: number,
): Promise<void> {
  const observed = await resolveOptionalProjectDirectoryWithIdentity(projectRoot, path)
  if (observed === undefined) return
  await readObservedProjectDirectory(observed, path, async (directory) => {
    const names = await boundedDirectoryNames(directory, maxEntries)
    if (names.some((name) => !allowed.has(name))) throw localAaFailure("LOCAL_AA_HISTORY_INVALID")
  })
}

async function boundedDirectoryNames(
  directory: AsyncIterable<Dirent>,
  maximum: number,
): Promise<string[]> {
  const names: string[] = []
  for await (const entry of directory) {
    names.push(entry.name)
    if (names.length > maximum) throw localAaFailure("LOCAL_AA_HISTORY_INVALID")
  }
  return names
}

function assertEnrollmentBinding(
  alias: string,
  plan: LocalAaPairPlan,
  enrollment: LocalAaPairEnrollment,
): void {
  if (
    (plan.schema === "goppi.local_aa_pair_plan.v2") !==
      (enrollment.schema === "goppi.local_aa_pair_enrollment.v2") ||
    enrollment.alias !== alias ||
    enrollment.plan_digest !== plan.content_digest ||
    canonicalJson(enrollment.arm_order) !== canonicalJson(plan.arm_order)
  )
    throw localAaFailure("LOCAL_AA_HISTORY_INVALID")
}

function assertObservationBinding(
  observation: LocalAaProcessObservation,
  enrollment: LocalAaPairEnrollment,
  armPosition: 0 | 1,
  arm: "baseline" | "candidate",
  caseId: string,
  operation: "runner" | "verifier",
  attemptId: string,
): void {
  if (
    (observation.schema === "goppi.local_aa_process_observation.v2") !==
      (enrollment.schema === "goppi.local_aa_pair_enrollment.v2") ||
    observation.aa_run_id !== enrollment.aa_run_id ||
    observation.enrollment_digest !== enrollment.content_digest ||
    observation.arm_position !== armPosition ||
    observation.arm !== arm ||
    observation.case_id !== caseId ||
    observation.operation !== operation ||
    observation.receipt.attempt_id !== attemptId ||
    observation.request_commitment.request_digest !== observation.receipt.request_digest ||
    (operation === "runner") ===
      (observation.request_commitment.expected_public_identity_digest !== undefined)
  )
    throw localAaFailure("LOCAL_AA_HISTORY_INVALID")
}

function assertOutcomeBinding(
  outcome: LocalAaParsedOutcome,
  observation: LocalAaProcessObservation,
  plan: LocalAaPairPlan,
  enrollment: LocalAaPairEnrollment,
  armPosition: 0 | 1,
  arm: "baseline" | "candidate",
  caseId: string,
  attemptId: string,
): void {
  const expectedCase = enrollment.approved.evalset.cases.find((entry) => entry.case_id === caseId)
  const publicOutcome = outcome.outcome
  if (expectedCase === undefined) throw localAaFailure("LOCAL_AA_HISTORY_INVALID")
  const expectedPublicIdentityDigest = deriveLocalAaExpectedPublicIdentityDigest({
    runId: enrollment.aa_run_id,
    logicalStage: "held_in",
    arm,
    armPosition,
    caseId,
    configDigest: enrollment.project_config.content_digest,
    harness: {
      harnessVersion: enrollment.harness.harness_version,
      manifest: enrollment.harness.manifest,
    },
    traceDigest: publicOutcome.trace_digest,
    verifier: {
      verifierId: expectedCase.verifier.verifier_id,
      verifierDigest: expectedCase.verifier.verifier_digest,
      verifierRuntimeDigest:
        plan.schema === "goppi.local_aa_pair_plan.v2"
          ? calculateNativeVerifierRuntimeDigest({
              verifierLogicDigest: expectedCase.verifier.verifier_digest,
              executable: plan.verifier.executable,
              profileIdentityDigest: plan.verifier.profile_identity_digest,
              argv: plan.verifier.argv,
            })
          : calculateVerifierRuntimeDigest({
              verifierLogicDigest: expectedCase.verifier.verifier_digest,
              imageRepoDigest: plan.verifier.image_repo_digest,
              executable: plan.verifier.executable,
              argv: plan.verifier.argv,
            }),
    },
    evalsetDigest: enrollment.approved.evalset.content_digest,
    splitPolicyDigest: enrollment.approved.partition_receipt.split_policy_digest,
    assignmentDigest: enrollment.approved.partition_receipt.assignment_digest,
  })
  if (
    (outcome.schema === "goppi.local_aa_parsed_outcome.v2") !==
      (enrollment.schema === "goppi.local_aa_pair_enrollment.v2") ||
    outcome.aa_run_id !== enrollment.aa_run_id ||
    outcome.enrollment_digest !== enrollment.content_digest ||
    outcome.arm_position !== armPosition ||
    outcome.arm !== arm ||
    outcome.case_id !== caseId ||
    outcome.verifier_attempt_id !== attemptId ||
    outcome.verifier_observation_digest !== observation.content_digest ||
    outcome.expected_public_identity_digest !== expectedPublicIdentityDigest ||
    observation.request_commitment.expected_public_identity_digest !==
      expectedPublicIdentityDigest ||
    observation.receipt.termination_reason !== "completed" ||
    !observation.receipt.output_available ||
    observation.receipt.exit_code !== 0 ||
    publicOutcome.case_id !== caseId ||
    publicOutcome.run_id !== enrollment.aa_run_id ||
    publicOutcome.variant_id !== arm ||
    publicOutcome.split !== "held_in" ||
    publicOutcome.agent.version !== enrollment.harness.harness_version ||
    canonicalJson(publicOutcome.agent.manifest) !== canonicalJson(enrollment.harness.manifest) ||
    publicOutcome.config_hash !== enrollment.project_config.content_digest ||
    publicOutcome.verifier.verifier_id !== expectedCase.verifier.verifier_id ||
    publicOutcome.verifier.verifier_digest !== expectedCase.verifier.verifier_digest ||
    publicOutcome.evalset_digest !== enrollment.approved.evalset.content_digest ||
    publicOutcome.split_policy_digest !==
      enrollment.approved.partition_receipt.split_policy_digest ||
    publicOutcome.assignment_digest !== enrollment.approved.partition_receipt.assignment_digest
  )
    throw localAaFailure("LOCAL_AA_HISTORY_INVALID")
}

function localAaFailure(code: LocalAaErrorCode, cause?: unknown): Error {
  return new LocalAaError(code, {}, cause === undefined ? undefined : { cause })
}
