import { createHash, randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { chmod, link, lstat, mkdir, open, opendir, realpath, unlink } from "node:fs/promises"
import { basename, dirname, join, relative, sep } from "node:path"

import { z } from "zod"

import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../../contracts/common.js"
import {
  ensurePrivateProjectDirectory,
  ensurePrivateProjectJsonTemplate,
  readProjectFile,
} from "../../project/artifacts.js"
import { writeImmutableProjectJson } from "../../project/immutable-artifacts.js"
import {
  canonicalProjectRoot,
  isExisting,
  isMissing,
  syncDirectory,
} from "../../project/private-filesystem.js"
import { readProjectDataIdentity } from "../../project/project-identity-store.js"
import {
  type NativeHarnessSnapshotBindV2,
  NativeHarnessSnapshotBindV2Schema,
} from "../../runtime/native-contracts.js"
import { NATIVE_SNAPSHOT_MAX_FILES } from "./native-snapshot-contracts.js"
import { readStableUtf8File } from "./native-snapshot-files.js"
import {
  type ValidatedNativeHarnessSnapshot,
  validateNativeSnapshotTree,
} from "./native-snapshot-tree.js"
import {
  type NativeWorkspaceGraphV2,
  NativeWorkspaceGraphV2Schema,
  type NativeWorkspaceMaterializationBindingV2,
  NativeWorkspaceMaterializationBindingV2Schema,
  readNativeWorkspaceGraphV2,
} from "./native-workspace-graph.js"

const CACHE_ROOT = ".goppi/cache/workspaces-v2"
const CONTROL_ROOT = ".goppi/cache/workspaces-v2-control"
const STAGING_ROOT = ".goppi/cache/workspaces-v2-staging"
const INTENT_DOMAIN = "goppi:native-workspace-cache-intent:v2"
const COMPLETION_DOMAIN = "goppi:native-workspace-cache-completion:v2"
const DEADLINE_MS = 30_000
const CONTROL_MAX_BYTES = 128 * 1024

const intentPayloadSchema = z
  .object({
    schema: z.literal("goppi.native_workspace_cache_intent.v2"),
    source_digest: DigestSchema,
    graph_digest: DigestSchema,
    materialization_binding_digest: DigestSchema,
    data_identity_digest: DigestSchema,
    cache_path: z.string().regex(/^\.goppi\/cache\/workspaces-v2\/[a-f0-9]{64}$/),
  })
  .strict()
  .readonly()

const intentSchema = intentPayloadSchema
  .unwrap()
  .extend({ content_digest: DigestSchema })
  .strict()
  .readonly()
  .superRefine((value, context) => {
    const { content_digest: _digest, ...payload } = value
    if (value.content_digest !== intentDigest(payload))
      context.addIssue({ code: "custom", path: ["content_digest"], message: "digest mismatch" })
  })

const completionPayloadSchema = z
  .object({
    schema: z.literal("goppi.native_workspace_cache_completion.v2"),
    intent_digest: DigestSchema,
    source_digest: DigestSchema,
    graph_digest: DigestSchema,
    materialization_binding_digest: DigestSchema,
    data_identity_digest: DigestSchema,
    cache_path: z.string().regex(/^\.goppi\/cache\/workspaces-v2\/[a-f0-9]{64}$/),
    complete: z.literal(true),
  })
  .strict()
  .readonly()

const completionSchema = completionPayloadSchema
  .unwrap()
  .extend({ content_digest: DigestSchema })
  .strict()
  .readonly()
  .superRefine((value, context) => {
    const { content_digest: _digest, ...payload } = value
    if (value.content_digest !== completionDigest(payload))
      context.addIssue({ code: "custom", path: ["content_digest"], message: "digest mismatch" })
  })

export async function materializeNativeWorkspaceCacheV2(
  input: Readonly<{
    projectRoot: string
    graph: NativeWorkspaceGraphV2
    binding: NativeWorkspaceMaterializationBindingV2
    blobs: ReadonlyMap<string, string>
  }>,
): Promise<
  Readonly<{
    bind: NativeHarnessSnapshotBindV2
    sourcePath: string
    validated: ValidatedNativeHarnessSnapshot
  }>
> {
  const deadline = performance.now() + DEADLINE_MS
  const requestedGraph = NativeWorkspaceGraphV2Schema.parse(input.graph)
  const requestedBinding = NativeWorkspaceMaterializationBindingV2Schema.parse(input.binding)
  const identity = await readProjectDataIdentity(input.projectRoot)
  if (
    identity === undefined ||
    identity.content_digest !== requestedBinding.data_identity_digest ||
    requestedBinding.graph_digest !== requestedGraph.graph_digest ||
    requestedBinding.source_digest !== requestedGraph.source_digest ||
    canonicalJson(
      requestedGraph.files
        .map((file) => ({ raw_blob_sha256: file.raw_blob_sha256, bytes: file.bytes }))
        .filter(
          (value, index, values) =>
            values.findIndex((candidate) => candidate.raw_blob_sha256 === value.raw_blob_sha256) ===
            index,
        )
        .sort((left, right) => left.raw_blob_sha256.localeCompare(right.raw_blob_sha256)),
    ) !== canonicalJson(requestedBinding.objects)
  )
    throw new TypeError("NATIVE_WORKSPACE_CACHE_BINDING_INVALID")
  validateBlobs(requestedBinding, input.blobs)
  const stored = await readNativeWorkspaceGraphV2({
    projectRoot: input.projectRoot,
    graphDigest: requestedGraph.graph_digest,
    bindingDigest: requestedBinding.content_digest,
    expectedDataIdentityDigest: identity.content_digest,
  })
  if (
    canonicalJson(stored.graph) !== canonicalJson(requestedGraph) ||
    canonicalJson(stored.binding) !== canonicalJson(requestedBinding) ||
    !equalBlobs(stored.blobs, input.blobs)
  )
    throw new TypeError("NATIVE_WORKSPACE_CACHE_CANONICAL_MISMATCH")
  const { graph, binding, blobs } = stored
  assertDeadline(deadline)

  const root = await canonicalProjectRoot(input.projectRoot)
  const relativeCachePath = cachePath(graph.source_digest)
  const sourcePath = join(root, ...relativeCachePath.split("/"))
  const intent = createIntent(graph, binding, relativeCachePath)
  const prefixExisted = await reserveOwnedPrefix(input.projectRoot, sourcePath, intent, deadline)

  const completion = await readOptionalControl(
    input.projectRoot,
    completionPath(graph.source_digest),
    completionSchema,
  )
  if (completion !== undefined) {
    assertCompletion(completion, intent)
    if (prefixExisted) {
      const validated = await validateCacheClosure(sourcePath, graph, blobs, deadline)
      return result(graph, binding, relativeCachePath, sourcePath, validated)
    }
  }
  for (const file of graph.files) {
    assertDeadline(deadline)
    const content = blobs.get(file.raw_blob_sha256)
    if (content === undefined) throw new TypeError("NATIVE_WORKSPACE_CACHE_BLOB_MISSING")
    await publishCacheFile(sourcePath, file.path, content, graph.source_digest, deadline)
  }
  await syncCacheTree(sourcePath, deadline)
  const validated = await validateCacheClosure(sourcePath, graph, blobs, deadline)
  if (completion === undefined) {
    const payload = completionPayloadSchema.parse({
      schema: "goppi.native_workspace_cache_completion.v2",
      intent_digest: intent.content_digest,
      source_digest: graph.source_digest,
      graph_digest: graph.graph_digest,
      materialization_binding_digest: binding.content_digest,
      data_identity_digest: binding.data_identity_digest,
      cache_path: relativeCachePath,
      complete: true,
    })
    await writeImmutableProjectJson(input.projectRoot, completionPath(graph.source_digest), {
      ...payload,
      content_digest: completionDigest(payload),
    })
    // Completion is authoritative only if the tree still validates after publication.
    await validateCacheClosure(sourcePath, graph, blobs, deadline)
  }
  return result(graph, binding, relativeCachePath, sourcePath, validated)
}

export async function validateNativeWorkspaceCacheV2(
  projectRoot: string,
  bindInput: NativeHarnessSnapshotBindV2,
): Promise<ValidatedNativeHarnessSnapshot> {
  const deadline = performance.now() + DEADLINE_MS
  const bind = NativeHarnessSnapshotBindV2Schema.parse(bindInput)
  if (bind.source_leaf_relative !== cachePath(bind.source_digest))
    throw new TypeError("NATIVE_WORKSPACE_CACHE_PATH_INVALID")
  const identity = await readProjectDataIdentity(projectRoot)
  if (identity === undefined || identity.content_digest !== bind.data_identity_digest)
    throw new TypeError("NATIVE_WORKSPACE_CACHE_IDENTITY_INVALID")
  const closure = await readNativeWorkspaceGraphV2({
    projectRoot,
    graphDigest: bind.graph_digest,
    bindingDigest: bind.materialization_binding_digest,
    expectedDataIdentityDigest: bind.data_identity_digest,
  })
  if (closure.graph.source_digest !== bind.source_digest)
    throw new TypeError("NATIVE_WORKSPACE_CACHE_BINDING_INVALID")
  assertDeadline(deadline)
  const intent = createIntent(closure.graph, closure.binding, bind.source_leaf_relative)
  const [storedIntent, completion] = await Promise.all([
    readOptionalControl(projectRoot, intentPath(bind.source_digest), intentSchema),
    readOptionalControl(projectRoot, completionPath(bind.source_digest), completionSchema),
  ])
  if (storedIntent === undefined || storedIntent.content_digest !== intent.content_digest)
    throw new TypeError("NATIVE_WORKSPACE_CACHE_INTENT_MISSING")
  if (completion === undefined) throw new TypeError("NATIVE_WORKSPACE_CACHE_INCOMPLETE")
  assertCompletion(completion, intent)
  const root = await canonicalProjectRoot(projectRoot)
  const sourcePath = join(root, ...bind.source_leaf_relative.split("/"))
  return validateCacheClosure(sourcePath, closure.graph, closure.blobs, deadline)
}

function result(
  graph: NativeWorkspaceGraphV2,
  binding: NativeWorkspaceMaterializationBindingV2,
  relativeCachePath: string,
  sourcePath: string,
  validated: ValidatedNativeHarnessSnapshot,
) {
  return Object.freeze({
    bind: NativeHarnessSnapshotBindV2Schema.parse({
      schema: "goppi.native_harness_snapshot_bind.v2",
      source_leaf_relative: relativeCachePath,
      source_digest: graph.source_digest,
      graph_digest: graph.graph_digest,
      materialization_binding_digest: binding.content_digest,
      data_identity_digest: binding.data_identity_digest,
    }),
    sourcePath,
    validated,
  })
}

async function reserveOwnedPrefix(
  projectRoot: string,
  sourcePath: string,
  intent: z.infer<typeof intentSchema>,
  deadline: number,
) {
  const existingIntent = await readOptionalControl(
    projectRoot,
    intentPath(intent.source_digest),
    intentSchema,
  )
  const targetExistedBeforeIntent = await exists(sourcePath)
  if (targetExistedBeforeIntent && existingIntent === undefined)
    throw new TypeError("NATIVE_WORKSPACE_CACHE_UNOWNED_PREFIX")
  if (existingIntent !== undefined && existingIntent.content_digest !== intent.content_digest)
    throw new TypeError("NATIVE_WORKSPACE_CACHE_INTENT_CONFLICT")
  await ensurePrivateProjectJsonTemplate(projectRoot, intentPath(intent.source_digest), intent)
  await ensurePrivateProjectDirectory(projectRoot, CACHE_ROOT)
  if (!targetExistedBeforeIntent) {
    try {
      await mkdir(sourcePath, { mode: 0o755 })
      await chmod(sourcePath, 0o755)
      await syncDirectory(dirname(sourcePath))
    } catch (cause) {
      if (!isExisting(cause))
        throw new TypeError("NATIVE_WORKSPACE_CACHE_PREFIX_CONFLICT", { cause })
    }
  }
  assertDeadline(deadline)
  await validateDirectory(sourcePath, 0o755)
  return targetExistedBeforeIntent
}

async function publishCacheFile(
  sourcePath: string,
  relativePath: string,
  content: string,
  sourceDigest: string,
  deadline: number,
) {
  const segments = relativePath.split("/")
  let parent = sourcePath
  for (const segment of segments.slice(0, -1)) {
    parent = join(parent, segment)
    try {
      await mkdir(parent, { mode: 0o755 })
      await chmod(parent, 0o755)
      await syncDirectory(dirname(parent))
    } catch (cause) {
      if (!isExisting(cause)) throw cause
    }
    await validateDirectory(parent, 0o755)
  }
  const target = join(parent, segments.at(-1) ?? "")
  const pathHash = createHash("sha256").update(relativePath, "utf8").digest("hex")
  const stageDirectory = projectStageDirectory(sourcePath, sourceDigest)
  if (await settleAndValidateExistingCacheFile(target, stageDirectory, pathHash, content, deadline))
    return
  const staging = await ensurePrivateProjectDirectory(
    projectRootFromSourcePath(sourcePath),
    `${STAGING_ROOT}/${sourceDigest.slice(7)}`,
  )
  if (staging !== stageDirectory) throw new TypeError("NATIVE_WORKSPACE_CACHE_STAGING_INVALID")
  const temporary = join(staging, `.stage-${pathHash}-${randomUUID()}.tmp`)
  let linked = false
  const handle = await open(
    temporary,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o600,
  )
  try {
    await handle.writeFile(content, "utf8")
    await handle.chmod(0o444)
    await handle.sync()
    try {
      await link(temporary, target)
      linked = true
    } catch (cause) {
      if (!isExisting(cause)) throw cause
    }
  } finally {
    await handle.close()
    await unlink(temporary).catch((cause: unknown) => {
      if (!isMissing(cause)) throw cause
    })
  }
  if (linked) await syncDirectory(parent)
  assertDeadline(deadline)
  if (
    !(await settleAndValidateExistingCacheFile(target, stageDirectory, pathHash, content, deadline))
  )
    throw new TypeError("NATIVE_WORKSPACE_CACHE_FILE_CONFLICT")
}

async function settleAndValidateExistingCacheFile(
  target: string,
  staging: string,
  pathHash: string,
  expected: string,
  deadline: number,
) {
  assertDeadline(deadline)
  await detachLinkedStage(target, staging, pathHash, deadline)
  try {
    return await validateExistingCacheFile(target, expected)
  } catch (cause) {
    if (!(cause instanceof TypeError)) throw cause
    assertDeadline(deadline)
    await detachLinkedStage(target, staging, pathHash, deadline)
    return validateExistingCacheFile(target, expected)
  }
}

async function detachLinkedStage(
  target: string,
  staging: string,
  pathHash: string,
  deadline: number,
) {
  let targetState: Awaited<ReturnType<typeof lstat>>
  try {
    targetState = await lstat(target)
  } catch (cause) {
    if (isMissing(cause)) return
    throw cause
  }
  if (!targetState.isFile() || targetState.isSymbolicLink())
    throw new TypeError("NATIVE_WORKSPACE_CACHE_FILE_CONFLICT")
  if (targetState.nlink <= 1) return
  if (
    targetState.nlink !== 2 ||
    targetState.uid !== effectiveUid() ||
    (targetState.mode & 0o777) !== 0o444
  )
    throw new TypeError("NATIVE_WORKSPACE_CACHE_LINK_INVALID")
  let directory: Awaited<ReturnType<typeof opendir>>
  try {
    await validateStagingDirectory(target, staging)
    directory = await opendir(staging)
  } catch (cause) {
    if (isMissing(cause)) throw new TypeError("NATIVE_WORKSPACE_CACHE_LINK_INVALID")
    throw cause
  }
  try {
    let entries = 0
    for await (const entry of directory) {
      assertDeadline(deadline)
      entries += 1
      if (entries > NATIVE_SNAPSHOT_MAX_FILES)
        throw new TypeError("NATIVE_WORKSPACE_OPERATION_LIMIT_EXCEEDED")
      const stageName =
        /^\.stage-([a-f0-9]{64})-([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})\.tmp$/u.exec(
          entry.name,
        )
      if (!entry.isFile() || stageName === null)
        throw new TypeError("NATIVE_WORKSPACE_CACHE_STAGING_INVALID")
      const candidate = join(staging, entry.name)
      let state: Awaited<ReturnType<typeof lstat>>
      try {
        state = await lstat(candidate)
      } catch (cause) {
        if (isMissing(cause)) continue
        throw cause
      }
      if (
        state.isSymbolicLink() ||
        !state.isFile() ||
        state.uid !== effectiveUid() ||
        ![0o444, 0o600].includes(state.mode & 0o777)
      )
        throw new TypeError("NATIVE_WORKSPACE_CACHE_STAGING_INVALID")
      if (state.dev === targetState.dev && state.ino === targetState.ino) {
        if (stageName[1] !== pathHash || state.nlink !== 2)
          throw new TypeError("NATIVE_WORKSPACE_CACHE_LINK_INVALID")
        let current: Awaited<ReturnType<typeof lstat>>
        try {
          current = await lstat(candidate)
        } catch (cause) {
          if (isMissing(cause)) continue
          throw cause
        }
        if (
          current.isSymbolicLink() ||
          !current.isFile() ||
          current.dev !== state.dev ||
          current.ino !== state.ino ||
          current.uid !== effectiveUid() ||
          (current.mode & 0o777) !== 0o444 ||
          current.nlink !== 2
        )
          throw new TypeError("NATIVE_WORKSPACE_CACHE_STAGING_INVALID")
        assertDeadline(deadline)
        await unlink(candidate).catch((cause: unknown) => {
          if (!isMissing(cause)) throw cause
        })
      }
    }
  } finally {
    await directory.close().catch(() => undefined)
  }
  const settled = await lstat(target)
  if (
    settled.isSymbolicLink() ||
    !settled.isFile() ||
    settled.dev !== targetState.dev ||
    settled.ino !== targetState.ino ||
    settled.uid !== effectiveUid() ||
    (settled.mode & 0o777) !== 0o444 ||
    settled.nlink !== 1
  )
    throw new TypeError("NATIVE_WORKSPACE_CACHE_LINK_INVALID")
}

async function validateStagingDirectory(target: string, staging: string) {
  const sourcePath = cacheSourcePathForTarget(target)
  const root = projectRootFromSourcePath(sourcePath)
  const expected = join(root, STAGING_ROOT, basename(sourcePath))
  if (staging !== expected) throw new TypeError("NATIVE_WORKSPACE_CACHE_STAGING_INVALID")
  const stagingRoot = dirname(staging)
  const cache = dirname(stagingRoot)
  const goppi = dirname(cache)
  if (
    basename(stagingRoot) !== "workspaces-v2-staging" ||
    basename(cache) !== "cache" ||
    basename(goppi) !== ".goppi" ||
    dirname(goppi) !== root
  )
    throw new TypeError("NATIVE_WORKSPACE_CACHE_STAGING_INVALID")
  for (const directory of [goppi, cache, stagingRoot, staging])
    await validateDirectory(directory, 0o700)
}

function cacheSourcePathForTarget(path: string) {
  let current = dirname(path)
  while (basename(dirname(current)) !== "workspaces-v2" && dirname(current) !== current)
    current = dirname(current)
  if (basename(dirname(current)) !== "workspaces-v2")
    throw new TypeError("NATIVE_WORKSPACE_CACHE_PATH_INVALID")
  return current
}

async function validateExistingCacheFile(target: string, expected: string): Promise<boolean> {
  try {
    return (await readStableUtf8File(target, 0o444)) === expected
  } catch (cause) {
    if (isMissing(cause)) return false
    if (cause instanceof TypeError)
      throw new TypeError("NATIVE_WORKSPACE_CACHE_FILE_CONFLICT", { cause })
    throw cause
  }
}

async function validateCacheClosure(
  sourcePath: string,
  graph: NativeWorkspaceGraphV2,
  blobs: ReadonlyMap<string, string>,
  deadline: number,
) {
  assertDeadline(deadline)
  await validateCacheParents(sourcePath)
  const validated = await validateNativeSnapshotTree(sourcePath, graph.source_digest)
  assertDeadline(deadline)
  if (
    canonicalJson(validated.manifest.manifest) !== canonicalJson(graph.manifest) ||
    validated.manifest.harness_version !== graph.harness_version ||
    canonicalJson(validated.files) !==
      canonicalJson(
        graph.files.map((file) => ({
          path: file.path,
          digest: file.snapshot_file_digest,
          bytes: file.bytes,
        })),
      )
  )
    throw new TypeError("NATIVE_WORKSPACE_CACHE_TREE_MISMATCH")
  for (const file of graph.files) {
    assertDeadline(deadline)
    const content = await readStableUtf8File(join(sourcePath, ...file.path.split("/")), 0o444)
    if (
      content !== blobs.get(file.raw_blob_sha256) ||
      rawDigest(content) !== file.raw_blob_sha256 ||
      Buffer.byteLength(content, "utf8") !== file.bytes
    )
      throw new TypeError("NATIVE_WORKSPACE_CACHE_BLOB_MISMATCH")
  }
  return validated
}

async function validateCacheParents(sourcePath: string) {
  const workspaces = dirname(sourcePath)
  const cache = dirname(workspaces)
  const goppi = dirname(cache)
  const root = dirname(goppi)
  if (
    basename(workspaces) !== "workspaces-v2" ||
    basename(cache) !== "cache" ||
    basename(goppi) !== ".goppi" ||
    relative(root, sourcePath).split(sep).join("/") !==
      `.goppi/cache/workspaces-v2/${basename(sourcePath)}`
  )
    throw new TypeError("NATIVE_WORKSPACE_CACHE_PATH_INVALID")
  await validateDirectory(goppi, 0o700)
  await validateDirectory(cache, 0o700)
  await validateDirectory(workspaces, 0o700)
  await validateDirectory(sourcePath, 0o755)
}

async function validateDirectory(path: string, mode: number) {
  const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    const opened = await handle.stat()
    const current = await lstat(path)
    if (
      !opened.isDirectory() ||
      current.isSymbolicLink() ||
      opened.dev !== current.dev ||
      opened.ino !== current.ino ||
      opened.uid !== effectiveUid() ||
      (opened.mode & 0o777) !== mode ||
      (await realpath(path)) !== path
    )
      throw new TypeError("NATIVE_WORKSPACE_CACHE_DIRECTORY_INVALID")
  } finally {
    await handle.close()
  }
}

