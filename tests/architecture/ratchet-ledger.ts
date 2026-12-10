import { compareText } from "../../scripts/architecture-metrics/common.js"

/**
 * One format and one judge for the ledgers of allowed findings that only shrink (r13 C0-h-2).
 *
 * A ledger file is `{"schema": "goppi.ratchet_ledger.v1", "ledger": <ID>, "reasons"?: {...},
 * "entries": [...]}`, with one entry per line: `[subject, rule, count, until, reason]`.
 * - subject: a path, or several parts joined by one space, such as an edge's two files.
 * - rule: a rule of the ledger's registry entry. A hard rule fails on every finding and takes no
 *   entry.
 * - count: a positive integer; 1 for a presence rule.
 * - until: `design` for an exception by design, or the slice that removes the debt: a plan ID such
 *   as C4.1, AX-2a or E4b-2+E4c-2, whose first word holds a digit, then optional words.
 * - reason: prose of more than 20 characters, or `#<id>` of a text in `reasons` that several
 *   entries share; the same prose twice is refused. A ledger of verified codes checks its reasons
 *   itself, and a code may repeat.
 * Entries sort strictly by subject, then rule, in UTF-16 code units, so each key has one entry.
 *
 * Detectors report `{ subject, rule, count }` findings; findings with one key add up. As in
 * ESLint's bulk suppressions and dependency-cruiser's shrink-only baseline, a finding above its
 * entry is new, an entry above its findings is stale, and both fail: the checks never rewrite a
 * ledger, so a fixed finding is removed by hand, as ArchUnit's store with updates disabled.
 *
 * The judge compares one tree with its own ledger. Until C0-f compares the ledger with the merge
 * base's, two changes pass it: trading an entry for another of the same size under a pin, and adding
 * a finding together with its entry in one change.
 */
export type RatchetMode =
  /** New above the entry's count, stale below it. */
  | "exact"
  /** Any number of findings counts once: an edge between two files, an unreachable file. */
  | "present"
  /** New above the cap; below it the room is spare, and stale only when nothing is found. */
  | "cap"
  /** Every finding fails, and an entry for the rule is invalid. */
  | "hard"

/** A ledger's registry entry: where the file is, and how its rules and fields are read. */
export type RatchetLedgerSpec = Readonly<{
  /** The ID the file names in `ledger`, so a file read as another ledger fails. */
  ledger: string
  /** The file, relative to the repository root. */
  path: string
  rules: Readonly<Record<string, RatchetMode>>
  /** A closed vocabulary for `until`; without one, `design` or a slice name. */
  until?: readonly string[]
  /** `code`: the reasons are codes the ledger's own check verifies, and they may repeat. */
  reasons?: "code"
  /**
   * Reviewed sizes the ledger must equal until C0-f checks it against the merge base: its entries
   * and the sum of their counts, over all entries or over the debt (until a slice).
   */
  pinned?: Readonly<{ entries?: number; count?: number; scope: "all" | "debt" }>
}>

export type RatchetEntry = Readonly<{
  subject: string
  rule: string
  count: number
  until: string
  /** The prose, with a `#<id>` reference already resolved. */
  reason: string
}>

export type RatchetFinding = Readonly<{ subject: string; rule: string; count: number }>

export type RatchetCount = Readonly<{
  ledger: string
  subject: string
  rule: string
  listed: number
  found: number
}>

export type RatchetComparison = Readonly<{
  /** Findings above their entry, or of a key no entry lists. */
  new: readonly RatchetCount[]
  /** Entries above their findings: lower or remove them. */
  stale: readonly RatchetCount[]
  /** Findings of a hard rule. */
  hard: readonly RatchetCount[]
  /** Cap entries above their findings: the room left under the cap. */
  spare: readonly RatchetCount[]
  /** Entries their findings meet exactly. */
  held: readonly RatchetCount[]
}>

/** A problem of a ledger's text, envelope, entries, reasons or pinned sizes. */
export type RatchetProblem = Readonly<{ ledger: string; problem: string }>

/** Each verdict lists its failures and is empty when it holds. */
export type RatchetVerdicts = Readonly<{
  new: readonly RatchetCount[]
  stale: readonly RatchetCount[]
  hard: readonly RatchetCount[]
  invalid: readonly RatchetProblem[]
}>

const schema = "goppi.ratchet_ledger.v1"
const envelopeKeys = ["schema", "ledger", "reasons", "entries"]
/** A whole entry on one line of the file, as the formatter keeps it at its 320-column width. */
const entryLine = /^ {4}\[.*\],?$/u
const reasonId = /^[a-z][a-z0-9_]*$/u
const sliceName = /^[A-Z][A-Za-z]*-?[0-9][A-Za-z0-9.+-]*(?: \S+)*$/u

