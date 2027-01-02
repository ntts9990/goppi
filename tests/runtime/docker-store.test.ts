import { createHash } from "node:crypto"
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises"
import { hostname, tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import {
  classifyTaskWorldExecutionAttempt,
  taskWorldPatchIneligibility,
} from "../../src/application/task-world/execution-attempt.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../src/content-addressing/length-prefixed-sha256.js"
import type { TaskWorldExecutionPolicy } from "../../src/contracts/task-world-execution.js"
import * as immutableArtifacts from "../../src/project/immutable-artifacts.js"
import { GOPPI_IGNORE_FILE } from "../../src/project/layout.js"
import type { CapturedOutput } from "../../src/runtime/captured-stream.js"
import {
  type DockerProcessReceipt,
  type DockerTerminalReason,
  sealDockerProcessReceipt,
  type TaskWorldDockerRequestV3,
  type TaskWorldDockerRequestV4,
  type TaskWorldDockerRequestV4Retired,
  taskWorldBaseInventoryDigest,
  validateTaskWorldDockerRequestV3,
  validateTaskWorldDockerRequestV4,
  validateTaskWorldPiDockerRequestV5,
} from "../../src/runtime/docker-contracts.js"
import { createLocalDockerExecutor } from "../../src/runtime/docker-executor.js"
import {
  classifyDockerPidNamespace,
  consumeIssuedPatchSealEvidence,
  createDockerAttemptStore,
  type DockerAttemptReader,
  type DockerAttemptSnapshot,
  type DockerAttemptStore,
  type DockerReservationV5,
  type DockerUnstartedCause,
  dockerAttemptSettled,
  dockerContainerName,
  dockerRecoveryAuthority,
  dockerSnapshotRefused,
  hasDockerAttemptState,
  observeDockerOwner,
  openDockerAttemptReader,
  PROCESS_HOST,
  PROCESS_PID_NAMESPACE_IDENTITY,
  sealTaskWorldCalibrationInputCheck,
  sealTaskWorldCalibrationMountCheckpoint,
  sealTaskWorldMountCheckpoint,
  sealTaskWorldPiAttemptObservation,
  sealTaskWorldPiGatewayCheck,
  sealTaskWorldPiLedgerRecord,
  sealTaskWorldPiMountCheckpoint,
  verifyDockerRecoveryPair,
} from "../../src/runtime/docker-store.js"
import { taskWorldCalibrationLoaderSource } from "../../src/runtime/task-world-calibration-loader.js"
import {
  sealTaskWorldPiCandidateOutput,
  TASK_WORLD_PI_CANDIDATE_OUTPUT_LIMIT_BYTES,
  taskWorldPiStdoutArrivals,
} from "../../src/runtime/task-world-pi-candidate-output.js"
import { capturedOutput, capturedStream, outputBytes } from "./captured-output.js"
import { rebindDockerOwnerScopeFixture } from "./docker-owner-scope-fixture.js"
import { sealDockerProcessReceiptFixture } from "./docker-process-receipt-fixture.js"
import {
  TASK_WORLD_PI_FIXTURE_TASK_ID,
  taskWorldPiRequest,
} from "./task-world-pi-request-fixture.js"
import { UNALLOCATABLE_PID } from "./unallocatable-pid.js"

const roots = new Set<string>()
const DAEMON_BINDING = { context_name: "desktop-linux", engine_id: "engine-a" } as const
// `25-calibration-output.json` exactly as the store wrote it before output was kept as bytes.
const CALIBRATION_OUTPUT_V1_BYTES =
  '{"schema":"goppi.task_world_calibration_output.v1","stderr":"",' +
  '"stderr_digest":"sha256:6442fc476138880a9a99868991bae8f5eab256a7c1411820ef6abb192ff314c9",' +
  '"stdout":"calibration result\\n",' +
  '"stdout_digest":"sha256:6011258bb237e59ac40b7852b761f9c538d8ded13db38365058e43bce04be3c6"}\n'
// The same output as the store writes it now: its bytes, under the same digests.
const CALIBRATION_OUTPUT_V2_BYTES =
  '{"schema":"goppi.task_world_calibration_output.v2","stderr_base64":"",' +
  '"stderr_digest":"sha256:6442fc476138880a9a99868991bae8f5eab256a7c1411820ef6abb192ff314c9",' +
  '"stdout_base64":"Y2FsaWJyYXRpb24gcmVzdWx0Cg==",' +
  '"stdout_digest":"sha256:6011258bb237e59ac40b7852b761f9c538d8ded13db38365058e43bce04be3c6"}\n'

afterEach(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true })
  roots.clear()
})

describe("Docker patch-seal evidence consumption", () => {
  it("consumes only exact evidence issued for the canonical root and attempt", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-docker-issued-patch-seal-"))
    roots.add(root)
    const foreignRoot = await mkdtemp(join(tmpdir(), "goppi-docker-issued-patch-seal-foreign-"))
    roots.add(foreignRoot)
    const attemptId = "issued-patch-seal"
    const reader = await openDockerAttemptReader(root)
    const foreignRootEvidence = await reader.inspectEvidence(attemptId)

    await expect(
      consumeIssuedPatchSealEvidence(foreignRoot, attemptId, foreignRootEvidence),
    ).rejects.toThrow("DOCKER_PATCH_SEAL_EVIDENCE_INVALID")
    await expect(
      consumeIssuedPatchSealEvidence(root, "another-attempt", foreignRootEvidence),
    ).rejects.toThrow("DOCKER_PATCH_SEAL_EVIDENCE_INVALID")

    const copied = { ...foreignRootEvidence }
    await expect(consumeIssuedPatchSealEvidence(root, attemptId, copied)).rejects.toThrow(
      "DOCKER_PATCH_SEAL_EVIDENCE_INVALID",
    )
    const fakeReaderEvidence = {
      ...foreignRootEvidence,
      validateAndConsumePatchSealEvidence: () => undefined,
    }
    await expect(
      consumeIssuedPatchSealEvidence(root, attemptId, fakeReaderEvidence),
    ).rejects.toThrow("DOCKER_PATCH_SEAL_EVIDENCE_INVALID")
    const wrongDigest = {
      ...foreignRootEvidence,
      snapshot_digest: `sha256:${"0".repeat(64)}`,
    }
    await expect(consumeIssuedPatchSealEvidence(root, attemptId, wrongDigest)).rejects.toThrow(
      "DOCKER_PATCH_SEAL_EVIDENCE_INVALID",
    )

    const singleUse = await reader.inspectEvidence(attemptId)
    await expect(
      consumeIssuedPatchSealEvidence(root, attemptId, singleUse),
    ).resolves.toBeUndefined()
    await expect(consumeIssuedPatchSealEvidence(root, attemptId, singleUse)).rejects.toThrow(
      "DOCKER_PATCH_SEAL_EVIDENCE_INVALID",
    )
  })

  it("requires same-root, exact issued evidence and consumes it only once", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-docker-patch-seal-reader-"))
    roots.add(root)
    const foreignRoot = await mkdtemp(join(tmpdir(), "goppi-docker-patch-seal-foreign-reader-"))
    roots.add(foreignRoot)
    const attemptId = "patch-seal-evidence"
    const reader = await openDockerAttemptReader(root)
    const foreignReader = await openDockerAttemptReader(foreignRoot)

    const foreignRootEvidence = await reader.inspectEvidence(attemptId)
    expect(() =>
      foreignReader.validateAndConsumePatchSealEvidence(attemptId, foreignRootEvidence),
    ).toThrow("DOCKER_PATCH_SEAL_EVIDENCE_INVALID")

    const issued = await reader.inspectEvidence(attemptId)
    expect(() => reader.validateAndConsumePatchSealEvidence(attemptId, { ...issued })).toThrow(
      "DOCKER_PATCH_SEAL_EVIDENCE_INVALID",
    )
    expect(() => reader.validateAndConsumePatchSealEvidence("another-attempt", issued)).toThrow(
      "DOCKER_PATCH_SEAL_EVIDENCE_INVALID",
    )

    const singleUse = await reader.inspectEvidence(attemptId)
    expect(() => reader.validateAndConsumePatchSealEvidence(attemptId, singleUse)).not.toThrow()
    expect(() => reader.validateAndConsumePatchSealEvidence(attemptId, singleUse)).toThrow(
      "DOCKER_PATCH_SEAL_EVIDENCE_INVALID",
    )
  })
})

describe("Docker journal settlement and recovery authority", () => {
  it("identifies only refused or cross-session Docker snapshots", () => {
    expect(dockerSnapshotRefused(new TypeError("DOCKER_ATTEMPT_SNAPSHOT_INVALID"))).toBe(true)
    expect(dockerSnapshotRefused(new TypeError("DOCKER_ATTEMPT_ID_INVALID"))).toBe(false)
    expect(dockerSnapshotRefused(new Error("DOCKER_ATTEMPT_SNAPSHOT_INVALID"))).toBe(false)
    expect(
      dockerSnapshotRefused(
        new TypeError("DOCKER_CALIBRATION_OUTPUT_ATTEMPT_INVALID", {
          cause: new TypeError("DOCKER_ATTEMPT_SNAPSHOT_INVALID"),
        }),
      ),
    ).toBe(true)
    expect(
      dockerSnapshotRefused(
        new TypeError("DOCKER_CALIBRATION_OUTPUT_ATTEMPT_INVALID", {
          cause: new TypeError("DOCKER_ATTEMPT_ID_INVALID"),
        }),
      ),
    ).toBe(false)
  })

  it("pins immutable journal bytes and returns a fresh explicit absence after replacement", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-docker-evidence-snapshot-"))
    roots.add(root)
    const attemptId = "evidence-snapshot"
    const store = await createDockerAttemptStore(root)
    const publication = await store.reserve(
      reservationInput(attemptId, store.projectScopeId),
      DAEMON_BINDING,
    )
    if (publication.kind !== "reserved") throw new Error("attempt should be newly reserved")
    const reservation = publication.reservation

    const reader = await openDockerAttemptReader(root)
    const pinned = await reader.inspectEvidence(attemptId)
    expect(pinned.kind).toBe("present")
    if (pinned.kind !== "present") throw new Error("evidence should be present")
    expect(pinned.value.reservation).toEqual(reservation)
    expect(pinned.value.ownerScopeVerified).toBe(true)
    expect(pinned.value.ownerPidNamespaceIdentity).toBe(PROCESS_PID_NAMESPACE_IDENTITY)
    expect(Object.isFrozen(pinned)).toBe(true)
    expect(Object.isFrozen(pinned.value)).toBe(true)
    expect(Object.isFrozen(pinned.value.reservation)).toBe(true)
    expect(Object.isFrozen(pinned.record_digests)).toBe(true)
    expect(pinned.namespace_identity).toMatchObject({
      docker_attempts: { dev: expect.any(String), ino: expect.any(String) },
      attempt: { dev: expect.any(String), ino: expect.any(String) },
    })
    const reservationPath = join(root, ".goppi/docker-attempts", attemptId, "00-reserved.json")
    const reservationBytes = await readFile(reservationPath, "utf8")
    expect(pinned.record_digests).toContainEqual({
      path: `.goppi/docker-attempts/${attemptId}/00-reserved.json`,
      state: "present",
      sha256: `sha256:${createHash("sha256").update(reservationBytes, "utf8").digest("hex")}`,
    })
    const ownerScopeBytes = await readFile(
      join(root, ".goppi/docker-attempts", attemptId, "01-owner-pid-namespace.json"),
      "utf8",
    )
    expect(pinned.record_digests).toContainEqual({
      path: `.goppi/docker-attempts/${attemptId}/01-owner-pid-namespace.json`,
      state: "present",
      sha256: `sha256:${createHash("sha256").update(ownerScopeBytes, "utf8").digest("hex")}`,
    })
    expect(pinned.record_digests).toContainEqual({
      path: `.goppi/docker-attempts/${attemptId}/10-container-created.json`,
      state: "absent",
      sha256: null,
    })
    const pinnedDigest = pinned.snapshot_digest
    await rename(reservationPath, `${reservationPath}.replaced`)

    const nextReader = await openDockerAttemptReader(root)
    const current = await nextReader.inspectEvidence(attemptId)
    expect(current.kind).toBe("absent")
    expect(current.snapshot_digest).not.toBe(pinnedDigest)
    expect(pinned.snapshot_digest).toBe(pinnedDigest)
    expect(pinned.value.reservation).toEqual(reservation)
  })

  it("settles a v1-v4 journal on its container cleanup and a v5 pod also on its delta", () => {
    const receipt = { termination_reason: "completed" }
    const settled = (
      journal: Readonly<{ receipt: unknown; cleanup: string }>,
      pod?: Readonly<{ observed: boolean; derivable: boolean }>,
    ) => dockerAttemptSettled(journal as Parameters<typeof dockerAttemptSettled>[0], pod)
    expect(settled({ receipt: null, cleanup: "removed" })).toBe(false)
    expect(settled({ receipt, cleanup: "pending" })).toBe(false)
    expect(settled({ receipt, cleanup: "removed" })).toBe(true)
    const derivable = { observed: false, derivable: true }
    expect(settled({ receipt: null, cleanup: "removed" }, { ...derivable, observed: true })).toBe(
      false,
    )
    expect(settled({ receipt, cleanup: "pending" }, { ...derivable, observed: true })).toBe(false)
    expect(settled({ receipt, cleanup: "removed" }, derivable)).toBe(false)
    expect(settled({ receipt, cleanup: "removed" }, { ...derivable, observed: true })).toBe(true)
    // A delta recovery cannot derive never holds the pod open, whatever its final cleanup.
    for (const cleanup of ["removed", "retained_for_operator"])
      expect(settled({ receipt, cleanup }, { observed: false, derivable: false })).toBe(true)
  })

  it("lets only the recorded host change a journal, and a v5 pod only once its owner is gone", () => {
    const here = hostname()
    const owner = { pid: process.pid, hostname: here, instance_id: "goppi-owner" }
    expect(dockerRecoveryAuthority({ ...owner, hostname: "goppi-other-host" }, false)).toEqual({
      kind: "read_only",
      reason: "other_host",
      recorded_hostname: "goppi-other-host",
    })
    const ownerIsScoped = process.platform !== "linux" || PROCESS_PID_NAMESPACE_IDENTITY !== null
    const liveOwnerAuthority = dockerRecoveryAuthority(
      owner,
      false,
      PROCESS_HOST,
      PROCESS_PID_NAMESPACE_IDENTITY,
      true,
    )
    if (ownerIsScoped) expect(liveOwnerAuthority).toEqual({ kind: "authorized" })
    else expect(liveOwnerAuthority).toMatchObject({ kind: "read_only", reason: "owner_alive" })
    expect(
      dockerRecoveryAuthority(owner, true, PROCESS_HOST, PROCESS_PID_NAMESPACE_IDENTITY, true),
    ).toEqual({
      kind: "read_only",
      reason: "owner_alive",
      recorded_hostname: here,
    })
    const deadOwnerAuthority = dockerRecoveryAuthority(
      { ...owner, pid: UNALLOCATABLE_PID },
      true,
      PROCESS_HOST,
      PROCESS_PID_NAMESPACE_IDENTITY,
      true,
    )
    if (process.platform === "linux" && PROCESS_PID_NAMESPACE_IDENTITY === null)
      expect(deadOwnerAuthority).toMatchObject({
        kind: "read_only",
        reason: "owner_alive",
      })
    else expect(deadOwnerAuthority).toEqual({ kind: "authorized" })
    // The host is the one this process read once; another one makes the owner unobservable.
    expect(observeDockerOwner(owner, PROCESS_HOST, PROCESS_PID_NAMESPACE_IDENTITY)).toEqual({
      host: "this_host",
      pid_present: ownerIsScoped,
      pid_namespace: ownerIsScoped
        ? process.platform === "linux"
          ? "verified"
          : "not_applicable"
        : "unconfirmed",
    })
    expect(observeDockerOwner(owner, "goppi-other-host")).toEqual({
      host: "other_host",
      pid_present: false,
      pid_namespace: "unconfirmed",
    })
    expect(
      observeDockerOwner(
        { ...owner, pid: UNALLOCATABLE_PID },
        PROCESS_HOST,
        PROCESS_PID_NAMESPACE_IDENTITY,
      ),
    ).toEqual({
      host: "this_host",
      pid_present:
        process.platform === "linux" && PROCESS_PID_NAMESPACE_IDENTITY === null ? true : false,
      pid_namespace:
        process.platform === "linux" && PROCESS_PID_NAMESPACE_IDENTITY === null
          ? "unconfirmed"
          : process.platform === "linux"
            ? "verified"
            : "not_applicable",
    })
    const foreignNamespaceAuthority = dockerRecoveryAuthority(
      { ...owner, pid: UNALLOCATABLE_PID },
      true,
      PROCESS_HOST,
      "pid:[different-namespace]",
      true,
    )
    if (process.platform === "linux")
      expect(foreignNamespaceAuthority).toMatchObject({
        kind: "read_only",
        reason: "owner_alive",
      })
    else expect(foreignNamespaceAuthority).toEqual({ kind: "authorized" })
    expect(classifyDockerPidNamespace("pid:[same]", "pid:[same]", "linux")).toBe("verified")
    expect(classifyDockerPidNamespace("pid:[other]", "pid:[same]", "linux")).toBe("unconfirmed")
    expect(classifyDockerPidNamespace(null, null, "linux")).toBe("unconfirmed")
    expect(classifyDockerPidNamespace(null, null, "darwin")).toBe("not_applicable")
  })

  it("classifies same-namespace ESRCH as dead and different-namespace ESRCH as unconfirmed", () => {
    const owner = { pid: 42, hostname: PROCESS_HOST, instance_id: "scoped-owner" }
    let pidProbes = 0
    const linuxProbe = {
      platform: "linux" as const,
      currentPidNamespaceIdentity: "pid:[same]",
      pidExists: () => {
        pidProbes += 1
        return false // deterministic ESRCH
      },
    }
    expect(
      dockerRecoveryAuthority(owner, true, PROCESS_HOST, "pid:[same]", true, linuxProbe),
    ).toEqual({ kind: "authorized" })
    expect(pidProbes).toBe(1)
    expect(
      dockerRecoveryAuthority(owner, true, PROCESS_HOST, "pid:[different]", true, linuxProbe),
    ).toEqual({
      kind: "read_only",
      reason: "owner_alive",
      recorded_hostname: PROCESS_HOST,
    })
    expect(pidProbes).toBe(1)
  })

  it("refuses a legacy v1 reservation on Linux while accepting the same owner with a namespace", () => {
    const owner = { pid: UNALLOCATABLE_PID, hostname: PROCESS_HOST, instance_id: "v1-owner" }
    const injectedLinux = { platform: "linux" as const }
    // A v1 reservation carries no pid_namespace_identity, so on Linux the owner scope cannot be
    // confirmed: recovery must stay read-only rather than assume the dead PID proves it is gone.
    expect(
      dockerRecoveryAuthority(owner, true, PROCESS_HOST, null, true, {
        ...injectedLinux,
        currentPidNamespaceIdentity: "pid:[current]",
      }),
    ).toEqual({ kind: "read_only", reason: "owner_alive", recorded_hostname: PROCESS_HOST })
    // The same owner under a v2 scope whose namespace equals the current one is taken over.
    expect(
      dockerRecoveryAuthority(owner, true, PROCESS_HOST, "pid:[current]", true, {
        ...injectedLinux,
        currentPidNamespaceIdentity: "pid:[current]",
      }),
    ).toEqual({ kind: "authorized" })
    // The host alone is not enough: a different host is refused before any namespace check.
    expect(
      dockerRecoveryAuthority(owner, true, "goppi-other-host", null, true, injectedLinux),
    ).toEqual({ kind: "read_only", reason: "other_host", recorded_hostname: PROCESS_HOST })
  })
})

