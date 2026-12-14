import { describe, expect, it } from "vitest"

import {
  taskWorldPiGatewayArgv,
  validateTaskWorldPiDockerRequestV5,
} from "../../src/runtime/docker-contracts.js"
import {
  dockerContainerUser,
  dockerContainerUserText,
  dockerHostUserSupported,
  dockerUserNamespaceField,
  dockerUserNamespaceFromSecurityOptions,
  hostIdForContainerId,
  requestDockerUserNamespace,
} from "../../src/runtime/docker-user-namespace.js"
import { taskWorldPiCandidateCreateArgv } from "../../src/runtime/task-world-pi-attempt.js"
import { taskWorldPiRequest } from "./task-world-pi-request-fixture.js"

describe("Docker user namespace rule", () => {
  it("reads rootless from docker info SecurityOptions and nothing else", () => {
    expect(
      dockerUserNamespaceFromSecurityOptions([
        "name=seccomp,profile=builtin",
        "name=rootless",
        "name=cgroupns",
      ]),
    ).toBe("rootless")
    expect(
      dockerUserNamespaceFromSecurityOptions(["name=apparmor", "name=seccomp,profile=builtin"]),
    ).toBe("host")
    expect(dockerUserNamespaceFromSecurityOptions([])).toBe("host")
    // A userns-remap daemon is not rootless: its option is `name=userns`.
    expect(dockerUserNamespaceFromSecurityOptions(["name=userns"])).toBe("host")
    expect(dockerUserNamespaceFromSecurityOptions(["name=rootlessish"])).toBe("host")
    expect(dockerUserNamespaceFromSecurityOptions(null)).toBeNull()
    expect(dockerUserNamespaceFromSecurityOptions([1])).toBeNull()
  })

  it("maps the workspace owner to container 0:0 only on a rootless daemon", () => {
    const owner = { uid: 1001, gid: 1001 }
    expect(dockerContainerUser(owner, "host")).toEqual(owner)
    expect(dockerContainerUser(owner, "rootless")).toEqual({ uid: 0, gid: 0 })
    expect(dockerContainerUserText(owner, "host")).toBe("1001:1001")
    expect(dockerContainerUserText(owner, "rootless")).toBe("0:0")
    expect(dockerUserNamespaceField("host")).toEqual({})
    expect(dockerUserNamespaceField("rootless")).toEqual({ user_namespace: "rootless" })
    expect(requestDockerUserNamespace({})).toBe("host")
    expect(requestDockerUserNamespace({ user_namespace: "rootless" })).toBe("rootless")
  })

  it("accepts as owner only this user, and on rootless only its effective group", () => {
    if (process.geteuid === undefined || process.getegid === undefined) return
    const uid = process.geteuid()
    const gid = process.getegid()
    if (uid === 0) return
    for (const namespace of ["host", "rootless"] as const) {
      expect(dockerHostUserSupported({ uid, gid }, namespace)).toBe(true)
      expect(dockerHostUserSupported({ uid: uid + 1, gid }, namespace)).toBe(false)
      expect(dockerHostUserSupported({ uid, gid: 0 }, namespace)).toBe(false)
      expect(dockerHostUserSupported({ uid: 0, gid }, namespace)).toBe(false)
    }
    const supplementary = (process.getgroups?.() ?? []).find((group) => group !== gid && group > 0)
    if (supplementary !== undefined) {
      expect(dockerHostUserSupported({ uid, gid: supplementary }, "host")).toBe(true)
      expect(dockerHostUserSupported({ uid, gid: supplementary }, "rootless")).toBe(false)
    }
  })

  it("finds the host ID a container ID lands on from a uid_map", () => {
    const rootful = "         0          0 4294967295\n"
    expect(hostIdForContainerId(rootful, 61_000)).toBe(61_000)
    const rootless = "         0       1001          1\n         1     165536      65536\n"
    expect(hostIdForContainerId(rootless, 0)).toBe(1001)
    expect(hostIdForContainerId(rootless, 61_000)).toBe(165536 + 61_000 - 1)
    expect(hostIdForContainerId(rootless, 70_000)).toBeNull()
  })
})

