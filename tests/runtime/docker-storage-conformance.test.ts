import { mkdtemp, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { sealDockerProcessReceipt } from "../../src/runtime/docker-contracts.js"
import {
  createDockerAttemptStore,
  openDockerAttemptReader,
} from "../../src/runtime/docker-store.js"

const ATTEMPT_ID = "storage-conformance-1"
const REQUEST_DIGEST = `sha256:${"a".repeat(64)}`
const IMAGE_REPO_DIGEST = `node@sha256:${"b".repeat(64)}`
const IMAGE_ID = `sha256:${"c".repeat(64)}`
const CONTAINER_ID = "d".repeat(12)
const roots = new Set<string>()

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { force: true, recursive: true })))
  roots.clear()
})

describe("Docker journal shared-storage conformance", () => {
  it("retries immutable checkpoints across reopen and rejects a conflicting receipt", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-docker-storage-conformance-"))
    roots.add(root)
    const first = await createDockerAttemptStore(root)
    const reservationInput = {
      attempt_id: ATTEMPT_ID,
      request_digest: REQUEST_DIGEST,
      image_repo_digest: IMAGE_REPO_DIGEST,
      image_id: IMAGE_ID,
      platform: "linux",
      architecture: "amd64",
      container_name: "goppi-storage-conformance-1",
      project_scope_id: first.projectScopeId,
    }
    await expect(first.reserve(reservationInput)).resolves.toMatchObject({ kind: "reserved" })
    const checkpoint = {
      schema: "goppi.docker_container_created.v1" as const,
      container_id: CONTAINER_ID,
      container_name: reservationInput.container_name,
      image_id: IMAGE_ID,
    }
    const receipt = dockerReceipt("2026-09-10T00:00:01.000Z")
    await first.persistContainer(ATTEMPT_ID, checkpoint)
    await first.persistStartIntent(ATTEMPT_ID)
    await first.persistTerminalObserved(ATTEMPT_ID, receipt)
    await first.persistReceipt(ATTEMPT_ID, receipt)
    await first.persistCleanup(ATTEMPT_ID, CONTAINER_ID)
    const receiptPath = join(root, ".goppi", "docker-attempts", ATTEMPT_ID, "receipt.json")
    const original = await stat(receiptPath)

    await first.persistContainer(ATTEMPT_ID, checkpoint)
    await first.persistStartIntent(ATTEMPT_ID)
    await first.persistReceipt(ATTEMPT_ID, receipt)
    const reopened = await createDockerAttemptStore(root)
    await expect(reopened.reserve(reservationInput)).resolves.toMatchObject({ kind: "existing" })
    await reopened.persistContainer(ATTEMPT_ID, checkpoint)
    await reopened.persistReceipt(ATTEMPT_ID, receipt)
    const replayed = await stat(receiptPath)

    expect({ dev: replayed.dev, ino: replayed.ino }).toEqual({
      dev: original.dev,
      ino: original.ino,
    })
    await expect(reopened.inspect(ATTEMPT_ID)).resolves.toMatchObject({
      reservation: { attempt_id: ATTEMPT_ID },
      container: checkpoint,
      startIntended: true,
      receipt,
    })

    await expect(
      reopened.persistReceipt(ATTEMPT_ID, dockerReceipt("2026-09-10T00:00:02.000Z")),
    ).rejects.toMatchObject({ code: "IMMUTABLE_CONFLICT" })
    await expect(reopened.inspect(ATTEMPT_ID)).resolves.toMatchObject({ receipt })
    const reader = await openDockerAttemptReader(root)
    await expect(reader.inspect(ATTEMPT_ID)).resolves.toMatchObject({
      terminalObserved: receipt,
      receipt,
      cleanup: "removed",
    })
  })
})

function dockerReceipt(observedFinishedAt: string) {
  return sealDockerProcessReceipt({
    schema: "goppi.docker_process_receipt.v1",
    evidence_class: "trusted_local_operator_observation",
    attempt_id: ATTEMPT_ID,
    request_digest: REQUEST_DIGEST,
    image_repo_digest: IMAGE_REPO_DIGEST,
    image_id: IMAGE_ID,
    platform: "linux",
    architecture: "amd64",
    container_id: CONTAINER_ID,
    termination_reason: "completed",
    exit_code: 0,
    oom_killed: false,
    output_available: true,
    stdout_digest: `sha256:${"e".repeat(64)}`,
    stderr_digest: `sha256:${"f".repeat(64)}`,
    observed_started_at: "2026-09-10T00:00:00.000Z",
    observed_finished_at: observedFinishedAt,
    duration_ms: 1_000,
  })
}
