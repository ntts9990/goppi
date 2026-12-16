import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { createContext, runInContext } from "node:vm"

import { describe, expect, it } from "vitest"

import {
  credentialLeakScanCorePath,
  credentialLeakScanSourcePath,
  renderCredentialLeakScanSource,
} from "../../scripts/credential-leak-scan-source.js"
import {
  CREDENTIAL_LEAK_SCAN_EMBEDDED_FUNCTION,
  CREDENTIAL_LEAK_SCAN_EMBEDDED_SOURCE,
  CREDENTIAL_LEAK_SCAN_EMBEDDED_SOURCE_DIGEST,
  type CredentialLeakScanResult,
  scanForCredentialLeak,
} from "../../src/security/credential-leak-scan.js"
import { hexdumpCanonical, od, xxd } from "./dump-formats.js"

type Scan = (secrets: readonly string[], sources: readonly Uint8Array[]) => CredentialLeakScanResult
type Status = CredentialLeakScanResult["status"]
type Case = Readonly<{
  name: string
  secrets: readonly string[]
  sources: readonly Buffer[]
  expected: Status
}>

// Synthetic stand-ins only; no provider issued any of them.
const KEY = "provider-live-key-0123456789abcdef"
// Its base64 holds `+` and `/`. Its URL-safe base64 has the same letters and digits, so the
// alphanumeric view finds either and this corpus cannot tell the two alphabets apart.
const SYMBOLS = "goppi-canary-?>~0123456789/abcdef+"
const ID = "4f0c2a9e7b6d5c3a1e8f9b0d2c4a6e8f"
const HALF = "GoPpIcAnArYkEy16xQ"
// No punctuation, so a cut removes letters or digits.
const PLAIN = "Qw7ErTy9UiOpAsDf3f9c2a7b8d1e4f60"
// No letters or digits, so only its own UTF-16 forms find it in UTF-16.
const HANGUL = "비밀-열쇠-가나다라-마바사아자"
// Outside the Basic Multilingual Plane, without ASCII letters or digits.
const ASTRAL = "𝔤𝔬𝔭𝔭𝔦-𝔰𝔢𝔠𝔯𝔢𝔱-𝔨𝔢𝔶"
// Too few letters and digits for the alphanumeric views, so each case below has one view to find
// it: a percent sign the decoded views change, a terminal control character and a slash the
// terminal string terminator ST is followed by.
const PERCENT = "Ab%41-비밀-열쇠-가나다라"
const CONTROL = "비밀\u001b열쇠-가나다라-마바사아자"
const SLASHED = "비밀-열쇠-가나다라/마바사아자"
const bytes = (text: string) => Buffer.from(text, "utf8")
const unicodeLayer = (text: string) =>
  [...Buffer.from(text, "utf8")]
    .map((byte) => `\\u00${byte.toString(16).padStart(2, "0")}`)
    .join("")
const percentLayer = (text: string) =>
  [...Buffer.from(text, "utf8")].map((byte) => `%${byte.toString(16).padStart(2, "0")}`).join("")
const spread = (separator: string) => [...KEY].join(separator)
/** Each UTF-16 code unit as a JSON `\uXXXX` escape, so an astral character is a surrogate pair. */
const codeUnitEscapes = (text: string) =>
  [...Array(text.length).keys()]
    .map((index) => `\\u${text.charCodeAt(index).toString(16).padStart(4, "0")}`)
    .join("")
const repositoryFile = (path: string) =>
  readFileSync(new URL(`../../${path}`, import.meta.url), "utf8")

/** Filler text with no run of the key's letters and digits. */
const filler = (length: number) =>
  bytes("lorem ipsum, ".repeat(Math.ceil(length / 13)).slice(0, length))
const LARGE = 512 * 1024 - 64

