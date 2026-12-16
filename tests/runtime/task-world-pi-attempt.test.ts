import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"

import { describe, expect, it } from "vitest"

import { assembleTaskWorldPiRequest } from "../../src/application/task-world/execution-request.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../src/content-addressing/length-prefixed-sha256.js"
import {
  TASK_WORLD_PI_GATEWAY_CREDENTIAL_NAMES,
  taskWorldPiGatewayArgv,
  taskWorldPiGatewayCredentialName,
  taskWorldPiGatewayCredentialNames,
  validateTaskWorldPiDockerRequestV5,
} from "../../src/runtime/docker-contracts.js"
import {
  type DockerReservationV5,
  sealTaskWorldPiLedgerRecord,
} from "../../src/runtime/docker-store.js"
import {
  checkTaskWorldPiCandidateInspection,
  checkTaskWorldPiCollectorInspection,
  checkTaskWorldPiGatewayInspection,
  taskWorldPiCandidateCreateArgv,
  taskWorldPiCollectorArgv,
  taskWorldPiCollectorCreateArgv,
  taskWorldPiGatewayCreateArgv,
} from "../../src/runtime/task-world-pi-attempt.js"

/**
 * Real `docker container inspect` output captured from one opt-in executeTaskWorldPi run
 * (Docker Engine 29.9.2 linux/arm64) together with its reservation; only the owner host and pid
 * were replaced. The checks under test are the isolation gate before `08`, `15` and collection.
 */
const fixture = JSON.parse(
  readFileSync(new URL("./task-world-pi-inspection.fixture.json", import.meta.url), "utf8"),
) as Readonly<{
  reservation: DockerReservationV5
  inspections: Readonly<Record<"gateway" | "candidate" | "collector", unknown[]>>
}>
const reservation = fixture.reservation
const daemonBinding = { context_name: "desktop-linux", engine_id: "engine-a" } as const

function boundV1ReservationBytes(value: DockerReservationV5): string {
  const payload = {
    schema: "goppi.docker_attempt_reservation_bound.v1" as const,
    reservation: value,
    daemon_binding: daemonBinding,
  }
  return `${canonicalJson({
    ...payload,
    content_digest: calculateLengthPrefixedSha256([
      "goppi:docker-attempt-reservation-bound:v1",
      canonicalJson(payload),
    ]),
  })}\n`
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex")
}

type Inspection = Record<string, unknown> & {
  Id: string
  Image: string
  Config: Record<string, unknown> & { Env: string[]; Cmd: string[] }
  HostConfig: Record<string, unknown> & { Mounts: Record<string, unknown>[] }
  Mounts: Record<string, unknown>[]
}

function captured(role: "gateway" | "candidate" | "collector"): Inspection {
  return structuredClone(fixture.inspections[role][0]) as Inspection
}

function mutate(role: "gateway" | "candidate" | "collector", change: (value: Inspection) => void) {
  const value = captured(role)
  change(value)
  return [value]
}

function mountAt(value: Inspection, destination: string) {
  const mount = value.Mounts.find((entry) => entry["Destination"] === destination)
  if (mount === undefined) throw new Error(`fixture lacks ${destination}`)
  return mount
}

function configuredAt(value: Inspection, target: string) {
  const mount = value.HostConfig.Mounts.find((entry) => entry["Target"] === target)
  if (mount === undefined) throw new Error(`fixture lacks configured ${target}`)
  return mount
}

const extraBind = {
  runtime: {
    Type: "bind",
    Source: "/private/tmp/goppi-held",
    Destination: "/held",
    Mode: "",
    RW: false,
    Propagation: "rprivate",
  },
  configured: { Type: "bind", Source: "/private/tmp/goppi-held", Target: "/held", ReadOnly: true },
}

