import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { describe, expect, it } from "vitest"

import { sealStageArtifact } from "../../src/artifacts/contracts.js"
import { ArtifactStoreError, createFileStageArtifactStore } from "../../src/artifacts/store.js"
import { sealStageStopReceipt } from "../../src/measurement/receipts.js"
import {
  ProjectArtifactTooLargeError,
  ProjectReadBudgetExceededError,
} from "../../src/project/artifacts.js"
import { DIGEST_A, DIGEST_B } from "../contracts/fixtures.js"

describe("file stage artifact store", () => {
  it("stores and reads the same sealed artifact by stage input digest", async () => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "goppi-artifacts-"))
    const store = createFileStageArtifactStore(root)
    const artifact = closedArtifact()

    // When
    await store.put(artifact)
    const loaded = await store.get(DIGEST_A, "same_batch", DIGEST_B)

    // Then
    expect(loaded).toEqual(artifact)
  })

  it("rejects a tampered sealed artifact instead of repairing it", async () => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "goppi-artifacts-tamper-"))
    const store = createFileStageArtifactStore(root)
    const artifact = closedArtifact()
    await store.put(artifact)
    const path = store.artifactPath(artifact.run_id, artifact.content_digest)
    const tampered = JSON.parse(await readFile(path, "utf8"))
    await writeFile(path, `${JSON.stringify({ ...tampered, classification: "rejected" })}\n`)

    // When / Then
    await expect(store.get(DIGEST_A, "same_batch", DIGEST_B)).rejects.toBeInstanceOf(
      ArtifactStoreError,
    )
  })

  it("rejects a conflicting immutable reference", async () => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "goppi-artifacts-conflict-"))
    const store = createFileStageArtifactStore(root)
    const artifact = closedArtifact()
    await store.put(artifact)
    const referencePath = store.referencePath(DIGEST_A, "same_batch", DIGEST_B)
    await mkdir(dirname(referencePath), { recursive: true })
    await writeFile(referencePath, `${JSON.stringify({ schema: "corrupt" })}\n`)

    // When / Then
    await expect(store.put(artifact)).rejects.toMatchObject({ code: "IMMUTABLE_CONFLICT" })
  })

  it("allows exactly one concurrent writer for a stage input reference", async () => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "goppi-artifacts-race-"))
    const store = createFileStageArtifactStore(root)
    const first = closedArtifact()
    const second = closedArtifact("competing result")

    // When
    const results = await Promise.allSettled([store.put(first), store.put(second)])
    const stored = await store.get(DIGEST_A, "same_batch", DIGEST_B)

    // Then
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1)
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1)
    expect([first.content_digest, second.content_digest]).toContain(stored?.content_digest)
  })

  it("applies independent reference and artifact limits to the bytes it parses", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-artifacts-bounds-"))
    const writer = createFileStageArtifactStore(root)
    const artifact = closedArtifact()
    await writer.put(artifact)
    const referenceBytes = await readFile(writer.referencePath(DIGEST_A, "same_batch", DIGEST_B))
    const artifactBytes = await readFile(writer.artifactPath(DIGEST_A, artifact.content_digest))

    await expect(
      createFileStageArtifactStore(root, {
        referenceMaxBytes: referenceBytes.length,
        artifactMaxBytes: artifactBytes.length,
      }).get(DIGEST_A, "same_batch", DIGEST_B),
    ).resolves.toEqual(artifact)
    await expect(
      createFileStageArtifactStore(root, {
        referenceMaxBytes: referenceBytes.length - 1,
        artifactMaxBytes: artifactBytes.length,
      }).get(DIGEST_A, "same_batch", DIGEST_B),
    ).rejects.toBeInstanceOf(ProjectArtifactTooLargeError)
    await expect(
      createFileStageArtifactStore(root, {
        referenceMaxBytes: referenceBytes.length,
        artifactMaxBytes: artifactBytes.length - 1,
      }).get(DIGEST_A, "same_batch", DIGEST_B),
    ).rejects.toBeInstanceOf(ProjectArtifactTooLargeError)
  })

  it("shares one aggregate budget across the reference and artifact without changing missingness", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-artifacts-budget-"))
    const writer = createFileStageArtifactStore(root)
    const artifact = closedArtifact()
    await writer.put(artifact)
    const referenceBytes = await readFile(writer.referencePath(DIGEST_A, "same_batch", DIGEST_B))
    const artifactBytes = await readFile(writer.artifactPath(DIGEST_A, artifact.content_digest))
    const exactBudget = { remainingBytes: referenceBytes.length + artifactBytes.length }

    await expect(
      createFileStageArtifactStore(root, {
        referenceMaxBytes: referenceBytes.length,
        artifactMaxBytes: artifactBytes.length,
        budget: exactBudget,
      }).get(DIGEST_A, "same_batch", DIGEST_B),
    ).resolves.toEqual(artifact)
    expect(exactBudget.remainingBytes).toBe(0)

    await expect(
      createFileStageArtifactStore(root, {
        referenceMaxBytes: referenceBytes.length,
        artifactMaxBytes: artifactBytes.length,
        budget: { remainingBytes: referenceBytes.length + artifactBytes.length - 1 },
      }).get(DIGEST_A, "same_batch", DIGEST_B),
    ).rejects.toBeInstanceOf(ProjectReadBudgetExceededError)
    await expect(
      createFileStageArtifactStore(root, {
        referenceMaxBytes: 1,
        artifactMaxBytes: 1,
        budget: { remainingBytes: 2 },
      }).get(DIGEST_A, "same_batch", `sha256:${"c".repeat(64)}`),
    ).resolves.toBeUndefined()
  })
})