describe("Docker recovery generation store", () => {
  it("publishes an owner namespace scope bound to the exact reservation bytes", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-docker-owner-scope-"))
    roots.add(root)
    const attemptId = "owner-scope"
    const store = await createDockerAttemptStore(root)
    const input = reservationInput(attemptId, store.projectScopeId)
    if (process.platform === "linux" && PROCESS_PID_NAMESPACE_IDENTITY === null) {
      await expect(store.reserve(input, DAEMON_BINDING)).rejects.toThrow(
        "DOCKER_OWNER_SCOPE_UNAVAILABLE",
      )
      await expect(
        readFile(join(root, ".goppi/docker-attempts", attemptId, "00-reserved.json")),
      ).rejects.toMatchObject({ code: "ENOENT" })
      return
    }

    const result = await store.reserve(input, DAEMON_BINDING)
    if (result.kind !== "reserved") throw new Error("attempt was not reserved")
    const directory = join(root, ".goppi/docker-attempts", attemptId)
    const reservationText = await readFile(join(directory, "00-reserved.json"), "utf8")
    const scope = JSON.parse(await readFile(join(directory, "01-owner-pid-namespace.json"), "utf8"))
    expect(scope).toMatchObject({
      schema: "goppi.docker_owner_pid_namespace.v1",
      attempt_id: attemptId,
      owner_instance_id: result.reservation.owner.instance_id,
      reservation_record_sha256: createHash("sha256").update(reservationText, "utf8").digest("hex"),
      pid_namespace_identity: PROCESS_PID_NAMESPACE_IDENTITY,
    })
    expect(await store.inspect(attemptId)).toMatchObject({
      ownerScopeVerified: true,
      ownerPidNamespaceIdentity: PROCESS_PID_NAMESPACE_IDENTITY,
    })
  })

  it("keeps a reservation readable but blocks mutation after a crash before owner-scope publish", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-docker-owner-scope-crash-"))
    roots.add(root)
    const attemptId = "owner-scope-crash"
    const store = await createDockerAttemptStore(root, {
      afterReservationPublishedBeforeOwnerScope: () => {
        throw new Error("injected owner-scope publication crash")
      },
    })
    const input = reservationInput(attemptId, store.projectScopeId)

    if (process.platform === "linux" && PROCESS_PID_NAMESPACE_IDENTITY === null) {
      await expect(store.reserve(input, DAEMON_BINDING)).rejects.toThrow(
        "DOCKER_OWNER_SCOPE_UNAVAILABLE",
      )
      return
    }
    await expect(store.reserve(input, DAEMON_BINDING)).rejects.toThrow(
      "injected owner-scope publication crash",
    )

    const directory = join(root, ".goppi/docker-attempts", attemptId)
    const snapshot = await store.inspect(attemptId)
    if (snapshot === null) throw new Error("reservation snapshot missing")
    expect(snapshot).toMatchObject({ ownerScopeVerified: false, ownerPidNamespaceIdentity: null })
    await expect(readFile(join(directory, "01-owner-pid-namespace.json"))).rejects.toMatchObject({
      code: "ENOENT",
    })
    expect(await store.confirmFirstMutation(attemptId, snapshot.reservation, DAEMON_BINDING)).toBe(
      false,
    )
    await expect(store.reserveRecovery(attemptId)).rejects.toThrow("DOCKER_OWNER_SCOPE_READ_ONLY")
    expect((await readdir(directory)).filter((name) => name.startsWith("recovery-"))).toEqual([])
  })

  it("keeps a damaged owner scope readable but denies mutation and recovery ownership", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-docker-owner-scope-damaged-"))
    roots.add(root)
    const attemptId = "owner-scope-damaged"
    const store = await createDockerAttemptStore(root)
    const reservation = await store.reserve(
      reservationInput(attemptId, store.projectScopeId),
      DAEMON_BINDING,
    )
    if (reservation.kind !== "reserved") throw new Error("attempt was not reserved")
    const directory = join(root, ".goppi/docker-attempts", attemptId)
    await writeFile(join(directory, "01-owner-pid-namespace.json"), "{broken\n", { mode: 0o600 })

    const evidence = await (await openDockerAttemptReader(root)).inspectEvidence(attemptId)
    if (evidence.kind !== "present") throw new Error("reserved evidence missing")
    expect(evidence.value.ownerScopeVerified).toBe(false)
    expect(evidence.record_digests).toContainEqual({
      path: ".goppi/docker-attempts/" + attemptId + "/01-owner-pid-namespace.json",
      state: "invalid",
      sha256: expect.any(String),
    })
    expect(
      await store.confirmFirstMutation(attemptId, reservation.reservation, DAEMON_BINDING),
    ).toBe(false)
    await expect(store.reserveRecovery(attemptId)).rejects.toThrow("DOCKER_OWNER_SCOPE_READ_ONLY")
  })

  it("reads released v1 recovery bytes and writes a scoped v2 generation", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-docker-recovery-v1-lock-"))
    roots.add(root)
    if (process.platform === "linux" && PROCESS_PID_NAMESPACE_IDENTITY === null) return
    const attemptId = "generic-v1-recovery"
    const first = await createDockerAttemptStore(root)
    await first.reserve(reservationInput(attemptId, first.projectScopeId))
    const directory = join(root, ".goppi/docker-attempts", attemptId)
    const historicalReservation =
      '{"generation":0,"owner":{"hostname":"historical-host.invalid","instance_id":"historical-instance","pid":2147483647},"schema":"goppi.docker_recovery_reservation.v1"}\n'
    const historicalRelease =
      '{"generation":0,"owner_instance_id":"historical-instance","schema":"goppi.docker_recovery_release.v1"}\n'
    expect(createHash("sha256").update(historicalReservation).digest("hex")).toBe(
      "d16eb797708b53d1ba55aeb64a04683f43dd9573e7cb6cb3b6118e7417e42a25",
    )
    expect(createHash("sha256").update(historicalRelease).digest("hex")).toBe(
      "6bdf96fbf4519b39049c3c2a2fe5163937bb3ec2b1ee2957d82cd22ce97ec6f2",
    )
    await writeFile(join(directory, "recovery-00000000-reserved.json"), historicalReservation, {
      mode: 0o600,
    })
    await writeFile(join(directory, "recovery-00000000-released.json"), historicalRelease, {
      mode: 0o600,
    })
    verifyDockerRecoveryPair(JSON.parse(historicalReservation), JSON.parse(historicalRelease), 0)
    const historicalWithExtension = JSON.parse(historicalReservation) as Record<string, unknown>
    historicalWithExtension["future_reservation_field"] = "kept-readable"
    const historicalOwner = historicalWithExtension["owner"] as Record<string, unknown>
    historicalOwner["future_owner_field"] = "kept-readable"
    expect(() =>
      verifyDockerRecoveryPair(historicalWithExtension, JSON.parse(historicalRelease), 0),
    ).not.toThrow()

    const second = await createDockerAttemptStore(root)
    await expect(second.reserveRecovery(attemptId)).resolves.toBe("reserved")
    expect(await readFile(join(directory, "recovery-00000001-reserved.json"), "utf8")).toBe(
      `{"generation":1,"owner":{"hostname":${JSON.stringify(second.owner.hostname)},"instance_id":${JSON.stringify(second.owner.instance_id)},"pid":${second.owner.pid}},"pid_namespace_identity":${JSON.stringify(PROCESS_PID_NAMESPACE_IDENTITY)},"schema":"goppi.docker_recovery_reservation.v2"}\n`,
    )
    expect(
      (await readdir(directory)).filter((entry) => entry.startsWith("recovery-")).sort(),
    ).toEqual([
      "recovery-00000000-released.json",
      "recovery-00000000-reserved.json",
      "recovery-00000001-reserved.json",
    ])
  })

  it.each(["same", "different"] as const)(
    "takes over an unreleased v2 recovery lock only when the PID namespace is %s",
    async (namespaceRelation) => {
      const root = await mkdtemp(join(tmpdir(), "goppi-docker-recovery-v2-scope-"))
      roots.add(root)
      if (process.platform === "linux" && PROCESS_PID_NAMESPACE_IDENTITY === null) return
      const attemptId = "recovery-" + namespaceRelation
      const store = await createDockerAttemptStore(root)
      await store.reserve(reservationInput(attemptId, store.projectScopeId), DAEMON_BINDING)
      const directory = join(root, ".goppi/docker-attempts", attemptId)
      const reservation = {
        schema: "goppi.docker_recovery_reservation.v2",
        generation: 0,
        owner: {
          pid: UNALLOCATABLE_PID,
          hostname: PROCESS_HOST,
          instance_id: "recovery-" + namespaceRelation,
        },
        pid_namespace_identity:
          namespaceRelation === "same"
            ? PROCESS_PID_NAMESPACE_IDENTITY
            : "pid:[different-namespace]",
      }
      await writeFile(
        join(directory, "recovery-00000000-reserved.json"),
        canonicalJson(reservation) + "\n",
        { mode: 0o600 },
      )

      const result = await store.reserveRecovery(attemptId)
      if (namespaceRelation === "same" || process.platform !== "linux") {
        expect(result).toBe("reserved")
        const nextText = await readFile(join(directory, "recovery-00000001-reserved.json"), "utf8")
        const next = JSON.parse(nextText)
        expect(next).toMatchObject({
          schema: "goppi.docker_recovery_reservation.v2",
          generation: 1,
          pid_namespace_identity: PROCESS_PID_NAMESPACE_IDENTITY,
        })
        await store.releaseRecovery(attemptId)
        verifyDockerRecoveryPair(
          JSON.parse(nextText),
          JSON.parse(await readFile(join(directory, "recovery-00000001-released.json"), "utf8")),
          1,
        )
      } else {
        expect(result).toBe("existing")
        await expect(
          readFile(join(directory, "recovery-00000001-reserved.json")),
        ).rejects.toMatchObject({ code: "ENOENT" })
      }
    },
  )

  it("does not take over an unreleased legacy v1 recovery lock on Linux", async () => {
    if (process.platform !== "linux" || PROCESS_PID_NAMESPACE_IDENTITY === null) return
    const root = await mkdtemp(join(tmpdir(), "goppi-docker-recovery-v1-scope-"))
    roots.add(root)
    const attemptId = "recovery-v1-scope"
    const store = await createDockerAttemptStore(root)
    await store.reserve(reservationInput(attemptId, store.projectScopeId), DAEMON_BINDING)
    const directory = join(root, ".goppi/docker-attempts", attemptId)
    await writeFile(
      join(directory, "recovery-00000000-reserved.json"),
      canonicalJson({
        schema: "goppi.docker_recovery_reservation.v1",
        generation: 0,
        owner: {
          pid: UNALLOCATABLE_PID,
          hostname: PROCESS_HOST,
          instance_id: "legacy-recovery-owner",
        },
      }) + "\n",
      { mode: 0o600 },
    )

    await expect(store.reserveRecovery(attemptId)).resolves.toBe("existing")
    await expect(
      readFile(join(directory, "recovery-00000001-reserved.json")),
    ).rejects.toMatchObject({ code: "ENOENT" })
  })

  it.each([2, null] as const)(
    "reads ambiguous two-intent calls=%s history but refuses writes",
    async (calls) => {
      const root = await mkdtemp(join(tmpdir(), "goppi-docker-create-intents-"))
      roots.add(root)
      const attemptId = "create-intents"
      const store = await createDockerAttemptStore(root)
      const reservation = reservationInput(attemptId, store.projectScopeId)
      await store.reserve(reservation, DAEMON_BINDING)

      await store.persistContainerCreateIntent(attemptId)
      expect(
        (await store.inspect(attemptId))?.containerCreateIntents.map((intent) => intent.ordinal),
      ).toEqual([1])
      await expect(store.persistContainerCreateIntent(attemptId)).rejects.toThrow(
        "DOCKER_CONTAINER_CREATE_INTENT_EXHAUSTED",
      )
      expect(
        (await store.inspect(attemptId))?.containerCreateIntents.map((intent) => intent.ordinal),
      ).toEqual([1])

      const snapshot = await store.inspect(attemptId)
      if (
        snapshot === null ||
        snapshot.daemonBinding === null ||
        snapshot.reservationEnvelopeDigest === null
      )
        throw new Error("bound create-intent snapshot missing")
      const legacyPayload = {
        schema: "goppi.docker_container_create_intent.v1" as const,
        attempt_id: attemptId,
        request_digest: snapshot.reservation.request_digest,
        owner_instance_id: snapshot.reservation.owner.instance_id,
        reservation_envelope_digest: snapshot.reservationEnvelopeDigest,
        daemon_binding: snapshot.daemonBinding,
        ordinal: 2 as const,
      }
      const legacyIntent = {
        ...legacyPayload,
        content_digest: calculateLengthPrefixedSha256([
          "goppi:docker-container-create-intent:v1",
          canonicalJson(legacyPayload),
        ]),
      }
      const directory = join(root, ".goppi/docker-attempts", attemptId)
      await writeFile(
        join(directory, "05-container-create-intent-00000002.json"),
        `${canonicalJson(legacyIntent)}\n`,
        { mode: 0o600 },
      )
      expect(
        (await store.inspect(attemptId))?.containerCreateIntents.map((intent) => intent.ordinal),
      ).toEqual([1, 2])
      await expect(store.persistContainerCreateIntent(attemptId)).rejects.toThrow(
        "DOCKER_CONTAINER_CREATE_INTENT_EXHAUSTED",
      )
      await expect(store.reserveRecovery(attemptId)).rejects.toThrow(
        "DOCKER_CREATE_HISTORY_READ_ONLY",
      )
      expect(
        (await readdir(directory)).filter((name) => name.startsWith("recovery-")).sort(),
      ).toEqual([])

      const unresolvedReceipt = sealDockerProcessReceipt({
        schema: "goppi.docker_process_receipt.v1",
        evidence_class: "trusted_local_operator_observation",
        attempt_id: attemptId,
        request_digest: reservation.request_digest,
        image_repo_digest: reservation.image_repo_digest,
        image_id: reservation.image_id,
        platform: reservation.platform,
        architecture: reservation.architecture,
        container_id: null,
        termination_reason: "interrupted_before_start",
        exit_code: null,
        oom_killed: false,
        output_available: false,
        stdout_digest: null,
        stderr_digest: null,
        observed_started_at: null,
        observed_finished_at: "2026-11-25T00:00:00.000Z",
        duration_ms: null,
      })
      await expect(store.persistTerminalObserved(attemptId, unresolvedReceipt)).rejects.toThrow(
        "DOCKER_RECEIPT_WRITE_INVALID",
      )
      await expect(store.persistReceipt(attemptId, unresolvedReceipt)).rejects.toThrow(
        "DOCKER_RECEIPT_WRITE_INVALID",
      )
      await expect(store.persistStartIntent(attemptId)).rejects.toThrow(
        "DOCKER_CREATE_HISTORY_READ_ONLY",
      )
      await expect(store.persistCleanup(attemptId, null)).rejects.toThrow(
        "DOCKER_CREATE_HISTORY_READ_ONLY",
      )
      for (const name of [
        "20-start-intended.json",
        "30-terminal-observed.json",
        "receipt.json",
        "50-container-cleaned.json",
      ])
        await expect(readFile(join(directory, name))).rejects.toMatchObject({ code: "ENOENT" })

      const containerId = "b".repeat(64)
      const historicalSnapshot = await store.inspect(attemptId)
      if (historicalSnapshot === null) throw new Error("historical snapshot missing")
      const historicalOutcome = sealContainerCreateOutcome(
        historicalSnapshot,
        containerId,
        calls,
        true,
      )
      await writeFile(
        join(directory, "06-container-create-outcome.json"),
        `${canonicalJson(historicalOutcome)}\n`,
        { mode: 0o600 },
      )
      await expect(
        store.persistContainer(attemptId, {
          schema: "goppi.docker_container_created.v1",
          container_id: containerId,
          container_name: reservation.container_name,
          image_id: reservation.image_id,
        }),
      ).rejects.toThrow("DOCKER_CREATE_HISTORY_READ_ONLY")
      await expect(readFile(join(directory, "10-container-created.json"))).rejects.toMatchObject({
        code: "ENOENT",
      })
      await writeFile(
        join(directory, "10-container-created.json"),
        `${canonicalJson({
          schema: "goppi.docker_container_created.v1",
          container_id: containerId,
          container_name: reservation.container_name,
          image_id: reservation.image_id,
        })}\n`,
        { mode: 0o600 },
      )
      const receipt = sealDockerProcessReceipt({
        schema: "goppi.docker_process_receipt.v1",
        evidence_class: "trusted_local_operator_observation",
        attempt_id: attemptId,
        request_digest: reservation.request_digest,
        image_repo_digest: reservation.image_repo_digest,
        image_id: reservation.image_id,
        platform: reservation.platform,
        architecture: reservation.architecture,
        container_id: containerId,
        termination_reason: "interrupted_before_start",
        exit_code: null,
        oom_killed: false,
        output_available: false,
        stdout_digest: null,
        stderr_digest: null,
        observed_started_at: null,
        observed_finished_at: "2026-11-25T00:00:00.000Z",
        duration_ms: null,
      })
      expect((await store.inspect(attemptId))?.containerCreateOutcome).toMatchObject({
        calls,
        adopted: true,
        container_id: containerId,
      })
      await expect(store.persistTerminalObserved(attemptId, receipt)).rejects.toThrow(
        "DOCKER_RECEIPT_WRITE_INVALID",
      )
      await expect(store.persistReceipt(attemptId, receipt)).rejects.toThrow(
        "DOCKER_RECEIPT_WRITE_INVALID",
      )
      await expect(store.persistStartIntent(attemptId)).rejects.toThrow(
        "DOCKER_CREATE_HISTORY_READ_ONLY",
      )
      await expect(store.persistCleanup(attemptId, containerId)).rejects.toThrow(
        "DOCKER_CREATE_HISTORY_READ_ONLY",
      )
      await expect(store.reserveRecovery(attemptId)).rejects.toThrow(
        "DOCKER_CREATE_HISTORY_READ_ONLY",
      )
      expect(
        (await readdir(directory)).filter((name) => name.startsWith("recovery-")).sort(),
      ).toEqual([])
      await expect(readFile(join(directory, "50-container-cleaned.json"))).rejects.toMatchObject({
        code: "ENOENT",
      })

      await rm(join(directory, "05-container-create-intent-00000001.json"))
      await expect(store.inspect(attemptId)).rejects.toThrow(
        "DOCKER_CONTAINER_CREATE_INTENT_INVALID",
      )
    },
  )

  it("does not publish a second intent when duplicate writes race", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-docker-create-intent-race-"))
    roots.add(root)
    const attemptId = "create-intent-race"
    const store = await createDockerAttemptStore(root)
    await store.reserve(reservationInput(attemptId, store.projectScopeId), DAEMON_BINDING)

    const attempts = await Promise.allSettled([
      store.persistContainerCreateIntent(attemptId),
      store.persistContainerCreateIntent(attemptId),
    ])
    expect(attempts.filter((attempt) => attempt.status === "fulfilled")).toHaveLength(1)
    expect(attempts.filter((attempt) => attempt.status === "rejected")).toHaveLength(1)
    expect(
      (await store.inspect(attemptId))?.containerCreateIntents.map((intent) => intent.ordinal),
    ).toEqual([1])
    expect(
      (await readdir(join(root, ".goppi/docker-attempts", attemptId))).filter((entry) =>
        entry.startsWith("05-container-create-intent-"),
      ),
    ).toEqual(["05-container-create-intent-00000001.json"])
  })

  it("retains owner-bound create adoption metadata across a checkpoint-only crash", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-docker-create-outcome-crash-"))
    roots.add(root)
    const attemptId = "create-outcome-crash"
    const store = await createDockerAttemptStore(root)
    const reservation = reservationInput(attemptId, store.projectScopeId)
    await store.reserve(reservation, DAEMON_BINDING)
    await store.persistContainerCreateIntent(attemptId)
    const checkpoint = {
      schema: "goppi.docker_container_created.v1" as const,
      container_id: "f".repeat(64),
      container_name: reservation.container_name,
      image_id: reservation.image_id,
    }

    await expect(store.persistContainer(attemptId, checkpoint)).rejects.toThrow(
      "DOCKER_CONTAINER_CREATE_OUTCOME_REQUIRED",
    )
    await store.persistContainerCreateOutcome(attemptId, {
      container_id: checkpoint.container_id,
      calls: 1,
      adopted: true,
    })
    await store.persistContainer(attemptId, checkpoint)

    const recovery = await openDockerAttemptReader(root)
    const snapshot = await recovery.inspect(attemptId)
    expect(snapshot).toMatchObject({
      container: checkpoint,
      containerCreateOutcome: {
        owner_instance_id: store.owner.instance_id,
        reservation_envelope_digest: expect.any(String),
        daemon_binding: DAEMON_BINDING,
        container_id: checkpoint.container_id,
        calls: 1,
        adopted: true,
      },
      terminalObserved: null,
      receipt: null,
    })
    expect(
      await readFile(
        join(root, ".goppi/docker-attempts", attemptId, "06-container-create-outcome.json"),
        "utf8",
      ),
    ).toBe(`${canonicalJson(snapshot?.containerCreateOutcome)}\n`)

    const outcomePath = join(
      root,
      ".goppi/docker-attempts",
      attemptId,
      "06-container-create-outcome.json",
    )
    const storedOutcome = JSON.parse(await readFile(outcomePath, "utf8")) as Record<string, unknown>
    const { content_digest: _oldDigest, ...outcomePayload } = storedOutcome
    const forgedPayload = { ...outcomePayload, owner_instance_id: "other-owner" }
    await writeFile(
      outcomePath,
      `${canonicalJson({
        ...forgedPayload,
        content_digest: calculateLengthPrefixedSha256([
          "goppi:docker-container-create-outcome:v1",
          canonicalJson(forgedPayload),
        ]),
      })}\n`,
    )
    await expect(recovery.inspect(attemptId)).rejects.toThrow(
      "DOCKER_CONTAINER_CREATE_OUTCOME_INVALID",
    )
  })

  it("keeps create adoption metadata outside the strict v1 receipt", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-docker-create-intent-receipt-write-"))
    roots.add(root)
    const attemptId = "create-intent-receipt-write"
    const store = await createDockerAttemptStore(root)
    const reservation = reservationInput(attemptId, store.projectScopeId)
    await store.reserve(reservation, DAEMON_BINDING)
    const receipt = sealDockerProcessReceipt({
      schema: "goppi.docker_process_receipt.v1",
      evidence_class: "trusted_local_operator_observation",
      attempt_id: attemptId,
      request_digest: reservation.request_digest,
      image_repo_digest: reservation.image_repo_digest,
      image_id: reservation.image_id,
      platform: reservation.platform,
      architecture: reservation.architecture,
      container_id: null,
      termination_reason: "interrupted_before_start",
      exit_code: null,
      oom_killed: false,
      output_available: false,
      stdout_digest: null,
      stderr_digest: null,
      observed_started_at: null,
      observed_finished_at: "2026-11-25T00:00:00.000Z",
      duration_ms: null,
    })
    const { content_digest: _digest, ...receiptPayload } = receipt
    const invalidReceipt = sealDockerProcessReceiptFixture({
      ...receiptPayload,
      container_create: { calls: 2, adopted: true },
    } as never)

    await expect(
      store.persistTerminalObserved(attemptId, invalidReceipt as DockerProcessReceipt),
    ).rejects.toThrow("DOCKER_RECEIPT_INVALID")
  })

  it("keeps a published intent exhausted after its write acknowledgement is lost", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-docker-create-intent-uncertain-"))
    roots.add(root)
    const attemptId = "create-intent-uncertain"
    const store = await createDockerAttemptStore(root)
    await store.reserve(reservationInput(attemptId, store.projectScopeId), DAEMON_BINDING)
    const original = immutableArtifacts.writeImmutableProjectJson
    const write = vi.spyOn(immutableArtifacts, "writeImmutableProjectJson")
    write.mockImplementationOnce(async (...args) => {
      await original(...args)
      throw new Error("create-intent acknowledgement lost after publication")
    })

    try {
      await expect(store.persistContainerCreateIntent(attemptId)).rejects.toThrow(
        "create-intent acknowledgement lost after publication",
      )
    } finally {
      write.mockRestore()
    }
    await expect(store.persistContainerCreateIntent(attemptId)).rejects.toThrow(
      "DOCKER_CONTAINER_CREATE_INTENT_EXHAUSTED",
    )
    expect(
      (await store.inspect(attemptId))?.containerCreateIntents.map((intent) => intent.ordinal),
    ).toEqual([1])
  })

  it.each(["daemon_binding", "reservation_envelope_digest"] as const)(
    "rejects a create intent with a changed %s",
    async (field) => {
      const root = await mkdtemp(join(tmpdir(), "goppi-docker-create-intent-binding-"))
      roots.add(root)
      const attemptId = `create-intent-${field}`
      const store = await createDockerAttemptStore(root)
      await store.reserve(reservationInput(attemptId, store.projectScopeId), DAEMON_BINDING)
      await store.persistContainerCreateIntent(attemptId)

      const path = join(
        root,
        ".goppi/docker-attempts",
        attemptId,
        "05-container-create-intent-00000001.json",
      )
      const stored = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>
      const { content_digest: _contentDigest, ...payload } = stored
      const changed =
        field === "daemon_binding"
          ? {
              ...payload,
              daemon_binding: { context_name: DAEMON_BINDING.context_name, engine_id: "other" },
            }
          : { ...payload, reservation_envelope_digest: `sha256:${"0".repeat(64)}` }
      const contentDigest = calculateLengthPrefixedSha256([
        "goppi:docker-container-create-intent:v1",
        canonicalJson(changed),
      ])
      await writeFile(path, `${canonicalJson({ ...changed, content_digest: contentDigest })}\n`)

      await expect(store.inspect(attemptId)).rejects.toThrow(
        "DOCKER_CONTAINER_CREATE_INTENT_INVALID",
      )
    },
  )

  it("refuses create intents after the container checkpoint", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-docker-create-intent-order-"))
    roots.add(root)
    const attemptId = "create-intent-order"
    const store = await createDockerAttemptStore(root)
    const reservation = reservationInput(attemptId, store.projectScopeId)
    await store.reserve(reservation, DAEMON_BINDING)
    await store.persistContainerCreateIntent(attemptId)
    await store.persistContainerCreateOutcome(attemptId, {
      container_id: "a".repeat(64),
      calls: 1,
      adopted: false,
    })
    await store.persistContainer(attemptId, {
      schema: "goppi.docker_container_created.v1",
      container_id: "a".repeat(64),
      container_name: reservation.container_name,
      image_id: reservation.image_id,
    })

    await expect(store.persistContainerCreateIntent(attemptId)).rejects.toThrow(
      "DOCKER_CONTAINER_CREATE_INTENT_INVALID",
    )
  })

  it("journals why a v1 container never started only before its terminal record, as its step", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-docker-unstarted-cause-"))
    roots.add(root)
    const attemptId = "unstarted-cause"
    const store = await createDockerAttemptStore(root)
    const reservation = reservationInput(attemptId, store.projectScopeId)
    await store.reserve(reservation, DAEMON_BINDING)
    await store.persistContainer(attemptId, {
      schema: "goppi.docker_container_created.v1",
      container_id: "a".repeat(64),
      container_name: reservation.container_name,
      image_id: reservation.image_id,
    })
    const cause = {
      schema: "goppi.docker_unstarted_cause.v1",
      step: "event_watch",
      reason: "watcher_ended_before_create",
      event: null,
      cli_end: "completed",
      exit_code: 1,
      code: null,
    } as const
    // A start-only step is refused before a start was intended, as is a step the reason is not, and
    // anything but a code where a code goes: Docker's own text is never journaled.
    for (const wrong of [
      { ...cause, step: "attached_start", reason: "start_not_reported" },
      { ...cause, step: "look" },
      { ...cause, cli_end: "spawn_error", exit_code: null, code: "error during connect: /tmp/x" },
      { ...cause, exit_code: null },
      { ...cause, event: "ended" },
      { ...cause, detail: "exit 1: Error response from daemon: events unavailable" },
    ])
      await expect(
        store.persistUnstartedCause(attemptId, wrong as unknown as DockerUnstartedCause),
      ).rejects.toThrow("DOCKER_UNSTARTED_CAUSE_INVALID")
    await store.persistUnstartedCause(attemptId, cause)
    const path = join(root, ".goppi/docker-attempts", attemptId, "27-unstarted-cause.json")
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual(cause)
    expect(await store.inspect(attemptId)).toMatchObject({ startIntended: false })
    // A record that claims a start was sent, with none intended, fails the journal's read.
    await rm(path)
    await writeFile(
      path,
      `${canonicalJson({ ...cause, step: "attached_start", reason: "start_not_reported" })}\n`,
      { mode: 0o600 },
    )
    await expect(store.inspect(attemptId)).rejects.toThrow("DOCKER_UNSTARTED_CAUSE_INVALID")
  })

  it("marks a cause it could not journal with its step and a failure code, before the terminal record", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-docker-unstarted-unrecorded-"))
    roots.add(root)
    const attemptId = "unstarted-unrecorded"
    const store = await createDockerAttemptStore(root)
    await store.reserve(reservationInput(attemptId, store.projectScopeId), DAEMON_BINDING)
    const mark = {
      schema: "goppi.docker_unstarted_cause_unrecorded.v1",
      step: "look",
      reason: "container_missing",
      code: "EIO",
    } as const
    for (const wrong of [
      { ...mark, step: "event_watch" },
      { ...mark, code: "EIO: i/o error, write" },
    ] as const)
      await expect(store.persistUnstartedCauseUnrecorded(attemptId, wrong)).rejects.toThrow(
        "DOCKER_UNSTARTED_CAUSE_UNRECORDED_INVALID",
      )
    await store.persistUnstartedCauseUnrecorded(attemptId, mark)
    const path = join(
      root,
      ".goppi/docker-attempts",
      attemptId,
      "28-unstarted-cause-unrecorded.json",
    )
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual(mark)
    expect(await store.inspect(attemptId)).toMatchObject({ receipt: null })
    // A mark carrying text instead of a code fails the journal's read.
    await rm(path)
    await writeFile(path, `${canonicalJson({ ...mark, code: "/tmp/x" })}\n`, { mode: 0o600 })
    await expect(store.inspect(attemptId)).rejects.toThrow(
      "DOCKER_UNSTARTED_CAUSE_UNRECORDED_INVALID",
    )
  })

  it("publishes daemon binding atomically while retaining historical direct reservations", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-docker-bound-reservation-"))
    roots.add(root)
    const store = await createDockerAttemptStore(root)
    const input = reservationInput("bound-attempt", store.projectScopeId)
    await store.reserve(input, DAEMON_BINDING)
    const path = join(root, ".goppi/docker-attempts/bound-attempt/00-reserved.json")
    const bytes = await readFile(path, "utf8")
    const record = JSON.parse(bytes) as Record<string, unknown>
    expect(record).toMatchObject({
      schema: "goppi.docker_attempt_reservation_bound.v1",
      reservation: { schema: "goppi.docker_attempt_reservation.v1" },
      daemon_binding: DAEMON_BINDING,
    })
    expect((await store.inspect("bound-attempt"))?.daemonBinding).toEqual(DAEMON_BINDING)

    await writeFile(path, bytes.replace("engine-a", "engine-b"))
    await expect(store.inspect("bound-attempt")).rejects.toThrow("DOCKER_RESERVATION_INVALID")

    await store.reserve(reservationInput("historical-attempt", store.projectScopeId))
    expect((await store.inspect("historical-attempt"))?.daemonBinding).toBeNull()
    const historical = JSON.parse(
      await readFile(
        join(root, ".goppi/docker-attempts/historical-attempt/00-reserved.json"),
        "utf8",
      ),
    ) as Record<string, unknown>
    expect(historical["schema"]).toBe("goppi.docker_attempt_reservation.v1")

    let confirmations = 0
    await expect(
      store.reserve(
        reservationInput("binding-changed", store.projectScopeId),
        DAEMON_BINDING,
        async () => {
          confirmations += 1
          return false
        },
      ),
    ).rejects.toThrow("DOCKER_DAEMON_BINDING_MISMATCH")
    expect(confirmations).toBe(1)
    expect(await hasDockerAttemptState(root, "binding-changed")).toBe(false)

    const ready = await store.reserve(
      reservationInput("mutation-ready", store.projectScopeId),
      DAEMON_BINDING,
    )
    expect(ready.kind).toBe("reserved")
    if (ready.kind !== "reserved") return
    await expect(
      store.confirmFirstMutation("mutation-ready", ready.reservation, DAEMON_BINDING),
    ).resolves.toBe(true)
    await expect(store.reserveRecovery("mutation-ready")).resolves.toBe("reserved")
    await expect(
      store.confirmFirstMutation("mutation-ready", ready.reservation, DAEMON_BINDING),
    ).resolves.toBe(false)
    await store.releaseRecovery("mutation-ready")
    await expect(
      store.confirmFirstMutation("mutation-ready", ready.reservation, DAEMON_BINDING),
    ).resolves.toBe(true)
  })

  it("uses bound-v2 and requires an immutable run observation before later attempt records", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-docker-attempt-observation-"))
    roots.add(root)
    const store = await createDockerAttemptStore(root)
    const request = taskWorldAttemptRequest()
    const validated = validateTaskWorldDockerRequestV4(request)
    expect(validated.ok).toBe(true)
    if (!validated.ok) return
    await store.reserveTaskWorldCalibration(
      {
        attempt_id: request.attempt_id,
        request_digest: validated.requestDigest,
        image_repo_digest: request.image_repo_digest,
        image_id: `sha256:${"b".repeat(64)}`,
        platform: "linux",
        architecture: "amd64",
        container_name: "goppi-v4-attempt",
        project_scope_id: store.projectScopeId,
        request,
      },
      DAEMON_BINDING,
    )
    const reservedPath = join(
      root,
      ".goppi/docker-attempts",
      request.attempt_id,
      "00-reserved.json",
    )
    const reserved = JSON.parse(await readFile(reservedPath, "utf8")) as Record<string, unknown>
    expect(reserved).toMatchObject({
      schema: "goppi.docker_attempt_reservation_bound.v2",
      journal_profile: "task_world_attempt_run_observation.v2",
      daemon_binding: DAEMON_BINDING,
    })
    const snapshot = await store.inspect(request.attempt_id)
    expect(snapshot).toMatchObject({
      journalProfile: "task_world_attempt_run_observation.v2",
      reservationEnvelopeDigest: reserved["content_digest"],
      runObserved: null,
    })
    await store.persistContainer(request.attempt_id, {
      schema: "goppi.docker_container_created.v1",
      container_id: "c".repeat(64),
      container_name: "goppi-v4-attempt",
      image_id: `sha256:${"b".repeat(64)}`,
    })
    await store.persistMountCheck(
      request.attempt_id,
      sealTaskWorldCalibrationMountCheckpoint({
        schema: "goppi.task_world_calibration_mount_checked.v1",
        container_id: "c".repeat(64),
        workspace_source: request.workspace.canonical_path,
        workspace_target: "/work",
        workspace_rw: false,
        test_source: request.test.canonical_path,
        test_target: "/goppi/acceptance/test.mjs",
        test_rw: false,
        git_tmpfs: "ro,nosuid,nodev,size=1048576,mode=0555",
        user: "65532:65532",
        network: "none",
        readonly_rootfs: true,
        memory_bytes: request.limits.memory_bytes,
        nano_cpus: 1_000_000_000,
        pids: request.limits.pids,
      }),
    )
    await store.persistStartIntent(request.attempt_id)
    const receipt = completedReceipt(request, Buffer.alloc(0))
    const mountDigest = (await store.inspect(request.attempt_id))?.mountCheck?.content_digest
    if (mountDigest === undefined) throw new Error("mount checkpoint missing")
    const inputCheck = sealTaskWorldCalibrationInputCheck({
      schema: "goppi.task_world_calibration_input_check.v1",
      attempt_id: request.attempt_id,
      request_digest: validated.requestDigest,
      mount_check_digest: mountDigest,
      receipt_digest: receipt.content_digest,
      status: "input_unverified",
    })
    for (const write of [
      () => store.persistCalibrationOutput(request.attempt_id, capturedOutput()),
      () => store.persistTerminalObserved(request.attempt_id, receipt),
      () => store.persistReceipt(request.attempt_id, receipt),
      () => store.persistCleanup(request.attempt_id, "c".repeat(64)),
      () => store.persistCalibrationInputCheck(inputCheck),
    ])
      await expect(write()).rejects.toThrow("DOCKER_RUN_OBSERVATION_ORDER_INVALID")
    const journalPath = join(root, ".goppi/docker-attempts", request.attempt_id)
    // A lone 40 or 60 fails its required receipt binding before the missing-22 order check.
    const rawRecords: readonly (readonly [string, unknown, string])[] = [
      ["25-calibration-output.json", "opaque", "DOCKER_RUN_OBSERVATION_ORDER_INVALID"],
      [
        "30-terminal-observed.json",
        { schema: "goppi.docker_terminal_observed.v1", receipt },
        "DOCKER_RUN_OBSERVATION_ORDER_INVALID",
      ],
      ["receipt.json", receipt, "DOCKER_RUN_OBSERVATION_ORDER_INVALID"],
      [
        "40-receipt-persisted.json",
        { schema: "goppi.docker_receipt_persisted.v1", receipt_digest: receipt.content_digest },
        "DOCKER_RECEIPT_PERSISTED_INVALID",
      ],
      [
        "50-container-cleaned.json",
        { schema: "goppi.docker_container_cleaned.v1", container_id: "c".repeat(64) },
        "DOCKER_RUN_OBSERVATION_ORDER_INVALID",
      ],
      ["60-calibration-input-checked.json", inputCheck, "DOCKER_CALIBRATION_INPUT_CHECK_INVALID"],
    ]
    for (const [artifact, value, expectedError] of rawRecords) {
      await writeFile(
        join(journalPath, artifact),
        artifact === "25-calibration-output.json" ? "opaque\n" : `${canonicalJson(value)}\n`,
        { mode: 0o600 },
      )
      await expect(store.inspect(request.attempt_id), artifact).rejects.toThrow(expectedError)
      await rm(join(journalPath, artifact))
    }
    await store.persistRunObserved(request.attempt_id, {
      state: "started",
      basis: "docker_start_event",
    })
    await expect(
      store.persistRunObserved(request.attempt_id, {
        state: "unknown",
        basis: "start_status_unresolved",
      }),
    ).rejects.toThrow()
    const observedPath = join(journalPath, "22-run-observed.json")
    const observedBytes = await readFile(observedPath, "utf8")
    const forgedObserved = JSON.parse(observedBytes) as Record<string, unknown>
    forgedObserved["writer_owner_instance_id"] = "forged-owner"
    delete forgedObserved["content_digest"]
    forgedObserved["content_digest"] = calculateLengthPrefixedSha256([
      "goppi:docker-run-observed:v1",
      canonicalJson(forgedObserved),
    ])
    await writeFile(observedPath, `${canonicalJson(forgedObserved)}\n`)
    await expect(store.inspect(request.attempt_id)).rejects.toThrow(
      "DOCKER_RUN_OBSERVATION_INVALID",
    )
    await writeFile(observedPath, observedBytes)
    const outputPath = join(
      root,
      ".goppi/docker-attempts",
      request.attempt_id,
      "25-calibration-output.json",
    )
    await writeFile(outputPath, Buffer.alloc(request.limits.output_bytes + 1, 0xff))
    await chmod(outputPath, 0o600)
    await expect(store.inspect(request.attempt_id)).resolves.toMatchObject({
      runObserved: { state: "started" },
    })
    await rm(outputPath)
    await store.persistTerminalObserved(request.attempt_id, receipt)
    await store.persistReceipt(request.attempt_id, receipt)
    expect((await store.inspect(request.attempt_id))?.runObserved).toMatchObject({
      writer_kind: "reservation_owner",
      state: "started",
      basis: "docker_start_event",
      container_id: "c".repeat(64),
      image_id: `sha256:${"b".repeat(64)}`,
    })
    const persistedPath = join(
      root,
      ".goppi/docker-attempts",
      request.attempt_id,
      "40-receipt-persisted.json",
    )
    await writeFile(
      persistedPath,
      `${canonicalJson({ schema: "goppi.docker_receipt_persisted.v1", receipt_digest: `sha256:${"f".repeat(64)}` })}\n`,
    )
    await expect(store.inspect(request.attempt_id)).rejects.toThrow(
      "DOCKER_RECEIPT_PERSISTED_INVALID",
    )
  })

  it.each([
    ["calibration", taskWorldCalibrationRequest, "task_world_calibration_pre_mount_closure.v1"],
    ["attempt", taskWorldAttemptRequest, "task_world_attempt_run_observation.v2"],
  ] as const)(
    "binds the new %s profile to its v4 operation",
    async (_kind, makeRequest, profile) => {
      const root = await mkdtemp(join(tmpdir(), "goppi-v4-profile-pair-"))
      roots.add(root)
      const store = await createDockerAttemptStore(root)
      const request = makeRequest()
      const validated = validateTaskWorldDockerRequestV4(request)
      if (!validated.ok) throw new Error(validated.code)
      await store.reserveTaskWorldCalibration(
        {
          attempt_id: request.attempt_id,
          request_digest: validated.requestDigest,
          image_repo_digest: request.image_repo_digest,
          image_id: `sha256:${"b".repeat(64)}`,
          platform: "linux",
          architecture: "amd64",
          container_name: "goppi-profile-pair",
          project_scope_id: store.projectScopeId,
          request,
        },
        DAEMON_BINDING,
      )
      const path = join(root, ".goppi/docker-attempts", request.attempt_id, "00-reserved.json")
      const bytes = await readFile(path, "utf8")
      const record = JSON.parse(bytes) as Record<string, unknown>
      expect(record).toMatchObject({
        schema: "goppi.docker_attempt_reservation_bound.v2",
        journal_profile: profile,
      })
      expect((await store.inspect(request.attempt_id))?.journalProfile).toBe(profile)
      expect(await readFile(path, "utf8")).toBe(bytes)
      if (profile === "task_world_calibration_pre_mount_closure.v1") {
        await expect(
          store.persistRunObserved(request.attempt_id, {
            state: "unknown",
            basis: "start_status_unresolved",
          }),
        ).rejects.toThrow("DOCKER_RUN_OBSERVATION_INVALID")
        await expect(
          readFile(
            join(root, ".goppi/docker-attempts", request.attempt_id, "22-run-observed.json"),
          ),
        ).rejects.toMatchObject({ code: "ENOENT" })
      }

      const wrongProfile =
        profile === "task_world_attempt_run_observation.v2"
          ? "task_world_calibration_pre_mount_closure.v1"
          : "task_world_attempt_run_observation.v2"
      const { content_digest: _digest, ...payload } = record
      const forgedPayload = { ...payload, journal_profile: wrongProfile }
      await writeFile(
        path,
        `${canonicalJson({
          ...forgedPayload,
          content_digest: calculateLengthPrefixedSha256([
            "goppi:docker-attempt-reservation-bound:v2",
            canonicalJson(forgedPayload),
          ]),
        })}\n`,
      )
      await expect(store.inspect(request.attempt_id)).rejects.toThrow("DOCKER_RESERVATION_INVALID")
    },
  )

  it.each([
    ["calibration", taskWorldCalibrationRequest, "bound-v1"],
    ["attempt", taskWorldAttemptRequest, "attempt-profile-v1"],
  ] as const)(
    "reads historical %s reservation bytes without rewriting them",
    async (_kind, makeRequest, legacy) => {
      const root = await mkdtemp(join(tmpdir(), "goppi-v4-historical-profile-"))
      roots.add(root)
      const store = await createDockerAttemptStore(root)
      const request = makeRequest()
      const validated = validateTaskWorldDockerRequestV4(request)
      if (!validated.ok) throw new Error(validated.code)
      await store.reserveTaskWorldCalibration(
        {
          attempt_id: request.attempt_id,
          request_digest: validated.requestDigest,
          image_repo_digest: request.image_repo_digest,
          image_id: `sha256:${"b".repeat(64)}`,
          platform: "linux",
          architecture: "amd64",
          container_name: "goppi-historical-profile",
          project_scope_id: store.projectScopeId,
          request,
        },
        DAEMON_BINDING,
      )
      const journal = join(root, ".goppi/docker-attempts", request.attempt_id)
      const path = join(journal, "00-reserved.json")
      const before = await readFile(path, "utf8")
      const record = JSON.parse(before) as Record<string, unknown>
      if (record["schema"] !== "goppi.docker_attempt_reservation_bound.v2")
        throw new Error("new v4 reservation must be bound-v2")
      const unsigned =
        legacy === "bound-v1"
          ? {
              schema: "goppi.docker_attempt_reservation_bound.v1",
              reservation: record["reservation"],
              daemon_binding: DAEMON_BINDING,
            }
          : {
              schema: "goppi.docker_attempt_reservation_bound.v2",
              reservation: record["reservation"],
              daemon_binding: DAEMON_BINDING,
              journal_profile: "task_world_attempt_run_observation.v1",
            }
      const domain =
        legacy === "bound-v1"
          ? "goppi:docker-attempt-reservation-bound:v1"
          : "goppi:docker-attempt-reservation-bound:v2"
      const bytes = `${canonicalJson({
        ...unsigned,
        content_digest: calculateLengthPrefixedSha256([domain, canonicalJson(unsigned)]),
      })}\n`
      await writeFile(path, bytes)
      await rebindDockerOwnerScopeFixture(journal, before)
      expect((await store.inspect(request.attempt_id))?.journalProfile).toBe(
        legacy === "bound-v1" ? null : "task_world_attempt_run_observation.v1",
      )
      expect(await readFile(path, "utf8")).toBe(bytes)
      await store.persistContainer(request.attempt_id, {
        schema: "goppi.docker_container_created.v1",
        container_id: "c".repeat(64),
        container_name: "goppi-historical-profile",
        image_id: `sha256:${"b".repeat(64)}`,
      })
      if (legacy === "attempt-profile-v1")
        await store.persistRunObserved(request.attempt_id, {
          state: "started",
          basis: "container_state_started",
        })
      const unknown = sealDockerProcessReceipt({
        schema: "goppi.docker_process_receipt.v1",
        evidence_class: "trusted_local_operator_observation",
        attempt_id: request.attempt_id,
        request_digest: validated.requestDigest,
        image_repo_digest: request.image_repo_digest,
        image_id: `sha256:${"b".repeat(64)}`,
        platform: "linux",
        architecture: "amd64",
        container_id: "c".repeat(64),
        termination_reason: "outcome_unknown_after_start",
        exit_code: null,
        oom_killed: false,
        output_available: false,
        stdout_digest: null,
        stderr_digest: null,
        observed_started_at: "2026-11-13T00:00:00.000Z",
        observed_finished_at: "2026-11-13T00:00:01.000Z",
        duration_ms: 1_000,
      })
      await expect(store.persistTerminalObserved(request.attempt_id, unknown)).rejects.toThrow(
        "DOCKER_MOUNT_CHECK_REQUIRED",
      )
      await expect(readFile(join(journal, "30-terminal-observed.json"))).rejects.toMatchObject({
        code: "ENOENT",
      })
      expect(await readFile(path, "utf8")).toBe(bytes)
    },
  )

  it("binds a recovery run observation to its active persisted generation", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-docker-recovery-observation-"))
    roots.add(root)
    const original = await createDockerAttemptStore(root)
    const request = taskWorldAttemptRequest()
    const validated = validateTaskWorldDockerRequestV4(request)
    if (!validated.ok) throw new Error(validated.code)
    await original.reserveTaskWorldCalibration(
      {
        attempt_id: request.attempt_id,
        request_digest: validated.requestDigest,
        image_repo_digest: request.image_repo_digest,
        image_id: `sha256:${"b".repeat(64)}`,
        platform: "linux",
        architecture: "amd64",
        container_name: "goppi-v4-recovery",
        project_scope_id: original.projectScopeId,
        request,
      },
      DAEMON_BINDING,
    )
    const recovery = await createDockerAttemptStore(root)
    await expect(
      recovery.persistRunObserved(request.attempt_id, {
        state: "unknown",
        basis: "start_status_unresolved",
      }),
    ).rejects.toThrow("DOCKER_RECOVERY_RESERVATION_NOT_OWNED")
    await expect(recovery.reserveRecovery(request.attempt_id)).resolves.toBe("reserved")
    const directory = join(root, ".goppi/docker-attempts", request.attempt_id)
    expect(await readFile(join(directory, "recovery-00000000-reserved.json"), "utf8")).toBe(
      `${canonicalJson({
        schema: "goppi.docker_recovery_reservation.v2",
        generation: 0,
        owner: recovery.owner,
        pid_namespace_identity: PROCESS_PID_NAMESPACE_IDENTITY,
      })}\n`,
    )
    await recovery.persistRunObserved(request.attempt_id, {
      state: "unknown",
      basis: "start_status_unresolved",
    })
    expect((await recovery.inspect(request.attempt_id))?.runObserved).toMatchObject({
      writer_kind: "recovery_owner",
      recovery_generation: 0,
      writer_owner_instance_id: recovery.owner.instance_id,
      state: "unknown",
      basis: "start_status_unresolved",
    })
    await recovery.releaseRecovery(request.attempt_id)
    expect(await readFile(join(directory, "recovery-00000000-released.json"), "utf8")).toBe(
      `{"generation":0,"owner_instance_id":${JSON.stringify(recovery.owner.instance_id)},"schema":"goppi.docker_recovery_release.v1"}\n`,
    )
    expect((await recovery.inspect(request.attempt_id))?.runObserved?.state).toBe("unknown")
  })

  it("checks the original owner before recovery reads a bound-v2 run record", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-docker-recovery-authority-"))
    roots.add(root)
    const store = await createDockerAttemptStore(root)
    const request = taskWorldAttemptRequest()
    const validated = validateTaskWorldDockerRequestV4(request)
    if (!validated.ok) throw new Error(validated.code)
    await store.reserveTaskWorldCalibration(
      {
        attempt_id: request.attempt_id,
        request_digest: validated.requestDigest,
        image_repo_digest: request.image_repo_digest,
        image_id: `sha256:${"b".repeat(64)}`,
        platform: "linux",
        architecture: "amd64",
        container_name: "goppi-v4-owner-alive",
        project_scope_id: store.projectScopeId,
        request,
      },
      DAEMON_BINDING,
    )
    await writeFile(
      join(root, ".goppi/docker-attempts", request.attempt_id, "22-run-observed.json"),
      "not json\n",
    )
    const executor = createLocalDockerExecutor({
      projectRoot: root,
      workspaceRoot: root,
      dockerExecutable: process.execPath,
    })
    await expect(executor.recoverTaskWorldCalibration(request.attempt_id)).resolves.toMatchObject({
      kind: "unavailable",
      code: "OWNER_ALIVE",
    })
  })

  it("binds v3 request and mount policy before start without changing the v1 journal", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-docker-v3-store-"))
    roots.add(root)
    const store = await createDockerAttemptStore(root)
    const request = taskWorldRequest()
    const validated = validateTaskWorldDockerRequestV3(request)
    expect(validated.ok).toBe(true)
    if (!validated.ok) return
    const reservation = await store.reserveTaskWorld({
      attempt_id: request.attempt_id,
      request_digest: validated.requestDigest,
      image_repo_digest: request.image_repo_digest,
      image_id: `sha256:${"b".repeat(64)}`,
      platform: "linux",
      architecture: "amd64",
      container_name: "goppi-v3-store",
      project_scope_id: store.projectScopeId,
      request,
    })
    expect(reservation.kind).toBe("reserved")
    await expect(store.persistStartIntent(request.attempt_id)).rejects.toThrow(
      "DOCKER_MOUNT_CHECK_REQUIRED",
    )
    await store.persistContainer(request.attempt_id, {
      schema: "goppi.docker_container_created.v1",
      container_id: "c".repeat(64),
      container_name: "goppi-v3-store",
      image_id: `sha256:${"b".repeat(64)}`,
    })
    const checked = sealTaskWorldMountCheckpoint({
      schema: "goppi.task_world_mount_checked.v1",
      container_id: "c".repeat(64),
      source: request.workspace.canonical_path,
      target: "/work",
      rw: true,
      git_tmpfs: "ro,nosuid,nodev,size=1048576,mode=0555",
      user: "501:20",
      network: "none",
      readonly_rootfs: true,
      memory_bytes: request.limits.memory_bytes,
      nano_cpus: 1_000_000_000,
      pids: request.limits.pids,
    })
    await expect(
      store.persistMountCheck(request.attempt_id, { ...checked, source: "/other" }),
    ).rejects.toThrow("DOCKER_MOUNT_CHECK_INVALID")
    await store.persistMountCheck(request.attempt_id, checked)
    await store.persistStartIntent(request.attempt_id)
    expect((await store.inspect(request.attempt_id))?.mountCheck).toEqual(checked)

    const metadataReceipt = sealDockerProcessReceiptFixture({
      schema: "goppi.docker_process_receipt.v1",
      evidence_class: "trusted_local_operator_observation",
      attempt_id: request.attempt_id,
      request_digest: validated.requestDigest,
      image_repo_digest: request.image_repo_digest,
      image_id: `sha256:${"b".repeat(64)}`,
      platform: "linux",
      architecture: "amd64",
      container_id: "c".repeat(64),
      termination_reason: "interrupted_before_start",
      exit_code: null,
      oom_killed: false,
      output_available: false,
      stdout_digest: null,
      stderr_digest: null,
      observed_started_at: null,
      observed_finished_at: "2026-11-13T00:00:01.000Z",
      duration_ms: null,
      container_create: { calls: 1, adopted: true },
    } as never)
    const receiptPath = join(root, ".goppi/docker-attempts", request.attempt_id, "receipt.json")
    await writeFile(receiptPath, `${canonicalJson(metadataReceipt)}\n`, { mode: 0o600 })
    await expect(store.inspect(request.attempt_id)).rejects.toThrow("DOCKER_RECEIPT_INVALID")

    const path = join(root, ".goppi/docker-attempts", request.attempt_id, "00-reserved.json")
    const serialized = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>
    const requestValue = serialized["request"] as Record<string, unknown>
    serialized["request"] = { ...requestValue, profile: "forged" }
    await writeFile(path, `${canonicalJson(serialized)}\n`)
    await expect(
      openDockerAttemptReader(root).then((reader) => reader.inspect(request.attempt_id)),
    ).rejects.toThrow("DOCKER_RESERVATION_INVALID")
  })
  it("binds v4 two-readonly-mount policy before start and rejects a forged test source", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-docker-v4-store-"))
    roots.add(root)
    const store = await createDockerAttemptStore(root)
    const request = taskWorldCalibrationRequest()
    const validated = validateTaskWorldDockerRequestV4(request)
    expect(validated.ok).toBe(true)
    if (!validated.ok) return
    await store.reserveTaskWorldCalibration({
      attempt_id: request.attempt_id,
      request_digest: validated.requestDigest,
      image_repo_digest: request.image_repo_digest,
      image_id: `sha256:${"b".repeat(64)}`,
      platform: "linux",
      architecture: "amd64",
      container_name: "goppi-v4-store",
      project_scope_id: store.projectScopeId,
      request,
    })
    await expect(store.persistStartIntent(request.attempt_id)).rejects.toThrow(
      "DOCKER_MOUNT_CHECK_REQUIRED",
    )
    await store.persistContainer(request.attempt_id, {
      schema: "goppi.docker_container_created.v1",
      container_id: "c".repeat(64),
      container_name: "goppi-v4-store",
      image_id: `sha256:${"b".repeat(64)}`,
    })
    const completedWithoutMount = sealDockerProcessReceipt({
      schema: "goppi.docker_process_receipt.v1",
      evidence_class: "trusted_local_operator_observation",
      attempt_id: request.attempt_id,
      request_digest: validated.requestDigest,
      image_repo_digest: request.image_repo_digest,
      image_id: `sha256:${"b".repeat(64)}`,
      platform: "linux",
      architecture: "amd64",
      container_id: "c".repeat(64),
      termination_reason: "completed",
      exit_code: 0,
      oom_killed: false,
      output_available: false,
      stdout_digest: null,
      stderr_digest: null,
      observed_started_at: "2026-11-13T00:00:00.000Z",
      observed_finished_at: "2026-11-13T00:00:01.000Z",
      duration_ms: 1_000,
    })
    const preMountReceiptPath = join(
      root,
      ".goppi/docker-attempts",
      request.attempt_id,
      "receipt.json",
    )
    await writeFile(preMountReceiptPath, `${canonicalJson(completedWithoutMount)}\n`, {
      mode: 0o600,
    })
    await expect(store.inspect(request.attempt_id)).rejects.toThrow("DOCKER_MOUNT_CHECK_REQUIRED")
    await rm(preMountReceiptPath)
    const checked = sealTaskWorldCalibrationMountCheckpoint({
      schema: "goppi.task_world_calibration_mount_checked.v1",
      container_id: "c".repeat(64),
      workspace_source: request.workspace.canonical_path,
      workspace_target: "/work",
      workspace_rw: false,
      test_source: request.test.canonical_path,
      test_target: "/goppi/acceptance/test.mjs",
      test_rw: false,
      git_tmpfs: "ro,nosuid,nodev,size=1048576,mode=0555",
      user: "65532:65532",
      network: "none",
      readonly_rootfs: true,
      memory_bytes: request.limits.memory_bytes,
      nano_cpus: 1_000_000_000,
      pids: request.limits.pids,
    })
    await expect(
      store.persistMountCheck(request.attempt_id, { ...checked, test_source: "/other" }),
    ).rejects.toThrow("DOCKER_MOUNT_CHECK_INVALID")
    await store.persistMountCheck(request.attempt_id, checked)
    await store.persistStartIntent(request.attempt_id)
    expect((await store.inspect(request.attempt_id))?.mountCheck).toEqual(checked)
    const written = capturedOutput("calibration result\n")
    await store.persistCalibrationOutput(request.attempt_id, written)
    // Output is stored as its bytes (v2); valid UTF-8 keeps the digests a v1 record had.
    const outputPath = join(
      root,
      ".goppi/docker-attempts",
      request.attempt_id,
      "25-calibration-output.json",
    )
    expect(await readFile(outputPath, "utf8")).toBe(CALIBRATION_OUTPUT_V2_BYTES)
    // It is read only once a receipt vouches for it.
    const early = await openDockerAttemptReader(root)
    const beforeReceipt = await early.inspect(request.attempt_id)
    if (beforeReceipt === null) throw new Error("the run's journal is readable")
    await expect(early.readCalibrationOutput(request.attempt_id)).resolves.toBeNull()
    const receipt = sealDockerProcessReceipt({
      schema: "goppi.docker_process_receipt.v1",
      evidence_class: "trusted_local_operator_observation",
      attempt_id: request.attempt_id,
      request_digest: validated.requestDigest,
      image_repo_digest: request.image_repo_digest,
      image_id: `sha256:${"b".repeat(64)}`,
      platform: "linux",
      architecture: "amd64",
      container_id: "c".repeat(64),
      termination_reason: "completed",
      exit_code: 0,
      oom_killed: false,
      output_available: true,
      stdout_digest: calculateLengthPrefixedSha256([
        "goppi:docker-stdout:v1",
        "calibration result\n",
      ]),
      stderr_digest: calculateLengthPrefixedSha256(["goppi:docker-stderr:v1", ""]),
      observed_started_at: "2026-11-13T00:00:00.000Z",
      observed_finished_at: "2026-11-13T00:00:01.000Z",
      duration_ms: 1_000,
    })
    await store.persistTerminalObserved(request.attempt_id, receipt)
    await store.persistReceipt(request.attempt_id, receipt)
    expect(await storedBytes(store, request.attempt_id)).toEqual(outputBytes(written))
    const evidenceReader = await openDockerAttemptReader(root)
    const evidence = await evidenceReader.inspectEvidence(request.attempt_id)
    expect(evidence.kind).toBe("present")
    if (evidence.kind !== "present") throw new Error("v4 evidence should be present")
    expect(evidence.artifacts.calibration_output.state).toBe("present")
    if (evidence.artifacts.calibration_output.state !== "present")
      throw new Error("v4 calibration output should be present")
    expect(outputBytes(evidence.artifacts.calibration_output.value)).toEqual(outputBytes(written))
    expect(evidence.record_digests).toContainEqual({
      path: `.goppi/docker-attempts/${request.attempt_id}/25-calibration-output.json`,
      state: "present",
      sha256: `sha256:${createHash("sha256")
        .update(CALIBRATION_OUTPUT_V2_BYTES, "utf8")
        .digest("hex")}`,
    })
    // A caller that just inspected the run passes that snapshot and reads the same vouched bytes,
    // without reading the journal again; another run's snapshot is refused.
    const reader = await openDockerAttemptReader(root)
    const snapshot = await reader.inspect(request.attempt_id)
    if (snapshot === null) throw new Error("the run's journal is readable")
    const known = await reader.readCalibrationOutput(request.attempt_id, snapshot)
    expect(known === null ? null : outputBytes(known)).toEqual(outputBytes(written))
    const otherId = `${request.attempt_id.slice(0, -1)}${request.attempt_id.endsWith("0") ? "1" : "0"}`
    await expect(reader.readCalibrationOutput(otherId, snapshot)).rejects.toThrow(
      "DOCKER_CALIBRATION_OUTPUT_ATTEMPT_INVALID",
    )
    // Only a snapshot the same reader returned is reused: not another reader's, nor a copy.
    const other = await openDockerAttemptReader(root)
    let refusal: unknown
    try {
      await other.readCalibrationOutput(request.attempt_id, snapshot)
    } catch (error) {
      refusal = error
    }
    expect(refusal).toBeInstanceOf(TypeError)
    if (!(refusal instanceof TypeError)) throw new Error("foreign snapshot should be refused")
    expect(refusal.message).toBe("DOCKER_CALIBRATION_OUTPUT_ATTEMPT_INVALID")
    expect(refusal.cause).toBeInstanceOf(TypeError)
    if (!(refusal.cause instanceof TypeError))
      throw new Error("snapshot refusal cause should survive")
    expect(refusal.cause.message).toBe("DOCKER_ATTEMPT_SNAPSHOT_INVALID")
    expect(dockerSnapshotRefused(refusal)).toBe(true)
    for (const [target, foreign] of [
      [other, snapshot],
      [reader, { ...snapshot }],
    ] as const)
      await expect(target.readCalibrationOutput(request.attempt_id, foreign)).rejects.toThrow(
        "DOCKER_CALIBRATION_OUTPUT_ATTEMPT_INVALID",
      )
    // A snapshot taken before the receipt answers as that journal did: nothing vouched yet.
    await expect(early.readCalibrationOutput(request.attempt_id, beforeReceipt)).resolves.toBeNull()
    // A record written before output was kept as bytes reads as the same bytes.
    await writeFile(outputPath, CALIBRATION_OUTPUT_V1_BYTES)
    expect(await storedBytes(store, request.attempt_id)).toEqual(outputBytes(written))
    const inputCheck = sealTaskWorldCalibrationInputCheck({
      schema: "goppi.task_world_calibration_input_check.v1",
      attempt_id: request.attempt_id,
      request_digest: validated.requestDigest,
      mount_check_digest: checked.content_digest,
      receipt_digest: receipt.content_digest,
      status: "matches_request",
    })
    await store.persistCalibrationInputCheck(inputCheck)
    expect((await store.inspect(request.attempt_id))?.calibrationInputCheck).toEqual(inputCheck)
    const checkPath = join(
      root,
      ".goppi/docker-attempts",
      request.attempt_id,
      "60-calibration-input-checked.json",
    )
    const checkBytes = await readFile(checkPath, "utf8")
    await writeFile(checkPath, checkBytes.replace("matches_request", "marker_missing"))
    await expect(store.inspect(request.attempt_id)).rejects.toThrow(
      "DOCKER_CALIBRATION_INPUT_CHECK_INVALID",
    )
    await writeFile(checkPath, checkBytes)
    const path = join(root, ".goppi/docker-attempts", request.attempt_id, "00-reserved.json")
    const serialized = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>
    const requestValue = serialized["request"] as Record<string, unknown>
    serialized["request"] = { ...requestValue, profile: "forged" }
    await writeFile(path, `${canonicalJson(serialized)}\n`)
    await expect(
      openDockerAttemptReader(root).then((reader) => reader.inspect(request.attempt_id)),
    ).rejects.toThrow("DOCKER_RESERVATION_INVALID")
  })
  it("rethrows retryable calibration-output evidence reads and marks invalid records", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-docker-v4-evidence-retry-"))
    roots.add(root)
    const store = await createDockerAttemptStore(root)
    const request = taskWorldCalibrationRequest()
    await startedCalibration(store, request)
    await store.persistCalibrationOutput(request.attempt_id, capturedOutput("calibration output\n"))
    const outputPath = join(
      root,
      ".goppi/docker-attempts",
      request.attempt_id,
      "25-calibration-output.json",
    )

    await chmod(outputPath, 0o000)
    try {
      await expect(
        openDockerAttemptReader(root).then((reader) => reader.inspectEvidence(request.attempt_id)),
      ).rejects.toMatchObject({ code: "EACCES", syscall: expect.any(String) })
    } finally {
      await chmod(outputPath, 0o600)
    }

    await writeFile(outputPath, "not json\n")
    const evidence = await (await openDockerAttemptReader(root)).inspectEvidence(request.attempt_id)
    expect(evidence.kind).toBe("present")
    expect(evidence.artifacts.calibration_output).toMatchObject({
      state: "invalid",
      value: null,
      sha256: null,
    })
  })

  it("rethrows retryable run-journal output evidence reads and marks invalid records", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-docker-v4-run-output-retry-"))
    roots.add(root)
    const store = await createDockerAttemptStore(root)
    const request = taskWorldAttemptRequest()
    await startedCalibration(store, request, DAEMON_BINDING)
    await store.persistRunObserved(request.attempt_id, {
      state: "started",
      basis: "docker_start_event",
    })
    await store.persistCalibrationOutput(request.attempt_id, capturedOutput("attempt output\n"))
    expect((await store.inspect(request.attempt_id))?.journalProfile).toBe(
      "task_world_attempt_run_observation.v2",
    )
    expect(
      (await readdir(join(root, ".goppi/docker-attempts", request.attempt_id)))
        .filter((name) => /^(00|01|10|15|20|22|25)-/u.test(name))
        .sort(),
    ).toEqual([
      "00-reserved.json",
      "01-owner-pid-namespace.json",
      "10-container-created.json",
      "15-mount-checked.json",
      "20-start-intended.json",
      "22-run-observed.json",
      "25-calibration-output.json",
    ])
    const outputPath = join(
      root,
      ".goppi/docker-attempts",
      request.attempt_id,
      "25-calibration-output.json",
    )

    await chmod(outputPath, 0o000)
    try {
      await expect(
        openDockerAttemptReader(root).then((reader) => reader.inspectEvidence(request.attempt_id)),
      ).rejects.toMatchObject({ code: "EACCES", syscall: expect.any(String) })
    } finally {
      await chmod(outputPath, 0o600)
    }

    await writeFile(outputPath, "not json\n")
    const evidence = await (await openDockerAttemptReader(root)).inspectEvidence(request.attempt_id)
    expect(evidence.kind).toBe("present")
    expect(evidence.artifacts.calibration_output).toMatchObject({
      state: "invalid",
      value: null,
      sha256: null,
    })
  })

  it("stores v4 output as its bytes, within the run's raw cap", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-docker-v4-raw-"))
    roots.add(root)
    const store = await createDockerAttemptStore(root)
    const base = taskWorldCalibrationRequest()
    // The largest raw output a stored record keeps.
    const request = { ...base, limits: { ...base.limits, output_bytes: 4 * 1_024 * 1_024 } }
    await startedCalibration(store, request)
    // Each 0xFF would decode to a three-byte U+FFFD, past the cap; the bytes themselves fit it.
    const raw = Buffer.alloc(2 * 1_024 * 1_024, 0xff)
    await expect(
      store.persistCalibrationOutput(
        request.attempt_id,
        capturedOutput(raw, Buffer.alloc(2 * 1_024 * 1_024 + 1)),
      ),
    ).rejects.toThrow("DOCKER_CALIBRATION_OUTPUT_INVALID")
    await store.persistCalibrationOutput(request.attempt_id, capturedOutput(raw))
    const record = JSON.parse(
      await readFile(
        join(root, ".goppi/docker-attempts", request.attempt_id, "25-calibration-output.json"),
        "utf8",
      ),
    ) as Record<string, string>
    expect(record).toEqual({
      schema: "goppi.task_world_calibration_output.v2",
      stdout_base64: raw.toString("base64"),
      stderr_base64: "",
      stdout_digest: capturedStream(raw).digest("stdout"),
      stderr_digest: capturedStream("").digest("stderr"),
    })
  })

  it("reads a stored record only within its run's raw cap, v1 text by its UTF-8 bytes", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-docker-v4-read-bound-"))
    roots.add(root)
    const store = await createDockerAttemptStore(root)
    const request = taskWorldCalibrationRequest()
    await startedCalibration(store, request)
    const cap = request.limits.output_bytes
    const largest = Buffer.alloc(cap, 0x61)
    await store.persistCalibrationOutput(request.attempt_id, capturedOutput(largest))
    const receipt = completedReceipt(request, largest)
    await store.persistTerminalObserved(request.attempt_id, receipt)
    await store.persistReceipt(request.attempt_id, receipt)
    const reader = await openDockerAttemptReader(root)
    expect(await storedBytes(reader, request.attempt_id)).toEqual({
      stdout: largest,
      stderr: Buffer.alloc(0),
    })
    const path = join(
      root,
      ".goppi/docker-attempts",
      request.attempt_id,
      "25-calibration-output.json",
    )
    // The digest a v1 record kept was of its text's UTF-8 encoding.
    const v1 = (stdout: string) =>
      `${canonicalJson({
        schema: "goppi.task_world_calibration_output.v1",
        stdout,
        stderr: "",
        stdout_digest: calculateLengthPrefixedSha256(["goppi:docker-stdout:v1", stdout]),
        stderr_digest: capturedStream("").digest("stderr"),
      })}\n`
    const v2 = (stdout: Buffer, base64 = stdout.toString("base64")) =>
      `${canonicalJson({
        schema: "goppi.task_world_calibration_output.v2",
        stdout_base64: base64,
        stderr_base64: "",
        stdout_digest: capturedStream(stdout).digest("stdout"),
        stderr_digest: capturedStream("").digest("stderr"),
      })}\n`
    // A v1 record's text names its UTF-8 bytes: the cap's worth reads like the v2 record.
    await writeFile(path, v1(largest.toString("utf8")), { mode: 0o600 })
    expect(await storedBytes(reader, request.attempt_id)).toEqual({
      stdout: largest,
      stderr: Buffer.alloc(0),
    })
    // One byte past the cap, a v1 text whose replacement characters outgrow it, and base64 that
    // is not canonical are refused before any receipt comparison.
    for (const forged of [
      v1(`${largest.toString("utf8")}a`),
      v2(Buffer.concat([largest, Buffer.of(0x61)])),
      v1("\uFFFD".repeat(Math.ceil(cap / 3) + 1)),
      v2(Buffer.of(0xff), "/x=="),
      // A lone surrogate is no text with UTF-8 bytes (ECMAScript isWellFormed, RFC 7493 2.1),
      // though WHATWG's UTF-8 encode, which this digest used, would make it U+FFFD's bytes.
      v1("\uD800"),
    ]) {
      await writeFile(path, forged, { mode: 0o600 })
      await expect(reader.readCalibrationOutput(request.attempt_id)).rejects.toThrow(
        "DOCKER_CALIBRATION_OUTPUT_INVALID",
      )
    }
    // A valid record of other bytes than the receipt hashes is not the run's output, read with or
    // without the snapshot the reader just returned.
    await writeFile(path, v2(Buffer.alloc(cap, 0x62)), { mode: 0o600 })
    await expect(reader.readCalibrationOutput(request.attempt_id)).rejects.toThrow(
      "DOCKER_CALIBRATION_OUTPUT_RECEIPT_MISMATCH",
    )
    const known = await reader.inspect(request.attempt_id)
    if (known === null) throw new Error("the run's journal is readable")
    await expect(reader.readCalibrationOutput(request.attempt_id, known)).rejects.toThrow(
      "DOCKER_CALIBRATION_OUTPUT_RECEIPT_MISMATCH",
    )
  })

  it("returns v4 streams only when the receipt names both, and none it vouches for but lacks", async () => {
    const request = taskWorldCalibrationRequest()
    const receipt = completedReceipt(request, Buffer.from("result\n"))
    for (const stored of [
      // The same stdout and another stderr than the receipt names (`completedReceipt` names none).
      capturedOutput("result\n", "warn\n"),
      // A receipt that vouches for streams no record keeps.
      null,
    ]) {
      const root = await mkdtemp(join(tmpdir(), "goppi-docker-v4-vouch-"))
      roots.add(root)
      const store = await createDockerAttemptStore(root)
      await startedCalibration(store, request)
      if (stored !== null) await store.persistCalibrationOutput(request.attempt_id, stored)
      await store.persistTerminalObserved(request.attempt_id, receipt)
      await store.persistReceipt(request.attempt_id, receipt)
      await expect(
        (await openDockerAttemptReader(root)).readCalibrationOutput(request.attempt_id),
      ).rejects.toThrow("DOCKER_CALIBRATION_OUTPUT_RECEIPT_MISMATCH")
    }
  })

  it("detects retained attempt entries without creating absent or empty state", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-docker-retained-state-"))
    roots.add(root)
    expect(await hasDockerAttemptState(root, "absent")).toBe(false)
    expect(await readdir(root)).toEqual([])

    const store = await createDockerAttemptStore(root)
    const empty = join(root, ".goppi/docker-attempts/empty")
    await mkdir(empty, { mode: 0o700 })
    expect(await hasDockerAttemptState(root, "empty")).toBe(false)

    await store.reserve({
      attempt_id: "retained",
      request_digest: `sha256:${"a".repeat(64)}`,
      image_repo_digest: `node@sha256:${"b".repeat(64)}`,
      image_id: `sha256:${"c".repeat(64)}`,
      platform: "linux",
      architecture: "amd64",
      container_name: "goppi-retained",
      project_scope_id: store.projectScopeId,
    })
    expect(await hasDockerAttemptState(root, "retained")).toBe(true)

    const temporary = join(root, ".goppi/docker-attempts/temporary")
    await mkdir(temporary, { mode: 0o700 })
    await writeFile(join(temporary, ".00-reserved.json.interrupted.tmp"), "partial", {
      mode: 0o600,
    })
    expect(await hasDockerAttemptState(root, "temporary")).toBe(true)
    await expect(hasDockerAttemptState(root, "../unsafe")).rejects.toThrow(
      "DOCKER_ATTEMPT_ID_INVALID",
    )
  })

  it("rejects a symlinked retained-attempt directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-docker-retained-link-"))
    const outside = await mkdtemp(join(tmpdir(), "goppi-docker-retained-outside-"))
    roots.add(root)
    roots.add(outside)
    await createDockerAttemptStore(root)
    await writeFile(join(outside, "receipt.json"), "retained")
    await symlink(outside, join(root, ".goppi/docker-attempts/linked"))
    await expect(hasDockerAttemptState(root, "linked")).rejects.toMatchObject({
      code: "PATH_SYMLINK_REJECTED",
    })
  })

  it("opens a missing attempt journal without creating project state", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-docker-reader-"))
    roots.add(root)
    const reader = await openDockerAttemptReader(root)
    await expect(reader.inspect("missing-attempt")).resolves.toBeNull()
    await expect(stat(join(root, ".goppi"))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("refuses a replaced attempt namespace instead of reserving the same attempt twice", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-docker-namespace-replaced-"))
    roots.add(root)
    const store = await createDockerAttemptStore(root)
    const attemptId = "same-attempt"
    const reservation = reservationInput(attemptId, store.projectScopeId)
    await expect(store.reserve(reservation)).resolves.toMatchObject({ kind: "reserved" })
    const reader = await openDockerAttemptReader(root)
    const namespace = join(root, ".goppi/docker-attempts")
    const original = join(root, ".goppi/docker-attempts-original")
    await rename(namespace, original)
    await mkdir(namespace, { mode: 0o700 })

    await expect(store.inspect(attemptId)).rejects.toThrow("DOCKER_ATTEMPT_NAMESPACE_CHANGED")
    await expect(reader.inspect(attemptId)).rejects.toThrow("DOCKER_ATTEMPT_NAMESPACE_CHANGED")
    await expect(store.reserve(reservation)).rejects.toThrow("DOCKER_ATTEMPT_NAMESPACE_CHANGED")
    expect(await readdir(namespace)).toEqual([])
    expect(await readdir(join(original, attemptId))).toContain("00-reserved.json")
  })

  it("does not adopt a replacement between existing-namespace verification and store open", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-docker-namespace-open-race-"))
    roots.add(root)
    const first = await createDockerAttemptStore(root)
    await first.reserve(reservationInput("existing-attempt", first.projectScopeId))
    const namespace = join(root, ".goppi/docker-attempts")
    await expect(
      createDockerAttemptStore(root, {
        afterNamespaceEnsured: async () => {
          await rename(namespace, join(root, ".goppi/docker-attempts-original"))
          await mkdir(namespace, { mode: 0o700 })
        },
      }),
    ).rejects.toThrow("DOCKER_ATTEMPT_NAMESPACE_CHANGED")
    expect(await readdir(namespace)).toEqual([])
  })

  it("does not publish checkpoints or recovery markers into a replacement namespace", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-docker-namespace-recovery-"))
    roots.add(root)
    const store = await createDockerAttemptStore(root)
    const attemptId = "recovery-attempt"
    await store.reserve(reservationInput(attemptId, store.projectScopeId), DAEMON_BINDING)
    await expect(store.reserveRecovery(attemptId)).resolves.toBe("reserved")
    const namespace = join(root, ".goppi/docker-attempts")
    await rename(namespace, join(root, ".goppi/docker-attempts-original"))
    await mkdir(namespace, { mode: 0o700 })

    await expect(store.persistStartIntent(attemptId)).rejects.toThrow(
      "DOCKER_ATTEMPT_NAMESPACE_CHANGED",
    )
    await expect(store.reserveRecovery(attemptId)).rejects.toThrow(
      "DOCKER_ATTEMPT_NAMESPACE_CHANGED",
    )
    await expect(store.releaseRecovery(attemptId)).rejects.toThrow(
      "DOCKER_ATTEMPT_NAMESPACE_CHANGED",
    )
    expect(await readdir(namespace)).toEqual([])
  })

  it("does not recreate an attempt journal when the namespace changes during persistence", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-docker-namespace-inflight-write-"))
    roots.add(root)
    const namespace = join(root, ".goppi/docker-attempts")
    let replaceOnNextOperation = false
    const store = await createDockerAttemptStore(root, {
      afterNamespaceChecked: async () => {
        if (!replaceOnNextOperation) return
        replaceOnNextOperation = false
        await rename(namespace, join(root, ".goppi/docker-attempts-original"))
        await mkdir(namespace, { mode: 0o700 })
      },
    })
    await store.reserve(reservationInput("inflight-write", store.projectScopeId))
    replaceOnNextOperation = true
    await expect(store.persistStartIntent("inflight-write")).rejects.toThrow()
    expect(await readdir(namespace)).toEqual([])
  })

  it("does not publish a reservation when the namespace changes during admission", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-docker-namespace-inflight-reserve-"))
    roots.add(root)
    const namespace = join(root, ".goppi/docker-attempts")
    const store = await createDockerAttemptStore(root, {
      afterNamespaceChecked: async () => {
        await rename(namespace, join(root, ".goppi/docker-attempts-original"))
        await mkdir(namespace, { mode: 0o700 })
      },
    })
    const attemptId = "inflight-reserve"
    await expect(store.reserve(reservationInput(attemptId, store.projectScopeId))).rejects.toThrow(
      "DOCKER_ATTEMPT_NAMESPACE_CHANGED",
    )
    expect(await readdir(join(namespace, attemptId))).toEqual([])
  })

  it("does not reactivate a generation whose release marker was already published", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-docker-store-"))
    roots.add(root)
    let injectFailure = true
    const first = await createDockerAttemptStore(root, {
      afterRecoveryReleasePublished: () => {
        if (!injectFailure) return
        injectFailure = false
        throw new Error("fault after release publication")
      },
    })
    const second = await createDockerAttemptStore(root)
    const attemptId = "release-publication-race"
    await first.reserve({
      attempt_id: attemptId,
      request_digest: `sha256:${"a".repeat(64)}`,
      image_repo_digest: `node@sha256:${"b".repeat(64)}`,
      image_id: `sha256:${"c".repeat(64)}`,
      platform: "linux",
      architecture: "amd64",
      container_name: "goppi-release-publication-race",
      project_scope_id: first.projectScopeId,
    })

    // A project of an earlier version has no ignore file: the recovery reservation adds it.
    await rm(join(root, GOPPI_IGNORE_FILE.path))
    await expect(first.reserveRecovery(attemptId)).resolves.toBe("reserved")
    expect(await readFile(join(root, GOPPI_IGNORE_FILE.path), "utf8")).toBe("*\n")
    await expect(first.releaseRecovery(attemptId)).rejects.toThrow(
      "fault after release publication",
    )
    await expect(second.reserveRecovery(attemptId)).resolves.toBe("reserved")
    await expect(first.reserveRecovery(attemptId)).resolves.toBe("existing")
  })
})

