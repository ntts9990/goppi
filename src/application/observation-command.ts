import { mkdir, realpath } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, resolve } from "node:path"
import { DigestSchema } from "../contracts/common.js"
import { LocalAliasSchema } from "../contracts/local-alias.js"
import { CommonPairedInputError } from "../measurement/common-paired.js"
import { readProjectDataIdentity } from "../project/project-identity-store.js"
import { AnyBaselineDiscoveryResultSchema } from "./baseline-discovery/contracts.js"
import { BaselineDiscoveryError } from "./baseline-discovery/errors.js"
import { BaselineCaseExchangeError } from "./baseline-discovery/export.js"
import { exportBaselineDiscoveryV2 } from "./baseline-discovery/export-v2.js"
import { inspectBaselineDiscovery } from "./baseline-discovery/service.js"
import type { ApplicationCommandRequest } from "./command-contracts.js"
import { executeCommonPairedCommand } from "./common-paired-command.js"
import { ApplicationError } from "./errors.js"
import {
  executeObservationStoreCommand,
  isObservationStoreCommand,
} from "./observation-store-command.js"
import {
  createPortableObservationArchive,
  ObservationArchiveError,
  restorePortableObservationArchiveReadOnly,
} from "./observations/archive.js"
import {
  createIdentityBearingObservationArchive,
  IdentityObservationArchiveError,
  restoreIdentityBearingObservationArchive,
} from "./observations/identity-archive.js"
import { dryRunObservationRootsV2 } from "./observations/root-scan.js"
import { ObservationStoreError } from "./observations/store.js"
import { ObservationStoreArchiveError } from "./observations/store-archive.js"
import {
  ExternalPairedExchangeError,
  isExternalPairedExchange,
  verifyExternalPairedExchange,
} from "./offline-assessment/external-run/exchange.js"
import { ExternalStagedExchangeError } from "./offline-assessment/external-run/staged-exchange-contract.js"
import {
  isExternalStagedExchange,
  verifyExternalStagedExchange,
} from "./offline-assessment/external-run/staged-exchange-verify.js"
import type { PairedRunExportErrorDetails } from "./paired-run-export.js"
import {
  exportPairedRun,
  PairedRunExportError,
  PairedRunVerifyError,
  verifyPairedRunExchange,
} from "./paired-run-handoff.js"
import { parseRequiredOptions } from "./required-options.js"
import {
  executeTerminalCommand,
  isTerminalCommand,
  terminalFailureCode,
} from "./terminal-command.js"

export function isObservationCommand(args: readonly string[]): boolean {
  if (isTerminalCommand(args) || isObservationStoreCommand(args)) return true
  return [
    "archive",
    "restore",
    "archive-identity",
    "restore-identity",
    "storage-check",
    "export-baseline",
    "export-paired",
    "verify-paired",
    "statistics-paired",
  ].includes(args[0] ?? "")
}