describe("captured gateway inspection", () => {
  const id = captured("gateway").Id

  it("pins the neutral synthetic v1 request and current writer bytes", () => {
    const request = reservation.request
    const historical = validateTaskWorldPiDockerRequestV5(request)
    expect(historical.ok && historical.requestDigest).toBe(
      "sha256:75eb149486c77c627b3e256c40445bb09a84e22f09c02e02027e16fb231f7e5c",
    )
    expect(createHash("sha256").update(canonicalJson(request), "utf8").digest("hex")).toBe(
      "e64719e717708349480355b4080683d8fb4dc921a4e290b8ac15868281a58c3c",
    )
    expect(createHash("sha256").update(canonicalJson(reservation), "utf8").digest("hex")).toBe(
      "b41d1f2fa16eaf1de16e491a55356d14e102f2f4aa4549f6d093b345d8b61810",
    )
    expect(sha256(boundV1ReservationBytes(reservation))).toBe(
      "cc4ed58ce7fd7fd840945db2db0448ad2f6a223d33dcc11a6497fb02c8eea61c",
    )
    const privateStdinFraming =
      '"stdin":{"content":"Change src/state.js from broken to fixed.","max_bytes":4096,"sha256":"sha256:7f27500f1e6c9bd930b828619b2bf0786def20501b074885b11a821fa0291671"}'
    expect(boundV1ReservationBytes(reservation).split(privateStdinFraming)).toHaveLength(2)
    expect(request.schema).toBe("goppi.docker_process_request.v5")
    expect(request.profile).toBe("pi_socket_fixture_v1")
    expect(request.stdin.max_bytes).toBe(4_096)
    expect(request.candidate.argv).toEqual(captured("candidate").Config.Cmd)
    expect(taskWorldPiGatewayArgv(request)).toEqual(captured("gateway").Config.Cmd)
    expect(request.gateway.source_digest).toBe(
      "sha256:2ad3705f52b126c70ec0f9f5554efd4c02a3611e8bed345e2890206327afa2ee",
    )
    expect(request.gateway.fixture_digest).toBe(
      "sha256:9dd3265f57bc58aaf93acc9a13ba7ffb303732986d54c43dd846e94f2154e42c",
    )

    const generated = assembleTaskWorldPiRequest({
      profile: "pi_socket_fixture_v1",
      attemptId: request.attempt_id,
      taskId: request.task_id,
      policyDigest: request.policy_digest,
      claimDigest: request.claim_digest,
      instructionDigest: request.instruction_digest,
      model: request.model,
      instruction: request.stdin.content,
      workspace: {
        canonicalPath: request.workspace.canonical_path,
        identity: request.workspace.identity,
        baseFiles: request.workspace.base_files,
        allowedWritePaths: request.workspace.allowed_write_paths,
        allowedNewPaths: request.workspace.allowed_new_paths,
      },
      controls: {
        canonicalPath: request.controls.canonical_path,
        identity: request.controls.identity,
        modelsSha256: request.controls.models_sha256,
        settingsSha256: request.controls.settings_sha256,
      },
      user: request.candidate.user,
      candidateImage: request.candidate.image_repo_digest,
      gatewayImage: request.gateway.image_repo_digest,
      fixture: request.gateway.fixture,
      gateway: {
        maxRequests: request.gateway.max_requests,
        maxRequestBytes: request.gateway.max_request_bytes,
        maxOutputTokens: request.gateway.max_output_tokens,
        deadlineMs: request.gateway.deadline_ms,
      },
      limits: request.limits,
    })
    const validated = validateTaskWorldPiDockerRequestV5(generated)
    const expectedCurrent = {
      ...structuredClone(request),
      stdin: { ...request.stdin, max_bytes: 65_536 },
    }
    expect(canonicalJson(generated)).toBe(canonicalJson(expectedCurrent))
    expect(validated.ok && validated.requestDigest).toBe(
      "sha256:24d0169f3316f3f64d1f4a1d24270d14e0182e4d827598ede6e2c962756468a5",
    )
    expect(generated.candidate.argv).toEqual(captured("candidate").Config.Cmd)
    expect(taskWorldPiGatewayArgv(generated)).toEqual(captured("gateway").Config.Cmd)
    expect(generated.gateway.source_digest).toBe(
      "sha256:2ad3705f52b126c70ec0f9f5554efd4c02a3611e8bed345e2890206327afa2ee",
    )
    expect(generated.gateway.fixture_digest).toBe(
      "sha256:9dd3265f57bc58aaf93acc9a13ba7ffb303732986d54c43dd846e94f2154e42c",
    )
    const reservedBytes = canonicalJson({
      ...reservation,
      request: generated,
      request_digest: "sha256:24d0169f3316f3f64d1f4a1d24270d14e0182e4d827598ede6e2c962756468a5",
    })
    expect(createHash("sha256").update(reservedBytes, "utf8").digest("hex")).toBe(
      "b4a27a5cbfa905d34d53075bf8b49cd3de60171e8217cc03e97bec2c220282e9",
    )
    expect(
      sha256(
        boundV1ReservationBytes({
          ...reservation,
          request: generated,
          request_digest: "sha256:24d0169f3316f3f64d1f4a1d24270d14e0182e4d827598ede6e2c962756468a5",
        }),
      ),
    ).toBe("623d6ca6c31f7aae06d04dae0ac9e2f6352bb38aa8f479b9756adb4c7febbb78")
  })

  it("locks the profile-v1 gateway ledger bytes and both digests", () => {
    const line = (event: Readonly<Record<string, unknown>>) =>
      `${JSON.stringify({
        task_id: reservation.request.task_id,
        attempt_id: reservation.attempt_id,
        ...event,
      })}\n`
    const text =
      line({ request: 1, state: "admitted" }) +
      line({ request: 1, state: "forwarded" }) +
      line({ request: 1, state: "upstream_completed" })
    const ledger = sealTaskWorldPiLedgerRecord(reservation, { status: "collected", text })

    expect(ledger).toMatchObject({
      schema: "goppi.task_world_pi_gateway_ledger.v1",
      request_digest: reservation.request_digest,
      sha256: "sha256:55b6a0ebf9838c19aa02ae5791f7c8b87a59a0c427a082af3cef68c7223358c7",
      size_bytes: 413,
      content_digest: "sha256:a538cbfbed272cbf12cf342f247ddf53def09833d7215c52459c4674c4107d37",
    })
    expect(sha256(canonicalJson(ledger))).toBe(
      "ce6616eff8c22bdb0cdb846e667fa53cb61fdab7b89ad5e6b62cb006ab34f41a",
    )
  })

  it("keeps the captured request valid and its gateway Cmd equal to the current generator", () => {
    expect(validateTaskWorldPiDockerRequestV5(reservation.request)).toMatchObject({ ok: true })
    expect(captured("gateway").Config.Cmd).toEqual([...taskWorldPiGatewayArgv(reservation.request)])
  })

  it("accepts the real gateway and recomputes its source digest from the started Cmd", () => {
    expect(
      checkTaskWorldPiGatewayInspection([captured("gateway")], reservation, id, {}),
    ).toMatchObject({
      schema: "goppi.task_world_pi_gateway_checked.v1",
      container_id: id,
      user: "0:0",
      network: "none",
      cap_add: "CHOWN",
      volume_rw: true,
      source_digest: reservation.request.gateway.source_digest,
    })
  })

  it.each([
    ["a bridge network", (v: Inspection) => Object.assign(v.HostConfig, { NetworkMode: "bridge" })],
    [
      "an extra mount",
      (v: Inspection) => {
        v.Mounts.push(extraBind.runtime)
        v.HostConfig.Mounts.push(extraBind.configured)
      },
    ],
    [
      "an extra capability",
      (v: Inspection) => Object.assign(v.HostConfig, { CapAdd: ["CAP_CHOWN", "CAP_SYS_ADMIN"] }),
    ],
    ["no CHOWN capability", (v: Inspection) => Object.assign(v.HostConfig, { CapAdd: null })],
    [
      "missing no-new-privileges",
      (v: Inspection) => Object.assign(v.HostConfig, { SecurityOpt: [] }),
    ],
    [
      "a capability set not dropped",
      (v: Inspection) => Object.assign(v.HostConfig, { CapDrop: [] }),
    ],
    [
      "a provider key in Env",
      (v: Inspection) => v.Config.Env.push("EXAMPLE_PROVIDER_API_KEY=real-key"),
    ],
    ["another user", (v: Inspection) => Object.assign(v.Config, { User: "1000:1000" })],
    ["another image", (v: Inspection) => Object.assign(v, { Image: `sha256:${"0".repeat(64)}` })],
    ["edited source bytes", (v: Inspection) => v.Config.Cmd.splice(1, 1, `${v.Config.Cmd[1]};`)],
    [
      "a read-only socket volume",
      (v: Inspection) => Object.assign(mountAt(v, "/goppi/gateway"), { RW: false }),
    ],
    ["a writable root", (v: Inspection) => Object.assign(v.HostConfig, { ReadonlyRootfs: false })],
    ["privileged mode", (v: Inspection) => Object.assign(v.HostConfig, { Privileged: true })],
    ["another memory limit", (v: Inspection) => Object.assign(v.HostConfig, { Memory: 1 })],
    ["a tmpfs", (v: Inspection) => Object.assign(v.HostConfig, { Tmpfs: { "/tmp": "rw" } })],
    ["another container id", (v: Inspection) => Object.assign(v, { Id: "f".repeat(64) })],
  ])("rejects %s", (_label, change) => {
    expect(
      checkTaskWorldPiGatewayInspection(mutate("gateway", change), reservation, id, {}),
    ).toBeNull()
  })
})