describe("Docker v5 Pi pod journal", () => {
  it.each([4_096, 65_536])(
    "publishes the %i-byte stdin era in the bound-v1 00 file with canonical newline",
    async (maxBytes) => {
      const base = taskWorldPiRequest()
      const request = { ...base, stdin: { ...base.stdin, max_bytes: maxBytes } }
      const pod = await reservedPod("goppi-docker-v5-bound-bytes-", request, DAEMON_BINDING)
      const payload = {
        schema: "goppi.docker_attempt_reservation_bound.v1" as const,
        reservation: pod.reservation,
        daemon_binding: DAEMON_BINDING,
      }
      const expected = `${canonicalJson({
        ...payload,
        content_digest: calculateLengthPrefixedSha256([
          "goppi:docker-attempt-reservation-bound:v1",
          canonicalJson(payload),
        ]),
      })}\n`
      const path = join(pod.root, ".goppi/docker-attempts", pod.attemptId, "00-reserved.json")
      expect(await readFile(path, "utf8")).toBe(expected)
      expect(pod.reservation.request.stdin.max_bytes).toBe(maxBytes)
    },
  )

  it.each([
    [
      "candidate argv",
      (request: ReturnType<typeof taskWorldPiRequest>) => ({
        ...request,
        candidate: {
          ...request.candidate,
          argv: [
            ...request.candidate.argv.slice(0, -1),
            `${request.candidate.argv.at(-1)?.slice(0, -1)}x`,
          ],
        },
      }),
    ],
    [
      "source digest",
      (request: ReturnType<typeof taskWorldPiRequest>) => ({
        ...request,
        gateway: {
          ...request.gateway,
          source_digest: `${request.gateway.source_digest.slice(0, -1)}${request.gateway.source_digest.endsWith("0") ? "1" : "0"}`,
        },
      }),
    ],
  ])(
    "rejects %s tampering after both request and bound-envelope digests are resealed",
    async (_label, amend) => {
      const pod = await reservedPod(
        "goppi-docker-v5-derived-tamper-",
        taskWorldPiRequest(),
        DAEMON_BINDING,
      )
      const path = join(pod.root, ".goppi/docker-attempts", pod.attemptId, "00-reserved.json")
      const envelope = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>
      const reservation = envelope["reservation"] as Record<string, unknown>
      const request = amend(reservation["request"] as ReturnType<typeof taskWorldPiRequest>)
      reservation["request"] = request
      const tamperedDigest = calculateLengthPrefixedSha256([
        "goppi:docker-process-request:v5",
        canonicalJson(request),
      ])
      reservation["request_digest"] = tamperedDigest
      expect(reservation["request_digest"]).toBe(tamperedDigest)
      const payload = {
        schema: envelope["schema"],
        reservation,
        daemon_binding: envelope["daemon_binding"],
      }
      envelope["content_digest"] = calculateLengthPrefixedSha256([
        "goppi:docker-attempt-reservation-bound:v1",
        canonicalJson(payload),
      ])
      expect(envelope["content_digest"]).toBe(
        calculateLengthPrefixedSha256([
          "goppi:docker-attempt-reservation-bound:v1",
          canonicalJson(payload),
        ]),
      )
      expect(validateTaskWorldPiDockerRequestV5(request)).toEqual({
        ok: false,
        code: "INVALID_REQUEST",
      })
      await writeFile(path, `${canonicalJson(envelope)}\n`)
      await expect(
        (await openDockerAttemptReader(pod.root)).inspect(pod.attemptId),
      ).rejects.toThrow("DOCKER_RESERVATION_INVALID")
    },
  )

  it("journals the pod in order and reports cleanup only after gateway and volume removal", async () => {
    const pod = await reservedPod("goppi-docker-v5-store-")
    const { store, attemptId, reservation } = pod
    await expect(store.persistTaskWorldPiRecord(attemptId, pod.gatewayCreated)).rejects.toThrow(
      "DOCKER_TASK_WORLD_PI_JOURNAL_ORDER_INVALID",
    )
    await store.persistTaskWorldPiRecord(attemptId, pod.volumeCreated)
    await store.persistTaskWorldPiRecord(attemptId, pod.gatewayCreated)
    await expect(
      store.persistTaskWorldPiRecord(attemptId, { ...pod.gatewayCheck, user: "501:20" } as never),
    ).rejects.toThrow("DOCKER_TASK_WORLD_PI_RECORD_INVALID")
    await store.persistTaskWorldPiRecord(attemptId, pod.gatewayCheck)
    await store.persistTaskWorldPiRecord(attemptId, pod.gatewayStartIntent)
    await expect(store.persistStartIntent(attemptId)).rejects.toThrow("DOCKER_MOUNT_CHECK_REQUIRED")
    await store.persistTaskWorldPiRecord(attemptId, precreate("matches_request"))
    await store.persistContainer(attemptId, pod.candidate)
    await store.persistMountCheck(attemptId, pod.mountCheck)
    await store.persistStartIntent(attemptId)
    const receipt = pod.receipt("completed")
    await store.persistTerminalObserved(attemptId, receipt)
    await store.persistTaskWorldPiRecord(attemptId, pod.gatewayTerminal)
    await expect(
      store.persistTaskWorldPiRecord(attemptId, {
        schema: "goppi.task_world_pi_gateway_cleaned.v1",
        container_id: GATEWAY_ID,
        ownership: "exact",
      }),
    ).rejects.toThrow("DOCKER_TASK_WORLD_PI_JOURNAL_ORDER_INVALID")
    await store.persistTaskWorldPiRecord(attemptId, ledgerRecord(reservation))
    await store.persistReceipt(attemptId, receipt)
    await store.persistCleanup(attemptId, CANDIDATE_ID)
    await store.persistTaskWorldPiRecord(attemptId, {
      schema: "goppi.task_world_pi_gateway_cleaned.v1",
      container_id: GATEWAY_ID,
      ownership: "exact",
    })
    expect((await store.inspect(attemptId))?.cleanup).toBe("pending")
    await store.persistTaskWorldPiRecord(attemptId, {
      schema: "goppi.task_world_pi_volume_removed.v1",
      volume_name: reservation.volume_name,
      state: "removed",
    })
    const snapshot = await (await openDockerAttemptReader(pod.root)).inspect(attemptId)
    expect(snapshot?.cleanup).toBe("removed")
    expect(snapshot?.pod?.ledger?.summary).toMatchObject({ upstream_completed: 2, unresolved: 0 })
    if (snapshot === null) return

    const unavailable = sealTaskWorldPiAttemptObservation(snapshot, {
      identity: { dev: "1", ino: "2" },
      scan: "unsupported_tree_entry",
    })
    expect(unavailable).toMatchObject({
      delta_status: "unavailable",
      delta_unavailable_reason: "unsupported_tree_entry",
      scope: "not_evaluated",
    })
    expect(
      sealTaskWorldPiAttemptObservation(snapshot, { identity: { dev: "1", ino: "9" }, scan: [] }),
    ).toMatchObject({
      workspace_identity: "changed",
      delta_unavailable_reason: "workspace_identity_changed",
    })
    const observation = sealTaskWorldPiAttemptObservation(snapshot, {
      identity: { dev: "1", ino: "2" },
      scan: [
        { path: "src/extra.js", mode: "100644", sha256: `sha256:${"e".repeat(64)}`, size_bytes: 3 },
        {
          path: "src/state.js",
          mode: "100644",
          sha256: `sha256:${"f".repeat(64)}`,
          size_bytes: 29,
        },
      ],
    })
    expect(observation).toMatchObject({
      delta_status: "unattributed_workspace_delta",
      scope: "scope_violation",
      scope_violations: ["src/extra.js"],
      attribution: "unattributed",
      provider_contact: {
        external_provider: "none",
        prepared_responses: 2,
        pi_receipt: "not_observed",
      },
    })
    await store.persistTaskWorldPiObservation(attemptId, observation)
    expect(
      await (await openDockerAttemptReader(pod.root)).readTaskWorldPiObservation(attemptId),
    ).toEqual(observation)
    const path = join(
      pod.root,
      ".goppi/docker-attempts",
      attemptId,
      "60-task-world-pi-observation.json",
    )
    const stored = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>
    await writeFile(
      path,
      `${canonicalJson({ ...stored, scope: "within_allowed_paths", scope_violations: [] })}\n`,
    )
    await expect(store.readTaskWorldPiObservation(attemptId)).rejects.toThrow(
      "TASK_WORLD_PI_OBSERVATION_INVALID",
    )
  })

  it(
    "keeps the 5,100 boundary in v1 and publishes a bounded v2 over the boundary",
    async () => {
      const workspace = changedPiWorkspace(101)
      const { pod, snapshot } = await settledPod("goppi-docker-v5-delta-limit-", workspace.request)
      const identity = { dev: "1", ino: "2" }
      const atLimit = sealTaskWorldPiAttemptObservation(snapshot, {
        identity,
        scan: workspace.scan.slice(0, 100),
      })
      expect(atLimit.schema).toBe("goppi.task_world_pi_attempt_observation.v1")
      expect(atLimit.changes).toHaveLength(5_100)

      const changedWorkspace = sealTaskWorldPiAttemptObservation(snapshot, {
        identity: { dev: "1", ino: "9" },
        scan: workspace.scan,
      })
      expect(changedWorkspace).toMatchObject({
        schema: "goppi.task_world_pi_attempt_observation.v1",
        delta_status: "unavailable",
        delta_unavailable_reason: "workspace_identity_changed",
        scope: "not_evaluated",
      })
      expect(
        sealTaskWorldPiAttemptObservation(snapshot, { identity, scan: "resource_limit" }),
      ).toMatchObject({
        schema: "goppi.task_world_pi_attempt_observation.v1",
        delta_unavailable_reason: "resource_limit",
        scope: "not_evaluated",
      })

      const overLimit = sealTaskWorldPiAttemptObservation(snapshot, {
        identity,
        scan: workspace.scan,
      })
      expect(overLimit.schema).toBe("goppi.task_world_pi_attempt_observation.v2")
      if (overLimit.schema !== "goppi.task_world_pi_attempt_observation.v2")
        throw new Error("over-limit observation should be v2")
      expect(overLimit.changes).toEqual([])
      expect(overLimit).toMatchObject({
        delta_unavailable_reason: "change_limit_exceeded",
        changes_total: 5_101,
        scope: "scope_violation",
        scope_violations: ["src/new-0100.js"],
        scope_violations_total: 1,
        scope_violation_witness: { path: "src/new-0100.js", operation: "add" },
      })
      expect(
        sealTaskWorldPiAttemptObservation(snapshot, { identity, scan: workspace.scan }),
      ).toEqual(overLimit)
      await pod.store.persistTaskWorldPiObservation(pod.attemptId, overLimit)
      const reader = await openDockerAttemptReader(pod.root)
      expect(await reader.readTaskWorldPiObservation(pod.attemptId)).toEqual(overLimit)
      const state = classifyStoredPiObservation(snapshot, overLimit)
      expect(state).toMatchObject({
        gate: "attempt_recorded",
        delta: {
          status: "unavailable",
          scope: "scope_violation",
          changed_paths: [],
          scope_violations: ["src/new-0100.js"],
        },
      })
      expect(taskWorldPatchIneligibility(state, overLimit)).toBe("scope_violation")

      const path = join(
        pod.root,
        ".goppi/docker-attempts",
        pod.attemptId,
        "60-task-world-pi-observation.json",
      )
      for (const mutation of [
        { changes_total: 10_001 },
        { scope_violations_total: 0 },
        { scope_violations: ["src/other.js"] },
        { scope_violation_witness: { ...overLimit.scope_violation_witness, operation: "modify" } },
        { scope_violation_witness: { ...overLimit.scope_violation_witness, path: "src/new.js" } },
      ]) {
        const { content_digest: _digest, ...payload } = { ...overLimit, ...mutation }
        const forged = {
          ...payload,
          content_digest: calculateLengthPrefixedSha256([
            "goppi:task-world-pi-attempt-observation:v2",
            canonicalJson(payload),
          ]),
        }
        await writeFile(path, `${canonicalJson(forged)}\n`)
        await expect(reader.readTaskWorldPiObservation(pod.attemptId)).rejects.toThrow(
          "TASK_WORLD_PI_OBSERVATION_INVALID",
        )
      }
    },
    SETTLED_POD_TIMEOUT_MS,
  )

  // One settled pod per case, so each case's deadline covers a single pod.
  it.each(["modify", "delete"] as const)(
    "binds an over-limit %s witness to the reserved base and write policy",
    async (operation) => {
      const workspace = changedPiWorkspace(101, { excludedWritePath: "src/base-0000.js" })
      const { pod, snapshot } = await settledPod(
        `goppi-docker-v5-${operation}-witness-`,
        workspace.request,
      )
      const scan = [
        ...(operation === "modify"
          ? [
              {
                path: "src/base-0000.js",
                mode: "100644" as const,
                sha256: `sha256:${"f".repeat(64)}`,
                size_bytes: 2,
              },
            ]
          : []),
        ...workspace.scan,
      ]
      const observed = sealTaskWorldPiAttemptObservation(snapshot, {
        identity: { dev: "1", ino: "2" },
        scan,
      })
      expect(observed.schema).toBe("goppi.task_world_pi_attempt_observation.v2")
      if (observed.schema !== "goppi.task_world_pi_attempt_observation.v2") return
      expect(observed.scope_violation_witness).toMatchObject({
        path: "src/base-0000.js",
        operation,
      })
      expect(observed.changes_total).toBe(5_101)
      await pod.store.persistTaskWorldPiObservation(pod.attemptId, observed)
      expect(await pod.store.readTaskWorldPiObservation(pod.attemptId)).toEqual(observed)
    },
    SETTLED_POD_TIMEOUT_MS,
  )

  it(
    "reads historical over-limit v1 bytes but refuses a new over-limit v1 publication",
    async () => {
      const workspace = changedPiWorkspace(101, { allowedNewCount: 98 })
      const { pod, snapshot } = await settledPod("goppi-docker-v5-legacy-delta-", workspace.request)
      const template = sealTaskWorldPiAttemptObservation(snapshot, {
        identity: { dev: "1", ino: "2" },
        scan: workspace.base,
      })
      if (template.schema !== "goppi.task_world_pi_attempt_observation.v1")
        throw new Error("one change should be v1")
      const changes = [
        ...workspace.base.map((file) => ({
          path: file.path,
          operation: "delete" as const,
          before: { mode: file.mode, sha256: file.sha256, size_bytes: file.size_bytes },
          after: null,
        })),
        ...workspace.scan.map((file) => ({
          path: file.path,
          operation: "add" as const,
          before: null,
          after: { mode: file.mode, sha256: file.sha256, size_bytes: file.size_bytes },
        })),
      ].sort((left, right) => left.path.localeCompare(right.path, "en"))
      const { content_digest: _digest, ...basePayload } = template
      const payload = {
        ...basePayload,
        delta_status: "unattributed_workspace_delta" as const,
        changes,
        scope: "scope_violation" as const,
        scope_violations: workspace.scan.slice(98).map((file) => file.path),
      }
      const legacy = {
        ...payload,
        content_digest: calculateLengthPrefixedSha256([
          "goppi:task-world-pi-attempt-observation:v1",
          canonicalJson(payload),
        ]),
      }
      await expect(pod.store.persistTaskWorldPiObservation(pod.attemptId, legacy)).rejects.toThrow(
        "TASK_WORLD_PI_OBSERVATION_INVALID",
      )
      const path = join(
        pod.root,
        ".goppi/docker-attempts",
        pod.attemptId,
        "60-task-world-pi-observation.json",
      )
      await writeFile(path, `${canonicalJson(legacy)}\n`, { mode: 0o600 })
      const originalBytes = await readFile(path)
      const read = await (await openDockerAttemptReader(pod.root)).readTaskWorldPiObservation(
        pod.attemptId,
      )
      expect(read).toEqual(legacy)
      expect(await readFile(path)).toEqual(originalBytes)
      if (read === null) throw new Error("historical v1 observation not read")
      const state = classifyStoredPiObservation(snapshot, read)
      expect(state).toMatchObject({
        gate: "attempt_recorded",
        delta: {
          status: "unavailable",
          scope: "scope_violation",
          changed_paths: [],
          scope_violations: ["src/new-0098.js"],
        },
      })
      expect(taskWorldPatchIneligibility(state, read)).toBe("scope_violation")
    },
    SETTLED_POD_TIMEOUT_MS,
  )

  it("refuses a completed receipt without the start intent before and after it is written", async () => {
    const pod = await reservedPod("goppi-docker-v5-no-start-")
    await pod.journalThroughMountCheck()
    const receipt = pod.receipt("completed")
    await expect(pod.store.persistTerminalObserved(pod.attemptId, receipt)).rejects.toThrow(
      "DOCKER_TASK_WORLD_PI_JOURNAL_ORDER_INVALID",
    )
    await pod.store.persistTaskWorldPiRecord(pod.attemptId, pod.gatewayTerminal)
    await pod.store.persistTaskWorldPiRecord(pod.attemptId, ledgerRecord(pod.reservation))
    await expect(pod.store.persistReceipt(pod.attemptId, receipt)).rejects.toThrow(
      "DOCKER_TASK_WORLD_PI_JOURNAL_ORDER_INVALID",
    )
    const directory = join(pod.root, ".goppi/docker-attempts", pod.attemptId)
    expect(await readdir(directory)).not.toContain("receipt.json")
    // A receipt forged directly on disk is still rejected when the journal is read.
    await writeFile(join(directory, "receipt.json"), `${canonicalJson(receipt)}\n`, { mode: 0o600 })
    await expect(pod.store.inspect(pod.attemptId)).rejects.toThrow(
      "DOCKER_TASK_WORLD_PI_JOURNAL_ORDER_INVALID",
    )
  })

  it("refuses shared candidate records that skip the v5 order", async () => {
    const pod = await reservedPod("goppi-docker-v5-no-precreate-")
    const directory = join(pod.root, ".goppi/docker-attempts", pod.attemptId)
    await expect(pod.store.persistCleanup(pod.attemptId, null)).rejects.toThrow(
      "DOCKER_TASK_WORLD_PI_JOURNAL_ORDER_INVALID",
    )
    await pod.store.persistTaskWorldPiRecord(pod.attemptId, pod.volumeCreated)
    await pod.store.persistTaskWorldPiRecord(pod.attemptId, pod.gatewayCreated)
    await pod.store.persistTaskWorldPiRecord(pod.attemptId, pod.gatewayCheck)
    await pod.store.persistTaskWorldPiRecord(pod.attemptId, pod.gatewayStartIntent)
    await pod.store.persistTaskWorldPiRecord(pod.attemptId, precreate("workspace_changed"))
    await expect(pod.store.persistContainer(pod.attemptId, pod.candidate)).rejects.toThrow(
      "DOCKER_TASK_WORLD_PI_JOURNAL_ORDER_INVALID",
    )
    expect(await readdir(directory)).not.toContain("10-container-created.json")
    await writeFile(
      join(directory, "10-container-created.json"),
      `${canonicalJson(pod.candidate)}\n`,
      { mode: 0o600 },
    )
    await expect(pod.store.inspect(pod.attemptId)).rejects.toThrow(
      "DOCKER_TASK_WORLD_PI_JOURNAL_ORDER_INVALID",
    )
  })

  it("accepts an observed never-started gateway and label-only candidate ownership", async () => {
    const pod = await reservedPod("goppi-docker-v5-observed-states-")
    await pod.journalThroughMountCheck()
    await expect(
      pod.store.persistTaskWorldPiRecord(pod.attemptId, {
        schema: "goppi.task_world_pi_candidate_ownership.v1",
        container_id: "e".repeat(64),
        ownership: "labels_only",
      }),
    ).rejects.toThrow("DOCKER_TASK_WORLD_PI_JOURNAL_ORDER_INVALID")
    await pod.store.persistTaskWorldPiRecord(pod.attemptId, {
      schema: "goppi.task_world_pi_candidate_ownership.v1",
      container_id: CANDIDATE_ID,
      ownership: "labels_only",
    })
    await expect(
      pod.store.persistTaskWorldPiRecord(pod.attemptId, {
        ...pod.gatewayTerminal,
        state: "missing",
        ownership: "exact",
      }),
    ).rejects.toThrow("DOCKER_TASK_WORLD_PI_JOURNAL_ORDER_INVALID")
    // Docker reported no start time although `09` exists: recorded as observed, not exit 0.
    await pod.store.persistTaskWorldPiRecord(pod.attemptId, {
      ...pod.gatewayTerminal,
      state: "never_started",
      exit_code: null,
      observed_started_at: null,
      observed_finished_at: null,
    })
    const snapshot = await pod.store.inspect(pod.attemptId)
    expect(snapshot?.pod?.gatewayTerminal?.state).toBe("never_started")
    expect(snapshot?.pod?.candidateOwnership?.container_id).toBe(CANDIDATE_ID)
  })

  it("accepts only consistent v2 gateway terminal and cleanup dispositions", async () => {
    const forgedTerminal = await reservedPod("goppi-docker-v5-terminal-v2-forged-")
    await forgedTerminal.journalThroughMountCheck()
    await expect(
      forgedTerminal.store.persistTaskWorldPiRecord(forgedTerminal.attemptId, {
        ...forgedTerminal.gatewayTerminal,
        schema: "goppi.task_world_pi_gateway_terminal.v2",
        state: "missing",
        ownership: "exact",
        end_disposition: "already_missing",
      }),
    ).rejects.toThrow("DOCKER_TASK_WORLD_PI_RECORD_INVALID")

    const pod = await reservedPod(
      "goppi-docker-v5-cleanup-v2-",
      taskWorldPiRequest(),
      DAEMON_BINDING,
    )
    await pod.journalThroughMountCheck()
    await pod.store.persistStartIntent(pod.attemptId)
    const receipt = pod.receipt("completed")
    await pod.store.persistTerminalObserved(pod.attemptId, receipt)
    await pod.store.persistTaskWorldPiRecord(pod.attemptId, {
      ...pod.gatewayTerminal,
      schema: "goppi.task_world_pi_gateway_terminal.v2",
      end_disposition: "observed_stopped",
    })
    await pod.store.persistTaskWorldPiRecord(pod.attemptId, ledgerRecord(pod.reservation))
    await pod.store.persistReceipt(pod.attemptId, receipt)
    await pod.store.persistCleanup(pod.attemptId, CANDIDATE_ID)
    await expect(
      pod.store.persistTaskWorldPiRecord(pod.attemptId, {
        schema: "goppi.task_world_pi_gateway_cleaned.v1",
        container_id: GATEWAY_ID,
        ownership: "exact",
      }),
    ).rejects.toThrow("DOCKER_TASK_WORLD_PI_RECORD_INVALID")
    await expect(
      pod.store.persistTaskWorldPiRecord(pod.attemptId, {
        schema: "goppi.task_world_pi_gateway_cleaned.v2",
        container_id: GATEWAY_ID,
        disposition: "already_missing",
        ownership: "exact",
        source: "cleanup",
      }),
    ).rejects.toThrow("DOCKER_TASK_WORLD_PI_RECORD_INVALID")
    await expect(
      pod.store.persistTaskWorldPiRecord(pod.attemptId, {
        schema: "goppi.task_world_pi_gateway_cleaned.v2",
        container_id: GATEWAY_ID,
        disposition: "removed_now",
        ownership: "exact",
        source: "terminal",
      }),
    ).rejects.toThrow("DOCKER_TASK_WORLD_PI_JOURNAL_ORDER_INVALID")
    await pod.store.persistTaskWorldPiRecord(pod.attemptId, {
      schema: "goppi.task_world_pi_gateway_cleaned.v2",
      container_id: GATEWAY_ID,
      disposition: "removed_now",
      ownership: "exact",
      source: "cleanup",
    })
    expect((await pod.store.inspect(pod.attemptId))?.pod?.gatewayCleanup).toMatchObject({
      disposition: "removed_now",
      ownership: "exact",
      source: "cleanup",
    })

    for (const terminal of [
      {
        state: "killed" as const,
        ownership: "labels_only" as const,
        end_disposition: "removed_now" as const,
        disposition: "removed_now" as const,
      },
      {
        state: "missing" as const,
        ownership: "absent" as const,
        end_disposition: "already_missing" as const,
        disposition: "already_missing" as const,
      },
    ]) {
      const fromTerminal = await reservedPod(
        `goppi-docker-v5-cleanup-terminal-${terminal.disposition}-`,
      )
      await fromTerminal.journalThroughMountCheck()
      await fromTerminal.store.persistStartIntent(fromTerminal.attemptId)
      const terminalReceipt = fromTerminal.receipt("completed")
      await fromTerminal.store.persistTerminalObserved(fromTerminal.attemptId, terminalReceipt)
      await fromTerminal.store.persistTaskWorldPiRecord(fromTerminal.attemptId, {
        ...fromTerminal.gatewayTerminal,
        schema: "goppi.task_world_pi_gateway_terminal.v2",
        state: terminal.state,
        ownership: terminal.ownership,
        end_disposition: terminal.end_disposition,
        ...(terminal.state === "missing"
          ? {
              exit_code: null,
              oom_killed: false,
              observed_started_at: null,
              observed_finished_at: null,
            }
          : {}),
      })
      await fromTerminal.store.persistTaskWorldPiRecord(
        fromTerminal.attemptId,
        ledgerRecord(fromTerminal.reservation),
      )
      await fromTerminal.store.persistReceipt(fromTerminal.attemptId, terminalReceipt)
      await fromTerminal.store.persistCleanup(fromTerminal.attemptId, CANDIDATE_ID)
      await fromTerminal.store.persistTaskWorldPiRecord(fromTerminal.attemptId, {
        schema: "goppi.task_world_pi_gateway_cleaned.v2",
        container_id: GATEWAY_ID,
        disposition: terminal.disposition,
        ownership: terminal.ownership,
        source: "terminal",
      })
      expect(
        (await fromTerminal.store.inspect(fromTerminal.attemptId))?.pod?.gatewayCleanup,
      ).toMatchObject({
        disposition: terminal.disposition,
        ownership: terminal.ownership,
        source: "terminal",
      })
    }
  })

  it("rejects historical gateway terminal bytes in a bound v5 journal", async () => {
    const pod = await reservedPod(
      "goppi-docker-v5-bound-historical-terminal-",
      taskWorldPiRequest(),
      DAEMON_BINDING,
    )
    await pod.journalThroughMountCheck()
    await expect(
      pod.store.persistTaskWorldPiRecord(pod.attemptId, pod.gatewayTerminal),
    ).rejects.toThrow("DOCKER_TASK_WORLD_PI_RECORD_INVALID")
    await writeFile(
      join(pod.root, ".goppi/docker-attempts", pod.attemptId, "45-gateway-terminal.json"),
      `${canonicalJson(pod.gatewayTerminal)}\n`,
      { mode: 0o600 },
    )
    await expect(pod.store.inspect(pod.attemptId)).rejects.toThrow(
      "DOCKER_TASK_WORLD_PI_RECORD_INVALID",
    )
  })

  it("rejects forged gateway checks, ledger summaries and retained-volume removal", async () => {
    const pod = await reservedPod("goppi-docker-v5-forged-")
    const directory = join(pod.root, ".goppi/docker-attempts", pod.attemptId)
    await pod.store.persistTaskWorldPiRecord(pod.attemptId, pod.volumeCreated)
    await pod.store.persistTaskWorldPiRecord(pod.attemptId, pod.gatewayCreated)
    await pod.store.persistTaskWorldPiRecord(pod.attemptId, pod.gatewayCheck)
    const checkPath = join(directory, "08-gateway-checked.json")
    const checkBytes = await readFile(checkPath, "utf8")
    await writeFile(checkPath, checkBytes.replace('"none"', '"bridge"'))
    await expect(pod.store.inspect(pod.attemptId)).rejects.toThrow(
      "DOCKER_TASK_WORLD_PI_RECORD_INVALID",
    )
    await writeFile(checkPath, checkBytes)
    await pod.store.persistTaskWorldPiRecord(pod.attemptId, pod.gatewayStartIntent)
    await pod.store.persistTaskWorldPiRecord(pod.attemptId, pod.gatewayTerminal)

    const ledger = ledgerRecord(pod.reservation)
    const forged = { ...ledger, summary: { ...ledger.summary, upstream_completed: 0 } }
    await expect(
      pod.store.persistTaskWorldPiRecord(pod.attemptId, forged as typeof ledger),
    ).rejects.toThrow("DOCKER_TASK_WORLD_PI_RECORD_INVALID")
    await pod.store.persistTaskWorldPiRecord(
      pod.attemptId,
      sealTaskWorldPiLedgerRecord(pod.reservation, {
        status: "unavailable",
        reason: "ledger_unreadable",
      }),
    )
    await pod.store.persistReceipt(pod.attemptId, pod.receipt("interrupted_before_start"))
    await pod.store.persistCleanup(pod.attemptId, null)
    await pod.store.persistTaskWorldPiRecord(pod.attemptId, {
      schema: "goppi.task_world_pi_gateway_cleaned.v1",
      container_id: GATEWAY_ID,
      ownership: "exact",
    })
    await expect(
      pod.store.persistTaskWorldPiRecord(pod.attemptId, {
        schema: "goppi.task_world_pi_volume_removed.v1",
        volume_name: pod.reservation.volume_name,
        state: "removed",
      }),
    ).rejects.toThrow("DOCKER_TASK_WORLD_PI_JOURNAL_ORDER_INVALID")
    expect((await pod.store.inspect(pod.attemptId))?.cleanup).toBe("pending")
    // A sealed ledger failure ends in a terminal retention, distinct from pending cleanup.
    await pod.store.persistTaskWorldPiRecord(pod.attemptId, {
      schema: "goppi.task_world_pi_volume_removed.v1",
      volume_name: pod.reservation.volume_name,
      state: "retained_for_operator",
    })
    expect((await pod.store.inspect(pod.attemptId))?.cleanup).toBe("retained_for_operator")
  })

  it("refuses a reservation that names another attempt's socket volume", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-docker-v5-volume-name-"))
    roots.add(root)
    const store = await createDockerAttemptStore(root)
    const input = piReservationInput(store, taskWorldPiRequest())
    await expect(
      store.reserveTaskWorldPi({ ...input, volume_name: "goppi-other-sock" }),
    ).rejects.toThrow("DOCKER_RESERVATION_INVALID")
    expect(await hasDockerAttemptState(root, input.attempt_id)).toBe(false)
    await expect(store.reserveTaskWorldPi(input)).resolves.toMatchObject({ kind: "reserved" })
  })
})

