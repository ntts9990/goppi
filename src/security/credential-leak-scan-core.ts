// The scan itself, self-contained: no imports and no host global but `Buffer`, so
// scripts/generate-credential-leak-scan-source.ts can transpile this file into the program text a
// gateway embeds (credential-leak-scan-source.generated.ts). Import it through
// credential-leak-scan.ts.

export type CredentialLeakScanResult =
  | Readonly<{ status: "clean"; hit: false }>
  | Readonly<{ status: "credential_detected"; hit: true }>
  | Readonly<{ status: "scan_failed" }>

/**
 * Shortest secret this scan will look for. A shorter value is common enough in ordinary
 * text that matching it would report leaks that never happened.
 */
export const CREDENTIAL_LEAK_MINIMUM_LENGTH = 16

/**
 * Whether the scan looks for this secret at all: at least `CREDENTIAL_LEAK_MINIMUM_LENGTH`
 * characters once its surrounding whitespace is trimmed. A caller that must withhold every value it
 * holds refuses one the scan would pass over.
 */
export function credentialLeakScannable(secret: string): boolean {
  return secret.trim().length >= CREDENTIAL_LEAK_MINIMUM_LENGTH
}

/**
 * Value-based leak detection for resolved credentials, and the one owner of the forms a leak
 * takes. Receipt normalization redacts arguments by name and shape, so it cannot see a resolved
 * key that a candidate echoed into its own output; this looks for the values themselves.
 *
 * Each source is searched as the bytes it holds, within its own view: a process stream as the
 * bytes it wrote, so a credential between bytes that are not UTF-8 is found as well, and a caller
 * passes text as its UTF-8 encoding. Each source is read in six views, built by single passes over
 * its bytes, so no view eats a character another one keeps: as written; decoded, with two layers
 * of JSON string escapes (RFC 8259, 7) and percent-encoding (RFC 3986, 2.1) undone, the second for a
 * tool's escaped output inside Pi's JSON lines; decoded without line breaks; decoded without line
 * breaks and terminal escape sequences (ECMA-48); decoded with only its letters and digits; and the
 * data columns of the hex and character dumps in it. In every view letters match in any case.
 *
 * The forms looked for, for each value and for each part of it between dots that is long enough to
 * scan for (an `id.secret` key's two halves), are the value; its base64 (RFC 4648, 4 and 5) wherever
 * the value starts in the encoded bytes, without the characters that also encode the bytes around
 * it; its hex; and its UTF-16 in either byte order. The value cut short by up to three characters
 * at either end is looked for too, down to the minimum length. The last two views are searched for
 * those forms' letters and digits, so a value split by spaces, punctuation, zero-width or
 * soft-hyphen characters, written as spaced hex or dumped by `xxd`, `hexdump -C` or `od` is found
 * as well. A value split where one
 * source ends and the next begins, either way round, is found too: callers pass a process's stdout
 * and stderr next to each other.
 *
 * Surrounding whitespace is stripped before anything else, so every form is built from the value a
 * caller would actually send. Encoding an untrimmed value would produce forms that no leak could
 * ever contain.
 *
 * Other forms are not found: a value cut shorter, split by other text or across more than two
 * sources, encoded in another encoding, or encrypted. The function performs no I/O and no logging
 * and never throws: it distinguishes clean output, a credential hit and a scan that could not
 * finish, never which source or which form matched. At a source boundary, each transformed view is
 * joined directly and the raw join admits the full 36-fold expansion of two JSON escape layers. An
 * unbounded terminal sequence whose introducer was cut from that raw join makes the result
 * `scan_failed`; it is never guessed clean. A secret shorter than
 * `CREDENTIAL_LEAK_MINIMUM_LENGTH` characters after trimming, an empty one included, is too short to
 * scan for without reporting false leaks and adds nothing to look for; credential resolution and
 * the Docker Pi pod refuse such a value before a runner starts. Memory stays within a few copies of
 * the largest source and time grows with the total size of the sources.
 */