describe("captured candidate inspection", () => {
  const id = captured("candidate").Id

  it("accepts the real candidate mounts and isolation", () => {
    expect(
      checkTaskWorldPiCandidateInspection([captured("candidate")], reservation, id),
    ).toMatchObject({
      schema: "goppi.task_world_pi_mount_checked.v1",
      workspace_rw: true,
      controls_rw: false,
      volume_rw: false,
      network: "none",
      user: `${reservation.request.candidate.user.uid}:${reservation.request.candidate.user.gid}`,
    })
  })

  it.each([
    ["a bridge network", (v: Inspection) => Object.assign(v.HostConfig, { NetworkMode: "bridge" })],
    [
      "writable controls",
      (v: Inspection) => Object.assign(mountAt(v, "/goppi/controls"), { RW: true }),
    ],
    [
      "controls configured writable",
      (v: Inspection) => Object.assign(configuredAt(v, "/goppi/controls"), { ReadOnly: false }),
    ],
    [
      "a recursive controls bind",
      (v: Inspection) => {
        const controls = configuredAt(v, "/goppi/controls")
        delete controls["BindOptions"]
      },
    ],
    [
      "a writable socket volume",
      (v: Inspection) => Object.assign(mountAt(v, "/goppi/gateway"), { RW: true }),
    ],
    [
      "an extra mount",
      (v: Inspection) => {
        v.Mounts.push(extraBind.runtime)
        v.HostConfig.Mounts.push(extraBind.configured)
      },
    ],
    [
      "an added capability",
      (v: Inspection) => Object.assign(v.HostConfig, { CapAdd: ["CAP_NET_RAW"] }),
    ],
    [
      "missing no-new-privileges",
      (v: Inspection) => Object.assign(v.HostConfig, { SecurityOpt: [] }),
    ],
    ["another user", (v: Inspection) => Object.assign(v.Config, { User: "0:0" })],
    ["another image", (v: Inspection) => Object.assign(v, { Image: `sha256:${"0".repeat(64)}` })],
    [
      "another workspace source",
      (v: Inspection) => Object.assign(mountAt(v, "/work"), { Source: "/private/tmp/other" }),
    ],
    [
      "visible Git metadata",
      (v: Inspection) => Object.assign(v.HostConfig, { Tmpfs: { "/tmp": "rw,nosuid,nodev" } }),
    ],
    [
      "an extra tmpfs",
      (v: Inspection) =>
        Object.assign(v.HostConfig, {
          Tmpfs: { ...(v.HostConfig["Tmpfs"] as object), "/var/tmp": "rw" },
        }),
    ],
    ["an edited bootstrap", (v: Inspection) => v.Config.Cmd.push("--extra")],
    [
      "an injected provider credential",
      (v: Inspection) => v.Config.Env.push("EXAMPLE_PROVIDER_API_KEY=unexpected"),
    ],
    ["closed stdin", (v: Inspection) => Object.assign(v.Config, { OpenStdin: false })],
    ["a writable root", (v: Inspection) => Object.assign(v.HostConfig, { ReadonlyRootfs: false })],
    [
      "daemon logs enabled",
      (v: Inspection) =>
        Object.assign(v.HostConfig, { LogConfig: { Type: "json-file", Config: {} } }),
    ],
  ])("rejects %s", (_label, change) => {
    expect(
      checkTaskWorldPiCandidateInspection(mutate("candidate", change), reservation, id),
    ).toBeNull()
  })
})