describe("Docker v5 candidate output record (25)", () => {
  it("writes 25 only for this candidate, after its start intent and before its terminal record", async () => {
    const pod = await reservedPod("goppi-docker-v5-output-order-")
    const output = capturedOutput('{"type":"agent_settled"}\n', "pi: note\n")
    const record = candidateRecord(pod.reservation, output)
    await pod.journalThroughMountCheck()
    await expect(
      pod.store.persistTaskWorldPiCandidateOutput(pod.attemptId, record),
    ).rejects.toThrow("DOCKER_TASK_WORLD_PI_JOURNAL_ORDER_INVALID")
    await pod.store.persistStartIntent(pod.attemptId)
    // Another container's streams, and more bytes than the request's cap, are no record of it.
    const cap = pod.reservation.request.limits.candidate.output_bytes
    for (const refused of [
      candidateRecord(pod.reservation, output, { containerId: "e".repeat(64) }),
      candidateRecord(pod.reservation, capturedOutput(Buffer.alloc(cap, 0x61), "x")),
    ])
      await expect(
        pod.store.persistTaskWorldPiCandidateOutput(pod.attemptId, refused),
      ).rejects.toThrow("DOCKER_TASK_WORLD_PI_CANDIDATE_OUTPUT_INVALID")
    await pod.store.persistTaskWorldPiCandidateOutput(pod.attemptId, record)
    await pod.store.persistTerminalObserved(pod.attemptId, outputReceipt(pod, output))
    await expect(
      pod.store.persistTaskWorldPiCandidateOutput(pod.attemptId, record),
    ).rejects.toThrow("DOCKER_TASK_WORLD_PI_JOURNAL_ORDER_INVALID")
  })

  it("never writes a record its reader would refuse, each for its own rule", async () => {
    const pod = await reservedPod("goppi-docker-v5-output-write-rules-")
    await pod.journalThroughMountCheck()
    await pod.store.persistStartIntent(pod.attemptId)
    const cap = pod.reservation.request.limits.candidate.output_bytes
    const stdout = capturedOutput(Buffer.alloc(65_537, 0x61))
    const sealed = candidateRecord(pod.reservation, stdout)
    const { content_digest: _digest, ...payload } = sealed
    const withheld = candidateRecord(pod.reservation, capturedOutput(`key ${SECRET}\n`), {
      credentials: [SECRET],
    })
    const { content_digest: _withheldDigest, ...withheldPayload } = withheld
    // Each record is well formed except for the one rule its label names.
    const ending = (count: number) =>
      Array.from({ length: count }, (_, chunk) => [65_537 - count + 1 + chunk, "7"])
    for (const [rule, forged] of [
      ["a withheld digest is a SHA-256 digest", { ...withheldPayload, stdout_digest: "sha256:x" }],
      ["no offset passes the raw cap", { ...withheldPayload, stdout_arrivals: [[cap + 1, "1"]] }],
      [
        "a truncated index stops before the last stdout byte",
        { ...payload, stdout_arrivals: ending(65_536), arrivals: "truncated" },
      ],
      [
        "a complete index has at most 65,536 chunks",
        { ...payload, stdout_arrivals: ending(65_537) },
      ],
      [
        "a time is a decimal without leading zeros",
        { ...payload, stdout_arrivals: [[65_537, "07"]] },
      ],
    ] as const)
      await expect(
        pod.store.persistTaskWorldPiCandidateOutput(
          pod.attemptId,
          JSON.parse(resealed(forged as Record<string, unknown>)),
        ),
        rule,
      ).rejects.toThrow("DOCKER_TASK_WORLD_PI_CANDIDATE_OUTPUT_INVALID")
    await pod.store.persistTaskWorldPiCandidateOutput(pod.attemptId, sealed)
  })

  it("reads 25 only as the receipt vouches for it, and any damage only as invalid", async () => {
    const pod = await reservedPod("goppi-docker-v5-output-read-")
    const { store, attemptId } = pod
    const output = capturedOutput('{"type":"agent_settled"}\n', "pi: note\n")
    const record = candidateRecord(pod.reservation, output)
    await pod.journalThroughMountCheck()
    await store.persistStartIntent(attemptId)
    const reader = await openDockerAttemptReader(pod.root)
    expect(await reader.readTaskWorldPiCandidateOutput(attemptId)).toEqual({
      kind: "not_available",
    })
    // No journal at all keeps no output either.
    expect(await reader.readTaskWorldPiCandidateOutput(`pi-${"f".repeat(32)}`)).toEqual({
      kind: "not_available",
    })
    await store.persistTaskWorldPiCandidateOutput(attemptId, record)
    // Written, but no receipt vouches for it yet: also the moment between 25 and 30 of a run.
    expect(await reader.readTaskWorldPiCandidateOutput(attemptId)).toEqual({ kind: "not_vouched" })
    await vouch(pod, outputReceipt(pod, output))
    const read = await reader.readTaskWorldPiCandidateOutput(attemptId)
    expect(read).toMatchObject({
      kind: "recorded",
      content_digest: record.content_digest,
      stdout_arrivals: [[output.stdout.byteLength, "1"]],
      arrivals: "complete",
    })
    if (read?.kind !== "recorded") return
    expect(outputBytes(read.output)).toEqual(outputBytes(output))
    const evidence = await reader.inspectEvidence(attemptId)
    expect(evidence.kind).toBe("present")
    if (evidence.kind !== "present") throw new Error("v5 evidence should be present")
    expect(evidence.artifacts.pi_candidate_output).toMatchObject({
      state: "present",
      value: { kind: "recorded", content_digest: record.content_digest },
      sha256: expect.stringMatching(/^sha256:/),
    })
    expect(evidence.record_digests).toContainEqual(
      expect.objectContaining({
        path: `.goppi/docker-attempts/${attemptId}/25-candidate-output.json`,
        state: "present",
        sha256: expect.stringMatching(/^sha256:/),
      }),
    )

    const path = join(pod.root, ".goppi/docker-attempts", attemptId, "25-candidate-output.json")
    const intact = await readFile(path, "utf8")
    const journal = canonicalJson(await reader.inspect(attemptId))
    const { content_digest: _digest, ...payload } = record
    const other = capturedOutput("other bytes\n", "pi: note\n")
    const last = output.stdout.byteLength
    for (const damaged of [
      intact.slice(0, -2),
      `${intact.slice(0, -2)} }\n`,
      `${canonicalJson({ ...record, stdout_digest: other.stdout.digest("stdout") })}\n`,
      // Base64 that decodes to the same bytes but is not their canonical form (RFC 4648, 3.5).
      resealed({ ...payload, stdout_base64: record.stdout_base64?.replace(/=+$/u, "") }),
      resealed({ ...payload, stdout_digest: other.stdout.digest("stdout") }),
      resealed({ ...payload, container_id: "e".repeat(64) }),
      resealed({ ...payload, attempt_id: `pi-${"e".repeat(32)}` }),
      resealed({ ...payload, request_digest: `sha256:${"e".repeat(64)}` }),
      resealed({ ...payload, stdout_arrivals: [[last - 1, "1"]] }),
      // Ends at the last byte, so only strictly growing offsets refuse it.
      resealed({
        ...payload,
        stdout_arrivals: [
          [last, "1"],
          [last, "2"],
        ],
      }),
      // Ends at the last byte with growing offsets, so only time that never goes back refuses it.
      resealed({
        ...payload,
        stdout_arrivals: [
          [3, "2"],
          [last, "1"],
        ],
      }),
      resealed({ ...payload, arrivals: "truncated" }),
      resealed({ ...payload, withheld: "credential_detected" }),
      // A record sealed whole for other bytes: only the receipt's digests tell it apart.
      `${canonicalJson(candidateRecord(pod.reservation, other))}\n`,
      // The same stdout and other stderr: only the receipt's stderr digest tells it apart.
      `${canonicalJson(candidateRecord(pod.reservation, capturedOutput('{"type":"agent_settled"}\n', "pi: other\n")))}\n`,
    ]) {
      await writeFile(path, damaged, { mode: 0o600 })
      expect(await reader.readTaskWorldPiCandidateOutput(attemptId)).toEqual({ kind: "invalid" })
      // The journal's own reading never reads 25.
      expect(canonicalJson(await reader.inspect(attemptId))).toBe(journal)
    }
    await writeFile(path, intact, { mode: 0o600 })
    expect(await reader.readTaskWorldPiCandidateOutput(attemptId)).toMatchObject({
      kind: "recorded",
    })
  })

  // Root reads a file whatever its mode, so only another user can make it unreadable.
  it.skipIf(process.getuid?.() === 0)(
    "throws a 25 it cannot read now instead of judging it",
    async () => {
      const pod = await reservedPod("goppi-docker-v5-output-unreadable-")
      const output = capturedOutput("ok\n")
      await pod.journalThroughMountCheck()
      await pod.store.persistStartIntent(pod.attemptId)
      await pod.store.persistTaskWorldPiCandidateOutput(
        pod.attemptId,
        candidateRecord(pod.reservation, output),
      )
      await vouch(pod, outputReceipt(pod, output))
      const path = join(
        pod.root,
        ".goppi/docker-attempts",
        pod.attemptId,
        "25-candidate-output.json",
      )
      await chmod(path, 0o000)
      try {
        // A read that failed at a system call may succeed on the next call (`storageFailureMayClear`).
        await expect(pod.store.readTaskWorldPiCandidateOutput(pod.attemptId)).rejects.toMatchObject(
          {
            code: "EACCES",
            syscall: expect.any(String),
          },
        )
      } finally {
        await chmod(path, 0o600)
      }
      expect(await pod.store.readTaskWorldPiCandidateOutput(pod.attemptId)).toMatchObject({
        kind: "recorded",
      })
    },
  )

  it("keeps only the digests of streams that hold any of the attempt's credentials", async () => {
    const pod = await reservedPod("goppi-docker-v5-output-withheld-")
    const output = capturedOutput("ok\n", `boot log ${SECRET}\n`)
    // The second credential is the one the output holds.
    const record = candidateRecord(pod.reservation, output, {
      credentials: ["unrelated-credential-0123456789", SECRET],
    })
    expect(record).toMatchObject({
      stdout_base64: null,
      stderr_base64: null,
      stdout_digest: output.stdout.digest("stdout"),
      stderr_digest: output.stderr.digest("stderr"),
      withheld: "credential_detected",
    })
    expect(
      candidateRecord(pod.reservation, capturedOutput("ok\n"), { credentials: [SECRET] }),
    ).toMatchObject({ withheld: null, stdout_base64: Buffer.from("ok\n").toString("base64") })
    await pod.journalThroughMountCheck()
    await pod.store.persistStartIntent(pod.attemptId)
    await pod.store.persistTaskWorldPiCandidateOutput(pod.attemptId, record)
    await vouch(pod, outputReceipt(pod, output))
    expect(await pod.store.readTaskWorldPiCandidateOutput(pod.attemptId)).toEqual({
      kind: "withheld",
      reason: "credential_detected",
      content_digest: record.content_digest,
    })
    const stored = await readFile(
      join(pod.root, ".goppi/docker-attempts", pod.attemptId, "25-candidate-output.json"),
    )
    expect(stored.includes(SECRET)).toBe(false)
  })

  it("reads an older journal whose receipt vouches for output it never stored as not_recorded", async () => {
    const pod = await reservedPod("goppi-docker-v5-output-older-")
    await pod.journalThroughMountCheck()
    await pod.store.persistStartIntent(pod.attemptId)
    await vouch(pod, outputReceipt(pod, capturedOutput("written before 25 existed\n")))
    expect(await pod.store.readTaskWorldPiCandidateOutput(pod.attemptId)).toEqual({
      kind: "not_recorded",
    })
  })

  it("indexes the first 65,536 stdout chunks by cumulative end and then marks the index truncated", async () => {
    const two = taskWorldPiStdoutArrivals()
    two.record(5, "10")
    two.record(10, "10")
    expect(two.index()).toEqual({
      stdout_arrivals: [
        [5, "10"],
        [15, "10"],
      ],
      arrivals: "complete",
    })
    const many = taskWorldPiStdoutArrivals()
    for (let chunk = 1; chunk <= 65_537; chunk += 1) many.record(1, String(chunk))
    const index = many.index()
    expect(index.arrivals).toBe("truncated")
    expect(index.stdout_arrivals).toHaveLength(65_536)
    expect(index.stdout_arrivals.at(-1)).toEqual([65_536, "65536"])
    // The truncated index is sealed and read back with the full stream it stopped indexing.
    const pod = await reservedPod("goppi-docker-v5-output-truncated-")
    const output = capturedOutput(Buffer.alloc(65_537, 0x61))
    await pod.journalThroughMountCheck()
    await pod.store.persistStartIntent(pod.attemptId)
    await pod.store.persistTaskWorldPiCandidateOutput(
      pod.attemptId,
      sealTaskWorldPiCandidateOutput(pod.reservation, {
        containerId: CANDIDATE_ID,
        output,
        index,
        credentials: [],
      }),
    )
    await vouch(pod, outputReceipt(pod, output))
    expect(await pod.store.readTaskWorldPiCandidateOutput(pod.attemptId)).toMatchObject({
      kind: "recorded",
      arrivals: "truncated",
    })
  })

  it("writes and reads back the largest record a v5 request may ask for", async () => {
    const base = taskWorldPiRequest()
    const cap = TASK_WORLD_PI_CANDIDATE_OUTPUT_LIMIT_BYTES
    const request = {
      ...base,
      limits: { ...base.limits, candidate: { ...base.limits.candidate, output_bytes: cap } },
    }
    const pod = await reservedPod("goppi-docker-v5-output-largest-", request)
    const output = capturedOutput(Buffer.alloc(cap, 0x61))
    // The widest index: every chunk's end has the cap's digits and every time twenty digits.
    const index = {
      stdout_arrivals: Array.from(
        { length: 65_536 },
        (_, chunk) => [cap - 65_535 + chunk, "99999999999999999999"] as const,
      ),
      arrivals: "complete" as const,
    }
    await pod.journalThroughMountCheck()
    await pod.store.persistStartIntent(pod.attemptId)
    await pod.store.persistTaskWorldPiCandidateOutput(
      pod.attemptId,
      sealTaskWorldPiCandidateOutput(pod.reservation, {
        containerId: CANDIDATE_ID,
        output,
        index,
        credentials: [],
      }),
    )
    await vouch(pod, outputReceipt(pod, output))
    const read = await pod.store.readTaskWorldPiCandidateOutput(pod.attemptId)
    expect(read?.kind).toBe("recorded")
    expect(read?.kind === "recorded" && read.output.stdout.byteLength).toBe(cap)
  }, 120_000)

  it("keeps a scanner failure distinct while withholding candidate bytes", async () => {
    const pod = await reservedPod("goppi-docker-v5-output-scan-failed-")
    const output = capturedOutput("clean output")
    const credentials = new Proxy(["goppi-scan-failure-canary-012345"], {
      get(target, property, receiver) {
        if (property === Symbol.iterator)
          return () => ({
            next() {
              throw new Error("synthetic scan failure")
            },
          })
        return Reflect.get(target, property, receiver)
      },
    })
    const record = sealTaskWorldPiCandidateOutput(pod.reservation, {
      containerId: CANDIDATE_ID,
      output,
      index: { stdout_arrivals: [], arrivals: "complete" },
      credentials,
    })
    expect(record).toMatchObject({
      stdout_base64: null,
      stderr_base64: null,
      withheld: "scan_failed",
    })
  })
})

