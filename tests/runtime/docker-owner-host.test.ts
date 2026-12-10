import { execFileSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

// The host name the operating system reports from now on; undefined reports the real one.
const host = vi.hoisted(() => ({ renamed: undefined as string | undefined }))
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>()
  return { ...actual, hostname: () => host.renamed ?? actual.hostname() }
})

import { observeTaskWorldPiAttemptOwner } from "../../src/application/task-world/execution-attempt.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../src/content-addressing/length-prefixed-sha256.js"
import { createReceipt, ownedLabelArgs } from "../../src/runtime/docker-container-ops.js"
import { createLocalDockerExecutor } from "../../src/runtime/docker-executor.js"
import {
  createDockerAttemptStore,
  dockerContainerName,
  dockerRecoveryAuthority,
  observeDockerOwner,
  openDockerAttemptReader,
} from "../../src/runtime/docker-store.js"
import { HOST_TEMPORARY_ROOT } from "../support/host-temporary-root.mjs"
import { rebindDockerOwnerScopeFixture } from "./docker-owner-scope-fixture.js"
import { createFakeDockerPi } from "./fake-docker-pi.js"
import { UNALLOCATABLE_PID } from "./unallocatable-pid.js"

const IMAGE = `node@sha256:${"a".repeat(64)}`
const IMAGE_ID = `sha256:${"1".repeat(64)}`
const IMAGES = { [IMAGE]: { id: IMAGE_ID, env: ["PATH=/usr/local/bin:/usr/bin:/bin"] } }
const roots = new Set<string>()
// The fake Docker CLI is a Node script.
const describeFake = process.platform === "win32" ? describe.skip : describe

afterEach(async () => {
  host.renamed = undefined
  for (const root of roots) await rm(root, { recursive: true, force: true })
  roots.clear()
})

