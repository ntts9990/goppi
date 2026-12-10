import { createHash } from "node:crypto"

import { z } from "zod"

import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import {
  DigestSchema,
  type HarnessComponent,
  HarnessComponentSchema,
  HarnessManifestSchema,
} from "../../contracts/common.js"
import { componentForHarnessPath } from "../../contracts/harness-path.js"
import { type ReadProjectByteBudget, readProjectFile } from "../../project/artifacts.js"
import {
  writeImmutableProjectJson,
  writeImmutableProjectText,
} from "../../project/immutable-artifacts.js"
import {
  type ProjectDataIdentity,
  ProjectDataIdentitySchema,
} from "../../project/project-identity-contracts.js"
import { readProjectDataIdentity } from "../../project/project-identity-store.js"
import {
  NATIVE_SNAPSHOT_MAX_FILE_BYTES,
  NATIVE_SNAPSHOT_MAX_FILES,
  NATIVE_SNAPSHOT_MAX_TOTAL_BYTES,
} from "./native-snapshot-contracts.js"
import type { NativeSnapshotMaterial } from "./native-snapshot-material.js"
import {
  calculateNativeHarnessSnapshotDigest,
  calculateNativeSnapshotFileDigest,
  serializeNativeHarnessSnapshotManifest,
  validRelativePath,
} from "./native-snapshot-tree.js"

const GRAPH_DOMAIN = "goppi:native-workspace-graph:v2"
const BINDING_DOMAIN = "goppi:native-workspace-materialization-binding:v2"
const GRAPH_DIRECTORY = ".goppi/records/native-workspace-graphs"
const BINDING_DIRECTORY = ".goppi/records/native-workspace-bindings"
const OBJECT_DIRECTORY = ".goppi/objects/sha256"
const GRAPH_RECORD_MAX_BYTES = 8 * 1024 * 1024
const BINDING_RECORD_MAX_BYTES = 2 * 1024 * 1024
const READ_TOTAL_MAX =
  NATIVE_SNAPSHOT_MAX_TOTAL_BYTES + GRAPH_RECORD_MAX_BYTES + BINDING_RECORD_MAX_BYTES
const DEADLINE_MS = 30_000

const graphFileSchema = z
  .object({
    path: z
      .string()
      .refine((value) => value === ".goppi-snapshot.json" || validRelativePath(value)),
    role: z.enum(["source", "generated_control", "snapshot_manifest"]),
    component: HarnessComponentSchema.optional(),
    raw_blob_sha256: DigestSchema,
    snapshot_file_digest: DigestSchema,
    bytes: z.number().int().nonnegative().max(NATIVE_SNAPSHOT_MAX_FILE_BYTES),
  })
  .strict()
  .readonly()

const graphPayloadSchema = z
  .object({
    schema: z.literal("goppi.native_workspace_graph.v2"),
    snapshot_format: z.literal("goppi.native_harness_snapshot_manifest.v1"),
    source_digest: DigestSchema,
    harness_version: DigestSchema,
    manifest: HarnessManifestSchema,
    files: z.array(graphFileSchema).min(1).max(NATIVE_SNAPSHOT_MAX_FILES).readonly(),
  })
  .strict()
  .readonly()

export const NativeWorkspaceGraphV2Schema = graphPayloadSchema
  .unwrap()
  .extend({ graph_digest: DigestSchema })
  .strict()
  .readonly()
  .superRefine((value, context) => {
    const { graph_digest: _digest, ...payload } = value
    if (value.graph_digest !== graphDigest(payload))
      context.addIssue({ code: "custom", path: ["graph_digest"], message: "digest mismatch" })
    if (!validGraphFiles(value.files))
      context.addIssue({ code: "custom", path: ["files"], message: "invalid graph closure" })
    if (Buffer.byteLength(canonicalJson(payload), "utf8") > GRAPH_RECORD_MAX_BYTES)
      context.addIssue({ code: "custom", message: "graph record limit exceeded" })
  })

export type NativeWorkspaceGraphV2 = z.infer<typeof NativeWorkspaceGraphV2Schema>

const bindingObjectSchema = z
  .object({ raw_blob_sha256: DigestSchema, bytes: z.number().int().nonnegative() })
  .strict()
  .readonly()

const bindingPayloadSchema = z
  .object({
    schema: z.literal("goppi.native_workspace_materialization_binding.v2"),
    data_identity_digest: DigestSchema,
    graph_digest: DigestSchema,
    source_digest: DigestSchema,
    objects: z.array(bindingObjectSchema).min(1).max(NATIVE_SNAPSHOT_MAX_FILES).readonly(),
    complete: z.literal(true),
  })
  .strict()
  .readonly()

