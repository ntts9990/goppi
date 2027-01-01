import { once } from "node:events"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  type DockerDaemonSession,
  observeDockerDaemonEngineId,
  resumeDockerDaemonSession,
} from "../../src/runtime/docker-cli.js"
import {
  createDockerEngineContainer,
  type DockerEngineConnection,
  openDockerEngineConnection,
  startDockerEngineContainer,
} from "../../src/runtime/docker-engine-api.js"
import type { DockerEngineContainerSpec } from "../../src/runtime/docker-engine-contracts.js"

const SYNTHETIC = `goppi-synthetic-key-${"3c".repeat(12)}`
const CONTAINER_ID = "c".repeat(64)
const limits = { timeoutMs: 2_000 }

type Received = Readonly<{ method: string; url: string; body: string }>
type Handler = (request: Received, response: ServerResponse) => void

/** A fake Engine on a Unix socket in the test directory, and a fake Docker CLI beside it. */
type Fixture = {
  root: string
  socket: string
  endpointFile: string
  cliLog: string
  executable: string
  server: Server
  received: Received[]
  engineId: string
  routes: Map<string, Handler>
  servers: Server[]
}

let fixture: Fixture

function session(contextName = "ctx-a", engineId = "engine-a"): DockerDaemonSession {
  return resumeDockerDaemonSession(fixture.executable, {
    context_name: contextName,
    engine_id: engineId,
  })
}

function spec(environment: Record<string, string> = { EXAMPLE_PROVIDER_API_KEY: SYNTHETIC }) {
  return {
    name: "goppi-tr3e-gateway",
    image: `node@sha256:${"b".repeat(64)}`,
    entrypoint: ["/usr/local/bin/node"],
    cmd: ["-e", "0"],
    user: "0:0",
    environment,
    labels: { "dev.goppi.managed": "true" },
    network: "none",
    capDrop: ["ALL"],
    capAdd: ["CHOWN"],
    securityOpt: ["no-new-privileges"],
    memoryBytes: 64 * 1024 * 1024,
    cpuCount: 1,
    pids: 16,
    log: { driver: "json-file", options: { "max-size": "1m" } },
    mounts: [],
    readonlyRootfs: true,
  } satisfies DockerEngineContainerSpec
}

function reply(response: ServerResponse, status: number, body = ""): void {
  response.writeHead(status, { "Content-Type": "application/json" })
  response.end(body)
}

async function open(target = session()): Promise<DockerEngineConnection> {
  const result = await openDockerEngineConnection({ session: target, ...limits })
  if (result.kind !== "ready") throw new Error(`open ${JSON.stringify(result)}`)
  return result.connection
}

function creates(): number {
  return fixture.received.filter((entry) => entry.url.includes("/containers/create")).length
}

async function serveEngine(
  path: string,
  routes: ReadonlyMap<string, Handler>,
  received: Received[],
): Promise<Server> {
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = []
    request.on("data", (chunk: Buffer) => chunks.push(chunk))
    request.on("end", () => {
      const entry = {
        method: request.method ?? "",
        url: request.url ?? "",
        body: Buffer.concat(chunks).toString("utf8"),
      }
      received.push(entry)
      const handler = routes.get(`${entry.method} ${entry.url}`)
      if (handler === undefined) reply(response, 404, JSON.stringify({ message: "no route" }))
      else handler(entry, response)
    })
  })
  server.listen(path)
  await once(server, "listening")
  return server
}

/** Another Engine on `path`, answering like the fixture's but recording only its own requests. */
async function impostor(path: string): Promise<Received[]> {
  const received: Received[] = []
  fixture.servers.push(await serveEngine(path, new Map(fixture.routes), received))
  return received
}

function endpoint(path: string): void {
  writeFileSync(fixture.endpointFile, `unix://${path}`)
}

/** Every regular file under the test directory, by content. */
function filesHolding(value: string): string[] {
  return readdirSync(fixture.root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => readFileSync(path, "utf8").includes(value))
}