describeFake("Docker owner judgment after the host is renamed (fake Docker CLI)", () => {
  it("promotes an unbound historical terminal record without any Docker call", async () => {
    const root = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-unbound-terminal-"))
    roots.add(root)
    const store = await createDockerAttemptStore(root)
    const attemptId = "historical-terminal"
    const requestDigest = `sha256:${"e".repeat(64)}`
    await store.reserve({
      attempt_id: attemptId,
      request_digest: requestDigest,
      image_repo_digest: IMAGE,
      image_id: IMAGE_ID,
      platform: "linux",
      architecture: "arm64",
      container_name: dockerContainerName(store.projectScopeId, attemptId),
      project_scope_id: store.projectScopeId,
    })
    const receipt = createReceipt({
      request: { attempt_id: attemptId, image_repo_digest: IMAGE },
      requestDigest,
      image: { imageId: IMAGE_ID, platform: "linux", architecture: "arm64" },
      containerId: null,
      reason: "interrupted_before_start",
      state: null,
      output: null,
    })
    await store.persistTerminalObserved(attemptId, receipt)
    const reservationPath = join(root, ".goppi/docker-attempts", attemptId, "00-reserved.json")
    const previousReservationText = await readFile(reservationPath, "utf8")
    const reservation = JSON.parse(previousReservationText) as Record<string, unknown>
    await writeFile(
      reservationPath,
      `${canonicalJson({
        ...reservation,
        owner: { ...(reservation["owner"] as object), pid: UNALLOCATABLE_PID },
      })}\n`,
    )
    await rebindDockerOwnerScopeFixture(
      join(root, ".goppi/docker-attempts", attemptId),
      previousReservationText,
    )
    const executor = createLocalDockerExecutor({
      projectRoot: root,
      dockerExecutable: "/missing/docker",
    })
    const result = await executor.recover(attemptId)
    expect(result).toMatchObject({ kind: "recovered", receipt, cleanup: "pending" })
    expect((await openDockerAttemptReader(root)).inspect(attemptId)).resolves.toMatchObject({
      receipt,
      daemonBinding: null,
      cleanup: "pending",
    })
    expect(await executor.recover(attemptId)).toMatchObject({
      kind: "recorded",
      receipt,
      cleanup: "pending",
    })
  })

  it("keeps a live owner recorded on this host alive once the host is renamed", async () => {
    const here = (await import("node:os")).hostname()
    const owner = { pid: process.pid, hostname: here, instance_id: "goppi-live-owner" }
    host.renamed = `${here}-renamed`
    // This process read its host once, so the owner it recorded stays on this host and alive.
    expect(observeDockerOwner(owner)).toEqual({
      host: "this_host",
      pid_present: true,
      pid_namespace: process.platform === "linux" ? "unconfirmed" : "not_applicable",
    })
    expect(dockerRecoveryAuthority(owner, true)).toEqual({
      kind: "read_only",
      reason: "owner_alive",
      recorded_hostname: here,
    })
  })

  it("neither recovers a live owner's running container nor takes over its recovery lock", async () => {
    const attempt = await runningAttempt()
    const executor = createLocalDockerExecutor({
      projectRoot: attempt.projectRoot,
      dockerExecutable: attempt.fake.executable,
    })
    const holder = await createDockerAttemptStore(attempt.projectRoot)
    const contender = await createDockerAttemptStore(attempt.projectRoot)
    expect(await holder.reserveRecovery(attempt.attemptId)).toBe("reserved")
    host.renamed = "goppi-renamed-host"
    expect(await executor.recover(attempt.attemptId)).toEqual({
      kind: "unavailable",
      code: "OWNER_ALIVE",
      retryable: true,
    })
    expect((await attempt.fake.state()).containers[attempt.containerId]?.running).toBe(true)
    // The live holder's recovery lock is not taken over, and the view sees the same live owner.
    expect(await contender.reserveRecovery(attempt.attemptId)).toBe("existing")
    const snapshot = await (await openDockerAttemptReader(attempt.projectRoot)).inspect(
      attempt.attemptId,
    )
    expect(snapshot).not.toBeNull()
    if (snapshot !== null)
      expect(observeTaskWorldPiAttemptOwner(snapshot)).toEqual({
        host: "this_host",
        pid_present: true,
        // Unlike observeDockerOwner above, which is handed no identity, a verified journal scope
        // carries this process's recorded namespace identity, so Linux confirms it here.
        pid_namespace: process.platform === "linux" ? "verified" : "not_applicable",
      })
  }, 30_000)

  it.each([
    ["active", {}, "OWNER_ALIVE"],
    ["foreign", { hostname: "goppi-other-host" }, "FOREIGN_OWNER"],
  ] as const)(
    "does not settle a bound reservation-only journal while its owner is %s",
    async (_state, ownerChange, code) => {
      const attempt = await boundReservationOnly()
      if (Object.keys(ownerChange).length > 0)
        await rewriteBoundOwner(attempt.reservationPath, ownerChange)
      const calls = (await attempt.fake.calls()).length
      expect(await attempt.executor.recover(attempt.attemptId)).toEqual({
        kind: "unavailable",
        code,
        retryable: code === "OWNER_ALIVE",
      })
      expect((await attempt.fake.calls()).length).toBe(calls)
      expect(
        (await openDockerAttemptReader(attempt.projectRoot)).inspect(attempt.attemptId),
      ).resolves.toMatchObject({ receipt: null, cleanup: "pending" })
    },
  )

  it("recovers a bound reservation-only journal after its owner is gone", async () => {
    const attempt = await boundReservationOnly()
    await rewriteBoundOwner(attempt.reservationPath, { pid: UNALLOCATABLE_PID })
    expect(await attempt.executor.recover(attempt.attemptId)).toMatchObject({
      kind: "recovered",
      receipt: { termination_reason: "interrupted_before_start", container_id: null },
      cleanup: "removed",
    })
    expect(
      (await openDockerAttemptReader(attempt.projectRoot)).inspect(attempt.attemptId),
    ).resolves.toMatchObject({ receipt: { termination_reason: "interrupted_before_start" } })
  }, 30_000)
})