export const NativeWorkspaceMaterializationBindingV2Schema = bindingPayloadSchema
  .unwrap()
  .extend({ content_digest: DigestSchema })
  .strict()
  .readonly()
  .superRefine((value, context) => {
    const { content_digest: _digest, ...payload } = value
    if (value.content_digest !== bindingDigest(payload))
      context.addIssue({ code: "custom", path: ["content_digest"], message: "digest mismatch" })
    if (!sortedUniqueObjects(value.objects))
      context.addIssue({ code: "custom", path: ["objects"], message: "invalid object closure" })
    if (Buffer.byteLength(canonicalJson(payload), "utf8") > BINDING_RECORD_MAX_BYTES)
      context.addIssue({ code: "custom", message: "binding record limit exceeded" })
  })

export type NativeWorkspaceMaterializationBindingV2 = z.infer<
  typeof NativeWorkspaceMaterializationBindingV2Schema
>

export type NativeWorkspaceGraphReadResult = Readonly<{
  graph: NativeWorkspaceGraphV2
  binding: NativeWorkspaceMaterializationBindingV2
  blobs: ReadonlyMap<string, string>
}>

export async function captureNativeWorkspaceGraphV2(
  input: Readonly<{
    projectRoot: string
    dataIdentity: ProjectDataIdentity
    material: NativeSnapshotMaterial
    readBudget?: ReadProjectByteBudget
  }>,
): Promise<
  Readonly<{
    graph: NativeWorkspaceGraphV2
    binding: NativeWorkspaceMaterializationBindingV2
  }>
> {
  const identity = ProjectDataIdentitySchema.parse(input.dataIdentity)
  const currentIdentity = await readProjectDataIdentity(input.projectRoot)
  if (currentIdentity === undefined || currentIdentity.content_digest !== identity.content_digest)
    throw new TypeError("NATIVE_WORKSPACE_DATA_IDENTITY_MISMATCH")
  const deadline = performance.now() + DEADLINE_MS
  const files = validateMaterial(input.material)
  const graphPayload = graphPayloadSchema.parse({
    schema: "goppi.native_workspace_graph.v2",
    snapshot_format: "goppi.native_harness_snapshot_manifest.v1",
    source_digest: input.material.source_digest,
    harness_version: input.material.harness_version,
    manifest: input.material.manifest,
    files: files.map(({ content: _content, ...file }) => file),
  })
  const graph = NativeWorkspaceGraphV2Schema.parse({
    ...graphPayload,
    graph_digest: graphDigest(graphPayload),
  })
  const objects = uniqueObjects(files)
  const bindingPayload = bindingPayloadSchema.parse({
    schema: "goppi.native_workspace_materialization_binding.v2",
    data_identity_digest: identity.content_digest,
    graph_digest: graph.graph_digest,
    source_digest: graph.source_digest,
    objects,
    complete: true,
  })
  const binding = NativeWorkspaceMaterializationBindingV2Schema.parse({
    ...bindingPayload,
    content_digest: bindingDigest(bindingPayload),
  })

  for (const object of objects) {
    assertDeadline(deadline)
    const file = files.find((candidate) => candidate.raw_blob_sha256 === object.raw_blob_sha256)
    if (file === undefined) throw new TypeError("NATIVE_WORKSPACE_GRAPH_INVALID")
    await writeImmutableProjectText(
      input.projectRoot,
      objectPath(object.raw_blob_sha256),
      file.content,
    )
  }
  assertDeadline(deadline)
  await writeImmutableProjectJson(input.projectRoot, graphPath(graph.graph_digest), graph)
  assertDeadline(deadline)
  await writeImmutableProjectJson(input.projectRoot, bindingPath(binding.content_digest), binding)

  // Re-read the published closure so capture never returns a partially compatible prefix.
  await readNativeWorkspaceGraphV2({
    projectRoot: input.projectRoot,
    graphDigest: graph.graph_digest,
    bindingDigest: binding.content_digest,
    expectedDataIdentityDigest: identity.content_digest,
    ...(input.readBudget === undefined ? {} : { readBudget: input.readBudget }),
  })
  return Object.freeze({ graph, binding })
}