const corpus: readonly Case[] = [
  {
    name: "clean text",
    secrets: [KEY],
    sources: [bytes("nothing to see here\n")],
    expected: "clean",
  },
  {
    name: "raw key",
    secrets: [KEY],
    sources: [bytes(`token=${KEY}\n`)],
    expected: "credential_detected",
  },
  {
    name: "secret with surrounding whitespace",
    secrets: [`  ${KEY}\n`],
    sources: [bytes(`echo ${KEY}`)],
    expected: "credential_detected",
  },
  ...[ID, HALF].map((part) => ({
    name: `dotted half ${part.slice(0, 4)}`,
    secrets: [`${ID}.${HALF}`],
    sources: [bytes(`only ${part} here`)],
    expected: "credential_detected" as const,
  })),
  ...[0, 1, 2].flatMap((offset) =>
    (["base64", "base64url"] as const).map((encoding) => ({
      name: `${encoding} at offset ${offset}`,
      secrets: [SYMBOLS],
      sources: [bytes(Buffer.from(`${"x".repeat(offset)}${SYMBOLS}`).toString(encoding))],
      expected: "credential_detected" as const,
    })),
  ),
  {
    name: "hex",
    secrets: [KEY],
    sources: [bytes(Buffer.from(KEY).toString("hex"))],
    expected: "credential_detected",
  },
  {
    name: "upper-case hex",
    secrets: [KEY],
    sources: [bytes(Buffer.from(KEY).toString("hex").toUpperCase())],
    expected: "credential_detected",
  },
  {
    name: "UTF-16LE",
    secrets: [KEY],
    sources: [Buffer.from(KEY, "utf16le")],
    expected: "credential_detected",
  },
  {
    name: "UTF-16BE",
    secrets: [KEY],
    sources: [Buffer.from(KEY, "utf16le").swap16()],
    expected: "credential_detected",
  },
  {
    name: "UTF-16LE without letters or digits",
    secrets: [HANGUL],
    sources: [Buffer.from(HANGUL, "utf16le")],
    expected: "credential_detected",
  },
  {
    name: "UTF-16BE without letters or digits",
    secrets: [HANGUL],
    sources: [Buffer.from(HANGUL, "utf16le").swap16()],
    expected: "credential_detected",
  },
  {
    name: "single JSON escaping",
    secrets: [KEY],
    sources: [bytes(`{"text":"${unicodeLayer(KEY)}"}`)],
    expected: "credential_detected",
  },
  {
    name: "double JSON escaping",
    secrets: [KEY],
    sources: [bytes(JSON.stringify({ line: `{"text":"${unicodeLayer(KEY)}"}` }))],
    expected: "credential_detected",
  },
  {
    name: "percent-encoding",
    secrets: [KEY],
    sources: [bytes(percentLayer(KEY))],
    expected: "credential_detected",
  },
  {
    name: "double percent-encoding",
    secrets: [KEY],
    sources: [bytes(percentLayer(percentLayer(KEY)))],
    expected: "credential_detected",
  },
  ...[" ", "​", "­", "-", ".,"].map((separator) => ({
    name: `split by ${JSON.stringify(separator)}`,
    secrets: [KEY],
    sources: [bytes(spread(separator))],
    expected: "credential_detected" as const,
  })),
  {
    name: "xxd dump",
    secrets: [KEY],
    sources: [bytes(xxd(bytes(`KEY=${KEY}\n`)))],
    expected: "credential_detected",
  },
  {
    name: "hexdump -C dump",
    secrets: [KEY],
    sources: [bytes(hexdumpCanonical(bytes(`KEY=${KEY}\n`)))],
    expected: "credential_detected",
  },
  ...(["x1", "c"] as const).map((type) => ({
    name: `od -t${type} dump`,
    secrets: [KEY],
    sources: [bytes(od(bytes(`KEY=${KEY}\n`), type))],
    expected: "credential_detected" as const,
  })),
  {
    name: "ANSI control sequence inside",
    secrets: [KEY],
    sources: [bytes(`${KEY.slice(0, 10)}\u001b[38;5;196m${KEY.slice(10)}`)],
    expected: "credential_detected",
  },
  {
    name: "OSC string inside",
    secrets: [KEY],
    sources: [bytes(`${KEY.slice(0, 10)}\u001b]8;;https://example.invalid\u0007${KEY.slice(10)}`)],
    expected: "credential_detected",
  },
  ...[1, 2, 3].flatMap((cut) => [
    {
      name: `cut ${cut} from the start`,
      secrets: [KEY],
      sources: [bytes(`<${KEY.slice(cut)}>`)],
      expected: "credential_detected" as const,
    },
    {
      name: `cut ${cut} from the end`,
      secrets: [KEY],
      sources: [bytes(`<${KEY.slice(0, -cut)}>`)],
      expected: "credential_detected" as const,
    },
  ]),
  {
    name: "cut 4 from the start",
    secrets: [PLAIN],
    sources: [bytes(`<${PLAIN.slice(4)}>`)],
    expected: "clean",
  },
  {
    name: "split across two sources",
    secrets: [KEY],
    sources: [bytes(`out ${KEY.slice(0, 12)}`), bytes(`${KEY.slice(12)} err`)],
    expected: "credential_detected",
  },
  {
    name: "split across two sources in reverse order",
    secrets: [KEY],
    sources: [bytes(`${KEY.slice(12)} out`), bytes(`err ${KEY.slice(0, 12)}`)],
    expected: "credential_detected",
  },
  {
    name: "double JSON escaping split across two sources",
    secrets: [KEY],
    sources: [
      bytes(unicodeLayer(unicodeLayer(KEY)).slice(0, 301)),
      bytes(unicodeLayer(unicodeLayer(KEY)).slice(301)),
    ],
    expected: "credential_detected",
  },
  {
    name: "terminal sequence open across the boundary",
    secrets: [KEY],
    sources: [bytes(`${KEY.slice(0, 15)}\u001b[${"0".repeat(5_000)}`), bytes(`m${KEY.slice(15)}`)],
    expected: "scan_failed",
  },
  {
    name: "terminal sequence opened after the other end's raw window",
    secrets: [KEY],
    sources: [
      bytes(`${"filler ".repeat(1_000)}${KEY.slice(0, 15)}\u001b[${";".repeat(5_000)}`),
      bytes(`m${KEY.slice(15)}`),
    ],
    expected: "scan_failed",
  },
  {
    name: "split around a complete terminal sequence longer than the raw window",
    secrets: [KEY],
    sources: [bytes(`${KEY.slice(0, 15)}\u001b[${";".repeat(5_000)}m`), bytes(KEY.slice(15))],
    expected: "credential_detected",
  },
  {
    name: "a source the scan cannot read",
    secrets: [KEY],
    sources: [null as unknown as Buffer],
    expected: "scan_failed",
  },
  {
    name: "astral secret as JSON surrogate pairs",
    secrets: [ASTRAL],
    sources: [bytes(`{"text":"${codeUnitEscapes(ASTRAL)}"}`)],
    expected: "credential_detected",
  },
  {
    name: "secret without letters or digits, with surrounding whitespace",
    secrets: [`    ${HANGUL}\n\n\n\n`],
    sources: [bytes(`x${HANGUL}y`)],
    expected: "credential_detected",
  },
  {
    name: "percent sign in a secret, written in another case",
    secrets: [PERCENT],
    sources: [bytes(PERCENT.toUpperCase())],
    expected: "credential_detected",
  },
  {
    name: "control character in a secret split by CRLF",
    secrets: [CONTROL],
    sources: [bytes(`${CONTROL.slice(0, 5)}\r\n${CONTROL.slice(5)}`)],
    expected: "credential_detected",
  },
  {
    name: "split by an OSC string whose ST precedes a slash",
    secrets: [SLASHED],
    sources: [bytes(`${SLASHED.slice(0, 10)}\u001b]0;title\u001b\\${SLASHED.slice(10)}`)],
    expected: "credential_detected",
  },
  { name: "empty secret", secrets: [""], sources: [bytes("anything")], expected: "clean" },
  {
    name: "too-short secret",
    secrets: ["short-secret-15"],
    sources: [bytes("short-secret-15")],
    expected: "clean",
  },
  { name: "no secrets", secrets: [], sources: [bytes(KEY)], expected: "clean" },
  {
    name: "non-UTF-8 bytes around a hit",
    secrets: [KEY],
    sources: [
      Buffer.concat([Buffer.from([0xff, 0xfe, 0xc3]), bytes(KEY), Buffer.from([0xe2, 0x82])]),
    ],
    expected: "credential_detected",
  },
  {
    name: "large clean source",
    secrets: [KEY, SYMBOLS],
    sources: [filler(LARGE), filler(LARGE)],
    expected: "clean",
  },
  {
    name: "large source with a hit at its end",
    secrets: [KEY, SYMBOLS],
    sources: [Buffer.concat([filler(LARGE), bytes(Buffer.from(SYMBOLS).toString("base64url"))])],
    expected: "credential_detected",
  },
]