/** A sealed `25` for this pod's candidate, its stdout indexed as one chunk at time 1. */
function candidateRecord(
  reservation: DockerReservationV5,
  output: CapturedOutput,
  options: Readonly<{ containerId?: string; credentials?: readonly string[] }> = {},
) {
  const index = taskWorldPiStdoutArrivals()
  if (output.stdout.byteLength > 0) index.record(output.stdout.byteLength, "1")
  return sealTaskWorldPiCandidateOutput(reservation, {
    containerId: options.containerId ?? CANDIDATE_ID,
    output,
    index: index.index(),
    credentials: options.credentials ?? [],
  })
}

/** A `25` payload sealed again after a change, so only the changed field can fail it. */
function resealed(payload: Record<string, unknown>): string {
  const content_digest = calculateLengthPrefixedSha256([
    "goppi:task-world-pi-candidate-output:v1",
    canonicalJson(payload),
  ])
  return `${canonicalJson({ ...payload, content_digest })}\n`
}

/** The rest of a concluded pod's journal through its receipt, which vouches as `receipt` does. */
async function vouch(
  pod: Awaited<ReturnType<typeof reservedPod>>,
  receipt: DockerProcessReceipt,
): Promise<void> {
  await pod.store.persistTerminalObserved(pod.attemptId, receipt)
  await pod.store.persistTaskWorldPiRecord(pod.attemptId, pod.gatewayTerminal)
  await pod.store.persistTaskWorldPiRecord(pod.attemptId, ledgerRecord(pod.reservation))
  await pod.store.persistReceipt(pod.attemptId, receipt)
}

