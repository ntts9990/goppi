import { describe, expect, it } from "vitest"

import { DOCKER_DAEMON_SESSION_CALL_FACTOR } from "../../src/runtime/docker-cli.js"
import type { DockerContainerState } from "../../src/runtime/docker-container-ops.js"
import type {
  DockerAttemptSnapshot,
  DockerReservationV3,
  DockerReservationV5,
} from "../../src/runtime/docker-store.js"
import {
  assertPiProjectScopeAbsent,
  cleanupPiDockerAttemptStrict,
  type PiCleanupAttempt,
  type PiCleanupPort,
  piRunSessionCallTimeout,
  resolvePiAttachedLeaseAttempt,
} from "./task-world-pi-run-cleanup.js"
import { piRunDeadline } from "./task-world-pi-run-gate.js"

const id = (letter: string) => letter.repeat(64)
const attempt: PiCleanupAttempt = {
  attemptId: "attempt-1",
  projectRoot: "/fixture/project",
  executable: "/usr/bin/docker-real",
}
const binding = { context_name: "fixture", engine_id: "engine-1" }
const reservation = {
  schema: "goppi.docker_attempt_reservation.v5",
  attempt_id: attempt.attemptId,
  request_digest: id("d"),
  project_scope_id: id("e"),
  owner: { instance_id: id("f") },
  container_name: "candidate-1",
  image_id: `sha256:${id("a")}`,
  gateway: {
    container_name: "gateway-1",
    image_id: `sha256:${id("b")}`,
  },
  collector_name: "collector-1",
  volume_name: "socket-1",
} as DockerReservationV5

const labels = (role: string) => ({
  "dev.goppi.managed": "true",
  "dev.goppi.attempt": reservation.attempt_id,
  "dev.goppi.request-digest": reservation.request_digest,
  "dev.goppi.owner-instance": reservation.owner.instance_id,
  "dev.goppi.project-scope": reservation.project_scope_id,
  "dev.goppi.role": role,
})

type FakeVolume = { name: string; driver: string; labels: Record<string, string> }

