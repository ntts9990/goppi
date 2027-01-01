import { type ChildProcess, fork } from "node:child_process"
import { once } from "node:events"
import {
  chmod,
  copyFile,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join, relative } from "node:path"
import { fileURLToPath } from "node:url"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { assertGateEvidence } from "../../src/gates/gate-evidence-admission.js"
import {
  declareSealedCallBudget,
  finishSealedCall,
  inspectSealedCallBudget,
  reserveSealedCall,
  SealedCallBudgetError,
  type SealedCallBudgetLocation,
} from "../../src/gates/sealed-call-budget.js"

const hooks = vi.hoisted(() => ({
  afterClaim: undefined as (() => Promise<void>) | undefined,
  beforeSync: undefined as ((path: string) => Promise<void>) | undefined,
}))
vi.mock("../../src/project/private-filesystem.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/project/private-filesystem.js")>()
  return {
    ...actual,
    syncDirectory: async (path: string) => {
      await hooks.beforeSync?.(path)
      await actual.syncDirectory(path)
    },
  }
})
vi.mock("../../src/project/authenticated-artifacts.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/project/authenticated-artifacts.js")>()
  return {
    ...actual,
    claimAuthenticatedArtifact: async (
      ...input: Parameters<typeof actual.claimAuthenticatedArtifact>
    ) => {
      const state = await actual.claimAuthenticatedArtifact(...input)
      await hooks.afterClaim?.()
      return state
    },
  }
})

const key = new Uint8Array(32).fill(3)
const sealedSetDigest = `sha256:${"a".repeat(64)}`
const directoryName = "a".repeat(64)
const otherSetDigest = `sha256:${"b".repeat(64)}`
let stateRoot: string

beforeEach(async () => {
  stateRoot = await realpath(await mkdtemp(join(tmpdir(), "goppi-sealed-calls-")))
})
afterEach(async () => {
  hooks.afterClaim = undefined
  hooks.beforeSync = undefined
  await rm(stateRoot, { recursive: true, force: true })
})

async function declared(
  maxCalls: number,
  setDigest = sealedSetDigest,
): Promise<SealedCallBudgetLocation> {
  const { budget_digest } = await declareSealedCallBudget({
    stateRoot,
    key,
    sealedSetDigest: setDigest,
    maxCalls,
  })
  return { stateRoot, key, sealedSetDigest: setDigest, registeredBudgetDigest: budget_digest }
}

const file = (...path: readonly string[]) => join(stateRoot, directoryName, ...path)
const otherSetFile = (...path: readonly string[]) => join(stateRoot, "b".repeat(64), ...path)

async function code(run: Promise<unknown>): Promise<string> {
  try {
    await run
  } catch (cause) {
    if (cause instanceof SealedCallBudgetError) return cause.code
    throw cause
  }
  return "accepted"
}

async function refusal(run: Promise<unknown>): Promise<SealedCallBudgetError> {
  const cause = await run.then(
    () => new Error("expected a refusal"),
    (reason: unknown) => reason,
  )
  if (cause instanceof SealedCallBudgetError) return cause
  throw cause
}

const diskFull = () =>
  Object.assign(new Error("no space left"), { code: "ENOSPC", syscall: "write" })

/** Every operation refuses, so no path treats the damaged state as a budget. */
async function expectRefused(location: SealedCallBudgetLocation, expected: string): Promise<void> {
  expect(await code(reserveSealedCall(location))).toBe(expected)
  expect(await code(inspectSealedCallBudget(location))).toBe(expected)
}