/** Explicit local data operations, never an execution or approval path. */
export async function executeObservationCommand(
  request: ApplicationCommandRequest,
): Promise<unknown> {
  if (isTerminalCommand(request.args)) return executeTerminalCommand(request)
  if (isObservationStoreCommand(request.args)) return executeObservationStoreCommand(request)
  const [action, ...args] = request.args
  if (action === "storage-check") {
    if (args.length !== 0) throw usage()
    return dryRunObservationRootsV2(request.system.cwd)
  }
  if (action === "export-baseline") {
    const includeAnswers = args.includes("--include-answers")
    if (args.filter((arg) => arg === "--include-answers").length > 1) throw usage()
    const options = parseRequiredOptions(
      args.filter((arg) => arg !== "--include-answers"),
      ["--run", "--output"],
      "run",
    )
    const outputRoot = options.get("--output")
    if (outputRoot === undefined || !isAbsolute(outputRoot)) throw usage()
    return exportBaselineDiscoveryV2({
      projectRoot: request.system.cwd,
      alias: LocalAliasSchema.parse(options.get("--run")),
      outputRoot,
      includeAnswers,
    })
  }
  if (action === "export-paired") {
    // v1 is the default and can be named; v2 through v4 come only with their private salt destination.
    const formatAt = args.indexOf("--exchange-format")
    const format = formatAt === -1 ? undefined : args[formatAt + 1]
    const salted = format === "v2" || format === "v3" || format === "v4"
    const options = parseRequiredOptions(
      args,
      format === undefined
        ? ["--run", "--output"]
        : salted
          ? ["--run", "--output", "--exchange-format", "--assignment-salt-output"]
          : ["--run", "--output", "--exchange-format"],
      "run",
    )
    const outputRoot = options.get("--output")
    if (outputRoot === undefined || !isAbsolute(outputRoot)) throw usage()
    const base = {
      projectRoot: request.system.cwd,
      alias: LocalAliasSchema.parse(options.get("--run")),
      outputRoot,
    }
    if (format === undefined) return exportPairedRun(base)
    if (format === "v1") return exportPairedRun({ ...base, exchangeFormat: "v1" })
    const assignmentSaltOutput = options.get("--assignment-salt-output")
    if (!salted || assignmentSaltOutput === undefined || !isAbsolute(assignmentSaltOutput))
      throw usage()
    return exportPairedRun({ ...base, exchangeFormat: format, assignmentSaltOutput })
  }
  if (action === "verify-paired") {
    const inputRoot = parseRequiredOptions(args, ["--input"], "run").get("--input")
    if (inputRoot === undefined || !isAbsolute(inputRoot)) throw usage()
    if (await isExternalStagedExchange(inputRoot)) return verifyExternalStagedExchange(inputRoot)
    if (await isExternalPairedExchange(inputRoot)) return verifyExternalPairedExchange(inputRoot)
    return verifyPairedRunExchange({ inputRoot })
  }
  if (action === "statistics-paired") return executeCommonPairedCommand(args)
  const archiveAction = action === "archive" || action === "archive-identity"
  const flags = archiveAction ? ["--run", "--output"] : ["--archive-root", "--archive"]
  const options = parseRequiredOptions(args, flags, "run")
  if (archiveAction) {
    const alias = LocalAliasSchema.parse(options.get("--run"))
    const inspected = await inspectBaselineDiscovery({ projectRoot: request.system.cwd, alias })
    const result = AnyBaselineDiscoveryResultSchema.parse(inspected.result)
    if (result.observation_refs.length === 0) throw usage()
    if (
      action === "archive-identity" &&
      (await readProjectDataIdentity(request.system.cwd)) === undefined
    )
      throw new IdentityObservationArchiveError("IDENTITY_OBSERVATION_ARCHIVE_IDENTITY_REQUIRED")
    const output = options.get("--output")
    if (output === undefined || !isAbsolute(output)) throw usage()
    // Resolve the existing parent before creating the fresh output directory. No overwrite,
    // recursive mkdir, or cleanup of a partially published archive is performed implicitly.
    const requested = resolve(output)
    const parent = await realpath(dirname(requested))
    const target = join(parent, basename(requested))
    const source = await realpath(request.system.cwd)
    if (target === source || target.startsWith(`${source}/`)) throw usage()
    await mkdir(target, { mode: 0o700 })
    const createArchive =
      action === "archive-identity"
        ? createIdentityBearingObservationArchive
        : createPortableObservationArchive
    const archive = await createArchive(
      source,
      target,
      result.observation_refs.map((ref) => ref.observation_id),
      new Map(result.observation_refs.map((ref) => [ref.observation_id, ref.manifest_digest])),
    )
    return { ...archive, archive_root: target, scope: "selected_baseline_observations_only" }
  }
  if (action === "restore" || action === "restore-identity") {
    const archiveRoot = options.get("--archive-root")
    if (archiveRoot === undefined || !isAbsolute(archiveRoot)) throw usage()
    const restore =
      action === "restore-identity"
        ? restoreIdentityBearingObservationArchive
        : restorePortableObservationArchiveReadOnly
    return restore(archiveRoot, request.system.cwd, DigestSchema.parse(options.get("--archive")))
  }
  throw usage()
}

function usage() {
  return new ApplicationError("CLI_USAGE_INVALID", { command: "run" })
}

/** What a refusal says beside its code. It has only checked model names and fixed text. */
export function observationFailureDetails(
  cause: unknown,
): PairedRunExportErrorDetails | Readonly<{ remediation: string }> | undefined {
  if (cause instanceof CommonPairedInputError && cause.code === "COMMON_PAIRED_RESULT_UNSUPPORTED")
    return {
      remediation:
        "Goppi statistics reports v1 and v3 cannot represent agent_build or unplanned_image. Use eosa statistics-paired with support for common input v2.",
    }
  if (
    cause instanceof ExternalPairedExchangeError ||
    cause instanceof ExternalStagedExchangeError ||
    cause instanceof PairedRunVerifyError
  )
    return cause.remediation === undefined ? undefined : { remediation: cause.remediation }
  return cause instanceof PairedRunExportError ? cause.details : undefined
}

/** Only enumerated application errors cross this boundary, never filesystem/provider text. */
export function observationFailureCode(cause: unknown): string | undefined {
  if (cause instanceof ExternalStagedExchangeError) return cause.code
  if (cause instanceof ExternalPairedExchangeError) return cause.code
  const terminalCode = terminalFailureCode(cause)
  if (terminalCode !== undefined) return terminalCode
  if (
    cause instanceof BaselineDiscoveryError ||
    cause instanceof BaselineCaseExchangeError ||
    cause instanceof ObservationArchiveError ||
    cause instanceof IdentityObservationArchiveError ||
    cause instanceof ObservationStoreError ||
    cause instanceof ObservationStoreArchiveError ||
    cause instanceof PairedRunExportError ||
    cause instanceof PairedRunVerifyError ||
    cause instanceof CommonPairedInputError
  )
    return cause.code
  return undefined
}
