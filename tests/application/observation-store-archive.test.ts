import {
  chmod,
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
import { afterEach, expect, it } from "vitest"
import { executeObservationCommand } from "../../src/application/observation-command.js"
import { beginObservationPublication } from "../../src/application/observations/publication.js"
import {
  createObservationRetentionPin,
  recordObservationRetentionTombstone,
} from "../../src/application/observations/retention.js"
import {
  saveBaselineObservation,
  savePendingBaselineAnswer,
} from "../../src/application/observations/store.js"
import {
  createObservationStoreArchive,
  inspectRestoredObservationStore,
  readObservationStoreArchive,
  restoreObservationStoreArchiveReadOnly,
} from "../../src/application/observations/store-archive.js"
import { executeApplicationCommand } from "../../src/application/orchestration/command-service.js"

const roots: string[] = []
const d = (c: string) => `sha256:${c.repeat(64)}`
const input = {
  identity: {
    case_id: "case",
    repeat_index: 0,
    attempt_id: "a",
    evalset_digest: d("a"),
    input_digest: d("b"),
    verifier_digest: d("c"),
  },
  retention_profile: "audit_private" as const,
  answer: "exact answer",
  receipt: { status: "done" },
  verifier_result: { passed: false },
}
async function temp() {
  const root = await mkdtemp(join(tmpdir(), "goppi-store-archive-"))
  roots.push(root)
  return root
}
afterEach(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true })
  roots.length = 0
})
const command = (cwd: string, args: string[]) =>
  executeObservationCommand({
    schema: "goppi.command_request.v1",
    command: "run",
    args,
    format: "json",
    host: { kind: "cli", trusted: true, has_ui: false },
    system: { cwd, env: {}, node_version: process.version, platform: process.platform },
  })

it("backs up all observation roots and restores digest-identical private evidence after source removal", async () => {
  const source = await temp(),
    archiveRoot = await temp(),
    destination = await temp()
  await writeFile(join(source, ".env"), "DO_NOT_COPY=this-is-a-fixture", { mode: 0o600 })
  await savePendingBaselineAnswer(source, { ...input, runner_receipt: input.receipt })
  const manifest = await saveBaselineObservation(source, input)
  const pin = await createObservationRetentionPin({
    projectRoot: source,
    observationIds: [manifest.observation_id],
    purpose: "backup",
  })
  await recordObservationRetentionTombstone({
    projectRoot: source,
    pinDigest: pin.content_digest,
    reason: "operator_request",
  })
  const archive = await createObservationStoreArchive({
    sourceProjectRoot: source,
    archiveProjectRoot: archiveRoot,
    writersQuiesced: true,
  })
  const original = await readObservationStoreArchive(archiveRoot, archive.archive_id)
  expect(archive.files.every((file) => !file.path.includes(".env"))).toBe(true)
  const completion = join(
    archiveRoot,
    `.goppi/observation-store-archives/${archive.archive_id.slice(7)}/completion.json`,
  )
  const inode = (await stat(completion)).ino
  await expect(
    createObservationStoreArchive({
      sourceProjectRoot: source,
      archiveProjectRoot: archiveRoot,
      writersQuiesced: true,
    }),
  ).resolves.toEqual(archive)
  expect((await stat(completion)).ino).toBe(inode)
  await rm(source, { recursive: true })
  const restored = await restoreObservationStoreArchiveReadOnly(
    archiveRoot,
    destination,
    archive.archive_id,
  )
  expect(restored).toMatchObject({
    runnable: false,
    execution_authority: "not_imported",
    retention_pins: 1,
    retention_tombstones: 1,
  })
  expect((await readdir(join(destination, ".goppi"))).sort()).toEqual([
    ".gitignore",
    "imported-observation-stores",
  ])
  for (const [path, text] of original.snapshot.records)
    expect(await readFile(join(destination, restored.evidence_root, "source", path), "utf8")).toBe(
      text,
    )
  expect(await inspectRestoredObservationStore(destination, archive.archive_id)).toEqual(restored)
  await expect(
    restoreObservationStoreArchiveReadOnly(archiveRoot, destination, archive.archive_id),
  ).resolves.toEqual(restored)
})

it("requires declared quiescence, rejects open intents and detects source writes before completion", async () => {
  const source = await temp(),
    archiveRoot = await temp()
  const manifest = await saveBaselineObservation(source, input)
  await expect(
    createObservationStoreArchive({
      sourceProjectRoot: source,
      archiveProjectRoot: archiveRoot,
      writersQuiesced: false as true,
    }),
  ).rejects.toMatchObject({ code: "OBSERVATION_STORE_ARCHIVE_QUIESCENCE_REQUIRED" })
  await expect(
    createObservationStoreArchive({
      sourceProjectRoot: source,
      archiveProjectRoot: archiveRoot,
      writersQuiesced: true,
      beforeSourceRecheck: async () => {
        await saveBaselineObservation(source, {
          ...input,
          identity: { ...input.identity, case_id: "other", attempt_id: "other" },
        })
      },
    }),
  ).rejects.toMatchObject({ code: "OBSERVATION_STORE_ARCHIVE_SOURCE_CHANGED" })
  const prefixes = await readdir(join(archiveRoot, ".goppi/observation-store-archives"))
  for (const prefix of prefixes)
    await expect(
      stat(join(archiveRoot, ".goppi/observation-store-archives", prefix, "completion.json")),
    ).rejects.toMatchObject({ code: "ENOENT" })
  await beginObservationPublication(source, {
    target: "pending-baseline",
    observation_id: manifest.observation_id,
    target_digest: d("d"),
    object_digests: [manifest.artifacts.answer.content_digest],
    retention_profile: "audit_private",
  })
  await expect(
    createObservationStoreArchive({
      sourceProjectRoot: source,
      archiveProjectRoot: archiveRoot,
      writersQuiesced: true,
    }),
  ).rejects.toMatchObject({ code: "OBSERVATION_STORE_ARCHIVE_QUIESCENCE_REQUIRED" })
})

