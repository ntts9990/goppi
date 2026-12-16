import { readFileSync } from "node:fs"

import { describe, expect, it } from "vitest"

import {
  LABEL_ATTEMPT,
  LABEL_MANAGED,
  LABEL_OWNER,
  LABEL_PROJECT,
  LABEL_REQUEST,
  LABEL_ROLE,
  ownedLabelArgs,
} from "../../src/runtime/docker-container-ops.js"
import {
  DOCKER_ENGINE_CREATE_BODY_LIMIT,
  type DockerEngineContainerSpec,
  dockerEngineApiVersionSupported,
  dockerEngineContainerPath,
  dockerEngineCreateRequest,
  dockerEngineEnvironmentEntry,
  dockerEngineSocketPathEntryTrusted,
  parseDockerEngineEndpoint,
} from "../../src/runtime/docker-engine-contracts.js"
import type { DockerReservationV5 } from "../../src/runtime/docker-store.js"
import {
  taskWorldPiGatewayContainerSpec,
  taskWorldPiGatewayCreateArgv,
} from "../../src/runtime/task-world-pi-attempt.js"

const reservation = (
  JSON.parse(
    readFileSync(new URL("./task-world-pi-inspection.fixture.json", import.meta.url), "utf8"),
  ) as Readonly<{ reservation: DockerReservationV5 }>
).reservation
const SYNTHETIC = `goppi-synthetic-key-${"5a".repeat(12)}`
const labels = {
  [LABEL_MANAGED]: "true",
  [LABEL_ATTEMPT]: reservation.attempt_id,
  [LABEL_REQUEST]: reservation.request_digest,
  [LABEL_OWNER]: reservation.owner.instance_id,
  [LABEL_PROJECT]: reservation.project_scope_id,
  [LABEL_ROLE]: "gateway",
}
const labelArgs = ownedLabelArgs(
  reservation.attempt_id,
  reservation.request_digest,
  reservation.owner.instance_id,
  reservation.project_scope_id,
  "gateway",
)
const spec = taskWorldPiGatewayContainerSpec(reservation, labels, {
  EXAMPLE_PROVIDER_API_KEY: SYNTHETIC,
})

function ready(value: DockerEngineContainerSpec) {
  const request = dockerEngineCreateRequest(value)
  if (request.kind !== "ready") throw new Error(`refused ${request.code}`)
  return { path: request.path, body: JSON.parse(request.body.toString("utf8")) as unknown }
}

/**
 * The Engine create body that each `docker create` flag of the gateway argv means. An unknown flag
 * fails, so a later gateway argv change cannot pass without its Engine field.
 */
function engineCreateFromArgv(argv: readonly string[], environment: Record<string, string>) {
  expect(argv.slice(0, 3)).toEqual(["create", "--pull", "never"])
  const config: Record<string, unknown> = {}
  const labelsSeen: Record<string, string> = {}
  const env: string[] = []
  const host: Record<string, unknown> = {
    CapDrop: [] as string[],
    CapAdd: [] as string[],
    SecurityOpt: [] as string[],
    Mounts: [] as unknown[],
  }
  const logConfig = { Type: "", Config: {} as Record<string, string> }
  let name = ""
  let index = 3
  const pair = (value: string) => {
    const at = value.indexOf("=")
    return [value.slice(0, at), value.slice(at + 1)] as const
  }
  while (argv[index]?.startsWith("--")) {
    const flag = argv[index] as string
    const value = argv[index + 1] as string
    index += flag === "--read-only" ? 1 : 2
    if (flag === "--name") name = value
    else if (flag === "--label") {
      const [key, labelValue] = pair(value)
      labelsSeen[key] = labelValue
    } else if (flag === "--user") config["User"] = value
    else if (flag === "--read-only") host["ReadonlyRootfs"] = true
    else if (flag === "--network") host["NetworkMode"] = value
    else if (flag === "--cap-drop") (host["CapDrop"] as string[]).push(value)
    // docker/cli normalizes capability names; inspect shows `CAP_CHOWN` for `--cap-add CHOWN`.
    else if (flag === "--cap-add") (host["CapAdd"] as string[]).push(`CAP_${value}`)
    else if (flag === "--security-opt") (host["SecurityOpt"] as string[]).push(value)
    else if (flag === "--memory") host["Memory"] = Number(value)
    else if (flag === "--cpus") host["NanoCpus"] = Number(value) * 1_000_000_000
    else if (flag === "--pids-limit") host["PidsLimit"] = Number(value)
    else if (flag === "--log-driver") logConfig.Type = value
    else if (flag === "--log-opt") {
      const [key, option] = pair(value)
      logConfig.Config[key] = option
    } else if (flag === "--mount") {
      const fields = Object.fromEntries(value.split(",").map((field) => pair(field)))
      expect(Object.keys(fields).sort()).toEqual(["dst", "src", "type"])
      ;(host["Mounts"] as unknown[]).push({
        Type: fields["type"],
        Source: fields["src"],
        Target: fields["dst"],
      })
    } else if (flag === "--env") env.push(`${value}=${environment[value]}`)
    else if (flag === "--entrypoint") config["Entrypoint"] = [value]
    else throw new Error(`unmapped docker create flag ${flag}`)
  }
  return {
    path: `/v1.44/containers/create?name=${name}`,
    body: {
      Image: argv[index],
      Entrypoint: config["Entrypoint"],
      Cmd: argv.slice(index + 1),
      User: config["User"],
      Env: env,
      Labels: labelsSeen,
      AttachStdout: true,
      AttachStderr: true,
      HostConfig: { ...host, LogConfig: logConfig },
    },
  }
}

