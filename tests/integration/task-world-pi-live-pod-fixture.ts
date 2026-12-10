import { execFile } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { lstatSync } from "node:fs"
import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { createServer, isIPv4 } from "node:net"
import { join } from "node:path"
import { promisify } from "node:util"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { TASK_WORLD_LIVE_MODEL } from "../../src/contracts/task-world-execution-v2.js"
import type { TaskWorldWorkspaceIdentity } from "../../src/runtime/docker-contracts.js"
import {
  type TaskWorldPiDockerRequestV6,
  taskWorldPiLiveGatewayInput,
  taskWorldPiLiveRelayInput,
} from "../../src/runtime/docker-pi-live-contracts.js"
import type { TaskWorldPiLivePodContext } from "../../src/runtime/docker-pi-live-pod-owner.js"
import { createDockerAttemptStore } from "../../src/runtime/docker-store.js"
import { taskWorldPiConnectRelayTestProfileSource } from "../../src/runtime/task-world-pi-connect-relay.js"
import { taskWorldPiLiveGatewayTestProfileSource } from "../../src/runtime/task-world-pi-live-gateway.js"
import { scanTaskWorldWorkspace } from "../../src/runtime/task-world-workspace-reader.js"
import { authority, startUpstream } from "../runtime/task-world-pi-live-harness.js"
import { taskWorldPiLiveRequest } from "../runtime/task-world-pi-live-request-fixture.js"
import { HOST_TEMPORARY_ROOT } from "../support/host-temporary-root.mjs"
import { TASK_WORLD_NODE_IMAGE } from "./task-world-task-fixture.js"

// One live Pi pod on a real daemon under the TR3-F1 test profile: the relay dials a fake TLS
// upstream on this host, and the gateway trusts the test CA. Every resource is named and labelled
// by the product for its attempt; nothing contacts Z.ai.

const execFileAsync = promisify(execFile)
export const DOCKER = process.env["GOPPI_DOCKER_EXECUTABLE"] ?? "docker"

export async function docker(argv: readonly string[]): Promise<string> {
  const result = await execFileAsync(DOCKER, [...argv], {
    encoding: "utf8",
    timeout: 60_000,
    maxBuffer: 16 * 1024 * 1024,
  })
  return result.stdout.trim()
}

async function repoDigest(name: string): Promise<string> {
  const digests = JSON.parse(
    await docker(["image", "inspect", name, "--format", "{{json .RepoDigests}}"]),
  ) as unknown
  if (!Array.isArray(digests) || typeof digests[0] !== "string")
    throw new Error(`PINNED_IMAGE_REQUIRED: ${name}`)
  return digests[0]
}

function identity(path: string): TaskWorldWorkspaceIdentity {
  const stat = lstatSync(path, { bigint: true })
  return {
    dev: stat.dev.toString(),
    ino: stat.ino.toString(),
    uid: Number(stat.uid),
    gid: Number(stat.gid),
    mode: Number(stat.mode),
  }
}