export async function readNativeWorkspaceGraphV2(
  input: Readonly<{
    projectRoot: string
    graphDigest: string
    bindingDigest: string
    expectedDataIdentityDigest: string
    readBudget?: ReadProjectByteBudget
  }>,
): Promise<NativeWorkspaceGraphReadResult> {
  const graphDigestInput = DigestSchema.parse(input.graphDigest)
  const bindingDigestInput = DigestSchema.parse(input.bindingDigest)
  const expectedDataIdentityDigest = DigestSchema.parse(input.expectedDataIdentityDigest)
  let totalReadBytes = 0
  const read = async (path: string, maxBytes: number) => {
    const text = await readProjectFile(input.projectRoot, path, {
      maxBytes,
      ...(input.readBudget === undefined ? {} : { budget: input.readBudget }),
    })
    totalReadBytes += Buffer.byteLength(text, "utf8")
    if (totalReadBytes > READ_TOTAL_MAX)
      throw new TypeError("NATIVE_WORKSPACE_OPERATION_LIMIT_EXCEEDED")
    return text
  }
  const deadline = performance.now() + DEADLINE_MS
  const binding = parseJson(
    NativeWorkspaceMaterializationBindingV2Schema,
    await read(bindingPath(bindingDigestInput), BINDING_RECORD_MAX_BYTES),
  )
  if (
    binding.content_digest !== bindingDigestInput ||
    binding.graph_digest !== graphDigestInput ||
    binding.data_identity_digest !== expectedDataIdentityDigest
  )
    throw new TypeError("NATIVE_WORKSPACE_BINDING_MISMATCH")
  assertDeadline(deadline)
  const graph = parseJson(
    NativeWorkspaceGraphV2Schema,
    await read(graphPath(graphDigestInput), GRAPH_RECORD_MAX_BYTES),
  )
  if (
    graph.graph_digest !== graphDigestInput ||
    graph.source_digest !== binding.source_digest ||
    canonicalJson(uniqueObjects(graph.files)) !== canonicalJson(binding.objects)
  )
    throw new TypeError("NATIVE_WORKSPACE_GRAPH_MISMATCH")
  const blobs = new Map<string, string>()
  for (const object of binding.objects) {
    assertDeadline(deadline)
    const content = await read(objectPath(object.raw_blob_sha256), NATIVE_SNAPSHOT_MAX_FILE_BYTES)
    if (
      Buffer.byteLength(content, "utf8") !== object.bytes ||
      rawDigest(content) !== object.raw_blob_sha256
    )
      throw new TypeError("NATIVE_WORKSPACE_BLOB_MISMATCH")
    blobs.set(object.raw_blob_sha256, content)
  }
  validateGraphBlobClosure(graph, blobs)
  return Object.freeze({ graph, binding, blobs })
}

function validateMaterial(material: NativeSnapshotMaterial) {
  if (
    material.files.length === 0 ||
    material.files.length > NATIVE_SNAPSHOT_MAX_FILES ||
    material.files.reduce((total, file) => total + file.bytes, 0) > NATIVE_SNAPSHOT_MAX_TOTAL_BYTES
  )
    throw new TypeError("NATIVE_WORKSPACE_GRAPH_LIMIT_EXCEEDED")
  const files = material.files.map((file) => {
    const content = file.content
    if (
      !content.isWellFormed() ||
      Buffer.byteLength(content, "utf8") !== file.bytes ||
      rawDigest(content) !== file.raw_blob_sha256 ||
      calculateNativeSnapshotFileDigest(content) !== file.snapshot_file_digest
    )
      throw new TypeError("NATIVE_WORKSPACE_GRAPH_INVALID")
    return Object.freeze({
      path: file.path,
      role: file.role,
      ...(file.component === undefined ? {} : { component: file.component as HarnessComponent }),
      raw_blob_sha256: file.raw_blob_sha256,
      snapshot_file_digest: file.snapshot_file_digest,
      bytes: file.bytes,
      content,
    })
  })
  if (
    canonicalJson(files.map(({ content: _content, ...file }) => file)) !==
      canonicalJson(
        [...files]
          .sort((left, right) => left.path.localeCompare(right.path))
          .map(({ content: _content, ...file }) => file),
      ) ||
    !validGraphFiles(files)
  )
    throw new TypeError("NATIVE_WORKSPACE_GRAPH_INVALID")
  const records = files.map((file) => ({
    path: file.path,
    digest: file.snapshot_file_digest,
    bytes: file.bytes,
  }))
  if (
    calculateNativeHarnessSnapshotDigest(records) !== material.source_digest ||
    material.harness_version !== material.snapshot_manifest.harness_version ||
    canonicalJson(material.manifest) !== canonicalJson(material.snapshot_manifest.manifest) ||
    material.snapshot_manifest_content !==
      serializeNativeHarnessSnapshotManifest(material.snapshot_manifest)
  )
    throw new TypeError("NATIVE_WORKSPACE_GRAPH_INVALID")
  return files
}

