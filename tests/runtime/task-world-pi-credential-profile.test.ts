import { readFileSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

// What a profile's gateway holds: a later profile's provider key, which this build's only profile
// does not hold, or, set to null, nothing this build describes.
const profile = vi.hoisted(() => ({
  gatewayCredentials: ["EXAMPLE_PROVIDER_API_KEY"] as readonly string[] | null,
}))
vi.mock("../../src/runtime/docker-contracts.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/runtime/docker-contracts.js")>()),
  taskWorldPiGatewayCredentialNames: () => profile.gatewayCredentials,
}))

import type { TaskWorldPiExecutionOptions } from "../../src/runtime/docker-contracts.js"
import { executeTaskWorldPiPod } from "../../src/runtime/docker-pi-pod-owner.js"
import {
  createDockerAttemptStore,
  type DockerReservationV5,
  hasDockerAttemptState,
} from "../../src/runtime/docker-store.js"
import {
  checkTaskWorldPiGatewayInspection,
  taskWorldPiGatewayCreateArgv,
} from "../../src/runtime/task-world-pi-attempt.js"
import { taskWorldPiRequest } from "./task-world-pi-request-fixture.js"

const KEY = "goppi-provider-key-0123456789"
const roots = new Set<string>()
const inspected = JSON.parse(
  readFileSync(new URL("./task-world-pi-inspection.fixture.json", import.meta.url), "utf8"),
) as Readonly<{
  reservation: DockerReservationV5
  inspections: Readonly<{ gateway: { Id: string; Config: { Env: string[] } }[] }>
}>

afterEach(async () => {
  profile.gatewayCredentials = ["EXAMPLE_PROVIDER_API_KEY"]
  for (const root of roots) await rm(root, { recursive: true, force: true })
  roots.clear()
})

async function attempt(gatewayEnvironment: unknown) {
  const root = await mkdtemp(join(tmpdir(), "goppi-pi-credential-profile-"))
  roots.add(root)
  const request = taskWorldPiRequest()
  const result = await executeTaskWorldPiPod(
    {
      getStore: () => createDockerAttemptStore(root),
      executable: null,
      roots: { projectRoot: root, workspaceRoot: join(root, "attempts") },
    },
    request,
    { confirmBinding: () => true, gatewayEnvironment } as unknown as TaskWorldPiExecutionOptions,
  )
  return { result, reserved: await hasDockerAttemptState(root, request.attempt_id) }
}

/** The captured gateway's inspection, its environment added to, checked against `handed`. */
function gatewayHolding(environment: readonly string[], handed: Record<string, string> = {}) {
  const gateway = structuredClone(inspected.inspections.gateway[0])
  if (gateway === undefined) throw new Error("fixture lacks the gateway inspection")
  gateway.Config.Env = [...gateway.Config.Env, ...environment]
  return checkTaskWorldPiGatewayInspection([gateway], inspected.reservation, gateway.Id, handed)
}

const refused = (detail: string) => ({
  kind: "unavailable",
  code: "INVALID_REQUEST",
  retryable: false,
  detail,
})

