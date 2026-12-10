import { createHash } from "node:crypto"
import { createContext, Script } from "node:vm"

import { describe, expect, it } from "vitest"

import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import {
  TASK_WORLD_PI_EXCHANGE_RAW_MAX_BYTES,
  TASK_WORLD_PI_EXCHANGE_TRANSPORT_MAX_BYTES,
  taskWorldPiExchangeV2RecordedSlot,
} from "../../src/runtime/task-world-pi-exchange-v2.js"
import {
  TASK_WORLD_PI_EXCHANGE_EXIT,
  taskWorldPiExchangeCollectorSource,
} from "../../src/runtime/task-world-pi-gateway-source.js"

const EXCHANGE_DIRECTORY = "/goppi/gateway"

describe("profile-v2 read-only exchange collector", () => {
  it("ignores the exact co-resident ledger and socket but rejects wrong types and foreign entries", () => {
    const request = taskWorldPiExchangeV2RecordedSlot(Buffer.from("co-resident request", "utf8"))
    const response = taskWorldPiExchangeV2RecordedSlot(Buffer.from("co-resident response", "utf8"))
    const collected = runCollector({
      entries: [
        file("requests.ndjson"),
        socket("proxy.sock"),
        file("000001-response.slot"),
        file("000001-request.slot"),
      ],
      files: {
        "requests.ndjson": Buffer.from("private ledger must not be read", "utf8"),
        "000001-request.slot": request,
        "000001-response.slot": response,
      },
    })

    expect(collected.exit).toBe(0)
    expect(collected.reads).toEqual([
      `${EXCHANGE_DIRECTORY}/000001-request.slot`,
      `${EXCHANGE_DIRECTORY}/000001-response.slot`,
    ])
    expect(JSON.parse(collected.stdout)).toEqual({
      slots: [
        { name: "000001-request.slot", bytes_base64: request.toString("base64") },
        { name: "000001-response.slot", bytes_base64: response.toString("base64") },
      ],
    })

    for (const volume of [
      {
        entries: [directory("requests.ndjson"), socket("proxy.sock")],
        files: {},
      },
      {
        entries: [file("requests.ndjson"), file("proxy.sock")],
        files: {
          "requests.ndjson": Buffer.alloc(0),
          "proxy.sock": Buffer.alloc(0),
        },
      },
      {
        entries: [file("requests.ndjson"), socket("proxy.sock"), file("foreign.bin")],
        files: {
          "requests.ndjson": Buffer.alloc(0),
          "foreign.bin": Buffer.alloc(0),
        },
      },
    ] as const) {
      const refused = runCollector(volume)
      expect(refused.exit).not.toBe(0)
      expect(refused.stdout).toBe("")
      expect(refused.stderr).toBe("")
    }
  })

  it("collects the first-Go fixture chain in canonical order and ignores only reserved temps", () => {
    const requestCanary = Buffer.from("first-Go exact candidate request", "utf8")
    const responseCanary = Buffer.from("first-Go exact prepared response", "utf8")
    const request = taskWorldPiExchangeV2RecordedSlot(requestCanary)
    const response = taskWorldPiExchangeV2RecordedSlot(responseCanary)
    const temporaryCanary = taskWorldPiExchangeV2RecordedSlot(
      Buffer.from("incomplete temp must never be collected", "utf8"),
    )
    const run = runCollector({
      entries: [
        file("000001-response.slot"),
        file(".000002-request.tmp"),
        file("000001-request.slot"),
      ],
      files: {
        "000001-request.slot": request,
        "000001-response.slot": response,
        ".000002-request.tmp": temporaryCanary,
      },
    })

    expect(run.exit).toBe(0)
    expect(run.reads).toEqual([
      `${EXCHANGE_DIRECTORY}/000001-request.slot`,
      `${EXCHANGE_DIRECTORY}/000001-response.slot`,
    ])
    expect(run.stdout).toBe(
      canonicalJson({
        slots: [
          { name: "000001-request.slot", bytes_base64: request.toString("base64") },
          { name: "000001-response.slot", bytes_base64: response.toString("base64") },
        ],
      }),
    )
    expect(run.stdout).not.toContain(requestCanary.toString("utf8"))
    expect(run.stdout).not.toContain(responseCanary.toString("utf8"))
    expect(run.stdout).not.toContain("incomplete temp")
    expect(run.stderr).toBe("")
  })

  it("preserves absent sides for the host sealer without inventing completion or a reason", () => {
    const request = taskWorldPiExchangeV2RecordedSlot(Buffer.from("request-only", "utf8"))
    const response = taskWorldPiExchangeV2RecordedSlot(Buffer.from("response-only", "utf8"))

    for (const [name, bytes] of [
      ["000001-request.slot", request],
      ["000001-response.slot", response],
    ] as const) {
      const run = runCollector({ entries: [file(name)], files: { [name]: bytes } })
      expect(run.exit).toBe(0)
      expect(JSON.parse(run.stdout)).toEqual({
        slots: [{ bytes_base64: bytes.toString("base64"), name }],
      })
      expect(run.stdout).not.toMatch(/missing|reason|completed/u)
    }

    expect(runCollector({ entries: [], files: {} })).toMatchObject({
      exit: 0,
      stdout: '{"slots":[]}',
    })
  })

  it("preserves request-number gaps for the host sealer while sorting committed slots", () => {
    const request2 = taskWorldPiExchangeV2RecordedSlot(Buffer.from("request two", "utf8"))
    const response2 = taskWorldPiExchangeV2RecordedSlot(Buffer.from("response two", "utf8"))
    const request4 = taskWorldPiExchangeV2RecordedSlot(Buffer.from("request four", "utf8"))
    const run = runCollector({
      entries: [
        file("000004-request.slot"),
        file("000002-response.slot"),
        file("000002-request.slot"),
      ],
      files: {
        "000002-request.slot": request2,
        "000002-response.slot": response2,
        "000004-request.slot": request4,
      },
    })

    expect(run.exit).toBe(0)
    expect(JSON.parse(run.stdout)).toEqual({
      slots: [
        { bytes_base64: request2.toString("base64"), name: "000002-request.slot" },
        { bytes_base64: response2.toString("base64"), name: "000002-response.slot" },
        { bytes_base64: request4.toString("base64"), name: "000004-request.slot" },
      ],
    })
  })

  it("rejects duplicate, foreign, unsupported and malformed committed entries", () => {
    const valid = taskWorldPiExchangeV2RecordedSlot(Buffer.from("valid", "utf8"))
    const cases = [
      {
        expected: TASK_WORLD_PI_EXCHANGE_EXIT.conflict,
        volume: {
          entries: [file("000001-request.slot"), file("000001-request.slot")],
          files: { "000001-request.slot": valid },
        },
      },
      {
        expected: TASK_WORLD_PI_EXCHANGE_EXIT.conflict,
        volume: {
          entries: [file("notes.txt")],
          files: { "notes.txt": Buffer.from("foreign", "utf8") },
        },
      },
      {
        expected: TASK_WORLD_PI_EXCHANGE_EXIT.conflict,
        volume: {
          entries: [file(".unreserved.tmp")],
          files: { ".unreserved.tmp": Buffer.from("foreign", "utf8") },
        },
      },
      {
        expected: TASK_WORLD_PI_EXCHANGE_EXIT.conflict,
        volume: {
          entries: [file("000000-request.slot")],
          files: { "000000-request.slot": valid },
        },
      },
      {
        expected: TASK_WORLD_PI_EXCHANGE_EXIT.unsupported,
        volume: {
          entries: [symlink("000001-request.slot")],
          files: { "000001-request.slot": valid },
        },
      },
      {
        expected: TASK_WORLD_PI_EXCHANGE_EXIT.unsupported,
        volume: { entries: [directory("000001-request.slot")], files: {} },
      },
      {
        expected: TASK_WORLD_PI_EXCHANGE_EXIT.conflict,
        volume: {
          entries: [file("000001-request.slot")],
          files: { "000001-request.slot": Buffer.from("{", "utf8") },
        },
      },
    ] as const

    for (const { expected, volume } of cases) {
      const run = runCollector(volume)
      expect(run.exit).toBe(expected)
      expect(run.stdout).toBe("")
      expect(run.stderr).toBe("")
    }
  })

  it("classifies missing and unreadable namespaces without leaking diagnostics", () => {
    const missing = runCollector({
      entries: [],
      files: {},
      readdirError: error("ENOENT"),
    })
    expect(missing).toMatchObject({
      exit: TASK_WORLD_PI_EXCHANGE_EXIT.absent,
      stdout: "",
      stderr: "",
    })

    const denied = runCollector({
      entries: [],
      files: {},
      readdirError: error("EACCES", "private path and bytes must not escape"),
    })
    expect(denied).toMatchObject({
      exit: TASK_WORLD_PI_EXCHANGE_EXIT.unreadable,
      stdout: "",
      stderr: "",
    })

    const unreadable = runCollector({
      entries: [file("000001-request.slot")],
      files: { "000001-request.slot": taskWorldPiExchangeV2RecordedSlot(Buffer.from("x")) },
      readErrors: { "000001-request.slot": error("EIO", "raw request canary") },
    })
    expect(unreadable).toMatchObject({
      exit: TASK_WORLD_PI_EXCHANGE_EXIT.unreadable,
      stdout: "",
      stderr: "",
    })
  })

  it("accepts exactly 512 KiB decoded aggregate while keeping direct transport below 1 MiB", () => {
    const half = TASK_WORLD_PI_EXCHANGE_RAW_MAX_BYTES / 2
    const request = taskWorldPiExchangeV2RecordedSlot(Buffer.alloc(half, 0x61))
    const response = taskWorldPiExchangeV2RecordedSlot(Buffer.alloc(half, 0x62))
    const run = runCollector({
      entries: [file("000001-response.slot"), file("000001-request.slot")],
      files: { "000001-request.slot": request, "000001-response.slot": response },
    })

    expect(run.exit).toBe(0)
    expect(Buffer.byteLength(run.stdout, "utf8")).toBeLessThanOrEqual(
      TASK_WORLD_PI_EXCHANGE_TRANSPORT_MAX_BYTES,
    )
    expect(Buffer.from(run.stdout, "utf8").toString("base64").length).toBeGreaterThan(
      TASK_WORLD_PI_EXCHANGE_TRANSPORT_MAX_BYTES,
    )
    const manifest = JSON.parse(run.stdout) as {
      slots: readonly { name: string; bytes_base64: string }[]
    }
    expect(
      manifest.slots.reduce((sum, slot) => {
        const envelope = JSON.parse(Buffer.from(slot.bytes_base64, "base64").toString("utf8")) as {
          size_bytes: number
        }
        return sum + envelope.size_bytes
      }, 0),
    ).toBe(TASK_WORLD_PI_EXCHANGE_RAW_MAX_BYTES)
  })

  it("refuses raw aggregate and per-file transport overflow at the bounded read edge", () => {
    const half = TASK_WORLD_PI_EXCHANGE_RAW_MAX_BYTES / 2
    const overRaw = runCollector({
      entries: [file("000001-request.slot"), file("000001-response.slot")],
      files: {
        "000001-request.slot": taskWorldPiExchangeV2RecordedSlot(Buffer.alloc(half, 0x61)),
        "000001-response.slot": taskWorldPiExchangeV2RecordedSlot(Buffer.alloc(half + 1, 0x62)),
      },
    })
    expect(overRaw).toMatchObject({
      exit: TASK_WORLD_PI_EXCHANGE_EXIT.tooLarge,
      stdout: "",
      stderr: "",
    })

    const oversizedName = "000001-request.slot"
    const preRead = runCollector({
      entries: [file(oversizedName)],
      files: { [oversizedName]: Buffer.from("must not be read", "utf8") },
      sizes: { [oversizedName]: TASK_WORLD_PI_EXCHANGE_TRANSPORT_MAX_BYTES + 1 },
    })
    expect(preRead).toMatchObject({
      exit: TASK_WORLD_PI_EXCHANGE_EXIT.tooLarge,
      stdout: "",
      stderr: "",
      reads: [],
    })

    const changedAfterStat = runCollector({
      entries: [file(oversizedName)],
      files: {
        [oversizedName]: Buffer.alloc(TASK_WORLD_PI_EXCHANGE_TRANSPORT_MAX_BYTES + 1, 0x61),
      },
      sizes: { [oversizedName]: 1 },
    })
    expect(changedAfterStat).toMatchObject({
      exit: TASK_WORLD_PI_EXCHANGE_EXIT.tooLarge,
      stdout: "",
      stderr: "",
    })
  })
})

