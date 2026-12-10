import { describe, expect, it } from "vitest"

import { ratchetLedgerText } from "./module-boundaries-helpers.js"
import {
  compareRatchetLedger,
  judgeRatchetLedger,
  type RatchetEntry,
  type RatchetLedgerSpec,
  readRatchetLedger,
} from "./ratchet-ledger.js"

const spec: RatchetLedgerSpec = {
  ledger: "probe",
  path: "tests/architecture/probe.json",
  rules: { copy: "exact", edge: "present", budget: "cap", owner_once: "hard" },
}
const shared = "A reason two entries share, written once in reasons."
const prose = "A reason of its own, more than twenty characters long."
const entries = [
  ["a.ts", "copy", 2, "design", prose],
  ["a.ts b.ts", "edge", 1, "C4.1", "#shared"],
  ["b.ts", "budget", 3, "AX-2a", "A cap the agent surface lowers as its tools shrink."],
  ["c.ts d.ts", "edge", 1, "C3 증거 판독 exact-or-absent", "#shared"],
]

function read(
  ledgerEntries: readonly unknown[] = entries,
  reasons: Readonly<Record<string, unknown>> = { shared },
  ledgerSpec: RatchetLedgerSpec = spec,
) {
  return readRatchetLedger(ratchetLedgerText(ledgerSpec.ledger, ledgerEntries, reasons), ledgerSpec)
}

function withEntry(index: number, entry: unknown): readonly unknown[] {
  return entries.map((current, at) => (at === index ? entry : current))
}

function entry(subject: string, rule: string, count: number): RatchetEntry {
  return { subject, rule, count, until: "design", reason: prose }
}