export function scanForCredentialLeak(
  secrets: readonly string[],
  sources: readonly Uint8Array[],
): CredentialLeakScanResult {
  try {
    const needles = credentialNeedles(secrets)
    if (needles.forms.length === 0) return scanResult("clean")
    let previous: SourceScan | undefined
    for (const source of sources) {
      const scanned = scanSource(needles, source)
      if (scanned.status === "hit") return scanResult("credential_detected")
      if (previous !== undefined) {
        let uncertain = false
        for (const pair of [
          [previous, scanned],
          [scanned, previous],
        ] as const) {
          if (scanBoundaryViews(needles, pair[0], pair[1])) return scanResult("credential_detected")
          const leftTail = pair[0].source.subarray(-needles.boundaryReach)
          const rightHead = pair[1].source.subarray(0, needles.boundaryReach)
          const joined = scanSource(needles, Buffer.concat([leftTail, rightHead]))
          if (joined.status === "hit") return scanResult("credential_detected")
          const leftStartWasCut = pair[0].source.length > leftTail.length
          const rightEndWasCut = pair[1].source.length > rightHead.length
          const tailStartsInsideSequence =
            leftStartWasCut && pair[0].terminalOpen && !terminalOpenAfterSupportedDecoding(leftTail)
          if (tailStartsInsideSequence || (rightEndWasCut && joined.terminalOpen)) uncertain = true
        }
        if (uncertain) return { status: "scan_failed" }
      }
      previous = scanned
    }
    return scanResult("clean")
  } catch {
    return { status: "scan_failed" }
  }
}

function scanResult(
  status: "clean" | "credential_detected",
): Extract<CredentialLeakScanResult, { status: typeof status }> {
  return Object.freeze({ status, hit: status === "credential_detected" }) as Extract<
    CredentialLeakScanResult,
    { status: typeof status }
  >
}

/** The six views of a source, in the order each one is built and searched. */
const VIEWS = ["written", "decoded", "unescaped", "unwrapped", "alphanumeric", "dumped"] as const
type View = (typeof VIEWS)[number]

/**
 * What the views are searched for, lower-cased: every form, and the letters and digits of each
 * form for the alphanumeric and dump views.
 */
type Needles = Readonly<{
  forms: readonly Buffer[]
  alphanumeric: readonly Buffer[]
  viewReach: number
  boundaryReach: number
}>

function credentialNeedles(secrets: readonly string[]): Needles {
  const forms = new Map<string, Buffer>()
  const alphanumeric = new Map<string, Buffer>()
  const add = (form: Buffer) => {
    const folded = lowerCased(form)
    forms.set(folded.toString("latin1"), folded)
    const letters = lettersAndDigits(folded)
    if (letters.length >= CREDENTIAL_LEAK_MINIMUM_LENGTH)
      alphanumeric.set(letters.toString("latin1"), letters)
  }
  for (const secret of secrets) {
    if (!credentialLeakScannable(secret)) continue
    const value = secret.trim()
    const parts = value.split(".").filter((part) => credentialLeakScannable(part))
    for (const whole of new Set([value, ...parts])) for (const form of valueForms(whole)) add(form)
    const partial = Math.max(CREDENTIAL_LEAK_MINIMUM_LENGTH, value.length - 3)
    if (partial < value.length) {
      add(Buffer.from(value.slice(0, partial), "utf8"))
      add(Buffer.from(value.slice(-partial), "utf8"))
    }
  }
  const keptForms = withoutSuperstrings([...forms.values()])
  const keptAlphanumeric = withoutSuperstrings([...alphanumeric.values()])
  const longest = Math.max(0, ...keptForms.map((needle) => needle.length))
  const longestAlphanumeric = Math.max(0, ...keptAlphanumeric.map((needle) => needle.length))
  return {
    forms: keptForms,
    alphanumeric: keptAlphanumeric,
    viewReach: Math.max(longest, longestAlphanumeric),
    // Two supported JSON escape layers can each expand one byte to six. Twelve extra bytes admit
    // a surrogate pair or another transform token split exactly at the source boundary.
    boundaryReach: longest * 36 + 12,
  }
}