const SECRET = "provider-live-key-0123456789abcdef"

/** A completed receipt for the pod's candidate that vouches for these streams. */
function outputReceipt(
  pod: Awaited<ReturnType<typeof reservedPod>>,
  output: CapturedOutput,
): DockerProcessReceipt {
  const { content_digest: _digest, ...receipt } = pod.receipt("completed")
  return sealDockerProcessReceiptFixture({
    ...receipt,
    output_available: true,
    stdout_digest: output.stdout.digest("stdout"),
    stderr_digest: output.stderr.digest("stderr"),
  })
}

const CANDIDATE_ID = "c".repeat(64)
const GATEWAY_ID = "d".repeat(64)

function precreate(status: "matches_request" | "workspace_changed") {
  return {
    schema: "goppi.task_world_pi_precreate_checked.v1" as const,
    status,
    binding_check:
      status === "matches_request" ? ("caller_confirmed" as const) : ("not_reached" as const),
  }
}

function piReservationInput(
  store: DockerAttemptStore,
  request: ReturnType<typeof taskWorldPiRequest>,
) {
  const validated = validateTaskWorldPiDockerRequestV5(request)
  if (!validated.ok) throw new Error("fixture request invalid")
  const name = dockerContainerName(store.projectScopeId, request.attempt_id)
  return {
    attempt_id: request.attempt_id,
    request_digest: validated.requestDigest,
    image_repo_digest: request.candidate.image_repo_digest,
    image_id: `sha256:${"a".repeat(64)}`,
    platform: "linux",
    architecture: "arm64",
    container_name: name,
    project_scope_id: store.projectScopeId,
    request: validated.request,
    gateway: {
      image_repo_digest: request.gateway.image_repo_digest,
      image_id: `sha256:${"b".repeat(64)}`,
      container_name: `${name}-gateway`,
    },
    volume_name: `${name}-sock`,
    collector_name: `${name}-collector`,
  }
}

