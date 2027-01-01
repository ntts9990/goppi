import { randomBytes } from "node:crypto"
import { rename, rm, unlink } from "node:fs/promises"
import { basename, dirname, isAbsolute, join } from "node:path"

import { z } from "zod"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { DigestSchema } from "../contracts/common.js"
import {
  ensurePrivateProjectDirectory,
  privateDirectoryRemediation,
  projectDirectoryExists,
  resolveProjectArtifactPath,
} from "../project/artifacts.js"
import {
  claimAuthenticatedArtifact,
  readAuthenticatedArtifact,
} from "../project/authenticated-artifacts.js"
import { createCanonicalAuthenticatedRecord } from "../project/authenticated-content.js"
import { shellSingleQuote } from "../project/display-text.js"
import { ProjectError, storageFailureMayClear } from "../project/errors.js"
import {
  canonicalProjectRoot,
  ensureAbsoluteDirectory,
  isMissing,
  syncDirectory,
  verifyPrivateDirectory,
} from "../project/private-filesystem.js"

/**
 * How often a sealed case set may be measured. The gate answers each call, so every call tells the
 * loop something about the sealed cases; past the declared number the set no longer tests them.
 *
 * State for one sealed set, below the caller's state root:
 *
 *   declaration/budget.json   the declared number
 *   tokens/NNNN.json          one per declared call, written by the declaration and nothing else
 *   calls/NNNN.json           the call that took the token
 *   finished/NNNN.json        that call ended
 *
 * A declaration is written in a directory of its own, `.declaring-*`, and renamed to the set's name
 * when it is complete. So a set's directory is a whole budget from the start: one without its
 * declaration was changed later. What a killed declaration leaves is no budget and hinders none.
 *
 * A reservation is granted only to the caller that itself unlinked the slot's token, which the file
 * system lets one caller do, and no operation writes a token again. So a declaration grants at most
 * as many calls as it wrote tokens, whatever happens in between: concurrent callers, a crash or
 * deleted files take calls away and never add one. A call is spent when it is reserved. If the
 * caller dies before it finishes, the sealed set may have been read, so the call stays spent.
 *
 * Every record carries an HMAC, and each slot needs a token or a call record. An edited, moved or
 * deleted record makes the whole budget refuse, with no repair. Deleting the state and declaring
 * it again gives another budget digest, which the registered one does not match.
 *
 * The state root and the set's directory must be private to this user by owner and mode, or every
 * operation refuses. That does not stop a loop that runs as the same user.
 *
 * Not covered: whoever can write the state root, or replace a directory above it, can put back an
 * earlier copy of its files, which are genuine, and whoever has the key can write any record. The
 * state root, the directories above it, the key and the registered budget digest must be out of the
 * loop's reach. Callers on several hosts must not share a state root over a network file system.
 *
 * This limits how often a loop may ask. It is not the loop's significance budget: it does not know
 * how much error each answer adds, and staying below the number does not make a result significant.
 */
export const SEALED_CALL_BUDGET_MAX_CALLS = 100

const BUDGET_PATH = "declaration/budget.json"
const BUDGET_SCHEMA = "goppi.sealed_call_budget.v1"
const RECORD_SCHEMA = "goppi.sealed_call_record.v1"
const CONTENT_DOMAIN = "goppi:sealed-call-budget:v1"
const AUTH_DOMAIN = "goppi:sealed-call-budget-auth:v1\0"
const RECORD_MAX_BYTES = 4_096
const KEY_BYTES = 32

const recordKinds = ["tokens", "calls", "finished"] as const
type RecordKind = (typeof recordKinds)[number]

const MaxCallsSchema = z.number().int().min(1).max(SEALED_CALL_BUDGET_MAX_CALLS)
const sealed = { content_digest: DigestSchema, authentication_tag: DigestSchema }
const BudgetRecordSchema = z
  .object({
    schema: z.literal(BUDGET_SCHEMA),
    sealed_set_digest: DigestSchema,
    max_calls: MaxCallsSchema,
    /** Random, so a second declaration of the same limit is a different budget. */
    nonce: DigestSchema,
    ...sealed,
  })
  .strict()