describe("sealed call budget", () => {
  it("grants exactly the declared number of calls, finished or not", async () => {
    const location = await declared(3)
    const first = await reserveSealedCall(location)
    expect(first).toMatchObject({ call_index: 1, max_calls: 3 })
    await finishSealedCall(location, first)
    expect((await reserveSealedCall(location)).call_index).toBe(2)
    expect((await reserveSealedCall(location)).call_index).toBe(3)
    expect(await code(reserveSealedCall(location))).toBe("BUDGET_EXHAUSTED")
    expect(await code(reserveSealedCall(location))).toBe("BUDGET_EXHAUSTED")
    expect(await inspectSealedCallBudget(location)).toEqual({
      max_calls: 3,
      spent_calls: 3,
      unfinished_calls: [2, 3],
    })
  })

  it("finishes a call once, and only for the caller that reserved it", async () => {
    const location = await declared(2)
    const reservation = await reserveSealedCall(location)
    const forged = { ...reservation, reservation_id: `sha256:${"0".repeat(64)}` }
    expect(await code(finishSealedCall(location, forged))).toBe("RESERVATION_INVALID")
    expect(await code(finishSealedCall(location, { ...reservation, call_index: 2 }))).toBe(
      "RESERVATION_INVALID",
    )
    expect(
      await code(finishSealedCall(location, { ...reservation, budget_digest: otherSetDigest })),
    ).toBe("RESERVATION_INVALID")
    await finishSealedCall(location, reservation)
    expect(await code(finishSealedCall(location, reservation))).toBe("RESERVATION_INVALID")
    expect((await inspectSealedCallBudget(location)).spent_calls).toBe(1)
  })

  it("refuses invalid declarations and a key of the wrong size", async () => {
    for (const maxCalls of [0, -1, 1.5, Number.NaN, 101])
      expect(
        await code(declareSealedCallBudget({ stateRoot, key, sealedSetDigest, maxCalls })),
      ).toBe("INPUT_INVALID")
    expect(
      await code(
        declareSealedCallBudget({ stateRoot, key: key.slice(1), sealedSetDigest, maxCalls: 1 }),
      ),
    ).toBe("INPUT_INVALID")
    expect(await readdir(stateRoot)).toEqual([])
  })

  it("refuses a relative state root, which would follow the working directory", async () => {
    const location = await declared(1)
    const moving = relative(process.cwd(), stateRoot)
    await expectRefused({ ...location, stateRoot: moving }, "INPUT_INVALID")
    expect(
      await code(
        declareSealedCallBudget({
          stateRoot: moving,
          key,
          sealedSetDigest: otherSetDigest,
          maxCalls: 1,
        }),
      ),
    ).toBe("INPUT_INVALID")
  })

  it.each(["777", "770", "722", "755"])(
    "says how to repair a state root or a set directory that is not private (mode %s)",
    async (octal) => {
      const mode = Number.parseInt(octal, 8)
      const location = await declared(2)
      const reservation = await reserveSealedCall(location)
      for (const directory of [stateRoot, file()]) {
        await chmod(directory, mode)
        await expectRefused(location, "STATE_DIRECTORY_UNSAFE")
        const { message } = await refusal(finishSealedCall(location, reservation))
        expect(message).toContain(`found mode 0${octal}, required 0700`)
        expect(message).toContain(`run: chmod 700 '${basename(directory)}'`)
        expect(message).not.toContain(stateRoot)
        await chmod(directory, 0o700)
      }
      await chmod(stateRoot, mode)
      const other = { stateRoot, key, sealedSetDigest: otherSetDigest, maxCalls: 1 }
      expect((await refusal(declareSealedCallBudget(other))).message).toContain("chmod 700")
      expect(await readdir(stateRoot)).toEqual([directoryName])
      await chmod(stateRoot, 0o700)
      await finishSealedCall(location, reservation)
    },
  )

  it("names the part of the path that is a symbolic link", async () => {
    const location = await declared(1)
    await symlink(stateRoot, join(stateRoot, "a-link"))
    const linked = { ...location, stateRoot: join(stateRoot, "a-link") }
    const below = { ...location, stateRoot: join(stateRoot, "a-link", "state") }
    await rename(file(), join(stateRoot, "moved"))
    await symlink(join(stateRoot, "moved"), file())
    for (const [run, part] of [
      [() => reserveSealedCall(linked), "a-link"],
      [() => reserveSealedCall(below), "a-link"],
      [() => declareSealedCallBudget({ ...below, maxCalls: 1 }), "a-link"],
      [() => reserveSealedCall(location), directoryName],
    ] as const) {
      const error = await refusal(run())
      expect(error.code).toBe("STATE_DIRECTORY_UNSAFE")
      expect(error.message).toContain(`'${part}' is a symbolic link`)
      expect(error.message).not.toContain(stateRoot)
    }
  })

  it.runIf(process.platform === "darwin")(
    "names a system link given as the state root",
    async () => {
      const location = { stateRoot: "/tmp", key, sealedSetDigest }
      const reading = { ...location, registeredBudgetDigest: otherSetDigest }
      for (const run of [
        () => declareSealedCallBudget({ ...location, maxCalls: 1 }),
        () => reserveSealedCall(reading),
      ])
        expect((await refusal(run())).message).toContain("'tmp' is a symbolic link")
    },
  )

  it("never creates a budget on reserve, and never declares one twice", async () => {
    const registeredBudgetDigest = `sha256:${"b".repeat(64)}`
    await expectRefused(
      { stateRoot, key, sealedSetDigest, registeredBudgetDigest },
      "BUDGET_NOT_DECLARED",
    )
    const location = await declared(1)
    expect(
      await code(declareSealedCallBudget({ stateRoot, key, sealedSetDigest, maxCalls: 9 })),
    ).toBe("BUDGET_ALREADY_DECLARED")
    await reserveSealedCall(location)
    expect(await code(reserveSealedCall(location))).toBe("BUDGET_EXHAUSTED")
  })

  it("refuses after the state is deleted, also when it is declared again", async () => {
    const location = await declared(1)
    await reserveSealedCall(location)
    await rm(file(), { recursive: true })
    await expectRefused(location, "BUDGET_NOT_DECLARED")
    await declareSealedCallBudget({ stateRoot, key, sealedSetDigest, maxCalls: 1 })
    await expectRefused(location, "BUDGET_MISMATCH")
  })

  it("gives no fresh budget when the declaration record of a spent one is deleted", async () => {
    const location = await declared(1)
    await reserveSealedCall(location)
    await rm(file("declaration", "budget.json"))
    await expectRefused(location, "STATE_INVALID")
    expect(
      await code(declareSealedCallBudget({ stateRoot, key, sealedSetDigest, maxCalls: 1 })),
    ).toBe("STATE_INVALID")
    expect(await readdir(file("calls"))).toEqual(["0001.json"])
    expect(await readdir(file("tokens"))).toEqual([])
  })

  it.each([1, 2, 4])(
    "leaves nothing in the way of a retry when a declaration stops at write %i of 4",
    async (stop) => {
      const declare = () =>
        declareSealedCallBudget({ stateRoot, key, sealedSetDigest, maxCalls: 3 })
      let claims = 0
      hooks.afterClaim = async () => {
        claims += 1
        if (claims === stop) throw diskFull()
      }
      expect(await code(declare())).toBe("STATE_UNAVAILABLE")
      hooks.afterClaim = undefined
      expect(await readdir(stateRoot)).toEqual([])
      const { budget_digest: registeredBudgetDigest } = await declare()
      const location = { stateRoot, key, sealedSetDigest, registeredBudgetDigest }
      expect((await reserveSealedCall(location)).call_index).toBe(1)
    },
  )

  it("declares beside what a killed declaration left, which is no budget", async () => {
    const killed = await declared(1)
    await rm(file("declaration", "budget.json"))
    await rename(file(), join(stateRoot, ".declaring-killed"))
    await expectRefused(killed, "BUDGET_NOT_DECLARED")
    expect((await reserveSealedCall(await declared(1))).call_index).toBe(1)
    await expectRefused(killed, "BUDGET_MISMATCH")
  })

  it("returns the digest of a budget that is in place although its last sync failed", async () => {
    hooks.beforeSync = async (path) => {
      if (path === stateRoot && (await readdir(stateRoot)).includes(directoryName)) throw diskFull()
    }
    const location = await declared(1)
    hooks.beforeSync = undefined
    expect((await reserveSealedCall(location)).call_index).toBe(1)
  })

  it("lets one of several concurrent declarations win and tells the others so", async () => {
    const results = await Promise.all(
      [1, 2, 3, 4].map((maxCalls) =>
        declareSealedCallBudget({ stateRoot, key, sealedSetDigest, maxCalls }).catch(
          (cause: unknown) => (cause as SealedCallBudgetError).code,
        ),
      ),
    )
    const [winner, ...more] = results.filter((result) => typeof result !== "string")
    expect(more).toEqual([])
    expect(results.filter((result) => result === "BUDGET_ALREADY_DECLARED")).toHaveLength(3)
    expect(await readdir(stateRoot)).toEqual([directoryName])
    const registeredBudgetDigest = winner?.budget_digest ?? ""
    expect(
      await inspectSealedCallBudget({ stateRoot, key, sealedSetDigest, registeredBudgetDigest }),
    ).toMatchObject({ max_calls: winner?.max_calls, spent_calls: 0 })
  })

  it("refuses another set's budget and records under the same key", async () => {
    const location = await declared(1)
    const other = await declared(1, otherSetDigest)
    await reserveSealedCall(location)
    await rm(file("calls", "0001.json"))
    await copyFile(otherSetFile("tokens", "0001.json"), file("tokens", "0001.json"))
    await expectRefused(location, "STATE_INVALID")
    // The other set's whole genuine state, under this set's name and with its registered digest.
    await rm(file(), { recursive: true })
    await rename(otherSetFile(), file())
    await expectRefused({ ...other, sealedSetDigest }, "BUDGET_MISMATCH")
  })

  it("writes records whose tags do not pass as gate evidence", async () => {
    await declared(1)
    for (const path of [file("declaration", "budget.json"), file("tokens", "0001.json")]) {
      const { authentication_tag: tag, ...record } = JSON.parse(await readFile(path, "utf8"))
      expect(() => assertGateEvidence(record, tag, key)).toThrow("EVIDENCE_UNAUTHENTICATED")
    }
  })

  it.each([
    ["a deleted call record", () => rm(file("calls", "0001.json"))],
    ["all call records deleted", () => rm(file("calls"), { recursive: true })],
    ["a deleted unspent token", () => rm(file("tokens", "0002.json"))],
    ["all tokens deleted", () => rm(file("tokens"), { recursive: true })],
    ["an empty call record", () => writeFile(file("calls", "0001.json"), "")],
    ["a call record that is not JSON", () => writeFile(file("calls", "0001.json"), "{\n")],
    [
      "a token moved into a spent slot",
      async () => {
        await rm(file("calls", "0001.json"))
        await rename(file("tokens", "0002.json"), file("tokens", "0001.json"))
      },
    ],
    [
      "a call record copied over another slot",
      () => copyFile(file("calls", "0001.json"), file("calls", "0002.json")),
    ],
    [
      "a raised limit",
      async () => {
        const text = await readFile(file("declaration", "budget.json"), "utf8")
        await writeFile(
          file("declaration", "budget.json"),
          text.replace('"max_calls":3', '"max_calls":9'),
        )
      },
    ],
    [
      "a call record behind a symbolic link",
      async () => {
        await rename(file("calls", "0001.json"), join(stateRoot, "moved.json"))
        await symlink(join(stateRoot, "moved.json"), file("calls", "0001.json"))
      },
    ],
    [
      "a finish record replaced by the call record",
      () => copyFile(file("calls", "0001.json"), file("finished", "0001.json")),
    ],
    ["a call record others can write", () => chmod(file("calls", "0001.json"), 0o666)],
    [
      "a finish record without its call",
      async () => {
        await copyFile(file("finished", "0001.json"), file("finished", "0002.json"))
      },
    ],
  ])("refuses every further call after %s", async (_name, tamper) => {
    const location = await declared(3)
    await finishSealedCall(location, await reserveSealedCall(location))
    await tamper()
    await expectRefused(location, "STATE_INVALID")
  })

  it("refuses records written with another key", async () => {
    const location = await declared(2)
    await expectRefused({ ...location, key: new Uint8Array(32).fill(4) }, "STATE_INVALID")
  })

  it("counts a call interrupted between its record and its token as spent", async () => {
    const location = await declared(2)
    const token = await readFile(file("tokens", "0001.json"))
    await reserveSealedCall(location)
    await writeFile(file("tokens", "0001.json"), token, { mode: 0o600 })
    expect(await inspectSealedCallBudget(location)).toEqual({
      max_calls: 2,
      spent_calls: 1,
      unfinished_calls: [1],
    })
    expect((await reserveSealedCall(location)).call_index).toBe(2)
    expect(await code(reserveSealedCall(location))).toBe("BUDGET_EXHAUSTED")
  })

  it("grants nothing when the slot's token went away while it was being claimed", async () => {
    const location = await declared(2)
    hooks.afterClaim = () => rm(file("tokens", "0001.json"))
    expect(await code(reserveSealedCall(location))).toBe("STATE_INVALID")
  })

  it("grants each call once to concurrent callers in one process", async () => {
    const location = await declared(4)
    const results = await Promise.all(
      Array.from({ length: 12 }, () =>
        reserveSealedCall(location).then(
          ({ call_index }) => call_index,
          (cause: unknown) => (cause as SealedCallBudgetError).code,
        ),
      ),
    )
    expect(results.filter((result) => typeof result === "number").sort()).toEqual([1, 2, 3, 4])
    expect(results.filter((result) => result === "BUDGET_EXHAUSTED")).toHaveLength(8)
  })

  it("grants each call at most once across processes, and keeps it spent after a kill", async () => {
    const location = await declared(5)
    const workers = Array.from({ length: 3 }, () => startWorker(location, 4))
    try {
      await Promise.all(workers.map((worker) => message(worker)))
      const results = await Promise.all(
        workers.map((worker) => {
          const reported = message(worker)
          worker.send("start")
          return reported as Promise<{ results: readonly (number | string)[] }>
        }),
      )
      const outcomes = results.flatMap((result) => result.results)
      const granted = outcomes.filter((outcome) => typeof outcome === "number")
      expect(outcomes).toHaveLength(12)
      expect(granted.length).toBeGreaterThan(0)
      expect(new Set(granted).size).toBe(granted.length)
      // A slow host may give up waiting for another process's write; that is a refusal too.
      for (const refused of outcomes.filter((outcome) => typeof outcome === "string"))
        expect(["BUDGET_EXHAUSTED", "STATE_UNAVAILABLE"]).toContain(refused)
      // Killed between reserve and finish: no call comes back.
      await Promise.all(
        workers.map((worker) => {
          const exited = once(worker, "exit")
          worker.kill("SIGKILL")
          return exited
        }),
      )
      const { spent_calls: spent, unfinished_calls: unfinished } =
        await inspectSealedCallBudget(location)
      expect(unfinished).toHaveLength(spent)
      expect(unfinished).toEqual(expect.arrayContaining(granted))
      for (let call = spent; call < 5; call += 1)
        expect(granted).not.toContain((await reserveSealedCall(location)).call_index)
      expect(await code(reserveSealedCall(location))).toBe("BUDGET_EXHAUSTED")
    } finally {
      for (const worker of workers) worker.kill("SIGKILL")
    }
  })
})

function startWorker(location: SealedCallBudgetLocation, attempts: number): ChildProcess {
  return fork(
    fileURLToPath(new URL("./fixtures/sealed-call-worker.ts", import.meta.url)),
    [
      location.stateRoot,
      location.sealedSetDigest,
      location.registeredBudgetDigest,
      String(attempts),
    ],
    { execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "inherit", "ipc"] },
  )
}

async function message(worker: ChildProcess): Promise<unknown> {
  const [value] = (await Promise.race([
    once(worker, "message"),
    once(worker, "exit").then(() => {
      throw new Error("worker exited early")
    }),
  ])) as [unknown]
  return value
}