describe("a v5 profile whose gateway holds a provider credential", () => {
  it("refuses, before reserving it, an attempt that does not hand its gateway exactly that", async () => {
    for (const gatewayEnvironment of [
      {},
      { OTHER_API_KEY: KEY },
      { EXAMPLE_PROVIDER_API_KEY: KEY, OTHER_API_KEY: KEY },
      { EXAMPLE_PROVIDER_API_KEY: 42 },
      // Values no environment carries as given.
      { EXAMPLE_PROVIDER_API_KEY: `${KEY}\u0000` },
      { EXAMPLE_PROVIDER_API_KEY: `${KEY}\n` },
      { EXAMPLE_PROVIDER_API_KEY: ` ${KEY}` },
      { EXAMPLE_PROVIDER_API_KEY: "k".repeat(8_193) },
      [KEY],
      undefined,
    ])
      expect(await attempt(gatewayEnvironment), JSON.stringify(gatewayEnvironment)).toEqual({
        result: refused("GATEWAY_ENVIRONMENT_INVALID"),
        reserved: false,
      })
    // Too short for the leak scan to look for.
    expect(await attempt({ EXAMPLE_PROVIDER_API_KEY: KEY.slice(0, 15) })).toEqual({
      result: refused("GATEWAY_CREDENTIAL_TOO_SHORT"),
      reserved: false,
    })
    // With it the attempt passes this check and stops at the next: here its fixture workspace,
    // which no host has.
    expect(await attempt({ EXAMPLE_PROVIDER_API_KEY: KEY })).toEqual({
      result: { kind: "unavailable", code: "WORKSPACE_SOURCE_INVALID", retryable: false },
      reserved: false,
    })
  })

  it("names each credential in the gateway's create argv, never its value", () => {
    const argv = taskWorldPiGatewayCreateArgv(
      inspected.reservation,
      [],
      ["EXAMPLE_PROVIDER_API_KEY"],
    )
    const at = argv.indexOf("--env")
    expect(argv.slice(at, at + 2)).toEqual(["--env", "EXAMPLE_PROVIDER_API_KEY"])
    expect(at).toBeLessThan(argv.indexOf(inspected.reservation.request.gateway.image_repo_digest))
    expect(argv.filter((argument) => argument === "--env")).toHaveLength(1)
  })

  it("accepts a created gateway only while it holds exactly the value it was handed", () => {
    const handed = { EXAMPLE_PROVIDER_API_KEY: KEY }
    expect(gatewayHolding([`EXAMPLE_PROVIDER_API_KEY=${KEY}`], handed)).toMatchObject({
      schema: "goppi.task_world_pi_gateway_checked.v1",
    })
    for (const environment of [
      [],
      [`EXAMPLE_PROVIDER_API_KEY=${KEY}x`],
      [`EXAMPLE_PROVIDER_API_KEY=${KEY.toUpperCase()}`],
      [`EXAMPLE_PROVIDER_API_KEY=${KEY}`, `EXAMPLE_PROVIDER_API_KEY=${KEY}`],
    ])
      expect(gatewayHolding(environment, handed), JSON.stringify(environment)).toBeNull()
    // Checked against what the pod handed, not against the name alone.
    expect(gatewayHolding([`EXAMPLE_PROVIDER_API_KEY=${KEY}`], {})).toBeNull()
  })
})

describe("this build's fixture profile, whose gateway holds no credential", () => {
  it("runs an attempt handed none and refuses a gateway that holds one", async () => {
    profile.gatewayCredentials = []
    expect(await attempt({})).toMatchObject({
      result: { code: "WORKSPACE_SOURCE_INVALID" },
      reserved: false,
    })
    expect(await attempt({ EXAMPLE_PROVIDER_API_KEY: KEY })).toEqual({
      result: refused("GATEWAY_ENVIRONMENT_INVALID"),
      reserved: false,
    })
    expect(gatewayHolding([])).toMatchObject({ schema: "goppi.task_world_pi_gateway_checked.v1" })
    expect(gatewayHolding([`EXAMPLE_PROVIDER_API_KEY=${KEY}`])).toBeNull()
  })
})

describe("a v5 profile this build does not describe", () => {
  it("refuses every attempt and every gateway", async () => {
    profile.gatewayCredentials = null
    for (const gatewayEnvironment of [{}, { EXAMPLE_PROVIDER_API_KEY: KEY }])
      expect(await attempt(gatewayEnvironment)).toEqual({
        result: refused("GATEWAY_ENVIRONMENT_INVALID"),
        reserved: false,
      })
    expect(gatewayHolding([])).toBeNull()
    expect(gatewayHolding([`EXAMPLE_PROVIDER_API_KEY=${KEY}`])).toBeNull()
  })
})