async function boundReservationOnly() {
  const root = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-bound-reservation-only-"))
  roots.add(root)
  const projectRoot = join(root, "project")
  await mkdir(projectRoot, { mode: 0o700 })
  const attemptId = `reserved-${randomBytes(16).toString("hex")}`
  const fake = await createFakeDockerPi(root, IMAGES, {
    journal: join(projectRoot, ".goppi/docker-attempts", attemptId),
  })
  const store = await createDockerAttemptStore(projectRoot)
  await store.reserve(
    {
      attempt_id: attemptId,
      request_digest: `sha256:${"e".repeat(64)}`,
      image_repo_digest: IMAGE,
      image_id: IMAGE_ID,
      platform: "linux",
      architecture: "arm64",
      container_name: dockerContainerName(store.projectScopeId, attemptId),
      project_scope_id: store.projectScopeId,
    },
    { context_name: "default", engine_id: "fake-engine" },
  )
  return {
    projectRoot,
    attemptId,
    fake,
    executor: createLocalDockerExecutor({ projectRoot, dockerExecutable: fake.executable }),
    reservationPath: join(projectRoot, ".goppi/docker-attempts", attemptId, "00-reserved.json"),
  }
}

async function rewriteBoundOwner(
  path: string,
  change: Readonly<{ pid?: number; hostname?: string }>,
): Promise<void> {
  const previousReservationText = await readFile(path, "utf8")
  const stored = JSON.parse(previousReservationText) as Record<string, unknown>
  const reservation = stored["reservation"] as Record<string, unknown>
  const payload = {
    schema: stored["schema"],
    reservation: {
      ...reservation,
      owner: { ...(reservation["owner"] as object), ...change },
    },
    daemon_binding: stored["daemon_binding"],
  }
  await writeFile(
    path,
    `${canonicalJson({
      ...payload,
      content_digest: calculateLengthPrefixedSha256([
        "goppi:docker-attempt-reservation-bound:v1",
        canonicalJson(payload),
      ]),
    })}\n`,
  )
  await rebindDockerOwnerScopeFixture(dirname(path), previousReservationText)
}

/** A v1 attempt whose owner, this live process, started its workload and is still running it. */
async function runningAttempt() {
  const root = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-owner-host-"))
  roots.add(root)
  const projectRoot = join(root, "project")
  await mkdir(projectRoot, { mode: 0o700 })
  const attemptId = `run-${randomBytes(16).toString("hex")}`
  const fake = await createFakeDockerPi(root, IMAGES, {
    journal: join(projectRoot, ".goppi/docker-attempts", attemptId),
  })
  const store = await createDockerAttemptStore(projectRoot)
  const requestDigest = `sha256:${"e".repeat(64)}`
  const name = dockerContainerName(store.projectScopeId, attemptId)
  await store.reserve(
    {
      attempt_id: attemptId,
      request_digest: requestDigest,
      image_repo_digest: IMAGE,
      image_id: IMAGE_ID,
      platform: "linux",
      architecture: "arm64",
      container_name: name,
      project_scope_id: store.projectScopeId,
    },
    { context_name: "default", engine_id: "fake-engine" },
  )
  const labels = ownedLabelArgs(
    attemptId,
    requestDigest,
    store.owner.instance_id,
    store.projectScopeId,
  )
  const containerId = execFileSync(
    fake.executable,
    ["create", "--name", name, ...labels, "--interactive", IMAGE],
    { encoding: "utf8" },
  ).trim()
  execFileSync(fake.executable, ["start", containerId])
  await store.persistContainer(attemptId, {
    schema: "goppi.docker_container_created.v1",
    container_id: containerId,
    container_name: name,
    image_id: IMAGE_ID,
  })
  await store.persistStartIntent(attemptId)
  return { projectRoot, attemptId, containerId, fake }
}