describe("ratchet ledger format", () => {
  it("reads one entry per line and resolves shared reasons", () => {
    expect(read()).toEqual({
      entries: [
        { subject: "a.ts", rule: "copy", count: 2, until: "design", reason: prose },
        { subject: "a.ts b.ts", rule: "edge", count: 1, until: "C4.1", reason: shared },
        {
          subject: "b.ts",
          rule: "budget",
          count: 3,
          until: "AX-2a",
          reason: "A cap the agent surface lowers as its tools shrink.",
        },
        {
          subject: "c.ts d.ts",
          rule: "edge",
          count: 1,
          until: "C3 증거 판독 exact-or-absent",
          reason: shared,
        },
      ],
      invalid: [],
    })
  })

  it.each<[string, string]>([
    ["another schema", ratchetLedgerText("probe", entries).replace(".v1", ".v2")],
    ["another ledger ID", ratchetLedgerText("frozen", entries, { shared })],
    [
      "an unknown envelope key",
      ratchetLedgerText("probe", entries, { shared }).replace("{", '{"note": "",'),
    ],
    [
      "entries given as an object",
      JSON.stringify({ schema: "goppi.ratchet_ledger.v1", ledger: "probe", entries: {} }),
    ],
    [
      "reasons given as a list",
      ratchetLedgerText("probe", entries, { shared }).replace(
        `{"shared":${JSON.stringify(shared)}}`,
        "[]",
      ),
    ],
    ["a top-level list", JSON.stringify(entries)],
  ])("refuses an envelope with %s and reads no entry", (_name, text) => {
    expect(readRatchetLedger(text, spec)).toEqual({
      entries: undefined,
      invalid: [
        'the ledger is {"schema": "goppi.ratchet_ledger.v1", "ledger": "probe", "reasons"?: {...}, "entries": [...]} and nothing else',
      ],
    })
  })

  it("reports a text that is not JSON as its one problem", () => {
    expect(readRatchetLedger("{", spec)).toEqual({
      entries: undefined,
      invalid: [expect.stringMatching(/^invalid JSON: /u)],
    })
  })

  it.each<[string, readonly unknown[], string]>([
    [
      "a tuple of four",
      withEntry(0, ["a.ts", "copy", 2, "design"]),
      'entry 0 is not a [subject, rule, count, until, reason] tuple: ["a.ts","copy",2,"design"]',
    ],
    [
      "a count written as text",
      withEntry(0, ["a.ts", "copy", "2", "design", prose]),
      `entry 0 is not a [subject, rule, count, until, reason] tuple: ["a.ts","copy","2","design","${prose}"]`,
    ],
    [
      "entries out of order",
      [entries[1], entries[0], entries[2], entries[3]],
      "entry 1 (a.ts copy) is not after (a.ts b.ts edge); entries sort by subject, then rule, without duplicates",
    ],
    [
      "a duplicate key",
      [
        entries[0],
        ["a.ts", "copy", 1, "design", "Another reason for the same key, refused."],
        ...entries.slice(1),
      ],
      "entry 1 (a.ts copy) is not after (a.ts copy); entries sort by subject, then rule, without duplicates",
    ],
    [
      "a subject with two spaces",
      withEntry(1, ["a.ts  b.ts", "edge", 1, "C4.1", "#shared"]),
      "entry 1 (a.ts  b.ts edge): a subject joins its parts with one space",
    ],
    [
      "an unknown rule",
      withEntry(0, ["a.ts", "copies", 2, "design", prose]),
      "entry 0 (a.ts copies): probe has no rule copies",
    ],
    [
      "an entry for a hard rule",
      withEntry(0, ["a.ts", "owner_once", 2, "design", prose]),
      "entry 0 (a.ts owner_once): owner_once is a hard rule; remove the finding instead of listing it",
    ],
    [
      "a zero count",
      withEntry(0, ["a.ts", "copy", 0, "design", prose]),
      "entry 0 (a.ts copy): the count is a positive integer",
    ],
    [
      "a fractional count",
      withEntry(0, ["a.ts", "copy", 1.5, "design", prose]),
      "entry 0 (a.ts copy): the count is a positive integer",
    ],
    [
      "a presence rule counted twice",
      withEntry(1, ["a.ts b.ts", "edge", 2, "C4.1", "#shared"]),
      "entry 1 (a.ts b.ts edge): a presence rule counts 1, not 2",
    ],
    [
      "an until that is no slice name",
      withEntry(1, ["a.ts b.ts", "edge", 1, "c4.1", "#shared"]),
      "entry 1 (a.ts b.ts edge): until is design or a slice name, not c4.1",
    ],
    [
      "design capitalized, which names no slice",
      withEntry(0, ["a.ts", "copy", 2, "Design", prose]),
      "entry 0 (a.ts copy): until is design or a slice name, not Design",
    ],
    [
      "a reason of 20 characters",
      withEntry(0, ["a.ts", "copy", 2, "design", "Twenty characters ok"]),
      "entry 0 (a.ts copy): the reason is prose of more than 20 characters or a #<id>",
    ],
    [
      "a reference to a missing reason",
      withEntry(1, ["a.ts b.ts", "edge", 1, "C4.1", "#sharde"]),
      "entry 1 (a.ts b.ts edge): reasons has no sharde",
    ],
    [
      "the same prose twice",
      withEntry(1, ["a.ts b.ts", "edge", 1, "C4.1", prose]),
      `a reason is written 2 times; write it once in reasons and reference it as #<id>: ${prose}`,
    ],
    [
      "prose that repeats a shared reason",
      withEntry(1, ["a.ts b.ts", "edge", 1, "C4.1", shared]),
      `a reason is written 2 times; write it once in reasons and reference it as #<id>: ${shared}`,
    ],
  ])("refuses %s", (_name, ledgerEntries, problem) => {
    expect(read(ledgerEntries).invalid).toEqual([problem])
  })

  it("refuses an until outside a closed vocabulary", () => {
    const closed = { ...spec, until: ["design", "C4.1"] }
    expect(read(entries, { shared }, closed).invalid).toEqual([
      "entry 2 (b.ts budget): until is one of design, C4.1, not AX-2a",
      "entry 3 (c.ts d.ts edge): until is one of design, C4.1, not C3 증거 판독 exact-or-absent",
    ])
  })

  it("refuses a reason no entry uses, and a shared reason that is not prose under a snake_case ID", () => {
    expect(
      read(entries, { shared, unused: "A reason that no entry of the ledger uses." }).invalid,
    ).toEqual(["reason unused is used by no entry"])
    expect(
      read(entries, {
        shared,
        "Short-ID": "A reason under an ID that is not snake_case.",
        short: "Too short.",
      }).invalid,
    ).toEqual([
      "reason Short-ID is prose of more than 20 characters under a snake_case ID",
      "reason short is prose of more than 20 characters under a snake_case ID",
      "reason Short-ID is used by no entry",
      "reason short is used by no entry",
    ])
  })

  it("keeps each entry on its own line, so adding or removing one is one line of the diff", () => {
    const text = ratchetLedgerText("probe", entries, { shared })
    const [first, second] = text.split("\n").filter((line) => line.startsWith("    ["))
    const joined = text.replace(`${first}\n${second}`, `${first} ${second?.trimStart()}`)
    expect(readRatchetLedger(joined, spec).invalid).toEqual([
      "4 entries take 3 whole entry lines; write each entry on its own line",
    ])
    const folded = text.replace(first ?? "", (first ?? "").replace('","', '",\n      "'))
    expect(readRatchetLedger(folded, spec).invalid).toEqual([
      "4 entries take 3 whole entry lines; write each entry on its own line",
    ])
  })

  it("holds the ledger at its pinned sizes until C0-f", () => {
    const pinned = (pin: NonNullable<RatchetLedgerSpec["pinned"]>) =>
      read(entries, { shared }, { ...spec, pinned: pin }).invalid
    expect(pinned({ entries: 4, count: 7, scope: "all" })).toEqual([])
    expect(pinned({ entries: 3, count: 5, scope: "debt" })).toEqual([])
    expect(pinned({ entries: 5, count: 6, scope: "all" })).toEqual([
      "the registry pins the ledger at 5 entries, not 4: lower the pin as entries go, never raise it",
      "the registry pins the ledger at 6 counted findings, not 7: lower the pin as findings go, never raise it",
    ])
    expect(pinned({ count: 7, scope: "debt" })).toEqual([
      "the registry pins the debt (entries until a slice) at 7 counted findings, not 5: lower the pin as findings go, never raise it",
    ])
  })

  it("leaves the reasons of a code ledger to its own check, where a code may repeat", () => {
    const codes = { ...spec, reasons: "code" as const }
    const coded = [
      ["a.ts", "copy", 2, "design", "package_script:tool"],
      ["b.ts", "copy", 1, "design", "package_script:tool"],
      ["c.ts", "copy", 1, "CN-1", "#missing"],
    ]
    expect(readRatchetLedger(ratchetLedgerText("probe", coded), codes)).toEqual({
      entries: [
        { subject: "a.ts", rule: "copy", count: 2, until: "design", reason: "package_script:tool" },
        { subject: "b.ts", rule: "copy", count: 1, until: "design", reason: "package_script:tool" },
        { subject: "c.ts", rule: "copy", count: 1, until: "CN-1", reason: "#missing" },
      ],
      invalid: [],
    })
  })
})