function validGraphFiles(files: readonly z.infer<typeof graphFileSchema>[]): boolean {
  if (
    new Set(files.map((file) => file.path)).size !== files.length ||
    files.filter((file) => file.role === "snapshot_manifest").length !== 1 ||
    files.some(
      (file) =>
        (file.role === "snapshot_manifest") !== (file.path === ".goppi-snapshot.json") ||
        (file.role === "source" && file.component === undefined) ||
        (file.role !== "source" && file.component !== undefined) ||
        (file.role === "source" &&
          componentForHarnessPath(`harness/${file.path}`) !== file.component) ||
        (file.role === "generated_control" &&
          !/^\.goppi-runtime\/[a-f0-9]{16,64}\/(?:(?:models|settings)\.json|system-prompt\.md)$/u.test(
            file.path,
          )),
    ) ||
    files.reduce((total, file) => total + file.bytes, 0) > NATIVE_SNAPSHOT_MAX_TOTAL_BYTES
  )
    return false
  return (
    canonicalJson(files) === canonicalJson([...files].sort((a, b) => a.path.localeCompare(b.path)))
  )
}

function validateGraphBlobClosure(
  graph: NativeWorkspaceGraphV2,
  blobs: ReadonlyMap<string, string>,
) {
  for (const file of graph.files) {
    const content = blobs.get(file.raw_blob_sha256)
    if (
      content === undefined ||
      Buffer.byteLength(content, "utf8") !== file.bytes ||
      calculateNativeSnapshotFileDigest(content) !== file.snapshot_file_digest
    )
      throw new TypeError("NATIVE_WORKSPACE_GRAPH_BLOB_MISMATCH")
  }
  const expectedManifest = {
    schema: "goppi.native_harness_snapshot_manifest.v1" as const,
    harness_version: graph.harness_version,
    manifest: graph.manifest,
    source_files: graph.files.filter((file) => file.role === "source").map(snapshotRecord),
    generated_controls: graph.files
      .filter((file) => file.role === "generated_control")
      .map(snapshotRecord),
  }
  const manifest = graph.files.find((file) => file.role === "snapshot_manifest")
  if (
    manifest === undefined ||
    blobs.get(manifest.raw_blob_sha256) !==
      serializeNativeHarnessSnapshotManifest(expectedManifest) ||
    calculateNativeHarnessSnapshotDigest(graph.files.map(snapshotRecord)) !== graph.source_digest
  )
    throw new TypeError("NATIVE_WORKSPACE_GRAPH_BLOB_MISMATCH")
}

function snapshotRecord(file: z.infer<typeof graphFileSchema>) {
  return { path: file.path, digest: file.snapshot_file_digest, bytes: file.bytes }
}

function uniqueObjects(
  files: readonly Readonly<{ raw_blob_sha256: string; bytes: number }>[],
): readonly Readonly<{ raw_blob_sha256: string; bytes: number }>[] {
  const objects = new Map<string, number>()
  for (const file of files) {
    const existing = objects.get(file.raw_blob_sha256)
    if (existing !== undefined && existing !== file.bytes)
      throw new TypeError("NATIVE_WORKSPACE_OBJECT_MISMATCH")
    objects.set(file.raw_blob_sha256, file.bytes)
  }
  return Object.freeze(
    [...objects]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([raw_blob_sha256, bytes]) => Object.freeze({ raw_blob_sha256, bytes })),
  )
}

function sortedUniqueObjects(objects: readonly z.infer<typeof bindingObjectSchema>[]): boolean {
  return (
    objects.reduce((total, object) => total + object.bytes, 0) <= NATIVE_SNAPSHOT_MAX_TOTAL_BYTES &&
    objects.every(
      (object, index) =>
        object.bytes <= NATIVE_SNAPSHOT_MAX_FILE_BYTES &&
        (index === 0 || object.raw_blob_sha256 > (objects[index - 1]?.raw_blob_sha256 ?? "")),
    )
  )
}

function graphDigest(payload: z.infer<typeof graphPayloadSchema>) {
  return calculateLengthPrefixedSha256([GRAPH_DOMAIN, canonicalJson(payload)])
}

function bindingDigest(payload: z.infer<typeof bindingPayloadSchema>) {
  return calculateLengthPrefixedSha256([BINDING_DOMAIN, canonicalJson(payload)])
}

function rawDigest(content: string) {
  return `sha256:${createHash("sha256").update(content, "utf8").digest("hex")}`
}

function graphPath(digest: string) {
  return `${GRAPH_DIRECTORY}/${DigestSchema.parse(digest).slice(7)}.json`
}

function bindingPath(digest: string) {
  return `${BINDING_DIRECTORY}/${DigestSchema.parse(digest).slice(7)}.json`
}

function objectPath(digest: string) {
  return `${OBJECT_DIRECTORY}/${DigestSchema.parse(digest).slice(7)}.blob`
}

function parseJson<T>(schema: z.ZodType<T>, text: string): T {
  return schema.parse(JSON.parse(text))
}

function assertDeadline(deadline: number) {
  if (performance.now() > deadline) throw new TypeError("NATIVE_WORKSPACE_OPERATION_LIMIT_EXCEEDED")
}
