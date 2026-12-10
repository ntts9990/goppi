import { exactUtf8 } from "../content-addressing/exact-utf8.js"
import {
  type TaskWorldPiExchangeV2GatewayInput,
  taskWorldPiExchangeV2GatewaySource,
} from "./task-world-pi-exchange-v2.js"
import {
  TASK_WORLD_PI_GATEWAY_LEDGER,
  type TaskWorldPiGatewayInput,
  taskWorldPiGatewaySource as taskWorldPiSocketFixtureV1GatewaySource,
} from "./task-world-pi-socket-fixture-v1.js"

export {
  type TaskWorldPiLiveProgramDigests,
  type TaskWorldPiLiveProgramFields,
  taskWorldPiLiveProgramDigests,
} from "./docker-pi-live-contracts.js"

import type { TaskWorldPiCollectorRun } from "./task-world-pi-exchange-collector-v2.js"

export {
  TASK_WORLD_PI_EXCHANGE_EXIT,
  type TaskWorldPiCollectorRun,
  taskWorldPiExchangeCollectorOutcome,
  taskWorldPiExchangeCollectorSource,
} from "./task-world-pi-exchange-collector-v2.js"
export {
  TASK_WORLD_PI_EXCHANGE_RAW_MAX_BYTES,
  taskWorldPiExchangeV2RequestGatewaySource,
} from "./task-world-pi-exchange-v2.js"

export type {
  TaskWorldPiFixtureStep,
  TaskWorldPiFixtureTool,
  TaskWorldPiGatewayInput,
} from "./task-world-pi-socket-fixture-v1.js"
export {
  isTaskWorldPiFixture,
  TASK_WORLD_PI_FIXTURE_TOOLS,
  TASK_WORLD_PI_GATEWAY_HELD_KEY,
  TASK_WORLD_PI_GATEWAY_LEDGER,
  TASK_WORLD_PI_GATEWAY_READY,
  TASK_WORLD_PI_GATEWAY_SOCKET,
  taskWorldPiCandidateArgv,
  taskWorldPiFixtureDigest,
  taskWorldPiGatewaySourceDigest,
  taskWorldPiRelaySource,
  taskWorldPiSocketFixtureV1CandidateFields,
  taskWorldPiSocketFixtureV1GatewayFields,
} from "./task-world-pi-socket-fixture-v1.js"

/** Routes source generation by profile while preserving the exact historical v1 bytes. */
export function taskWorldPiGatewaySource(
  input:
    | TaskWorldPiGatewayInput
    | (TaskWorldPiGatewayInput & Readonly<{ profile: "pi_socket_fixture_v1" }>)
    | TaskWorldPiExchangeV2GatewayInput,
): string {
  if ("profile" in input) {
    if (input.profile === "pi_socket_fixture_v1")
      return taskWorldPiSocketFixtureV1GatewaySource(input)
    if (input.profile !== "pi_socket_v2")
      throw new TypeError("TASK_WORLD_PI_GATEWAY_CONFIG_INVALID")
    return taskWorldPiExchangeV2GatewaySource(input)
  }
  return taskWorldPiSocketFixtureV1GatewaySource(input)
}

/** Defined collector exits; any other status is treated as a transient collection failure. */
export const TASK_WORLD_PI_LEDGER_EXIT = Object.freeze({
  absent: 3,
  unsupported: 4,
  tooLarge: 5,
  unreadable: 6,
})

/**
 * Prints the gateway ledger as base64 from a read-only volume mount. Exit 3 means absent,
 * 4 unsupported entry, 5 above the byte cap and 6 unreadable; nothing is printed then.
 */
export function taskWorldPiLedgerCollectorSource(maxBytes: number): string {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 1024 * 1024)
    throw new TypeError("TASK_WORLD_PI_LEDGER_COLLECTOR_INVALID")
  return [
    'const fs = require("node:fs")',
    `const path = ${JSON.stringify(TASK_WORLD_PI_GATEWAY_LEDGER)}`,
    "let stats",
    `try { stats = fs.lstatSync(path) } catch (error) { process.exit(error && error.code === 'ENOENT' ? ${TASK_WORLD_PI_LEDGER_EXIT.absent} : ${TASK_WORLD_PI_LEDGER_EXIT.unreadable}) }`,
    `if (!stats.isFile()) process.exit(${TASK_WORLD_PI_LEDGER_EXIT.unsupported})`,
    `if (stats.size > ${maxBytes}) process.exit(${TASK_WORLD_PI_LEDGER_EXIT.tooLarge})`,
    "let bytes",
    `try { bytes = fs.readFileSync(path) } catch { process.exit(${TASK_WORLD_PI_LEDGER_EXIT.unreadable}) }`,
    `if (bytes.byteLength > ${maxBytes}) process.exit(${TASK_WORLD_PI_LEDGER_EXIT.tooLarge})`,
    "process.stdout.write(bytes.toString('base64'))",
  ].join("\n")
}

/**
 * The one judgment of a ledger collector run of `limit` bytes, shared by the v5 and v6 pods: the
 * ledger text, an absent ledger, a sealed failure, or a transient failure left for a retry (an
 * unfinished CLI or an undefined exit such as a daemon-side 125). The bytes are decoded from
 * canonical base64, bounded by `limit` and must be exact UTF-8.
 */
