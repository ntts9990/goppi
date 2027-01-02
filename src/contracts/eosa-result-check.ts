import { z } from "zod"

import { hasDuplicateJsonKey } from "./strict-json-text.js"

/**
 * Everything Goppi knows about eosa's command line is in this file: the arguments, the exit codes
 * and the forms of the answers. They follow the agreement for eosa 0.0.7, which can still change
 * before the release.
 */
const COMMAND = "check-result"
const ANSWER_SCHEMA = "eosa.result_check.v1"
const FILE_FIELD = "files/"
const RESULT_FILE = "paired/result.json"

export const EOSA_VERSION_ARGUMENTS = ["--version"] as const
export const EOSA_CAPABILITIES_ARGUMENTS = [
  "capabilities",
  "--schema-version",
  "v2",
  "--json",
] as const

export function eosaCheckArguments(
  exchangeDirectory: string,
  manifestSha256: string,
): readonly string[] {
  return [
    COMMAND,
    "--exchange",
    exchangeDirectory,
    "--expected-manifest-sha256",
    manifestSha256,
    "--json",
  ]
}

/** eosa ends with 0 when it finished a check, whatever it found, and with 2 when it could not. */
export const EOSA_FINISHED_EXIT_CODE = 0
export const EOSA_REFUSED_EXIT_CODE = 2

const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/u)
const name = z.string().regex(/^[a-z][a-z0-9_]{0,127}$/u)
const version = z.string().regex(/^\d{1,9}\.\d{1,9}\.\d{1,9}[0-9a-z.+-]{0,64}$/u)

const calculation = { result: name, reason: name, stage: name }

/** `files/<path>` for the bytes of a file, or the name of a calculated field. */
const differenceSchema = z.strictObject({
  field: z.string().min(1),
  recorded: z.unknown(),
  calculated: z.unknown(),
})

const answerFields = z.strictObject({
  schema: z.literal(ANSWER_SCHEMA),
  checker: z.strictObject({ name: z.literal("eosa"), version }),
  status: z.enum(["passed", "failed"]),
  /** `record_...`: the record is not complete or not the same. `result_...`: a calculation differs. */
  reasons: z.array(z.string().regex(/^(?:record|result)_[a-z0-9_]{1,120}$/u)),
  differences: z.array(differenceSchema),
  /** What the record says, or null if eosa could not read it. */
  goppi: z.strictObject({ version, ...calculation }).nullable(),
  /** What eosa calculated, or null if it did not get that far. */
  recomputed: z.strictObject({ ...calculation, notices: z.array(name) }).nullable(),
  conclusion: z.enum(["human_review_required", "rejected"]),
  conclusion_reason: z
    .enum(["check_failed", "result_not_accepted", "required_condition_not_met"])
    .nullable(),
  /**
   * `different`: the manifest is not the one that Goppi named, so the record changed and eosa
   * read nothing else. The third value, `not_given`, means that eosa got no hash. Goppi always
   * gives one, so an answer with that value is no answer to Goppi.
   */
  manifest: z.strictObject({ sha256: sha256Hex, reference: z.enum(["matched", "different"]) }),
  /** Each file that the manifest names, with the hash in the manifest, also if the file changed. */
  files: z.array(z.strictObject({ path: z.string().min(1), sha256: sha256Hex })),
  human_review: z.literal("required"),
  merge_authorized: z.literal(false),
})

export type EosaResultCheck = Readonly<z.infer<typeof answerFields>>

const answerSchema = answerFields.refine(
  (answer) => reasonsFit(answer) && differencesFit(answer) && conclusionFits(answer),
)

// An answer that contradicts itself is no answer. Each rule below only makes it harder to pass.

function reasonsFit(answer: EosaResultCheck): boolean {
  const { reasons, goppi, recomputed } = answer
  if (answer.manifest.reference === "different")
    return (
      answer.status === "failed" &&
      reasons.length === 1 &&
      reasons[0] === "record_pin_mismatch" &&
      goppi === null &&
      recomputed === null &&
      answer.files.length === 0
    )
  if (reasons.includes("record_pin_mismatch")) return false
  if (answer.status === "failed")
    return reasons.length > 0 && (goppi !== null || reasons.some(isAboutTheRecord))
  return (
    reasons.length === 0 && answer.differences.length === 0 && goppi !== null && recomputed !== null
  )
}

const isAboutTheRecord = (reason: string) => reason.startsWith("record_")

