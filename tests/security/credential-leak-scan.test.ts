import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"

import { describe, expect, it } from "vitest"

import {
  CREDENTIAL_LEAK_MINIMUM_LENGTH,
  credentialLeakScannable,
  scanAndAttestProducerCredentials,
  scanForCredentialLeak,
} from "../../src/security/credential-leak-scan.js"
import { capturedOutput } from "../runtime/captured-output.js"
import { hexdumpCanonical, od, xxd } from "./dump-formats.js"

// Synthetic stand-ins only; no provider issued any of them.
const SECRET = "provider-live-key-0123456789abcdef"
// Its base64, URL-safe base64 and percent-encoded forms all differ from one another.
const SYMBOLS = "goppi-canary-?>~0123456789/abcdef+"
// Upper- and lower-case letters, as an `id.secret` key has.
const MIXED = "4f0c2a9e7b6d5c3a1e8f9b0d2c4a6e8f.GoPpIcAnArYkEy16x"
// No dot, so no part of it is looked for on its own.
const PLAIN = "Qw7ErTy9UiOpAsDf3f9c2a7b8d1e4f60"
const CLEAN = { status: "clean", hit: false } as const
const DETECTED = { status: "credential_detected", hit: true } as const
// No letters or digits to look for on their own, at the minimum length.
const HANGUL = "비밀-열쇠-가나다라-마바사아자"
const bytes = (text: string) => Buffer.from(text, "utf8")
const found = (secret: string, ...sources: (string | Uint8Array)[]) =>
  scanForCredentialLeak(
    [secret],
    sources.map((source) => (typeof source === "string" ? bytes(source) : source)),
  ).status === "credential_detected"
const wrap = (text: string, columns: number, lineBreak = "\n") =>
  text.replace(new RegExp(`(.{${columns}})`, "gu"), `$1${lineBreak}`)