const CallRecordSchema = z
  .object({
    schema: z.literal(RECORD_SCHEMA),
    kind: z.enum(recordKinds),
    budget_digest: DigestSchema,
    call_index: MaxCallsSchema,
    /** Random and known to the caller that reserved the call; a token belongs to no caller. */
    reservation_id: DigestSchema.nullable(),
    ...sealed,
  })
  .strict()
const ReservationSchema = z
  .object({
    budget_digest: DigestSchema,
    call_index: MaxCallsSchema,
    max_calls: MaxCallsSchema,
    reservation_id: DigestSchema,
  })
  .strict()
  .readonly()

type BudgetRecord = z.infer<typeof BudgetRecordSchema>
type CallRecord = z.infer<typeof CallRecordSchema>

/** Proof of one spent call. The gate's evidence can state its index and the declared number. */
export type SealedCallReservation = z.infer<typeof ReservationSchema>

type BudgetState = Readonly<{
  /** An absolute private directory outside the loop's reach. */
  stateRoot: string
  /** 32 bytes the loop cannot read. */
  key: Uint8Array
  sealedSetDigest: string
}>
export type SealedCallBudgetLocation = BudgetState &
  Readonly<{
    /** The digest the declaration returned, as it was registered before the loop started. */
    registeredBudgetDigest: string
  }>

export type SealedCallBudgetErrorCode =
  | "INPUT_INVALID"
  | "BUDGET_ALREADY_DECLARED"
  | "BUDGET_NOT_DECLARED"
  | "BUDGET_MISMATCH"
  | "BUDGET_EXHAUSTED"
  | "RESERVATION_INVALID"
  /** A directory of the state is not private, or a link leads to it. The message says the repair. */
  | "STATE_DIRECTORY_UNSAFE"
  /**
   * The records are damaged, incomplete or not this key's. No retry repairs that, and neither does
   * removing them: a new declaration has another digest than the registered one.
   */
  | "STATE_INVALID"
  /** Reading or writing failed. A retry may succeed; the failed call may already be spent. */
  | "STATE_UNAVAILABLE"

export class SealedCallBudgetError extends Error {
  readonly name = "SealedCallBudgetError"
  constructor(
    readonly code: SealedCallBudgetErrorCode,
    options?: ErrorOptions,
    /** For the operator: what to repair, with no absolute path. */
    remediation?: string,
  ) {
    super(remediation === undefined ? code : `${code}: ${remediation}`, options)
  }
}

/**
 * Declares the budget of a sealed set, once per state root. The caller registers the returned
 * digest with the sealed set before the loop starts. A declaration that fails leaves no budget, so
 * it can be tried again; of several at once, one wins and the others refuse. If the process dies
 * before it can use the digest, the next declaration says `BUDGET_ALREADY_DECLARED`, and the digest
 * is the `content_digest` of the declaration record.
 */