describe("Engine create body", () => {
  it("means what the v5 gateway create argv means, flag by flag", () => {
    const argv = taskWorldPiGatewayCreateArgv(reservation, labelArgs, ["EXAMPLE_PROVIDER_API_KEY"])
    expect(ready(spec)).toEqual(engineCreateFromArgv(argv, { EXAMPLE_PROVIDER_API_KEY: SYNTHETIC }))
  })

  it("names a user-defined network as its one endpoint, never the host namespace", () => {
    const internal = ready({ ...spec, network: "goppi-tr3e-internal" }).body as Record<
      string,
      unknown
    >
    expect(internal["NetworkingConfig"]).toEqual({
      EndpointsConfig: { "goppi-tr3e-internal": {} },
    })
    expect((ready(spec).body as Record<string, unknown>)["NetworkingConfig"]).toBeUndefined()
    for (const network of ["host", "bridge", "default", "container:abc", "", "-none", "tr3e"])
      expect(dockerEngineCreateRequest({ ...spec, network })).toEqual({
        kind: "refused",
        code: "DOCKER_ENGINE_SPEC_INVALID",
      })
  })

  it("names a swap limit only when the spec sets one, never below the memory limit", () => {
    const host = (value: DockerEngineContainerSpec) =>
      (ready(value).body as { HostConfig: Record<string, unknown> }).HostConfig
    expect("MemorySwap" in host(spec)).toBe(false)
    expect(host({ ...spec, memorySwapBytes: spec.memoryBytes })["MemorySwap"]).toBe(
      spec.memoryBytes,
    )
    for (const memorySwapBytes of [spec.memoryBytes - 1, 0, 1.5])
      expect(dockerEngineCreateRequest({ ...spec, memorySwapBytes })).toEqual({
        kind: "refused",
        code: "DOCKER_ENGINE_SPEC_INVALID",
      })
  })

  it("marks a read-only volume mount as the CLI's readonly option does", () => {
    const body = ready({
      ...spec,
      mounts: [{ source: "goppi-tr3e-vol", target: "/goppi/gateway", readOnly: true }],
    }).body as { HostConfig: { Mounts: unknown } }
    expect(body.HostConfig.Mounts).toEqual([
      { Type: "volume", Source: "goppi-tr3e-vol", Target: "/goppi/gateway", ReadOnly: true },
    ])
  })

  it.each([
    ["an empty name", { "": SYNTHETIC }],
    ["a name with =", { [`A=${SYNTHETIC}`]: "x" }],
    ["a name the CLI or runtime reads", { PATH: SYNTHETIC }],
    ["a Docker name", { DOCKER_HOST: SYNTHETIC }],
    ["a proxy name", { HTTPS_PROXY: SYNTHETIC }],
    ["a leading digit", { "1KEY": SYNTHETIC }],
    ["a dash", { "PROVIDER-KEY": SYNTHETIC }],
    ["an overlong name", { [`K${"A".repeat(128)}`]: SYNTHETIC }],
    ["a NUL in the value", { EXAMPLE_PROVIDER_API_KEY: `${SYNTHETIC}\0` }],
    ["a newline in the value", { EXAMPLE_PROVIDER_API_KEY: `${SYNTHETIC}\n` }],
    ["a carriage return in the value", { EXAMPLE_PROVIDER_API_KEY: `${SYNTHETIC}\r` }],
    ["a lone surrogate in the value", { EXAMPLE_PROVIDER_API_KEY: `${SYNTHETIC}\uD800` }],
    ["an oversized value", { EXAMPLE_PROVIDER_API_KEY: "k".repeat(8 * 1024 + 1) }],
    ["a non-string value", { EXAMPLE_PROVIDER_API_KEY: 7 as unknown as string }],
    [
      "too many entries",
      Object.fromEntries(Array.from({ length: 17 }, (_, index) => [`K${index}`, SYNTHETIC])),
    ],
  ])("refuses %s locally, before the Engine could echo it", (_label, environment) => {
    const result = dockerEngineCreateRequest({ ...spec, environment })
    expect(result).toEqual({ kind: "refused", code: "DOCKER_ENGINE_ENVIRONMENT_INVALID" })
    expect(JSON.stringify(result)).not.toContain(SYNTHETIC)
  })

  it("accepts the credential entry grammar it refuses around", () => {
    expect(dockerEngineEnvironmentEntry("EXAMPLE_PROVIDER_API_KEY", SYNTHETIC)).toBe(
      `EXAMPLE_PROVIDER_API_KEY=${SYNTHETIC}`,
    )
    expect(dockerEngineEnvironmentEntry("_K9", "")).toBe("_K9=")
    expect(dockerEngineEnvironmentEntry("K", 'a "quoted" \\ value')).toBe('K=a "quoted" \\ value')
  })

  it.each<[string, Partial<DockerEngineContainerSpec>]>([
    ["a name that would extend the query", { name: "goppi-tr3e&force=1" }],
    ["a name with a slash", { name: "goppi/tr3e" }],
    ["an image by tag", { image: "alpine:latest" }],
    ["an image with a space", { image: `node @sha256:${"b".repeat(64)}` }],
    ["an empty entrypoint", { entrypoint: [] as unknown as [string] }],
    ["two entrypoint words", { entrypoint: ["/bin/sh", "-c"] as unknown as [string] }],
    ["a NUL argument", { cmd: ["-e", "\0"] }],
    ["a user name", { user: "root" }],
    ["a lowercase capability", { capAdd: ["chown"] as unknown as ["CHOWN"] }],
    ["every capability", { capAdd: ["ALL"] as unknown as ["CHOWN"] }],
    ["another capability", { capAdd: ["SYS_ADMIN"] as unknown as ["CHOWN"] }],
    ["kept capabilities", { capDrop: [] as unknown as ["ALL"] }],
    [
      "an unconfined seccomp profile",
      { securityOpt: ["seccomp=unconfined"] as unknown as ["no-new-privileges"] },
    ],
    [
      "unconfined system paths beside no-new-privileges",
      {
        securityOpt: ["no-new-privileges", "systempaths=unconfined"] as unknown as [
          "no-new-privileges",
        ],
      },
    ],
    ["no security option", { securityOpt: [] as unknown as ["no-new-privileges"] }],
    ["a fractional CPU count", { cpuCount: 0.5 }],
    ["a zero memory limit", { memoryBytes: 0 }],
    ["an unsafe pids limit", { pids: Number.MAX_SAFE_INTEGER + 1 }],
    ["a relative mount target", { mounts: [{ source: "v", target: "work", readOnly: false }] }],
    ["a root mount target", { mounts: [{ source: "v", target: "/", readOnly: false }] }],
    ["a mount target with ..", { mounts: [{ source: "v", target: "/a/../b", readOnly: false }] }],
    ["a log option on the none driver", { log: { driver: "none", options: { "max-size": "1m" } } }],
    [
      "an unbounded log option",
      { log: { driver: "json-file", options: { mode: "non-blocking" } } },
    ],
    ["a malformed log size", { log: { driver: "json-file", options: { "max-size": "1 m" } } }],
    ["a writable root filesystem", { readonlyRootfs: false as true }],
  ])("refuses %s before any I/O", (_label, change) => {
    expect(dockerEngineCreateRequest({ ...spec, ...change })).toEqual({
      kind: "refused",
      code: "DOCKER_ENGINE_SPEC_INVALID",
    })
  })

  it("bounds the body and returns a fresh buffer holding only that body", () => {
    const large = { ...spec, cmd: ["-e", "x".repeat(DOCKER_ENGINE_CREATE_BODY_LIMIT)] }
    expect(dockerEngineCreateRequest(large)).toEqual({
      kind: "refused",
      code: "DOCKER_ENGINE_REQUEST_TOO_LARGE",
    })
    const request = dockerEngineCreateRequest(spec)
    if (request.kind !== "ready") throw new Error("expected a request")
    expect(request.body.byteOffset).toBe(0)
    expect(request.body.buffer.byteLength).toBe(request.body.byteLength)
    expect(request.path).not.toContain(SYNTHETIC)
  })

  it("addresses only a full container ID", () => {
    const id = "a".repeat(64)
    expect(dockerEngineContainerPath(id, "start")).toBe(`/v1.44/containers/${id}/start`)
    for (const bad of ["a".repeat(12), `${"a".repeat(64)}/../x`, "A".repeat(64)])
      expect(dockerEngineContainerPath(bad, "start")).toBeNull()
  })
})

