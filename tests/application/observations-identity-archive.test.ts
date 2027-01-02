import { mkdir, mkdtemp, readdir, readFile, rm, unlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"
import {
  createPortableObservationArchive,
  restorePortableObservationArchiveReadOnly,
} from "../../src/application/observations/archive.js"
import {
  createIdentityBearingObservationArchive,
  type IdentityBearingObservationArchive,
  IdentityBearingObservationArchiveSchema,
  readIdentityBearingObservationArchive,
  restoreIdentityBearingObservationArchive,
} from "../../src/application/observations/identity-archive.js"
import {
  readBaselineObservation,
  saveBaselineObservation,
} from "../../src/application/observations/store.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../src/content-addressing/length-prefixed-sha256.js"
import { writeImmutableProjectJson } from "../../src/project/immutable-artifacts.js"
import {
  enrollProjectDataIdentity,
  PROJECT_DATA_IDENTITY_PATH,
  readProjectDataIdentity,
} from "../../src/project/project-identity-store.js"
import { readWorkspaceAuthority } from "../../src/project/workspace-authority-store.js"

const DIGEST_A = `sha256:${"a".repeat(64)}`
const DIGEST_B = `sha256:${"b".repeat(64)}`
const DIGEST_C = `sha256:${"c".repeat(64)}`
const roots = new Set<string>()

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("identity-bearing observation archive v2", () => {
  it("binds enrolled data identity to a full v1 closure and restores imported-only provenance", async () => {
    const source = await temporaryRoot("identity-archive-source")
    const archiveRoot = await temporaryRoot("identity-archive-target")
    const destination = await temporaryRoot("identity-archive-restore")
    const identity = (await enrollProjectDataIdentity(source)).identity
    const observation = await saveBaselineObservation(source, input("identity", "audit_private"))

    const archive = await createIdentityBearingObservationArchive(
      source,
      archiveRoot,
      [observation.observation_id],
      new Map([[observation.observation_id, observation.content_digest]]),
    )
    expect(archive).toMatchObject({
      schema: "goppi.identity_observation_archive.v2",
      source_data_identity: identity,
      execution_authority: "not_included",
      authenticity: "content_digest_only",
    })
    await expect(
      readIdentityBearingObservationArchive(archiveRoot, archive.identity_archive_id),
    ).resolves.toEqual(archive)
    expect((await readdir(join(archiveRoot, ".goppi"))).sort()).toEqual([
      ".gitignore",
      "identity-observation-archives",
      "observation-archives",
    ])

    const restored = await restoreIdentityBearingObservationArchive(
      archiveRoot,
      destination,
      archive.identity_archive_id,
    )
    expect(restored).toEqual({
      schema: "goppi.read_only_identity_observation_restore.v2",
      identity_archive_id: archive.identity_archive_id,
      portable_archive_id: archive.portable_archive.archive_id,
      evidence_root: `.goppi/imported-observations/private/${archive.portable_archive.archive_id.slice(7)}`,
      identity_provenance_root: `.goppi/imported-identities/private/${archive.identity_archive_id.slice(7)}`,
      source_data_id: identity.data_id,
      source_data_identity_digest: identity.content_digest,
      authenticity: "content_digest_only",
      execution_authority: "not_imported",
      canonical_data_identity_written: false,
      workspace_authority_written: false,
    })
    expect((await readdir(join(destination, ".goppi"))).sort()).toEqual([
      ".gitignore",
      "imported-identities",
      "imported-observations",
    ])
    await expect(readProjectDataIdentity(destination)).resolves.toBeUndefined()
    await expect(readWorkspaceAuthority(destination)).resolves.toBeUndefined()
    await expect(
      readBaselineObservation(destination, observation.observation_id),
    ).resolves.toBeUndefined()
    expect(
      JSON.parse(
        await readFile(join(destination, restored.identity_provenance_root, "source.json"), "utf8"),
      ),
    ).toEqual(identity)

    const paths = await recursiveFiles(archiveRoot)
    expect(paths.some((path) => /(?:key|grant|authorization|workspace|alias)/iu.test(path))).toBe(
      false,
    )
    const exportedText = (
      await Promise.all(paths.map((path) => readFile(join(archiveRoot, path), "utf8")))
    ).join("\n")
    expect(exportedText).not.toMatch(
      /key_hex|authorization_id|workspace_authority|execution_grant/iu,
    )
  })

  it("requires explicit valid source enrollment and never creates it", async () => {
    const source = await temporaryRoot("identity-required-source")
    const archiveRoot = await temporaryRoot("identity-required-target")
    const observation = await saveBaselineObservation(source, input("missing-id", "verdict_only"))

    await expect(
      createIdentityBearingObservationArchive(source, archiveRoot, [observation.observation_id]),
    ).rejects.toMatchObject({ code: "IDENTITY_OBSERVATION_ARCHIVE_IDENTITY_REQUIRED" })
    await expect(readProjectDataIdentity(source)).resolves.toBeUndefined()
    expect(await readdir(archiveRoot)).toEqual([])

    await enrollProjectDataIdentity(source)
    await unlink(join(source, PROJECT_DATA_IDENTITY_PATH))
    await mkdir(join(source, ".goppi/identity"), { recursive: true })
    await writeFile(
      join(source, PROJECT_DATA_IDENTITY_PATH),
      '{"schema":"goppi.project_data_identity.v1","data_id":"invalid","content_digest":"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}\n',
      { mode: 0o600 },
    )
    await expect(
      createIdentityBearingObservationArchive(source, archiveRoot, [observation.observation_id]),
    ).rejects.toMatchObject({ code: "IDENTITY_OBSERVATION_ARCHIVE_INVALID" })
    expect(await readdir(archiveRoot)).toEqual([])
  })

  it("rejects wrapper crosslink substitution and corruption anywhere in the v1 closure", async () => {
    const source = await temporaryRoot("identity-crosslink-source")
    const archiveRoot = await temporaryRoot("identity-crosslink-target")
    await enrollProjectDataIdentity(source)
    const first = await saveBaselineObservation(source, input("first", "audit_private"))
    const second = await saveBaselineObservation(source, input("second", "audit_private"))
    const firstArchive = await createIdentityBearingObservationArchive(source, archiveRoot, [
      first.observation_id,
    ])
    const secondArchive = await createIdentityBearingObservationArchive(source, archiveRoot, [
      second.observation_id,
    ])
    const forged = forgeWrapperCrosslink(
      firstArchive,
      secondArchive.portable_archive.content_digest,
    )
    await writeImmutableProjectJson(
      archiveRoot,
      `.goppi/identity-observation-archives/private/${forged.identity_archive_id.slice(7)}/completion.json`,
      forged,
    )
    await expect(
      readIdentityBearingObservationArchive(archiveRoot, forged.identity_archive_id),
    ).rejects.toMatchObject({ code: "IDENTITY_OBSERVATION_ARCHIVE_INVALID" })

    const objectPath = join(
      archiveRoot,
      ".goppi/observation-archives/private",
      firstArchive.portable_archive.archive_id.slice(7),
      "objects/sha256",
      `${first.artifacts.answer.content_digest.slice(7)}.json`,
    )
    const object = JSON.parse(await readFile(objectPath, "utf8"))
    await writeFile(objectPath, `${JSON.stringify({ ...object, value: { answer: "tampered" } })}\n`)
    await expect(
      readIdentityBearingObservationArchive(archiveRoot, firstArchive.identity_archive_id),
    ).rejects.toMatchObject({ code: "IDENTITY_OBSERVATION_ARCHIVE_INVALID" })
  })

  it("retries exact create and restore prefixes without overwriting completed evidence", async () => {
    const source = await temporaryRoot("identity-retry-source")
    const archiveRoot = await temporaryRoot("identity-retry-target")
    const destination = await temporaryRoot("identity-retry-destination")
    const identity = (await enrollProjectDataIdentity(source)).identity
    const observation = await saveBaselineObservation(source, input("retry", "audit_private"))

    const portable = await createPortableObservationArchive(source, archiveRoot, [
      observation.observation_id,
    ])
    const created = await createIdentityBearingObservationArchive(source, archiveRoot, [
      observation.observation_id,
    ])
    expect(created.portable_archive).toEqual({
      archive_id: portable.archive_id,
      content_digest: portable.content_digest,
    })
    const wrapperPath = join(
      archiveRoot,
      `.goppi/identity-observation-archives/private/${created.identity_archive_id.slice(7)}/completion.json`,
    )
    const wrapperBytes = await readFile(wrapperPath)
    await expect(
      createIdentityBearingObservationArchive(source, archiveRoot, [observation.observation_id]),
    ).resolves.toEqual(created)
    expect(await readFile(wrapperPath)).toEqual(wrapperBytes)

    await restorePortableObservationArchiveReadOnly(archiveRoot, destination, portable.archive_id)
    const provenanceRoot = `.goppi/imported-identities/private/${created.identity_archive_id.slice(7)}`
    await writeImmutableProjectJson(destination, `${provenanceRoot}/source.json`, identity)
    const restored = await restoreIdentityBearingObservationArchive(
      archiveRoot,
      destination,
      created.identity_archive_id,
    )
    const completionPath = join(destination, provenanceRoot, "completion.json")
    const completionBytes = await readFile(completionPath)
    await expect(
      restoreIdentityBearingObservationArchive(
        archiveRoot,
        destination,
        created.identity_archive_id,
      ),
    ).resolves.toEqual(restored)
    expect(await readFile(completionPath)).toEqual(completionBytes)
  })

  it("reports a missing wrapper separately from a wrapper whose v1 completion disappeared", async () => {
    const source = await temporaryRoot("identity-missing-source")
    const archiveRoot = await temporaryRoot("identity-missing-target")
    await enrollProjectDataIdentity(source)
    const observation = await saveBaselineObservation(source, input("missing", "verdict_only"))
    const archive = await createIdentityBearingObservationArchive(source, archiveRoot, [
      observation.observation_id,
    ])
    await expect(
      readIdentityBearingObservationArchive(archiveRoot, DIGEST_A),
    ).rejects.toMatchObject({ code: "IDENTITY_OBSERVATION_ARCHIVE_MISSING" })
    await unlink(
      join(
        archiveRoot,
        `.goppi/observation-archives/private/${archive.portable_archive.archive_id.slice(7)}/completion.json`,
      ),
    )
    await expect(
      readIdentityBearingObservationArchive(archiveRoot, archive.identity_archive_id),
    ).rejects.toMatchObject({ code: "IDENTITY_OBSERVATION_ARCHIVE_INVALID" })
  })
})

function forgeWrapperCrosslink(
  source: IdentityBearingObservationArchive,
  replacementPortableDigest: string,
) {
  const portableArchive = {
    archive_id: source.portable_archive.archive_id,
    content_digest: replacementPortableDigest,
  }
  const identityArchiveId = calculateLengthPrefixedSha256([
    "goppi:identity-observation-archive-identity:v2",
    source.source_data_identity.content_digest,
    portableArchive.archive_id,
    portableArchive.content_digest,
  ])
  const payload = {
    schema: "goppi.identity_observation_archive.v2" as const,
    identity_archive_id: identityArchiveId,
    authenticity: "content_digest_only" as const,
    execution_authority: "not_included" as const,
    source_data_identity: source.source_data_identity,
    portable_archive: portableArchive,
  }
  return IdentityBearingObservationArchiveSchema.parse({
    ...payload,
    content_digest: calculateLengthPrefixedSha256([
      "goppi:identity-observation-archive:v2",
      canonicalJson(payload),
    ]),
  })
}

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

async function recursiveFiles(root: string, directory = root): Promise<string[]> {
  const paths: string[] = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const absolute = join(directory, entry.name)
    if (entry.isDirectory()) paths.push(...(await recursiveFiles(root, absolute)))
    else if (entry.isFile()) paths.push(absolute.slice(root.length + 1))
  }
  return paths.sort()
}

async function temporaryRoot(label: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), `goppi-${label}-`))
  roots.add(root)
  return root
}
