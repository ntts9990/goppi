import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it, vi } from "vitest"

const directoryOpenInterception = vi.hoisted(() => ({
  beforeOpen: undefined as undefined | ((path: string) => Promise<void>),
}))

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  return {
    ...actual,
    opendir: (...args: Parameters<typeof actual.opendir>) => {
      const beforeOpen = directoryOpenInterception.beforeOpen
      if (beforeOpen === undefined) return actual.opendir(...args)
      return beforeOpen(String(args[0])).then(() => actual.opendir(...args))
    },
  }
})

import {
  calculateBaselineObservationId,
  calculateObservationArtifactDigest,
} from "../../src/application/observations/contracts.js"
import {
  beginObservationPublication,
  OBSERVATION_CONTROL_ROOT,
  publicationIntentPath,
} from "../../src/application/observations/publication.js"
import {
  createObservationRetentionPin,
  recordObservationRetentionTombstone,
} from "../../src/application/observations/retention.js"
import {
  dryRunObservationRootsV2,
  scanObservationStore,
} from "../../src/application/observations/root-scan.js"
import {
  readBaselineObservation,
  saveBaselineObservation,
  savePendingBaselineAnswer,
} from "../../src/application/observations/store.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import * as projectArtifacts from "../../src/project/artifacts.js"
import { writeImmutableProjectJson } from "../../src/project/immutable-artifacts.js"

const roots: string[] = []
const digest = (c: string) => `sha256:${c.repeat(64)}`
const identity = {
  case_id: "a",
  repeat_index: 0,
  attempt_id: "a-1",
  evalset_digest: digest("a"),
  input_digest: digest("b"),
  verifier_digest: digest("c"),
}
const input = {
  identity,
  retention_profile: "audit_private" as const,
  answer: "answer",
  receipt: { receipt: "one" },
  verifier_result: { passed: true },
}
afterEach(async () => {
  directoryOpenInterception.beforeOpen = undefined
  vi.restoreAllMocks()
  for (const root of roots) await rm(root, { recursive: true, force: true })
  roots.length = 0
})
async function temp() {
  const root = await mkdtemp(join(tmpdir(), "goppi-observation-roots-"))
  roots.push(root)
  return root
}

it("reserves an exact publication before payloads and refuses a changed retry", async () => {
  const root = await temp()
  const intentInput = {
    target: "baseline" as const,
    observation_id: calculateBaselineObservationId(identity),
    target_digest: digest("d"),
    retention_profile: "audit_private" as const,
    object_digests: [digest("e")],
  }
  const intent = await beginObservationPublication(root, intentInput)
  await expect(beginObservationPublication(root, intentInput)).resolves.toEqual(intent)
  await expect(
    beginObservationPublication(root, { ...intentInput, target_digest: digest("f") }),
  ).rejects.toMatchObject({ code: "IMMUTABLE_CONFLICT" })
  expect(await readdir(join(root, ".goppi/observations/private"))).toEqual(["control"])
  expect(JSON.parse(await readFile(join(root, publicationIntentPath(intent)), "utf8"))).toEqual(
    intent,
  )
  expect(await dryRunObservationRootsV2(root)).toMatchObject({
    complete: false,
    reason: "unreleased_publication_intents",
    unreleased_intents: 1,
    unreferenced_candidates: [],
  })
})

it("keeps final, pending, shared objects and explicit pins reachable; tombstones do not delete", async () => {
  const root = await temp()
  await savePendingBaselineAnswer(root, { ...input, runner_receipt: input.receipt })
  const first = await saveBaselineObservation(root, input)
  await saveBaselineObservation(root, {
    ...input,
    identity: { ...identity, case_id: "b", attempt_id: "b-1" },
  })
  const pin = await createObservationRetentionPin({
    projectRoot: root,
    purpose: "audit",
    observationIds: [first.observation_id],
  })
  const tombstone = await recordObservationRetentionTombstone({
    projectRoot: root,
    pinDigest: pin.content_digest,
    reason: "retention_period_ended",
  })
  expect(tombstone.effect).toBe("record_only_no_deletion")
  const scan = await scanObservationStore(root)
  expect(scan.objectDigests).toHaveLength(3)
  expect(scan.referencedObjects.size).toBe(3)
  expect(scan.unreleasedIntents).toBe(0)
  expect(await dryRunObservationRootsV2(root)).toMatchObject({
    complete: true,
    deletion_authorized: false,
    retention_pins: 1,
    retention_tombstones: 1,
    unreferenced_candidates: [],
  })
})

