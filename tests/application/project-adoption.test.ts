import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { initializeProject } from "../../src/application/init.js"
import { readRestoredBaselineObservation } from "../../src/application/observations/archive.js"
import { createIdentityBearingObservationArchive } from "../../src/application/observations/identity-archive.js"
import {
  readBaselineObservation,
  saveBaselineObservation,
} from "../../src/application/observations/store.js"
import {
  adoptIdentityBearingObservationArchive,
  ProjectAdoptionError,
} from "../../src/application/project-adoption.js"
import {
  ensurePrivateProjectDirectory,
  ensurePrivateProjectJsonTemplate,
} from "../../src/project/artifacts.js"
import { sealProjectDataIdentity } from "../../src/project/project-identity-contracts.js"
import {
  enrollProjectDataIdentity,
  PROJECT_DATA_IDENTITY_PATH,
  readProjectDataIdentity,
} from "../../src/project/project-identity-store.js"
import {
  activateWorkspaceAuthority,
  readWorkspaceAuthority,
  WORKSPACE_AUTHORITY_PATHS,
} from "../../src/project/workspace-authority-store.js"

const DIGEST_A = `sha256:${"a".repeat(64)}`
const DIGEST_B = `sha256:${"b".repeat(64)}`
const DIGEST_C = `sha256:${"c".repeat(64)}`
const roots = new Set<string>()

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("identity observation archive adoption", () => {
  it("preserves source data identity, creates fresh authority, and keeps evidence read-only", async () => {
    const value = await archiveFixture("adopt")
    const sourceAuthority = await activateWorkspaceAuthority(value.source)
    const destination = await temporaryRoot("adopt-destination")

    const completion = await adoptIdentityBearingObservationArchive({
      archiveProjectRoot: value.archiveRoot,
      destinationProjectRoot: destination,
      identityArchiveId: value.archive.identity_archive_id,
    })

    expect(await readProjectDataIdentity(destination)).toEqual(value.sourceIdentity)
    const destinationAuthority = await readWorkspaceAuthority(destination)
    expect(destinationAuthority?.record.authority_id).not.toBe(
      sourceAuthority.authority.record.authority_id,
    )
    expect(completion).toMatchObject({
      data_id: value.sourceIdentity.data_id,
      authenticity: "content_digest_only",
      destination_reauthentication: "not_performed",
      imported_execution_authority: false,
      imported_grants_or_aliases: false,
    })
    await expect(
      readBaselineObservation(destination, value.observation.observation_id),
    ).resolves.toBeUndefined()
    await expect(
      readRestoredBaselineObservation(
        destination,
        value.archive.portable_archive.archive_id,
        value.observation.observation_id,
      ),
    ).resolves.toMatchObject({ manifest: value.observation })
    expect(JSON.stringify(completion)).not.toContain("key_hex")
    await expect(stat(join(destination, ".goppi/local-integrity"))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it("refuses init-first destinations without overwriting their random identity", async () => {
    const value = await archiveFixture("init-first")
    const destination = await temporaryRoot("init-first-destination")
    await mkdir(join(destination, "harness"))
    await initializeProject(destination, "harness")
    const before = await readFile(join(destination, PROJECT_DATA_IDENTITY_PATH))

    await expect(
      adoptIdentityBearingObservationArchive({
        archiveProjectRoot: value.archiveRoot,
        destinationProjectRoot: destination,
        identityArchiveId: value.archive.identity_archive_id,
      }),
    ).rejects.toMatchObject({ code: "PROJECT_ADOPTION_DESTINATION_NOT_FRESH" })
    expect(await readFile(join(destination, PROJECT_DATA_IDENTITY_PATH))).toEqual(before)
    await expect(stat(join(destination, ".goppi/adoptions"))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it("supports adopt then init without changing the adopted data identity", async () => {
    const value = await archiveFixture("adopt-init")
    const destination = await temporaryRoot("adopt-init-destination")
    await adoptIdentityBearingObservationArchive({
      archiveProjectRoot: value.archiveRoot,
      destinationProjectRoot: destination,
      identityArchiveId: value.archive.identity_archive_id,
    })
    const before = await readFile(join(destination, PROJECT_DATA_IDENTITY_PATH))
    await mkdir(join(destination, "harness"))

    const initialized = await initializeProject(destination, "harness")

    expect(initialized.existing).toContain(PROJECT_DATA_IDENTITY_PATH)
    expect(await readFile(join(destination, PROJECT_DATA_IDENTITY_PATH))).toEqual(before)
    expect(await readProjectDataIdentity(destination)).toEqual(value.sourceIdentity)
  })

  it.each(["afterIntent", "afterRestore", "afterIdentity", "afterAuthority"] as const)(
    "recovers an exact %s crash prefix",
    async (port) => {
      const value = await archiveFixture(`prefix-${port}`)
      const destination = await temporaryRoot(`prefix-${port}-destination`)
      await expect(
        adoptIdentityBearingObservationArchive({
          archiveProjectRoot: value.archiveRoot,
          destinationProjectRoot: destination,
          identityArchiveId: value.archive.identity_archive_id,
          ports: {
            [port]: () => {
              throw new Error(`fixture-${port}`)
            },
          },
        }),
      ).rejects.toThrow(`fixture-${port}`)
      const authorityBeforeRetry =
        port === "afterAuthority" ? await readWorkspaceAuthority(destination) : undefined
      const authorityKeyBeforeRetry =
        port === "afterAuthority"
          ? await readFile(join(destination, WORKSPACE_AUTHORITY_PATHS.key))
          : undefined

      const completion = await adoptIdentityBearingObservationArchive({
        archiveProjectRoot: value.archiveRoot,
        destinationProjectRoot: destination,
        identityArchiveId: value.archive.identity_archive_id,
      })
      expect(completion.data_identity_digest).toBe(value.sourceIdentity.content_digest)
      if (authorityBeforeRetry !== undefined && authorityKeyBeforeRetry !== undefined) {
        expect(completion.workspace_authority_id).toBe(authorityBeforeRetry.record.authority_id)
        expect(await readFile(join(destination, WORKSPACE_AUTHORITY_PATHS.key))).toEqual(
          authorityKeyBeforeRetry,
        )
      }
      await expect(
        adoptIdentityBearingObservationArchive({
          archiveProjectRoot: value.archiveRoot,
          destinationProjectRoot: destination,
          identityArchiveId: value.archive.identity_archive_id,
        }),
      ).resolves.toEqual(completion)
    },
  )

  it("uses one project-wide intent and refuses a competing archive before importing it", async () => {
    const value = await archiveFixture("competing")
    const secondObservation = await saveBaselineObservation(
      value.source,
      observationInput("second"),
    )
    const secondArchiveRoot = await temporaryRoot("competing-second-archive")
    const second = await createIdentityBearingObservationArchive(value.source, secondArchiveRoot, [
      secondObservation.observation_id,
    ])
    const destination = await temporaryRoot("competing-destination")
    await expect(
      adoptIdentityBearingObservationArchive({
        archiveProjectRoot: value.archiveRoot,
        destinationProjectRoot: destination,
        identityArchiveId: value.archive.identity_archive_id,
        ports: {
          afterIntent: () => {
            throw new Error("fixture-intent")
          },
        },
      }),
    ).rejects.toThrow("fixture-intent")

    await expect(
      adoptIdentityBearingObservationArchive({
        archiveProjectRoot: secondArchiveRoot,
        destinationProjectRoot: destination,
        identityArchiveId: second.identity_archive_id,
      }),
    ).rejects.toMatchObject({ code: "PROJECT_ADOPTION_DESTINATION_NOT_FRESH" })
    await expect(
      stat(
        join(
          destination,
          `.goppi/imported-identities/private/${second.identity_archive_id.slice(7)}`,
        ),
      ),
    ).rejects.toMatchObject({ code: "ENOENT" })
  })

  it.each(["*\n", "!evidence\n"])(
    "accepts a destination whose .goppi has only the ignore file %j",
    async (content) => {
      const value = await archiveFixture("ignore-file")
      const destination = await temporaryRoot("ignore-file-destination")
      await mkdir(join(destination, ".goppi"), { mode: 0o700 })
      await writeFile(join(destination, ".goppi/.gitignore"), content)

      await adoptIdentityBearingObservationArchive({
        archiveProjectRoot: value.archiveRoot,
        destinationProjectRoot: destination,
        identityArchiveId: value.archive.identity_archive_id,
      })

      expect(await readProjectDataIdentity(destination)).toEqual(value.sourceIdentity)
      expect(await readFile(join(destination, ".goppi/.gitignore"), "utf8")).toBe(content)
    },
  )

  it("refuses unknown destination state before publishing an adoption intent", async () => {
    const value = await archiveFixture("unknown")
    const destination = await temporaryRoot("unknown-destination")
    await ensurePrivateProjectDirectory(destination, ".goppi/unknown-state")

    await expect(
      adoptIdentityBearingObservationArchive({
        archiveProjectRoot: value.archiveRoot,
        destinationProjectRoot: destination,
        identityArchiveId: value.archive.identity_archive_id,
      }),
    ).rejects.toMatchObject({ code: "PROJECT_ADOPTION_DESTINATION_NOT_FRESH" })
    await expect(stat(join(destination, ".goppi/adoptions"))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it.each(["file", "directory"] as const)(
    "refuses an unrelated top-level %s in the destination",
    async (kind) => {
      const value = await archiveFixture(`top-level-${kind}`)
      const destination = await temporaryRoot(`top-level-${kind}-destination`)
      if (kind === "file") await writeFile(join(destination, "unrelated.txt"), "unrelated")
      else await mkdir(join(destination, "unrelated"))

      await expect(
        adoptIdentityBearingObservationArchive({
          archiveProjectRoot: value.archiveRoot,
          destinationProjectRoot: destination,
          identityArchiveId: value.archive.identity_archive_id,
        }),
      ).rejects.toMatchObject({ code: "PROJECT_ADOPTION_DESTINATION_NOT_FRESH" })
      await expect(stat(join(destination, ".goppi"))).rejects.toMatchObject({ code: "ENOENT" })
    },
  )

  it("refuses a top-level symlink and a non-private .goppi namespace", async () => {
    const value = await archiveFixture("unsafe-destination")
    const linked = await temporaryRoot("unsafe-linked-destination")
    await symlink(value.source, join(linked, "linked"))
    await expect(
      adoptIdentityBearingObservationArchive({
        archiveProjectRoot: value.archiveRoot,
        destinationProjectRoot: linked,
        identityArchiveId: value.archive.identity_archive_id,
      }),
    ).rejects.toMatchObject({ code: "PROJECT_ADOPTION_DESTINATION_NOT_FRESH" })

    const publicNamespace = await temporaryRoot("unsafe-mode-destination")
    await mkdir(join(publicNamespace, ".goppi"), { mode: 0o700 })
    await chmod(join(publicNamespace, ".goppi"), 0o755)
    await expect(
      adoptIdentityBearingObservationArchive({
        archiveProjectRoot: value.archiveRoot,
        destinationProjectRoot: publicNamespace,
        identityArchiveId: value.archive.identity_archive_id,
      }),
    ).rejects.toThrow()
    await expect(stat(join(publicNamespace, ".goppi/adoptions"))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it("reports an incomplete bounded scan without continuing materialization", async () => {
    const value = await archiveFixture("bounded-scan")
    const destination = await temporaryRoot("bounded-scan-destination")
    await expect(
      adoptIdentityBearingObservationArchive({
        archiveProjectRoot: value.archiveRoot,
        destinationProjectRoot: destination,
        identityArchiveId: value.archive.identity_archive_id,
        ports: {
          afterIntent: () => {
            throw new Error("fixture-intent")
          },
        },
      }),
    ).rejects.toThrow("fixture-intent")

    await expect(
      adoptIdentityBearingObservationArchive({
        archiveProjectRoot: value.archiveRoot,
        destinationProjectRoot: destination,
        identityArchiveId: value.archive.identity_archive_id,
        ports: { scanMaxEntries: 1 },
      }),
    ).rejects.toMatchObject({ code: "PROJECT_ADOPTION_SCAN_INCOMPLETE" })
    await expect(stat(join(destination, PROJECT_DATA_IDENTITY_PATH))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it("refuses both ancestor and descendant archive/destination topologies before destination writes", async () => {
    const value = await archiveFixture("root-topology")
    const ancestorDestination = await temporaryRoot("archive-nested-destination")
    const nestedArchive = join(ancestorDestination, "archive")
    await mkdir(nestedArchive)
    const nested = await createIdentityBearingObservationArchive(value.source, nestedArchive, [
      value.observation.observation_id,
    ])
    await expect(
      adoptIdentityBearingObservationArchive({
        archiveProjectRoot: nestedArchive,
        destinationProjectRoot: ancestorDestination,
        identityArchiveId: nested.identity_archive_id,
      }),
    ).rejects.toMatchObject({ code: "PROJECT_ADOPTION_DESTINATION_NOT_FRESH" })
    await expect(stat(join(ancestorDestination, ".goppi"))).rejects.toMatchObject({
      code: "ENOENT",
    })

    const dottedChild = join(ancestorDestination, "..backup")
    await mkdir(dottedChild)
    const dotted = await createIdentityBearingObservationArchive(value.source, dottedChild, [
      value.observation.observation_id,
    ])
    await expect(
      adoptIdentityBearingObservationArchive({
        archiveProjectRoot: dottedChild,
        destinationProjectRoot: ancestorDestination,
        identityArchiveId: dotted.identity_archive_id,
      }),
    ).rejects.toMatchObject({ code: "PROJECT_ADOPTION_DESTINATION_NOT_FRESH" })

    const nestedDestination = join(value.archiveRoot, "destination")
    await mkdir(nestedDestination)
    await expect(
      adoptIdentityBearingObservationArchive({
        archiveProjectRoot: value.archiveRoot,
        destinationProjectRoot: nestedDestination,
        identityArchiveId: value.archive.identity_archive_id,
      }),
    ).rejects.toMatchObject({ code: "PROJECT_ADOPTION_DESTINATION_NOT_FRESH" })
    await expect(stat(join(nestedDestination, ".goppi"))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it("detects a destination writer after authority activation and withholds completion", async () => {
    const value = await archiveFixture("racing-writer")
    const destination = await temporaryRoot("racing-writer-destination")

    await expect(
      adoptIdentityBearingObservationArchive({
        archiveProjectRoot: value.archiveRoot,
        destinationProjectRoot: destination,
        identityArchiveId: value.archive.identity_archive_id,
        ports: {
          afterAuthority: async () => {
            await ensurePrivateProjectJsonTemplate(destination, ".goppi/config.json", {
              schema: "fixture-racing-config",
            })
          },
        },
      }),
    ).rejects.toMatchObject({ code: "PROJECT_ADOPTION_DESTINATION_NOT_FRESH" })
    await expect(stat(join(destination, ".goppi/adoptions/completion.json"))).rejects.toMatchObject(
      {
        code: "ENOENT",
      },
    )
  })

  it("refuses a conflicting canonical identity under an exact intent prefix", async () => {
    const value = await archiveFixture("identity-conflict")
    const destination = await temporaryRoot("identity-conflict-destination")
    await expect(
      adoptIdentityBearingObservationArchive({
        archiveProjectRoot: value.archiveRoot,
        destinationProjectRoot: destination,
        identityArchiveId: value.archive.identity_archive_id,
        ports: {
          afterIntent: () => {
            throw new Error("fixture-intent")
          },
        },
      }),
    ).rejects.toThrow("fixture-intent")
    await ensurePrivateProjectJsonTemplate(
      destination,
      PROJECT_DATA_IDENTITY_PATH,
      sealProjectDataIdentity({
        schema: "goppi.project_data_identity.v1",
        data_id: "11111111-1111-4111-8111-111111111111",
      }),
    )

    await expect(
      adoptIdentityBearingObservationArchive({
        archiveProjectRoot: value.archiveRoot,
        destinationProjectRoot: destination,
        identityArchiveId: value.archive.identity_archive_id,
      }),
    ).rejects.toBeInstanceOf(ProjectAdoptionError)
    expect((await readProjectDataIdentity(destination))?.data_id).toBe(
      "11111111-1111-4111-8111-111111111111",
    )
  })

  it("verifies the complete source archive before writing destination state", async () => {
    const value = await archiveFixture("source-invalid")
    const destination = await temporaryRoot("source-invalid-destination")
    const objectPath = join(
      value.archiveRoot,
      ".goppi/observation-archives/private",
      value.archive.portable_archive.archive_id.slice(7),
      "objects/sha256",
      `${value.observation.artifacts.receipt.content_digest.slice(7)}.json`,
    )
    await writeFile(objectPath, '{"corrupt":true}\n', { mode: 0o600 })

    await expect(
      adoptIdentityBearingObservationArchive({
        archiveProjectRoot: value.archiveRoot,
        destinationProjectRoot: destination,
        identityArchiveId: value.archive.identity_archive_id,
      }),
    ).rejects.toThrow()
    await expect(stat(join(destination, ".goppi"))).rejects.toMatchObject({ code: "ENOENT" })
  })
})

async function archiveFixture(label: string) {
  const source = await temporaryRoot(`${label}-source`)
  const archiveRoot = await temporaryRoot(`${label}-archive`)
  const enrolled = await enrollProjectDataIdentity(source)
  const observation = await saveBaselineObservation(source, observationInput("first"))
  const archive = await createIdentityBearingObservationArchive(source, archiveRoot, [
    observation.observation_id,
  ])
  return { source, archiveRoot, sourceIdentity: enrolled.identity, observation, archive }
}

function observationInput(caseId: string) {
  return {
    identity: {
      case_id: caseId,
      repeat_index: 0,
      attempt_id: `attempt-${caseId}`,
      evalset_digest: DIGEST_A,
      input_digest: DIGEST_B,
      verifier_digest: DIGEST_C,
    },
    retention_profile: "audit_private" as const,
    answer: { answer: "Paris" },
    receipt: { attempt_id: `attempt-${caseId}` },
    verifier_result: { passed: true },
  }
}

async function temporaryRoot(label: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), `goppi-${label}-`))
  roots.add(root)
  return root
}