describe("Engine socket path trust", () => {
  const euid = 501
  const entry = (
    kind: "directory" | "symlink" | "socket" | "other",
    uid: number,
    mode: number,
  ) => ({
    kind,
    uid,
    mode,
  })

  it.each([
    ["this user's 0755 directory", entry("directory", euid, 0o755), true, true],
    ["root's 0755 directory", entry("directory", 0, 0o755), true, true],
    ["a sticky shared directory", entry("directory", 0, 0o1777), true, true],
    // macOS /private/var/run (root:daemon 0775) may hold the default link, never the socket.
    ["root's group-writable directory", entry("directory", 0, 0o775), false, true],
    ["this user's group-writable directory", entry("directory", euid, 0o775), false, false],
    ["a shared directory without the sticky bit", entry("directory", 0, 0o777), false, false],
    ["another user's directory", entry("directory", 502, 0o755), false, false],
    ["a socket where a directory belongs", entry("socket", euid, 0o755), false, false],
  ])("judges %s as a real ancestor and as a link directory", (_label, value, real, link) => {
    expect(dockerEngineSocketPathEntryTrusted(value, euid, "real_directory")).toBe(real)
    expect(dockerEngineSocketPathEntryTrusted(value, euid, "link_directory")).toBe(link)
  })

  it("trusts a link or socket only from root or this user, and no socket others may write", () => {
    expect(dockerEngineSocketPathEntryTrusted(entry("symlink", 0, 0o755), euid, "link")).toBe(true)
    expect(dockerEngineSocketPathEntryTrusted(entry("symlink", 502, 0o755), euid, "link")).toBe(
      false,
    )
    for (const [value, trusted] of [
      [entry("socket", euid, 0o755), true],
      [entry("socket", 0, 0o660), true],
      [entry("socket", 0, 0o666), false],
      [entry("socket", 502, 0o600), false],
      [entry("other", euid, 0o600), false],
    ] as const)
      expect(dockerEngineSocketPathEntryTrusted(value, euid, "socket"), JSON.stringify(value)).toBe(
        trusted,
      )
  })
})