it("keeps legacy pending-only answers reachable without retrofitting publication records", async () => {
  const root = await temp()
  await savePendingBaselineAnswer(root, {
    identity,
    retention_profile: "audit_private",
    answer: input.answer,
    runner_receipt: input.receipt,
  })
  // Earlier checkpoints predate publication records; preserve that valid stored shape.
  await rm(join(root, OBSERVATION_CONTROL_ROOT), { recursive: true })
  const before = await scanObservationStore(root)
  expect(before.objectDigests).toHaveLength(2)
  expect(before.referencedObjects).toEqual(new Set(before.objectDigests))

  expect(await dryRunObservationRootsV2(root)).toMatchObject({
    complete: true,
    action: "none",
    deletion_authorized: false,
    referenced_object_count: 2,
    unreferenced_candidates: [],
  })

  expect((await scanObservationStore(root)).records).toEqual(before.records)
  expect(await readdir(join(root, ".goppi/observations/private"))).not.toContain("control")
})

it("reports a changed scan when a parent-announced child disappears before it is opened", async () => {
  const root = await temp()
  await savePendingBaselineAnswer(root, {
    identity,
    retention_profile: "audit_private",
    answer: input.answer,
    runner_receipt: input.receipt,
  })
  const pendingDirectory = await realpath(
    join(root, ".goppi/observations/private/pending-baseline"),
  )
  let removed = false
  directoryOpenInterception.beforeOpen = async (path) => {
    if (!removed && path === pendingDirectory) {
      removed = true
      await rm(pendingDirectory, { recursive: true })
    }
  }

  expect(await dryRunObservationRootsV2(root)).toMatchObject({
    complete: false,
    reason: "OBSERVATION_ROOT_SCAN_CHANGED",
    deletion_authorized: false,
    unreferenced_candidates: [],
  })
})

it("reports a changed scan when an announced grandchild disappears before it is opened", async () => {
  const root = await temp()
  await savePendingBaselineAnswer(root, {
    identity,
    retention_profile: "audit_private",
    answer: input.answer,
    runner_receipt: input.receipt,
  })
  const objectDirectory = await realpath(join(root, ".goppi/observations/private/objects/sha256"))
  let removed = false
  directoryOpenInterception.beforeOpen = async (path) => {
    if (!removed && path === objectDirectory) {
      removed = true
      await rm(objectDirectory, { recursive: true })
    }
  }

  expect(await dryRunObservationRootsV2(root)).toMatchObject({
    complete: false,
    reason: "OBSERVATION_ROOT_SCAN_CHANGED",
    deletion_authorized: false,
    unreferenced_candidates: [],
  })
})

it("compares empty directory topology across scan passes", async () => {
  const root = await temp()
  await savePendingBaselineAnswer(root, {
    identity,
    retention_profile: "audit_private",
    answer: input.answer,
    runner_receipt: input.receipt,
  })
  const storeRoot = await realpath(join(root, ".goppi/observations/private"))
  const emptyBaseline = join(storeRoot, "baseline")
  await rm(emptyBaseline, { recursive: true, force: true })
  await mkdir(emptyBaseline, { recursive: true, mode: 0o700 })
  let rootOpenCount = 0
  directoryOpenInterception.beforeOpen = async (path) => {
    if (path !== storeRoot || ++rootOpenCount !== 2) return
    await rm(emptyBaseline, { recursive: true })
  }

  expect(await dryRunObservationRootsV2(root)).toMatchObject({
    complete: false,
    reason: "OBSERVATION_ROOT_SCAN_CHANGED",
    deletion_authorized: false,
    unreferenced_candidates: [],
  })
})

it("reports a changed scan when the store root disappears between passes", async () => {
  const root = await temp()
  await savePendingBaselineAnswer(root, {
    identity,
    retention_profile: "audit_private",
    answer: input.answer,
    runner_receipt: input.receipt,
  })
  const storeRoot = await realpath(join(root, ".goppi/observations/private"))
  let rootOpenCount = 0
  directoryOpenInterception.beforeOpen = async (path) => {
    if (path !== storeRoot || ++rootOpenCount !== 2) return
    await rm(storeRoot, { recursive: true })
  }

  expect(await dryRunObservationRootsV2(root)).toMatchObject({
    complete: false,
    reason: "OBSERVATION_ROOT_SCAN_CHANGED",
    deletion_authorized: false,
    unreferenced_candidates: [],
  })
})

