import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { taskWorldPiControls } from "../../src/application/task-world/execution-request.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import type { TaskWorldLivePolicyModel } from "../../src/contracts/task-world-execution-v2.js"
import { validateTaskWorldPiDockerRequestV5 } from "../../src/runtime/docker-contracts.js"
import { createLocalDockerExecutor } from "../../src/runtime/docker-executor.js"
import {
  type TaskWorldPiDockerRequestV6,
  taskWorldPiLiveProgramDigest,
  taskWorldPiLiveRequestBindsPolicy,
  taskWorldPiLiveRequestGatewaySource,
  taskWorldPiLiveRequestRelaySource,
  validateTaskWorldPiDockerRequestV6,
} from "../../src/runtime/docker-pi-live-contracts.js"
import { taskWorldPiLiveProgramDigests } from "../../src/runtime/task-world-pi-gateway-source.js"
import { taskWorldPiCandidateArgv } from "../../src/runtime/task-world-pi-socket-fixture-v1.js"
import { HOST_TEMPORARY_ROOT } from "../support/host-temporary-root.mjs"
import {
  EXAMPLE_COMPAT_ENDPOINT,
  EXAMPLE_MODEL,
  EXAMPLE_SECOND_CREDENTIAL_ENV,
  EXAMPLE_SECOND_MODEL,
} from "../support/provider-selection.js"
import { taskWorldPiLiveRequest } from "./task-world-pi-live-request-fixture.js"
import { taskWorldPiRequest } from "./task-world-pi-request-fixture.js"

const roots = new Set<string>()
afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

// biome-ignore lint/suspicious/noExplicitAny: a test mutates parsed request JSON at any depth.
type Mutable = Record<string, any>

function mutated(change: (request: Mutable) => void): unknown {
  const copy = JSON.parse(canonicalJson(taskWorldPiLiveRequest())) as Mutable
  change(copy)
  return copy
}

