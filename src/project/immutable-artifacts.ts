import { basename, dirname, posix } from "node:path"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import {
  ensureIgnoreFile,
  ensurePrivateProjectDirectory,
  projectFileContentEquals,
  resolveProjectArtifactPath,
} from "./artifacts.js"
import { RelativeProjectPathSchema } from "./contracts.js"
import { ProjectError } from "./errors.js"
import {
  isMissing,
  type ParentDirectoryPolicy,
  publishPrivateFileNoReplace,
  syncDirectory,
  verifyPrivateDirectory,
} from "./private-filesystem.js"

type ImmutableParentOptions = Readonly<{
  parent?: ParentDirectoryPolicy
  /** Synchronous cancellation gate immediately before the immutable target link is created. */
  beforeCommit?: () => void
}>

export async function writeImmutableProjectJson(
  root: string,
  input: unknown,
  value: unknown,
  options: ImmutableParentOptions = {},
): Promise<"created" | "existing"> {
  return writeImmutableProjectText(root, input, `${canonicalJson(value)}\n`, options)
}

export async function writeImmutableProjectText(
  root: string,
  input: unknown,
  content: string,
  options: ImmutableParentOptions = {},
): Promise<"created" | "existing"> {
  const projectRelative = parseRelativeProjectPath(input)
  validateText(content)
  let beforeCommitFailed = false
  let beforeCommitFailure: unknown
  try {
    if (options.parent !== "require_existing")
      await ensurePrivateProjectDirectory(root, dirname(projectRelative).replaceAll("\\", "/"))
    const target = await resolveProjectArtifactPath(root, projectRelative)
    const parent = dirname(target)
    const before =
      options.parent === "require_existing"
        ? await verifyPrivateDirectory(parent, basename(parent))
        : undefined
    if (before !== undefined) await ensureIgnoreFile(root, projectRelative)
    const state = await publishPrivateFileNoReplace({
      target,
      artifact: basename(projectRelative),
      content,
      ...(options.beforeCommit === undefined
        ? {}
        : {
            beforeTargetLink: () => {
              try {
                options.beforeCommit?.()
              } catch (cause) {
                beforeCommitFailed = true
                beforeCommitFailure = cause
                throw cause
              }
            },
          }),
    })
    if (before !== undefined) {
      const after = await verifyPrivateDirectory(parent, basename(parent))
      if (before.dev !== after.dev || before.ino !== after.ino)
        throw new ProjectError("PATH_INVALID", { artifact: basename(parent) })
    }
    if (
      state === "existing" &&
      (await inspectCompatibility(root, projectRelative, content)) !== "identical"
    )
      throw new ProjectError("IMMUTABLE_CONFLICT", { artifact: basename(projectRelative) })
    await syncDirectory(dirname(target))
    return state
  } catch (cause) {
    if (beforeCommitFailed && cause === beforeCommitFailure) throw cause
    if (cause instanceof ProjectError) throw cause
    throw new ProjectError(
      "ATOMIC_WRITE_FAILED",
      { artifact: basename(projectRelative) },
      { cause },
    )
  }
}

/** Preflight cannot exclude a competing writer after the check. */
export async function preflightImmutableProjectJson(
  root: string,
  input: unknown,
  value: unknown,
): Promise<void> {
  await preflightImmutableProjectText(root, input, `${canonicalJson(value)}\n`)
}

export async function preflightImmutableProjectText(
  root: string,
  input: unknown,
  content: string,
): Promise<void> {
  const projectRelative = parseRelativeProjectPath(input)
  validateText(content)
  if ((await inspectCompatibility(root, projectRelative, content)) === "conflict") {
    throw new ProjectError("IMMUTABLE_CONFLICT", { artifact: basename(projectRelative) })
  }
}

/**
 * Preflight, then publish in caller order. A race or interruption may leave a
 * valid prefix; retry the complete original input to finish. This is not a transaction.
 */
export async function writeImmutableProjectBatch(
  root: string,
  input: readonly Readonly<{ path: unknown; content: string }>[],
): Promise<void> {
  const paths = new Set<string>()
  const entries = input.map((entry) => {
    const path = parseRelativeProjectPath(entry.path)
    const content = entry.content
    validateText(content)
    if (paths.has(path)) throw new ProjectError("PATH_INVALID", { artifact: "duplicate_target" })
    paths.add(path)
    return { path, content }
  })
  for (const { path, content } of entries) await preflightImmutableProjectText(root, path, content)
  for (const { path, content } of entries) await writeImmutableProjectText(root, path, content)
}

async function inspectCompatibility(
  root: string,
  projectRelative: string,
  content: string,
): Promise<"absent" | "identical" | "conflict"> {
  try {
    return (await projectFileContentEquals(root, projectRelative, Buffer.from(content, "utf8")))
      ? "identical"
      : "conflict"
  } catch (cause) {
    if (isMissing(cause)) return "absent"
    if (cause instanceof ProjectError) throw cause
    throw new ProjectError("IMMUTABLE_CONFLICT", { artifact: basename(projectRelative) }, { cause })
  }
}

function validateText(content: string): void {
  if (typeof content !== "string" || !content.isWellFormed()) {
    throw new ProjectError("PATH_INVALID", { artifact: "invalid_utf8_text" })
  }
}

function parseRelativeProjectPath(input: unknown): string {
  const parsed = RelativeProjectPathSchema.safeParse(input)
  if (!parsed.success || !parsed.data.isWellFormed() || parsed.data.includes("\0")) {
    throw new ProjectError("PATH_INVALID", { artifact: "project_artifact" })
  }
  return posix.normalize(parsed.data)
}
