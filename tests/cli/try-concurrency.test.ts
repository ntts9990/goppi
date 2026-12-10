import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir, open, readdir, readFile, realpath, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { runTry as runTryImplementation } from "../../src/cli/try.js"

const runTry: typeof runTryImplementation = (argv, context, dependencies) =>
  runTryImplementation(
    argv.includes("--help") ? argv : ["--backend", "docker", ...argv],
    context,
    dependencies,
  )

import {
  claimTryDirectory,
  TRY_MARKER,
  type TryDirectoryClaim,
} from "../../src/cli/try-directory.js"
import { unclaimedNote } from "../../src/cli/try-refusal.js"
import { capture, context, directory, fakeDocker, recordingService } from "./try-fixtures.js"

type Outcome = Readonly<{ claim?: TryDirectoryClaim; failureCode?: string; remediation?: string }>

const restorers: Array<() => void> = []

afterEach(() => {
  for (const restore of restorers.splice(0)) restore()
})

/**
 * Holds every marker write at the point between the marker's exclusive create and its content:
 * the window a real process is in for microseconds. `release(n)` lets the n-th held write go on.
 */
async function holdMarkerWrites(base: string) {
  const probe = await open(join(base, "probe"), "w")
  const prototype = Object.getPrototypeOf(probe) as { writeFile: (...args: unknown[]) => unknown }
  await probe.close()
  const original = prototype.writeFile
  const gates: Array<() => void> = []
  prototype.writeFile = async function (this: unknown, ...args: unknown[]) {
    if (String(args[0]).includes("goppi.try_directory.v1")) {
      await new Promise<void>((resolve) => gates.push(resolve))
    }
    return original.apply(this, args)
  }
  restorers.push(() => {
    prototype.writeFile = original
  })
  return {
    held: async (count: number) => {
      while (gates.length < count) await new Promise((resolve) => setTimeout(resolve, 1))
    },
    release: (index: number) => gates[index]?.(),
    /** Resolves to how many writes are held once nothing else has happened for a while. */
    settled: async () => {
      await new Promise((resolve) => setTimeout(resolve, 100))
      return gates.length
    },
  }
}

function settle(claim: Promise<TryDirectoryClaim>): Promise<Outcome> {
  return claim.then(
    (value) => ({ claim: value }),
    (cause: { refusal?: { failure_code: string; remediation: string } }) => ({
      failureCode: cause.refusal?.failure_code ?? String(cause),
      remediation: cause.refusal?.remediation ?? "",
    }),
  )
}

function claim(dir: string, scenario: "better" | "worse") {
  return settle(claimTryDirectory(dir, scenario, { created: undefined, changes: [] }))
}

