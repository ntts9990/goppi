import { chmod, mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { initializeProject } from "../../../src/application/init.js"
import { createLocalDockerCommandPort } from "../../../src/application/live-execution/command.js"
import {
  createLocalDockerCyclePlan,
  storeLocalDockerCyclePlan,
} from "../../../src/application/live-execution/plan.js"
import { resolveLocalReference } from "../../../src/application/live-execution/references.js"
import { developmentStageCaseIds } from "../../../src/evalset/stage-partition.js"
import { loadApprovedEvalset } from "../../../src/evalset/storage.js"
import { exampleDeclaredModel } from "../../support/provider-selection.js"

export const DOCKER_PLAN_IMAGE =
  "node@sha256:ba849c60be29959425b8734d57b8b4b7d56f98edd9504c9af091d5281095a71e"
export const DOCKER_CYCLE_CREDENTIAL = "transport-cycle-key-0123456789"

/**
 * A project with the example's evalset and proposal, and a sealed Docker plan whose runner is Pi at
 * an OpenAI-compatible endpoint. No container starts here: a script answers the image lookups.
 */
export async function prepareDockerPiCycle(
  root: string,
  options: Readonly<{
    maximumCaseDropRate?: number
    maxConsecutiveTransportFailures?: number
    caseIds?: readonly string[]
    rolloutCostUsd?: number
    /** The proposal's session-count limit; the example's own limit unless a test lowers it. */
    maxRuns?: number
    /** How often the plan runs each case; the example runs it once. At least 2. */
    repeats?: number
    caseCostUsd?: number
    /** Replaces fields of the Pi runner that the plan seals; `undefined` removes a field. */
    runner?: Readonly<Record<string, unknown>>
    /** Replaces fields of the example's verifier and resources. */
    verifier?: Readonly<Record<string, unknown>>
    resources?: Readonly<Record<string, unknown>>
    /** Replaces the time limit of one attempt. The example has 10 seconds. */
    attemptTimeoutMs?: number
    /** Adds files to the harness before the proposal and the plan read it. */
    prepareHarness?: () => Promise<void>
  }> = {},
) {
  await mkdir(join(root, "harness"))
  await initializeProject(root, "./harness")
  const docker = join(root, "fake-docker.sh")
  await writeFile(docker, `#!/bin/sh\nprintf '%s\\n' '["${DOCKER_PLAN_IMAGE}"]'\n`, "utf8")
  await chmod(docker, 0o700)
  const execute = createLocalDockerCommandPort({
    resolveCredential: async () => ({ EXAMPLE_PROVIDER_API_KEY: DOCKER_CYCLE_CREDENTIAL }),
    dockerExecutable: docker,
  })
  const command = (name: "init" | "evalset" | "propose" | "cycle", args: string[]) =>
    execute({
      schema: "goppi.command_request.v1",
      command: name,
      args,
      format: "json",
      host: { kind: "pi_extension", trusted: true, has_ui: true },
      system: { cwd: root, env: {}, node_version: "24.20.0", platform: process.platform },
    })
  const initialized = await command("init", ["example", "--scenario", "better"])
  await options.prepareHarness?.()
  const paths = (
    initialized.data as {
      paths: {
        evalset_authoring: string
        evalset_approval: string
        proposal_import: string
        docker_plan_authoring: string
      }
    }
  ).paths
  // The example is priced for the free conformance runner; a Pi run needs a cost allowance
  // on each case and on the proposal, or the rollout budget refuses the first attempt. The
  // example also allows a single step, and a provider outage needs two turns to exist: one
  // that completes and is billed, and one the connection ends. Two is still a budget, and the
  // single-turn streams the other tests script are unaffected by the larger allowance.
  const evalset = JSON.parse(await readFile(join(root, paths.evalset_authoring), "utf8"))
  const requestedCaseIds = options.caseIds
  const cases =
    requestedCaseIds === undefined
      ? evalset.cases
      : evalset.cases.filter((evalCase: { case_id: string }) =>
          requestedCaseIds.includes(evalCase.case_id),
        )
  if (requestedCaseIds !== undefined && cases.length !== requestedCaseIds.length)
    throw new Error("test case selection did not match the generated evalset")
  await writeFile(
    join(root, paths.evalset_authoring),
    JSON.stringify({
      ...evalset,
      cases: cases.map((evalCase: { budget: object }) => ({
        ...evalCase,
        budget: {
          ...evalCase.budget,
          max_cost_usd: options.caseCostUsd ?? 1,
          max_steps: 2,
          ...(options.attemptTimeoutMs === undefined
            ? {}
            : { timeout_ms: options.attemptTimeoutMs }),
        },
      })),
    }),
    "utf8",
  )
  const proposal = JSON.parse(await readFile(join(root, paths.proposal_import), "utf8"))
  await writeFile(
    join(root, paths.proposal_import),
    JSON.stringify({
      ...proposal,
      rollout_budget: {
        ...proposal.rollout_budget,
        max_cost_usd: options.rolloutCostUsd ?? 5,
        ...(options.maxRuns === undefined ? {} : { max_runs: options.maxRuns }),
      },
    }),
    "utf8",
  )
  await command("evalset", ["draft", "--spec", paths.evalset_authoring])
  const approval = JSON.parse(await readFile(join(root, paths.evalset_approval), "utf8"))
  await writeFile(
    join(root, paths.evalset_approval),
    JSON.stringify({
      ...approval,
      reviewer_id: "transport-cycle-reviewer-v1",
      decided_at: "2026-09-16T00:00:00Z",
      leakage_checklist: {
        no_solution_diffs: true,
        no_hidden_verifier_in_authoring: true,
        split_fixed_before_candidate_results: true,
        private_confirm_separated: true,
      },
      case_ids: cases.map((evalCase: { case_id: string }) => evalCase.case_id),
    }),
    "utf8",
  )
  await command("evalset", [
    "approve",
    "--draft",
    "synthetic-local-better-v1",
    "--spec",
    paths.evalset_approval,
  ])
  await command("propose", ["import", "--spec", paths.proposal_import])
  const authoring = JSON.parse(await readFile(join(root, paths.docker_plan_authoring), "utf8"))
  const spec = {
    ...authoring,
    runner: {
      profile: "pi_1_8_0",
      image_repo_digest: DOCKER_PLAN_IMAGE,
      network: "bridge",
      provider: "openai_compatible",
      endpoint: "https://api.example-provider.test/v1",
      model: "example-model-1",
      credential_environment_names: ["EXAMPLE_PROVIDER_API_KEY"],
      // The example harness ships a tool implementation, which Pi loads only as an extension.
      pi_resources: { extension_entrypoints: ["harness/tools/task-runner.mjs"] },
      declared_model: exampleDeclaredModel(),
      ...(options.maxConsecutiveTransportFailures === undefined
        ? {}
        : { max_consecutive_transport_failures: options.maxConsecutiveTransportFailures }),
      ...options.runner,
    },
    verifier: { ...authoring.verifier, ...options.verifier },
    resources: {
      ...authoring.resources,
      ...(options.attemptTimeoutMs === undefined
        ? {}
        : { workload_timeout_ms: options.attemptTimeoutMs }),
      ...options.resources,
    },
    ...(options.repeats === undefined
      ? {}
      : { schema: "goppi.local_docker_cycle_plan_authoring.v5", repeats: options.repeats }),
    measurement_policy: {
      ...authoring.measurement_policy,
      ...(options.repeats === undefined ? {} : { expected_repeats: options.repeats }),
      completeness: {
        maximum_case_drop_rate:
          options.maximumCaseDropRate ??
          authoring.measurement_policy.completeness.maximum_case_drop_rate,
      },
    },
  }
  for (const [name, value] of Object.entries(options.runner ?? {}))
    if (value === undefined) Reflect.deleteProperty(spec.runner, name)
  const approvedDraftDigest = await resolveLocalReference(root, "draft", spec.approved_draft)
  const approved = await loadApprovedEvalset(join(root, "goppi.project.json"), approvedDraftDigest)
  const plan = createLocalDockerCyclePlan(spec, {
    forSelfImprovementGate: true,
    approvedDraftDigest,
    proposalDigest: await resolveLocalReference(root, "proposal", spec.proposal),
    stageCases: developmentStageCaseIds(approved.partition),
  })
  return {
    root,
    plan: await storeLocalDockerCyclePlan(root, plan, { forSelfImprovementGate: true }),
    command,
  }
}