/** The needles that hold no other needle: a text holding a longer one holds the shorter too. */
function withoutSuperstrings(needles: readonly Buffer[]): readonly Buffer[] {
  return needles.filter(
    (needle) => !needles.some((other) => other !== needle && needle.includes(other)),
  )
}

/** A value as written, its base64 from each of the three offsets in both alphabets, hex, UTF-16. */
function valueForms(value: string): readonly Buffer[] {
  const bytes = Buffer.from(value, "utf8")
  const utf16 = Buffer.from(value, "utf16le")
  return [
    bytes,
    ...[0, 1, 2].flatMap((offset) => base64Core(bytes, offset)),
    Buffer.from(bytes.toString("hex"), "latin1"),
    utf16,
    Buffer.from(utf16).swap16(),
  ]
}

/**
 * The base64 characters that encode only the value, when `offset` bytes of a 3-byte group come
 * before it, in the standard and the URL-safe alphabet. The first characters also encode the bytes
 * before it and, unless the value ends a group, the last one the bytes after it.
 */
function base64Core(value: Buffer, offset: number): readonly Buffer[] {
  const encoded = Buffer.concat([Buffer.alloc(offset), value])
    .toString("base64")
    .replace(/=+$/u, "")
  const core = encoded.slice(
    Math.ceil((offset * 4) / 3),
    (offset + value.length) % 3 === 0 ? encoded.length : -1,
  )
  return [core, core.replaceAll("+", "-").replaceAll("/", "_")].map((text) =>
    Buffer.from(text, "latin1"),
  )
}

/**
 * Builds and searches one source's views one at a time in one scratch buffer. Besides the source,
 * a scan holds its decoded bytes and the scratch buffer, each no larger than the source.
 */
type BoundaryView = Readonly<{ prefix: Buffer; suffix: Buffer }>
type SourceScan = Readonly<{
  status: "clean" | "hit"
  source: Buffer
  views: Readonly<Record<View, BoundaryView>>
  terminalOpen: boolean
}>

function scanSource(needles: Needles, source: Uint8Array): SourceScan {
  const bytes = Buffer.from(source.buffer, source.byteOffset, source.byteLength)
  const scratch = Buffer.allocUnsafe(bytes.length)
  const views = {} as Record<View, BoundaryView>
  const search = (view: View, text: Buffer): boolean => {
    views[view] = boundaryView(text, needles.viewReach)
    return contains(text, LETTERS_ONLY.has(view) ? needles.alphanumeric : needles.forms)
  }
  if (search("written", lowerCased(bytes, scratch))) return sourceScan("hit", bytes, views, false)
  const decoded = escapesDecoded(escapesDecoded(bytes, scratch))
  const terminalOpen = terminalSequenceOpenAtEnd(decoded)
  if (
    search("decoded", lowerCased(decoded, scratch)) ||
    search("unescaped", withoutTerminalEscapes(decoded, scratch)) ||
    search("unwrapped", withoutLineBreaks(decoded, scratch)) ||
    search("alphanumeric", lettersAndDigits(decoded, scratch)) ||
    search("dumped", dumpColumns(decoded, scratch))
  )
    return sourceScan("hit", bytes, views, terminalOpen)
  return sourceScan("clean", bytes, views, terminalOpen)
}

function sourceScan(
  status: "clean" | "hit",
  source: Buffer,
  views: Readonly<Record<View, BoundaryView>>,
  terminalOpen: boolean,
): SourceScan {
  return { status, source, views, terminalOpen }
}

function boundaryView(text: Buffer, reach: number): BoundaryView {
  return {
    prefix: Buffer.from(text.subarray(0, reach)),
    suffix: Buffer.from(text.subarray(-reach)),
  }
}

function scanBoundaryViews(needles: Needles, left: SourceScan, right: SourceScan): boolean {
  return VIEWS.some((view) =>
    contains(
      Buffer.concat([left.views[view].suffix, right.views[view].prefix]),
      LETTERS_ONLY.has(view) ? needles.alphanumeric : needles.forms,
    ),
  )
}

function terminalOpenAfterSupportedDecoding(source: Buffer): boolean {
  const scratch = Buffer.allocUnsafe(source.length)
  return terminalSequenceOpenAtEnd(escapesDecoded(escapesDecoded(source, scratch)))
}

