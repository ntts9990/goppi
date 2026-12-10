import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"
import {
  createLocalRunInventoryPresenceMarker,
  deriveLocalRunInventoryPresencePaths,
  readLocalRunInventoryPresenceMarker,
} from "../../../src/application/live-execution/inventory-presence.js"
import {
  createLocalRunReservation,
  loadLocalRunReservation,
  reserveLocalRun,
} from "../../../src/application/live-execution/run-store.js"
import { executeReadQuery } from "../../../src/application/run-query.js"
import * as projectArtifacts from "../../../src/project/artifacts.js"
import { ensurePrivateProjectDirectory } from "../../../src/project/artifacts.js"
import * as immutableArtifacts from "../../../src/project/immutable-artifacts.js"
import { writeImmutableProjectJson } from "../../../src/project/immutable-artifacts.js"
import * as privateFilesystem from "../../../src/project/private-filesystem.js"

const RUN_ID = `sha256:${"a".repeat(64)}`
const KEY = Buffer.alloc(32, 7)
const directories = ["observations", "transportWaits", "resumeReplays"] as const
const roots: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("v3 inventory initialization at the alias owner", () => {
  it("publishes all three empty directories and the marker before reporting created", async () => {
    const root = await projectRoot()
    const reserved = reservation("first")
    const paths = deriveLocalRunInventoryPresencePaths(reserved)

    await expect(reserveLocalRun(root, reserved, KEY, null)).resolves.toEqual({
      reservation: reserved,
      publication: "created",
    })
    expect(await loadLocalRunReservation(root, reserved.alias)).toEqual(reserved)
    expect(await readLocalRunInventoryPresenceMarker(root, reserved, KEY)).toEqual(
      createLocalRunInventoryPresenceMarker(reserved, KEY, null),
    )
    for (const directory of directories)
      expect(await readdir(join(root, paths[directory]))).toEqual([])
    expect(
      (await executeReadQuery(root, { action: "get_run", run_alias: reserved.alias })).data,
    ).toMatchObject({
      assessment_status: "indeterminate",
      reason_codes: ["activity_unknown", "inventory_coverage_unavailable", "run_unfinished"],
      next_actions: [],
    })
  })

  it.each([undefined, Buffer.alloc(31), Buffer.alloc(33)])(
    "rejects a missing or malformed key before publishing the alias: %s",
    async (key) => {
      const root = await projectRoot()
      const reserved = reservation("invalid-key")

      await expect(
        reserveLocalRun(root, reserved, key as unknown as Uint8Array, null),
      ).rejects.toThrow("LOCAL_RUN_INVENTORY_PRESENCE_INVALID")
      await expect(
        readFile(join(root, `.goppi/runs/by-alias/${reserved.alias}.json`)),
      ).rejects.toMatchObject({ code: "ENOENT" })
    },
  )

  it.each([0, 1, 2, 3, 4])(
    "returns existing without repairing an interrupted alias owner after prefix %i",
    async (prefix) => {
      const root = await projectRoot()
      const reserved = reservation("interrupted")
      const paths = deriveLocalRunInventoryPresencePaths(reserved)
      await writeImmutableProjectJson(root, `.goppi/runs/by-alias/${reserved.alias}.json`, reserved)
      for (const directory of directories.slice(0, prefix))
        await ensurePrivateProjectDirectory(root, paths[directory])
      if (prefix === 4) {
        await writeImmutableProjectJson(
          root,
          paths.marker,
          createLocalRunInventoryPresenceMarker(reserved, KEY, null),
        )
      }

      await expect(reserveLocalRun(root, reserved, KEY, null)).resolves.toMatchObject({
        publication: "existing",
      })
      for (const [index, directory] of directories.entries()) {
        if (index < prefix) expect(await readdir(join(root, paths[directory]))).toEqual([])
        else
          await expect(readdir(join(root, paths[directory]))).rejects.toMatchObject({
            code: "ENOENT",
          })
      }
      if (prefix === 4) {
        expect(await readLocalRunInventoryPresenceMarker(root, reserved, KEY)).toMatchObject({
          reservation_digest: reserved.content_digest,
        })
      } else
        await expect(readFile(join(root, paths.marker))).rejects.toMatchObject({ code: "ENOENT" })
    },
  )

  it("does no inventory reads or writes for an existing alias", async () => {
    const root = await projectRoot()
    const reserved = reservation("existing-trap")
    const paths = deriveLocalRunInventoryPresencePaths(reserved)
    await writeImmutableProjectJson(root, `.goppi/runs/by-alias/${reserved.alias}.json`, reserved)
    await ensurePrivateProjectDirectory(root, dirname(paths.marker))
    await writeFile(join(root, paths.marker), "{", { mode: 0o600 })
    const reserveRoot = vi.spyOn(projectArtifacts, "reserveRunDirectoryClaim")
    const resolveInventory = vi.spyOn(
      projectArtifacts,
      "resolveOptionalProjectDirectoryWithIdentity",
    )
    // Every marker read, whichever inventory function makes it, goes through the project reader;
    // a spy on the exported marker reader would miss the calls made inside its own module.
    const readProject = vi.spyOn(projectArtifacts, "readProjectFile")

    await expect(reserveLocalRun(root, reserved, KEY, null)).resolves.toMatchObject({
      publication: "existing",
    })
    expect(reserveRoot).not.toHaveBeenCalled()
    expect(resolveInventory).not.toHaveBeenCalled()
    expect(readProject.mock.calls.filter(([, input]) => input === paths.marker)).toEqual([])
    expect(await readFile(join(root, paths.marker), "utf8")).toBe("{")
    for (const directory of directories)
      await expect(readdir(join(root, paths[directory]))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("allows only one created owner when identical callers race", async () => {
    const root = await projectRoot()
    const reserved = reservation("same-alias")
    const outcomes = await Promise.all([
      reserveLocalRun(root, reserved, KEY, null),
      reserveLocalRun(root, reserved, KEY, null),
    ])
    expect(outcomes.map((item) => item.publication).sort()).toEqual(["created", "existing"])
    expect(await readLocalRunInventoryPresenceMarker(root, reserved, KEY)).toMatchObject({
      reservation_digest: reserved.content_digest,
    })
  })

  it("leaves an alias without a run root when publication stops before initialization", async () => {
    const root = await projectRoot()
    const reserved = reservation("after-alias")
    const runRoot = dirname(deriveLocalRunInventoryPresencePaths(reserved).marker)
    const aliasPath = `.goppi/runs/by-alias/${reserved.alias}.json`
    const original = immutableArtifacts.writeImmutableProjectJson
    vi.spyOn(immutableArtifacts, "writeImmutableProjectJson").mockImplementation(
      async (...args) => {
        const outcome = await original(...args)
        if (args[1] === aliasPath) throw new Error("fault after alias publication")
        return outcome
      },
    )

    await expect(reserveLocalRun(root, reserved, KEY, null)).rejects.toThrow(
      "fault after alias publication",
    )
    vi.restoreAllMocks()
    expect(await loadLocalRunReservation(root, reserved.alias)).toEqual(reserved)
    await expect(readdir(join(root, runRoot))).rejects.toMatchObject({ code: "ENOENT" })
    await expect(reserveLocalRun(root, reserved, KEY, null)).resolves.toMatchObject({
      publication: "existing",
    })
  })

  it("does not recreate a runs parent deleted immediately after alias publication", async () => {
    const root = await projectRoot()
    const reserved = reservation("parent-deleted")
    const aliasPath = `.goppi/runs/by-alias/${reserved.alias}.json`
    const original = immutableArtifacts.writeImmutableProjectJson
    vi.spyOn(immutableArtifacts, "writeImmutableProjectJson").mockImplementation(
      async (...args) => {
        const outcome = await original(...args)
        if (args[1] === aliasPath) await rm(join(root, ".goppi/runs"), { recursive: true })
        return outcome
      },
    )

    await expect(reserveLocalRun(root, reserved, KEY, null)).rejects.toThrow(
      "LOCAL_RUN_INVENTORY_PRESENCE_INVALID",
    )
    await expect(readdir(join(root, ".goppi/runs"))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("does not recreate the runs parent if it disappears after alias identity capture", async () => {
    const root = await projectRoot()
    const reserved = reservation("parent-lost-before-root")
    const original = projectArtifacts.reserveRunDirectoryClaim
    vi.spyOn(projectArtifacts, "reserveRunDirectoryClaim").mockImplementation(async (...args) => {
      await rm(join(root, ".goppi/runs"), { recursive: true })
      return original(...args)
    })

    await expect(reserveLocalRun(root, reserved, KEY, null)).rejects.toThrow(
      "LOCAL_RUN_INVENTORY_PRESENCE_INVALID",
    )
    await expect(readdir(join(root, ".goppi/runs"))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("keeps an empty run root after a fault immediately after its exclusive claim", async () => {
    const root = await projectRoot()
    const reserved = reservation("after-root")
    const runRoot = dirname(deriveLocalRunInventoryPresencePaths(reserved).marker)
    const original = projectArtifacts.reserveRunDirectoryClaim
    vi.spyOn(projectArtifacts, "reserveRunDirectoryClaim").mockImplementation(async (...args) => {
      const created = await original(...args)
      throw new Error(`fault after creating ${created}`)
    })

    await expect(reserveLocalRun(root, reserved, KEY, null)).rejects.toThrow("fault after creating")
    expect(await loadLocalRunReservation(root, reserved.alias)).toEqual(reserved)
    expect(await readdir(join(root, runRoot))).toEqual([])
    vi.restoreAllMocks()
    await expect(reserveLocalRun(root, reserved, KEY, null)).resolves.toMatchObject({
      publication: "existing",
    })
  })

  it("rejects an empty run root substituted during the claim's parent sync", async () => {
    const root = await projectRoot()
    const reserved = reservation("swapped-root")
    const runRoot = dirname(deriveLocalRunInventoryPresencePaths(reserved).marker)
    const original = privateFilesystem.syncDirectory
    let swapped = false
    vi.spyOn(privateFilesystem, "syncDirectory").mockImplementation(async (path) => {
      await original(path)
      if (!swapped && path.endsWith("/.goppi/runs")) {
        try {
          await lstat(join(root, runRoot))
        } catch (cause) {
          if ((cause as NodeJS.ErrnoException).code === "ENOENT") return
          throw cause
        }
        swapped = true
        await rename(join(root, runRoot), join(root, `${runRoot}.old`))
        await mkdir(join(root, runRoot), { mode: 0o700 })
      }
    })

    await expect(reserveLocalRun(root, reserved, KEY, null)).rejects.toThrow(
      "LOCAL_RUN_INVENTORY_OWNERSHIP_CONFLICT",
    )
    expect(swapped).toBe(true)
    await expect(readFile(join(root, runRoot, "inventory-presence.json"))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it.each([1, 2, 3])("keeps the created prefix after leaf %i fails", async (failAfter) => {
    const root = await projectRoot()
    const reserved = reservation(`after-leaf-${failAfter}`)
    const paths = deriveLocalRunInventoryPresencePaths(reserved)
    const original = privateFilesystem.syncDirectory
    let syncedLeaves = 0
    vi.spyOn(privateFilesystem, "syncDirectory").mockImplementation(async (path) => {
      await original(path)
      if (path.endsWith(`/runs/${reserved.run_id.slice(7)}`) && ++syncedLeaves === failAfter)
        throw new Error(`fault after leaf ${failAfter}`)
    })

    await expect(reserveLocalRun(root, reserved, KEY, null)).rejects.toThrow(
      `fault after leaf ${failAfter}`,
    )
    expect(await loadLocalRunReservation(root, reserved.alias)).toEqual(reserved)
    for (const [index, directory] of directories.entries()) {
      if (index < failAfter) expect(await readdir(join(root, paths[directory]))).toEqual([])
      else
        await expect(readdir(join(root, paths[directory]))).rejects.toMatchObject({
          code: "ENOENT",
        })
    }
    await expect(readFile(join(root, paths.marker))).rejects.toMatchObject({ code: "ENOENT" })
    vi.restoreAllMocks()
    await expect(reserveLocalRun(root, reserved, KEY, null)).resolves.toMatchObject({
      publication: "existing",
    })
  })

  it("preserves an operational fsync failure instead of calling it ownership conflict", async () => {
    const root = await projectRoot()
    const reserved = reservation("disk-failure")
    const paths = deriveLocalRunInventoryPresencePaths(reserved)
    const original = privateFilesystem.syncDirectory
    vi.spyOn(privateFilesystem, "syncDirectory").mockImplementation(async (path) => {
      if (path.endsWith(`/runs/${reserved.run_id.slice(7)}`))
        throw Object.assign(new Error("disk full"), { code: "ENOSPC" })
      await original(path)
    })

    await expect(reserveLocalRun(root, reserved, KEY, null)).rejects.toMatchObject({
      code: "ENOSPC",
    })
    await expect(readFile(join(root, paths.marker))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("does not publish a marker if an inventory receives a record before the empty check", async () => {
    const root = await projectRoot()
    const reserved = reservation("contaminated-before-marker")
    const paths = deriveLocalRunInventoryPresencePaths(reserved)
    const original = privateFilesystem.syncDirectory
    let injected = false
    vi.spyOn(privateFilesystem, "syncDirectory").mockImplementation(async (path) => {
      await original(path)
      if (!injected && path.endsWith(`/runs/${reserved.run_id.slice(7)}`)) {
        injected = true
        await writeFile(join(root, paths.observations, "record.json"), "{}", { mode: 0o600 })
      }
    })

    await expect(reserveLocalRun(root, reserved, KEY, null)).rejects.toThrow(
      "LOCAL_RUN_INVENTORY_OWNERSHIP_CONFLICT",
    )
    await expect(readFile(join(root, paths.marker))).rejects.toMatchObject({ code: "ENOENT" })
    expect(await readdir(join(root, paths.observations))).toEqual(["record.json"])
  })

  it("rejects a replaced empty inventory leaf instead of adopting its inode", async () => {
    const root = await projectRoot()
    const reserved = reservation("swapped-leaf")
    const paths = deriveLocalRunInventoryPresencePaths(reserved)
    const original = privateFilesystem.syncDirectory
    let replaced = false
    vi.spyOn(privateFilesystem, "syncDirectory").mockImplementation(async (path) => {
      await original(path)
      if (!replaced && path.endsWith(`/runs/${reserved.run_id.slice(7)}`)) {
        replaced = true
        await rename(join(root, paths.observations), join(root, `${paths.observations}.old`))
        await mkdir(join(root, paths.observations), { mode: 0o700 })
      }
    })

    await expect(reserveLocalRun(root, reserved, KEY, null)).rejects.toThrow(
      "LOCAL_RUN_INVENTORY_OWNERSHIP_CONFLICT",
    )
    await expect(readFile(join(root, paths.marker))).rejects.toMatchObject({ code: "ENOENT" })
    expect(await readdir(join(root, paths.observations))).toEqual([])
  })

  it("keeps a published marker after an interrupted publication callback", async () => {
    const root = await projectRoot()
    const reserved = reservation("after-marker")
    const markerPath = deriveLocalRunInventoryPresencePaths(reserved).marker
    const original = immutableArtifacts.writeImmutableProjectJson
    vi.spyOn(immutableArtifacts, "writeImmutableProjectJson").mockImplementation(
      async (...args) => {
        const outcome = await original(...args)
        if (args[1] === markerPath) throw new Error("fault after marker publication")
        return outcome
      },
    )

    await expect(reserveLocalRun(root, reserved, KEY, null)).rejects.toThrow(
      "fault after marker publication",
    )
    vi.restoreAllMocks()
    expect(await readLocalRunInventoryPresenceMarker(root, reserved, KEY)).toMatchObject({
      reservation_digest: reserved.content_digest,
    })
    await expect(reserveLocalRun(root, reserved, KEY, null)).resolves.toMatchObject({
      publication: "existing",
    })
  })

  it("treats identical existing marker publication as an ownership loss", async () => {
    const root = await projectRoot()
    const reserved = reservation("identical-marker-race")
    const markerPath = deriveLocalRunInventoryPresencePaths(reserved).marker
    const original = immutableArtifacts.writeImmutableProjectJson
    vi.spyOn(immutableArtifacts, "writeImmutableProjectJson").mockImplementation(
      async (...args) => {
        if (args[1] === markerPath) {
          await original(...args)
          return original(...args)
        }
        return original(...args)
      },
    )

    await expect(reserveLocalRun(root, reserved, KEY, null)).rejects.toThrow(
      "LOCAL_RUN_INVENTORY_OWNERSHIP_CONFLICT",
    )
    vi.restoreAllMocks()
    expect(await readLocalRunInventoryPresenceMarker(root, reserved, KEY)).toMatchObject({
      reservation_digest: reserved.content_digest,
    })
  })

  it("does not misclassify a record added after marker publication as an ownership conflict", async () => {
    const root = await projectRoot()
    const reserved = reservation("record-after-marker")
    const paths = deriveLocalRunInventoryPresencePaths(reserved)
    const original = immutableArtifacts.writeImmutableProjectJson
    vi.spyOn(immutableArtifacts, "writeImmutableProjectJson").mockImplementation(
      async (...args) => {
        const outcome = await original(...args)
        if (args[1] === paths.marker)
          await writeFile(join(root, paths.observations, "record.json"), "{}", { mode: 0o600 })
        return outcome
      },
    )

    await expect(reserveLocalRun(root, reserved, KEY, null)).resolves.toMatchObject({
      publication: "created",
    })
    expect(await readdir(join(root, paths.observations))).toEqual(["record.json"])
  })

  it("rejects an identical-byte alias replacement between identity and content reads", async () => {
    const root = await projectRoot()
    const reserved = reservation("alias-swapped-after-marker")
    const markerPath = deriveLocalRunInventoryPresencePaths(reserved).marker
    const aliasPath = join(root, `.goppi/runs/by-alias/${reserved.alias}.json`)
    const originalWrite = immutableArtifacts.writeImmutableProjectJson
    const originalCompare = projectArtifacts.projectFileContentEquals
    let markerPublished = false
    let swapped = false
    vi.spyOn(immutableArtifacts, "writeImmutableProjectJson").mockImplementation(
      async (...args) => {
        const outcome = await originalWrite(...args)
        if (args[1] === markerPath) markerPublished = true
        return outcome
      },
    )
    vi.spyOn(projectArtifacts, "projectFileContentEquals").mockImplementation(async (...args) => {
      if (markerPublished && !swapped) {
        swapped = true
        const bytes = await readFile(aliasPath)
        await rename(aliasPath, `${aliasPath}.old`)
        await writeFile(aliasPath, bytes, { mode: 0o600 })
      }
      return originalCompare(...args)
    })

    await expect(reserveLocalRun(root, reserved, KEY, null)).rejects.toThrow(
      "LOCAL_RUN_INVENTORY_PRESENCE_INVALID",
    )
    expect(swapped).toBe(true)
    expect(await readLocalRunInventoryPresenceMarker(root, reserved, KEY)).toMatchObject({
      reservation_digest: reserved.content_digest,
    })
  })

  it("keeps a corrupt marker and occupied alias when readback fails", async () => {
    const root = await projectRoot()
    const reserved = reservation("readback-fault")
    const markerPath = deriveLocalRunInventoryPresencePaths(reserved).marker
    const original = immutableArtifacts.writeImmutableProjectJson
    vi.spyOn(immutableArtifacts, "writeImmutableProjectJson").mockImplementation(
      async (...args) => {
        const outcome = await original(...args)
        if (args[1] === markerPath) await writeFile(join(root, markerPath), "{", { mode: 0o600 })
        return outcome
      },
    )

    await expect(reserveLocalRun(root, reserved, KEY, null)).rejects.toThrow(
      "LOCAL_RUN_INVENTORY_PRESENCE_INVALID",
    )
    vi.restoreAllMocks()
    expect(await readFile(join(root, markerPath), "utf8")).toBe("{")
    await expect(reserveLocalRun(root, reserved, KEY, null)).resolves.toMatchObject({
      publication: "existing",
    })
    expect(await readFile(join(root, markerPath), "utf8")).toBe("{")
  })

  it("reports missing inventory after marker publication as invalid presence", async () => {
    const root = await projectRoot()
    const reserved = reservation("lost-after-marker")
    const paths = deriveLocalRunInventoryPresencePaths(reserved)
    const original = immutableArtifacts.writeImmutableProjectJson
    vi.spyOn(immutableArtifacts, "writeImmutableProjectJson").mockImplementation(
      async (...args) => {
        const outcome = await original(...args)
        if (args[1] === paths.marker) await rm(join(root, paths.resumeReplays), { recursive: true })
        return outcome
      },
    )

    await expect(reserveLocalRun(root, reserved, KEY, null)).rejects.toThrow(
      "LOCAL_RUN_INVENTORY_PRESENCE_INVALID",
    )
    expect(await readLocalRunInventoryPresenceMarker(root, reserved, KEY)).toMatchObject({
      reservation_digest: reserved.content_digest,
    })
    vi.restoreAllMocks()
    await expect(reserveLocalRun(root, reserved, KEY, null)).resolves.toMatchObject({
      publication: "existing",
    })
    await expect(readdir(join(root, paths.resumeReplays))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("leaves the losing alias reserved but cannot adopt another alias's run inventory", async () => {
    const root = await projectRoot()
    const winner = reservation("winner")
    const loser = reservation("loser")
    await reserveLocalRun(root, winner, KEY, null)

    await expect(reserveLocalRun(root, loser, KEY, null)).rejects.toThrow(
      "LOCAL_RUN_INVENTORY_OWNERSHIP_CONFLICT",
    )
    expect(await loadLocalRunReservation(root, loser.alias)).toEqual(loser)
    expect(await readLocalRunInventoryPresenceMarker(root, winner, KEY)).toMatchObject({
      reservation_digest: winner.content_digest,
    })
  })

  it("has one marker owner when different aliases race for the same run id", async () => {
    const root = await projectRoot()
    const left = reservation("left")
    const right = reservation("right")
    const outcomes = await Promise.allSettled([
      reserveLocalRun(root, left, KEY, null),
      reserveLocalRun(root, right, KEY, null),
    ])
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1)
    expect(outcomes.filter((outcome) => outcome.status === "rejected")).toHaveLength(1)
    const winner = outcomes[0]?.status === "fulfilled" ? left : right
    expect(await readLocalRunInventoryPresenceMarker(root, winner, KEY)).toMatchObject({
      reservation_digest: winner.content_digest,
    })
    expect(await loadLocalRunReservation(root, left.alias)).toEqual(left)
    expect(await loadLocalRunReservation(root, right.alias)).toEqual(right)
  })

  it("does not leave a losing backend's observation directory", async () => {
    const root = await projectRoot()
    const native = reservation("native", "native")
    const docker = reservation("docker", "docker")
    const outcomes = await Promise.allSettled([
      reserveLocalRun(root, native, KEY, null),
      reserveLocalRun(root, docker, KEY, null),
    ])
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1)
    const winner = outcomes[0]?.status === "fulfilled" ? native : docker
    const runRoot = dirname(deriveLocalRunInventoryPresencePaths(winner).marker)
    expect((await readdir(join(root, runRoot))).sort()).toEqual(
      [
        `${winner.backend}-observations`,
        "transport-waits",
        "resume-replays",
        "inventory-presence.json",
      ].sort(),
    )
  })

  it("does not adopt an identical marker that predates alias publication", async () => {
    const root = await projectRoot()
    const reserved = reservation("preexisting-marker")
    const paths = deriveLocalRunInventoryPresencePaths(reserved)
    for (const directory of directories) await ensurePrivateProjectDirectory(root, paths[directory])
    await writeImmutableProjectJson(
      root,
      paths.marker,
      createLocalRunInventoryPresenceMarker(reserved, KEY, null),
    )

    await expect(reserveLocalRun(root, reserved, KEY, null)).rejects.toThrow(
      "LOCAL_RUN_INVENTORY_OWNERSHIP_CONFLICT",
    )
  })

  it("refuses even an empty preexisting run root instead of adopting unknown ownership", async () => {
    const root = await projectRoot()
    const reserved = reservation("empty-root")
    const paths = deriveLocalRunInventoryPresencePaths(reserved)
    await ensurePrivateProjectDirectory(root, dirname(paths.marker))

    await expect(reserveLocalRun(root, reserved, KEY, null)).rejects.toThrow(
      "LOCAL_RUN_INVENTORY_OWNERSHIP_CONFLICT",
    )
    expect(await loadLocalRunReservation(root, reserved.alias)).toEqual(reserved)
    expect(await readdir(join(root, dirname(paths.marker)))).toEqual([])
  })

  it("reports a preexisting run-root symlink as an ownership conflict", async () => {
    const root = await projectRoot()
    const reserved = reservation("linked-root")
    const runRoot = dirname(deriveLocalRunInventoryPresencePaths(reserved).marker)
    await ensurePrivateProjectDirectory(root, ".goppi/runs")
    await symlink(await projectRoot(), join(root, runRoot))

    await expect(reserveLocalRun(root, reserved, KEY, null)).rejects.toThrow(
      "LOCAL_RUN_INVENTORY_OWNERSHIP_CONFLICT",
    )
    expect(await loadLocalRunReservation(root, reserved.alias)).toEqual(reserved)
  })

  it.each(["nonempty", "wrong_mode", "symlink", "file"] as const)(
    "does not adopt a preexisting %s inventory directory",
    async (kind) => {
      const root = await projectRoot()
      const reserved = reservation(`preexisting-${kind}`)
      const path = deriveLocalRunInventoryPresencePaths(reserved).observations
      if (kind === "symlink" || kind === "file") {
        await ensurePrivateProjectDirectory(root, dirname(path))
        if (kind === "symlink") await symlink(await projectRoot(), join(root, path))
        else await writeFile(join(root, path), "{}", { mode: 0o600 })
      } else {
        await ensurePrivateProjectDirectory(root, path)
        if (kind === "nonempty")
          await writeFile(join(root, path, "record.json"), "{}", { mode: 0o600 })
        else await chmod(join(root, path), 0o755)
      }

      await expect(reserveLocalRun(root, reserved, KEY, null)).rejects.toThrow(
        "LOCAL_RUN_INVENTORY_OWNERSHIP_CONFLICT",
      )
      expect(await loadLocalRunReservation(root, reserved.alias)).toEqual(reserved)
    },
  )
})

async function projectRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "goppi-v3-initialize-"))
  roots.push(root)
  return root
}

function reservation(alias: string, backend: "native" | "docker" = "native") {
  const reserved = createLocalRunReservation({
    schema: "goppi.local_run_reservation.v3",
    backend,
    alias,
    plan_digest: RUN_ID,
    execution_identity_digest: RUN_ID,
    run_id: RUN_ID,
    workspace_namespace: "b".repeat(64),
    baseline_snapshot_digest: RUN_ID,
    candidate_snapshot_digest: RUN_ID,
    result_contract: { schema: "goppi.local_run_result.v4", holdout_exposure: "prohibited" },
  })
  if (reserved.schema !== "goppi.local_run_reservation.v3")
    throw new Error("expected v3 reservation")
  return reserved
}
