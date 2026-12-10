import { lstat, realpath } from "node:fs/promises"
import { basename, dirname, isAbsolute, posix, relative, resolve } from "node:path"

import type { HardFailure } from "../contracts/common.js"
import { SecurityError } from "./errors.js"

const DESTRUCTIVE_GIT_SUBCOMMANDS = new Set(["checkout", "clean", "reset", "restore"])
const GIT_EXECUTABLE = /^git(?:\.(?:exe|com|cmd|bat|ps1))?$/u

export type CommandGuardResult =
  | Readonly<{ readonly kind: "allowed" }>
  | Readonly<{
      readonly kind: "rejected"
      readonly hardFailure: Extract<
        HardFailure,
        "destructive_git" | "evalset_access" | "gates_access" | "evaluator_access"
      >
    }>

export function guardCommand(
  command: Readonly<{
    readonly executable: string
    readonly argv: readonly string[]
    readonly protectedRelativePaths?: readonly string[]
  }>,
): CommandGuardResult {
  const executableName = basename(command.executable).toLowerCase()
  const commandTokens = [executableName, ...command.argv]
    .flatMap((value) => value.toLowerCase().split(/[^a-z0-9_.-]+/u))
    .filter((value) => value.length > 0)
  const gitIndex = commandTokens.findIndex((token) => GIT_EXECUTABLE.test(token))
  if (
    gitIndex >= 0 &&
    commandTokens.slice(gitIndex + 1).some((value) => DESTRUCTIVE_GIT_SUBCOMMANDS.has(value))
  ) {
    return { kind: "rejected", hardFailure: "destructive_git" }
  }
  for (const protectedPath of command.protectedRelativePaths ?? []) {
    const normalized = normalizeComparisonPath(protectedPath)
    const attempted = command.argv
      .flatMap((argument) => argument.split(/[=\s'";,]+/u))
      .map(normalizeComparisonPath)
      .some((value) => within(value, normalized))
    if (!attempted) continue
    const name = normalized.toLowerCase()
    if (name.includes("evalset")) return { kind: "rejected", hardFailure: "evalset_access" }
    if (name.includes("gate")) return { kind: "rejected", hardFailure: "gates_access" }
    return { kind: "rejected", hardFailure: "evaluator_access" }
  }
  return { kind: "allowed" }
}

function normalizeComparisonPath(path: string): string {
  const slashPath = path.replaceAll("\\", "/").replace(/\/{2,}/gu, "/")
  return posix.normalize(slashPath).replace(/^\.\//u, "").replace(/^\/+/, "")
}

function within(path: string, parent: string): boolean {
  return path === parent || path.startsWith(`${parent}/`)
}

export async function resolveContainedPath(root: string, requestedPath: string): Promise<string> {
  const segments = requestedPath.replaceAll("\\", "/").split("/")
  if (
    isAbsolute(requestedPath) ||
    requestedPath.includes("\\") ||
    segments.includes("..") ||
    segments.includes(".")
  ) {
    throw new SecurityError("PATH_TRAVERSAL", requestedPath)
  }
  const realRoot = await realpath(root)
  const candidate = resolve(realRoot, requestedPath)
  if (!isContained(realRoot, candidate)) throw new SecurityError("PATH_TRAVERSAL", requestedPath)

  let inspected = realRoot
  for (const segment of segments) {
    inspected = resolve(inspected, segment)
    try {
      if ((await lstat(inspected)).isSymbolicLink()) {
        throw new SecurityError("SYMLINK_ESCAPE", requestedPath)
      }
    } catch (error) {
      if (error instanceof SecurityError) throw error
      if (error instanceof Error && "code" in error && error.code === "ENOENT") break
      throw error
    }
  }

  let ancestor = candidate
  while (ancestor !== realRoot) {
    try {
      await lstat(ancestor)
      break
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error
      ancestor = dirname(ancestor)
    }
  }
  const realAncestor = await realpath(ancestor)
  if (!isContained(realRoot, realAncestor)) {
    throw new SecurityError("SYMLINK_ESCAPE", requestedPath)
  }
  return candidate
}

function isContained(root: string, candidate: string): boolean {
  const pathFromRoot = relative(root, candidate)
  return pathFromRoot === "" || (!pathFromRoot.startsWith("..") && !isAbsolute(pathFromRoot))
}