function sha256(text: string): string {
  return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`
}

export type LivePodFixture = Readonly<{
  root: string
  attemptId: string
  projectRoot: string
  workspaceRoot: string
  workspace: string
  request: TaskWorldPiDockerRequestV6
}>

/** The address the relay dials for the fake upstream on this host. */
export type UpstreamDial = Readonly<{ host: string; port: number }>

type UpstreamHost = Readonly<{ listen: string; dial: string; route: string }>

let upstreamHost: Promise<UpstreamHost> | undefined

/**
 * Where a container on a non-internal bridge reaches this host. A native Linux daemon's default
 * bridge gateway is an address of this host even while no container is attached (so it is absent
 * from `os.networkInterfaces()`), and the upstream listens there for the relay to dial. Docker
 * Desktop's gateway lives in its VM, which instead forwards `host.docker.internal` to loopback.
 * `route` names the choice, for a failure message.
 */
async function resolveUpstreamHost(): Promise<UpstreamHost> {
  const gateway = (
    await docker([
      "network",
      "inspect",
      "bridge",
      "--format",
      "{{range .IPAM.Config}}{{println .Gateway}}{{end}}",
    ])
  )
    .split("\n")
    .find((address) => isIPv4(address))
  return gateway !== undefined && (await canListen(gateway))
    ? { listen: gateway, dial: gateway, route: `upstream route: bridge gateway ${gateway}` }
    : {
        listen: "127.0.0.1",
        dial: "host.docker.internal",
        route: `upstream route: host.docker.internal to loopback (this host cannot listen on the bridge gateway ${gateway ?? "(none)"})`,
      }
}

/** Whether this host can listen on `address`, which only an address of its own allows. */
function canListen(address: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once("error", (cause: NodeJS.ErrnoException) =>
      cause.code === "EADDRNOTAVAIL" ? resolve(false) : reject(cause),
    )
    server.listen(0, address, () => server.close(() => resolve(true)))
  })
}

/** The harness's fake TLS upstream, listening where the relay of a live pod can reach it. */
export async function startLiveUpstream(
  handler: Parameters<typeof startUpstream>[0],
): Promise<
  Awaited<ReturnType<typeof startUpstream>> & Readonly<{ dial: UpstreamDial; route: string }>
> {
  upstreamHost ??= resolveUpstreamHost()
  const host = await upstreamHost
  const server = await startUpstream(handler, undefined, host.listen)
  return { ...server, dial: { host: host.dial, port: server.port }, route: host.route }
}

/** A private attempt copy, its two controls and the v6 request the product builds for them. */
export async function createLivePodFixture(
  input: Readonly<{ upstreamPort: number; workloadTimeoutMs?: number }>,
): Promise<LivePodFixture> {
  const root = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-tr3f2-"))
  const attemptId = `pi-${randomBytes(16).toString("hex")}`
  const projectRoot = join(root, "project")
  const workspaceRoot = join(root, "attempts")
  const workspace = join(workspaceRoot, attemptId, "workspace")
  const controls = join(workspaceRoot, attemptId, "controls")
  await mkdir(projectRoot, { mode: 0o700 })
  await mkdir(join(workspace, "src"), { recursive: true, mode: 0o700 })
  await mkdir(join(workspace, ".git"), { mode: 0o700 })
  await writeFile(join(workspace, ".git", "config"), "private-host-only")
  await writeFile(join(workspace, "src/state.js"), "export const state = 'broken'\n", {
    mode: 0o644,
  })
  await mkdir(controls, { mode: 0o755 })
  const models = canonicalJson({
    providers: {
      zai: {
        api: "openai-completions",
        apiKey: "goppi-gateway-held",
        baseUrl: "http://127.0.0.1:8080/v1",
        modelOverrides: { [TASK_WORLD_LIVE_MODEL]: { maxTokens: 128 } },
      },
    },
  })
  const settings = canonicalJson({
    compaction: { enabled: false },
    retry: { enabled: false, maxRetries: 0, provider: { maxRetries: 0, timeoutMs: 20_000 } },
  })
  await writeFile(join(controls, "models.json"), models, { mode: 0o444 })
  await writeFile(join(controls, "settings.json"), settings, { mode: 0o444 })
  await chmod(controls, 0o755)
  const request = taskWorldPiLiveRequest({
    attemptId,
    workspacePath: workspace,
    workspaceIdentity: identity(workspace),
    baseFiles: scanTaskWorldWorkspace(workspace).files,
    allowedWritePaths: ["src/state.js"],
    controlsPath: controls,
    controlsIdentity: identity(controls),
    modelsSha256: sha256(models),
    settingsSha256: sha256(settings),
    candidateImage: await repoDigest(process.env["GOPPI_DOCKER_PI_IMAGE"] ?? "goppi-pi:1.5.0"),
    gatewayImage: await repoDigest(
      process.env["GOPPI_DOCKER_GATEWAY_IMAGE"] ?? TASK_WORLD_NODE_IMAGE,
    ),
    workloadTimeoutMs: input.workloadTimeoutMs ?? 120_000,
    requestTimeoutMs: 20_000,
  })
  return { root, attemptId, projectRoot, workspaceRoot, workspace, request }
}

/** The owner's context under the test profile for one fixture. */
export function livePodContext(
  fixture: Pick<LivePodFixture, "projectRoot" | "workspaceRoot">,
  upstream: UpstreamDial,
  trustedCaPem: string = authority.certPem,
): TaskWorldPiLivePodContext {
  let store: ReturnType<typeof createDockerAttemptStore> | undefined
  return {
    getStore: () => {
      store ??= createDockerAttemptStore(fixture.projectRoot)
      return store
    },
    executable: DOCKER,
    roots: { projectRoot: fixture.projectRoot, workspaceRoot: fixture.workspaceRoot },
    testPrograms: (request) => ({
      gateway: taskWorldPiLiveGatewayTestProfileSource(
        taskWorldPiLiveGatewayInput(request),
        trustedCaPem,
      ),
      relay: taskWorldPiConnectRelayTestProfileSource(taskWorldPiLiveRelayInput(request), upstream),
    }),
  }
}

/** Every container, volume and network a product label names for this attempt. */
export async function attemptResources(attemptId: string): Promise<readonly string[]> {
  const filter = ["--filter", `label=dev.goppi.attempt=${attemptId}`]
  const containers = await docker(["ps", "-aq", ...filter])
  const volumes = await docker(["volume", "ls", "-q", ...filter])
  const networks = await docker(["network", "ls", "-q", ...filter])
  return [containers, volumes, networks].flatMap((text) => (text === "" ? [] : text.split("\n")))
}

/** Removes only what this attempt's labels name, for a test that failed midway. */
export async function removeAttemptResources(attemptId: string): Promise<void> {
  const filter = ["--filter", `label=dev.goppi.attempt=${attemptId}`]
  const containers = await docker(["ps", "-aq", ...filter]).catch(() => "")
  if (containers !== "") await docker(["rm", "-f", ...containers.split("\n")]).catch(() => "")
  const volumes = await docker(["volume", "ls", "-q", ...filter]).catch(() => "")
  if (volumes !== "") await docker(["volume", "rm", ...volumes.split("\n")]).catch(() => "")
  const networks = await docker(["network", "ls", "-q", ...filter]).catch(() => "")
  if (networks !== "") await docker(["network", "rm", ...networks.split("\n")]).catch(() => "")
}

const chunk = (delta: Readonly<Record<string, unknown>>, finish: string | null) =>
  `data: ${JSON.stringify({
    id: "chatcmpl-tr3f2",
    object: "chat.completion.chunk",
    created: 1,
    model: TASK_WORLD_LIVE_MODEL,
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`

/** A provider stream that calls one Pi tool. */
export function toolCallStream(tool: string, args: Readonly<Record<string, unknown>>): string {
  return `${chunk(
    {
      role: "assistant",
      tool_calls: [
        {
          index: 0,
          id: "call-1",
          type: "function",
          function: { name: tool, arguments: JSON.stringify(args) },
        },
      ],
    },
    null,
  )}${chunk({}, "tool_calls")}data: [DONE]\n\n`
}

/** A provider stream that ends the turn with text. */
export function finalStream(text: string): string {
  return `${chunk({ role: "assistant", content: text }, null)}${chunk({}, "stop")}data: [DONE]\n\n`
}
