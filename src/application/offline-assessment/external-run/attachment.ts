import { createHash } from "node:crypto"

import {
  ExternalFixedConditionSchema,
  type ExternalRunSpec,
} from "../../../contracts/external-run.js"
import { hasDuplicateJsonKey } from "../../../contracts/strict-json-text.js"
import { ExternalRunError } from "./errors.js"

type Arms = ExternalRunSpec["arms"]
type Slot = Readonly<{ policy: ExternalRunSpec["policy"]; arms: Arms; arm: keyof Arms }>

/**
 * Issued-token shapes only. A report may refuse any suspicious text because its author can rewrite
 * it (report/safety.ts), but an agent's answer is evidence: words such as `npm-package-json-lint`
 * must stay attachable, so each shape needs its issuer's separator and length.
 */
const ISSUED_TOKEN =
  /\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|npm_[A-Za-z0-9]{20,}|xox[a-z]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})/u

export const textDigest = (text: string) =>
  `sha256:${createHash("sha256").update(text).digest("hex")}`

/**
 * One JSON value whose objects name each key once. JSON.parse keeps the last of repeated keys, so
 * an earlier one would escape every later check and the person who reads the file.
 */
export function parseUniqueKeyJson(text: string): unknown {
  const data: unknown = JSON.parse(text)
  if (hasDuplicateJsonKey(text)) throw new SyntaxError("repeated object key")
  return data
}

const ARRAY_INDEX = /^(?:0|[1-9][0-9]*)$/u

type Lookup =
  | Readonly<{ state: "found"; value: unknown }>
  | Readonly<{ state: "absent" | "names_no_array_item" }>

/** RFC 6901 evaluation. A token that is no array index says nothing about the array it meets. */
function lookup(data: unknown, path: string): Lookup {
  let current = data
  for (const part of path.slice(1).split("/")) {
    const key = part.replaceAll("~1", "/").replaceAll("~0", "~")
    if (Array.isArray(current) && !ARRAY_INDEX.test(key)) return { state: "names_no_array_item" }
    if (typeof current !== "object" || current === null || !Object.hasOwn(current, key))
      return { state: "absent" }
    current = (current as Record<string, unknown>)[key]
  }
  return { state: "found", value: current }
}

function pointer(data: unknown, path: string | null): unknown {
  if (path === null) return undefined
  const result = lookup(data, path)
  return result.state === "found" ? result.value : undefined
}

/** A result names an arm by its whole value, or by a commit abbreviation that no other arm has. */
function namesArm(arms: Arms, arm: keyof Arms, value: string): boolean {
  if (value === arms[arm].value) return true
  const matches = Object.values(arms).filter((item) => item.value.startsWith(value))
  return (
    arms[arm].kind === "git_commit" &&
    /^[a-f0-9]{7,}$/u.test(value) &&
    matches.length === 1 &&
    matches[0] === arms[arm]
  )
}

/** What a slot accepts and what Goppi takes from it. A refusal repeats no file content. */
function readAttachedResult(text: string, { policy, arms, arm }: Slot, nonceDigest: unknown) {
  let data: unknown
  try {
    data = parseUniqueKeyJson(text)
  } catch {
    throw new ExternalRunError("EXTERNAL_FILE_INVALID")
  }
  // The second form has no \u escapes that could hide a token from the pattern.
  if (ISSUED_TOKEN.test(text) || ISSUED_TOKEN.test(JSON.stringify(data)))
    throw new ExternalRunError("EXTERNAL_SECRET_DETECTED")
  const forbidden = policy.forbidden_pointers.map((path) => lookup(data, path).state)
  if (forbidden.includes("found")) throw new ExternalRunError("EXTERNAL_FORBIDDEN_FIELD")
  // Not the same as absent: the file has an array where the operator expected an object.
  if (forbidden.includes("names_no_array_item"))
    throw new ExternalRunError("EXTERNAL_FORBIDDEN_POINTER_UNREADABLE")
  if (policy.nonce_pointer !== null) {
    const nonce = pointer(data, policy.nonce_pointer)
    if (nonce === undefined) throw new ExternalRunError("EXTERNAL_NONCE_MISSING")
    if (typeof nonce !== "string" || textDigest(nonce) !== nonceDigest)
      throw new ExternalRunError("EXTERNAL_NONCE_MISMATCH")
  }
  const treatment = pointer(data, policy.treatment_pointer)
  if (typeof treatment !== "string" || !namesArm(arms, arm, treatment))
    throw new ExternalRunError("EXTERNAL_CONDITION_MISMATCH")
  const answer = pointer(data, policy.answer_pointer)
  // The verifier request refuses other text, so a slot that held it could never be graded.
  if (typeof answer !== "string" || !answer.isWellFormed())
    throw new ExternalRunError("EXTERNAL_ANSWER_INVALID")
  const condition = ExternalFixedConditionSchema.nullable().safeParse(
    pointer(data, policy.invariant_pointer) ?? null,
  )
  if (!condition.success) throw new ExternalRunError("EXTERNAL_CONDITION_INVALID")
  return { answer, treatment, invariant: condition.data }
}

/**
 * The stored form of an attached file, for the reservation whose nonce it must carry. It depends
 * only on the arguments, so a later read can derive it again from the stored text.
 */
export function attachmentReceipt(
  text: string,
  externalRunId: string,
  slot: Slot,
  reservation: Readonly<{ sequence: number; value: Readonly<Record<string, unknown>> }>,
) {
  return {
    external_run_id: externalRunId,
    file_sha256: textDigest(text),
    file_text: text,
    ...readAttachedResult(text, slot, reservation.value["nonce_digest"]),
    reservation_sequence: reservation.sequence,
    attachment_origin: "operator_declared_unverified",
  }
}
