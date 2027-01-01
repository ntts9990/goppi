import { z } from "zod"
import { ExternalImportAliasSchema } from "../../../contracts/external-run.js"
import {
  projectFileExists,
  readObservedProjectDirectory,
  readProjectFile,
  resolveOptionalProjectDirectoryWithIdentity,
} from "../../../project/artifacts.js"
import { ProjectError } from "../../../project/errors.js"
import { writeImmutableProjectJson } from "../../../project/immutable-artifacts.js"
import { loadLocalIntegrityKey } from "../../live-execution/integrity-key.js"
import {
  nativeAaDigest,
  sealNativeAa,
  verifyNativeAa,
} from "../../local-aa/native-authentication.js"
import { ExternalRunError, type ExternalRunErrorCode } from "./errors.js"

const signedSchema = z
  .object({
    schema: z.literal("goppi.external_stored_record.v1"),
    value: z.json(),
    content_digest: z.string(),
    authentication_tag: z.string(),
  })
  .strict()

export type JournalSlot = {
  case_id: string
  arm: "baseline" | "candidate"
  repeat: number
  stage?: "same_batch" | "held_in" | "held_out"
}
export type JournalEvent = {
  sequence: number
  previous_digest: string
  kind: string
  slot?: JournalSlot
  value: Record<string, unknown>
}

export const EXTERNAL_SPEC_MAX_BYTES = 8_388_608
/**
 * Every record Goppi writes stays readable: the largest spec, or one attachment, whose text and
 * extracted fields take at most four times its size once escaped, plus the record's own fields.
 */
const MAX_RECORD_BYTES = EXTERNAL_SPEC_MAX_BYTES + 65_536

export const externalBase = (alias: string) =>
  `.goppi/external/${ExternalImportAliasSchema.parse(alias)}`
const eventPath = (alias: string, sequence: number) =>
  `${externalBase(alias)}/events/${String(sequence).padStart(6, "0")}.json`

export function sealExternalRecord(value: unknown, key: Uint8Array) {
  return sealNativeAa(
    signedSchema,
    "external-record",
    { schema: "goppi.external_stored_record.v1", value },
    key,
  )
}

export async function readExternalRecord(root: string, path: string, key: Uint8Array) {
  try {
    const raw = JSON.parse(await readProjectFile(root, path, { maxBytes: MAX_RECORD_BYTES }))
    const record = verifyNativeAa(signedSchema, "external-record", raw, key)
    if (
      record.content_digest !==
      nativeAaDigest("external-record", { schema: record.schema, value: record.value })
    )
      throw new ExternalRunError("EXTERNAL_RECORD_INVALID")
    return record
  } catch (cause) {
    if (cause instanceof ExternalRunError) throw cause
    throw new ExternalRunError("EXTERNAL_RECORD_INVALID")
  }
}

export async function readExternalJournal(root: string, alias: string, maxEvents = 500) {
  if (
    !ExternalImportAliasSchema.safeParse(alias).success ||
    !(await projectFileExists(root, `${externalBase(alias)}/declaration.json`))
  )
    throw new ExternalRunError("EXTERNAL_IMPORT_NOT_FOUND")
  const key = await loadLocalIntegrityKey(root, { create: false })
  const declaration = await readExternalRecord(root, `${externalBase(alias)}/declaration.json`, key)
  const events: JournalEvent[] = []
  let previous = declaration.content_digest
  const observed = await resolveOptionalProjectDirectoryWithIdentity(
    root,
    `${externalBase(alias)}/events`,
  )
  const names =
    observed === undefined
      ? []
      : await readObservedProjectDirectory(observed, "external-events", async (entries) => {
          const names: string[] = []
          let temporary = false
          for await (const entry of entries) {
            // A stopped write leaves a name of this form (project/private-filesystem.ts).
            if (entry.isFile() && /^\..+\.tmp$/u.test(entry.name)) {
              temporary = true
              continue
            }
            if (!entry.isFile() || !/^\d{6}\.json$/u.test(entry.name))
              throw new ExternalRunError("EXTERNAL_JOURNAL_INVALID")
            names.push(entry.name)
          }
          if (temporary) throw new ExternalRunError("EXTERNAL_JOURNAL_TEMPORARY_FILE")
          return names.sort()
        })
  if (names.length > maxEvents) throw new ExternalRunError("EXTERNAL_JOURNAL_LIMIT")
  for (const [index, name] of names.entries()) {
    const sequence = index + 1
    if (name !== `${String(sequence).padStart(6, "0")}.json`)
      throw new ExternalRunError("EXTERNAL_JOURNAL_INVALID")
    const record = await readExternalRecord(root, eventPath(alias, sequence), key)
    const event = record.value as JournalEvent
    if (
      event.sequence !== sequence ||
      event.previous_digest !== previous ||
      typeof event.kind !== "string"
    )
      throw new ExternalRunError("EXTERNAL_JOURNAL_INVALID")
    events.push(event)
    previous = record.content_digest
  }
  return { declaration, events, key, previous, specDigest: declaration.content_digest }
}

/** Two commands that read the same journal end write the same next event; only one of them lands. */
export function refuseConflict(code: ExternalRunErrorCode) {
  return (cause: unknown): never => {
    if (cause instanceof ProjectError && cause.code === "IMMUTABLE_CONFLICT")
      throw new ExternalRunError(code)
    throw cause
  }
}

export async function appendExternalEvent(
  root: string,
  alias: string,
  loaded: { events: readonly JournalEvent[]; previous: string; key: Uint8Array },
  kind: string,
  value: Record<string, unknown>,
  slot?: JournalSlot,
) {
  const sequence = loaded.events.length + 1
  const event = {
    sequence,
    previous_digest: loaded.previous,
    kind,
    ...(slot === undefined ? {} : { slot }),
    value,
  }
  await writeImmutableProjectJson(
    root,
    eventPath(alias, sequence),
    sealExternalRecord(event, loaded.key),
  ).catch(refuseConflict("EXTERNAL_IMPORT_CHANGED"))
  return event
}

/** Which slots were reserved, attached and graded, without any stored content. */
export const slotEvents = (events: readonly JournalEvent[]) =>
  events
    .filter((event) => ["reserve", "attach", "grade"].includes(event.kind))
    .map((event) => ({ sequence: event.sequence, kind: event.kind, slot: event.slot }))
