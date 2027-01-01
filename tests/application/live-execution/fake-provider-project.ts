import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { expect } from "vitest"

import {
  executeBaselineDiscovery,
  prepareBaselineDiscovery,
} from "../../../src/application/baseline-discovery/service.js"
import {
  type ApplicationCommandRequest,
  sealApplicationCommandResult,
} from "../../../src/application/command-contracts.js"
import {
  refuseUnreadableLocalRunView,
  renderApplicationCommand,
} from "../../../src/application/command-presentation.js"
import { createLocalCommandPort } from "../../../src/application/live-execution/command.js"
import { runLocalNativeCycle } from "../../../src/application/live-execution/cycle.js"
import { loadLocalIntegrityKey } from "../../../src/application/live-execution/integrity-key.js"
import { localRunView } from "../../../src/application/live-execution/run-view.js"
import { createApplicationCommandService } from "../../../src/application/orchestration/command-service.js"
import { enrollProjectDataIdentity } from "../../../src/project/project-identity-store.js"
import {
  installProviderRedirect,
  PROVIDER_REDIRECT_EXTENSION,
  startFakeOpenAiProvider,
} from "../../support/fake-openai-provider.js"
import { EXAMPLE_CREDENTIAL_ENV, EXAMPLE_ENDPOINT } from "../../support/provider-selection.js"
import { preparePairedTrajectoryCycleFixture } from "./paired-trajectory-fixture.js"

const EXTRA_EXTENSION = "harness/middleware/extra-extension.mjs"
const CREDENTIAL = "fake-provider-key-000000"

type ProviderBehavior = Parameters<typeof startFakeOpenAiProvider>[0]

/** A project whose real Pi sends every model request to a fake provider. */
export async function fakeProviderProject(
  input: Readonly<{
    provider: ProviderBehavior
    costCapUsd: number
    runner?: Readonly<Record<string, unknown>>
    /** The source of one more Pi extension of the harness. */
    extension?: string
    endpoint?: string
    /** Fewer cases than the 12 of the example, because each case starts a real Pi. */
    exploreCases?: number
    /** One run of each case, and an improvement rule that three pairs can meet. */
    threePairsRule?: boolean
    stdoutBytes?: number
    caseMaxTokens?: number
    attemptTimeoutMs?: number
    onCleanup: (cleanup: () => Promise<void>) => void
  }>,
) {
  const root = await mkdtemp(join(tmpdir(), "goppi-fake-provider-"))
  input.onCleanup(() => rm(root, { recursive: true, force: true }))
  const provider = await startFakeOpenAiProvider(input.provider)
  input.onCleanup(provider.close)
  const endpoint = input.endpoint ?? EXAMPLE_ENDPOINT
  const { extension } = input
  const fixture = await preparePairedTrajectoryCycleFixture(root, {
    prepareHarness: async () => {
      await installProviderRedirect(root, { endpoint, baseUrl: provider.baseUrl })
      if (extension !== undefined) await writeFile(join(root, EXTRA_EXTENSION), extension)
    },
    runner: {
      endpoint,
      pi_resources: {
        extension_entrypoints: [
          PROVIDER_REDIRECT_EXTENSION,
          ...(extension === undefined ? [] : [EXTRA_EXTENSION]),
        ],
      },
      ...input.runner,
    },
    rolloutCostUsd: input.costCapUsd,
    ...(input.exploreCases === undefined
      ? {}
      : { exploreCases: input.exploreCases, confirmCases: 1 }),
    ...(input.threePairsRule === true
      ? { repeats: 1, improvementRule: { minimum_pairs: 3, alpha: 0.25 } }
      : {}),
    ...(input.stdoutBytes === undefined ? {} : { stdoutBytes: input.stdoutBytes }),
    ...(input.caseMaxTokens === undefined ? {} : { caseMaxTokens: input.caseMaxTokens }),
    // A real Pi needs more than the 10 seconds of the example to start on a busy computer.
    attemptTimeoutMs: input.attemptTimeoutMs ?? 120_000,
  })
  return { root, provider, fixture, costCapUsd: input.costCapUsd }
}
export type FakeProviderProject = Awaited<ReturnType<typeof fakeProviderProject>>

