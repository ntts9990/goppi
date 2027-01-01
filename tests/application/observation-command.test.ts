import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { renderApplicationCommand } from "../../src/application/command-presentation.js"
import {
  createPortableObservationArchive,
  readPortableObservationArchive,
  readRestoredBaselineObservation,
} from "../../src/application/observations/archive.js"
import { createIdentityBearingObservationArchive } from "../../src/application/observations/identity-archive.js"
import {
  readBaselineObservation,
  saveBaselineObservation,
} from "../../src/application/observations/store.js"
import { executeApplicationCommand } from "../../src/application/orchestration/command-service.js"
import {
  enrollProjectDataIdentity,
  readProjectDataIdentity,
} from "../../src/project/project-identity-store.js"
import { readWorkspaceAuthority } from "../../src/project/workspace-authority-store.js"

const roots: string[] = []
const digest = `sha256:${"a".repeat(64)}`
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})
async function root() {
  const value = await mkdtemp(join(tmpdir(), "goppi-observation-command-"))
  roots.push(value)
  return value
}
function command(cwd: string, args: string[], trusted = true) {
  return executeApplicationCommand({
    schema: "goppi.command_request.v1",
    command: "run",
    args,
    format: "json",
    host: { kind: "cli", trusted, has_ui: false },
    system: { cwd, env: {}, node_version: process.version, platform: process.platform },
  })
}

