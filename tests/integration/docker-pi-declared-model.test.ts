import { spawnSync } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeAll, describe, expect, it } from "vitest"

import { runLocalDockerCycle } from "../../src/application/live-execution/cycle.js"
import { localRunView } from "../../src/application/live-execution/run-view.js"
import {
  DOCKER_CYCLE_CREDENTIAL,
  prepareDockerPiCycle,
} from "../application/live-execution/docker-cycle-fixture.js"
import {
  type FakeProviderUsage,
  installProviderRedirect,
  PROVIDER_REDIRECT_EXTENSION,
  startFakeOpenAiProvider,
} from "../support/fake-openai-provider.js"
import {
  EXAMPLE_CREDENTIAL_ENV,
  EXAMPLE_ENDPOINT,
  exampleDeclaredModel,
} from "../support/provider-selection.js"
import { REAL_DOCKER_LIMITS } from "./real-docker-limits.js"

const describeDocker =
  Reflect.get(process.env, "GOPPI_DOCKER_TESTS") === "1" ? describe : describe.skip
const PI_IMAGE = "goppi-pi:1.8.0"
const TIMEOUT_MS = 180_000
const LARGE_USAGE = {
  prompt_tokens: 1_000_000,
  completion_tokens: 100_000,
  total_tokens: 1_100_000,
} as const
/** One request of `LARGE_USAGE` costs 0.15 US dollars, so the second one passes the cap. */
const PRICES = { input: 0.1, output: 0.5, cache_read: 0.1, cache_write: 0.1 } as const
/** One request of `LARGE_USAGE` costs 0.25 US dollars, which is the cap itself. */
const CAP_PRICES = { input: 0.125, output: 1.25, cache_read: 0.125, cache_write: 0.125 } as const
const CAP_USD = 0.25
const cleanups: Array<() => Promise<unknown>> = []
let piImageDigest: string
let hostAddress: string

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function docker(args: readonly string[]): string {
  const result = spawnSync("docker", args, { encoding: "utf8", timeout: 60_000 })
  if (result.status !== 0) throw new Error(`docker ${args[0]} failed: ${result.stderr}`)
  return result.stdout.trim()
}

/** Runs a whole cycle with Goppi's own Docker executor, the real Pi image and a fake provider. */
async function runCycle(
  input: Readonly<{
    usage: FakeProviderUsage
    prices: typeof PRICES | typeof CAP_PRICES
    level?: "low" | "high" | "max" | undefined
  }>,
) {
  const root = await mkdtemp(join(tmpdir(), "goppi-docker-declared-model-"))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const provider = await startFakeOpenAiProvider({ usage: () => input.usage, host: "0.0.0.0" })
  cleanups.push(provider.close)
  const project = await prepareDockerPiCycle(root, {
    prepareHarness: () =>
      installProviderRedirect(root, {
        endpoint: EXAMPLE_ENDPOINT,
        baseUrl: `http://${hostAddress}:${provider.port}/v1`,
      }),
    rolloutCostUsd: CAP_USD,
    attemptTimeoutMs: 120_000,
    runner: {
      image_repo_digest: piImageDigest,
      endpoint: EXAMPLE_ENDPOINT,
      pi_resources: { extension_entrypoints: [PROVIDER_REDIRECT_EXTENSION] },
      thinking_level: input.level,
      declared_model: exampleDeclaredModel({ prices: input.prices, reasoning: true }),
    },
    // The Pi image has Node.js, so the verifier needs no other image.
    verifier: { image_repo_digest: piImageDigest },
    resources: {
      docker_cli_timeout_ms: REAL_DOCKER_LIMITS.boundCliTimeoutMs,
      memory_bytes: 1_073_741_824,
      pids: 256,
      tmpfs_bytes: 67_108_864,
      work_tmpfs_bytes: 67_108_864,
    },
  })
  const result = await runLocalDockerCycle({
    forSelfImprovementGate: true,
    projectRoot: root,
    plan: project.plan,
    runAlias: "docker-declared-model",
    resolveCredential: async () => ({ [EXAMPLE_CREDENTIAL_ENV]: DOCKER_CYCLE_CREDENTIAL }),
  })
  return { provider, result, view: await localRunView(root, result, "report") }
}

describeDocker("a Docker paired run at an OpenAI-compatible endpoint, with a real Pi", () => {
  beforeAll(() => {
    piImageDigest = JSON.parse(
      docker(["image", "inspect", PI_IMAGE, "--format", "{{json .RepoDigests}}"]),
    )[0]
    // The cycle adds no host name to a container, so the test finds the address of the host first.
    const hosts = docker([
      ...["run", "--rm", "--add-host", "fake-provider:host-gateway", "--entrypoint", "cat"],
      ...[PI_IMAGE, "/etc/hosts"],
    ])
    hostAddress = /^(\d+(?:\.\d+){3})\s+fake-provider$/m.exec(hosts)?.[1] ?? ""
    expect(hostAddress).not.toBe("")
  })

  it.each([
    ["passes", "high", PRICES, 2, 0.3],
    ["equals", "low", CAP_PRICES, 1, 0.25],
    ["equals", "max", CAP_PRICES, 1, 0.25],
    ["equals", undefined, CAP_PRICES, 1, 0.25],
  ] as const)(
    "stops when the cost %s the cap, with the level %s in each request",
    async (_name, level, prices, attempts, costUsd) => {
      const { provider, result, view } = await runCycle({ usage: LARGE_USAGE, prices, level })
      expect(provider.requests.map(({ body }) => body["reasoning_effort"])).toEqual(
        Array.from({ length: attempts }, () => level),
      )
      expect(result.cycle.stage_artifacts[0]).toMatchObject({
        status: "closed",
        stop_receipt: { reason: "budget" },
      })
      expect(view).toMatchObject({
        thinking_level_sent: level ?? "not_sent",
        accounting: {
          cost: {
            status: "measured",
            pi_reported_estimate_usd: expect.closeTo(costUsd, 9),
            cost_source: "user_declared_token_prices",
          },
        },
      })
    },
    TIMEOUT_MS,
  )

  it(
    "records a response without usage as unknown and starts no other attempt",
    async () => {
      const { provider, result, view } = await runCycle({ usage: undefined, prices: PRICES })
      expect(provider.requests).toHaveLength(1)
      expect(
        result.observations.flatMap(({ unknown_cost }) =>
          unknown_cost ? [unknown_cost.kind] : [],
        ),
      ).toEqual(["usage_not_reported"])
      expect(view.accounting.cost).toMatchObject({
        usage_coverage: { runner_attempts: 1, runner_attempts_with_unknown_cost: 1 },
      })
    },
    TIMEOUT_MS,
  )
})