describe("v5 Pi request on a rootless daemon", () => {
  const owner = { uid: 1001, gid: 1001 }

  it("keeps the rootful request byte for byte and adds only the namespace field when rootless", () => {
    const rootful = taskWorldPiRequest({ user: owner })
    const explicit = taskWorldPiRequest({ user: owner, userNamespace: "host" })
    const rootless = taskWorldPiRequest({ user: owner, userNamespace: "rootless" })
    expect(explicit).toEqual(rootful)
    expect("user_namespace" in rootful).toBe(false)
    expect(rootless.user_namespace).toBe("rootless")
    // The request still names the host user that owns the workspace.
    expect(rootless.candidate.user).toEqual(owner)
    const validRootful = validateTaskWorldPiDockerRequestV5(rootful)
    const validRootless = validateTaskWorldPiDockerRequestV5(rootless)
    expect(validRootful.ok).toBe(true)
    expect(validRootless.ok).toBe(true)
    if (validRootful.ok && validRootless.ok)
      expect(validRootless.requestDigest).not.toBe(validRootful.requestDigest)
  })

  it("runs the candidate and hands the gateway socket to container 0 when rootless", () => {
    const rootful = taskWorldPiRequest({ user: owner })
    const rootless = taskWorldPiRequest({ user: owner, userNamespace: "rootless" })
    const reservation = (request: typeof rootful) =>
      ({
        request,
        container_name: "goppi-candidate",
        volume_name: "goppi-volume",
      }) as unknown as Parameters<typeof taskWorldPiCandidateCreateArgv>[0]
    const userOf = (argv: readonly string[]) => argv[argv.indexOf("--user") + 1]
    expect(userOf(taskWorldPiCandidateCreateArgv(reservation(rootful), []))).toBe("1001:1001")
    const rootlessArgv = taskWorldPiCandidateCreateArgv(reservation(rootless), [])
    expect(userOf(rootlessArgv)).toBe("0:0")
    // The rest of the confinement is the rootful candidate's.
    for (const flag of ["--read-only", "--cap-drop", "--security-opt", "--memory", "--pids-limit"])
      expect(rootlessArgv).toContain(flag)
    expect(rootlessArgv[rootlessArgv.indexOf("--cap-drop") + 1]).toBe("ALL")
    expect(rootlessArgv[rootlessArgv.indexOf("--security-opt") + 1]).toBe("no-new-privileges")
    expect(rootlessArgv[rootlessArgv.indexOf("--network") + 1]).toBe("none")
    expect(taskWorldPiGatewayArgv(rootful)[1]).toContain("const candidateUid = 1001")
    expect(taskWorldPiGatewayArgv(rootless)[1]).toContain("const candidateUid = 0")
  })

  it("refuses a forged namespace and keeps the gateway source bound to it", () => {
    const rootless = taskWorldPiRequest({ user: owner, userNamespace: "rootless" })
    expect(validateTaskWorldPiDockerRequestV5({ ...rootless, user_namespace: "host" }).ok).toBe(
      false,
    )
    // Dropping the field leaves a gateway source digest made for container 0: refused.
    const { user_namespace: _dropped, ...stripped } = rootless
    expect(validateTaskWorldPiDockerRequestV5(stripped).ok).toBe(false)
    // The v2 profile, which policy attempts use, binds its gateway source the same way.
    const v2 = taskWorldPiRequest({
      user: owner,
      userNamespace: "rootless",
      profile: "pi_socket_v2",
    })
    expect(validateTaskWorldPiDockerRequestV5(v2).ok).toBe(true)
    expect(taskWorldPiGatewayArgv(v2)[1]).toContain("const candidateUid = 0")
    const { user_namespace: _droppedV2, ...strippedV2 } = v2
    expect(validateTaskWorldPiDockerRequestV5(strippedV2).ok).toBe(false)
    expect(
      taskWorldPiGatewayArgv(taskWorldPiRequest({ user: owner, profile: "pi_socket_v2" }))[1],
    ).toContain("const candidateUid = 1001")
  })
})