it("refuses missing, modified, linked or uncompleted archive records and never publishes a restore completion", async () => {
  const source = await temp(),
    archiveRoot = await temp(),
    destination = await temp()
  await saveBaselineObservation(source, input)
  const archive = await createObservationStoreArchive({
    sourceProjectRoot: source,
    archiveProjectRoot: archiveRoot,
    writersQuiesced: true,
  })
  const file = archive.files[0]
  expect(file).toBeDefined()
  const path = join(
    archiveRoot,
    `.goppi/observation-store-archives/${archive.archive_id.slice(7)}/source/${file?.path}`,
  )
  const bytes = await readFile(path)
  await writeFile(path, "{}\n", { mode: 0o600 })
  await expect(
    restoreObservationStoreArchiveReadOnly(archiveRoot, destination, archive.archive_id),
  ).rejects.toMatchObject({ code: "OBSERVATION_STORE_ARCHIVE_INVALID" })
  expect(await readdir(destination)).toEqual([])
  await writeFile(path, bytes, { mode: 0o600 })
  await chmod(path, 0o644)
  await expect(readObservationStoreArchive(archiveRoot, archive.archive_id)).rejects.toThrow()
  await unlink(path)
  const outside = join(source, "copied")
  await writeFile(outside, bytes, { mode: 0o600 })
  await symlink(outside, path)
  await expect(readObservationStoreArchive(archiveRoot, archive.archive_id)).rejects.toThrow()
})

it("supports actual application archive, restore, show, pin and tombstone commands without canonical import", async () => {
  const source = await temp(),
    parent = await temp(),
    destination = await temp()
  const manifest = await saveBaselineObservation(source, input)
  const pin = (await command(source, [
    "pin-observation",
    "--observation",
    manifest.observation_id,
    "--purpose",
    "review",
  ])) as { content_digest: string }
  await command(source, ["expire-pin", "--pin", pin.content_digest, "--reason", "operator_request"])
  const archiveRoot = join(parent, "archive")
  await expect(command(source, ["archive-store", "--output", archiveRoot])).rejects.toMatchObject({
    code: "CLI_USAGE_INVALID",
  })
  expect(await readdir(parent)).toEqual([])
  const archive = (await command(source, [
    "archive-store",
    "--output",
    archiveRoot,
    "--writers-quiesced",
  ])) as { archive_id: string }
  const restored = await command(destination, [
    "restore-store",
    "--archive-root",
    archiveRoot,
    "--archive",
    archive.archive_id,
  ])
  expect(await command(destination, ["show-store", "--archive", archive.archive_id])).toEqual(
    restored,
  )
  expect(await command(source, ["storage-check"])).toMatchObject({
    complete: true,
    deletion_authorized: false,
  })
  await expect(
    command(source, ["archive-store", "--output", join(source, "nested"), "--writers-quiesced"]),
  ).rejects.toMatchObject({ code: "CLI_USAGE_INVALID" })
  await expect(
    command(source, [
      "pin-observation",
      "--observation",
      manifest.observation_id,
      "--purpose",
      "unknown",
    ]),
  ).rejects.toMatchObject({ code: "CLI_USAGE_INVALID" })
})

it("refuses overlapping roots even when parent components use ordinary dot-prefixed names", async () => {
  const source = await temp()
  await saveBaselineObservation(source, input)
  const nested = join(source, "..backup")
  await mkdir(nested)
  await expect(
    createObservationStoreArchive({
      sourceProjectRoot: source,
      archiveProjectRoot: nested,
      writersQuiesced: true,
    }),
  ).rejects.toMatchObject({ code: "OBSERVATION_STORE_ARCHIVE_ROOT_CONFLICT" })
})

it("routes the canonical storage diagnostic through the public application trust boundary", async () => {
  const cwd = await temp()
  await saveBaselineObservation(cwd, input)
  const request = {
    schema: "goppi.command_request.v1" as const,
    command: "run" as const,
    args: ["storage-check"],
    format: "json" as const,
    host: { kind: "cli" as const, trusted: true, has_ui: false },
    system: { cwd, env: {}, node_version: process.version, platform: process.platform },
  }
  const result = await executeApplicationCommand(request)
  expect(result).toMatchObject({
    status: "success",
    data: {
      schema: "goppi.observation_maintenance_dry_run.v2",
      complete: true,
      deletion_authorized: false,
    },
  })
  const refused = await executeApplicationCommand({
    ...request,
    host: { ...request.host, trusted: false },
  })
  expect(refused).toMatchObject({ status: "refused", code: "PROJECT_UNTRUSTED" })
})