/**
 * The entries of tuple shape, or undefined without a ledger envelope; each problem of the text, the
 * envelope, an entry, the reasons, the layout or the pinned sizes goes to `invalid`.
 */
export function readRatchetLedger(
  text: string,
  spec: RatchetLedgerSpec,
): Readonly<{ entries: readonly RatchetEntry[] | undefined; invalid: readonly string[] }> {
  let ledger: unknown
  try {
    ledger = JSON.parse(text)
  } catch (cause) {
    return { entries: undefined, invalid: [`invalid JSON: ${errorText(cause)}`] }
  }
  if (!isLedger(ledger, spec.ledger))
    return {
      entries: undefined,
      invalid: [
        `the ledger is {"schema": "${schema}", "ledger": "${spec.ledger}", "reasons"?: {...}, "entries": [...]} and nothing else`,
      ],
    }
  const invalid: string[] = []
  const reasons = new Map(Object.entries(ledger.reasons ?? {}))
  for (const [id, shared] of reasons)
    if (!reasonId.test(id) || !isProse(shared))
      invalid.push(`reason ${id} is prose of more than 20 characters under a snake_case ID`)
  const used = new Set<string>()
  // Each text of prose is written once in the file: a shared one in reasons, the rest in an entry.
  const written = new Map<string, number>()
  for (const shared of reasons.values())
    if (typeof shared === "string") written.set(shared, (written.get(shared) ?? 0) + 1)
  const entries: RatchetEntry[] = []
  for (const [index, item] of ledger.entries.entries()) {
    if (!isEntry(item)) {
      invalid.push(
        `entry ${index} is not a [subject, rule, count, until, reason] tuple: ${JSON.stringify(item)}`,
      )
      continue
    }
    const [subject, rule, count, until, reason] = item
    const at = `entry ${index} (${subject} ${rule})`
    const previous = entries.at(-1)
    if (
      previous !== undefined &&
      (compareText(previous.subject, subject) || compareText(previous.rule, rule)) >= 0
    )
      invalid.push(
        `${at} is not after (${previous.subject} ${previous.rule}); entries sort by subject, then rule, without duplicates`,
      )
    if (subject.split(" ").some((part) => part === "" || /\s/u.test(part)))
      invalid.push(`${at}: a subject joins its parts with one space`)
    const mode = modeOf(spec, rule)
    if (mode === undefined) invalid.push(`${at}: ${spec.ledger} has no rule ${rule}`)
    else if (mode === "hard")
      invalid.push(`${at}: ${rule} is a hard rule; remove the finding instead of listing it`)
    if (!Number.isSafeInteger(count) || count < 1)
      invalid.push(`${at}: the count is a positive integer`)
    else if (mode === "present" && count !== 1)
      invalid.push(`${at}: a presence rule counts 1, not ${count}`)
    if (!(spec.until?.includes(until) ?? (until === "design" || sliceName.test(until))))
      invalid.push(
        `${at}: until is ${spec.until === undefined ? "design or a slice name" : `one of ${spec.until.join(", ")}`}, not ${until}`,
      )
    let prose = reason
    if (spec.reasons !== "code") {
      if (reason.startsWith("#")) {
        used.add(reason.slice(1))
        const shared = reasons.get(reason.slice(1))
        if (typeof shared === "string") prose = shared
        else invalid.push(`${at}: reasons has no ${reason.slice(1)}`)
      } else {
        if (!isProse(reason))
          invalid.push(`${at}: the reason is prose of more than 20 characters or a #<id>`)
        written.set(reason, (written.get(reason) ?? 0) + 1)
      }
    }
    entries.push({ subject, rule, count, until, reason: prose })
  }
  for (const [prose, times] of written)
    if (times > 1)
      invalid.push(
        `a reason is written ${times} times; write it once in reasons and reference it as #<id>: ${prose}`,
      )
  for (const id of reasons.keys())
    if (!used.has(id)) invalid.push(`reason ${id} is used by no entry`)
  // One entry per line, so adding or removing one is one line of the diff.
  const lines = text.split("\n").filter((line) => entryLine.test(line)).length
  if (lines !== ledger.entries.length)
    invalid.push(
      `${ledger.entries.length} entries take ${lines} whole entry lines; write each entry on its own line`,
    )
  if (spec.pinned !== undefined) invalid.push(...pinProblems(spec.pinned, entries))
  return { entries, invalid }
}