describe("captured collector inspection", () => {
  const id = captured("collector").Id

  it("accepts the real read-only collector", () => {
    expect(checkTaskWorldPiCollectorInspection([captured("collector")], reservation, id)).toBe(true)
  })

  it("accepts an exchange collector only when Docker cannot retain its exact-byte stdout", () => {
    const exchange = captured("collector")
    exchange.Config.Cmd = [...taskWorldPiCollectorArgv(reservation, "exchange")]
    exchange.HostConfig["LogConfig"] = { Type: "none", Config: {} }
    expect(checkTaskWorldPiCollectorInspection([exchange], reservation, id, "exchange")).toBe(true)

    exchange.HostConfig["LogConfig"] = {
      Type: "json-file",
      Config: { "max-size": "1m", "max-file": "1" },
    }
    expect(checkTaskWorldPiCollectorInspection([exchange], reservation, id, "exchange")).toBe(false)
  })

  it.each([
    [
      "a writable socket volume",
      (v: Inspection) => Object.assign(mountAt(v, "/goppi/gateway"), { RW: true }),
    ],
    ["a bridge network", (v: Inspection) => Object.assign(v.HostConfig, { NetworkMode: "bridge" })],
    [
      "a capability set not dropped",
      (v: Inspection) => Object.assign(v.HostConfig, { CapDrop: [] }),
    ],
    [
      "missing no-new-privileges",
      (v: Inspection) => Object.assign(v.HostConfig, { SecurityOpt: [] }),
    ],
    ["another entrypoint", (v: Inspection) => Object.assign(v.Config, { Entrypoint: ["/bin/sh"] })],
    ["a tmpfs", (v: Inspection) => Object.assign(v.HostConfig, { Tmpfs: { "/tmp": "rw" } })],
    ["another user", (v: Inspection) => Object.assign(v.Config, { User: "501:20" })],
    ["another image", (v: Inspection) => Object.assign(v, { Image: `sha256:${"0".repeat(64)}` })],
    [
      "a workspace mount",
      (v: Inspection) => {
        v.Mounts.push(extraBind.runtime)
        v.HostConfig.Mounts.push(extraBind.configured)
      },
    ],
    ["another memory limit", (v: Inspection) => Object.assign(v.HostConfig, { Memory: 1 })],
  ])("rejects %s", (_label, change) => {
    expect(checkTaskWorldPiCollectorInspection(mutate("collector", change), reservation, id)).toBe(
      false,
    )
  })
})

