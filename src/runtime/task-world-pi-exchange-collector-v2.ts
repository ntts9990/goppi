import {
  TASK_WORLD_PI_EXCHANGE_RAW_MAX_BYTES,
  TASK_WORLD_PI_EXCHANGE_TRANSPORT_MAX_BYTES,
} from "./task-world-pi-exchange-v2.js"

const EXCHANGE_DIRECTORY = "/goppi/gateway"

/** What a finished collector run gave: its exit status and stdout, or why there is none. */
export type TaskWorldPiCollectorRun =
  | Readonly<{ kind: "completed"; exitCode: number; text: string | null }>
  | Readonly<{ kind: "output_limit" | "incomplete" }>

/**
 * The one judgment of an exchange collector run, shared by the v5 and v6 pods. A run whose output
 * exceeds its bound, or that reports a slot too large, is refused; a defined failure exit is sealed
 * as its reason; an undefined exit (a daemon-side 125, a kill) or an unfinished CLI is transient and
 * left for a retry.
 */
export function taskWorldPiExchangeCollectorOutcome(run: TaskWorldPiCollectorRun):
  | Readonly<{ kind: "collected"; text: string }>
  | Readonly<{
      kind: "unavailable"
      reason:
        | "exchange_missing"
        | "exchange_unreadable"
        | "exchange_conflict"
        | "collector_rejected"
    }>
  | Readonly<{ kind: "transient"; detail: string }> {
  if (run.kind === "output_limit") return { kind: "unavailable", reason: "collector_rejected" }
  if (run.kind !== "completed")
    return { kind: "transient", detail: "EXCHANGE_COLLECTOR_RUN_UNAVAILABLE" }
  const exit = run.exitCode
  if (exit === TASK_WORLD_PI_EXCHANGE_EXIT.absent)
    return { kind: "unavailable", reason: "exchange_missing" }
  if (
    exit === TASK_WORLD_PI_EXCHANGE_EXIT.unsupported ||
    exit === TASK_WORLD_PI_EXCHANGE_EXIT.unreadable
  )
    return { kind: "unavailable", reason: "exchange_unreadable" }
  if (exit === TASK_WORLD_PI_EXCHANGE_EXIT.conflict)
    return { kind: "unavailable", reason: "exchange_conflict" }
  if (exit === TASK_WORLD_PI_EXCHANGE_EXIT.tooLarge)
    return { kind: "unavailable", reason: "collector_rejected" }
  if (exit !== 0) return { kind: "transient", detail: "EXCHANGE_COLLECTOR_EXIT_UNDEFINED" }
  return run.text === null
    ? { kind: "unavailable", reason: "exchange_unreadable" }
    : { kind: "collected", text: run.text }
}

/** Stable collector exits; all failure paths intentionally keep stdout and stderr empty. */
export const TASK_WORLD_PI_EXCHANGE_EXIT = Object.freeze({
  absent: 3,
  unsupported: 4,
  tooLarge: 5,
  unreadable: 6,
  conflict: 7,
})

/**
 * Reads only committed profile-v2 exchange slots from the read-only attempt volume. The direct
 * canonical JSON transport stays bounded and leaves missing-side interpretation to the host sealer.
 */
