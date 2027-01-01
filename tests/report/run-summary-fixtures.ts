import { MeasurementPolicyV2Schema } from "../../src/measurement/policy.js"
/**
 * Builds a real project tree for the run summary export: a sealed plan, a manual cycle,
 * the verifier evidence bundles on disk, an integrity key, an alias reservation and an
 * authenticated stored result.
 *
 * The export reads through the product's own loaders, so a fixture that skipped any of
 * these would exercise nothing. In particular the verifier evidence bundles are written
 * here because the live Docker path writes them, and the per-case rows of the table can
 * only come from those files.
 */

import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { parseStageExecution } from "../../src/application/cycle/boundaries.js"
import { runManualCycle } from "../../src/application/cycle/service.js"
import { loadLocalIntegrityKey } from "../../src/application/live-execution/integrity-key.js"
import type { LocalDockerCyclePlan } from "../../src/application/live-execution/plan.js"
import {
  loadLocalRunResult,
  storeLocalRunResult,
} from "../../src/application/live-execution/run-store.js"
import type { VerifierEvidenceBundle } from "../../src/binding/types.js"
import { calculateVerifierEvidenceDigest } from "../../src/binding/verifier-evidence-digest.js"
import { calculateLengthPrefixedSha256 } from "../../src/content-addressing/length-prefixed-sha256.js"
import type { ApprovedEvalsetBundle } from "../../src/evalset/storage.js"
import { sealStageExecutionAttestation } from "../../src/measurement/receipts.js"
import {
  buildStageRepeatRegistry,
  calculateRepeatRunId,
  calculateRepeatSetDigest,
} from "../../src/measurement/repeat-evidence.js"
import {
  type DockerProcessRequestV1,
  type DockerTerminalReason,
  sealDockerProcessReceipt,
  validateDockerProcessRequest,
} from "../../src/runtime/docker-contracts.js"
import { completedStage, createFixture, stoppedStage } from "../application/cycle-fixtures.js"
import { configBundle, runBundle } from "../application/cycle-verifier-fixtures.js"
import { publishHistoricalLocalRunResult } from "../application/live-execution/historical-run-artifacts.js"
import {
  fixtureAuthoring,
  fixtureRunId,
  reserveCurrentFixtureRun,
  reserveFixtureRun,
  storeFixturePlan,
  writeMeasurementReceipts,
  writeStoredRunProject,
  writeVerifierBundle,
} from "../application/live-execution/stored-run-fixtures.js"

export {
  evidencePathFor,
  writeApprovedEvalset,
} from "../application/live-execution/stored-run-fixtures.js"

const DIGEST = `sha256:${"a".repeat(64)}`

export type RunProject = Readonly<{
  root: string
  alias: string
  key: Uint8Array
  plan: LocalDockerCyclePlan
  result: Awaited<ReturnType<typeof loadLocalRunResult>>
}>

export type FixtureOptions = Readonly<{
  alias?: string
  /** `stopped` closes the only stage without evaluating it. */
  stage?: "evaluated" | "stopped"
  /**
   * How far the cycle runs before it pauses. `held_in` evaluates two stages, which is the
   * only shape that seals an interval signal (`target_improvement` under a v2 measurement
   * policy) and therefore the only one whose report carries an effect estimate.
   */
  pauseAfter?: "same_batch" | "held_in"
  /**
   * `2` runs the repeated path: a `goppi.manual_cycle_result.v2` cycle whose stages seal a
   * repeat registry. The measurement receipt
   * then pins its two evidence digests to repeat 0, so the case table covers one repeat.
   */
  repeats?: 1 | 2
  /**
   * Rewrite each arm's outcomes before they are sealed and written, in every evaluated stage
   * and, on a repeated run, in every repeat.
   */
  candidate?: (bundle: VerifierEvidenceBundle) => VerifierEvidenceBundle
  baseline?: (bundle: VerifierEvidenceBundle) => VerifierEvidenceBundle
  /** Docker attempts to store; a Pi profile is required before any may carry usage. */
  attempts?: readonly AttemptSpec[]
  /** Connectivity waits to seal into the result, as `[attemptId, waitedSeconds, outcome]`. */
  transportWaits?: readonly (readonly [
    string,
    number,
    "waiting" | "connected" | "budget_exhausted",
  ])[]
  /** Stored runner attempt ids a resume replayed as missing, sealed as `resume_replays`. */
  resumeReplays?: readonly string[]
  /** Override for historical-result coverage; new fixtures default to Pi 1.8.0. */
  profile?: "pi_0_84_4" | "pi_1_3_0" | "pi_1_8_0" | "synthetic_conformance"
  /** A Pi runner block, which is the only one that declares a model and a thinking level. */
  runner?: "conformance" | "pi"
  /** Omitted on purpose when absent: a plan may legally not declare one. */
  thinkingLevel?: "low" | "high" | "max"
  caseImages?: LocalDockerCyclePlan["case_images"]
  /**
   * `current` stores the run as a current goppi does (a v3 reservation whose marker records the
   * current fixed-program version, and a v4 result), so loading it reopens no historical
   * evidence; the default stores a historical v1 reservation and a v1 or v2 result.
   */
  format?: "historical" | "current"
}>