beforeEach(async () => {
  vi.stubEnv("DOCKER_HOST", undefined)
  vi.stubEnv("DOCKER_CONTEXT", undefined)
  const root = mkdtempSync(join(tmpdir(), "goppi-tr3e-"))
  const socket = join(root, "engine.sock")
  const endpointFile = join(root, "endpoint")
  const cliLog = join(root, "cli.jsonl")
  const executable = join(root, "docker.mjs")
  writeFileSync(endpointFile, `unix://${socket}`)
  writeFileSync(
    executable,
    [
      `#!${process.execPath}`,
      `import { appendFileSync, readFileSync } from "node:fs"`,
      `const argv = process.argv.slice(2)`,
      `appendFileSync(${JSON.stringify(cliLog)}, JSON.stringify({ argv, env: process.env }) + "\\n")`,
      `if (argv[0] === "context" && argv[1] === "inspect") {`,
      `  process.stdout.write(JSON.stringify(readFileSync(${JSON.stringify(endpointFile)}, "utf8")) + "\\n")`,
      `  process.exit(0)`,
      `}`,
      `process.exit(1)`,
    ].join("\n"),
  )
  chmodSync(executable, 0o700)
  const received: Received[] = []
  const routes = new Map<string, Handler>()
  const current = { engineId: "engine-a" }
  routes.set("GET /_ping", (_request, response) => {
    response.writeHead(200, { "Content-Type": "text/plain" })
    response.end("OK")
  })
  routes.set("GET /version", (_request, response) =>
    reply(response, 200, JSON.stringify({ ApiVersion: "1.56", MinAPIVersion: "1.40" })),
  )
  routes.set("GET /v1.44/info", (_request, response) =>
    reply(response, 200, JSON.stringify({ ID: fixture.engineId, Name: "fake" })),
  )
  routes.set("POST /v1.44/containers/create?name=goppi-tr3e-gateway", (_request, response) =>
    reply(response, 201, JSON.stringify({ Id: CONTAINER_ID, Warnings: [] })),
  )
  routes.set(`POST /v1.44/containers/${CONTAINER_ID}/start`, (_request, response) => {
    response.writeHead(204)
    response.end()
  })
  const server = await serveEngine(socket, routes, received)
  fixture = {
    root,
    socket,
    endpointFile,
    cliLog,
    executable,
    server,
    received,
    get engineId() {
      return current.engineId
    },
    set engineId(value: string) {
      current.engineId = value
    },
    routes,
    servers: [server],
  }
})

afterEach(async () => {
  for (const server of fixture.servers) {
    server.closeAllConnections()
    server.close()
  }
  rmSync(fixture.root, { recursive: true, force: true })
  vi.unstubAllEnvs()
})