function differencesFit(answer: EosaResultCheck): boolean {
  const { reasons, goppi, recomputed } = answer
  const rows = new Map(answer.differences.map((row) => [row.field, row]))
  if (rows.size !== answer.differences.length) return false

  const inManifest = new Map(answer.files.map(({ path, sha256 }) => [path, sha256]))
  const found = new Set<string>()
  for (const { field, recorded, calculated } of rows.values()) {
    if (JSON.stringify(recorded) === JSON.stringify(calculated)) return false
    if (!field.startsWith(FILE_FIELD)) continue
    if (recorded !== (inManifest.get(field.slice(FILE_FIELD.length)) ?? null)) return false
    if (calculated !== null && !sha256Hex.safeParse(calculated).success) return false
    // eosa calculates nothing from a record with a file that is not there or not the same.
    if (recorded !== null && recomputed !== null) return false
    found.add(
      recorded === null
        ? "record_file_unexpected"
        : calculated === null
          ? "record_file_missing"
          : "record_digest_mismatch",
    )
  }
  if ([...found].some((reason) => !reasons.includes(reason))) return false
  // `record_digest_mismatch` can also be about a hash inside a file, so it needs no row.
  for (const reason of ["record_file_missing", "record_file_unexpected"])
    if (reasons.includes(reason) && !found.has(reason)) return false
  if (rows.get(FILE_FIELD + RESULT_FILE)?.calculated === null && goppi !== null) return false

  return (["result", "reason", "stage"] as const).every((field) => {
    const row = rows.get(field)
    const recorded = goppi?.[field] ?? null
    const calculated = recomputed?.[field] ?? null
    if (row !== undefined)
      return (
        row.recorded === recorded &&
        row.calculated === calculated &&
        reasons.some((reason) => !isAboutTheRecord(reason))
      )
    return recorded === null || calculated === null || recorded === calculated
  })
}

function conclusionFits(answer: EosaResultCheck): boolean {
  const rejected = answer.conclusion === "rejected"
  if (answer.status === "failed") return rejected && answer.conclusion_reason === "check_failed"
  const result = answer.recomputed?.result
  if (result !== "better" && result !== "not_worse")
    return rejected && answer.conclusion_reason === "result_not_accepted"
  return answer.conclusion_reason === (rejected ? "required_condition_not_met" : null)
}

/** The answer, or null for any text that is not exactly one answer of the known form. */
export function parseEosaResultCheck(text: string): EosaResultCheck | null {
  const parsed = answerSchema.safeParse(parseJson(text))
  return parsed.success ? parsed.data : null
}

/**
 * The version that `eosa --version` prints, or null. From 0.0.7 on, the line also names the installed
 * code: `eosa 0.0.7 (code 2a3984060cf0)`, or `(code unknown)`. That is no part of the version.
 */
export function parseEosaVersion(text: string): string | null {
  const printed = /^eosa (\S+)(?: \(code (?:[0-9a-f]{12}|unknown)\))?\r?\n?$/u.exec(text)?.[1]
  return version.safeParse(printed).data ?? null
}

/** The two applications work together when the first two numbers of their versions are the same. */
export function eosaVersionFits(eosaVersion: string, goppiVersion: string): boolean {
  const release = (value: string) => value.split(".").slice(0, 2).join(".")
  return release(eosaVersion) === release(goppiVersion)
}

const capabilitiesSchema = z.object({
  schema: z.literal("capabilities.v2"),
  commands: z.array(
    z.object({
      command: z.string(),
      profiles: z.array(
        z.object({
          input_schemas: z.array(z.string()),
          output_schemas: z.array(z.string()),
        }),
      ),
    }),
  ),
})

/**
 * Whether this eosa can check this format of an exchange (the `schema` of its manifest) and gives
 * the answer Goppi reads, or null when the text is no list of capabilities. The name of a profile is
 * for people and decides nothing.
 */
export function eosaChecksFormat(text: string, exchangeFormat: string): boolean | null {
  const parsed = capabilitiesSchema.safeParse(parseJson(text))
  if (!parsed.success) return null
  return parsed.data.commands.some(
    ({ command, profiles }) =>
      command === COMMAND &&
      profiles.some(
        (profile) =>
          profile.input_schemas.includes(exchangeFormat) &&
          profile.output_schemas.includes(ANSWER_SCHEMA),
      ),
  )
}

/** The reasons of a refusal that Goppi explains itself. It shows each other reason as it is. */
export const EOSA_VERSION_NOT_READ = "VERSION_NOT_READ"
export const EOSA_RECORD_HAS_NO_RESULT = "RECORD_HAS_NO_RESULT"

const refusalSchema = z.object({
  schema: z.literal("evidence_error.v2"),
  reason: z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/u),
})

/** The reason in eosa's error, the last line on stderr, or null. Python can write warnings before. */
export function parseEosaRefusalReason(text: string): string | null {
  return (
    refusalSchema.safeParse(parseJson(text.trimEnd().split("\n").at(-1) ?? "")).data?.reason ?? null
  )
}

/** One JSON text with no key written twice, or undefined, which no schema here accepts. */
function parseJson(text: string): unknown {
  try {
    const value: unknown = JSON.parse(text)
    return hasDuplicateJsonKey(text) ? undefined : value
  } catch {
    return undefined
  }
}
