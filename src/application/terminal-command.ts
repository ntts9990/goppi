import { mkdir, realpath } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { DigestSchema } from "../contracts/common.js"
import { LocalAliasSchema } from "../contracts/local-alias.js"
import type { ApplicationCommandRequest } from "./command-contracts.js"
import { ApplicationError } from "./errors.js"
import {
  createLegacyTerminalClosure,
  exportRestoredLegacyTerminalClosure,
  inspectRestoredLegacyTerminalClosure,
  LegacyTerminalClosureError,
  legacyTerminalClosureOutput,
  restoreLegacyTerminalClosureReadOnly,
} from "./observations/legacy-terminal-closure.js"
import { parseRequiredOptions } from "./required-options.js"

export function isTerminalCommand(args: readonly string[]) {
  return ["archive-terminal", "restore-terminal", "show-terminal", "export-terminal"].includes(
    args[0] ?? "",
  )
}

export async function executeTerminalCommand(request: ApplicationCommandRequest) {
  const [action, ...raw] = request.args
  if (action === "archive-terminal") {
    if (raw.filter((value) => value === "--writers-quiesced").length !== 1) throw usage()
    const options = parseRequiredOptions(
      raw.filter((value) => value !== "--writers-quiesced"),
      ["--run", "--output"],
      "run",
    )
    const alias = LocalAliasSchema.safeParse(options.get("--run"))
    if (!alias.success) throw usage()
    const target = await newOutput(request.system.cwd, options.get("--output"))
    const closure = await createLegacyTerminalClosure({
      sourceProjectRoot: request.system.cwd,
      archiveProjectRoot: target,
      alias: alias.data,
      writersQuiesced: true,
    })
    return legacyTerminalClosureOutput(closure, target)
  }
  if (action === "restore-terminal") {
    const options = parseRequiredOptions(raw, ["--archive-root", "--closure"], "run")
    const source = options.get("--archive-root")
    if (source === undefined || !isAbsolute(source)) throw usage()
    return restoreLegacyTerminalClosureReadOnly(source, request.system.cwd, closureId(options))
  }
  if (action === "show-terminal") {
    const options = parseRequiredOptions(raw, ["--closure"], "run")
    return inspectRestoredLegacyTerminalClosure(request.system.cwd, closureId(options))
  }
  if (action === "export-terminal") {
    const options = parseRequiredOptions(raw, ["--closure", "--output"], "run")
    const id = closureId(options)
    // Verify the imported closure before reserving another output directory.
    await inspectRestoredLegacyTerminalClosure(request.system.cwd, id)
    const target = await newOutput(request.system.cwd, options.get("--output"))
    const closure = await exportRestoredLegacyTerminalClosure(request.system.cwd, target, id)
    return legacyTerminalClosureOutput(closure, target)
  }
  throw usage()
}

export function terminalFailureCode(cause: unknown) {
  return cause instanceof LegacyTerminalClosureError ? cause.code : undefined
}

function closureId(options: ReadonlyMap<string, string>) {
  const parsed = DigestSchema.safeParse(options.get("--closure"))
  if (!parsed.success) throw usage()
  return parsed.data
}

async function newOutput(sourceRoot: string, output: string | undefined) {
  if (output === undefined || !isAbsolute(output)) throw usage()
  const requested = resolve(output)
  const parent = await realpath(dirname(requested))
  const target = join(parent, basename(requested))
  const source = await realpath(sourceRoot)
  const contained = (left: string, right: string) => {
    const path = relative(left, right)
    return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path))
  }
  if (contained(source, target) || contained(target, source)) throw usage()
  await mkdir(target, { mode: 0o700 })
  return target
}

function usage() {
  return new ApplicationError("CLI_USAGE_INVALID", { command: "run" })
}