describe("Docker request v6 (live Pi profile)", () => {
  it("accepts the built request and digests it under its own domain", () => {
    const request = taskWorldPiLiveRequest()
    const validated = validateTaskWorldPiDockerRequestV6(request)
    expect(validated.ok).toBe(true)
    if (!validated.ok) return
    expect(validated.requestDigest).toMatch(/^sha256:[a-f0-9]{64}$/u)
    expect(Object.isFrozen(validated.request.candidate)).toBe(true)
    // The candidate holds no credential placeholder; the gateway names the one it holds.
    expect(validated.request.candidate.environment).toEqual({ HOME: "/tmp/goppi-home" })
    expect(validated.request.gateway.credential_name).toBe("EXAMPLE_PROVIDER_API_KEY")
  })

  it("pins the live programs this build generates, which every live journal's request binds", () => {
    // A live journal's request is validated against the programs the current build generates, so
    // a generator change leaves the journals of earlier builds unreadable until the live profile
    // keeps one frozen generator per recorded profile (still open). Change these digests only
    // together with that freeze.
    // The model is named here, so a change of the live model alone does not move them.
    const request = taskWorldPiLiveRequest({ model: "example-model-1" })
    expect({ gateway: request.gateway.source_digest, relay: request.relay.source_digest }).toEqual({
      gateway: "sha256:efb643470543314938b9d572e19fb1c0ba0f061643384a534308a31bf4a9f954",
      relay: "sha256:8590c6f7825f4112aecd0c69149aaa11d0cba81f5a1627f239f2ab72285e8916",
    })
  })

  it("is never read as v5, and a v5 request is never read as v6", () => {
    expect(validateTaskWorldPiDockerRequestV5(taskWorldPiLiveRequest())).toEqual({
      ok: false,
      code: "INVALID_REQUEST",
    })
    expect(validateTaskWorldPiDockerRequestV6(taskWorldPiRequest())).toEqual({
      ok: false,
      code: "INVALID_REQUEST",
    })
    const relabelled = mutated((request) => {
      request["schema"] = "goppi.docker_process_request.v5"
    })
    expect(validateTaskWorldPiDockerRequestV5(relabelled).ok).toBe(false)
    expect(validateTaskWorldPiDockerRequestV6(relabelled).ok).toBe(false)
  })

  it.each([
    ["an operator candidate identity", (r: Mutable) => (r["candidate"]["user"]["uid"] = 501)],
    [
      "a key placeholder in the candidate",
      (r: Mutable) =>
        (r["candidate"]["environment"]["EXAMPLE_PROVIDER_API_KEY"] = "goppi-gateway-held"),
    ],
    ["another candidate argv", (r: Mutable) => (r["candidate"]["argv"] = ["-c", "true"])],
    ["a gateway digest of other fields", (r: Mutable) => (r["gateway"]["max_requests"] = 3)],
    [
      "a forged relay digest",
      (r: Mutable) => (r["relay"]["source_digest"] = `sha256:${"0".repeat(64)}`),
    ],
    [
      "wider workspace limits",
      (r: Mutable) => (r["workspace"]["limits"]["runtime_bytes"] = 268_435_456),
    ],
    ["another workspace layout", (r: Mutable) => (r["workspace"]["layout"] = "bind")],
    [
      "candidate memory below the workspace",
      (r: Mutable) => (r["limits"]["candidate"]["memory_bytes"] = 128 * 1024 * 1024),
    ],
    [
      "another endpoint",
      (r: Mutable) => (r["gateway"]["endpoint"] = "https://api.example-provider.test/api/paas/v4"),
    ],
    [
      "another egress authority",
      (r: Mutable) => (r["relay"]["egress_authority"] = "example.com:443"),
    ],
    ["a gateway on another network", (r: Mutable) => (r["gateway"]["network"] = "none")],
    ["a malformed model identifier", (r: Mutable) => (r["model"] = "bad model!")],
    [
      "a model its argv and programs were not built for",
      (r: Mutable) => (r["model"] = "example-model-2"),
    ],
    [
      "a plain HTTP endpoint",
      (r: Mutable) => (r["gateway"]["endpoint"] = "http://api.example-provider.test/v1"),
    ],
    [
      "an endpoint on a loopback host",
      (r: Mutable) => (r["gateway"]["endpoint"] = "https://127.0.0.1/v1"),
    ],
    [
      "a reserved credential variable name",
      (r: Mutable) => (r["gateway"]["credential_name"] = "PATH"),
    ],
    ["a fixture field", (r: Mutable) => (r["gateway"]["fixture"] = [])],
    [
      "a deadline shorter than the workload and one CLI budget",
      (r: Mutable) => (r["gateway"]["deadline_ms"] = 30_000),
    ],
    [
      "a ledger cap too small for the request limit",
      (r: Mutable) => (r["limits"]["gateway"]["output_bytes"] = 4_096),
    ],
  ])("refuses %s", (_name, change) => {
    expect(validateTaskWorldPiDockerRequestV6(mutated(change))).toEqual({
      ok: false,
      code: "INVALID_REQUEST",
    })
  })

  it.each([EXAMPLE_MODEL, EXAMPLE_SECOND_MODEL])(
    "builds a request, Pi's argv and controls for the operator-selected model %s",
    (model) => {
      // The model is written into Pi's shell bootstrap: only a safe model token may ever be listed.
      expect(model).toMatch(/^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,127}$/u)
      const request = taskWorldPiLiveRequest({ model })
      expect(validateTaskWorldPiDockerRequestV6(request).ok).toBe(true)
      expect(request.candidate.argv.at(-1)).toContain(`--model goppi_gateway/${model}`)
      expect(taskWorldPiLiveRequestGatewaySource(request)).toContain(
        `const model = ${JSON.stringify(model)}`,
      )
      const controls = taskWorldPiControls({
        model,
        max_output_tokens: 64,
        workload_timeout_ms: 1_000,
      })
      const providers = JSON.parse(controls.models).providers as Record<
        string,
        { models: { id: string; maxTokens: number; contextWindow: number }[] }
      >
      // The only provider Pi is given is the container-local gateway; the model is operator-chosen.
      expect(Object.keys(providers)).toEqual(["goppi_gateway"])
      // Pi lowers the output limit when it knows a context length that the input can fill.
      expect(providers["goppi_gateway"]?.models).toMatchObject([
        { id: model, maxTokens: 64, contextWindow: 1_000_000_000 },
      ])
      expect(() => taskWorldPiCandidateArgv("bad model!" as TaskWorldLivePolicyModel)).toThrow(
        "TASK_WORLD_PI_CANDIDATE_MODEL_INVALID",
      )
    },
  )

  it("reads a request as its policy's only with that policy's model, endpoint, credential and programs", () => {
    const request = taskWorldPiLiveRequest()
    const policy = {
      task_id: request.task_id,
      attempt_id: request.attempt_id,
      content_digest: request.policy_digest,
      endpoint: request.gateway.endpoint,
      egress_authority: request.relay.egress_authority,
      gateway_credential_name: request.gateway.credential_name,
      model: request.model,
      gateway_source_digest: request.gateway.source_digest,
      relay_source_digest: request.relay.source_digest,
    }
    expect(taskWorldPiLiveRequestBindsPolicy(request, policy)).toBe(true)
    const another = taskWorldPiLiveRequest({ model: EXAMPLE_SECOND_MODEL })
    // A request built for another model differs in its model and gateway program.
    expect(taskWorldPiLiveRequestBindsPolicy(another, policy)).toBe(false)
    expect(
      taskWorldPiLiveRequestBindsPolicy({ ...request, model: EXAMPLE_SECOND_MODEL }, policy),
    ).toBe(false)
    // A request built for another endpoint or credential env is never this policy's.
    expect(
      taskWorldPiLiveRequestBindsPolicy(
        taskWorldPiLiveRequest({ endpoint: EXAMPLE_COMPAT_ENDPOINT }),
        policy,
      ),
    ).toBe(false)
    expect(
      taskWorldPiLiveRequestBindsPolicy(
        taskWorldPiLiveRequest({ credentialName: EXAMPLE_SECOND_CREDENTIAL_ENV }),
        policy,
      ),
    ).toBe(false)
    for (const [field, value] of [
      ["gateway_source_digest", `sha256:${"0".repeat(64)}`],
      ["relay_source_digest", `sha256:${"0".repeat(64)}`],
      ["content_digest", `sha256:${"0".repeat(64)}`],
      ["endpoint", EXAMPLE_COMPAT_ENDPOINT],
      ["egress_authority", "compat.example-provider.test:8443"],
      ["gateway_credential_name", EXAMPLE_SECOND_CREDENTIAL_ENV],
    ] as const)
      expect(
        taskWorldPiLiveRequestBindsPolicy(request, {
          ...policy,
          [field]: value,
        }),
        field,
      ).toBe(false)
  })

  it("binds the program digests a policy computes without a request", () => {
    const request = taskWorldPiLiveRequest()
    expect(
      taskWorldPiLiveProgramDigests({
        taskId: request.task_id,
        attemptId: request.attempt_id,
        endpoint: request.gateway.endpoint,
        credentialEnvName: request.gateway.credential_name,
        model: request.model,
        maxRequests: request.gateway.max_requests,
        maxRequestBytes: request.gateway.max_request_bytes,
        maxOutputTokens: request.gateway.max_output_tokens,
        requestTimeoutMs: request.gateway.request_timeout_ms,
        deadlineMs: request.gateway.deadline_ms,
      }),
    ).toEqual({
      gateway_source_digest: request.gateway.source_digest,
      relay_source_digest: request.relay.source_digest,
    })
    expect(() =>
      taskWorldPiLiveProgramDigests({
        taskId: request.task_id,
        attemptId: request.attempt_id,
        endpoint: request.gateway.endpoint,
        credentialEnvName: request.gateway.credential_name,
        model: request.model,
        maxRequests: 0,
        maxRequestBytes: 1,
        maxOutputTokens: 1,
        requestTimeoutMs: 1_000,
        deadlineMs: 1_000,
      }),
    ).toThrow("TASK_WORLD_PI_GATEWAY_CONFIG_INVALID")
  })

  it("digests each request-bound program as its own role, as the request seals it", () => {
    const request = taskWorldPiLiveRequest()
    const programs = {
      gateway: taskWorldPiLiveRequestGatewaySource(request),
      relay: taskWorldPiLiveRequestRelaySource(request),
    }
    expect(taskWorldPiLiveProgramDigest("gateway", programs.gateway)).toBe(
      request.gateway.source_digest,
    )
    expect(taskWorldPiLiveProgramDigest("relay", programs.relay)).toBe(request.relay.source_digest)
    // The two domains differ: the relay digested as a gateway is not the sealed relay digest.
    expect(taskWorldPiLiveProgramDigest("gateway", programs.relay)).not.toBe(
      request.relay.source_digest,
    )
  })

  it("binds the policy limits as values, not a reference a caller can widen", () => {
    const request: TaskWorldPiDockerRequestV6 = taskWorldPiLiveRequest()
    expect(request.workspace.limits).toEqual({
      initial_bytes: 67_108_864,
      initial_entries: 5_000,
      runtime_bytes: 134_217_728,
      runtime_entries: 10_000,
    })
  })
})

