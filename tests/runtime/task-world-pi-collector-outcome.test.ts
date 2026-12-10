import { describe, expect, it } from "vitest"

import {
  TASK_WORLD_PI_EXCHANGE_EXIT,
  TASK_WORLD_PI_LEDGER_EXIT,
  taskWorldPiExchangeCollectorOutcome,
  taskWorldPiLedgerCollectorOutcome,
} from "../../src/runtime/task-world-pi-gateway-source.js"

// The one judgment of a collector run that the v5 and v6 pods share. The expectations are the v5
// owner's behaviour before the judgment moved here; a change to any row changes v5 too.

const done = (exitCode: number, text: string | null = "") =>
  ({ kind: "completed", exitCode, text }) as const

describe("ledger collector outcome", () => {
  const limit = 16
  it.each([
    [
      "an output past its bound",
      { kind: "output_limit" } as const,
      { kind: "unavailable", reason: "collector_rejected" },
    ],
    [
      "an unfinished CLI",
      { kind: "incomplete" } as const,
      { kind: "transient", detail: "LEDGER_COLLECTOR_RUN_UNAVAILABLE" },
    ],
    ["an absent ledger", done(TASK_WORLD_PI_LEDGER_EXIT.absent), { kind: "absent" }],
    [
      "an unsupported entry",
      done(TASK_WORLD_PI_LEDGER_EXIT.unsupported),
      { kind: "unavailable", reason: "ledger_unreadable" },
    ],
    [
      "an unreadable ledger",
      done(TASK_WORLD_PI_LEDGER_EXIT.unreadable),
      { kind: "unavailable", reason: "ledger_unreadable" },
    ],
    [
      "a ledger too large",
      done(TASK_WORLD_PI_LEDGER_EXIT.tooLarge),
      { kind: "unavailable", reason: "ledger_too_large" },
    ],
    [
      "a daemon-side 125",
      done(125),
      { kind: "transient", detail: "LEDGER_COLLECTOR_EXIT_UNDEFINED" },
    ],
    [
      "a killed collector (137)",
      done(137),
      { kind: "transient", detail: "LEDGER_COLLECTOR_EXIT_UNDEFINED" },
    ],
    [
      "stdout that is not exact UTF-8",
      done(0, null),
      { kind: "unavailable", reason: "ledger_encoding_invalid" },
    ],
    [
      "non-canonical base64",
      done(0, "aGk"),
      { kind: "unavailable", reason: "ledger_encoding_invalid" },
    ],
    [
      "decoded bytes past the limit",
      done(0, Buffer.alloc(limit + 1).toString("base64")),
      { kind: "unavailable", reason: "ledger_too_large" },
    ],
    [
      "decoded bytes that are not UTF-8",
      done(0, Buffer.from([0xff]).toString("base64")),
      { kind: "unavailable", reason: "ledger_encoding_invalid" },
    ],
    [
      "a readable ledger",
      done(0, Buffer.from("line\n").toString("base64")),
      { kind: "collected", text: "line\n" },
    ],
  ])("judges %s", (_name, run, expected) => {
    expect(taskWorldPiLedgerCollectorOutcome(run, limit)).toEqual(expected)
  })
})

describe("exchange collector outcome", () => {
  it.each([
    [
      "an output past its bound",
      { kind: "output_limit" } as const,
      { kind: "unavailable", reason: "collector_rejected" },
    ],
    [
      "an unfinished CLI",
      { kind: "incomplete" } as const,
      { kind: "transient", detail: "EXCHANGE_COLLECTOR_RUN_UNAVAILABLE" },
    ],
    [
      "no slot directory",
      done(TASK_WORLD_PI_EXCHANGE_EXIT.absent),
      { kind: "unavailable", reason: "exchange_missing" },
    ],
    [
      "an unsupported entry",
      done(TASK_WORLD_PI_EXCHANGE_EXIT.unsupported),
      { kind: "unavailable", reason: "exchange_unreadable" },
    ],
    [
      "an unreadable slot",
      done(TASK_WORLD_PI_EXCHANGE_EXIT.unreadable),
      { kind: "unavailable", reason: "exchange_unreadable" },
    ],
    [
      "a conflicting slot",
      done(TASK_WORLD_PI_EXCHANGE_EXIT.conflict),
      { kind: "unavailable", reason: "exchange_conflict" },
    ],
    [
      "a slot too large",
      done(TASK_WORLD_PI_EXCHANGE_EXIT.tooLarge),
      { kind: "unavailable", reason: "collector_rejected" },
    ],
    [
      "a daemon-side 125",
      done(125),
      { kind: "transient", detail: "EXCHANGE_COLLECTOR_EXIT_UNDEFINED" },
    ],
    [
      "stdout that is not exact UTF-8",
      done(0, null),
      { kind: "unavailable", reason: "exchange_unreadable" },
    ],
    ["a manifest", done(0, '{"slots":[]}'), { kind: "collected", text: '{"slots":[]}' }],
  ])("judges %s", (_name, run, expected) => {
    expect(taskWorldPiExchangeCollectorOutcome(run)).toEqual(expected)
  })
})
