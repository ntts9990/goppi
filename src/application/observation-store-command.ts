import { mkdir, realpath } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { DigestSchema } from "../contracts/common.js"
import type { ApplicationCommandRequest } from "./command-contracts.js"
import { ApplicationError } from "./errors.js"
import {
  createObservationRetentionPin,
  recordObservationRetentionTombstone,
} from "./observations/retention.js"
import {
  createObservationStoreArchive,
  inspectRestoredObservationStore,
  restoreObservationStoreArchiveReadOnly,
} from "./observations/store-archive.js"
import { parseRequiredOptions } from "./required-options.js"

export function isObservationStoreCommand(args: readonly string[]): boolean {
  return ["archive-store", "restore-store", "show-store", "pin-observation", "expire-pin"].includes(
    args[0] ?? "",
  )
}

export async function executeObservationStoreCommand(request: ApplicationCommandRequest) {
  const [action, ...raw] = request.args
  if (action === "archive-store") {
    if (raw.filter((arg) => arg === "--writers-quiesced").length !== 1) throw usage()
    const options = parseRequiredOptions(
      raw.filter((arg) => arg !== "--writers-quiesced"),
      ["--output"],
      "run",
    )
    const output = options.get("--output")
    if (output === undefined || !isAbsolute(output)) throw usage()
    const requested = resolve(output)
    const source = await realpath(request.system.cwd)
    const target = join(await realpath(dirname(requested)), basename(requested))
    const contains = (a: string, b: string) => {
      const path = relative(a, b)
      return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path))
    }
    if (contains(source, target) || contains(target, source)) throw usage()
    await mkdir(target, { mode: 0o700 })
    const archive = await createObservationStoreArchive({
      sourceProjectRoot: source,
      archiveProjectRoot: target,
      writersQuiesced: true,
    })
    return { ...archive, archive_root: target }
  }
  if (action === "restore-store") {
    const options = parseRequiredOptions(raw, ["--archive-root", "--archive"], "run")
    const source = options.get("--archive-root")
    if (source === undefined || !isAbsolute(source)) throw usage()
    return restoreObservationStoreArchiveReadOnly(
      source,
      request.system.cwd,
      digest(options.get("--archive")),
    )
  }
  if (action === "show-store") {
    const options = parseRequiredOptions(raw, ["--archive"], "run")
    return inspectRestoredObservationStore(request.system.cwd, digest(options.get("--archive")))
  }
  if (action === "pin-observation") {
    const options = parseRequiredOptions(raw, ["--observation", "--purpose"], "run")
    const purpose = options.get("--purpose")
    if (purpose !== "audit" && purpose !== "review" && purpose !== "backup") throw usage()
    return createObservationRetentionPin({
      projectRoot: request.system.cwd,
      observationIds: [digest(options.get("--observation"))],
      purpose,
    })
  }
  if (action === "expire-pin") {
    const options = parseRequiredOptions(raw, ["--pin", "--reason"], "run")
    const reason = options.get("--reason")
    if (reason !== "retention_period_ended" && reason !== "operator_request") throw usage()
    return recordObservationRetentionTombstone({
      projectRoot: request.system.cwd,
      pinDigest: digest(options.get("--pin")),
      reason,
    })
  }
  throw usage()
}
function digest(value: unknown) {
  const parsed = DigestSchema.safeParse(value)
  if (!parsed.success) throw usage()
  return parsed.data
}
function usage() {
  return new ApplicationError("CLI_USAGE_INVALID", { command: "run" })
}
