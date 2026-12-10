import { randomBytes } from "node:crypto"

import { z } from "zod"

import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../../contracts/common.js"
import {
  ensurePrivateProjectJsonTemplate,
  ProjectArtifactTooLargeError,
  ProjectReadBudgetExceededError,
  type ReadProjectByteBudget,
  type ReadProjectFileOptions,
  readObservedProjectDirectory,
  readProjectFile,
  resolveOptionalProjectDirectoryWithIdentity,
} from "../../project/artifacts.js"
import { writeImmutableProjectJson } from "../../project/immutable-artifacts.js"
import { isMissing } from "../../project/private-filesystem.js"

const KEY_PATH = ".goppi/local-integrity/key.json"
const IDENTITY_PATH = ".goppi/local-integrity/identity.json"
const REVIEWED_ASSESSMENT_WORKSHEET_NAME =
  /^offline-assessment-review-[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.json$/u
const KeySchema = z
  .object({
    schema: z.literal("goppi.local_integrity_key.v1"),
    key_hex: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict()
const IdentitySchema = z
  .object({ schema: z.literal("goppi.local_integrity_identity.v1"), key_digest: DigestSchema })
  .strict()

export const LOCAL_INTEGRITY_ERROR_CODES = [
  "LOCAL_INTEGRITY_KEY_MISSING",
  "LOCAL_INTEGRITY_KEY_MISMATCH",
  "LOCAL_INTEGRITY_IDENTITY_MISSING",
  "LOCAL_INTEGRITY_MATERIAL_INVALID",
  "LOCAL_INTEGRITY_RUN_STATE_UNAVAILABLE",
  "LOCAL_INTEGRITY_AA_STATE_UNAVAILABLE",
  "LOCAL_INTEGRITY_BASELINE_STATE_UNAVAILABLE",
  "LOCAL_INTEGRITY_SCOPE_STATE_UNAVAILABLE",
  "LOCAL_INTEGRITY_OFFLINE_ASSESSMENT_STATE_UNAVAILABLE",
  "LOCAL_INTEGRITY_CASE_INVENTORY_STATE_UNAVAILABLE",
  "LOCAL_INTEGRITY_HARNESS_ADOPTION_STATE_UNAVAILABLE",
  "LOCAL_INTEGRITY_NATIVE_STUDY_STATE_UNAVAILABLE",
] as const

export type LocalIntegrityErrorCode = (typeof LOCAL_INTEGRITY_ERROR_CODES)[number]

const RESTORE_ORIGINAL_KEY =
  "Restore the original .goppi/local-integrity/key.json for this project. Do not generate or copy a replacement key; it cannot authenticate the existing history."
const INSPECT_RUN_HISTORY =
  "Inspect or restore the original .goppi/runs/by-alias directory before creating a local integrity key; its history could not be read reliably."

export class LocalIntegrityError extends Error {
  readonly name = "LocalIntegrityError"
  readonly context?: Readonly<{ remediation: string }>

  constructor(
    readonly code: LocalIntegrityErrorCode,
    options?: ErrorOptions & Readonly<{ remediation?: string }>,
  ) {
    super(code, options?.cause === undefined ? undefined : { cause: options.cause })
    if (options?.remediation !== undefined)
      this.context = Object.freeze({ remediation: options.remediation })
  }
}

/** Local artifact integrity only. This key is neither reviewer approval nor external attestation. */
export async function loadLocalIntegrityKey(
  root: string,
  options: {
    readonly create: boolean
    readonly maxBytes?: number
    readonly budget?: ReadProjectByteBudget
  },
): Promise<Uint8Array> {
  const readOptions = {
    ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
    ...(options.budget === undefined ? {} : { budget: options.budget }),
  }
  const identity = await readOptional(root, IDENTITY_PATH, IdentitySchema, readOptions)
  let material = await readOptional(root, KEY_PATH, KeySchema, readOptions)
  if (material === undefined) {
    // Read-only callers historically fail immediately when no key exists. Do not turn a
    // diagnostic read into a potentially expensive history scan merely to improve remediation.
    if (!options.create) {
      throw new LocalIntegrityError("LOCAL_INTEGRITY_KEY_MISSING", {
        ...(identity === undefined ? {} : { remediation: RESTORE_ORIGINAL_KEY }),
      })
    }
    const existingHistory = identity !== undefined || (await hasLocalHistory(root))
    if (existingHistory)
      throw new LocalIntegrityError("LOCAL_INTEGRITY_KEY_MISSING", {
        remediation: RESTORE_ORIGINAL_KEY,
      })
    await ensurePrivateProjectJsonTemplate(root, KEY_PATH, {
      schema: "goppi.local_integrity_key.v1",
      key_hex: randomBytes(32).toString("hex"),
    })
    material = await readOptional(root, KEY_PATH, KeySchema, readOptions)
    if (material === undefined) throw new LocalIntegrityError("LOCAL_INTEGRITY_KEY_MISSING")
  }
  const digest = calculateLengthPrefixedSha256(["goppi:local-integrity-key:v1", material.key_hex])
  if (identity !== undefined && identity.key_digest !== digest)
    throw new LocalIntegrityError("LOCAL_INTEGRITY_KEY_MISMATCH", {
      remediation: RESTORE_ORIGINAL_KEY,
    })
  if (identity === undefined) {
    if (!options.create || (await hasLocalHistory(root)))
      throw new LocalIntegrityError("LOCAL_INTEGRITY_IDENTITY_MISSING")
    await writeImmutableProjectJson(root, IDENTITY_PATH, {
      schema: "goppi.local_integrity_identity.v1",
      key_digest: digest,
    })
  }
  return Uint8Array.from(Buffer.from(material.key_hex, "hex"))
}

async function hasLocalHistory(root: string): Promise<boolean> {
  try {
    const runAliases = await resolveOptionalProjectDirectoryWithIdentity(
      root,
      ".goppi/runs/by-alias",
    )
    if (runAliases !== undefined) {
      if (
        await readObservedProjectDirectory(runAliases, "by-alias", async (directoryEntries) => {
          for await (const _entry of directoryEntries) return true
          return false
        })
      )
        return true
    }
  } catch (cause) {
    throw new LocalIntegrityError("LOCAL_INTEGRITY_RUN_STATE_UNAVAILABLE", {
      cause,
      remediation: INSPECT_RUN_HISTORY,
    })
  }
  const started = performance.now()
  let entries = 0
  const namespaces = [
    { path: "aa-pairs", unavailable: "LOCAL_INTEGRITY_AA_STATE_UNAVAILABLE" },
    { path: "baseline-discoveries", unavailable: "LOCAL_INTEGRITY_BASELINE_STATE_UNAVAILABLE" },
    { path: "execution-scopes", unavailable: "LOCAL_INTEGRITY_SCOPE_STATE_UNAVAILABLE" },
    {
      path: "offline-assessments",
      unavailable: "LOCAL_INTEGRITY_OFFLINE_ASSESSMENT_STATE_UNAVAILABLE",
    },
    {
      path: "authoring",
      unavailable: "LOCAL_INTEGRITY_OFFLINE_ASSESSMENT_STATE_UNAVAILABLE",
    },
    {
      path: "case-inventory",
      unavailable: "LOCAL_INTEGRITY_CASE_INVENTORY_STATE_UNAVAILABLE",
    },
    {
      path: "harness-adoption-studies",
      unavailable: "LOCAL_INTEGRITY_HARNESS_ADOPTION_STATE_UNAVAILABLE",
    },
    {
      path: "native-study-collections",
      unavailable: "LOCAL_INTEGRITY_NATIVE_STUDY_STATE_UNAVAILABLE",
    },
  ] as const
  for (const { path: namespace, unavailable } of namespaces) {
    try {
      const directory = await resolveOptionalProjectDirectoryWithIdentity(
        root,
        `.goppi/${namespace}`,
      )
      if (directory === undefined) continue
      if (
        await readObservedProjectDirectory(directory, namespace, async (directoryEntries) => {
          for await (const entry of directoryEntries) {
            entries += 1
            if (entries > 10_000 || performance.now() - started > 5_000)
              throw new LocalIntegrityError(unavailable)
            if (
              namespace === "authoring"
                ? REVIEWED_ASSESSMENT_WORKSHEET_NAME.test(entry.name)
                : !entry.name.startsWith(".") ||
                  (namespace === "offline-assessments" && entry.name === ".admissions")
            )
              return true
          }
          if (performance.now() - started > 5_000) throw new LocalIntegrityError(unavailable)
          return false
        })
      )
        return true
    } catch (cause) {
      if (cause instanceof LocalIntegrityError) throw cause
      throw new LocalIntegrityError(unavailable, { cause })
    }
  }
  return false
}

async function readOptional<T>(
  root: string,
  path: string,
  schema: z.ZodType<T>,
  options: ReadProjectFileOptions,
): Promise<T | undefined> {
  try {
    return schema.parse(JSON.parse(await readProjectFile(root, path, options)))
  } catch (cause) {
    if (isMissing(cause)) return undefined
    if (
      cause instanceof ProjectArtifactTooLargeError ||
      cause instanceof ProjectReadBudgetExceededError
    )
      throw cause
    // Never retain invalid private key material in a Zod error's input or cause.
    throw new LocalIntegrityError("LOCAL_INTEGRITY_MATERIAL_INVALID")
  }
}