export type AttemptSpec = Readonly<{
  caseId: string
  variant: "baseline" | "candidate"
  reason: DockerTerminalReason
  durationMs?: number | null
  usage?: Readonly<{
    input: number
    output: number
    costUsd: number
    cacheTokens?: Readonly<{ read: number; write: number }>
  }>
  /** A transport failure's recorded lower bound; mutually exclusive with `usage`. */
  transportError?: string
  /** Required on a repeated run: a v2 cycle accepts only v2 observations. */
  repeatIndex?: number
  /**
   * Defaults to `runner`. The store accepts usage on a verifier attempt although the live
   * path never writes it, so a test can check that the table reads it rather than assumes.
   */
  operation?: "runner" | "verifier"
}>

export async function createRunProject(options: FixtureOptions = {}): Promise<RunProject> {
  const root = await mkdtemp(join(tmpdir(), "goppi-run-summary-"))
  const alias = options.alias ?? "summary-fixture"
  const repeats = options.repeats ?? 1
  const key = await loadLocalIntegrityKey(root, { create: true })
  // Every live run leaves its approved evalset, sealed config and stored proposal behind, and
  // the result is re-verified against them on load, so every fixture writes them.
  const project = await writeStoredRunProject(root)
  const plan = await storeFixturePlan(root, planAuthoring(options))
  const cycleFixture = createFixture(root)
  const cycleInput = {
    ...cycleFixture.input,
    pause_after_stage: options.pauseAfter ?? "same_batch",
  }
  const context = {
    ...cycleFixture.ports.context,
    measurementPolicy: MeasurementPolicyV2Schema.parse(plan.measurement_policy),
    gatePolicy: plan.gate_policy,
    projectConfigDigest: project.config.content_digest,
  }
  // A current goppi reserves the run before its cycle writes anything under it.
  const currentReservation =
    options.format === "current"
      ? await reserveCurrentFixtureRun(
          root,
          plan,
          await fixtureRunId(root, plan, { pauseAfterStage: cycleInput.pause_after_stage }),
          alias,
          key,
        )
      : undefined
  const cycle = await runManualCycle(cycleInput, {
    ...cycleFixture.ports,
    context,
    executeStage: async (request) => {
      if (options.stage === "stopped") return stoppedStage(request, "partial", [])
      const completed = completedStage(request.stage, request.run_id)
      if (repeats === 1) {
        const configDigest = request.project_config_digest
        const boundBaseline = bindVerifiers(
          configBundle(completed.baseline, configDigest),
          request.approved,
        )
        const baseline =
          options.baseline === undefined ? boundBaseline : options.baseline(boundBaseline)
        const boundCandidate = bindVerifiers(
          configBundle(completed.candidate, configDigest),
          request.approved,
        )
        const candidate =
          options.candidate === undefined ? boundCandidate : options.candidate(boundCandidate)
        await writeVerifierBundle(root, baseline)
        await writeVerifierBundle(root, candidate)
        return { kind: "completed" as const, baseline, candidate }
      }
      // The repeated path uses one baseline/candidate pair per
      // repeat, each keyed by its own repeat run id and written where the loaders read.
      const entries = []
      for (let repeatIndex = 0; repeatIndex < repeats; repeatIndex += 1) {
        const repeatRunId = calculateRepeatRunId({
          runId: request.run_id,
          stage: request.stage,
          stageInputDigest: request.stage_input_digest,
          repeatIndex,
        })
        const configDigest = request.project_config_digest
        const boundBaseline = bindVerifiers(
          configBundle(runBundle(completed.baseline, repeatRunId), configDigest),
          request.approved,
        )
        const baseline =
          options.baseline === undefined ? boundBaseline : options.baseline(boundBaseline)
        const bound = bindVerifiers(
          configBundle(runBundle(completed.candidate, repeatRunId), configDigest),
          request.approved,
        )
        const candidate = options.candidate === undefined ? bound : options.candidate(bound)
        await writeVerifierBundle(root, baseline)
        await writeVerifierBundle(root, candidate)
        entries.push({
          repeat_index: repeatIndex,
          repeat_run_id: repeatRunId,
          baseline,
          candidate,
        })
      }
      return { kind: "completed_repeats" as const, repeats: entries }
    },
    attestExecution: async (execution, request) => {
      const parsed = parseStageExecution(execution)
      if (parsed.kind !== "completed_repeats") {
        return cycleFixture.ports.attestExecution(parsed, request)
      }
      const registry = buildStageRepeatRegistry(parsed.repeats)
      return sealStageExecutionAttestation({
        schema: "goppi.stage_execution_attestation.v2",
        run_id: request.run_id,
        stage: request.stage,
        stage_input_digest: request.stage_input_digest,
        project_config_digest: request.project_config_digest,
        case_ids: parsed.repeats[0]?.baseline.outcomes.map((outcome) => outcome.case_id),
        expected_repeats: repeats,
        repeats: registry,
        repeat_set_digest: calculateRepeatSetDigest(registry),
      })
    },
  })
  if (currentReservation !== undefined && currentReservation.run_id !== cycle.run_id)
    throw new Error("the fixture cycle ran under another run id than the one reserved")
  const reservation = currentReservation ?? (await reserveFixtureRun(root, plan, cycle, alias))
  await writeMeasurementReceipts(root, cycle)
  const stageInputDigest = cycle.stage_artifacts.find(
    (artifact) => artifact.stage === "same_batch",
  )?.stage_input_digest
  const common = {
    reservation,
    profile: options.profile ?? ("pi_1_8_0" as const),
    observations: (options.attempts ?? []).map((spec, index) =>
      attemptObservation(
        spec,
        index,
        spec.repeatIndex === undefined || stageInputDigest === undefined
          ? undefined
          : calculateRepeatRunId({
              runId: cycle.run_id,
              stage: "same_batch",
              stageInputDigest,
              repeatIndex: spec.repeatIndex,
            }),
      ),
    ),
    ...(options.resumeReplays === undefined ? {} : { resume_replays: options.resumeReplays }),
    ...(options.transportWaits === undefined
      ? {}
      : {
          transport_waits: options.transportWaits.map(([attemptId, waited, outcome]) => ({
            schema: "goppi.transport_wait.v1" as const,
            attempt_id: attemptId,
            started_at: "2026-09-16T00:00:00.000Z",
            ended_at: "2026-09-16T00:01:45.000Z",
            outcome,
            budget_seconds: 1_800,
            waited_seconds: waited,
            probes: [
              { delay_seconds: 0, connected: false, observed_at: "2026-09-16T00:00:00.000Z" },
              {
                delay_seconds: waited,
                connected: outcome === "connected",
                observed_at: "2026-09-16T00:01:45.000Z",
              },
            ],
          })),
        }),
  }
  if (options.format === "current")
    await storeLocalRunResult(
      root,
      { schema: "goppi.local_run_result.v4", backend: "docker", cycle, ...common },
      key,
    )
  else
    await publishHistoricalLocalRunResult(
      root,
      cycle.schema === "goppi.manual_cycle_result.v2"
        ? { schema: "goppi.local_run_result.v2", cycle, ...common }
        : { schema: "goppi.local_run_result.v1", cycle, ...common },
      key,
    )
  return { root, alias, key, plan, result: await loadLocalRunResult(root, alias, key) }
}