export async function declareSealedCallBudget(
  input: BudgetState & Readonly<{ maxCalls: number }>,
): Promise<Readonly<{ budget_digest: string; max_calls: number }>> {
  return refusing(async () => {
    assertBudgetState(input)
    if (!MaxCallsSchema.safeParse(input.maxCalls).success)
      throw new SealedCallBudgetError("INPUT_INVALID")
    const budget = authenticated(
      BudgetRecordSchema,
      {
        schema: BUDGET_SCHEMA,
        sealed_set_digest: input.sealedSetDigest,
        max_calls: input.maxCalls,
        nonce: randomDigest(),
      },
      input.key,
    )
    const stateRoot = await openStateRoot(input.stateRoot, true)
    if ((await readDeclaration(stateRoot, input)) !== undefined)
      throw new SealedCallBudgetError("BUDGET_ALREADY_DECLARED")
    const staging = `.declaring-${randomBytes(16).toString("hex")}`
    try {
      const root = await ensurePrivateProjectDirectory(stateRoot, staging)
      for (const kind of recordKinds) await ensurePrivateProjectDirectory(root, kind)
      for (let index = 1; index <= budget.max_calls; index += 1)
        await claimRecord(root, input.key, "tokens", budget.content_digest, index, null)
      await claimAuthenticatedArtifact(
        root,
        BUDGET_PATH,
        verifierOf(BudgetRecordSchema),
        input.key,
        budget,
      )
      // This never replaces a budget: a directory that is not empty cannot be renamed over.
      await rename(root, join(stateRoot, setDirectory(input.sealedSetDigest)))
      await syncDirectory(stateRoot)
    } catch (cause) {
      await rm(join(stateRoot, staging), { recursive: true, force: true }).catch(() => undefined)
      // What is on disk decides. If this budget is there, only its last sync failed; should the
      // disk lose it after all, every later operation refuses.
      const existing = await readDeclaration(stateRoot, input)
      if (existing === undefined) throw cause
      if (existing.budget.content_digest !== budget.content_digest)
        throw new SealedCallBudgetError("BUDGET_ALREADY_DECLARED", { cause })
    }
    return { budget_digest: budget.content_digest, max_calls: budget.max_calls }
  })
}

/** Spends one call, durably, before the caller measures the sealed set; otherwise it throws. */
export async function reserveSealedCall(
  location: SealedCallBudgetLocation,
): Promise<SealedCallReservation> {
  return refusing(async () => {
    const { root, budget, slots } = await readBudget(location)
    for (const { index, spent } of slots) {
      if (spent) continue
      const reservationId = randomDigest()
      const claim = await claimRecord(
        root,
        location.key,
        "calls",
        budget.content_digest,
        index,
        reservationId,
      )
      if (claim === "existing") continue
      const token = await resolveProjectArtifactPath(root, recordPath("tokens", index))
      try {
        await unlink(token)
      } catch (cause) {
        // Another caller had this slot and its call record is gone: the state was changed.
        if (isMissing(cause)) throw new SealedCallBudgetError("STATE_INVALID", { cause })
        throw cause
      }
      await syncDirectory(dirname(token))
      return Object.freeze({
        budget_digest: budget.content_digest,
        call_index: index,
        max_calls: budget.max_calls,
        reservation_id: reservationId,
      })
    }
    throw new SealedCallBudgetError("BUDGET_EXHAUSTED")
  })
}

/** Records that a reserved call ended, whatever its result. It gives no call back. */
export async function finishSealedCall(
  location: SealedCallBudgetLocation,
  reservation: SealedCallReservation,
): Promise<void> {
  return refusing(async () => {
    const parsed = ReservationSchema.safeParse(reservation)
    if (!parsed.success) throw new SealedCallBudgetError("RESERVATION_INVALID")
    const { root, budget, slots } = await readBudget(location)
    const { call_index: index, reservation_id: reservationId } = parsed.data
    if (
      parsed.data.budget_digest !== budget.content_digest ||
      slots.find((slot) => slot.index === index)?.reservationId !== reservationId ||
      (await claimRecord(
        root,
        location.key,
        "finished",
        budget.content_digest,
        index,
        reservationId,
      )) === "existing"
    )
      throw new SealedCallBudgetError("RESERVATION_INVALID")
  })
}

/** What the state says now. A spent call without a finish is running, or its caller died. */
export async function inspectSealedCallBudget(
  location: SealedCallBudgetLocation,
): Promise<
  Readonly<{ max_calls: number; spent_calls: number; unfinished_calls: readonly number[] }>
