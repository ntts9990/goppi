import { type ChildProcess, spawn } from "node:child_process"
import { chmod, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"

import {
  assertLocalRunUnclaimed,
  claimLocalRun,
  LOCAL_RUN_CLAIM_GENERATIONS,
} from "../../../src/application/live-execution/run-claim.js"
import * as projectArtifacts from "../../../src/project/artifacts.js"
import { ProjectError } from "../../../src/project/errors.js"
import * as immutableArtifacts from "../../../src/project/immutable-artifacts.js"
import { enrollProjectDataIdentity } from "../../../src/project/project-identity-store.js"
import { activateWorkspaceAuthority } from "../../../src/project/workspace-authority-store.js"
import { PROCESS_HOST } from "../../../src/runtime/docker-store.js"
import {
  claimDirectory,
  claimRecords,
  exitedPid,
  claimRecordName as name,
  writeClaimFile,
  writeClaimRecord,
  writeReleaseRecord,
} from "./run-claim-fixtures.js"

const roots = new Set<string>()
const children = new Set<ChildProcess>()
afterEach(async () => {
  vi.restoreAllMocks()
  for (const child of children) child.kill("SIGKILL")
  children.clear()
  for (const root of roots) await rm(root, { recursive: true, force: true })
  roots.clear()
})

async function project(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "run-claim-"))
  roots.add(root)
  await mkdir(join(root, ".goppi"), { mode: 0o700 })
  return root
}

/** A process that keeps running until the test ends it. */
function runningProcess(): ChildProcess {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" })
  children.add(child)
  return child
}