/**
 * The verifier identities the approved evalset declares per case. A repeated stage verifies
 * full provenance, so a bundle carrying the generic fixture verifier is rejected there.
 */
function bindVerifiers(
  bundle: VerifierEvidenceBundle,
  approved: ApprovedEvalsetBundle,
): VerifierEvidenceBundle {
  return reseal({
    ...bundle,
    outcomes: bundle.outcomes.map((outcome) => {
      const evalCase = approved.evalset.cases.find((item) => item.case_id === outcome.case_id)
      if (evalCase === undefined) throw new Error("missing fixture eval case")
      return {
        ...outcome,
        verifier: {
          verifier_id: evalCase.verifier.verifier_id,
          verifier_digest: evalCase.verifier.verifier_digest,
        },
      }
    }),
  })
}

function planAuthoring(options: FixtureOptions): unknown {
  const authoring = fixtureAuthoring("v5", options.repeats ?? 1)
  const plan =
    options.runner !== "pi"
      ? authoring
      : {
          ...authoring,
          runner: {
            profile: "pi_1_8_0",
            image_repo_digest: `goppi-cases@${DIGEST}`,
            executable: "/bin/sh",
            network: "bridge",
            provider: "example-provider",
            model: "example-model-1",
            ...(options.thinkingLevel === undefined
              ? {}
              : { thinking_level: options.thinkingLevel }),
            ordinary_environment_names: [],
            credential_environment_names: ["EXAMPLE_PROVIDER_API_KEY"],
          },
        }
  if (options.caseImages === undefined) return plan
  const first = options.caseImages[0]
  if (first === undefined) throw new Error("case image fixture requires at least one binding")
  return {
    ...plan,
    runner: { ...plan.runner, image_repo_digest: first.runner_image_repo_digest },
    verifier: { ...plan.verifier, image_repo_digest: first.verifier_image_repo_digest },
    case_images: options.caseImages,
  }
}