export async function prepareBaseline(
  { root, fixture, costCapUsd }: FakeProviderProject,
  retention: "verdict_only" | "audit_private" = "verdict_only",
) {
  await enrollProjectDataIdentity(root)
  const alias = "fake-provider"
  const budget = {
    max_fresh_runner_attempts: 12,
    max_reported_cost_usd: costCapUsd,
    reported_cost_is_not_provider_billing_cap: true,
  } as const
  const preparation = await prepareBaselineDiscovery({
    projectRoot: root,
    alias,
    plan: {
      schema: "goppi.baseline_discovery_plan_authoring.v2",
      plan_id: alias,
      approved_draft: fixture.plan.approved_draft,
      backend: "native",
      runner: fixture.plan.runner,
      verifier: fixture.plan.verifier,
      resources: fixture.plan.resources,
      rollout_budget: budget,
      retention_profile: retention,
    },
  })
  const execute = () =>
    executeBaselineDiscovery({
      projectRoot: root,
      alias,
      authorization: {
        schema: "goppi.baseline_execution_grant.v1",
        authorization_id: `${alias}-grant`,
        run_alias: alias,
        input_binding_digest: preparation.input_binding_digest,
        authorized_by: "baseline-test-reviewer",
        authorized_at: "2026-12-22T00:00:00.000Z",
        expires_at: "2026-12-23T00:00:00.000Z",
        ...budget,
      },
      now: new Date("2026-12-22T01:00:00.000Z"),
      resolvePrivateEnvironment: async () => ({ [EXAMPLE_CREDENTIAL_ENV]: CREDENTIAL }),
    })
  return {
    execute,
    grantConsumption: join(root, `.goppi/baseline-discoveries/${alias}/grant-consumption.json`),
  }
}

export function runPaired(
  { root, fixture }: FakeProviderProject,
  options: Pick<Parameters<typeof runLocalNativeCycle>[0], "pauseAfterStage"> = {},
) {
  return runLocalNativeCycle({
    forSelfImprovementGate: true,
    ...options,
    projectRoot: root,
    plan: fixture.plan,
    runAlias: "fake-provider-paired",
    resolveCredential: async () => ({ [EXAMPLE_CREDENTIAL_ENV]: CREDENTIAL }),
  })
}
export type PairedRunResult = Awaited<ReturnType<typeof runPaired>>

export function runnerObservations(result: PairedRunResult) {
  return result.observations.filter((observation) => observation.operation === "runner")
}

/** The report of a paired run, and the texts that `goppi cycle` and `goppi gate` show for it. */
export async function pairedReport(root: string, result: PairedRunResult) {
  const key = await loadLocalIntegrityKey(root, { create: false })
  const viewOf = (action: "report" | "cycle" | "gate") =>
    localRunView(root, result, action, { integrityKey: key })
  const textOf = async (action: "cycle" | "gate") =>
    renderApplicationCommand(
      sealApplicationCommandResult({
        schema: "goppi.command_result.v1",
        command: action,
        status: "success",
        code: "COMMAND_COMPLETED",
        exit_code: 0,
        data: await viewOf(action),
        human_review: "required",
        merge_authorized: false,
        revert_authorized: false,
      }),
    )
  return { view: await viewOf("report"), text: await textOf("cycle"), gate: await textOf("gate") }
}

/** The report states the cost of the run at the top and in its accounting, and both must agree. */
export function expectOneRunCost(markdown: string | undefined, cost: string) {
  const lines = markdown?.split("\n").filter((line) => /^- (?:Cost:|.*cost estimate:)/u.test(line))
  expect(lines).toHaveLength(2)
  expect(lines?.[0]).toContain(`-reported cost estimate: ${cost}`)
  expect(lines?.[1]).toBe(lines?.[0])
}

/** Runs a command that only reads stored records: a live command or a credential is an error. */
export async function runStoredCommand(
  root: string,
  command: ApplicationCommandRequest["command"],
  args: readonly string[],
) {
  const execute = createApplicationCommandService({
    executeLiveCommand: async () => {
      throw new Error("a stored record needs no live command")
    },
    executeLocalCommand: createLocalCommandPort({
      resolveCredential: async () => {
        throw new Error("a stored record needs no credential")
      },
    }),
  })
  return execute({
    schema: "goppi.command_request.v1",
    command,
    args: [...args],
    format: "human",
    host: { kind: "cli", trusted: true, has_ui: false },
    system: { cwd: root, env: {}, node_version: process.versions.node, platform: process.platform },
  })
}

/** Each command refuses a run view that it cannot read. It must show this one, with `fields`. */
export async function expectReadableRun(
  root: string,
  alias: string,
  fields: Readonly<Record<string, unknown>>,
) {
  for (const name of ["gate", "report", "measure"] as const) {
    const command = await runStoredCommand(root, name, ["--run", alias])
    expect(command).toMatchObject({ status: "success", exit_code: 0, data: fields })
    expect(refuseUnreadableLocalRunView(command)).toBeUndefined()
  }
  const shown = await runStoredCommand(root, "run", ["show", "--run", alias])
  expect(shown).toMatchObject({ status: "success", exit_code: 0, data: { view: fields } })
  expect(refuseUnreadableLocalRunView(shown)).toBeUndefined()
}