async function syncCacheTree(root: string, deadline: number): Promise<void> {
  const directory = await opendir(root)
  try {
    for await (const entry of directory) {
      assertDeadline(deadline)
      if (entry.isDirectory()) await syncCacheTree(join(root, entry.name), deadline)
      else if (!entry.isFile()) throw new TypeError("NATIVE_WORKSPACE_CACHE_ENTRY_INVALID")
    }
  } finally {
    await directory.close().catch(() => undefined)
  }
  await syncDirectory(root)
}

function createIntent(
  graph: NativeWorkspaceGraphV2,
  binding: NativeWorkspaceMaterializationBindingV2,
  relativeCachePath: string,
) {
  const payload = intentPayloadSchema.parse({
    schema: "goppi.native_workspace_cache_intent.v2",
    source_digest: graph.source_digest,
    graph_digest: graph.graph_digest,
    materialization_binding_digest: binding.content_digest,
    data_identity_digest: binding.data_identity_digest,
    cache_path: relativeCachePath,
  })
  return intentSchema.parse({ ...payload, content_digest: intentDigest(payload) })
}

function assertCompletion(
  completion: z.infer<typeof completionSchema>,
  intent: z.infer<typeof intentSchema>,
) {
  if (
    completion.intent_digest !== intent.content_digest ||
    completion.source_digest !== intent.source_digest ||
    completion.graph_digest !== intent.graph_digest ||
    completion.materialization_binding_digest !== intent.materialization_binding_digest ||
    completion.data_identity_digest !== intent.data_identity_digest ||
    completion.cache_path !== intent.cache_path
  )
    throw new TypeError("NATIVE_WORKSPACE_CACHE_COMPLETION_INVALID")
}