it("rejects a populated store replaced with an empty directory after positive lookup", async () => {
  const root = await temp()
  await savePendingBaselineAnswer(root, {
    identity,
    retention_profile: "audit_private",
    answer: input.answer,
    runner_receipt: input.receipt,
  })
  const storeRoot = await realpath(join(root, ".goppi/observations/private"))
  let replaced = false
  directoryOpenInterception.beforeOpen = async (path) => {
    if (path !== storeRoot || replaced) return
    replaced = true
    await rename(storeRoot, `${storeRoot}-original`)
    await mkdir(storeRoot, { mode: 0o700 })
  }

  expect(await dryRunObservationRootsV2(root)).toMatchObject({
    complete: false,
    reason: "OBSERVATION_ROOT_SCAN_CHANGED",
    deletion_authorized: false,
    unreferenced_candidates: [],
  })
  expect(replaced).toBe(true)
})

it("rejects an equally empty store replaced between scan passes", async () => {
  const root = await temp()
  await mkdir(join(root, ".goppi"), { mode: 0o700 })
  await mkdir(join(root, ".goppi/observations"), { mode: 0o700 })
  await mkdir(join(root, ".goppi/observations/private"), { mode: 0o700 })
  const storeRoot = await realpath(join(root, ".goppi/observations/private"))
  let rootOpenCount = 0
  directoryOpenInterception.beforeOpen = async (path) => {
    if (path !== storeRoot || ++rootOpenCount !== 2) return
    await rename(storeRoot, `${storeRoot}-original`)
    await mkdir(storeRoot, { mode: 0o700 })
  }

  expect(await dryRunObservationRootsV2(root)).toMatchObject({
    complete: false,
    reason: "OBSERVATION_ROOT_SCAN_CHANGED",
    deletion_authorized: false,
    unreferenced_candidates: [],
  })
  expect(rootOpenCount).toBe(2)
})

it("accepts a store root that is absent throughout the scan", async () => {
  const root = await temp()

  expect(await dryRunObservationRootsV2(root)).toMatchObject({
    complete: true,
    reason: null,
    files_scanned: 0,
    unreferenced_candidates: [],
    deletion_authorized: false,
  })
})

it("reports a changed scan when an initially absent store appears for the second pass", async () => {
  const root = await temp()
  const canonicalRoot = await realpath(root)
  const storeRoot = join(canonicalRoot, ".goppi/observations/private")
  const resolveOptionalProjectDirectoryWithIdentity =
    projectArtifacts.resolveOptionalProjectDirectoryWithIdentity
  let lookupCount = 0
  vi.spyOn(projectArtifacts, "resolveOptionalProjectDirectoryWithIdentity").mockImplementation(
    async (projectRoot, input) => {
      if (++lookupCount === 2) await mkdir(storeRoot, { recursive: true, mode: 0o700 })
      return resolveOptionalProjectDirectoryWithIdentity(projectRoot, input)
    },
  )

  expect(await dryRunObservationRootsV2(root)).toMatchObject({
    complete: false,
    reason: "OBSERVATION_ROOT_SCAN_CHANGED",
    deletion_authorized: false,
    unreferenced_candidates: [],
  })
})

it("recovers exact object/manifest/completion prefixes without changing v1 manifest bytes", async () => {
  const root = await temp()
  const first = await saveBaselineObservation(root, input)
  const manifestPath = join(
    root,
    ".goppi/observations/private/baseline",
    `${first.observation_id.slice(7)}.json`,
  )
  const bytes = await readFile(manifestPath)
  const completionDir = join(root, OBSERVATION_CONTROL_ROOT, "completions")
  const completionFiles = await readdir(completionDir)
  const completion = completionFiles[0]
  expect(completion).toBeDefined()
  await unlink(join(completionDir, String(completion)))
  expect(await dryRunObservationRootsV2(root)).toMatchObject({
    complete: false,
    unreleased_intents: 1,
  })
  await expect(saveBaselineObservation(root, input)).resolves.toEqual(first)
  expect(await readFile(manifestPath)).toEqual(bytes)
  await unlink(manifestPath)
  await unlink(join(completionDir, String(completion)))
  await expect(saveBaselineObservation(root, input)).resolves.toEqual(first)
  expect(await readFile(manifestPath)).toEqual(bytes)
  expect(await dryRunObservationRootsV2(root)).toMatchObject({ complete: true })
})