/** The views searched for the letters and digits of the forms rather than the forms. */
const LETTERS_ONLY: ReadonlySet<View> = new Set(["alphanumeric", "dumped"])

function contains(text: Buffer, needles: readonly Buffer[]): boolean {
  return needles.some((needle) => text.indexOf(needle) >= 0)
}

/** Each byte with ASCII letters lower-cased, and whether it is an ASCII letter or digit. */
const LOWER = Uint8Array.from({ length: 256 }, (_, byte) =>
  byte >= 0x41 && byte <= 0x5a ? byte | 0x20 : byte,
)
const LETTER_OR_DIGIT = Uint8Array.from({ length: 256 }, (_, byte) =>
  /[0-9A-Za-z]/u.test(String.fromCharCode(byte)) ? 1 : 0,
)
const BACKSLASH = 0x5c
const PERCENT = 0x25
const ESC = 0x1b
const BEL = 0x07
const CR = 0x0d
const LF = 0x0a

/** The value of each hex digit byte, or -1. */
const HEX_DIGIT = Int8Array.from({ length: 256 }, (_, byte) =>
  byte >= 0x30 && byte <= 0x39
    ? byte - 0x30
    : byte >= 0x41 && byte <= 0x46
      ? byte - 0x37
      : byte >= 0x61 && byte <= 0x66
        ? byte - 0x57
        : -1,
)
/** The byte each JSON short escape stands for, by the byte after its backslash (RFC 8259, 7). */
const SHORT_ESCAPES: ReadonlyMap<number, number> = new Map(
  (
    [
      ['"', 0x22],
      ["\\", 0x5c],
      ["/", 0x2f],
      ["b", 0x08],
      ["f", 0x0c],
      ["n", 0x0a],
      ["r", 0x0d],
      ["t", 0x09],
    ] as const
  ).map(([character, byte]) => [character.charCodeAt(0), byte]),
)

/**
 * One layer of JSON string escapes and percent-encoding undone, in one pass that never writes more
 * bytes than it reads. A `\uXXXX` pair of surrogates is one character and a lone surrogate U+FFFD,
 * as UTF-8. A backslash right after ESC ends a control string (ST), so it is no JSON escape.
 */
function escapesDecoded(input: Buffer, output = Buffer.allocUnsafe(input.length)): Buffer {
  let written = 0
  let at = 0
  while (at < input.length) {
    const byte = input[at] as number
    if (byte === BACKSLASH && input[at - 1] !== ESC) {
      const short = SHORT_ESCAPES.get(input[at + 1] ?? -1)
      if (short !== undefined) {
        output[written++] = short
        at += 2
        continue
      }
      const unit = codeUnit(input, at)
      if (unit >= 0) {
        at += 6
        let codePoint = unit >= 0xd800 && unit <= 0xdfff ? 0xfffd : unit
        const low = unit >= 0xd800 && unit <= 0xdbff ? codeUnit(input, at) : -1
        if (low >= 0xdc00 && low <= 0xdfff) {
          codePoint = 0x10000 + ((unit - 0xd800) << 10) + (low - 0xdc00)
          at += 6
        }
        written = utf8Written(output, written, codePoint)
        continue
      }
    } else if (byte === PERCENT) {
      const high = HEX_DIGIT[input[at + 1] ?? 0] as number
      const low = HEX_DIGIT[input[at + 2] ?? 0] as number
      if (high >= 0 && low >= 0) {
        output[written++] = (high << 4) | low
        at += 3
        continue
      }
    }
    output[written++] = byte
    at += 1
  }
  return output.subarray(0, written)
}

/** The code unit of a `\uXXXX` escape starting at `at`, or -1. */
function codeUnit(input: Buffer, at: number): number {
  if (input[at] !== BACKSLASH || input[at + 1] !== 0x75 || at + 5 >= input.length) return -1
  let unit = 0
  for (let digit = at + 2; digit < at + 6; digit += 1) {
    const value = HEX_DIGIT[input[digit] as number] as number
    if (value < 0) return -1
    unit = (unit << 4) | value
  }
  return unit
}