/** Judges findings against well-formed entries, by key in subject, then rule order. */
export function compareRatchetLedger(
  entries: readonly RatchetEntry[],
  findings: readonly RatchetFinding[],
  spec: RatchetLedgerSpec,
): RatchetComparison {
  const found = new Map<string, RatchetFinding>()
  for (const finding of findings) {
    if (modeOf(spec, finding.rule) === undefined)
      throw new Error(`RATCHET_RULE_UNKNOWN: ${spec.ledger} has no rule ${finding.rule}`)
    const key = keyOf(finding)
    found.set(key, { ...finding, count: (found.get(key)?.count ?? 0) + finding.count })
  }
  // An entry of an unknown or a hard rule is invalid and allows nothing.
  const listed = new Map(
    entries
      .filter(({ rule }) => modeOf(spec, rule) !== undefined && modeOf(spec, rule) !== "hard")
      .map((entry) => [keyOf(entry), entry]),
  )
  const keys = new Map<string, Readonly<{ subject: string; rule: string }>>([...found, ...listed])
  const comparison: Record<keyof RatchetComparison, RatchetCount[]> = {
    new: [],
    stale: [],
    hard: [],
    spare: [],
    held: [],
  }
  for (const [key, { subject, rule }] of [...keys].sort(([left], [right]) =>
    compareText(left, right),
  )) {
    const mode = modeOf(spec, rule)
    const actual = mode === "present" ? (found.has(key) ? 1 : 0) : (found.get(key)?.count ?? 0)
    const allowed = listed.get(key)?.count ?? 0
    const verdict =
      mode === "hard"
        ? "hard"
        : actual > allowed
          ? "new"
          : actual === allowed
            ? "held"
            : mode === "cap" && actual > 0
              ? "spare"
              : "stale"
    comparison[verdict].push({ ledger: spec.ledger, subject, rule, listed: allowed, found: actual })
  }
  return comparison
}

/**
 * Reads a ledger, checks each entry with the ledger's own check, and compares it with the
 * findings. Without a readable ledger no finding can be judged against it: only hard findings,
 * which need no entry, and the problem are reported.
 */
export function judgeRatchetLedger(
  text: string,
  spec: RatchetLedgerSpec,
  findings: readonly RatchetFinding[],
  entryProblem?: (entry: RatchetEntry) => string | undefined,
): RatchetVerdicts {
  const { entries, invalid } = readRatchetLedger(text, spec)
  const problems = [...invalid]
  for (const entry of entries ?? []) {
    const problem = entryProblem?.(entry)
    if (problem !== undefined) problems.push(problem)
  }
  const comparison = compareRatchetLedger(entries ?? [], findings, spec)
  return {
    new: entries === undefined ? [] : comparison.new,
    stale: comparison.stale,
    hard: comparison.hard,
    invalid: problems.map((problem) => ({ ledger: spec.ledger, problem })),
  }
}

function pinProblems(
  { entries: pinnedEntries, count: pinnedCount, scope }: NonNullable<RatchetLedgerSpec["pinned"]>,
  entries: readonly RatchetEntry[],
): readonly string[] {
  const counted = entries.filter(({ until }) => scope === "all" || until !== "design")
  const total = counted.reduce((sum, { count }) => sum + count, 0)
  const what = scope === "all" ? "the ledger" : "the debt (entries until a slice)"
  const problems: string[] = []
  if (pinnedEntries !== undefined && counted.length !== pinnedEntries)
    problems.push(
      `the registry pins ${what} at ${pinnedEntries} entries, not ${counted.length}: lower the pin as entries go, never raise it`,
    )
  if (pinnedCount !== undefined && total !== pinnedCount)
    problems.push(
      `the registry pins ${what} at ${pinnedCount} counted findings, not ${total}: lower the pin as findings go, never raise it`,
    )
  return problems
}

function modeOf(spec: RatchetLedgerSpec, rule: string): RatchetMode | undefined {
  return Object.hasOwn(spec.rules, rule) ? spec.rules[rule] : undefined
}

function keyOf({ subject, rule }: Readonly<{ subject: string; rule: string }>): string {
  return `${subject}\u0000${rule}`
}

function isLedger(
  value: unknown,
  ledger: string,
): value is Readonly<{ reasons?: Readonly<Record<string, unknown>>; entries: readonly unknown[] }> {
  if (!isRecord(value)) return false
  const envelope: Readonly<{
    schema?: unknown
    ledger?: unknown
    reasons?: unknown
    entries?: unknown
  }> = value
  return (
    Object.keys(envelope).every((key) => envelopeKeys.includes(key)) &&
    envelope.schema === schema &&
    envelope.ledger === ledger &&
    (envelope.reasons === undefined || isRecord(envelope.reasons)) &&
    Array.isArray(envelope.entries)
  )
}

function isEntry(item: unknown): item is readonly [string, string, number, string, string] {
  return (
    Array.isArray(item) &&
    item.length === 5 &&
    typeof item[0] === "string" &&
    typeof item[1] === "string" &&
    typeof item[2] === "number" &&
    typeof item[3] === "string" &&
    typeof item[4] === "string"
  )
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isProse(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 20
}

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}