it("returns no candidates for unknown control state, malformed data, missing closure or a bound hit", async () => {
  const root = await temp()
  const manifest = await saveBaselineObservation(root, input)
  expect(await dryRunObservationRootsV2(root, { max_files: 1 })).toMatchObject({
    complete: false,
    reason: "OBSERVATION_ROOT_SCAN_LIMIT",
    unreferenced_candidates: [],
  })
  const objectPath = join(
    root,
    ".goppi/observations/private/objects/sha256",
    `${manifest.artifacts.answer.content_digest.slice(7)}.json`,
  )
  await unlink(objectPath)
  expect(await dryRunObservationRootsV2(root)).toMatchObject({
    complete: false,
    unreferenced_candidates: [],
  })
  await saveBaselineObservation(root, input)
  const unknown = join(root, OBSERVATION_CONTROL_ROOT, "unknown")
  await writeFile(unknown, "no", { mode: 0o600 })
  expect(await dryRunObservationRootsV2(root)).toMatchObject({
    complete: false,
    unreferenced_candidates: [],
  })
  await unlink(unknown)
  await chmod(objectPath, 0o644)
  expect(await dryRunObservationRootsV2(root)).toMatchObject({
    complete: false,
    unreferenced_candidates: [],
  })
})

it("diagnoses a valid unreferenced object but suppresses it while an intent is open", async () => {
  const root = await temp()
  await saveBaselineObservation(root, input)
  const contentDigest = calculateObservationArtifactDigest("answer", "orphan")
  const objectPath = `.goppi/observations/private/objects/sha256/${contentDigest.slice(7)}.json`
  await writeImmutableProjectJson(root, objectPath, {
    schema: "goppi.observation_private_object.v1",
    kind: "answer",
    value: "orphan",
    content_digest: contentDigest,
  })
  const original = await readFile(join(root, objectPath))
  expect(await dryRunObservationRootsV2(root)).toMatchObject({
    complete: true,
    action: "none",
    unreferenced_candidates: [contentDigest],
    deletion_authorized: false,
  })
  expect(await readFile(join(root, objectPath))).toEqual(original)
  await beginObservationPublication(root, {
    target: "baseline",
    observation_id: calculateBaselineObservationId({
      ...identity,
      case_id: "future-case",
      attempt_id: "future-attempt",
    }),
    target_digest: digest("d"),
    retention_profile: "audit_private",
    object_digests: [contentDigest],
  })
  expect(await dryRunObservationRootsV2(root)).toMatchObject({
    complete: false,
    unreferenced_candidates: [],
  })
})

it("rejects forged completion and pin crosslinks even when their JSON is well formed", async () => {
  const root = await temp()
  const first = await saveBaselineObservation(root, input)
  const dir = join(root, OBSERVATION_CONTROL_ROOT, "completions")
  const path = join(dir, String((await readdir(dir))[0]))
  const original = JSON.parse(await readFile(path, "utf8"))
  await writeFile(path, `${canonicalJson({ ...original, target_digest: digest("f") })}\n`, {
    mode: 0o600,
  })
  expect(await dryRunObservationRootsV2(root)).toMatchObject({ complete: false })
  await expect(
    createObservationRetentionPin({
      projectRoot: root,
      purpose: "review",
      observationIds: [first.observation_id, first.observation_id],
    }),
  ).rejects.toThrow()
})

it("enforces one cumulative private read budget across the manifest and objects", async () => {
  const root = await temp()
  const manifest = await saveBaselineObservation(root, input)
  const manifestText = await readFile(
    join(root, `.goppi/observations/private/baseline/${manifest.observation_id.slice(7)}.json`),
    "utf8",
  )
  await expect(
    readBaselineObservation(root, manifest.observation_id, {
      remainingBytes: Buffer.byteLength(manifestText),
    }),
  ).rejects.toMatchObject({ code: "OBSERVATION_ARTIFACT_INVALID" })
  const budget = { remainingBytes: 64000 }
  await expect(
    readBaselineObservation(root, manifest.observation_id, budget),
  ).resolves.toMatchObject({ manifest })
  expect(budget.remainingBytes).toBeLessThan(64000 - Buffer.byteLength(manifestText))
})