describe("goppi try: two claims of one new directory", { timeout: 30_000 }, () => {
  it("lets the second claim refuse as busy while the first is between creating and writing its marker", async () => {
    const base = await realpath(await directory())
    const dir = join(base, "t")
    const writes = await holdMarkerWrites(base)

    const first = claim(dir, "better")
    await writes.held(1)
    const second = await claim(dir, "worse")
    writes.release(0)
    const winner = await first

    expect(second).toMatchObject({ failureCode: "TRY_DIRECTORY_BUSY" })
    expect(second.remediation).not.toContain("Nothing was written")
    expect(winner.claim).toBeDefined()
    expect(JSON.parse(await readFile(join(dir, TRY_MARKER), "utf8"))).toMatchObject({
      scenario: "better",
    })
    await winner.claim?.releaseLock()
  })

  it("never leaves a claimed directory without its marker", async () => {
    const base = await realpath(await directory())
    const dir = join(base, "t")
    const writes = await holdMarkerWrites(base)

    const first = claim(dir, "better")
    await writes.held(1)
    const second = claim(dir, "worse")
    // The second claim either refuses at once or would be held at its own marker write.
    const held = await writes.settled()
    writes.release(0)
    const winner = await first
    await mkdir(join(dir, ".goppi"))
    if (held > 1) writes.release(1)
    const loser = await second

    expect(winner.claim).toBeDefined()
    expect(loser).toMatchObject({ failureCode: "TRY_DIRECTORY_BUSY" })
    expect((await readdir(dir)).sort()).toEqual([".goppi", TRY_MARKER, ".goppi-try.lock"].sort())
    expect(JSON.parse(await readFile(join(dir, TRY_MARKER), "utf8"))).toMatchObject({
      scenario: "better",
    })
    await winner.claim?.releaseLock()
  })

  it("gives one success and one TRY_DIRECTORY_BUSY when two runs start together", async () => {
    for (let round = 0; round < 5; round += 1) {
      const cwd = await directory()
      let arrived = 0
      let go: () => void = () => {}
      const barrier = new Promise<void>((resolve) => {
        go = resolve
      })
      // Either run may take the directory's lock first. That run holds it, before writing its
      // marker, until the other has answered, so the other finds the lock taken, never the marker,
      // however far behind it reaches the claim. The holder cannot answer first. Only the first
      // run there waits, so a lock that let both in fails the assertions below instead of hanging.
      let holding = false
      let answer: () => void = () => {}
      const answered = new Promise<void>((resolve) => {
        answer = resolve
      })
      const together = (scenario: "better" | "worse") => {
        const output = capture()
        const docker = fakeDocker(cwd, recordingService())
        return {
          output,
          run: runTry(["--dir", "d", "--scenario", scenario, "--json"], context(output, cwd), {
            ...docker,
            inspectDocker: async (images, executable, signal) => {
              arrived += 1
              if (arrived === 2) go()
              await barrier
              await docker.inspectDocker?.(images, executable, signal)
            },
            claimHooks: {
              beforeMarker: async () => {
                if (holding) return
                holding = true
                await answered
              },
            },
          }).finally(answer),
        }
      }
      const better = together("better")
      const worse = together("worse")
      const codes = [await better.run, await worse.run].sort()
      const results = [JSON.parse(better.output.stdout), JSON.parse(worse.output.stdout)]

      expect(codes).toEqual([0, 3])
      const winner = results.find((result) => result.status === "success")
      const loser = results.find((result) => result.status === "refused")
      expect(loser).toMatchObject({ failure_code: "TRY_DIRECTORY_BUSY" })
      // The directory holds the winner's run: the loser never claims it made it, and never sends
      // anyone to remove it.
      expect(loser.remediation).not.toContain("created")
      expect(loser.remediation).not.toContain("remove that directory")
      expect(loser.remediation).toMatch(
        /Nothing was written\.|this run left nothing of its own in it; leave it to that run\./u,
      )
      const marker = JSON.parse(await readFile(join(cwd, "d", TRY_MARKER), "utf8"))
      const active = JSON.parse(
        await readFile(join(cwd, "d", ".goppi/examples/local/active-scenario.json"), "utf8"),
      )
      expect(marker.scenario).toBe(winner.scenario)
      expect(active.scenario).toBe(winner.scenario)
    }
  })

  it("records the directory as created only by the claim whose own mkdir made it", async () => {
    for (let round = 0; round < 20; round += 1) {
      const base = await realpath(await directory())
      const dir = join(base, "t")
      const writes = [
        { created: undefined as string | undefined, changes: [] as string[] },
        { created: undefined as string | undefined, changes: [] as string[] },
      ]
      const outcomes = await Promise.all([
        settle(claimTryDirectory(dir, "better", writes[0] as (typeof writes)[0])),
        settle(claimTryDirectory(dir, "worse", writes[1] as (typeof writes)[1])),
      ])

      expect(writes.filter((write) => write.created === dir)).toHaveLength(1)
      const loser = outcomes.findIndex((outcome) => outcome.claim === undefined)
      expect(loser).not.toBe(-1)
      if (writes[loser]?.created !== undefined) {
        // The loser made the directory and the winner took it: it says so, and says to leave it.
        expect(unclaimedNote(writes[loser], true)).toContain("leave it to that run")
        expect(unclaimedNote(writes[loser], true)).not.toContain("created")
      } else {
        expect(unclaimedNote(writes[loser] as (typeof writes)[0])).toBe("Nothing was written.")
      }
      for (const outcome of outcomes) await outcome.claim?.releaseLock()
    }
  })

  it("says what it removed when it stops after taking back an abandoned empty marker", async () => {
    const cwd = await directory()
    const project = join(cwd, "goppi-try")
    await mkdir(project)
    await writeFile(join(project, TRY_MARKER), "", { mode: 0o600 })
    const output = capture()

    const exitCode = await runTry(["--json"], context(output, cwd), {
      ...fakeDocker(cwd, recordingService()),
      claimHooks: { beforeMarker: () => writeFile(join(project, "theirs.txt"), "theirs\n") },
    })

    expect(exitCode).toBe(3)
    const result = JSON.parse(output.stdout)
    expect(result.failure_code).toBe("TRY_DIRECTORY_CHANGED")
    expect(result.remediation).toContain(
      `removed the empty ${join(await realpath(project), TRY_MARKER)}`,
    )
    expect(result.remediation).not.toContain("Nothing was written")
  })
})

describe("goppi try: a signal after the result is printed", { timeout: 60_000 }, () => {
  it.each(["SIGINT", "SIGTERM"] as const)(
    "keeps the exit code the printed result names when %s arrives after it",
    async (signal) => {
      const cwd = await directory()
      const printed = join(cwd, "printed")
      // Holds the process for a moment as it exits, after goppi try has printed its result, and
      // says so, so the signal is sure to arrive after the result and before the process ends.
      const preload = join(cwd, "hold-at-exit.mjs")
      await writeFile(
        preload,
        `import { writeFileSync } from "node:fs"
process.once("exit", () => {
  writeFileSync(${JSON.stringify(printed)}, "")
  const until = Date.now() + 1500
  while (Date.now() < until) {}
})
`,
      )
      // Run from the repository, where `--import tsx` resolves; the refusal writes nothing.
      const child = spawn(
        process.execPath,
        [
          "--import",
          "tsx",
          "--import",
          preload,
          resolve("src/cli.ts"),
          "try",
          "--backend",
          "docker",
          "--dir",
          join(cwd, "goppi-try"),
          "--json",
        ],
        {
          env: { ...process.env, GOPPI_DOCKER_EXECUTABLE: "" },
          stdio: ["ignore", "pipe", "pipe"],
        },
      )
      let stdout = ""
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString()
      })
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolve) => child.on("exit", (code, received) => resolve({ code, signal: received })),
      )
      for (let waited = 0; !existsSync(printed); waited += 5) {
        if (waited > 30_000) throw new Error("goppi try never reached its exit")
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
      child.kill(signal)
      const { code, signal: killedBy } = await exited

      const result = JSON.parse(stdout)
      expect(result).toMatchObject({ failure_code: "DOCKER_EXECUTABLE_UNAVAILABLE" })
      expect(killedBy).toBeNull()
      expect(code).toBe(result.exit_code)
    },
  )
})
