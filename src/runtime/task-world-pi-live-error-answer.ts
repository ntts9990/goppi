import {
  type DockerReservationV6,
  readTaskWorldPiLiveLedger,
  type TaskWorldPiLiveLedgerRecord,
} from "./docker-pi-live-journal.js"
import type { TaskWorldPiExchangeSide } from "./docker-store.js"

// What a live attempt keeps of an answer that is not a complete model answer. A provider can quote
// a part of the API key in the text of an error, and the credential leak scan finds only a whole
// key. So the owner drops that text before it seals the ledger (46) and the exchange (47), with
// values both formats already had: `slot: "none"` and a missing response side. The HTTP status and
// the gateway's own reason stay. The gateway program itself is unchanged: every policy and request
// seals its digest, and a reader rebuilds the program to check it.

/** Where the gateway's settlement line starts to describe the answer's bytes. */
const ANSWER_FIELDS = ',"body_sha256":'

/**
 * The collected ledger text without what a provider wrote in an answer that is not complete: its
 * line says that no answer is kept, and has neither the digest of the answer nor the provider's own
 * finish reason. A withheld answer keeps its digest, which its slot repeats. Every other line stays
 * byte for byte.
 */
export function taskWorldPiLiveLedgerWithoutErrorAnswers(text: string): string {
  const lines = text.split("\n")
  const cut = lines.pop() ?? ""
  return [...lines.map(settlementWithoutErrorAnswer), cutLineWithoutErrorAnswer(cut)].join("\n")
}

/**
 * The collected slots without the response to each request that the ledger does not settle as a
 * complete model answer. A withheld slot holds no bytes and stays. A ledger that an earlier version
 * sealed can still vouch for a dropped response; the exchange then disagrees with it and is sealed
 * as unavailable.
 */
export function taskWorldPiLiveSlotsWithoutErrorAnswers(
  reservation: DockerReservationV6,
  ledger: TaskWorldPiLiveLedgerRecord,
  slots: ReadonlyMap<string, TaskWorldPiExchangeSide>,
): ReadonlyMap<string, TaskWorldPiExchangeSide> {
  if (ledger.text === null) return slots
  const { requests } = readTaskWorldPiLiveLedger(ledger.text, {
    taskId: reservation.request.task_id,
    attemptId: reservation.attempt_id,
  })
  const incomplete = new Set(
    [...requests]
      .filter(([, request]) => request.settled?.["model_completion"] !== "complete")
      .map(([number]) => `${number}:response`),
  )
  return new Map(
    [...slots].filter(([key, side]) => side.state !== "recorded" || !incomplete.has(key)),
  )
}

function settlementWithoutErrorAnswer(line: string): string {
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch {
    // The seal refuses a ledger with such a line and keeps none of its text.
    return line
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return line
  const settled = value as Record<string, unknown>
  if (settled["state"] !== "response_settled" || settled["model_completion"] === "complete")
    return line
  return JSON.stringify({
    ...settled,
    ...(settled["slot"] === "recorded" ? { slot: "none" } : {}),
    ...("body_sha256" in settled && settled["slot"] !== "withheld" ? { body_sha256: null } : {}),
    ...("finish_reason" in settled ? { finish_reason: null } : {}),
  })
}

/** A last line that a stopped gateway cut short is sealed as text too, so it loses those fields. */
function cutLineWithoutErrorAnswer(line: string): string {
  const answer = line.indexOf(ANSWER_FIELDS)
  return answer === -1 || line.includes('"model_completion":"complete"')
    ? line
    : line.slice(0, answer)
}
