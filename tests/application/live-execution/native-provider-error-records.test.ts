import { mkdtemp, realpath, rm } from "node:fs/promises"
import type { ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import {
  executeBaselineDiscovery,
  prepareBaselineDiscovery,
} from "../../../src/application/baseline-discovery/service.js"
import { runLocalNativeCycle } from "../../../src/application/live-execution/cycle.js"
import { readNativePiBaseIdentityForProfile } from "../../../src/application/live-execution/native-pi-identity.js"
import { PI_1_8_0_PROFILE_DESCRIPTOR } from "../../../src/application/live-execution/pi-profile-descriptor.js"
import { respondToPiLoopbackRequest } from "../../e2e/pi-loopback-response.mjs"
import {
  installLoopbackExtension,
  LOOPBACK_EXTENSION,
  loopbackFaultPlan,
  startLoopbackProvider,
} from "../../support/pi-loopback.js"
import { exampleDeclaredModel } from "../../support/provider-selection.js"
import {
  commandOutput,
  FAKE_PROVIDER_KEY,
  filesWithProviderText,
  providerTextIn,
  QUOTED_KEY,
  quotedKeyMessage,
} from "../../support/provider-text-scan.js"
import { createNativeAaFixture } from "../local-aa/native-fixtures.js"
import { preparePairedTrajectoryCycleFixture } from "./paired-trajectory-fixture.js"

/** Real Pi needs seconds to start, and more on a loaded host. */
const ATTEMPT_TIMEOUT_MS = 60_000
const roots = new Set<string>()

// A baseline waits for the declared endpoint after a transport failure. No test contacts it.
vi.mock("../../../src/application/live-execution/transport-wait.js", async (original) => ({
  ...(await original<typeof import("../../../src/application/live-execution/transport-wait.js")>()),
  createTcpTransportProbe: () => async () => true,
}))

afterEach(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true })
  roots.clear()
})

/**
 * The first attempt gets one answered request and then a refusal that quotes the masked key, which
 * is a provider outage. Every later attempt is refused at once with the start of the key and the
 * request, which is a transport failure.
 */
async function startRefusingProvider() {
  const provider = await startLoopbackProvider(({ request, response, requestNumber }) => {
    if (requestNumber === 1) {
      respondToPiLoopbackRequest({
        mode: "success",
        request,
        response,
        requestNumber,
        cancel: () => undefined,
      })
      return
    }
    if (requestNumber === 2) refuse(response, 401, quotedKeyMessage(QUOTED_KEY.masked))
    else
      refuse(
        response,
        400,
        `${quotedKeyMessage(QUOTED_KEY.prefix)} ${JSON.stringify(provider.requests.at(-1)?.body)}`,
      )
  })
  return provider
}

function refuse(response: ServerResponse, status: number, message: string): void {
  response.writeHead(status, { "content-type": "application/json" }).end(
    JSON.stringify({
      error: {
        message,
        type: "invalid_request_error",
        code: "invalid_api_key",
      },
    }),
  )
}