describe("Engine endpoint", () => {
  it("accepts an absolute unix socket path", () => {
    expect(parseDockerEngineEndpoint("unix:///Users/me/.docker/run/docker.sock")).toEqual({
      kind: "unix",
      path: "/Users/me/.docker/run/docker.sock",
    })
  })

  it.each([
    "ssh://me@host",
    "tcp://127.0.0.1:2375",
    "npipe:////./pipe/docker_engine",
    "fd://",
    "http://localhost:2375",
    "https://localhost:2376",
  ])("refuses the remote or non-socket endpoint %s", (host) => {
    expect(parseDockerEngineEndpoint(host)).toEqual({
      kind: "refused",
      code: "DOCKER_ENGINE_ENDPOINT_UNSUPPORTED",
    })
  })

  it.each([
    "",
    "/var/run/docker.sock",
    "unix://relative.sock",
    "unix:///a/../docker.sock",
    "unix:///a/docker.sock/",
    "unix:///a/docker.sock?x=1",
    "unix:///a/%2e%2e/docker.sock",
    `unix:///${"d".repeat(103)}`,
    "vsock://3:2375",
    "unix:///a\n",
    7,
    null,
  ])("refuses the malformed or unknown endpoint %j", (host) => {
    expect(parseDockerEngineEndpoint(host)).toEqual({
      kind: "refused",
      code: "DOCKER_ENGINE_ENDPOINT_INVALID",
    })
  })
})

describe("Engine API version", () => {
  it("requires MinAPIVersion <= 1.44 <= ApiVersion", () => {
    expect(dockerEngineApiVersionSupported({ ApiVersion: "1.56", MinAPIVersion: "1.40" })).toBe(
      true,
    )
    expect(dockerEngineApiVersionSupported({ ApiVersion: "1.44", MinAPIVersion: "1.44" })).toBe(
      true,
    )
    for (const version of [
      { ApiVersion: "1.43", MinAPIVersion: "1.24" },
      { ApiVersion: "1.56", MinAPIVersion: "1.45" },
      { ApiVersion: "2.0", MinAPIVersion: "1.50" },
      { ApiVersion: "1.56" },
      { ApiVersion: "v1.56", MinAPIVersion: "1.40" },
      { ApiVersion: 1.56, MinAPIVersion: 1.4 },
      null,
      "1.56",
    ])
      expect(dockerEngineApiVersionSupported(version), JSON.stringify(version)).toBe(false)
  })
})