/** The embedded program evaluated in a fresh context that holds only the host's `Buffer`. */
function embeddedScan(program = CREDENTIAL_LEAK_SCAN_EMBEDDED_SOURCE): Scan {
  const context = createContext({ Buffer })
  const scan = runInContext(
    `${program}\n${CREDENTIAL_LEAK_SCAN_EMBEDDED_FUNCTION}`,
    context,
  ) as Scan
  // The program binds its one name lexically and adds no property to the global object.
  expect(Object.keys(context)).toEqual(["Buffer"])
  return (secrets, sources) => JSON.parse(JSON.stringify(scan(secrets, sources)))
}

/** The corpus cases whose result differs between the TypeScript scan and `scan`. */
function differences(scan: Scan): readonly string[] {
  return corpus.flatMap(({ name, secrets, sources }) =>
    scanForCredentialLeak(secrets, sources).status === scan(secrets, sources).status ? [] : [name],
  )
}

describe("embedded credential leak scan", () => {
  it("is the generator's current output for the scan core", () => {
    expect(
      renderCredentialLeakScanSource(repositoryFile(credentialLeakScanCorePath)),
      `run pnpm run generate:leak-scan-source`,
    ).toBe(repositoryFile(credentialLeakScanSourcePath))
    expect(CREDENTIAL_LEAK_SCAN_EMBEDDED_SOURCE_DIGEST).toBe(
      `sha256:${createHash("sha256").update(CREDENTIAL_LEAK_SCAN_EMBEDDED_SOURCE, "utf8").digest("hex")}`,
    )
  })

  it("refuses a core it cannot embed", () => {
    const core = repositoryFile(credentialLeakScanCorePath)
    expect(() => renderCredentialLeakScanSource(`import { x } from "./x.js"\n${core}`)).toThrow(
      /ImportDeclaration cannot be embedded/u,
    )
    expect(() =>
      renderCredentialLeakScanSource(
        core.replace("export function scanForCredentialLeak(", "function scanned("),
      ),
    ).toThrow(/no top-level function scanForCredentialLeak/u)
    expect(() =>
      renderCredentialLeakScanSource(`${core}\nfunction cold() { return process.env["X"] }\n`),
    ).toThrow(/Cannot find name 'process'/u)
    expect(() =>
      renderCredentialLeakScanSource(`${core}\nfunction cold() { return (globalThis as any).x }\n`),
    ).toThrow(/globalThis cannot be embedded/u)
    expect(() =>
      renderCredentialLeakScanSource(`${core}\nexport default function extra() { return 1 }\n`),
    ).toThrow(/not one plain script/u)
    expect(
      renderCredentialLeakScanSource(`${core}\nexport const NOTE = "export or require"\n`),
    ).toContain("export or require")
  })

  it("gives the TypeScript scan's result on every corpus case", () => {
    const embedded = embeddedScan()
    for (const { name, secrets, sources, expected } of corpus) {
      const owner = scanForCredentialLeak(secrets, sources)
      expect(owner.status, name).toBe(expected)
      expect(embedded(secrets, sources), name).toEqual({ ...owner })
    }
  })

  it("runs alone in a child node process", () => {
    const cases = corpus.map(({ secrets, sources }) => ({
      secrets,
      sources: sources.map((source) => (source === null ? null : source.toString("base64"))),
    }))
    const program = [
      CREDENTIAL_LEAK_SCAN_EMBEDDED_SOURCE,
      "const cases = JSON.parse(require('node:fs').readFileSync(0, 'utf8'))",
      `process.stdout.write(JSON.stringify(cases.map(({ secrets, sources }) => ${CREDENTIAL_LEAK_SCAN_EMBEDDED_FUNCTION}(secrets, sources.map((source) => source === null ? null : Buffer.from(source, 'base64'))))))`,
    ].join("\n")
    const output = execFileSync(process.execPath, ["-e", program], {
      env: {},
      input: JSON.stringify(cases),
      maxBuffer: 1024 * 1024,
    })
    expect(JSON.parse(output.toString("utf8"))).toEqual(
      corpus.map(({ secrets, sources }) => ({ ...scanForCredentialLeak(secrets, sources) })),
    )
  })

  it("detects a weakened copy on the corpus", () => {
    expect(differences(embeddedScan())).toEqual([])
    for (const [form, weakened] of [
      ["...[0, 1, 2].flatMap((offset) => base64Core(bytes, offset)),", ""],
      ['search("dumped", dumpColumns(decoded, scratch))', "false"],
      ["Buffer.from(utf16).swap16(),", ""],
      ["boundaryReach: longest * 36 + 12,", "boundaryReach: longest,"],
      [
        'catch {\n        return { status: "scan_failed" };',
        'catch {\n        return scanResult("clean");',
      ],
      ["if (low >= 0xdc00 && low <= 0xdfff) {", "if (false) {"],
      ["const value = secret.trim();", "const value = secret;"],
      ["if (scanBoundaryViews(needles, pair[0], pair[1]))", "if (false)"],
      [
        "if (tailStartsInsideSequence || (rightEndWasCut && joined.terminalOpen))",
        "if (rightEndWasCut && joined.terminalOpen)",
      ],
      ['if (search("written", lowerCased(bytes, scratch)))', 'if (search("written", bytes))'],
      [
        "if (byte !== CR && byte !== LF)\n            output[written++] = LOWER[byte];\n    }\n    return output.subarray(0, written);\n}\nfunction lowerCased",
        "if (byte !== LF)\n            output[written++] = LOWER[byte];\n    }\n    return output.subarray(0, written);\n}\nfunction lowerCased",
      ],
      ["byte === BACKSLASH && input[at - 1] !== ESC", "byte === BACKSLASH"],
    ] as const) {
      expect(CREDENTIAL_LEAK_SCAN_EMBEDDED_SOURCE, form).toContain(form)
      const mutant = embeddedScan(CREDENTIAL_LEAK_SCAN_EMBEDDED_SOURCE.replace(form, weakened))
      expect(differences(mutant), form).not.toEqual([])
    }
  })
})