function utf8Written(output: Buffer, at: number, codePoint: number): number {
  let next = at
  if (codePoint < 0x80) output[next++] = codePoint
  else if (codePoint < 0x800) {
    output[next++] = 0xc0 | (codePoint >> 6)
    output[next++] = 0x80 | (codePoint & 0x3f)
  } else if (codePoint < 0x10000) {
    output[next++] = 0xe0 | (codePoint >> 12)
    output[next++] = 0x80 | ((codePoint >> 6) & 0x3f)
    output[next++] = 0x80 | (codePoint & 0x3f)
  } else {
    output[next++] = 0xf0 | (codePoint >> 18)
    output[next++] = 0x80 | ((codePoint >> 12) & 0x3f)
    output[next++] = 0x80 | ((codePoint >> 6) & 0x3f)
    output[next++] = 0x80 | (codePoint & 0x3f)
  }
  return next
}

/**
 * The bytes a terminal draws, lower-cased: without line breaks and without ECMA-48 (5th ed.)
 * escape sequences in their 7-bit form, a control sequence (5.4: `ESC [`, parameter bytes
 * 0x30-0x3F, intermediate bytes 0x20-0x2F, a final byte 0x40-0x7E), a control string (5.6: `ESC P`,
 * `X`, `]`, `^` or `_`, ended by ST or, as xterm also accepts, BEL) or another escape sequence
 * (intermediate bytes, then a final byte 0x30-0x7E). An ESC that starts none of them is dropped
 * alone. One pass: a control string's scan stops at the next ESC, where the following sequence
 * starts.
 */
function withoutTerminalEscapes(input: Buffer, output = Buffer.allocUnsafe(input.length)): Buffer {
  let written = 0
  let at = 0
  while (at < input.length) {
    const byte = input[at] as number
    if (byte === ESC) at = escapeSequenceEnd(input, at)
    else {
      if (byte !== CR && byte !== LF) output[written++] = LOWER[byte] as number
      at += 1
    }
  }
  return output.subarray(0, written)
}

/** Where the escape sequence that starts with the ESC at `at` ends, or the byte after that ESC. */
function escapeSequenceEnd(input: Buffer, at: number): number {
  const introducer = input[at + 1]
  let end = at + 1
  if (introducer === 0x5b) {
    end = at + 2
    while (inRange(input[end], 0x30, 0x3f)) end += 1
    while (inRange(input[end], 0x20, 0x2f)) end += 1
    return inRange(input[end], 0x40, 0x7e) ? end + 1 : at + 1
  }
  if (introducer !== undefined && CONTROL_STRING_INTRODUCERS.has(introducer))
    return controlStringEnd(input, at)
  while (inRange(input[end], 0x20, 0x2f)) end += 1
  return inRange(input[end], 0x30, 0x7e) ? end + 1 : at + 1
}

/** Whether this source ends while the terminal parser is waiting for an escape sequence to finish. */
function terminalSequenceOpenAtEnd(input: Buffer): boolean {
  let at = 0
  while (at < input.length) {
    if (input[at] !== ESC) {
      at += 1
      continue
    }
    const introducer = input[at + 1]
    if (introducer === undefined) return true
    if (introducer === 0x5b) {
      let end = at + 2
      while (inRange(input[end], 0x30, 0x3f)) end += 1
      while (inRange(input[end], 0x20, 0x2f)) end += 1
      if (end === input.length) return true
      at = inRange(input[end], 0x40, 0x7e) ? end + 1 : at + 1
      continue
    }
    if (CONTROL_STRING_INTRODUCERS.has(introducer)) {
      let end = at + 2
      while (end < input.length && input[end] !== BEL && input[end] !== ESC) end += 1
      if (end === input.length) return true
      if (input[end] === BEL) {
        at = end + 1
        continue
      }
      if (input[end + 1] === undefined) return true
      at = input[end + 1] === BACKSLASH ? end + 2 : at + 1
      continue
    }
    let end = at + 1
    while (inRange(input[end], 0x20, 0x2f)) end += 1
    if (end === input.length) return true
    at = inRange(input[end], 0x30, 0x7e) ? end + 1 : at + 1
  }
  return false
}