async function reservedPod(
  prefix: string,
  request: ReturnType<typeof taskWorldPiRequest> = taskWorldPiRequest(),
  daemonBinding?: Parameters<DockerAttemptStore["reserveTaskWorldPi"]>[1],
) {
  const root = await mkdtemp(join(tmpdir(), prefix))
  roots.add(root)
  const store = await createDockerAttemptStore(root)
  const reserved = await store.reserveTaskWorldPi(piReservationInput(store, request), daemonBinding)
  if (reserved.kind !== "reserved") throw new Error("fixture reservation existed")
  const reservation: DockerReservationV5 = reserved.reservation
  const attemptId = request.attempt_id
  const limits = request.limits
  const mountCheck = sealTaskWorldPiMountCheckpoint({
    schema: "goppi.task_world_pi_mount_checked.v1",
    container_id: CANDIDATE_ID,
    workspace_source: request.workspace.canonical_path,
    workspace_target: "/work",
    workspace_rw: true,
    controls_source: request.controls.canonical_path,
    controls_target: "/goppi/controls",
    controls_rw: false,
    volume_name: reservation.volume_name,
    volume_target: "/goppi/gateway",
    volume_rw: false,
    git_tmpfs: "ro,nosuid,nodev,size=1048576,mode=0555",
    user: "501:20",
    network: "none",
    readonly_rootfs: true,
    memory_bytes: limits.candidate.memory_bytes,
    nano_cpus: 1_000_000_000,
    pids: limits.candidate.pids,
  })
  const pod = {
    root,
    store,
    attemptId,
    reservation,
    mountCheck,
    volumeCreated: {
      schema: "goppi.task_world_pi_volume_created.v1" as const,
      volume_name: reservation.volume_name,
    },
    gatewayCreated: {
      schema: "goppi.task_world_pi_gateway_created.v1" as const,
      container_id: GATEWAY_ID,
      container_name: reservation.gateway.container_name,
      image_id: reservation.gateway.image_id,
    },
    gatewayCheck: sealTaskWorldPiGatewayCheck({
      schema: "goppi.task_world_pi_gateway_checked.v1",
      container_id: GATEWAY_ID,
      volume_name: reservation.volume_name,
      volume_target: "/goppi/gateway",
      volume_rw: true,
      user: "0:0",
      network: "none",
      readonly_rootfs: true,
      cap_add: "CHOWN",
      memory_bytes: limits.gateway.memory_bytes,
      nano_cpus: 1_000_000_000,
      pids: limits.gateway.pids,
      source_digest: request.gateway.source_digest,
    }),
    gatewayStartIntent: {
      schema: "goppi.task_world_pi_gateway_start_intended.v1" as const,
      owner_instance_id: store.owner.instance_id,
    },
    gatewayTerminal: {
      schema: "goppi.task_world_pi_gateway_terminal.v1" as const,
      container_id: GATEWAY_ID,
      state: "killed" as const,
      ownership: "exact" as const,
      exit_code: 137,
      oom_killed: false,
      observed_started_at: "2026-11-13T00:00:00.000Z",
      observed_finished_at: "2026-11-13T00:00:02.000Z",
    },
    candidate: {
      schema: "goppi.docker_container_created.v1" as const,
      container_id: CANDIDATE_ID,
      container_name: reservation.container_name,
      image_id: reservation.image_id,
    },
    receipt: (reason: DockerTerminalReason): DockerProcessReceipt =>
      sealDockerProcessReceipt({
        schema: "goppi.docker_process_receipt.v1",
        evidence_class: "trusted_local_operator_observation",
        attempt_id: attemptId,
        request_digest: reservation.request_digest,
        image_repo_digest: reservation.image_repo_digest,
        image_id: reservation.image_id,
        platform: "linux",
        architecture: "arm64",
        container_id: reason === "interrupted_before_start" ? null : CANDIDATE_ID,
        termination_reason: reason,
        exit_code: reason === "completed" ? 0 : null,
        oom_killed: false,
        output_available: false,
        stdout_digest: null,
        stderr_digest: null,
        observed_started_at: null,
        observed_finished_at: "2026-11-13T00:00:01.000Z",
        duration_ms: null,
      }),
    async journalThroughMountCheck() {
      await store.persistTaskWorldPiRecord(attemptId, pod.volumeCreated)
      await store.persistTaskWorldPiRecord(attemptId, pod.gatewayCreated)
      await store.persistTaskWorldPiRecord(attemptId, pod.gatewayCheck)
      await store.persistTaskWorldPiRecord(attemptId, pod.gatewayStartIntent)
      await store.persistTaskWorldPiRecord(attemptId, precreate("matches_request"))
      await store.persistContainer(attemptId, pod.candidate)
      await store.persistMountCheck(attemptId, mountCheck)
    },
  }
  return pod
}

