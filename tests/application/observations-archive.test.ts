import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import {
  createPortableObservationArchive,
  readPortableObservationArchive,
  readRestoredBaselineObservation,
  restorePortableObservationArchiveReadOnly,
} from "../../src/application/observations/archive.js"
import {
  calculateBaselineObservationManifestDigest,
  calculateObservationArtifactDigest,
} from "../../src/application/observations/contracts.js"
import {
  readBaselineObservation,
  saveBaselineObservation,
} from "../../src/application/observations/store.js"
import { writeImmutableProjectJson } from "../../src/project/immutable-artifacts.js"

const DIGEST_A = `sha256:${"a".repeat(64)}`
const DIGEST_B = `sha256:${"b".repeat(64)}`
const DIGEST_C = `sha256:${"c".repeat(64)}`
const roots = new Set<string>()

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("portable private observation archives", () => {
  it("refuses nested roots whose ordinary directory name begins with two dots", async () => {
    const source = await temporaryRoot("archive-containment")
    const nested = join(source, "..backup")
    await mkdir(nested, { mode: 0o700 })
    await expect(
      createPortableObservationArchive(source, nested, [DIGEST_A]),
    ).rejects.toMatchObject({ code: "OBSERVATION_ARCHIVE_ROOT_CONFLICT" })
    await expect(
      createPortableObservationArchive(nested, source, [DIGEST_A]),
    ).rejects.toMatchObject({ code: "OBSERVATION_ARCHIVE_ROOT_CONFLICT" })
    expect(await readdir(nested)).toEqual([])
    expect(await readdir(source)).toEqual(["..backup"])
  })

  it("copies an explicit verified closure and restores it only as read-only evidence", async () => {
    const source = await temporaryRoot("archive-source")
    const archiveRoot = await temporaryRoot("archive-target")
    const destination = await temporaryRoot("archive-restore")
    const audit = await saveBaselineObservation(source, input("audit-case", "audit_private"))
    const verdict = await saveBaselineObservation(source, input("verdict-case", "verdict_only"))

    const archive = await createPortableObservationArchive(source, archiveRoot, [
      verdict.observation_id,
      audit.observation_id,
    ])
    expect(archive.execution_authority).toBe("not_included")
    expect(archive.authenticity).toBe("content_digest_only")
    expect(archive.observations.map((entry) => entry.observation_id)).toEqual(
      [audit.observation_id, verdict.observation_id].sort(),
    )
    await expect(readPortableObservationArchive(archiveRoot, archive.archive_id)).resolves.toEqual(
      archive,
    )
    expect((await readdir(join(archiveRoot, ".goppi"))).sort()).toEqual([
      ".gitignore",
      "observation-archives",
    ])

    const restored = await restorePortableObservationArchiveReadOnly(
      archiveRoot,
      destination,
      archive.archive_id,
    )
    expect(restored).toMatchObject({
      observation_count: 2,
      execution_authority: "not_imported",
      authenticity: "content_digest_only",
    })
    await expect(
      readRestoredBaselineObservation(destination, archive.archive_id, audit.observation_id),
    ).resolves.toMatchObject({ manifest: audit, artifacts: { answer: { answer: "Paris" } } })
    await expect(
      readRestoredBaselineObservation(destination, archive.archive_id, verdict.observation_id),
    ).resolves.toMatchObject({ manifest: verdict, artifacts: { receipt: expect.any(Object) } })
    expect(
      (
        await readRestoredBaselineObservation(
          destination,
          archive.archive_id,
          verdict.observation_id,
        )
      )?.artifacts.answer,
    ).toBeUndefined()
    await expect(
      readBaselineObservation(destination, audit.observation_id),
    ).resolves.toBeUndefined()
    expect((await readdir(join(destination, ".goppi"))).sort()).toEqual([
      ".gitignore",
      "imported-observations",
    ])

    const copiedCompletion = join(
      destination,
      ".goppi",
      "imported-observations",
      "private",
      DIGEST_C.slice(7),
    )
    await mkdir(copiedCompletion, { recursive: true, mode: 0o700 })
    await writeFile(
      join(copiedCompletion, "completion.json"),
      await readFile(
        join(
          destination,
          ".goppi",
          "imported-observations",
          "private",
          archive.archive_id.slice(7),
          "completion.json",
        ),
      ),
      { mode: 0o600 },
    )
    await expect(
      readRestoredBaselineObservation(destination, DIGEST_C, audit.observation_id),
    ).rejects.toMatchObject({ code: "OBSERVATION_ARCHIVE_INVALID" })
  })

  it("distinguishes an absent restore from a restore directory missing its completion marker", async () => {
    const source = await temporaryRoot("restore-marker-source")
    const archiveRoot = await temporaryRoot("restore-marker-archive")
    const destination = await temporaryRoot("restore-marker-destination")
    const observation = await saveBaselineObservation(
      source,
      input("restore-marker", "verdict_only"),
    )
    const archive = await createPortableObservationArchive(source, archiveRoot, [
      observation.observation_id,
    ])

    await expect(
      readRestoredBaselineObservation(destination, archive.archive_id, observation.observation_id),
    ).resolves.toBeUndefined()
    await restorePortableObservationArchiveReadOnly(archiveRoot, destination, archive.archive_id)
    await unlink(
      join(
        destination,
        ".goppi/imported-observations/private",
        archive.archive_id.slice(7),
        "completion.json",
      ),
    )

    await expect(
      readRestoredBaselineObservation(destination, archive.archive_id, observation.observation_id),
    ).rejects.toMatchObject({ code: "OBSERVATION_ARCHIVE_INVALID" })
  })

  it("classifies an invalid restored archive directory as invalid archive state", async () => {
    const destination = await temporaryRoot("restore-invalid-directory")
    const outside = await temporaryRoot("restore-invalid-target")
    const privateRoot = join(destination, ".goppi/imported-observations/private")
    await mkdir(privateRoot, { recursive: true, mode: 0o700 })
    await symlink(outside, join(privateRoot, DIGEST_A.slice(7)))

    await expect(
      readRestoredBaselineObservation(destination, DIGEST_A, DIGEST_B),
    ).rejects.toMatchObject({ code: "OBSERVATION_ARCHIVE_INVALID" })
  })

  it("reports an incomplete archive directory as invalid while an absent archive is missing", async () => {
    const source = await temporaryRoot("archive-marker-source")
    const archiveRoot = await temporaryRoot("archive-marker-archive")
    const destination = await temporaryRoot("archive-marker-destination")
    const observation = await saveBaselineObservation(
      source,
      input("archive-marker", "verdict_only"),
    )
    const archive = await createPortableObservationArchive(source, archiveRoot, [
      observation.observation_id,
    ])

    await expect(readPortableObservationArchive(archiveRoot, DIGEST_C)).rejects.toMatchObject({
      code: "OBSERVATION_ARCHIVE_MISSING",
    })
    await unlink(
      join(
        archiveRoot,
        ".goppi/observation-archives/private",
        archive.archive_id.slice(7),
        "completion.json",
      ),
    )
    await expect(
      readPortableObservationArchive(archiveRoot, archive.archive_id),
    ).rejects.toMatchObject({ code: "OBSERVATION_ARCHIVE_INVALID" })
    await expect(
      restorePortableObservationArchiveReadOnly(archiveRoot, destination, archive.archive_id),
    ).rejects.toMatchObject({ code: "OBSERVATION_ARCHIVE_INVALID" })
    expect(await readdir(destination)).toEqual([])
  })

  it("fails closed when an archived object is corrupted", async () => {
    const source = await temporaryRoot("corrupt-source")
    const archiveRoot = await temporaryRoot("corrupt-archive")
    const destination = await temporaryRoot("corrupt-restore")
    const observation = await saveBaselineObservation(source, input("corrupt", "audit_private"))
    const archive = await createPortableObservationArchive(source, archiveRoot, [
      observation.observation_id,
    ])
    const objectPath = join(
      archiveRoot,
      ".goppi",
      "observation-archives",
      "private",
      archive.archive_id.slice(7),
      "objects",
      "sha256",
      `${observation.artifacts.answer.content_digest.slice(7)}.json`,
    )
    const original = JSON.parse(await readFile(objectPath, "utf8")) as Record<string, unknown>
    await writeFile(
      objectPath,
      `${JSON.stringify({ ...original, value: { answer: "tampered" } })}\n`,
    )

    await expect(
      restorePortableObservationArchiveReadOnly(archiveRoot, destination, archive.archive_id),
    ).rejects.toMatchObject({ code: "OBSERVATION_ARCHIVE_INVALID" })
    await expect(stat(join(destination, ".goppi"))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("requires a distinct destination and a unique explicit selection", async () => {
    const source = await temporaryRoot("selection-source")
    const archiveRoot = await temporaryRoot("selection-target")
    const observation = await saveBaselineObservation(source, input("selection", "verdict_only"))

    await expect(
      createPortableObservationArchive(source, source, [observation.observation_id]),
    ).rejects.toMatchObject({ code: "OBSERVATION_ARCHIVE_ROOT_CONFLICT" })
    await expect(
      createPortableObservationArchive(source, archiveRoot, [
        observation.observation_id,
        observation.observation_id,
      ]),
    ).rejects.toMatchObject({ code: "OBSERVATION_ARCHIVE_SELECTION_INVALID" })
  })

  it("rejects a valid replacement manifest when the caller pinned the old digest", async () => {
    const source = await temporaryRoot("binding-source")
    const archiveRoot = await temporaryRoot("binding-target")
    const baselineInput = input("binding", "audit_private")
    const original = await saveBaselineObservation(source, baselineInput)
    await unlink(
      join(
        source,
        ".goppi",
        "observations",
        "private",
        "baseline",
        `${original.observation_id.slice(7)}.json`,
      ),
    )
    // Simulate an uncooperative local writer; the product publication intent now rejects this rewrite.
    const answer = { answer: "replacement" }
    const answerDigest = calculateObservationArtifactDigest("answer", answer)
    const { content_digest: _oldDigest, ...originalPayload } = original
    const payload = {
      ...originalPayload,
      artifacts: {
        ...original.artifacts,
        answer: { ...original.artifacts.answer, content_digest: answerDigest },
      },
    }
    const replacement = {
      ...payload,
      content_digest: calculateBaselineObservationManifestDigest(payload),
    }
    await writeImmutableProjectJson(
      source,
      `.goppi/observations/private/objects/sha256/${answerDigest.slice(7)}.json`,
      {
        schema: "goppi.observation_private_object.v1",
        kind: "answer",
        value: answer,
        content_digest: answerDigest,
      },
    )
    await writeImmutableProjectJson(
      source,
      `.goppi/observations/private/baseline/${original.observation_id.slice(7)}.json`,
      replacement,
    )
    expect(replacement.observation_id).toBe(original.observation_id)
    expect(replacement.content_digest).not.toBe(original.content_digest)

    await expect(
      createPortableObservationArchive(
        source,
        archiveRoot,
        [original.observation_id],
        new Map([[original.observation_id, original.content_digest]]),
      ),
    ).rejects.toMatchObject({ code: "OBSERVATION_ARCHIVE_INVALID" })
    expect(await readdir(archiveRoot)).toEqual([])
  })
})

function input(caseId: string, retentionProfile: "verdict_only" | "audit_private") {
  return {
    identity: {
      case_id: caseId,
      repeat_index: 0,
      attempt_id: `attempt-${caseId}`,
      evalset_digest: DIGEST_A,
      input_digest: DIGEST_B,
      verifier_digest: DIGEST_C,
    },
    retention_profile: retentionProfile,
    answer: { answer: "Paris" },
    receipt: { attempt_id: `attempt-${caseId}` },
    verifier_result: { passed: true },
  } as const
}

async function temporaryRoot(label: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), `goppi-${label}-`))
  roots.add(root)
  return root
}