type EntryKind = "file" | "directory" | "socket" | "symlink"
type FakeEntry = Readonly<{ name: string; kind: EntryKind }>

type FakeVolume = Readonly<{
  entries: readonly FakeEntry[]
  files: Readonly<Record<string, Buffer>>
  sizes?: Readonly<Record<string, number>>
  readdirError?: Error
  readErrors?: Readonly<Record<string, Error>>
}>

function file(name: string): FakeEntry {
  return { name, kind: "file" }
}

function directory(name: string): FakeEntry {
  return { name, kind: "directory" }
}

function symlink(name: string): FakeEntry {
  return { name, kind: "symlink" }
}

function socket(name: string): FakeEntry {
  return { name, kind: "socket" }
}

function error(code: string, message = code): Error {
  return Object.assign(new Error(message), { code })
}

function runCollector(volume: FakeVolume): Readonly<{
  exit: number
  stdout: string
  stderr: string
  reads: readonly string[]
}> {
  const stdout: Buffer[] = []
  const stderr: Buffer[] = []
  const reads: string[] = []
  const entry = (name: string) => volume.entries.find((candidate) => candidate.name === name)
  const nameFromPath = (path: string) => path.slice(`${EXCHANGE_DIRECTORY}/`.length)
  const dirent = ({ name, kind }: FakeEntry) => ({
    name,
    isFile: () => kind === "file",
    isDirectory: () => kind === "directory",
    isSocket: () => kind === "socket",
    isSymbolicLink: () => kind === "symlink",
  })
  const stats = (path: string) => {
    const name = nameFromPath(path)
    const found = entry(name)
    if (found === undefined) throw error("ENOENT")
    return {
      ...dirent(found),
      size: volume.sizes?.[name] ?? volume.files[name]?.byteLength ?? 0,
    }
  }
  const fs = {
    readdirSync(path: string, options?: Readonly<{ withFileTypes?: boolean }>) {
      expect(path).toBe(EXCHANGE_DIRECTORY)
      if (volume.readdirError !== undefined) throw volume.readdirError
      return options?.withFileTypes === true
        ? volume.entries.map(dirent)
        : volume.entries.map(({ name }) => name)
    },
    lstatSync: stats,
    readFileSync(path: string) {
      reads.push(path)
      const name = nameFromPath(path)
      const failure = volume.readErrors?.[name]
      if (failure !== undefined) throw failure
      const bytes = volume.files[name]
      if (bytes === undefined) throw error("ENOENT")
      return Buffer.from(bytes)
    },
  }
  let exit = 0
  try {
    new Script(taskWorldPiExchangeCollectorSource()).runInContext(
      createContext({
        require: (name: string) => {
          if (name === "node:fs") return fs
          if (name === "node:crypto") return { createHash }
          throw new Error(`unexpected module: ${name}`)
        },
        Buffer,
        TextDecoder,
        process: {
          stdout: { write: (chunk: string | Uint8Array) => stdout.push(Buffer.from(chunk)) },
          stderr: { write: (chunk: string | Uint8Array) => stderr.push(Buffer.from(chunk)) },
          exit: (code: number) => {
            throw { collectorExit: code }
          },
        },
      }),
    )
  } catch (failure) {
    if (
      typeof failure !== "object" ||
      failure === null ||
      !("collectorExit" in failure) ||
      typeof failure.collectorExit !== "number"
    )
      throw failure
    exit = failure.collectorExit
  }
  return {
    exit,
    stdout: Buffer.concat(stdout).toString("utf8"),
    stderr: Buffer.concat(stderr).toString("utf8"),
    reads,
  }
}