describe("observation data commands", () => {
  it("restores identity provenance without enrolling data or activating execution", async () => {
    const source = await root()
    const archiveRoot = await root()
    const destination = await root()
    const { identity } = await enrollProjectDataIdentity(source)
    const observation = await saveBaselineObservation(source, {
      identity: {
        case_id: "fixture",
        repeat_index: 0,
        attempt_id: "identity-fixture",
        evalset_digest: digest,
        input_digest: digest,
        verifier_digest: digest,
      },
      retention_profile: "audit_private",
      answer: "fixture-answer",
      receipt: { synthetic: true },
      verifier_result: { passed: true },
    })
    const archive = await createIdentityBearingObservationArchive(source, archiveRoot, [
      observation.observation_id,
    ])
    const args = [
      "restore-identity",
      "--archive-root",
      archiveRoot,
      "--archive",
      archive.identity_archive_id,
    ]
    expect(await command(destination, args, false)).toMatchObject({ code: "PROJECT_UNTRUSTED" })
    expect(await readdir(destination)).toEqual([])
    const restored = await command(destination, args)
    expect(restored).toMatchObject({
      status: "success",
      data: {
        source_data_id: identity.data_id,
        canonical_data_identity_written: false,
        workspace_authority_written: false,
        execution_authority: "not_imported",
      },
    })
    expect(await command(destination, args)).toEqual(restored)
    expect(await readProjectDataIdentity(destination)).toBeUndefined()
    expect(await readWorkspaceAuthority(destination)).toBeUndefined()
    expect(await readBaselineObservation(destination, observation.observation_id)).toBeUndefined()
  })

  it("checks empty storage without creating files or authorizing deletion", async () => {
    const cwd = await root()
    const result = await command(cwd, ["storage-check"])
    expect(result).toMatchObject({
      status: "success",
      data: {
        schema: "goppi.observation_maintenance_dry_run.v2",
        complete: true,
        deletion_authorized: false,
        scope: "canonical_observation_store_only",
        unreferenced_candidates: [],
      },
    })
    expect(renderApplicationCommand(result)).toContain("Canonical observation storage inspection")
    expect(renderApplicationCommand(result)).toContain("Deletion authorized: no")
    const data = result.data as Record<string, unknown>
    for (const contradiction of [
      { action: "delete" },
      { active_writer_state: "process_liveness_checked" },
    ]) {
      expect(
        renderApplicationCommand({
          ...result,
          data: { ...data, ...contradiction },
        } as typeof result),
      ).toBe("goppi run: success (COMMAND_COMPLETED, exit 0)\n")
    }
    expect(await readdir(cwd)).toEqual([])
    expect(await command(cwd, ["storage-check", "--delete"])).toMatchObject({ status: "refused" })
    for (const retired of [
      ["--format", "v1"],
      ["--format", "v2"],
      ["--format"],
      ["--format=v1"],
      ["--format=v2"],
      ["--format", "v2", "--format", "v2"],
    ]) {
      expect(await command(cwd, ["storage-check", ...retired])).toMatchObject({
        status: "refused",
        data: { application_code: "CLI_USAGE_INVALID" },
      })
    }
  })

  it("withholds candidate counts when the bounded storage inspection is incomplete", async () => {
    const cwd = await root()
    const store = join(cwd, ".goppi/observations/private")
    await mkdir(store, { recursive: true, mode: 0o700 })
    await writeFile(join(store, "unexpected"), "invalid\n", { mode: 0o600 })
    const result = await command(cwd, ["storage-check"])
    expect(result).toMatchObject({
      status: "success",
      data: {
        complete: false,
        deletion_authorized: false,
        unreferenced_candidates: [],
      },
    })
    const human = renderApplicationCommand(result)
    expect(human).toContain("Canonical observation storage inspection: incomplete")
    expect(human).toContain(
      "Unreferenced candidates: withheld because the bounded inspection did not complete.",
    )
    expect(human).toContain("Scope: bounded checks of canonical observation storage")
    expect(human).not.toContain("Unreferenced candidates: 0")
    expect(human).toContain("Deletion authorized: no")
  })

  it("returns a bounded storage error for an absent archive without leaking paths", async () => {
    const destination = await root()
    const archive = await root()
    const result = await command(destination, [
      "restore",
      "--archive-root",
      archive,
      "--archive",
      digest,
    ])
    expect(result).toMatchObject({
      status: "refused",
      data: { storage_code: "OBSERVATION_ARCHIVE_MISSING" },
    })
    expect(JSON.stringify(result)).not.toContain(archive)
    expect(await readdir(destination)).toEqual([])
  })

  it("restores a portable closure without creating live observations, grants or integrity keys", async () => {
    const source = await root()
    const archiveRoot = await root()
    const destination = await root()
    const observation = await saveBaselineObservation(source, {
      identity: {
        case_id: "fixture",
        repeat_index: 0,
        attempt_id: "fixture-attempt",
        evalset_digest: digest,
        input_digest: digest,
        verifier_digest: digest,
      },
      retention_profile: "audit_private",
      answer: "fixture-answer",
      receipt: { synthetic: true },
      verifier_result: { passed: false },
    })
    const archive = await createPortableObservationArchive(source, archiveRoot, [
      observation.observation_id,
    ])
    const args = ["restore", "--archive-root", archiveRoot, "--archive", archive.archive_id]
    expect(await command(destination, args, false)).toMatchObject({ code: "PROJECT_UNTRUSTED" })
    expect(await readdir(destination)).toEqual([])
    expect(await command(destination, args)).toMatchObject({
      status: "success",
      data: { execution_authority: "not_imported", observation_count: 1 },
    })
    expect(
      (
        await readRestoredBaselineObservation(
          destination,
          archive.archive_id,
          observation.observation_id,
        )
      )?.artifacts.answer,
    ).toBe("fixture-answer")
    expect(await readBaselineObservation(destination, observation.observation_id)).toBeUndefined()
    expect((await readdir(join(destination, ".goppi"))).sort()).toEqual([
      ".gitignore",
      "imported-observations",
    ])
    expect(await command(destination, args)).toMatchObject({ status: "success" })
  })

  it("reports a missing member of a completed portable archive as invalid", async () => {
    const source = await root()
    const archiveRoot = await root()
    const destination = await root()
    const observation = await saveBaselineObservation(source, {
      identity: {
        case_id: "fixture",
        repeat_index: 0,
        attempt_id: "partial-archive-attempt",
        evalset_digest: digest,
        input_digest: digest,
        verifier_digest: digest,
      },
      retention_profile: "audit_private",
      answer: "fixture-answer",
      receipt: { synthetic: true },
      verifier_result: { passed: false },
    })
    const archive = await createPortableObservationArchive(source, archiveRoot, [
      observation.observation_id,
    ])
    const base = join(
      archiveRoot,
      `.goppi/observation-archives/private/${archive.archive_id.slice(7)}`,
    )
    const manifestPath = join(base, `baseline/${observation.observation_id.slice(7)}.json`)
    const completion = await readFile(join(base, "completion.json"))
    await rm(manifestPath)

    await expect(
      readPortableObservationArchive(archiveRoot, archive.archive_id),
    ).rejects.toMatchObject({
      code: "OBSERVATION_ARCHIVE_INVALID",
    })
    const restored = await command(destination, [
      "restore",
      "--archive-root",
      archiveRoot,
      "--archive",
      archive.archive_id,
    ])
    expect(restored).toMatchObject({
      status: "refused",
      data: { storage_code: "OBSERVATION_ARCHIVE_INVALID" },
    })
    expect(await readFile(join(base, "completion.json"))).toEqual(completion)
    expect(await readdir(destination)).toEqual([])
  })

  it("reports a missing referenced private object as invalid archive closure", async () => {
    const source = await root()
    const archiveRoot = await root()
    const observation = await saveBaselineObservation(source, {
      identity: {
        case_id: "fixture",
        repeat_index: 0,
        attempt_id: "missing-object-attempt",
        evalset_digest: digest,
        input_digest: digest,
        verifier_digest: digest,
      },
      retention_profile: "audit_private",
      answer: "fixture-answer",
      receipt: { synthetic: true },
      verifier_result: { passed: false },
    })
    const archive = await createPortableObservationArchive(source, archiveRoot, [
      observation.observation_id,
    ])
    const answerDigest = observation.artifacts.answer?.content_digest
    if (answerDigest === undefined) throw new Error("expected retained private answer")
    const objectPath = join(
      archiveRoot,
      `.goppi/observation-archives/private/${archive.archive_id.slice(7)}/objects/sha256/${answerDigest.slice(7)}.json`,
    )
    await rm(objectPath)

    await expect(
      readPortableObservationArchive(archiveRoot, archive.archive_id),
    ).rejects.toMatchObject({
      code: "OBSERVATION_ARCHIVE_INVALID",
    })
  })
})