describe("the local executor's v6 entry points", () => {
  async function executor() {
    const root = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-tr3f2-executor-"))
    roots.add(root)
    await mkdir(join(root, "project"), { mode: 0o700 })
    await mkdir(join(root, "attempts"), { mode: 0o700 })
    // A Docker executable that cannot exist: every answer below comes before any Docker call.
    return createLocalDockerExecutor({
      projectRoot: join(root, "project"),
      workspaceRoot: join(root, "attempts"),
      dockerExecutable: join(root, "no-docker"),
    })
  }
  const options = {
    confirmBinding: () => true,
    privateEnvironment: () => ({
      EXAMPLE_PROVIDER_API_KEY: "goppi-synthetic-key-0000000000000000",
    }),
  }

  it("refuses a v5 request, a tampered v6 request and missing seams before Docker", async () => {
    const live = await executor()
    const refused = { kind: "unavailable", code: "INVALID_REQUEST", retryable: false }
    expect(
      await live.executeTaskWorldPiLive(
        taskWorldPiRequest() as unknown as Parameters<typeof live.executeTaskWorldPiLive>[0],
        options,
      ),
    ).toEqual(refused)
    const tampered = mutated((request) => (request["candidate"]["user"]["uid"] = 501))
    expect(
      await live.executeTaskWorldPiLive(
        tampered as Parameters<typeof live.executeTaskWorldPiLive>[0],
        options,
      ),
    ).toEqual(refused)
    expect(
      await live.executeTaskWorldPiLive(taskWorldPiLiveRequest(), {
        confirmBinding: () => true,
      } as unknown as typeof options),
    ).toEqual(refused)
  })

  it("refuses a request whose private attempt copy does not exist, before any reservation", async () => {
    const live = await executor()
    expect(await live.executeTaskWorldPiLive(taskWorldPiLiveRequest(), options)).toEqual({
      kind: "unavailable",
      code: "WORKSPACE_SOURCE_INVALID",
      retryable: false,
    })
    expect(await live.recoverTaskWorldPiLive(taskWorldPiLiveRequest().attempt_id)).toEqual({
      kind: "unavailable",
      code: "INVALID_REQUEST",
      retryable: false,
    })
  })
})