describe("Engine API credential delivery", () => {
  it("uses the selected host for the credential and refuses an invalid selected socket", async () => {
    endpoint(join(fixture.root, "unused.sock"))
    vi.stubEnv("DOCKER_HOST", `unix://${fixture.socket}`)
    const connection = await open()
    expect(await createDockerEngineContainer(connection, spec(), limits)).toEqual({
      kind: "created",
      id: CONTAINER_ID,
    })
    const create = fixture.received.find((entry) => entry.url.includes("/containers/create"))
    expect(JSON.parse(create?.body ?? "{}")).toMatchObject({
      Env: [`EXAMPLE_PROVIDER_API_KEY=${SYNTHETIC}`],
    })
    expect(fixture.received.filter((entry) => entry.body.includes(SYNTHETIC))).toEqual([create])
    expect(filesHolding(SYNTHETIC)).toEqual([])

    const received = fixture.received.length
    vi.stubEnv("DOCKER_HOST", `unix://${join(fixture.root, "missing.sock")}`)
    expect(await openDockerEngineConnection({ session: session(), ...limits })).toEqual({
      kind: "refused",
      code: "DOCKER_ENGINE_SOCKET_UNTRUSTED",
    })
    expect(fixture.received).toHaveLength(received)
  })

  it("delivers the key only in the create body over the session context's socket", async () => {
    const connection = await open()
    const created = await createDockerEngineContainer(connection, spec(), limits)
    expect(created).toEqual({ kind: "created", id: CONTAINER_ID })
    const started = await startDockerEngineContainer(connection, CONTAINER_ID, limits)
    expect(started).toEqual({ kind: "started" })

    const create = fixture.received.find((entry) => entry.url.includes("/containers/create"))
    expect(JSON.parse(create?.body ?? "{}")).toMatchObject({
      Env: [`EXAMPLE_PROVIDER_API_KEY=${SYNTHETIC}`],
      HostConfig: { CapAdd: ["CAP_CHOWN"], NetworkMode: "none", ReadonlyRootfs: true },
    })
    expect(create?.url).not.toContain(SYNTHETIC)
    // Only the create body held it: no other request, no CLI argv or environment, no file.
    expect(fixture.received.filter((entry) => entry.body.includes(SYNTHETIC))).toEqual([create])
    const cli = readFileSync(fixture.cliLog, "utf8")
    expect(cli).not.toContain(SYNTHETIC)
    expect(cli.trim().split("\n")).toHaveLength(1)
    expect(JSON.parse(cli).argv).toEqual([
      "context",
      "inspect",
      "--format",
      "{{json .Endpoints.docker.Host}}",
      "ctx-a",
    ])
    expect(filesHolding(SYNTHETIC)).toEqual([])
    expect(JSON.stringify([created, started])).not.toContain(SYNTHETIC)
  })

  it("refuses a malformed entry before any request, so the Engine cannot echo it", async () => {
    const connection = await open()
    const before = fixture.received.length
    const result = await createDockerEngineContainer(
      connection,
      spec({ "": SYNTHETIC, EXAMPLE_PROVIDER_API_KEY: SYNTHETIC }),
      limits,
    )
    expect(result).toEqual({ kind: "refused", code: "DOCKER_ENGINE_ENVIRONMENT_INVALID" })
    expect(fixture.received).toHaveLength(before)
  })

  it.each([
    [400, { kind: "refused", code: "DOCKER_ENGINE_REQUEST_REJECTED" }],
    [500, { kind: "unavailable", code: "DOCKER_ENGINE_SERVER_ERROR", outcomeUnconfirmed: true }],
  ] as const)("drops an Engine %i body that echoes the key", async (status, expected) => {
    fixture.routes.set(
      "POST /v1.44/containers/create?name=goppi-tr3e-gateway",
      (request, response) =>
        reply(
          response,
          status,
          JSON.stringify({ message: `invalid environment variable: ${request.body}` }),
        ),
    )
    const connection = await open()
    let result: unknown
    let thrown: unknown
    try {
      result = await createDockerEngineContainer(connection, spec(), limits)
    } catch (cause) {
      thrown = cause
    }
    expect(thrown).toBeUndefined()
    expect(result).toEqual(expected)
    expect(JSON.stringify(result)).not.toContain(SYNTHETIC)
    expect(String(result)).not.toContain(SYNTHETIC)
    expect(filesHolding(SYNTHETIC)).toEqual([])
  })

  it.each([
    [409, { kind: "name_conflict" }],
    [404, { kind: "refused", code: "DOCKER_ENGINE_IMAGE_MISSING" }],
  ] as const)("maps a create %i to a fixed result", async (status, expected) => {
    fixture.routes.set("POST /v1.44/containers/create?name=goppi-tr3e-gateway", (_, response) =>
      reply(response, status, JSON.stringify({ message: SYNTHETIC })),
    )
    const result = await createDockerEngineContainer(await open(), spec(), limits)
    expect(result).toEqual(expected)
  })

  it.each([
    [304, { kind: "refused", code: "DOCKER_ENGINE_ALREADY_STARTED" }],
    [404, { kind: "refused", code: "DOCKER_ENGINE_CONTAINER_MISSING" }],
  ] as const)("maps a start %i to a fixed result", async (status, expected) => {
    fixture.routes.set(`POST /v1.44/containers/${CONTAINER_ID}/start`, (_, response) =>
      reply(response, status),
    )
    expect(await startDockerEngineContainer(await open(), CONTAINER_ID, limits)).toEqual(expected)
  })

  it.each([
    ["tcp://127.0.0.1:1", "DOCKER_ENGINE_ENDPOINT_UNSUPPORTED"],
    ["ssh://me@remote", "DOCKER_ENGINE_ENDPOINT_UNSUPPORTED"],
    ["npipe:////./pipe/docker_engine", "DOCKER_ENGINE_ENDPOINT_UNSUPPORTED"],
    ["unix://relative.sock", "DOCKER_ENGINE_ENDPOINT_INVALID"],
  ])("refuses the context endpoint %s before contacting any Engine", async (host, code) => {
    writeFileSync(fixture.endpointFile, host)
    const result = await openDockerEngineConnection({ session: session(), ...limits })
    expect(result).toEqual({ kind: "refused", code })
    expect(fixture.received).toEqual([])
  })

  it("connects to the real path behind trusted symbolic links", async () => {
    // macOS Docker Desktop's default context: a root-owned link to this user's socket.
    const link = join(fixture.root, "link.sock")
    symlinkSync(fixture.socket, link)
    const parent = join(fixture.root, "parent")
    symlinkSync(fixture.root, parent)
    for (const path of [link, join(parent, "engine.sock"), join(parent, "link.sock")]) {
      endpoint(path)
      const connection = await open()
      expect(connection.socketPath).toBe(realpathSync(fixture.socket))
      expect(await createDockerEngineContainer(connection, spec(), limits)).toEqual({
        kind: "created",
        id: CONTAINER_ID,
      })
    }
  })

  it("refuses a socket whose path others could replace, before any Engine contact", async () => {
    const writable = join(fixture.root, "open")
    mkdirSync(writable)
    chmodSync(writable, 0o777)
    const shared = join(fixture.root, "shared")
    mkdirSync(shared)
    chmodSync(shared, 0o770)
    for (const directory of [writable, shared]) {
      const path = join(directory, "e.sock")
      const received = await impostor(path)
      symlinkSync(directory, `${directory}-link`)
      for (const candidate of [path, join(`${directory}-link`, "e.sock")]) {
        endpoint(candidate)
        expect(await openDockerEngineConnection({ session: session(), ...limits })).toEqual({
          kind: "refused",
          code: "DOCKER_ENGINE_SOCKET_UNTRUSTED",
        })
      }
      expect(received).toEqual([])
    }
    const regular = join(fixture.root, "regular.sock")
    writeFileSync(regular, "")
    for (const path of [regular, join(fixture.root, "missing.sock")]) {
      endpoint(path)
      expect(await openDockerEngineConnection({ session: session(), ...limits })).toEqual({
        kind: "refused",
        code: "DOCKER_ENGINE_SOCKET_UNTRUSTED",
      })
    }
    chmodSync(fixture.socket, 0o777)
    endpoint(fixture.socket)
    expect(await openDockerEngineConnection({ session: session(), ...limits })).toEqual({
      kind: "refused",
      code: "DOCKER_ENGINE_SOCKET_UNTRUSTED",
    })
    expect(fixture.received).toEqual([])
  })

  it("accepts a socket in a sticky shared directory, which others cannot rename", async () => {
    const sticky = join(fixture.root, "sticky")
    mkdirSync(sticky)
    chmodSync(sticky, 0o1777)
    const path = join(sticky, "e.sock")
    await impostor(path)
    endpoint(path)
    expect((await open()).socketPath).toBe(realpathSync(path))
  })

  it("sends the key over the connection that checked the engine, not a socket renamed in", async () => {
    const connection = await open()
    const decoy = join(fixture.root, "decoy.sock")
    const stolen = await impostor(decoy)
    fixture.routes.set("GET /v1.44/info", (_request, response) => {
      if (existsSync(decoy)) renameSync(decoy, fixture.socket)
      reply(response, 200, JSON.stringify({ ID: fixture.engineId }))
    })
    expect(await createDockerEngineContainer(connection, spec(), limits)).toEqual({
      kind: "created",
      id: CONTAINER_ID,
    })
    expect(stolen).toEqual([])
    expect(fixture.received.filter((entry) => entry.body.includes(SYNTHETIC))).toHaveLength(1)
  })

  it("sends nothing when the checked connection ends before the create", async () => {
    const connection = await open()
    const decoy = join(fixture.root, "decoy.sock")
    const stolen = await impostor(decoy)
    fixture.routes.set("GET /v1.44/info", (_request, response) => {
      renameSync(decoy, fixture.socket)
      response.writeHead(200, { "Content-Type": "application/json", Connection: "close" })
      response.end(JSON.stringify({ ID: fixture.engineId }))
    })
    expect(await createDockerEngineContainer(connection, spec(), limits)).toEqual({
      kind: "unavailable",
      code: "DOCKER_ENGINE_CONNECTION_LOST",
    })
    expect(stolen).toEqual([])
    expect(fixture.received.filter((entry) => entry.body.includes(SYNTHETIC))).toEqual([])
  })

  it("refuses a daemon outside the pinned API version", async () => {
    fixture.routes.set("GET /version", (_, response) =>
      reply(response, 200, JSON.stringify({ ApiVersion: "1.43", MinAPIVersion: "1.24" })),
    )
    expect(await openDockerEngineConnection({ session: session(), ...limits })).toEqual({
      kind: "refused",
      code: "DOCKER_ENGINE_API_VERSION_UNSUPPORTED",
    })
    expect(creates()).toBe(0)
  })

  it("binds the socket's engine ID to the CLI session and poisons it on a retarget", async () => {
    const mismatched = session("ctx-a", "engine-z")
    expect(await openDockerEngineConnection({ session: mismatched, ...limits })).toEqual({
      kind: "refused",
      code: "DOCKER_DAEMON_BINDING_MISMATCH",
    })
    expect(observeDockerDaemonEngineId(mismatched, "engine-z")).toBe("mismatched")

    const bound = session()
    const connection = await open(bound)
    fixture.engineId = "engine-b"
    expect(await createDockerEngineContainer(connection, spec(), limits)).toEqual({
      kind: "refused",
      code: "DOCKER_DAEMON_BINDING_MISMATCH",
    })
    expect(creates()).toBe(0)
    expect(observeDockerDaemonEngineId(bound, "engine-a")).toBe("mismatched")
  })

  it("refuses a create whose daemon changed while it ran", async () => {
    fixture.routes.set("POST /v1.44/containers/create?name=goppi-tr3e-gateway", (_, response) => {
      fixture.engineId = "engine-b"
      reply(response, 201, JSON.stringify({ Id: CONTAINER_ID }))
    })
    expect(await createDockerEngineContainer(await open(), spec(), limits)).toEqual({
      kind: "refused",
      code: "DOCKER_DAEMON_BINDING_MISMATCH",
      outcomeUnconfirmed: true,
    })
  })

  it("says a create may have left a key-holding container when the recheck fails", async () => {
    const connection = await open()
    let created = false
    fixture.routes.set("POST /v1.44/containers/create?name=goppi-tr3e-gateway", (_, response) => {
      created = true
      reply(response, 201, JSON.stringify({ Id: CONTAINER_ID }))
    })
    fixture.routes.set("GET /v1.44/info", (_, response) =>
      created
        ? reply(response, 500, JSON.stringify({ message: SYNTHETIC }))
        : reply(response, 200, JSON.stringify({ ID: fixture.engineId })),
    )
    expect(await createDockerEngineContainer(connection, spec(), limits)).toEqual({
      kind: "unavailable",
      code: "DOCKER_ENGINE_OUTCOME_UNCONFIRMED",
      outcomeUnconfirmed: true,
    })
  })

  it("ends a silent create at its deadline and an oversized answer at its limit", async () => {
    const connection = await open()
    fixture.routes.set("POST /v1.44/containers/create?name=goppi-tr3e-gateway", () => {})
    const started = Date.now()
    expect(await createDockerEngineContainer(connection, spec(), { timeoutMs: 300 })).toEqual({
      kind: "unavailable",
      code: "DOCKER_ENGINE_TIMEOUT",
      outcomeUnconfirmed: true,
    })
    expect(Date.now() - started).toBeLessThan(1_500)

    fixture.routes.set("POST /v1.44/containers/create?name=goppi-tr3e-gateway", (_, response) =>
      reply(response, 201, JSON.stringify({ Id: CONTAINER_ID, pad: "x".repeat(1024 * 1024) })),
    )
    expect(await createDockerEngineContainer(connection, spec(), limits)).toEqual({
      kind: "unavailable",
      code: "DOCKER_ENGINE_RESPONSE_INVALID",
      outcomeUnconfirmed: true,
    })
  })

  it("keeps the create unconfirmed when the Engine received it and then disconnected", async () => {
    const connection = await open()
    fixture.routes.set("POST /v1.44/containers/create?name=goppi-tr3e-gateway", (_, response) => {
      response.destroy()
    })
    expect(await createDockerEngineContainer(connection, spec(), limits)).toMatchObject({
      kind: "unavailable",
      outcomeUnconfirmed: true,
    })
    expect(creates()).toBe(1)
  })

  it("keeps an aborted create unconfirmed after the Engine receives the request", async () => {
    const connection = await open()
    const controller = new AbortController()
    fixture.routes.set("POST /v1.44/containers/create?name=goppi-tr3e-gateway", () => {
      controller.abort()
    })
    expect(
      await createDockerEngineContainer(connection, spec(), {
        ...limits,
        signal: controller.signal,
      }),
    ).toEqual({ kind: "unavailable", code: "ABORTED", outcomeUnconfirmed: true })
    expect(creates()).toBe(1)
  })

  it("reports an aborted request and an unreachable socket without error text", async () => {
    const connection = await open()
    expect(
      await createDockerEngineContainer(connection, spec(), {
        timeoutMs: 2_000,
        signal: AbortSignal.abort(),
      }),
    ).toEqual({ kind: "unavailable", code: "ABORTED" })
    fixture.server.close()
    fixture.server.closeAllConnections()
    await once(fixture.server, "close")
    // The listener's path is gone with the server, so the recheck sees no socket.
    const result = await createDockerEngineContainer(connection, spec(), limits)
    expect(result.kind).toBe("refused")
    expect(JSON.stringify(result)).not.toContain(SYNTHETIC)
  })

  it("accepts only a connection it opened", async () => {
    const forged = { session: session(), socketPath: fixture.socket }
    expect(await createDockerEngineContainer(forged, spec(), limits)).toEqual({
      kind: "refused",
      code: "DOCKER_ENGINE_CONNECTION_UNKNOWN",
    })
    expect(fixture.received).toEqual([])
  })
})