describe("run alias execution claim", () => {
  it("claims generation 0 and the generation after a released one", async () => {
    const root = await project()
    await (await claimLocalRun(root, "run-a")).release()
    const second = await claimLocalRun(root, "run-a")
    const record = JSON.parse(
      await readFile(join(claimDirectory(root, "run-a"), name(1, "claimed")), "utf8"),
    )
    expect(record).toMatchObject({
      schema: "goppi.local_run_claim.v1",
      generation: 1,
      owner: { pid: process.pid, hostname: PROCESS_HOST },
    })
    await second.release()
    expect(await claimRecords(root, "run-a")).toEqual([
      name(0, "claimed"),
      name(0, "released"),
      name(1, "claimed"),
      name(1, "released"),
    ])
  })

  it("lets exactly one of many concurrent controllers hold an alias", async () => {
    const root = await project()
    const settled = await Promise.allSettled(
      Array.from({ length: 8 }, () => claimLocalRun(root, "run-a")),
    )
    expect(settled.filter((entry) => entry.status === "fulfilled")).toHaveLength(1)
    for (const entry of settled)
      if (entry.status === "rejected")
        expect(entry.reason).toMatchObject({ code: "LOCAL_EVALUATION_ALREADY_RUNNING" })
    expect(await claimRecords(root, "run-a")).toEqual([name(0, "claimed")])
  })

  it("refuses while an evaluation in this process holds the alias, and keeps the agent off a new alias", async () => {
    const root = await project()
    const held = await claimLocalRun(root, "run-a")
    for (const attempt of [claimLocalRun, assertLocalRunUnclaimed])
      await expect(attempt(root, "run-a")).rejects.toMatchObject({
        code: "LOCAL_EVALUATION_ALREADY_RUNNING",
        context: {
          remediation: expect.stringMatching(
            new RegExp(
              `in this process \\(process ${process.pid}\\).*reports the alias missing.*new alias`,
              "su",
            ),
          ),
        },
      })
    await held.release()
    await expect(assertLocalRunUnclaimed(root, "run-a")).resolves.toBeUndefined()
  })

  it("refuses while another process on this host holds the alias and takes over once it is gone", async () => {
    const root = await project()
    const child = runningProcess()
    if (child.pid === undefined) throw new Error("no child pid")
    await writeClaimRecord(root, "run-a", 0, { pid: child.pid, hostname: PROCESS_HOST })
    await expect(claimLocalRun(root, "run-a")).rejects.toMatchObject({
      code: "LOCAL_EVALUATION_ALREADY_RUNNING",
      context: {
        remediation: expect.stringContaining(`goppi process on this host (process ${child.pid})`),
      },
    })
    const exited = new Promise((resolve) => child.once("exit", resolve))
    child.kill("SIGKILL")
    await exited
    await (await claimLocalRun(root, "run-a")).release()
    expect(await claimRecords(root, "run-a")).toEqual([
      name(0, "claimed"),
      name(1, "claimed"),
      name(1, "released"),
    ])
  })

  it.runIf(process.platform === "linux")(
    "refuses a holder recorded in another PID namespace on this host as unconfirmed",
    async () => {
      const root = await project()
      // An exited PID: only its namespace keeps the claim from being taken over.
      for (const [pid_namespace_identity, remediation] of [
        ["pid:[1]", /another process namespace.*Run the same command where that process ran/su],
        [
          null,
          /no readable process namespace.*Waiting does not clear it.*while no goppi process runs/su,
        ],
      ] as const) {
        await rm(join(root, ".goppi/run-claims"), { recursive: true, force: true })
        await writeClaimRecord(root, "run-a", 0, {
          pid: exitedPid(),
          hostname: PROCESS_HOST,
          pid_namespace_identity,
        })
        await expect(claimLocalRun(root, "run-a")).rejects.toMatchObject({
          code: "LOCAL_RUN_CLAIM_UNCONFIRMED",
          context: { remediation: expect.stringMatching(remediation) },
        })
      }
    },
  )

  it("judges only the newest generation, so a superseded holder never blocks the alias", async () => {
    const root = await project()
    // Generation 0 was taken over on its own host, which has since been renamed; generation 1 ended.
    await writeClaimRecord(root, "run-a", 0, {
      pid: exitedPid(),
      hostname: `${PROCESS_HOST}-renamed`,
    })
    await writeClaimRecord(root, "run-a", 1, {
      pid: exitedPid(),
      hostname: PROCESS_HOST,
      instance_id: "one",
    })
    await writeReleaseRecord(root, "run-a", 1, "one")
    await (await claimLocalRun(root, "run-a")).release()
    expect(await claimRecords(root, "run-a")).toContain(name(2, "released"))
  })

  it("does not take over a holder recorded on another host, and says how to confirm it ended", async () => {
    const root = await project()
    await writeClaimRecord(root, "run-a", 0, { pid: 4242, hostname: `${PROCESS_HOST}-other` })
    for (const attempt of [claimLocalRun, assertLocalRunUnclaimed])
      await expect(attempt(root, "run-a")).rejects.toMatchObject({
        code: "LOCAL_RUN_CLAIM_UNCONFIRMED",
        context: {
          remediation: expect.stringMatching(
            new RegExp(
              `on host "${PROCESS_HOST}-other".*an earlier name and process 4242 no longer runs here.*while no goppi process runs or is starting the alias`,
              "su",
            ),
          ),
        },
      })
    expect(await claimRecords(root, "run-a")).toEqual([name(0, "claimed")])
  })

  it("does not take over a claim under this process's own ID that this process did not take", async () => {
    const root = await project()
    await writeClaimRecord(root, "run-a", 0, { pid: process.pid, hostname: PROCESS_HOST })
    await expect(claimLocalRun(root, "run-a")).rejects.toMatchObject({
      code: "LOCAL_RUN_CLAIM_UNCONFIRMED",
      context: {
        remediation: expect.stringMatching(
          /earlier goppi process with the same ID.*while no goppi process runs or is starting the alias/su,
        ),
      },
    })
  })

  it("shows a recorded host name only as escaped text", async () => {
    const root = await project()
    await writeClaimRecord(root, "run-a", 0, { pid: 4242, hostname: "spoof\u202eed\nhost" })
    const refusal = await claimLocalRun(root, "run-a").catch((cause: unknown) => cause)
    expect(refusal).toMatchObject({ code: "LOCAL_RUN_CLAIM_UNCONFIRMED" })
    const remediation = (refusal as { context: { remediation: string } }).context.remediation
    expect(remediation).toContain(String.raw`"spoof\u202eed\nhost"`)
    expect(remediation).not.toMatch(/[\u202e\n]/u)
  })

  it("lets go of a claim whose publication failed after it became visible", async () => {
    const root = await project()
    const original = immutableArtifacts.writeImmutableProjectJson
    vi.spyOn(immutableArtifacts, "writeImmutableProjectJson").mockImplementationOnce(
      async (...args) => {
        await original(...args)
        throw new Error("directory sync failed after the link")
      },
    )
    await expect(claimLocalRun(root, "run-a")).rejects.toThrow("directory sync failed")
    vi.restoreAllMocks()
    await (await claimLocalRun(root, "run-a")).release()
    expect(await claimRecords(root, "run-a")).toEqual([
      name(0, "claimed"),
      name(0, "released"),
      name(1, "claimed"),
      name(1, "released"),
    ])
  })

  it("continues past its own generation whose release could not be written", async () => {
    const root = await project()
    const first = await claimLocalRun(root, "run-a")
    await chmod(claimDirectory(root, "run-a"), 0o500)
    await expect(first.release()).resolves.toBeUndefined()
    await chmod(claimDirectory(root, "run-a"), 0o700)
    expect(await claimRecords(root, "run-a")).toEqual([name(0, "claimed")])
    await (await claimLocalRun(root, "run-a")).release()
    expect(await claimRecords(root, "run-a")).toEqual([
      name(0, "claimed"),
      name(1, "claimed"),
      name(1, "released"),
    ])
  })

  it("does not recreate a removed claim directory to release into it", async () => {
    const root = await project()
    const claim = await claimLocalRun(root, "run-a")
    await rm(claimDirectory(root, "run-a"), { recursive: true })
    await expect(claim.release()).resolves.toBeUndefined()
    expect(await readdir(join(root, ".goppi/run-claims"))).toEqual([])
  })

  it("tries a pass again when a peer's publication outlasts a scan, and keeps that code after", async () => {
    const root = await project()
    await (await claimLocalRun(root, "run-a")).release()
    const scanStopped = new ProjectError("PUBLICATION_SCAN_BUDGET_EXHAUSTED", {
      artifact: "00000000-claimed.json",
    })
    const read = vi.spyOn(projectArtifacts, "readProjectFile").mockRejectedValueOnce(scanStopped)
    await (await claimLocalRun(root, "run-a")).release()
    expect(read).toHaveBeenCalled()
    read.mockRejectedValue(scanStopped)
    await expect(claimLocalRun(root, "run-a")).rejects.toBe(scanStopped)
  })

  it("keeps a path failure's own code instead of calling the claim invalid", async () => {
    const root = await project()
    await (await claimLocalRun(root, "run-a")).release()
    await chmod(join(root, ".goppi/run-claims"), 0o755)
    await expect(claimLocalRun(root, "run-a")).rejects.toMatchObject({ code: "PATH_INVALID" })
  })

  it("refuses at its generation bound", async () => {
    const root = await project()
    const last = LOCAL_RUN_CLAIM_GENERATIONS - 1
    await writeClaimRecord(root, "run-a", last, {
      pid: exitedPid(),
      hostname: PROCESS_HOST,
      instance_id: "last",
    })
    await writeReleaseRecord(root, "run-a", last, "last")
    await expect(claimLocalRun(root, "run-a")).rejects.toMatchObject({
      code: "LOCAL_RUN_CLAIM_EXHAUSTED",
      context: { remediation: expect.stringContaining(`${LOCAL_RUN_CLAIM_GENERATIONS} times`) },
    })
  })

  it.each([
    ["is not JSON", "{\n"],
    [
      "has another schema",
      `${JSON.stringify({ generation: 0, owner: { hostname: "h", instance_id: "i", pid: 1 }, schema: "x" })}\n`,
    ],
    [
      "names another generation",
      `${JSON.stringify({ generation: 3, owner: { hostname: "h", instance_id: "i", pid: 1 }, schema: "goppi.local_run_claim.v1" })}\n`,
    ],
    [
      "names a PID no process can have",
      `${JSON.stringify({ generation: 0, owner: { hostname: "h", instance_id: "i", pid: 2 ** 31 }, schema: "goppi.local_run_claim.v1" })}\n`,
    ],
    [
      "is not canonical",
      `${JSON.stringify({ schema: "goppi.local_run_claim.v1", generation: 0, owner: { pid: 1, hostname: "h", instance_id: "i" } })}\n`,
    ],
  ])("refuses a newest claim record that %s", async (_label, text) => {
    const root = await project()
    await writeClaimFile(root, "run-a", name(0, "claimed"), text)
    await expect(claimLocalRun(root, "run-a")).rejects.toMatchObject({
      code: "LOCAL_RUN_CLAIM_INVALID",
    })
  })

  it("refuses a newest generation that has a release and no claim, or a release of another holder", async () => {
    const orphan = await project()
    await writeReleaseRecord(orphan, "run-a", 0, "x")
    await expect(claimLocalRun(orphan, "run-a")).rejects.toMatchObject({
      code: "LOCAL_RUN_CLAIM_INVALID",
    })
    const foreign = await project()
    await writeClaimRecord(foreign, "run-a", 0, {
      pid: exitedPid(),
      hostname: PROCESS_HOST,
      instance_id: "a",
    })
    await writeReleaseRecord(foreign, "run-a", 0, "b")
    await expect(claimLocalRun(foreign, "run-a")).rejects.toMatchObject({
      code: "LOCAL_RUN_CLAIM_INVALID",
    })
  })

  it("is not execution state that keeps workspace authority from being activated", async () => {
    const root = await project()
    await (await claimLocalRun(root, "run-a")).release()
    await enrollProjectDataIdentity(root)
    await expect(activateWorkspaceAuthority(root)).resolves.toMatchObject({
      disposition: "created",
    })
  })

  it("ignores entries that are not claim records", async () => {
    const root = await project()
    await writeClaimFile(root, "run-a", "notes.txt", "kept by an operator\n")
    await (await claimLocalRun(root, "run-a")).release()
    expect(await claimRecords(root, "run-a")).toEqual([
      name(0, "claimed"),
      name(0, "released"),
      "notes.txt",
    ])
  })
})