export function taskWorldPiExchangeCollectorSource(): string {
  return [
    'const fs = require("node:fs")',
    'const { createHash } = require("node:crypto")',
    `const directory = ${JSON.stringify(EXCHANGE_DIRECTORY)}`,
    `const rawMaxBytes = ${TASK_WORLD_PI_EXCHANGE_RAW_MAX_BYTES}`,
    `const transportMaxBytes = ${TASK_WORLD_PI_EXCHANGE_TRANSPORT_MAX_BYTES}`,
    `const exits = ${JSON.stringify(TASK_WORLD_PI_EXCHANGE_EXIT)}`,
    "const stop = code => process.exit(code)",
    "const sha256 = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex')",
    "const decodeUtf8 = bytes => new globalThis.TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)",
    "const slotName = /^(\\d{6})-(request|response)\\.slot$/u",
    "const reservedTemp = /^\\.(\\d{6})-(request|response)\\.tmp$/u",
    "const parseNumber = match => { const value = Number(match[1]); return Number.isSafeInteger(value) && value >= 1 ? value : null }",
    "const parseSlot = bytes => {",
    "  if (bytes.byteLength < 1 || bytes.byteLength > transportMaxBytes) return null",
    "  let text",
    "  let value",
    "  try { text = decodeUtf8(bytes); value = JSON.parse(text) } catch { return null }",
    "  if (value === null || typeof value !== 'object' || Array.isArray(value) || value.schema !== 'goppi.task_world_pi_exchange_slot.v2' || !/^sha256:[a-f0-9]{64}$/u.test(value.sha256)) return null",
    "  if (value.state === 'recorded') {",
    "    if (Object.keys(value).sort().join(',') !== 'base64,schema,sha256,size_bytes,state' || typeof value.base64 !== 'string' || value.base64.length > transportMaxBytes || !Number.isSafeInteger(value.size_bytes) || value.size_bytes < 0 || value.size_bytes > rawMaxBytes) return null",
    "    const decoded = Buffer.from(value.base64, 'base64')",
    "    if (decoded.byteLength !== value.size_bytes || decoded.toString('base64') !== value.base64 || sha256(decoded) !== value.sha256) return null",
    "  } else if (value.state === 'withheld') {",
    "    if (Object.keys(value).sort().join(',') !== 'reason,schema,sha256,state' || value.reason !== 'credential_detected') return null",
    "  } else return null",
    "  return JSON.stringify(value) === text ? value : null",
    "}",
    "let entries",
    "try { entries = fs.readdirSync(directory, { withFileTypes: true }) } catch (error) { stop(error && error.code === 'ENOENT' ? exits.absent : exits.unreadable) }",
    "const committed = []",
    "const names = new Set()",
    "for (const entry of entries) {",
    "  if (entry.name === 'requests.ndjson') { if (!entry.isFile()) stop(exits.unsupported); continue }",
    "  if (entry.name === 'proxy.sock') { if (!entry.isSocket()) stop(exits.unsupported); continue }",
    "  if (!entry.isFile()) stop(exits.unsupported)",
    "  const temporary = reservedTemp.exec(entry.name)",
    "  if (temporary !== null && parseNumber(temporary) !== null) continue",
    "  const match = slotName.exec(entry.name)",
    "  if (match === null || parseNumber(match) === null) stop(exits.conflict)",
    "  if (names.has(entry.name)) stop(exits.conflict)",
    "  names.add(entry.name)",
    "  committed.push({ name: entry.name, request: parseNumber(match), side: match[2] })",
    "}",
    "committed.sort((left, right) => left.request - right.request || (left.side === right.side ? 0 : left.side === 'request' ? -1 : 1))",
    "const slots = []",
    "let rawBytes = 0",
    "for (const slot of committed) {",
    "  const path = directory + '/' + slot.name",
    "  let stats",
    "  try { stats = fs.lstatSync(path) } catch { stop(exits.unreadable) }",
    "  if (!stats.isFile()) stop(exits.unsupported)",
    "  if (!Number.isSafeInteger(stats.size) || stats.size < 0) stop(exits.unreadable)",
    "  if (stats.size > transportMaxBytes) stop(exits.tooLarge)",
    "  let bytes",
    "  try { bytes = fs.readFileSync(path) } catch { stop(exits.unreadable) }",
    "  if (bytes.byteLength > transportMaxBytes) stop(exits.tooLarge)",
    "  if (bytes.byteLength !== stats.size) stop(exits.unreadable)",
    "  const parsed = parseSlot(bytes)",
    "  if (parsed === null) stop(exits.conflict)",
    "  if (parsed.state === 'recorded') { rawBytes += parsed.size_bytes; if (rawBytes > rawMaxBytes) stop(exits.tooLarge) }",
    "  slots.push({ bytes_base64: bytes.toString('base64'), name: slot.name })",
    "}",
    "const output = JSON.stringify({ slots })",
    "if (Buffer.byteLength(output, 'utf8') > transportMaxBytes) stop(exits.tooLarge)",
    "process.stdout.write(output)",
  ].join("\n")
}