describe("credential leak scan", () => {
  it("decodes transform tokens split across either stdout/stderr boundary", () => {
    const unicode = [...SECRET]
      .map((character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`)
      .join("")
    const percent = [...Buffer.from(SECRET)].map((byte) => `%${byte.toString(16)}`).join("")
    const ansi = `${SECRET.slice(0, 12)}\u001b[38;5;196m${SECRET.slice(12)}`
    for (const encoded of [unicode, percent, ansi]) {
      const split =
        encoded.indexOf(encoded === ansi ? "[" : encoded === percent ? "%" : "\\u", 4) + 1
      const pair = [encoded.slice(0, split), encoded.slice(split)] as const
      expect(found(SECRET, ...pair), encoded).toBe(true)
      expect(found(SECRET, pair[1], pair[0]), `reverse ${encoded}`).toBe(true)
    }
  })

  it("does not pass a boundary hidden behind a terminal sequence longer than the raw window", () => {
    const secret = "goppi-boundary-canary-0123456789"
    const split = 15
    for (const [introducer, terminator, fill] of [
      ["\u001b[", "m", "0"],
      ["\u001b]8;;", "\u0007", "x"],
    ] as const) {
      const acrossControl = (parameters: number) =>
        [
          `${secret.slice(0, split)}${introducer}${fill.repeat(parameters)}`,
          `${terminator}${secret.slice(split)}`,
        ] as const

      expect(scanForCredentialLeak([secret], acrossControl(100).map(bytes))).toEqual(DETECTED)
      const uncertain = scanForCredentialLeak([secret], acrossControl(5_000).map(bytes))
      expect(uncertain).toEqual({ status: "scan_failed" })
      expect({ ...uncertain }).toEqual({ status: "scan_failed" })
      expect(structuredClone(uncertain)).toEqual({ status: "scan_failed" })
      expect(JSON.parse(JSON.stringify(uncertain))).toEqual({ status: "scan_failed" })
      const [left, right] = acrossControl(5_000)
      expect(scanForCredentialLeak([secret], [right, left].map(bytes))).toEqual({
        status: "scan_failed",
      })
      expect(
        scanForCredentialLeak(
          [secret],
          [
            `${"ordinary".repeat(1_000)}${introducer}${fill.repeat(5_000)}${terminator}still clean`,
            "another clean stream",
          ].map(bytes),
        ),
      ).toEqual(CLEAN)
    }
  })

  it("finds a maximum-size value encoded as two JSON unicode-escape layers across a boundary", () => {
    const unicodeLayer = (text: string) =>
      [...Buffer.from(text, "utf8")]
        .map((byte) => `\\u00${byte.toString(16).padStart(2, "0")}`)
        .join("")
    const assertAcrossBoundary = (secret: string) => {
      const encoded = unicodeLayer(unicodeLayer(secret))
      const split = Math.floor(encoded.length / 2)
      const left = encoded.slice(0, split)
      const right = encoded.slice(split)
      expect(scanForCredentialLeak([secret], [left, right].map(bytes))).toEqual(DETECTED)
      expect(scanForCredentialLeak([secret], [right, left].map(bytes))).toEqual(DETECTED)
    }

    assertAcrossBoundary("goppi-json-canary-".padEnd(100, "a"))
    assertAcrossBoundary("goppi-json-canary-".padEnd(1_024, "b"))
  })

  it("distinguishes an internal scan failure from a credential hit", () => {
    const broken = {
      [Symbol.iterator](): Iterator<Uint8Array> {
        return {
          next() {
            throw new Error("synthetic scan failure")
          },
        }
      },
    } as readonly Uint8Array[]
    expect(scanForCredentialLeak([SECRET], broken)).toEqual({ status: "scan_failed" })
  })

  it("attests both producer streams and a sorted keyed credential set only after a clean scan", () => {
    const key = new Uint8Array(32).fill(7)
    const output = capturedOutput("clean stdout\n", "clean stderr\n")
    const receipt = {
      content_digest: `sha256:${"a".repeat(64)}`,
      stdout_digest: output.stdout.digest("stdout"),
      stderr_digest: output.stderr.digest("stderr"),
    }
    const first = scanAndAttestProducerCredentials({
      credentials: { EXAMPLE_PROVIDER_API_KEY: SECRET, SECOND_PROVIDER_TOKEN: PLAIN },
      output,
      receipt,
      integrityKey: key,
    })
    const reversed = scanAndAttestProducerCredentials({
      credentials: { SECOND_PROVIDER_TOKEN: PLAIN, EXAMPLE_PROVIDER_API_KEY: SECRET },
      output,
      receipt,
      integrityKey: key,
    })
    expect(first).toMatchObject({
      status: "clean",
      attestation: {
        producer_receipt_digest: receipt.content_digest,
        stdout_digest: receipt.stdout_digest,
        stderr_digest: receipt.stderr_digest,
        credential_count: 2,
      },
    })
    expect(reversed).toEqual(first)
    const changed = scanAndAttestProducerCredentials({
      credentials: { SECOND_PROVIDER_TOKEN: `${PLAIN}x`, EXAMPLE_PROVIDER_API_KEY: SECRET },
      output,
      receipt,
      integrityKey: key,
    })
    expect(changed.status).toBe("clean")
    if (changed.status !== "clean" || first.status !== "clean") return
    expect(changed.attestation.credential_set_tag).not.toBe(first.attestation.credential_set_tag)

    const leaked = capturedOutput(`tool output: ${SECRET}\n`)
    expect(
      scanAndAttestProducerCredentials({
        credentials: { EXAMPLE_PROVIDER_API_KEY: SECRET },
        output: leaked,
        receipt: {
          ...receipt,
          stdout_digest: leaked.stdout.digest("stdout"),
          stderr_digest: leaked.stderr.digest("stderr"),
        },
        integrityKey: key,
      }),
    ).toMatchObject({ status: "credential_detected" })
    expect(
      scanAndAttestProducerCredentials({
        credentials: {},
        output,
        receipt: { ...receipt, stdout_digest: `sha256:${"b".repeat(64)}` },
        integrityKey: key,
      }),
    ).toEqual({ status: "scan_failed" })
  })

  it("finds the raw value, its base64 forms and its URL-encoded form", () => {
    const base64 = Buffer.from(SECRET, "utf8").toString("base64")
    const urlEncoded = encodeURIComponent("key with/plus+chars")

    expect(scanForCredentialLeak([SECRET], [bytes(`prefix ${SECRET} suffix`)])).toEqual(DETECTED)
    expect(scanForCredentialLeak([SECRET], [bytes(`Authorization: Basic ${base64}`)])).toEqual(
      DETECTED,
    )
    expect(scanForCredentialLeak([SECRET], [bytes(base64.replace(/=+$/u, ""))])).toEqual(DETECTED)
    expect(scanForCredentialLeak(["key with/plus+chars"], [bytes(`?token=${urlEncoded}`)])).toEqual(
      DETECTED,
    )
  })

  it("finds the URL-safe base64 form, which differs from the standard one", () => {
    const urlSafe = Buffer.from(SYMBOLS, "utf8").toString("base64url")
    expect(urlSafe).not.toBe(Buffer.from(SYMBOLS, "utf8").toString("base64").replace(/=+$/u, ""))
    expect(scanForCredentialLeak([SYMBOLS], [bytes(`token=${urlSafe}&`)])).toEqual(DETECTED)
    // No letters or digits, and once a byte or two come before it every fourth character of its
    // base64 is `+` or `/`: too few letters and digits are left to look for on their own.
    const symbolsOnly = "?~>?~>?~>?~>?~>?"
    for (const before of ["", "A", "AB"]) {
      const encoded = Buffer.concat([bytes(before), bytes(symbolsOnly)]).toString("base64url")
      expect(found(symbolsOnly, `token=${encoded}&`), encoded).toBe(true)
    }
  })

  it("finds base64 of the value wherever it starts in the encoded bytes", () => {
    for (const secret of [SECRET, SYMBOLS, MIXED])
      for (const before of ["", "A", "AB", "EXAMPLE_PROVIDER_API_KEY=", "user:"])
        for (const after of ["", "\n", "ÿ", "xyz"]) {
          const plain = Buffer.concat([bytes(before), bytes(secret), Buffer.from(after, "latin1")])
          for (const encoded of [plain.toString("base64"), plain.toString("base64url")])
            expect(found(secret, `Authorization: Basic ${encoded}\n`), encoded).toBe(true)
        }
  })

  it("finds base64 wrapped at 64 or 76 columns, by LF or CRLF", () => {
    const plain = bytes(`-----\nEXAMPLE_PROVIDER_API_KEY=${SYMBOLS}\n-----\n`)
    for (const columns of [64, 76])
      for (const lineBreak of ["\n", "\r\n"])
        expect(found(SYMBOLS, wrap(plain.toString("base64"), columns, lineBreak))).toBe(true)
  })

  it("finds hex of the value in either letter case", () => {
    const hex = bytes(SYMBOLS).toString("hex")
    expect(found(SYMBOLS, `dump ${hex}\n`)).toBe(true)
    expect(found(SYMBOLS, `DUMP ${hex.toUpperCase()}\n`)).toBe(true)
    // `xxd -p` writes 60 hex digits a line.
    expect(found(SYMBOLS, wrap(bytes(`k=${SYMBOLS}`).toString("hex"), 60))).toBe(true)
  })

  it("finds the value in any letter case", () => {
    expect(found(SECRET, SECRET.toUpperCase())).toBe(true)
    expect(found(MIXED, `key=${MIXED.toUpperCase()}`)).toBe(true)
    expect(found(MIXED, `key=${MIXED.toLowerCase()}`)).toBe(true)
  })

  it("finds the value split across lines of one source", () => {
    for (const lineBreak of ["\n", "\r\n", "\r"]) {
      expect(found(SECRET, `${SECRET.slice(0, 20)}${lineBreak}${SECRET.slice(20)}`)).toBe(true)
      expect(found(HANGUL, `${HANGUL.slice(0, 7)}${lineBreak}${HANGUL.slice(7)}`)).toBe(true)
    }
    expect(found(HANGUL, `log ${HANGUL}\n`)).toBe(true)
  })

  it("finds the value split where one source ends and another begins, either way round", () => {
    const [start, rest] = [SECRET.slice(0, 10), SECRET.slice(10)]
    expect(found(SECRET, `log ${start}`, `${rest} log`)).toBe(true)
    expect(found(SECRET, `${rest} log`, `log ${start}`)).toBe(true)
    // An answer, then the process's stdout and stderr, as the paired runner passes them.
    expect(found(SECRET, "answer", `boot ${start}`, rest)).toBe(true)
    // Parts inside two sources are not reassembled.
    expect(found(SECRET, `log ${start} log`, `log ${rest} log`)).toBe(false)
  })

  it("finds the value with terminal escape sequences between its characters", () => {
    const colored = [...PLAIN].map((character, index) => `\u001b[3${index % 8}m${character}`)
    for (const written of [
      `${PLAIN.slice(0, 10)}\u001b[0m${PLAIN.slice(10)}`,
      `\u001b[1;31m${PLAIN.slice(0, 5)}\u001b[39;49m${PLAIN.slice(5, 20)}\u001b[2K${PLAIN.slice(20)}`,
      // An OSC 8 hyperlink, ended by BEL and by ST.
      `${PLAIN.slice(0, 8)}\u001b]8;;https://example.test\u0007${PLAIN.slice(8)}\u001b]8;;\u001b\\`,
      `${PLAIN.slice(0, 8)}\u001b]8;;https://example.test\u001b\\${PLAIN.slice(8)}`,
      colored.join(""),
    ])
      expect(found(PLAIN, written), JSON.stringify(written)).toBe(true)
    // A colored value wrapped at the terminal's width: an escape sequence and a line break in it.
    for (const lineBreak of ["\n", "\r\n", "\r"]) {
      const written = `${PLAIN.slice(0, 10)}\u001b[31m${PLAIN.slice(10, 20)}${lineBreak}${PLAIN.slice(20)}`
      expect(found(PLAIN, `${written}\u001b[0m`), JSON.stringify(lineBreak)).toBe(true)
    }
  })

  it("finds the value written as UTF-16 in either byte order, at any byte offset", () => {
    // An ASCII value's two byte orders differ by one byte's shift; another value's do not.
    for (const secret of [SECRET, "비밀-열쇠-0123456789-가나다"]) {
      const littleEndian = Buffer.from(`key=${secret}\n`, "utf16le")
      const bigEndian = Buffer.from(littleEndian).swap16()
      for (const written of [littleEndian, bigEndian])
        for (const offset of [0, 1])
          expect(found(secret, Buffer.concat([Buffer.alloc(offset, 0x41), written]))).toBe(true)
    }
  })

  it("finds the value inside JSON string escapes", () => {
    const unicode = (text: string) =>
      [...text].map((character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`)
    expect(found(SECRET, JSON.stringify({ key: SECRET }).replace("-", "\\u002d"))).toBe(true)
    expect(found(SECRET, `{"key":"${unicode(SECRET).join("")}"}`)).toBe(true)
    expect(found(SECRET, `{"key":"${unicode(SECRET.toUpperCase()).join("")}"}`)).toBe(true)
    const nonAscii = "비밀-열쇠-0123456789-가나다"
    expect(
      found(nonAscii, JSON.stringify({ key: nonAscii }).replace(/[^\x20-\x7e]/gu, escaped)),
    ).toBe(true)
    // PHP's json_encode writes `/` as `\/`.
    expect(found(SYMBOLS, `{"key":"${SYMBOLS.replaceAll("/", "\\/")}"}`)).toBe(true)
    // A wrapped base64 body kept in a JSON string.
    const pem = wrap(bytes(SYMBOLS).toString("base64"), 8)
    expect(found(SYMBOLS, JSON.stringify({ pem }))).toBe(true)
  })

  it("finds the value percent-encoded in any form", () => {
    const awsLike = "goppiCANARY/abc+def=0123456789XYZ!*'()"
    const encoded = encodeURIComponent(awsLike)
    for (const written of [
      encoded,
      encoded.replace(/%[0-9A-F]{2}/gu, (byte) => byte.toLowerCase()),
      // RFC 3986 reserves !*'() too.
      encoded.replace(/[!*'()]/gu, (character) => `%${character.charCodeAt(0).toString(16)}`),
      new URLSearchParams({ key: awsLike }).toString(),
      awsLike.replaceAll("/", "%2F"),
      [...bytes(awsLike)].map((byte) => `%${byte.toString(16).padStart(2, "0")}`).join(""),
    ])
      expect(found(awsLike, `GET /v1?${written} HTTP/1.1`), written).toBe(true)
  })

  it("finds a value that decoding would change, as it was written", () => {
    for (const secret of ["goppi%41canary-0123456789", "goppi\\u0041canary-0123456789"])
      expect(found(secret, `token=${secret}\n`), secret).toBe(true)
  })

  it("decodes JSON escapes before it removes terminal escapes", () => {
    // Pi's JSON lines hold a tool's colored output, its ESC written as \u001b.
    const colored = `${PLAIN.slice(0, 20)}\u001b[31m${PLAIN.slice(20)}\u001b[0m`
    expect(found(PLAIN, `${JSON.stringify({ type: "tool_execution_end", text: colored })}\n`)).toBe(
      true,
    )
    // An OSC 8 hyperlink inside the value, ended by ST, written in a JSON string.
    const linked = `${PLAIN.slice(0, 10)}\u001b]8;;https://x.test\u001b\\${PLAIN.slice(10)}`
    expect(found(PLAIN, JSON.stringify({ text: linked }))).toBe(true)
  })

  it("keeps every character of a value next to an escape sequence", () => {
    // ST (ESC \) followed by a value, at the minimum length so no shorter part of it is looked
    // for, that starts with a JSON short escape's letter.
    for (const first of ["b", "f", "n", "r", "t", "u"]) {
      const value = `${first}${PLAIN.slice(1, 16)}`
      const text = `\u001b]8;;https://x.test\u001b\\${value.slice(0, 10)}\n${value.slice(10)}\u001b]8;;\u0007`
      expect(found(value, text), first).toBe(true)
    }
    // A stray ESC, an unfinished CSI and an unterminated OSC right before a value split by a line.
    for (const before of ["\u001b", "\u001b[", "\u001b]0;"])
      expect(found(PLAIN, `${before}${PLAIN.slice(0, 20)}\n${PLAIN.slice(20)}`), before).toBe(true)
    // A stray ESC takes the next byte as its final byte; the unwrapped view, which removes no
    // escape, still holds the value when its letters and digits are too few to look for.
    const tilde = `~${HANGUL.slice(1)}`
    for (const lineBreak of ["\n", "\r\n", "\r"])
      expect(found(tilde, `\u001b${tilde.slice(0, 7)}${lineBreak}${tilde.slice(7)}`)).toBe(true)
  })

  it("finds a value split by characters other than letters and digits", () => {
    for (const written of [
      [...MIXED].join(" "),
      `${MIXED.slice(0, 20)}\t${MIXED.slice(20)}`,
      [...MIXED].join("\u200b"),
      [...MIXED].join("\u00ad"),
      `${MIXED.slice(0, 20)}-\n    ${MIXED.slice(20)}`,
      `[${[...MIXED].map((character) => `'${character}'`).join(", ")}]`,
      Buffer.from(MIXED)
        .toString("base64")
        .match(/.{1,16}/gu)
        ?.join(" ") ?? "",
    ])
      expect(found(MIXED, written), JSON.stringify(written)).toBe(true)
  })

  it("finds the value in hex and character dumps, with or without an offset column", () => {
    const dumped = bytes(`EXAMPLE_PROVIDER_API_KEY=${MIXED}\n`)
    const hex = dumped.toString("hex")
    const pairs = hex.match(/../gu) ?? []
    for (const written of [
      xxd(dumped),
      hexdumpCanonical(dumped),
      od(dumped, "x1"),
      od(dumped, "c"),
      // `od -An -tx1` drops the offsets, `xxd -p` writes 60 digits a line.
      (hex.match(/.{1,32}/gu) ?? [])
        .map((line) => ` ${(line.match(/../gu) ?? []).join(" ")}`)
        .join("\n"),
      wrap(hex, 60),
      pairs.join(":"),
    ])
      expect(found(MIXED, written), written.slice(0, 60)).toBe(true)
  })

  it("finds each part of an id.secret value between its dots on its own", () => {
    const [id = "", secret = ""] = MIXED.split(".")
    expect(found(MIXED, `id: ${id}\nother: text`)).toBe(true)
    expect(found(MIXED, `secret=${secret}`)).toBe(true)
    expect(found(MIXED, `['${id}', '${secret}']`)).toBe(true)
    // A part shorter than the minimum is not looked for on its own.
    expect(found("short.0123456789abcdefXYZ", "short and more")).toBe(false)
  })

  it("finds the value cut short by up to three characters at either end", () => {
    const value = "Qw7ErTy9UiOpAsDf3f9c2a7b8d1e4f60"
    for (const cut of [1, 2, 3]) {
      expect(found(value, `x ${value.slice(0, -cut)} y`), `end ${cut}`).toBe(true)
      expect(found(value, `x ${value.slice(cut)} y`), `start ${cut}`).toBe(true)
    }
    expect(found(value, `x ${value.slice(0, -4)} y`)).toBe(false)
    expect(found(value, `x ${value.slice(4)} y`)).toBe(false)
    // At the minimum length nothing shorter is looked for.
    expect(found(value.slice(0, 16), value.slice(0, 15))).toBe(false)
  })

  it("finds a secret of several lines where JSON escapes its line breaks", () => {
    // Its own line breaks stay in the decoded view alone, and it has too few letters and digits
    // for the letters-and-digits view.
    const secret = `-----BEGIN-----\n${"+/".repeat(8)}\n-----END-----`
    expect(found(secret, JSON.stringify({ key: secret }))).toBe(true)
  })

  it("decodes a tool's JSON escapes inside Pi's own JSON line", () => {
    const tool = [...MIXED].map(escaped).join("")
    const line = JSON.stringify({
      type: "tool_execution_end",
      result: { content: [{ type: "text", text: tool }] },
    })
    expect(found(MIXED, line)).toBe(true)
    const inner = JSON.stringify({ t: `${MIXED.slice(0, 9)}\u001b[0m${MIXED.slice(9)}` })
    expect(found(MIXED, JSON.stringify({ text: inner }))).toBe(true)
  })

  it("decodes a surrogate pair as the one character it encodes", () => {
    const value = `${"😀".repeat(8)}ab`
    expect(found(value, `{"key":"${[...value].map(unicodeEscapes).join("")}"}`)).toBe(true)
    // Unpaired surrogates decode as U+FFFD and never as the character.
    expect(found(value, `{"key":"${"\\ud83d".repeat(8)}ab"}`)).toBe(false)
  })

  it("finds the longest form split anywhere between two sources", () => {
    // A value with no 16 letters and digits of its own, so only its whole hex form matches.
    const value = "비밀-열쇠-0123456789-가나다"
    const hex = bytes(value).toString("hex")
    for (const cut of [1, hex.length - 1])
      expect(found(value, hex.slice(0, cut), hex.slice(cut)), String(cut)).toBe(true)
    // Escapes on both sides of the meeting point are decoded before the sources are joined.
    const parts = [...SECRET].map(escaped)
    expect(found(SECRET, `log ${parts.slice(0, 10).join("")}`, `${parts.slice(10).join("")}`)).toBe(
      true,
    )
  })

  it("never throws, however long a run of escapes or an escape sequence is", () => {
    const size = 8 * 1024 * 1024
    for (const written of [
      "\\u0041".repeat(size / 6),
      "\\ud83d\\ude00".repeat(size / 12),
      `\u001b]${"a".repeat(size)}\u0007`,
      `\u001b]${"a".repeat(size)}`,
      `\u001b[${"0".repeat(size)}m`,
      `\u001b[${" ".repeat(size)}m`,
      "%41".repeat(size / 3),
      "\\n".repeat(size / 2),
      "\u001b".repeat(size),
    ])
      expect(scanForCredentialLeak([SECRET], [Buffer.from(written, "latin1")])).toEqual(CLEAN)
    // The value inside such a run is still found.
    const run = `${"\\u0041".repeat(size / 12)}${[...SECRET].map(escaped).join("")}`
    expect(scanForCredentialLeak([SECRET], [Buffer.from(run, "latin1")])).toEqual(DETECTED)
    // Escapes cut short at the end, and lone surrogates.
    for (const written of ["\\", "\\u12", "%4", "%", "\u001b", "\u001b[", "\u001b]", "\\ud800"])
      expect(scanForCredentialLeak([SECRET], [bytes(`${SECRET.slice(0, 8)}${written}`)])).toEqual(
        CLEAN,
      )
  }, 60_000)

  it("holds no more than a few copies of a source, however its escapes decode", () => {
    for (const unit of ["%41", "\\n", "\\u0041", "\u001b[0m"]) {
      const report = JSON.parse(
        execFileSync(
          process.execPath,
          ["--import", "tsx", "credential-leak-scan-memory-worker.ts", unit, "32"],
          { cwd: new URL(".", import.meta.url), env: { PATH: process.env["PATH"] ?? "" } },
        ).toString("latin1"),
      ) as { hit: boolean; added_bytes: number; size: number }
      expect(report.hit).toBe(false)
      expect(report.added_bytes / report.size, unit).toBeLessThan(4)
    }
  }, 60_000)

  it("bounds a fresh-process scan at the largest two-stream live boundary", () => {
    for (const unit of ["%41", "\\n"]) {
      const report = JSON.parse(
        execFileSync(
          process.execPath,
          ["--import", "tsx", "credential-leak-scan-memory-worker.ts", unit, "64", "2"],
          { cwd: new URL(".", import.meta.url), env: { PATH: process.env["PATH"] ?? "" } },
        ).toString("latin1"),
      ) as { hit: boolean; added_bytes: number; size: number; elapsed_ms: number }
      expect(report.hit).toBe(false)
      expect(report.added_bytes / (64 * 1024 * 1024), unit).toBeLessThan(8)
      expect(report.elapsed_ms, unit).toBeLessThan(15_000)
    }
  }, 60_000)

  it("marks a scan that cannot finish separately", () => {
    expect(scanForCredentialLeak([SECRET], ["not bytes" as unknown as Uint8Array])).toEqual({
      status: "scan_failed",
    })
  })

  it("joins only neighbouring sources, so many sources scan in linear time", () => {
    const sources = Array.from({ length: 4_000 }, (_, index) => bytes(`line ${index} `.padEnd(64)))
    const started = performance.now()
    expect(scanForCredentialLeak([MIXED], sources)).toEqual(CLEAN)
    expect(performance.now() - started).toBeLessThan(5_000)
    sources[2_000] = bytes(`end ${MIXED.slice(0, 20)}`)
    sources[2_001] = bytes(`${MIXED.slice(20)} start`)
    expect(scanForCredentialLeak([MIXED], sources)).toEqual(DETECTED)
  })

  it("finds every form of the review matrix and none of another value", () => {
    let total = 0
    let missed = 0
    let falseHits = 0
    for (const length of [16, 17, 18, 49, 64, 65, 66, 108]) {
      const secret = `goppi-canary-${"Zq9/Xw+Lm3".repeat(20)}`.slice(0, length)
      const other = `goppi-canary-${"Yr8/Wv+Kl2".repeat(20)}`.slice(0, length)
      for (let before = 0; before < 6; before += 1)
        for (const after of ["", "\n", " ", "ÿ", "xyz"]) {
          const plain = Buffer.concat([
            Buffer.from("P".repeat(before)),
            bytes(secret),
            Buffer.from(after, "latin1"),
          ])
          for (const form of [
            plain.toString("base64"),
            plain.toString("base64url"),
            wrap(plain.toString("base64"), 76),
            wrap(plain.toString("base64"), 64),
          ]) {
            total += 1
            if (!found(secret, `noise ${form} noise`)) missed += 1
          }
        }
      if (found(secret, Buffer.from(other).toString("base64"))) falseHits += 1
    }
    expect({ total, missed, falseHits }).toEqual({ total: 960, missed: 0, falseHits: 0 })
  })

  it("finds nothing in a mebibyte of random base64, hex, JSON or Pi-shaped output", () => {
    const secrets = [
      SECRET,
      SYMBOLS,
      MIXED,
      ...[16, 17, 18, 32, 49, 64].map((length) => randomText(`secret-${length}`, length)),
    ]
    const texts = {
      base64: wrap(randomBytes("base64", 768 * 1024).toString("base64"), 76),
      hex: wrap(randomBytes("hex", 512 * 1024).toString("hex"), 60).toUpperCase(),
      json: randomJson(),
      pi: piShapedOutput(),
    }
    for (const [kind, text] of Object.entries(texts)) {
      expect(Buffer.byteLength(text)).toBeGreaterThanOrEqual(1024 * 1024)
      for (const secret of secrets) expect(found(secret, text), `${kind}`).toBe(false)
    }
  })

  it("reports no hit for unrelated bytes, empty input and a reversed value", () => {
    expect(scanForCredentialLeak([SECRET], [])).toEqual(CLEAN)
    expect(scanForCredentialLeak([SECRET], [bytes(""), bytes("unrelated output")])).toEqual(CLEAN)
    expect(scanForCredentialLeak([SECRET], [bytes([...SECRET].reverse().join(""))])).toEqual(CLEAN)
    expect(scanForCredentialLeak([], [bytes(SECRET)])).toEqual(CLEAN)
  })

  it("looks for every secret it is given at once", () => {
    expect(found(SECRET, "nothing")).toBe(false)
    expect(scanForCredentialLeak([SECRET, MIXED], [bytes(`x ${MIXED} y`)])).toEqual(DETECTED)
    expect(scanForCredentialLeak([MIXED, SECRET], [bytes(`x ${SECRET} y`)])).toEqual(DETECTED)
    // A secret too short to scan for adds nothing to look for and hides no other one.
    expect(scanForCredentialLeak(["short", SECRET], [bytes(`short ${SECRET}`)])).toEqual(DETECTED)
    expect(scanForCredentialLeak(["short"], [bytes("short")])).toEqual(CLEAN)
  })

  it("has nothing to match for an empty or whitespace-only secret", () => {
    for (const secret of ["", "   ", "\n"]) {
      expect(scanForCredentialLeak([secret], [bytes("anything"), bytes("")])).toEqual(CLEAN)
    }
  })

  it("refuses to scan for a secret shorter than the minimum length, present or not", () => {
    const short = "a".repeat(CREDENTIAL_LEAK_MINIMUM_LENGTH - 1)

    expect(short).toHaveLength(15)
    expect(scanForCredentialLeak([short], [bytes(`prefix ${short} suffix`)])).toEqual(CLEAN)
    expect(
      scanForCredentialLeak(
        [` ${short} `],
        [bytes(`prefix ${short} suffix`), bytes(`  ${short}  `)],
      ),
    ).toEqual(CLEAN)
  })

  it("finds a credential in bytes, ASCII or not, and between bytes that are not UTF-8", () => {
    const nonAscii = "비밀-열쇠-0123456789-가나다"
    const base64 = Buffer.from(SECRET, "utf8").toString("base64")
    const between = (inner: string) =>
      Buffer.concat([Buffer.of(0xff, 0xe2), Buffer.from(inner), Buffer.of(0x80, 0xfe)])
    for (const [secret, written] of [
      [SECRET, Buffer.from(`log ${SECRET}\n`)],
      [nonAscii, Buffer.from(`log ${nonAscii}\n`)],
      [SECRET, between(SECRET)],
      [nonAscii, between(nonAscii)],
      [SECRET, between(base64)],
    ] as const) {
      // A process stream is searched as the bytes the process wrote.
      expect(scanForCredentialLeak([secret], [written])).toEqual(DETECTED)
    }
    expect(scanForCredentialLeak([SECRET], [between("unrelated")])).toEqual(CLEAN)
    // A view is searched within its own bounds, not across the buffer it shares.
    const shared = Buffer.from(`${SECRET} tail`)
    expect(scanForCredentialLeak([SECRET], [shared.subarray(SECRET.length)])).toEqual(CLEAN)
    expect(scanForCredentialLeak([SECRET], [shared.subarray(0, SECRET.length)])).toEqual(DETECTED)
  })

  it("tells a caller which secrets it can scan for, by the same trimmed length", () => {
    const atMinimum = "a".repeat(CREDENTIAL_LEAK_MINIMUM_LENGTH)
    expect(credentialLeakScannable(atMinimum)).toBe(true)
    expect(credentialLeakScannable(` ${atMinimum} `)).toBe(true)
    for (const secret of ["", "   ", atMinimum.slice(1), `  ${atMinimum.slice(1)}  `])
      expect(credentialLeakScannable(secret)).toBe(false)
  })

  it("scans for a secret exactly at the minimum length", () => {
    const atMinimum = "a".repeat(CREDENTIAL_LEAK_MINIMUM_LENGTH)

    expect(atMinimum).toHaveLength(16)
    expect(scanForCredentialLeak([atMinimum], [bytes(`prefix ${atMinimum} suffix`)])).toEqual(
      DETECTED,
    )
    expect(scanForCredentialLeak([atMinimum], [bytes("unrelated output")])).toEqual(CLEAN)
  })
})

function escaped(character: string): string {
  return `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`
}

/** Each UTF-16 code unit of a character as a JSON `\uXXXX` escape. */
function unicodeEscapes(character: string): string {
  return [...Array(character.length).keys()]
    .map((index) => `\\u${character.charCodeAt(index).toString(16).padStart(4, "0")}`)
    .join("")
}

/** Deterministic bytes, so a false hit is reproducible: SHA-256 of a seed and a counter. */
function randomBytes(seed: string, length: number): Buffer {
  const blocks: Buffer[] = []
  for (let counter = 0; blocks.length * 32 < length; counter += 1)
    blocks.push(createHash("sha256").update(`${seed}:${counter}`).digest())
  return Buffer.concat(blocks).subarray(0, length)
}

/** Letters and digits, as an API key is written. */
function randomText(seed: string, length: number): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"
  return [...randomBytes(seed, length)].map((byte) => alphabet[byte % alphabet.length]).join("")
}

/** JSON records whose strings hold base64, hex, escaped control and non-ASCII characters. */
function randomJson(): string {
  const records: string[] = []
  for (let index = 0, length = 0; length < 1024 * 1024; index += 1) {
    const raw = randomBytes(`json-${index}`, 96)
    const record = JSON.stringify({
      id: index,
      body: raw.toString("base64"),
      digest: raw.subarray(0, 32).toString("hex"),
      text: String.fromCharCode(...raw.subarray(0, 24).map((byte) => byte % 0x80)),
      note: [...raw.subarray(24, 40)].map((byte) => String.fromCharCode(0x3040 + byte)).join(""),
      url: `https://example.test/q?${encodeURIComponent(raw.subarray(40, 64).toString("latin1"))}`,
    }).replace(/[^\x20-\x7e]/gu, escaped)
    records.push(record)
    length += record.length + 1
  }
  return records.join("\n")
}

/**
 * The JSON lines `pi --mode json` writes: text deltas, tool results whose content holds colored
 * terminal output, base64 file bodies, hex and percent-encoded URLs, and assistant messages.
 */
function piShapedOutput(): string {
  const lines = ['{"type":"agent_start"}', '{"type":"turn_start"}']
  for (let index = 0, length = 0; length < 1024 * 1024; index += 1) {
    const raw = randomBytes(`pi-${index}`, 120)
    const words = randomText(`pi-words-${index}`, 48).match(/.{1,6}/gu) ?? []
    const terminal = `\u001b[1;34m${words[0]}\u001b[0m  \u001b[32m${words[1]}.js\u001b[0m`
    const url = `GET /v1/files?name=${encodeURIComponent(raw.subarray(20, 40).toString("latin1"))}`
    const events = [
      {
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", delta: words.join(" ") },
      },
      {
        type: "tool_execution_end",
        toolCallId: `call-${index}`,
        toolName: index % 2 === 0 ? "bash" : "read",
        result: {
          content: [
            {
              type: "text",
              text: [terminal, wrap(raw.toString("base64"), 76), raw.toString("hex"), url].join(
                "\n",
              ),
            },
          ],
          isError: false,
        },
      },
      {
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: words.join(" ") }],
          usage: { input: index * 7, output: index * 3, totalTokens: index * 10 },
          stopReason: "stop",
        },
      },
    ].map((event) => JSON.stringify(event))
    lines.push(...events)
    length += events.join("\n").length + 1
  }
  lines.push('{"type":"agent_settled"}')
  return `${lines.join("\n")}\n`
}