describe("a provider error that quotes a part of the API key", () => {
  it("leaves no part of the key in any file or screen of a paired Pi run", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-provider-text-paired-"))
    roots.add(root)
    const provider = await startRefusingProvider()
    try {
      const fixture = await preparePairedTrajectoryCycleFixture(root, {
        prepareHarness: () => installLoopbackExtension(root, provider.baseUrl),
        attemptTimeoutMs: ATTEMPT_TIMEOUT_MS,
      })
      const plan = await loopbackFaultPlan(root, fixture.plan)
      const result = await runLocalNativeCycle({
        forSelfImprovementGate: true,
        projectRoot: root,
        plan,
        runAlias: "provider-text",
        resolveCredential: async () => ({ EXAMPLE_PROVIDER_API_KEY: FAKE_PROVIDER_KEY }),
      })
      expect(provider.requests.map((request) => request.headers.authorization)).toEqual(
        Array(3).fill(`Bearer ${FAKE_PROVIDER_KEY}`),
      )
      // The record still says why each attempt failed.
      const runners = result.observations.filter((item) => item.operation === "runner")
      expect(runners).toHaveLength(2)
      expect(runners.find((item) => item.provider_outage !== undefined)?.provider_outage).toEqual({
        provider_error: { kind: "authentication", status_code: 401 },
        completed_assistant_messages: 1,
      })
      expect(runners.find((item) => item.unknown_cost !== undefined)?.unknown_cost).toMatchObject({
        kind: "transport_error",
        provider_error: { kind: "request_rejected", status_code: 400 },
        completed_assistant_messages: 0,
      })

      const screens = await Promise.all([
        commandOutput(root, "run", ["show", "--run", "provider-text", "--include-attempts"]),
        commandOutput(root, "run", ["diagnose", "--run", "provider-text"]),
        commandOutput(root, "run", ["state", "--run", "provider-text"]),
        commandOutput(root, "report", ["--run", "provider-text"]),
      ])
      // The run stopped before a comparison, so it has no report to give.
      expect(screens.map((screen) => screen.status)).toEqual([
        "success",
        "success",
        "success",
        "setup_incomplete",
      ])
      const project = await realpath(root)
      const exported = join(dirname(project), `${basename(project)}-exchange`)
      roots.add(exported)
      const exchange = await commandOutput(root, "run", [
        "export-paired",
        "--run",
        "provider-text",
        "--output",
        exported,
      ])
      expect([...screens, exchange].flatMap((screen) => providerTextIn(screen.text))).toEqual([])

      const files = await filesWithProviderText(root)
      expect(files.scanned).toBeGreaterThan(10)
      expect(files.found).toEqual([])
    } finally {
      await provider.close()
    }
  }, 240_000)

  it("leaves no part of the key in any file of a Pi baseline run", async () => {
    const provider = await startRefusingProvider()
    try {
      const fixture = await createNativeAaFixture({
        maxCostUsd: 0.5,
        maxSteps: 4,
        attemptTimeoutMs: ATTEMPT_TIMEOUT_MS,
      })
      roots.add(fixture.root)
      await installLoopbackExtension(fixture.root, provider.baseUrl)
      const identity = await readNativePiBaseIdentityForProfile(PI_1_8_0_PROFILE_DESCRIPTOR)
      const attempts = fixture.approved.partition.explore_case_ids.length
      const preparation = await prepareBaselineDiscovery({
        projectRoot: fixture.root,
        alias: "provider-text",
        plan: {
          schema: "goppi.baseline_discovery_plan_authoring.v2",
          plan_id: "provider-text-plan",
          approved_draft: fixture.authored.draft.content_digest,
          backend: "native",
          runner: {
            profile: "pi_1_8_0",
            executable: fixture.plan.runner.executable,
            profile_identity_digest: identity.base_profile_identity_digest,
            provider: "openai_compatible",
            endpoint: "https://models.example.com/v1",
            model: "example-model-1",
            declared_model: exampleDeclaredModel(),
            ordinary_environment_names: [],
            credential_environment_names: ["EXAMPLE_PROVIDER_API_KEY"],
            pi_resources: { extension_entrypoints: [LOOPBACK_EXTENSION] },
          },
          verifier: fixture.plan.verifier,
          resources: fixture.plan.resources,
          rollout_budget: {
            max_fresh_runner_attempts: attempts,
            max_reported_cost_usd: 1,
            reported_cost_is_not_provider_billing_cap: true,
          },
          retention_profile: "audit_private",
        },
      })
      const result = await executeBaselineDiscovery({
        projectRoot: fixture.root,
        alias: "provider-text",
        authorization: {
          schema: "goppi.baseline_execution_grant.v1",
          authorization_id: "provider-text-grant",
          run_alias: "provider-text",
          input_binding_digest: preparation.input_binding_digest,
          authorized_by: "provider-text-reviewer",
          authorized_at: "2026-10-11T00:00:00.000Z",
          expires_at: "2026-10-12T00:00:00.000Z",
          max_fresh_runner_attempts: attempts,
          max_reported_cost_usd: 1,
          reported_cost_is_not_provider_billing_cap: true,
        },
        now: new Date("2026-10-11T01:00:00.000Z"),
        resolvePrivateEnvironment: async () => ({ EXAMPLE_PROVIDER_API_KEY: FAKE_PROVIDER_KEY }),
      })
      expect(result).toMatchObject({ missing: attempts, observed_cases: 0 })
      expect(provider.requests.length).toBeGreaterThanOrEqual(3)
      const files = await filesWithProviderText(fixture.root)
      expect(files.scanned).toBeGreaterThan(5)
      expect(files.found).toEqual([])
    } finally {
      await provider.close()
    }
  }, 240_000)
})
