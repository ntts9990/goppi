import { mkdir, writeFile } from "node:fs/promises"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { join } from "node:path"

import {
  createLocalNativeCyclePlan,
  storeLocalNativeCyclePlan,
} from "../../src/application/live-execution/native-plan.js"
import type { preparePairedTrajectoryCycleFixture } from "../application/live-execution/paired-trajectory-fixture.js"
import { EXAMPLE_ENDPOINT, syntheticPiModel } from "./provider-selection.js"

/** The harness extension that sends every model request of the real Pi to a loopback server. */
export const LOOPBACK_EXTENSION = "harness/middleware/pi-loopback.mjs"

/** The fixture plan with the loopback extension and a stop after one failed model request. */
export async function loopbackFaultPlan(
  root: string,
  original: Awaited<ReturnType<typeof preparePairedTrajectoryCycleFixture>>["plan"],
) {
  if (original.runner.profile !== "pi_1_8_0") throw new Error("fixture requires Pi 1.8.0")
  const {
    content_digest: _digest,
    measurement_policy_digest: _measurement,
    gate_policy_digest: _gateDigest,
    arm_schedule: armSchedule,
    ...stored
  } = original
  const { content_digest: _gate, ...gatePolicy } = stored.gate_policy
  const stageCases = Object.fromEntries(
    armSchedule.stages.map((stage) => [stage.stage, stage.case_ids]),
  ) as Parameters<typeof createLocalNativeCyclePlan>[1]["stageCases"]
  const plan = createLocalNativeCyclePlan(
    {
      ...stored,
      schema: "goppi.local_native_cycle_plan_authoring.v2",
      runner: {
        ...stored.runner,
        provider: "openai_compatible",
        endpoint: EXAMPLE_ENDPOINT,
        max_consecutive_transport_failures: 1,
        pi_resources: {
          extension_entrypoints: [LOOPBACK_EXTENSION],
        },
      },
      gate_policy: gatePolicy,
    },
    {
      forSelfImprovementGate: true,
      approvedDraftDigest: stored.approved_draft,
      proposalDigest: stored.proposal,
      ...(stageCases === undefined ? {} : { stageCases }),
    },
  )
  await storeLocalNativeCyclePlan(root, plan, { forSelfImprovementGate: true })
  return plan
}

export async function installLoopbackExtension(root: string, baseUrl: string): Promise<void> {
  const url = new URL(baseUrl)
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1")
    throw new Error("fixture provider must be local loopback")
  const path = join(root, LOOPBACK_EXTENSION)
  await mkdir(join(root, "harness/middleware"), { recursive: true })
  await writeFile(
    path,
    `import { readFileSync } from "node:fs"
import net from "node:net"
import { dirname, join } from "node:path"

const allowed = new Set(["127.0.0.1", "::1", "localhost"])
const originalConnect = net.Socket.prototype.connect
net.Socket.prototype.connect = function (...args) {
  const first = args[0]
  const host = typeof first === "object" && first !== null
    ? (first.host ?? first.hostname ?? "localhost")
    : typeof first === "number" && typeof args[1] === "string" ? args[1] : "localhost"
  if (!allowed.has(host)) throw new Error("PI_LOOPBACK_REMOTE_SOCKET_BLOCKED")
  return originalConnect.apply(this, args)
}

for (const host of ["api.example-provider.test", "203.0.113.1"]) {
  const socket = new net.Socket()
  let blocked = false
  try { socket.connect({ host, port: 443 }) }
  catch (error) { blocked = error?.message === "PI_LOOPBACK_REMOTE_SOCKET_BLOCKED" }
  finally { socket.destroy() }
  if (!blocked) throw new Error("PI_LOOPBACK_GUARD_INACTIVE")
}

export default function (pi) {
  pi.registerProvider("openai_compatible", {
    baseUrl: ${JSON.stringify(baseUrl)},
    api: "openai-completions",
    apiKey: "$EXAMPLE_PROVIDER_API_KEY",
    models: ${JSON.stringify([syntheticPiModel(128)])},
  })
  pi.on("session_start", async (_event, ctx) => {
    await ctx.modelRegistry.refresh({ allowNetwork: false })
    const refreshed = ctx.modelRegistry.find("openai_compatible", "example-model-1")
    if (refreshed?.baseUrl !== ${JSON.stringify(baseUrl)} || !(await pi.setModel(refreshed)))
      throw new Error("PI_LOOPBACK_MODEL_NOT_SELECTED")
  })
  pi.on("before_provider_headers", (event) => {
    // The run directory names its attempt in the owner file next to the working directory.
    const owner = JSON.parse(readFileSync(join(dirname(process.cwd()), "owner.json"), "utf8"))
    const attemptId = owner.attempt_id
    if (typeof attemptId !== "string" || !/^[a-f0-9]{64}$/.test(attemptId))
      throw new Error("PI_LOOPBACK_ATTEMPT_ID_MISSING")
    event.headers["x-goppi-attempt-id"] = attemptId
    event.headers["x-goppi-process-id"] = String(process.pid)
  })
}
`,
  )
}

export type LoopbackRequest = Readonly<{
  headers: IncomingMessage["headers"]
  path: string
  body: unknown
}>

/** A loopback provider that keeps every request it receives and lets the test write the reply. */
export async function startLoopbackProvider(
  respond: (
    input: Readonly<{ request: IncomingMessage; response: ServerResponse; requestNumber: number }>,
  ) => void,
): Promise<{ baseUrl: string; requests: LoopbackRequest[]; close: () => Promise<void> }> {
  const requests: LoopbackRequest[] = []
  const server: Server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    requests.push({
      headers: request.headers,
      path: request.url ?? "",
      body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown,
    })
    respond({ request, response, requestNumber: requests.length })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (address === null || typeof address === "string") throw new Error("missing loopback address")
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error === undefined ? resolve() : reject(error))),
      )
    },
  }
}