/**
 * A case that settles a v5 pod over the 5,000-file reserved base. One pod took about 2.5-3 s here
 * and 5-10 s on a loaded Linux CI runner, past Vitest's 10 s default.
 */
const SETTLED_POD_TIMEOUT_MS = 30_000

async function settledPod(
  prefix: string,
  request: ReturnType<typeof taskWorldPiRequest> = taskWorldPiRequest(),
) {
  const pod = await reservedPod(prefix, request)
  await pod.journalThroughMountCheck()
  await pod.store.persistStartIntent(pod.attemptId)
  const receipt = pod.receipt("completed")
  await pod.store.persistTerminalObserved(pod.attemptId, receipt)
  await pod.store.persistTaskWorldPiRecord(pod.attemptId, pod.gatewayTerminal)
  await pod.store.persistTaskWorldPiRecord(pod.attemptId, ledgerRecord(pod.reservation))
  await pod.store.persistReceipt(pod.attemptId, receipt)
  await pod.store.persistCleanup(pod.attemptId, CANDIDATE_ID)
  await pod.store.persistTaskWorldPiRecord(pod.attemptId, {
    schema: "goppi.task_world_pi_gateway_cleaned.v1",
    container_id: GATEWAY_ID,
    ownership: "exact",
  })
  await pod.store.persistTaskWorldPiRecord(pod.attemptId, {
    schema: "goppi.task_world_pi_volume_removed.v1",
    volume_name: pod.reservation.volume_name,
    state: "removed",
  })
  const snapshot = await (await openDockerAttemptReader(pod.root)).inspect(pod.attemptId)
  if (snapshot === null) throw new Error("settled pod has no snapshot")
  return { pod, snapshot }
}

/** 5,000 reserved files removed plus at most 101 observed additions: a scanner-admissible delta. */
function changedPiWorkspace(
  addedCount: 100 | 101,
  options: Readonly<{ excludedWritePath?: string; allowedNewCount?: number }> = {},
) {
  const base = [
    ...Array.from({ length: 4_999 }, (_unused, index) => ({
      path: `src/base-${index.toString().padStart(4, "0")}.js`,
      mode: "100644" as const,
      sha256: `sha256:${"1".repeat(64)}`,
      size_bytes: 1,
    })),
    {
      path: "src/state.js",
      mode: "100644" as const,
      sha256: `sha256:${"1".repeat(64)}`,
      size_bytes: 30,
    },
  ]
  const scan = Array.from({ length: addedCount }, (_unused, index) => ({
    path: `src/new-${index.toString().padStart(4, "0")}.js`,
    mode: "100644" as const,
    sha256: `sha256:${"e".repeat(64)}`,
    size_bytes: 1,
  }))
  const request = taskWorldPiRequest({
    baseFiles: base,
    allowedWritePaths: base
      .map((file) => file.path)
      .filter((path) => path !== options.excludedWritePath),
    allowedNewPaths: scan.slice(0, options.allowedNewCount ?? 100).map((file) => file.path),
  })
  return { base, scan, request }
}

function classifyStoredPiObservation(
  snapshot: NonNullable<Awaited<ReturnType<DockerAttemptReader["inspect"]>>>,
  observation: NonNullable<Awaited<ReturnType<DockerAttemptReader["readTaskWorldPiObservation"]>>>,
) {
  const reservation = snapshot.reservation
  if (reservation.schema !== "goppi.docker_attempt_reservation.v5")
    throw new Error("expected v5 reservation")
  const policy = {
    task_id: reservation.request.task_id,
    attempt_id: reservation.attempt_id,
    content_digest: reservation.request.policy_digest,
  } as TaskWorldExecutionPolicy
  return classifyTaskWorldExecutionAttempt({
    stored: { policy, grant: null, claim: null },
    policyBound: true,
    snapshot,
    observation,
    owner: { host: "this_host", pid_present: false },
    nowMs: Date.now(),
  })
}

function ledgerRecord(reservation: DockerReservationV5) {
  const line = (event: Record<string, unknown>) =>
    `${JSON.stringify({ task_id: TASK_WORLD_PI_FIXTURE_TASK_ID, attempt_id: reservation.attempt_id, ...event })}\n`
  const text = [1, 2]
    .flatMap((request) => [
      line({ request, state: "admitted" }),
      line({ request, state: "forwarded" }),
      line({ request, state: "upstream_completed" }),
    ])
    .join("")
  return sealTaskWorldPiLedgerRecord(reservation, { status: "collected", text })
}

function taskWorldRequest(): TaskWorldDockerRequestV3 {
  const files = [
    {
      path: "README.md",
      mode: "100644" as const,
      sha256: `sha256:${"1".repeat(64)}`,
      size_bytes: 6,
    },
  ]
  return {
    schema: "goppi.docker_process_request.v3",
    operation: "task_world_fixture",
    attempt_id: "v3-store",
    image_repo_digest: `node@sha256:${"a".repeat(64)}`,
    executable: "/usr/local/bin/node",
    argv: ["-e", "process.stdout.write('fixture')"],
    working_directory: "/work",
    stdin: { content: "", max_bytes: 1 },
    environment: {},
    network: "none",
    limits: {
      workload_timeout_ms: 1_000,
      docker_cli_timeout_ms: 1_000,
      output_bytes: 1_024,
      memory_bytes: 128 * 1_024 * 1_024,
      cpu_count: 1,
      pids: 64,
      tmpfs_bytes: 16 * 1_024 * 1_024,
    },
    profile: "deterministic_two_file.v1",
    user: { uid: 501, gid: 20 },
    workspace: {
      source_kind: "candidate_workspace",
      source_provenance: "caller_supplied_unverified",
      source_leaf_relative: "v3-store/workspace",
      canonical_path: "/private/tmp/v3-store/workspace",
      identity: { dev: "1", ino: "2", uid: 501, gid: 20, mode: 16832 },
      materialize_receipt_digest: `sha256:${"2".repeat(64)}`,
      agent_draft_digest: `sha256:${"3".repeat(64)}`,
      base_tree_oid: "4".repeat(40),
      exposure_digest: `sha256:${"5".repeat(64)}`,
      base_inventory_digest: taskWorldBaseInventoryDigest(files),
      base_files: files,
      target: "/work",
      mode: "readwrite",
    },
  }
}

/** Reserves a v4 attempt and journals its container, mount check and start intent. */
async function startedCalibration(
  store: Awaited<ReturnType<typeof createDockerAttemptStore>>,
  request: TaskWorldDockerRequestV4,
  daemonBinding?: typeof DAEMON_BINDING,
): Promise<void> {
  const validated = validateTaskWorldDockerRequestV4(request)
  if (!validated.ok) throw new Error(validated.code)
  await store.reserveTaskWorldCalibration(
    {
      attempt_id: request.attempt_id,
      request_digest: validated.requestDigest,
      image_repo_digest: request.image_repo_digest,
      image_id: `sha256:${"b".repeat(64)}`,
      platform: "linux",
      architecture: "amd64",
      container_name: "goppi-v4-output",
      project_scope_id: store.projectScopeId,
      request,
    },
    daemonBinding,
  )
  await store.persistContainer(request.attempt_id, {
    schema: "goppi.docker_container_created.v1",
    container_id: "c".repeat(64),
    container_name: "goppi-v4-output",
    image_id: `sha256:${"b".repeat(64)}`,
  })
  await store.persistMountCheck(
    request.attempt_id,
    sealTaskWorldCalibrationMountCheckpoint({
      schema: "goppi.task_world_calibration_mount_checked.v1",
      container_id: "c".repeat(64),
      workspace_source: request.workspace.canonical_path,
      workspace_target: "/work",
      workspace_rw: false,
      test_source: request.test.canonical_path,
      test_target: "/goppi/acceptance/test.mjs",
      test_rw: false,
      git_tmpfs: "ro,nosuid,nodev,size=1048576,mode=0555",
      user: "65532:65532",
      network: "none",
      readonly_rootfs: true,
      memory_bytes: request.limits.memory_bytes,
      nano_cpus: 1_000_000_000,
      pids: request.limits.pids,
    }),
  )
  await store.persistStartIntent(request.attempt_id)
}

/** The stored output a reader returns, as plain bytes for an assertion; null for none. */
async function storedBytes(
  reader: Pick<DockerAttemptReader, "readCalibrationOutput">,
  attemptId: string,
): Promise<ReturnType<typeof outputBytes> | null> {
  const output = await reader.readCalibrationOutput(attemptId)
  return output === null ? null : outputBytes(output)
}

/** A completed run's receipt vouching for these stdout bytes and an empty stderr. */
function completedReceipt(request: TaskWorldDockerRequestV4, stdout: Buffer): DockerProcessReceipt {
  const validated = validateTaskWorldDockerRequestV4(request)
  if (!validated.ok) throw new Error(validated.code)
  return sealDockerProcessReceipt({
    schema: "goppi.docker_process_receipt.v1",
    evidence_class: "trusted_local_operator_observation",
    attempt_id: request.attempt_id,
    request_digest: validated.requestDigest,
    image_repo_digest: request.image_repo_digest,
    image_id: `sha256:${"b".repeat(64)}`,
    platform: "linux",
    architecture: "amd64",
    container_id: "c".repeat(64),
    termination_reason: "completed",
    exit_code: 0,
    oom_killed: false,
    output_available: true,
    stdout_digest: capturedStream(stdout).digest("stdout"),
    stderr_digest: capturedStream("").digest("stderr"),
    observed_started_at: "2026-11-13T00:00:00.000Z",
    observed_finished_at: "2026-11-13T00:00:01.000Z",
    duration_ms: 1_000,
  })
}

function taskWorldCalibrationRequest(): TaskWorldDockerRequestV4Retired {
  const files = [
    {
      path: "README.md",
      mode: "100644" as const,
      sha256: `sha256:${"1".repeat(64)}`,
      size_bytes: 6,
    },
  ]
  const inventoryDigest = taskWorldBaseInventoryDigest(files)
  const testSha = `sha256:${"c".repeat(64)}`
  return {
    schema: "goppi.docker_process_request.v4",
    operation: "task_world_acceptance_calibration",
    attempt_id: "v4-store",
    image_repo_digest: `node@sha256:${"a".repeat(64)}`,
    executable: "/usr/local/bin/node",
    argv: ["--input-type=module", "-e", taskWorldCalibrationLoaderSource(inventoryDigest, testSha)],
    working_directory: "/work",
    stdin: { content: "", max_bytes: 1 },
    environment: {},
    network: "none",
    limits: taskWorldRequest().limits,
    profile: "node_esm_json_verdict.v1",
    user: { uid: 65532, gid: 65532 },
    workspace: {
      source_kind: "evaluator_calibration_workspace",
      source_provenance: "caller_supplied_locally_checked",
      source_leaf_relative: "v4-store/workspace",
      canonical_path: "/private/tmp/v4-store/workspace",
      identity: { dev: "1", ino: "2", uid: 501, gid: 20, mode: 16877 },
      task_id: `task-${"a".repeat(32)}`,
      test_id: `test-${"b".repeat(32)}`,
      control_id: "base",
      inventory_digest: inventoryDigest,
      files,
      target: "/work",
      mode: "readonly",
    },
    test: {
      source_kind: "caller_declared_private_test",
      source_leaf_relative: "v4-store/test/test.mjs",
      canonical_path: "/private/tmp/v4-store/test/test.mjs",
      identity: { dev: "1", ino: "3", uid: 501, gid: 20, mode: 33060 },
      size_bytes: 100,
      sha256: testSha,
      declared_candidate_digest: `sha256:${"d".repeat(64)}`,
      declared_seal_digest: `sha256:${"e".repeat(64)}`,
      binding_provenance: "caller_supplied_unverified",
      target: "/goppi/acceptance/test.mjs",
      mode: "readonly",
    },
  }
}

function taskWorldAttemptRequest(): TaskWorldDockerRequestV4Retired {
  const request = taskWorldCalibrationRequest()
  const attemptId = `acc-${"a".repeat(32)}`
  return {
    ...request,
    operation: "task_world_attempt_acceptance",
    attempt_id: attemptId,
    workspace: {
      ...request.workspace,
      source_kind: "evaluator_attempt_workspace",
      source_leaf_relative: `${attemptId}/workspace`,
      canonical_path: join(tmpdir(), attemptId, "workspace"),
      control_id: "attempt_patch",
    },
    test: {
      ...request.test,
      source_leaf_relative: `${attemptId}/test/test.mjs`,
      canonical_path: join(tmpdir(), attemptId, "test/test.mjs"),
    },
  }
}

function sealContainerCreateOutcome(
  snapshot: DockerAttemptSnapshot,
  containerId: string,
  calls: 1 | 2 | null,
  adopted: boolean,
) {
  if (snapshot.daemonBinding === null || snapshot.reservationEnvelopeDigest === null)
    throw new Error("bound create outcome requires reservation identity")
  const payload = {
    schema: "goppi.docker_container_create_outcome.v1" as const,
    attempt_id: snapshot.reservation.attempt_id,
    request_digest: snapshot.reservation.request_digest,
    owner_instance_id: snapshot.reservation.owner.instance_id,
    reservation_envelope_digest: snapshot.reservationEnvelopeDigest,
    daemon_binding: snapshot.daemonBinding,
    container_id: containerId,
    calls,
    adopted,
  }
  return {
    ...payload,
    content_digest: calculateLengthPrefixedSha256([
      "goppi:docker-container-create-outcome:v1",
      canonicalJson(payload),
    ]),
  }
}

function reservationInput(attemptId: string, projectScopeId: string) {
  return {
    attempt_id: attemptId,
    request_digest: `sha256:${"a".repeat(64)}`,
    image_repo_digest: `node@sha256:${"b".repeat(64)}`,
    image_id: `sha256:${"c".repeat(64)}`,
    platform: "linux",
    architecture: "amd64",
    container_name: `goppi-${attemptId}`,
    project_scope_id: projectScopeId,
  }
}