> {
  return refusing(async () => {
    const { budget, slots } = await readBudget(location)
    const spent = slots.filter((slot) => slot.spent)
    return {
      max_calls: budget.max_calls,
      spent_calls: spent.length,
      unfinished_calls: spent.filter(({ finished }) => !finished).map(({ index }) => index),
    }
  })
}

type Slot = Readonly<{
  index: number
  spent: boolean
  finished: boolean
  reservationId: string | undefined
}>

async function readBudget(
  location: SealedCallBudgetLocation,
): Promise<Readonly<{ root: string; budget: BudgetRecord; slots: readonly Slot[] }>> {
  assertBudgetState(location)
  if (!DigestSchema.safeParse(location.registeredBudgetDigest).success)
    throw new SealedCallBudgetError("INPUT_INVALID")
  const declaration = await readDeclaration(
    await openStateRoot(location.stateRoot, false),
    location,
  )
  if (declaration === undefined) throw new SealedCallBudgetError("BUDGET_NOT_DECLARED")
  const { root, budget } = declaration
  if (
    budget.content_digest !== location.registeredBudgetDigest ||
    budget.sealed_set_digest !== location.sealedSetDigest
  )
    throw new SealedCallBudgetError("BUDGET_MISMATCH")
  const slots: Slot[] = []
  for (let index = 1; index <= budget.max_calls; index += 1)
    slots.push(await readSlot(root, location.key, budget.content_digest, index))
  return { root, budget, slots }
}

/** The set's directory and declaration, or undefined when the set has no directory. */
async function readDeclaration(
  stateRoot: string,
  { sealedSetDigest, key }: BudgetState,
): Promise<Readonly<{ root: string; budget: BudgetRecord }> | undefined> {
  const directory = setDirectory(sealedSetDigest)
  const root = join(stateRoot, directory)
  const exists = await checkingDirectory(root, async () => {
    if (!(await projectDirectoryExists(stateRoot, directory))) return false
    await verifyPrivateDirectory(root, directory)
    return true
  })
  if (!exists) return undefined
  const budget = await readRecord(root, BUDGET_PATH, BudgetRecordSchema, key)
  if (budget === undefined) throw new SealedCallBudgetError("STATE_INVALID")
  return { root, budget }
}

/** The canonical path of the state root, which must be private; `create` makes a missing one. */
async function openStateRoot(path: string, create: boolean): Promise<string> {
  return checkingDirectory(path, async () => {
    if (create) await ensureAbsoluteDirectory(path)
    const stateRoot = await canonicalProjectRoot(path)
    await verifyPrivateDirectory(stateRoot, basename(stateRoot))
    return stateRoot
  })
}

/** Runs the checks of one directory. If the operator can repair what they refuse, it says how. */
async function checkingDirectory<T>(path: string, check: () => Promise<T>): Promise<T> {
  try {
    return await check()
  } catch (cause) {
    if (!(cause instanceof ProjectError)) throw cause
    const name = basename(path)
    // The canonical root check calls the directory it was given "project_root".
    const { artifact = name } = cause.context
    const remediation =
      cause.code === "PATH_SYMLINK_REJECTED"
        ? `${shellSingleQuote(artifact === "project_root" ? name : artifact)} is a symbolic link; use the directory it points to.`
        : (await privateDirectoryRemediation(path, name, "the directory that holds it"))?.[
            "remediation"
          ]
    if (remediation === undefined) throw cause
    throw new SealedCallBudgetError("STATE_DIRECTORY_UNSAFE", { cause }, remediation)
  }
}

/**
 * Reads the records of a slot against the order they change in: a call is recorded before its token
 * goes and before it finishes. Whatever another caller does meanwhile, a slot seen without a token,
 * or with a finish, then shows its call; one that does not was tampered with.
 */