describe("ratchet ledger judge", () => {
  it("fails a finding above its entry and an entry above its findings, and holds the rest", () => {
    const comparison = compareRatchetLedger(
      [entry("a.ts", "copy", 2), entry("b.ts", "copy", 2), entry("c.ts", "copy", 1)],
      [
        { subject: "a.ts", rule: "copy", count: 2 },
        { subject: "b.ts", rule: "copy", count: 3 },
        { subject: "d.ts", rule: "copy", count: 1 },
      ],
      spec,
    )
    expect(comparison).toEqual({
      new: [
        { ledger: "probe", subject: "b.ts", rule: "copy", listed: 2, found: 3 },
        { ledger: "probe", subject: "d.ts", rule: "copy", listed: 0, found: 1 },
      ],
      stale: [{ ledger: "probe", subject: "c.ts", rule: "copy", listed: 1, found: 0 }],
      hard: [],
      spare: [],
      held: [{ ledger: "probe", subject: "a.ts", rule: "copy", listed: 2, found: 2 }],
    })
  })

  it("adds up the findings of one key and counts a presence rule once", () => {
    const comparison = compareRatchetLedger(
      [entry("a.ts b.ts", "edge", 1), entry("a.ts c.ts", "edge", 1), entry("a.ts", "copy", 2)],
      [
        { subject: "a.ts b.ts", rule: "edge", count: 1 },
        { subject: "a.ts b.ts", rule: "edge", count: 1 },
        { subject: "a.ts", rule: "copy", count: 1 },
        { subject: "a.ts", rule: "copy", count: 1 },
        { subject: "a.ts d.ts", rule: "edge", count: 3 },
      ],
      spec,
    )
    expect(comparison.held.map(({ subject, rule }) => `${subject} ${rule}`)).toEqual([
      "a.ts copy",
      "a.ts b.ts edge",
    ])
    expect(comparison.stale).toEqual([
      { ledger: "probe", subject: "a.ts c.ts", rule: "edge", listed: 1, found: 0 },
    ])
    expect(comparison.new).toEqual([
      { ledger: "probe", subject: "a.ts d.ts", rule: "edge", listed: 0, found: 1 },
    ])
  })

  it("passes findings under a cap with the room left, and fails above it or with none left", () => {
    const comparison = compareRatchetLedger(
      [entry("a.ts", "budget", 3), entry("b.ts", "budget", 3), entry("c.ts", "budget", 3)],
      [
        { subject: "a.ts", rule: "budget", count: 1 },
        { subject: "b.ts", rule: "budget", count: 4 },
        { subject: "d.ts", rule: "budget", count: 3 },
      ],
      spec,
    )
    expect(comparison).toEqual({
      new: [
        { ledger: "probe", subject: "b.ts", rule: "budget", listed: 3, found: 4 },
        { ledger: "probe", subject: "d.ts", rule: "budget", listed: 0, found: 3 },
      ],
      stale: [{ ledger: "probe", subject: "c.ts", rule: "budget", listed: 3, found: 0 }],
      hard: [],
      spare: [{ ledger: "probe", subject: "a.ts", rule: "budget", listed: 3, found: 1 }],
      held: [],
    })
  })

  it("fails every finding of a hard rule, which no entry allows", () => {
    const comparison = compareRatchetLedger(
      [entry("a.ts", "owner_once", 2)],
      [
        { subject: "a.ts", rule: "owner_once", count: 2 },
        { subject: "b.ts", rule: "owner_once", count: 0 },
      ],
      spec,
    )
    expect(comparison).toEqual({
      new: [],
      stale: [],
      hard: [
        { ledger: "probe", subject: "a.ts", rule: "owner_once", listed: 0, found: 2 },
        { ledger: "probe", subject: "b.ts", rule: "owner_once", listed: 0, found: 0 },
      ],
      spare: [],
      held: [],
    })
  })

  it("refuses a finding of a rule the ledger does not name", () => {
    expect(() =>
      compareRatchetLedger([], [{ subject: "a.ts", rule: "copies", count: 1 }], spec),
    ).toThrow("RATCHET_RULE_UNKNOWN: probe has no rule copies")
  })

  it("judges a ledger with its own entry check, and without readable entries only hard findings", () => {
    const findings = [
      { subject: "a.ts", rule: "copy", count: 3 },
      { subject: "b.ts", rule: "owner_once", count: 2 },
    ]
    const text = ratchetLedgerText("probe", entries, { shared })
    expect(
      judgeRatchetLedger(text, spec, findings, ({ subject, until }) =>
        until === "AX-2a" ? `${subject}: AX-2a has ended` : undefined,
      ),
    ).toEqual({
      new: [{ ledger: "probe", subject: "a.ts", rule: "copy", listed: 2, found: 3 }],
      stale: [
        { ledger: "probe", subject: "a.ts b.ts", rule: "edge", listed: 1, found: 0 },
        { ledger: "probe", subject: "b.ts", rule: "budget", listed: 3, found: 0 },
        { ledger: "probe", subject: "c.ts d.ts", rule: "edge", listed: 1, found: 0 },
      ],
      hard: [{ ledger: "probe", subject: "b.ts", rule: "owner_once", listed: 0, found: 2 }],
      invalid: [{ ledger: "probe", problem: "b.ts: AX-2a has ended" }],
    })
    expect(judgeRatchetLedger("{", spec, findings)).toEqual({
      new: [],
      stale: [],
      hard: [{ ledger: "probe", subject: "b.ts", rule: "owner_once", listed: 0, found: 2 }],
      invalid: [{ ledger: "probe", problem: expect.stringMatching(/^invalid JSON: /u) }],
    })
  })
})