describe("the gateway credential descriptor", () => {
  it("knows only this build's fixture profile, which holds no credential", () => {
    const names = taskWorldPiGatewayCredentialNames("pi_socket_fixture_v1")
    expect(names).toEqual([])
    expect(Object.isFrozen(names)).toBe(true)
    // An undescribed profile, including the names every object inherits, holds nothing known.
    for (const profile of ["pi_socket_unknown_v1", "__proto__", "toString", "constructor", ""])
      expect(taskWorldPiGatewayCredentialNames(profile)).toBeNull()
  })

  it("names only credentials the Docker CLI does not read itself", () => {
    expect(TASK_WORLD_PI_GATEWAY_CREDENTIAL_NAMES).toEqual([])
    for (const name of TASK_WORLD_PI_GATEWAY_CREDENTIAL_NAMES)
      expect(taskWorldPiGatewayCredentialName(name), name).toBe(true)
    for (const name of ["ANTHROPIC_API_KEY", "GOOGLE_API_KEY", "PROVIDER_TOKEN"])
      expect(taskWorldPiGatewayCredentialName(name), name).toBe(true)
    for (const name of [
      "DOCKER_HOST",
      "DOCKER_CONFIG",
      "HOME",
      "PATH",
      "TMPDIR",
      "HTTPS_PROXY",
      "https_proxy",
      "NO_PROXY",
      "ALL_PROXY",
      "GODEBUG",
      "GOMAXPROCS",
      "SSL_CERT_FILE",
      "LD_PRELOAD",
      "NODE_OPTIONS",
      "GOPPI_TOKEN",
      "1KEY",
      "KEY-NAME",
      "",
    ])
      expect(taskWorldPiGatewayCredentialName(name), name).toBe(false)
  })
})

describe("pod container creates", () => {
  it.each([
    [
      "gateway",
      (value: DockerReservationV5, labels: readonly string[]) =>
        taskWorldPiGatewayCreateArgv(value, labels, []),
    ],
    ["candidate", taskWorldPiCandidateCreateArgv],
    ["collector", taskWorldPiCollectorCreateArgv],
  ] as const)("creates the %s with Docker's pull policy never", (_role, createArgv) => {
    const argv = createArgv(reservation, [])
    expect(argv.slice(0, 3)).toEqual(["create", "--pull", "never"])
    expect(argv.filter((argument) => argument === "--pull")).toHaveLength(1)
  })

  it("keeps retained logs for the gateway and legacy ledger collector", () => {
    const labels: readonly string[] = []
    const driver = (argv: readonly string[]) => argv[argv.indexOf("--log-driver") + 1]
    for (const argv of [
      taskWorldPiGatewayCreateArgv(reservation, labels, []),
      taskWorldPiCollectorCreateArgv(reservation, labels),
    ])
      expect(driver(argv)).toBe("json-file")
  })

  it("cannot retain exchange bytes in Docker logs when collector removal is left pending", () => {
    const labels: readonly string[] = []
    const candidate = taskWorldPiCandidateCreateArgv(reservation, labels)
    const exchange = taskWorldPiCollectorCreateArgv(reservation, labels, "exchange")
    const logDriver = (argv: readonly string[]) => {
      const index = argv.indexOf("--log-driver")
      return argv.slice(index, index + 2)
    }

    expect(logDriver(candidate)).toEqual(["--log-driver", "none"])
    expect(logDriver(exchange)).toEqual(["--log-driver", "none"])
    expect(exchange).not.toContain("--log-opt")
    expect(exchange).not.toContain("json-file")
  })
})