function fake() {
  const containers = new Map<string, DockerContainerState>([
    [id("1"), container(id("1"), "candidate-1", reservation.image_id, "candidate", true)],
    [id("2"), container(id("2"), "gateway-1", reservation.gateway.image_id, "gateway", true)],
    [id("3"), container(id("3"), "collector-1", reservation.gateway.image_id, "collector", false)],
  ])
  const volumes = new Map<string, FakeVolume>([
    [
      reservation.volume_name,
      { name: reservation.volume_name, driver: "local", labels: labels("socket") },
    ],
  ])
  const snapshot = {
    reservation,
    daemonBinding: binding,
    container: { container_id: id("1") },
    pod: { gateway: { container_id: id("2") } },
  } as DockerAttemptSnapshot
  const mutations: string[] = []
  let bindingValid = true
  let malformedInventory = false
  let unavailableInventory = false
  let retargetAfterReads = Number.POSITIVE_INFINITY
  let reads = 0
  let restartAfterStop = false
  let removeDoesNothing = false
  let volumeRemoveDoesNothing = false
  let retargetAfterStop = false
  let retargetBeforeVolumeRemove = false
  let volumeInspections = 0
  let reuseCandidateName = false
  let restartBeforeRemove = false
  const port: PiCleanupPort = {
    readSnapshot: async () => snapshot,
    withSession: async (executable, expected, action) => {
      expect(executable).toBe(attempt.executable)
      expect(expected).toEqual(binding)
      return action()
    },
    confirm: async () => bindingValid,
    run: async (executable, argv) => {
      expect(executable).toBe(attempt.executable)
      const key = argv.slice(0, 2).join(" ")
      if (key === "container ls") {
        reads += 1
        if (reads >= retargetAfterReads) bindingValid = false
        if (unavailableInventory) throw new Error("daemon unavailable")
        if (malformedInventory) return "not-an-id"
        return [...containers.values()]
          .filter((entry) => entry.labels["dev.goppi.attempt"] === reservation.attempt_id)
          .map((entry) => entry.id)
          .join("\n")
      }
      if (key === "volume ls")
        return [...volumes.values()]
          .filter((entry) => entry.labels["dev.goppi.attempt"] === reservation.attempt_id)
          .map((entry) => entry.name)
          .join("\n")
      mutations.push(argv.join(" "))
      if (key === "container stop") {
        const state = containers.get(argv[2] ?? "")
        if (!state) throw new Error("missing container")
        containers.set(state.id, { ...state, running: restartAfterStop })
        if (retargetAfterStop) bindingValid = false
      } else if (key === "container rm") {
        if (restartBeforeRemove && argv[2] === id("1")) {
          restartBeforeRemove = false
          const state = containers.get(id("1"))
          if (state === undefined) throw new Error("fixture candidate missing")
          containers.set(id("1"), { ...state, running: true })
          throw new Error("container is running")
        }
        if (!removeDoesNothing) {
          containers.delete(argv[2] ?? "")
          if (reuseCandidateName && argv[2] === id("1"))
            containers.set(id("4"), {
              ...container(id("4"), "candidate-1", reservation.image_id, "candidate", false),
              labels: { ...labels("candidate"), "dev.goppi.attempt": "foreign" },
            })
        }
      } else if (key === "volume rm") {
        if (!volumeRemoveDoesNothing) volumes.delete(argv[2] ?? "")
      } else throw new Error(`unexpected command: ${argv.join(" ")}`)
      return ""
    },
    inspectContainer: async (_, reference) =>
      containers.get(reference) ??
      [...containers.values()].find((entry) => entry.name === reference) ??
      null,
    inspectVolume: async (_, name) => {
      volumeInspections += 1
      if (retargetBeforeVolumeRemove && volumeInspections === 3) bindingValid = false
      return volumes.get(name) ?? null
    },
  }
  return {
    containers,
    volumes,
    snapshot,
    mutations,
    port,
    setMalformedInventory: () => {
      malformedInventory = true
    },
    setUnavailableInventory: () => {
      unavailableInventory = true
    },
    retargetAfterReads: (count: number) => {
      retargetAfterReads = count
    },
    setRestartAfterStop: () => {
      restartAfterStop = true
    },
    setRemoveDoesNothing: () => {
      removeDoesNothing = true
    },
    setVolumeRemoveDoesNothing: () => {
      volumeRemoveDoesNothing = true
    },
    setRetargetAfterStop: () => {
      retargetAfterStop = true
    },
    setRetargetBeforeVolumeRemove: () => {
      retargetBeforeVolumeRemove = true
    },
    setReuseCandidateName: () => {
      reuseCandidateName = true
    },
    setRestartBeforeRemove: () => {
      restartBeforeRemove = true
    },
  }
}

function container(
  containerId: string,
  name: string,
  imageId: string,
  role: string,
  running: boolean,
): DockerContainerState {
  return {
    id: containerId,
    name,
    imageId,
    labels: labels(role),
    running,
    exitCode: 0,
    oomKilled: false,
    startError: false,
    startedAt: null,
    finishedAt: null,
    createdAt: null,
  }
}