describe("artifact stage store immutable writer compatibility", () => {
  it("preserves generic bytes and typed stage validation", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-artifacts-compat-"))
    const store = createFileStageArtifactStore(root)
    const artifact = closedArtifact()

    await store.put(artifact)
    const artifactPath = store.artifactPath(artifact.run_id, artifact.content_digest)
    const originalBytes = await readFile(artifactPath, "utf8")
    await store.put(artifact)

    expect(await readFile(artifactPath, "utf8")).toBe(originalBytes)

    for (const bytes of ['{"different":true}\n', "not-json\n"]) {
      const conflictRoot = await mkdtemp(join(tmpdir(), "goppi-artifacts-compat-conflict-"))
      const conflictStore = createFileStageArtifactStore(conflictRoot)
      const referencePath = conflictStore.referencePath(DIGEST_A, "same_batch", DIGEST_B)
      await mkdir(dirname(referencePath), { recursive: true, mode: 0o700 })
      await writeFile(referencePath, bytes, { encoding: "utf8", mode: 0o600 })
      await expect(conflictStore.put(artifact)).rejects.toMatchObject({
        code: "IMMUTABLE_CONFLICT",
      })
    }

    const invalid = { ...JSON.parse(originalBytes), content_digest: DIGEST_B }
    await writeFile(artifactPath, `${JSON.stringify(invalid)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    })
    await expect(store.get(DIGEST_A, "same_batch", DIGEST_B)).rejects.toMatchObject({
      code: "STORED_ARTIFACT_INVALID",
    })
  })
})

function closedArtifact(limitation = "fixture interrupted") {
  const stopReceipt = sealStageStopReceipt({
    schema: "goppi.stage_stop_receipt.v1",
    run_id: DIGEST_A,
    stage: "same_batch",
    stage_input_digest: DIGEST_B,
    reason: "partial",
    hard_failures: [],
    limitations: [limitation],
  })
  return sealStageArtifact({
    schema: "goppi.cycle_stage_artifact.v1",
    run_id: DIGEST_A,
    stage: "same_batch",
    stage_input_digest: DIGEST_B,
    status: "closed",
    from_state: "proposed",
    next_state: "proposed",
    classification: "indeterminate",
    stop_receipt: stopReceipt,
    reason_codes: ["partial_stage"],
    hard_failures: [],
    limitations: stopReceipt.limitations,
    decision: {
      human_review: "required",
      merge_authorized: false,
      revert_authorized: false,
    },
  })
}