/** Reseals a bundle after its outcomes were rewritten, so the digest still matches. */
export function reseal(bundle: VerifierEvidenceBundle): VerifierEvidenceBundle {
  const { content_digest: _digest, ...payload } = bundle
  return { ...payload, content_digest: calculateVerifierEvidenceDigest(payload) }
}

export function withOutcome(
  bundle: VerifierEvidenceBundle,
  caseId: string,
  outcome: VerifierEvidenceBundle["outcomes"][number]["outcome"],
): VerifierEvidenceBundle {
  return reseal({
    ...bundle,
    outcomes: bundle.outcomes.map((item) =>
      item.case_id === caseId ? { ...item, outcome } : item,
    ),
  })
}

export function withHarnessVersion(
  bundle: VerifierEvidenceBundle,
  version: string,
): VerifierEvidenceBundle {
  return reseal({
    ...bundle,
    outcomes: bundle.outcomes.map((item) => ({ ...item, agent: { ...item.agent, version } })),
  })
}

function attemptObservation(spec: AttemptSpec, index: number, repeatRunId?: string) {
  const operation = spec.operation ?? "runner"
  const request: DockerProcessRequestV1 = {
    schema: "goppi.docker_process_request.v1",
    attempt_id:
      repeatRunId === undefined
        ? `summary-attempt-${index}`
        : calculateLengthPrefixedSha256([
            "goppi:local-docker-attempt-id:v2",
            repeatRunId,
            spec.variant,
            spec.caseId,
            operation,
          ]).slice("sha256:".length),
    operation,
    image_repo_digest: `node@${DIGEST}`,
    executable: "/usr/local/bin/node",
    argv: [],
    working_directory: "/tmp",
    stdin: { content: "fixture", max_bytes: 1024 },
    environment: {},
    network: "none",
    limits: {
      workload_timeout_ms: 1000,
      docker_cli_timeout_ms: 1000,
      output_bytes: 1024,
      memory_bytes: 134_217_728,
      cpu_count: 1,
      pids: 64,
      tmpfs_bytes: 16_777_216,
    },
  }
  const parsed = validateDockerProcessRequest(request)
  if (!parsed.ok) throw new Error("invalid fixture Docker request")
  const completed = spec.reason === "completed"
  return {
    ...(spec.repeatIndex === undefined || repeatRunId === undefined
      ? {}
      : {
          schema: "goppi.local_process_observation.v2" as const,
          repeat_index: spec.repeatIndex,
          repeat_run_id: repeatRunId,
        }),
    stage: "same_batch" as const,
    variant: spec.variant,
    case_id: spec.caseId,
    operation,
    receipt: sealDockerProcessReceipt({
      schema: "goppi.docker_process_receipt.v1",
      evidence_class: "trusted_local_operator_observation",
      attempt_id: request.attempt_id,
      request_digest: parsed.requestDigest,
      image_repo_digest: request.image_repo_digest,
      image_id: DIGEST,
      platform: "linux",
      architecture: "arm64",
      container_id: null,
      termination_reason: spec.reason,
      exit_code: completed ? 0 : null,
      oom_killed: false,
      output_available: completed,
      stdout_digest: completed ? DIGEST : null,
      stderr_digest: completed ? DIGEST : null,
      observed_started_at: "2026-09-15T00:00:00.000Z",
      observed_finished_at: "2026-09-15T00:00:01.000Z",
      duration_ms: spec.durationMs === undefined ? 1000 : spec.durationMs,
    }),
    ...(spec.usage === undefined
      ? {}
      : {
          usage: {
            input_tokens: spec.usage.input,
            output_tokens: spec.usage.output,
            total_tokens: spec.usage.input + spec.usage.output,
            pi_reported_cost_usd: spec.usage.costUsd,
            ...(spec.usage.cacheTokens === undefined
              ? {}
              : { cache_tokens: spec.usage.cacheTokens }),
          },
        }),
    ...(spec.transportError === undefined
      ? {}
      : {
          unknown_cost: {
            kind: "transport_error" as const,
            error_message: spec.transportError,
            completed_assistant_messages: 0 as const,
            lower_bound: {
              input_tokens: 0 as const,
              output_tokens: 0 as const,
              total_tokens: 0 as const,
              pi_reported_cost_usd: 0 as const,
            },
          },
        }),
  }
}