async function readOptionalControl<T>(root: string, path: string, schema: z.ZodType<T>) {
  try {
    return schema.parse(
      JSON.parse(await readProjectFile(root, path, { maxBytes: CONTROL_MAX_BYTES })),
    )
  } catch (cause) {
    if (isMissing(cause)) return undefined
    throw cause
  }
}

function validateBlobs(
  binding: NativeWorkspaceMaterializationBindingV2,
  blobs: ReadonlyMap<string, string>,
) {
  if (blobs.size !== binding.objects.length)
    throw new TypeError("NATIVE_WORKSPACE_CACHE_BLOB_MISMATCH")
  for (const object of binding.objects) {
    const content = blobs.get(object.raw_blob_sha256)
    if (
      content === undefined ||
      rawDigest(content) !== object.raw_blob_sha256 ||
      Buffer.byteLength(content, "utf8") !== object.bytes
    )
      throw new TypeError("NATIVE_WORKSPACE_CACHE_BLOB_MISMATCH")
  }
}

function equalBlobs(left: ReadonlyMap<string, string>, right: ReadonlyMap<string, string>) {
  return (
    left.size === right.size &&
    [...left].every(([digest, content]) => right.get(digest) === content)
  )
}

function cachePath(sourceDigest: string) {
  return `${CACHE_ROOT}/${DigestSchema.parse(sourceDigest).slice(7)}`
}