/** `ESC P`, `X`, `]`, `^` and `_` open DCS, SOS, OSC, PM and APC (ECMA-48, 5.6). */
const CONTROL_STRING_INTRODUCERS = new Set([0x50, 0x58, 0x5d, 0x5e, 0x5f])

function controlStringEnd(input: Buffer, at: number): number {
  let end = at + 2
  while (end < input.length && input[end] !== BEL && input[end] !== ESC) end += 1
  if (input[end] === BEL) return end + 1
  return input[end] === ESC && input[end + 1] === BACKSLASH ? end + 2 : at + 1
}

function inRange(byte: number | undefined, low: number, high: number): boolean {
  return byte !== undefined && byte >= low && byte <= high
}

/** The bytes without line breaks, lower-cased. */
function withoutLineBreaks(input: Buffer, output = Buffer.allocUnsafe(input.length)): Buffer {
  let written = 0
  for (let at = 0; at < input.length; at += 1) {
    const byte = input[at] as number
    if (byte !== CR && byte !== LF) output[written++] = LOWER[byte] as number
  }
  return output.subarray(0, written)
}

/** The bytes with ASCII letters lower-cased. */
function lowerCased(input: Buffer, output = Buffer.allocUnsafe(input.length)): Buffer {
  for (let at = 0; at < input.length; at += 1) output[at] = LOWER[input[at] as number] as number
  return output.subarray(0, input.length)
}

/**
 * The data columns of hex and character dumps, letters and digits only, lower-cased. On each line
 * that starts with an offset (six or more hex digits, a colon allowed) followed by more columns, the
 * hex groups of two to eight digits or single characters after it, up to the first other column,
 * such as the printable column `xxd` and `hexdump -C` add: so `xxd`, `xxd -g1`, `hexdump -C`,
 * `od -tx1` and `od -c` read as the bytes or characters they dump. Other lines add nothing.
 */
function dumpColumns(input: Buffer, output = Buffer.allocUnsafe(input.length)): Buffer {
  let written = 0
  let at = 0
  while (at < input.length) {
    const found = input.indexOf(LF, at)
    const end = found < 0 ? input.length : found
    let next = skipBlanks(input, at, end)
    const offsetStart = next
    while (next < end && (HEX_DIGIT[input[next] as number] as number) >= 0) next += 1
    if (next - offsetStart >= 6) {
      if (input[next] === 0x3a) next += 1
      while (next < end && (input[next] === 0x20 || input[next] === 0x09)) {
        next = skipBlanks(input, next, end)
        const tokenStart = next
        while (next < end && input[next] !== 0x20 && input[next] !== 0x09) next += 1
        if (!dumpDataToken(input, tokenStart, next)) break
        for (let byte = tokenStart; byte < next; byte += 1)
          if (LETTER_OR_DIGIT[input[byte] as number] === 1)
            output[written++] = LOWER[input[byte] as number] as number
      }
    }
    at = end + 1
  }
  return output.subarray(0, written)
}

function skipBlanks(input: Buffer, from: number, end: number): number {
  let at = from
  while (at < end && (input[at] === 0x20 || input[at] === 0x09)) at += 1
  return at
}

/** One character, as `od -c` writes, or a group of two to eight hex digits. */
function dumpDataToken(input: Buffer, start: number, end: number): boolean {
  const length = end - start
  if (length === 1) return true
  if (length < 2 || length > 8 || length % 2 !== 0) return false
  for (let at = start; at < end; at += 1)
    if ((HEX_DIGIT[input[at] as number] as number) < 0) return false
  return true
}

/** Only the ASCII letters, lower-cased, and digits. */
function lettersAndDigits(input: Buffer, output = Buffer.allocUnsafe(input.length)): Buffer {
  let written = 0
  for (let at = 0; at < input.length; at += 1) {
    const byte = input[at] as number
    if (LETTER_OR_DIGIT[byte] === 1) output[written++] = LOWER[byte] as number
  }
  return output.subarray(0, written)
}