describe("strict real-Docker Pi fixture cleanup with a fake daemon", () => {
  it("stops exact running roles, removes by ID without force, then removes the socket volume", async () => {
    const f = fake()
    await cleanupPiDockerAttemptStrict(attempt, f.port)
    expect(f.mutations).toEqual([
      `container stop ${id("1")}`,
      `container rm ${id("1")}`,
      `container stop ${id("2")}`,
      `container rm ${id("2")}`,
      `container rm ${id("3")}`,
      "volume rm socket-1",
    ])
    expect(f.containers.size).toBe(0)
    expect(f.volumes.size).toBe(0)
  })

  it("proves already absent resources without a mutation", async () => {
    const f = fake()
    f.containers.clear()
    f.volumes.clear()
    await cleanupPiDockerAttemptStrict(attempt, f.port)
    expect(f.mutations).toEqual([])
  })

  it.each(["name", "image", "managed", "attempt", "request", "owner", "project", "role"])(
    "rejects wrong container %s before any mutation",
    async (field) => {
      const f = fake()
      const original = f.containers.get(id("2"))
      if (original === undefined) throw new Error("fixture gateway missing")
      const key = `dev.goppi.${field === "request" ? "request-digest" : field === "owner" ? "owner-instance" : field === "project" ? "project-scope" : field}`
      f.containers.set(
        id("2"),
        field === "name"
          ? { ...original, name: "renamed-gateway" }
          : field === "image"
            ? { ...original, imageId: `sha256:${id("c")}` }
            : { ...original, labels: { ...original.labels, [key]: "wrong" } },
      )
      await expect(cleanupPiDockerAttemptStrict(attempt, f.port)).rejects.toThrow()
      expect(f.mutations).toEqual([])
    },
  )

  it("rejects a duplicate attempt-labelled role", async () => {
    const f = fake()
    f.containers.set(
      id("4"),
      container(id("4"), "renamed-gateway", reservation.gateway.image_id, "gateway", false),
    )
    await expect(cleanupPiDockerAttemptStrict(attempt, f.port)).rejects.toThrow()
    expect(f.mutations).toEqual([])
  })

  it("rejects a foreign reserved name excluded from the label inventory", async () => {
    const f = fake()
    const gateway = f.containers.get(id("2"))
    if (gateway === undefined) throw new Error("fixture gateway missing")
    f.containers.set(id("2"), {
      ...gateway,
      labels: { ...gateway.labels, "dev.goppi.attempt": "foreign" },
    })
    await expect(cleanupPiDockerAttemptStrict(attempt, f.port)).rejects.toThrow()
    expect(f.mutations).toEqual([])
  })

  it("rejects a foreign journaled ID excluded from the label inventory", async () => {
    const f = fake()
    const candidate = f.containers.get(id("1"))
    if (candidate === undefined) throw new Error("fixture candidate missing")
    f.containers.set(id("1"), {
      ...candidate,
      name: "renamed-foreign",
      labels: { ...candidate.labels, "dev.goppi.attempt": "foreign" },
    })
    await expect(cleanupPiDockerAttemptStrict(attempt, f.port)).rejects.toThrow()
    expect(f.mutations).toEqual([])
  })

  it.each(["driver", "name", "role", "managed", "attempt", "request", "owner", "project"])(
    "rejects wrong socket volume %s before any mutation",
    async (field) => {
      const f = fake()
      const volume = f.volumes.get("socket-1")
      if (volume === undefined) throw new Error("fixture volume missing")
      if (field === "driver") volume.driver = "remote"
      else if (field === "name") volume.name = "other"
      else {
        const key = `dev.goppi.${field === "request" ? "request-digest" : field === "owner" ? "owner-instance" : field === "project" ? "project-scope" : field}`
        volume.labels[key] = "wrong"
      }
      await expect(cleanupPiDockerAttemptStrict(attempt, f.port)).rejects.toThrow()
      expect(f.mutations).toEqual([])
    },
  )

  it("rejects malformed and unavailable inventories", async () => {
    for (const setup of ["malformed", "unavailable"] as const) {
      const f = fake()
      if (setup === "malformed") f.setMalformedInventory()
      else f.setUnavailableInventory()
      await expect(cleanupPiDockerAttemptStrict(attempt, f.port)).rejects.toThrow()
      expect(f.mutations).toEqual([])
    }
  })

  it("rejects a second attempt-labelled socket volume", async () => {
    const f = fake()
    f.volumes.set("other-socket", {
      name: "other-socket",
      driver: "local",
      labels: labels("socket"),
    })
    await expect(cleanupPiDockerAttemptStrict(attempt, f.port)).rejects.toThrow()
    expect(f.mutations).toEqual([])
  })

  it("rejects an extra socket volume label", async () => {
    const f = fake()
    const volume = f.volumes.get("socket-1")
    if (volume === undefined) throw new Error("fixture volume missing")
    volume.labels["unexpected"] = "value"
    await expect(cleanupPiDockerAttemptStrict(attempt, f.port)).rejects.toThrow()
    expect(f.mutations).toEqual([])
  })

  it("rejects a foreign reserved socket volume excluded from label inventory", async () => {
    const f = fake()
    const volume = f.volumes.get("socket-1")
    if (volume === undefined) throw new Error("fixture volume missing")
    volume.labels["dev.goppi.attempt"] = "foreign"
    await expect(cleanupPiDockerAttemptStrict(attempt, f.port)).rejects.toThrow()
    expect(f.mutations).toEqual([])
  })

  it("rejects malformed or unavailable volume inspection before mutation", async () => {
    for (const problem of ["malformed", "unavailable"] as const) {
      const f = fake()
      const port = {
        ...f.port,
        inspectVolume: async () => {
          if (problem === "unavailable") throw new Error("daemon unavailable")
          return { name: "socket-1", driver: "local", labels: {} }
        },
      }
      await expect(cleanupPiDockerAttemptStrict(attempt, port)).rejects.toThrow()
      expect(f.mutations).toEqual([])
    }
  })

  it("fails closed on daemon retarget before mutation", async () => {
    const f = fake()
    f.retargetAfterReads(1)
    await expect(cleanupPiDockerAttemptStrict(attempt, f.port)).rejects.toThrow()
    expect(f.mutations).toEqual([])
  })

  it("rejects a daemon retarget after stop before removal", async () => {
    const f = fake()
    f.setRetargetAfterStop()
    await expect(cleanupPiDockerAttemptStrict(attempt, f.port)).rejects.toThrow("BINDING_MISMATCH")
    expect(f.mutations).toEqual([`container stop ${id("1")}`])
  })

  it("rejects a daemon retarget immediately before socket volume removal", async () => {
    const f = fake()
    f.setRetargetBeforeVolumeRemove()
    await expect(cleanupPiDockerAttemptStrict(attempt, f.port)).rejects.toThrow("BINDING_MISMATCH")
    expect(f.mutations.at(-1)).toBe(`container rm ${id("3")}`)
    expect(f.volumes.has("socket-1")).toBe(true)
  })

  it("rejects a restarted container after stop", async () => {
    const f = fake()
    f.setRestartAfterStop()
    await expect(cleanupPiDockerAttemptStrict(attempt, f.port)).rejects.toThrow("RESTARTED")
    expect(f.mutations).toEqual(Array(3).fill(`container stop ${id("1")}`))
  })

  it("revalidates exact identity and stops again when start wins before nonforce removal", async () => {
    const f = fake()
    f.setRestartBeforeRemove()
    await cleanupPiDockerAttemptStrict(attempt, f.port)
    expect(f.mutations.slice(0, 4)).toEqual([
      `container stop ${id("1")}`,
      `container rm ${id("1")}`,
      `container stop ${id("1")}`,
      `container rm ${id("1")}`,
    ])
    expect(f.mutations.some((command) => command.includes("--force"))).toBe(false)
  })

  it("rejects a successful remove response without observed absence", async () => {
    const f = fake()
    f.setRemoveDoesNothing()
    await expect(cleanupPiDockerAttemptStrict(attempt, f.port)).rejects.toThrow("UNPROVEN")
    expect(f.mutations).toEqual([`container stop ${id("1")}`, `container rm ${id("1")}`])
  })

  it("rejects reserved-name reuse immediately after ID removal", async () => {
    const f = fake()
    f.setReuseCandidateName()
    await expect(cleanupPiDockerAttemptStrict(attempt, f.port)).rejects.toThrow("UNPROVEN")
    expect(f.mutations).toEqual([`container stop ${id("1")}`, `container rm ${id("1")}`])
    expect(f.containers.has(id("4"))).toBe(true)
  })

  it("keeps the volume when its remove succeeds without proving absence", async () => {
    const f = fake()
    f.setVolumeRemoveDoesNothing()
    await expect(cleanupPiDockerAttemptStrict(attempt, f.port)).rejects.toThrow(
      "VOLUME_REMOVE_UNPROVEN",
    )
    expect(f.mutations.at(-1)).toBe("volume rm socket-1")
    expect(f.volumes.has("socket-1")).toBe(true)
  })

  it("never mutates without a verified reservation or binding", async () => {
    const f = fake()
    const absent = { ...f.port, readSnapshot: async () => null }
    await expect(cleanupPiDockerAttemptStrict(attempt, absent)).rejects.toThrow(
      "RESERVATION_MISSING",
    )
    const unbound = {
      ...f.port,
      readSnapshot: async () => ({ ...f.snapshot, daemonBinding: null }),
    }
    await expect(cleanupPiDockerAttemptStrict(attempt, unbound)).rejects.toThrow("BINDING_MISSING")
    const unreadable = {
      ...f.port,
      readSnapshot: async () => {
        throw new Error("unreadable snapshot")
      },
    }
    await expect(cleanupPiDockerAttemptStrict(attempt, unreadable)).rejects.toThrow("unreadable")
    expect(f.mutations).toEqual([])
  })

  it("cleans one exact historical workload with a stored daemon binding", async () => {
    const f = fake()
    f.containers.clear()
    f.volumes.clear()
    const workload = container(id("1"), "candidate-1", reservation.image_id, "workload", true)
    const historicalLabels = { ...workload.labels }
    delete historicalLabels["dev.goppi.role"]
    f.containers.set(workload.id, { ...workload, labels: historicalLabels })
    const oldReservation = {
      ...reservation,
      schema: "goppi.docker_attempt_reservation.v3",
    } as unknown as DockerReservationV3
    const oldSnapshot = { ...f.snapshot, reservation: oldReservation } as DockerAttemptSnapshot
    await cleanupPiDockerAttemptStrict(attempt, {
      ...f.port,
      readSnapshot: async () => oldSnapshot,
    })
    expect(f.mutations).toEqual([`container stop ${id("1")}`, `container rm ${id("1")}`])
  })

  it("requires exactly one preregistered exact attached lease owner", async () => {
    const f = fake()
    const deadline = piRunDeadline(30_000)
    await expect(resolvePiAttachedLeaseAttempt([], id("1"), deadline, f.port)).rejects.toThrow(
      "MAPPING_UNPROVEN",
    )
    await expect(
      resolvePiAttachedLeaseAttempt(
        [attempt, { ...attempt, projectRoot: "/other" }],
        id("1"),
        deadline,
        f.port,
      ),
    ).rejects.toThrow("MAPPING_UNPROVEN")
    await expect(resolvePiAttachedLeaseAttempt([attempt], id("1"), deadline, f.port)).resolves.toBe(
      attempt,
    )
    expect(f.mutations).toEqual([])
  })

  it("maps an attached lease whose container is already removed by its journaled ID only", async () => {
    const f = fake()
    const deadline = piRunDeadline(30_000)
    f.containers.clear()
    await expect(resolvePiAttachedLeaseAttempt([attempt], id("1"), deadline, f.port)).resolves.toBe(
      attempt,
    )
    await expect(
      resolvePiAttachedLeaseAttempt([attempt], id("9"), deadline, f.port),
    ).rejects.toThrow("MAPPING_UNPROVEN")
    expect(f.mutations).toEqual([])
  })

  it.each(["container", "volume"] as const)(
    "retains the root for an unknown project %s",
    async (kind) => {
      const f = fake()
      const port: PiCleanupPort = {
        ...f.port,
        run: async (_executable, argv) => (argv[0] === kind ? "unknown-resource\n" : ""),
      }
      await expect(
        assertPiProjectScopeAbsent(
          reservation.project_scope_id,
          attempt.executable ?? "",
          binding,
          piRunDeadline(30_000),
          port,
        ),
      ).rejects.toThrow("PROJECT_RESOURCE_REMAINS")
      expect(f.mutations).toEqual([])
    },
  )

  it("keeps four sequential raw Docker calls inside one monotonic cleanup deadline", async () => {
    const f = fake()
    f.containers.clear()
    f.volumes.clear()
    let now = 0
    const deadline = piRunDeadline(25_000, () => now)
    const observed: number[] = []
    const port: PiCleanupPort = {
      ...f.port,
      confirm: async (timeoutMs) => {
        if (timeoutMs === undefined) throw new Error("missing timeout")
        observed.push(timeoutMs)
        return true
      },
      run: async (executable, argv, timeoutMs) => {
        if (timeoutMs === undefined) throw new Error("missing timeout")
        observed.push(timeoutMs)
        now += DOCKER_DAEMON_SESSION_CALL_FACTOR * timeoutMs
        return f.port.run(executable, argv, timeoutMs)
      },
    }
    await expect(cleanupPiDockerAttemptStrict(attempt, port, deadline)).rejects.toThrow(
      "QUIESCENCE_UNPROVEN",
    )
    expect(observed[0]).toBe(4_000)
    expect(now).toBeLessThanOrEqual(20_000)
    expect(f.mutations).toEqual([])
    expect(piRunSessionCallTimeout(piRunDeadline(1_000_000, () => 0))).toBe(60_000)
  })
})