function intentPath(sourceDigest: string) {
  return `${CONTROL_ROOT}/${DigestSchema.parse(sourceDigest).slice(7)}/intent.json`
}

function completionPath(sourceDigest: string) {
  return `${CONTROL_ROOT}/${DigestSchema.parse(sourceDigest).slice(7)}/completion.json`
}

function projectStageDirectory(sourcePath: string, sourceDigest: string) {
  return join(projectRootFromSourcePath(sourcePath), STAGING_ROOT, sourceDigest.slice(7))
}

function projectRootFromSourcePath(sourcePath: string) {
  return dirname(dirname(dirname(dirname(sourcePath))))
}

function intentDigest(payload: z.infer<typeof intentPayloadSchema>) {
  return calculateLengthPrefixedSha256([INTENT_DOMAIN, canonicalJson(payload)])
}

function completionDigest(payload: z.infer<typeof completionPayloadSchema>) {
  return calculateLengthPrefixedSha256([COMPLETION_DOMAIN, canonicalJson(payload)])
}

function rawDigest(content: string) {
  return `sha256:${createHash("sha256").update(content, "utf8").digest("hex")}`
}

async function exists(path: string) {
  try {
    await lstat(path)
    return true
  } catch (cause) {
    if (isMissing(cause)) return false
    throw cause
  }
}

function assertDeadline(deadline: number) {
  if (performance.now() > deadline) throw new TypeError("NATIVE_WORKSPACE_OPERATION_LIMIT_EXCEEDED")
}

function effectiveUid() {
  return process.geteuid?.() ?? process.getuid?.() ?? -1
}