async function readSlot(
  root: string,
  key: Uint8Array,
  budgetDigest: string,
  index: number,
): Promise<Slot> {
  const read = async (kind: RecordKind): Promise<CallRecord | undefined> => {
    const record = await readRecord(root, recordPath(kind, index), CallRecordSchema, key)
    if (
      record !== undefined &&
      (record.kind !== kind ||
        record.call_index !== index ||
        record.budget_digest !== budgetDigest ||
        (record.reservation_id === null) !== (kind === "tokens"))
    )
      throw new SealedCallBudgetError("STATE_INVALID")
    return record
  }
  const finished = await read("finished")
  const token = await read("tokens")
  const call = await read("calls")
  if (
    (call === undefined && (token === undefined || finished !== undefined)) ||
    (finished !== undefined && finished.reservation_id !== call?.reservation_id)
  )
    throw new SealedCallBudgetError("STATE_INVALID")
  return {
    index,
    spent: call !== undefined,
    finished: finished !== undefined,
    reservationId: call?.reservation_id ?? undefined,
  }
}

function setDirectory(sealedSetDigest: string): string {
  return sealedSetDigest.slice("sha256:".length)
}

function recordPath(kind: RecordKind, index: number): string {
  return `${kind}/${String(index).padStart(4, "0")}.json`
}

async function claimRecord(
  root: string,
  key: Uint8Array,
  kind: RecordKind,
  budgetDigest: string,
  index: number,
  reservationId: string | null,
): Promise<"claimed" | "existing"> {
  const record = authenticated(
    CallRecordSchema,
    {
      schema: RECORD_SCHEMA,
      kind,
      budget_digest: budgetDigest,
      call_index: index,
      reservation_id: reservationId,
    },
    key,
  )
  return claimAuthenticatedArtifact(
    root,
    recordPath(kind, index),
    verifierOf(CallRecordSchema),
    key,
    record,
  )
}

async function readRecord<T extends BudgetRecord | CallRecord>(
  root: string,
  path: string,
  schema: z.ZodType<T>,
  key: Uint8Array,
): Promise<T | undefined> {
  return readAuthenticatedArtifact(root, path, schema, verifierOf(schema), key, {
    maxBytes: RECORD_MAX_BYTES,
    budget: { remainingBytes: RECORD_MAX_BYTES },
  })
}

function authenticated<T>(
  schema: z.ZodType<T>,
  payload: Readonly<Record<string, unknown>>,
  key: Uint8Array,
): T {
  return schema.parse(createCanonicalAuthenticatedRecord(CONTENT_DOMAIN, AUTH_DOMAIN, payload, key))
}

/** A record is genuine when its payload, sealed again with this key, gives the same record. */
function verifierOf<T extends BudgetRecord | CallRecord>(schema: z.ZodType<T>) {
  return (input: unknown, key: Uint8Array): T => {
    const record = schema.parse(input)
    const { content_digest: _digest, authentication_tag: _tag, ...payload } = record
    if (canonicalJson(authenticated(schema, payload, key)) !== canonicalJson(record))
      throw new SealedCallBudgetError("STATE_INVALID")
    return record
  }
}

function assertBudgetState({ stateRoot, key, sealedSetDigest }: BudgetState): void {
  if (
    !isAbsolute(stateRoot) ||
    !(key instanceof Uint8Array) ||
    key.byteLength !== KEY_BYTES ||
    !DigestSchema.safeParse(sealedSetDigest).success
  )
    throw new SealedCallBudgetError("INPUT_INVALID")
}

function randomDigest(): string {
  return `sha256:${randomBytes(32).toString("hex")}`
}

/** Every failure is a refusal with a code, so a caller cannot read one as a granted call. */
async function refusing<T>(operate: () => Promise<T>): Promise<T> {
  try {
    return await operate()
  } catch (cause) {
    if (cause instanceof SealedCallBudgetError) throw cause
    throw new SealedCallBudgetError(
      storageFailureMayClear(cause) ? "STATE_UNAVAILABLE" : "STATE_INVALID",
      { cause },
    )
  }
}
