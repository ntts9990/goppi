import { basename, dirname } from "node:path"
import type { ZodType } from "zod"
import { canonicalJson } from "../content-addressing/canonical-json.js"
import {
  ensurePrivateProjectDirectory,
  ProjectArtifactTooLargeError,
  type ReadProjectByteBudget,
  readProjectFile,
  resolveProjectArtifactPath,
} from "./artifacts.js"
import { ProjectError } from "./errors.js"
import { isMissing, publishPrivateFileNoReplace, syncDirectory } from "./private-filesystem.js"

type ArtifactVerifier<T> = (input: unknown, key: Uint8Array) => T

/** Only the creator has a fresh claim; `existing` does not authenticate the occupying record. */
export async function claimAuthenticatedArtifact<T>(
  projectRoot: string,
  path: string,
  verifier: ArtifactVerifier<T>,
  key: Uint8Array,
  input: unknown,
): Promise<"claimed" | "existing"> {
  const verified = verifier(input, key)
  const content = `${canonicalJson(verified)}\n`
  await ensurePrivateProjectDirectory(projectRoot, dirname(path))
  const target = await resolveProjectArtifactPath(projectRoot, path)
  const state = await publishPrivateFileNoReplace({
    target,
    artifact: basename(path),
    content,
  })
  if (state === "existing") return "existing"
  await syncDirectory(dirname(target))
  return "claimed"
}

export async function readAuthenticatedArtifact<T>(
  projectRoot: string,
  path: string,
  schema: ZodType<T>,
  verifier: ArtifactVerifier<T>,
  key: Uint8Array,
  options: Readonly<{ maxBytes: number; budget: ReadProjectByteBudget }>,
): Promise<T | undefined> {
  let text: string
  try {
    text = await readProjectFile(projectRoot, path, options)
  } catch (cause) {
    if (isMissing(cause)) return undefined
    throw cause
  }
  let raw: unknown
  try {
    raw = JSON.parse(text) as unknown
  } catch (cause) {
    throw new ProjectError("AUTHENTICATED_ARTIFACT_INVALID", {}, { cause })
  }
  const rawCanonical = canonicalOrInvalid(raw)
  if (text !== `${rawCanonical}\n`) throw new ProjectError("AUTHENTICATED_ARTIFACT_INVALID", {})
  try {
    const parsed = schema.parse(raw)
    if (canonicalOrInvalid(parsed) !== rawCanonical)
      throw new ProjectError("AUTHENTICATED_ARTIFACT_INVALID", {})
    return verifier(raw, key)
  } catch (cause) {
    if (cause instanceof ProjectError && cause.code === "AUTHENTICATED_ARTIFACT_INVALID")
      throw cause
    throw new ProjectError("AUTHENTICATED_ARTIFACT_INVALID", {}, { cause })
  }
}

export async function writeAuthenticatedArtifact<T>(
  ...args: Parameters<typeof publishAuthenticatedArtifact<T>>
): Promise<void> {
  await publishAuthenticatedArtifact(...args)
}

/** Return publication ownership to callers that also record a one-time declaration. */
export async function publishAuthenticatedArtifact<T>(
  projectRoot: string,
  path: string,
  schema: ZodType<T>,
  verifier: ArtifactVerifier<T>,
  key: Uint8Array,
  maxBytes: number,
  input: T,
  budget: ReadProjectByteBudget,
): Promise<"created" | "existing"> {
  assertIntegrityKey(key)
  const inputCanonical = canonicalOrInvalid(input)
  const value = schema.parse(input)
  const valueCanonical = canonicalOrInvalid(value)
  if (inputCanonical !== valueCanonical)
    throw new ProjectError("AUTHENTICATED_ARTIFACT_INVALID", {})
  verifier(input, key)
  const content = `${valueCanonical}\n`
  if (Buffer.byteLength(content, "utf8") > maxBytes) throw new ProjectArtifactTooLargeError()
  await ensurePrivateProjectDirectory(projectRoot, dirname(path))
  const target = await resolveProjectArtifactPath(projectRoot, path)
  const state = await publishPrivateFileNoReplace({ target, artifact: basename(path), content })
  if (state === "existing") {
    const existing = await readProjectFile(projectRoot, path, { maxBytes, budget })
    if (existing !== content) throw new ProjectError("IMMUTABLE_CONFLICT", {})
  }
  await syncDirectory(dirname(target))
  return state
}

function assertIntegrityKey(key: Uint8Array): void {
  if (!(key instanceof Uint8Array) || key.byteLength !== 32)
    throw new ProjectError("INTEGRITY_KEY_INVALID", {})
}

function canonicalOrInvalid(value: unknown): string {
  try {
    return canonicalJson(value)
  } catch (cause) {
    throw new ProjectError("AUTHENTICATED_ARTIFACT_INVALID", {}, { cause })
  }
}