export function taskWorldPiLedgerCollectorOutcome(
  run: TaskWorldPiCollectorRun,
  limit: number,
):
  | Readonly<{ kind: "collected"; text: string }>
  | Readonly<{ kind: "absent" }>
  | Readonly<{
      kind: "unavailable"
      reason:
        | "collector_rejected"
        | "ledger_unreadable"
        | "ledger_too_large"
        | "ledger_encoding_invalid"
    }>
  | Readonly<{ kind: "transient"; detail: string }> {
  if (run.kind === "output_limit") return { kind: "unavailable", reason: "collector_rejected" }
  if (run.kind !== "completed")
    return { kind: "transient", detail: "LEDGER_COLLECTOR_RUN_UNAVAILABLE" }
  const exit = run.exitCode
  if (exit === TASK_WORLD_PI_LEDGER_EXIT.absent) return { kind: "absent" }
  if (
    exit === TASK_WORLD_PI_LEDGER_EXIT.unsupported ||
    exit === TASK_WORLD_PI_LEDGER_EXIT.unreadable
  )
    return { kind: "unavailable", reason: "ledger_unreadable" }
  if (exit === TASK_WORLD_PI_LEDGER_EXIT.tooLarge)
    return { kind: "unavailable", reason: "ledger_too_large" }
  if (exit !== 0) return { kind: "transient", detail: "LEDGER_COLLECTOR_EXIT_UNDEFINED" }
  if (run.text === null) return { kind: "unavailable", reason: "ledger_encoding_invalid" }
  const bytes = Buffer.from(run.text, "base64")
  if (bytes.toString("base64") !== run.text)
    return { kind: "unavailable", reason: "ledger_encoding_invalid" }
  if (bytes.byteLength > limit) return { kind: "unavailable", reason: "ledger_too_large" }
  const text = exactUtf8(bytes)
  return text === null
    ? { kind: "unavailable", reason: "ledger_encoding_invalid" }
    : { kind: "collected", text }
}

/** A Docker CLI result as a collector run: its exit and exact stdout text, or why it has none. */
export function taskWorldPiCollectorRun(
  result: Readonly<{
    kind: string
    exitCode?: number
    stdout: Readonly<{ exactText(): string | null }>
  }>,
): TaskWorldPiCollectorRun {
  if (result.kind === "output_limit") return { kind: "output_limit" }
  if (result.kind !== "completed" || result.exitCode === undefined) return { kind: "incomplete" }
  return { kind: "completed", exitCode: result.exitCode, text: result.stdout.exactText() }
}

export type TaskWorldPiLedgerSummary = Readonly<{
  admitted: number
  forwarded: number
  upstream_completed: number
  unknown_after_forward: number
  rejected_before_forward: number
  rejected_after_deadline: number
  /** Admitted or forwarded requests whose gateway outcome was never recorded. */
  unresolved: number
  deadline_reached: boolean
}>

/**
 * Derives counts from the exact ledger bytes. `upstream_completed` means the gateway prepared a
 * response; it is not evidence that Pi received or used it. Returns null for a foreign or
 * malformed ledger.
 */
export function summarizeTaskWorldPiGatewayLedger(
  text: string,
  identity: Readonly<{ taskId: string; attemptId: string }>,
): TaskWorldPiLedgerSummary | null {
  const lines = text.length === 0 ? [] : text.split("\n")
  if (lines.length > 0 && lines.pop() !== "") return null
  const final = new Map<number, string>()
  let rejectedAfterDeadline = 0
  let deadlineReached = false
  let forwarded = 0
  for (const line of lines) {
    let event: unknown
    try {
      event = JSON.parse(line)
    } catch {
      return null
    }
    if (typeof event !== "object" || event === null || Array.isArray(event)) return null
    const record = event as Record<string, unknown>
    if (record["task_id"] !== identity.taskId || record["attempt_id"] !== identity.attemptId)
      return null
    const state = record["state"]
    if (state === "rejected_after_deadline") {
      rejectedAfterDeadline += 1
      continue
    }
    if (state === "deadline_reached") {
      if (deadlineReached) return null
      deadlineReached = true
      continue
    }
    const request = record["request"]
    if (typeof request !== "number" || !Number.isSafeInteger(request) || request < 1) return null
    const previous = final.get(request)
    if (state === "admitted") {
      if (previous !== undefined || request !== final.size + 1) return null
    } else if (state === "forwarded") {
      if (previous !== "admitted") return null
      forwarded += 1
    } else if (state === "rejected_before_forward") {
      if (previous !== "admitted") return null
    } else if (state === "upstream_completed" || state === "unknown_after_forward") {
      if (previous !== "forwarded") return null
    } else return null
    final.set(request, String(state))
  }
  const count = (state: string) => [...final.values()].filter((value) => value === state).length
  return {
    admitted: final.size,
    forwarded,
    upstream_completed: count("upstream_completed"),
    unknown_after_forward: count("unknown_after_forward"),
    rejected_before_forward: count("rejected_before_forward"),
    rejected_after_deadline: rejectedAfterDeadline,
    unresolved: count("admitted") + count("forwarded"),
    deadline_reached: deadlineReached,
  }
}
