import { createHash } from "node:crypto"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  collectTaskWorldWorkspaceVolume,
  measureTaskWorldWorkspaceVolume,
  removeTaskWorldWorkspaceVolume,
  seedTaskWorldWorkspaceVolume,
} from "../../src/runtime/docker-workspace-volume.js"
import { TASK_WORLD_WORKSPACE_FRAMES } from "../../src/runtime/task-world-workspace-frames.js"
import { scanTaskWorldWorkspace } from "../../src/runtime/task-world-workspace-reader.js"

// The host file system's exclusive create, made to report an alias the key did not foresee.
const injected = vi.hoisted(() => ({ eexist: null as string | null }))
vi.mock("../../src/runtime/task-world-workspace-writer.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/runtime/task-world-workspace-writer.js")>()
  return {
    ...actual,
    openTaskWorldCollectedFile: (...args: Parameters<typeof actual.openTaskWorldCollectedFile>) => {
      if (args[1] === injected.eexist)
        throw Object.assign(new Error("EEXIST: file already exists"), { code: "EEXIST" })
      return actual.openTaskWorldCollectedFile(...args)
    },
  }
})

const line = (value: unknown) => `${JSON.stringify(value)}\n`
const preamble = line({ frames: TASK_WORLD_WORKSPACE_FRAMES })
const names = {
  volume: "goppi-tr3d-fake-vol",
  holder: "goppi-tr3d-fake-holder",
  labels: { a: "b" },
}
let root: string
let docker: string

/** What the fake Docker CLI's next `exec` does, by the kind of program it is asked to run. */
function behave(input: Readonly<{ collect?: string; statfs?: string; seed?: string }>): void {
  for (const [name, script] of Object.entries(input)) writeFileSync(join(root, name), script)
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "goppi-tr3d-fake-"))
  docker = join(root, "docker")
  // exec: run the script for the program kind (seed reads stdin, statfs names statfsSync);
  // container inspect: absent after the forced removal; volume rm: removed.
  writeFileSync(
    docker,
    `#!/bin/sh
case "$1" in
exec)
  case "$*" in
  *statfsSync*) . "${root}/statfs" ;;
  *" -i "*) . "${root}/seed" ;;
  *) . "${root}/collect" ;;
  esac ;;
container)
  if [ "$2" = rm ]; then exit 0; fi
  echo "Error: No such container: x" >&2; exit 1 ;;
volume) exit 0 ;;
*) exit 99 ;;
esac
`,
  )
  chmodSync(docker, 0o755)
  writeFileSync(join(root, "stream"), "")
  injected.eexist = null
})

afterEach(async () => {
  // A holder marked unusable stays so for this module until it is removed; every test uses the
  // same holder name, so a test that stopped early must not leave the mark to the next one.
  await removeTaskWorldWorkspaceVolume({ executable: docker, timeoutMs: 5_000, names })
  rmSync(root, { recursive: true, force: true })
})

const statfsWithin = `printf '%s\\n' '{"bsize":4096,"blocks":32769,"bfree":32769,"files":10002,"ffree":10001}'`

describe("workspace volume effects against a fake Docker CLI", () => {
  it("refuses an alias the host's exclusive create finds and still reports later refusals", async () => {
    writeFileSync(
      join(root, "stream"),
      [
        preamble,
        line({ type: "file", path: "Sigma", mode: 0o644, size: 1 }),
        "a",
        line({ type: "file", path: "other", mode: 0o644, size: 1 }),
        "b",
        line({ type: "refused", path: "link", kind: "symlink" }),
        line({ type: "end", entries: 3 }),
      ].join(""),
    )
    behave({ collect: `cat "${root}/stream"; exit 0` })
    injected.eexist = "other"
    const destination = join(root, "out")
    const result = await collectTaskWorldWorkspaceVolume({
      executable: docker,
      holder: names.holder,
      destination,
      timeoutMs: 5_000,
    })
    expect(result).toEqual({
      kind: "refused",
      refusals: [
        { code: "path_collision", path: "other" },
        { code: "symlink", path: "link" },
      ],
    })
    expect(existsSync(destination)).toBe(false)
  })

  it("treats an unfinished stream from a collector that exited as a retryable transport failure", async () => {
    behave({ collect: `printf '%s' '${preamble}'; exit 0` })
    const result = await collectTaskWorldWorkspaceVolume({
      executable: docker,
      holder: names.holder,
      destination: join(root, "out"),
      timeoutMs: 5_000,
    })
    expect(result).toEqual({ kind: "unavailable", code: "DOCKER_UNAVAILABLE", retryable: true })
    expect(existsSync(join(root, "out"))).toBe(false)
  })

  it("makes a holder unusable after an exec that did not complete, until it is removed", async () => {
    behave({ collect: "exec sleep 10", statfs: statfsWithin })
    const holder = { executable: docker, holder: names.holder, timeoutMs: 300 }
    expect(
      await collectTaskWorldWorkspaceVolume({ ...holder, destination: join(root, "out") }),
    ).toEqual({
      kind: "unavailable",
      code: "DOCKER_UNAVAILABLE",
      retryable: false,
      detail: "WORKSPACE_HOLDER_UNUSABLE",
    })
    expect(await measureTaskWorldWorkspaceVolume({ ...holder, stage: "runtime" })).toEqual({
      kind: "unavailable",
      cause: "measurement_failed",
    })
    expect(
      await collectTaskWorldWorkspaceVolume({ ...holder, destination: join(root, "again") }),
    ).toMatchObject({ retryable: false, detail: "WORKSPACE_HOLDER_UNUSABLE" })
    expect(existsSync(join(root, "again"))).toBe(false)

    // Only the exec above must time out quickly; a loaded host can take longer than 300 ms to
    // start the fake CLI, so removal and the later measure get an ordinary limit.
    const settled = { ...holder, timeoutMs: 5_000 }
    expect(await removeTaskWorldWorkspaceVolume({ ...settled, names })).toEqual({ kind: "removed" })
    expect(await measureTaskWorldWorkspaceVolume({ ...settled, stage: "runtime" })).toEqual({
      kind: "within_limit",
      usage: { pages: 0, entries: 0 },
    })
  })

  it("keeps the seeder's own failure when it stops reading the streamed roster", async () => {
    const source = join(root, "roster")
    mkdirSync(join(source, ".git"), { recursive: true })
    writeFileSync(join(source, "big"), Buffer.alloc(4 * 1024 * 1024, 1))
    const files = scanTaskWorldWorkspace(source).files
    behave({ seed: `printf '%s\\n' '{"ok":false,"code":"volume_not_empty"}'; exit 1` })
    for (let attempt = 0; attempt < 8; attempt += 1)
      expect(
        await seedTaskWorldWorkspaceVolume({
          executable: docker,
          holder: names.holder,
          timeoutMs: 5_000,
          source,
          files,
        }),
      ).toEqual({
        kind: "unavailable",
        code: "DOCKER_UNAVAILABLE",
        retryable: false,
        detail: "SEED_VOLUME_NOT_EMPTY",
      })
  })

  it("seeds files that the caller holds in memory", async () => {
    behave({
      seed: `cat >"${root}/seeded"; printf '%s\\n' '{"ok":true,"entries":2}'`,
      statfs: statfsWithin,
    })
    const bytes = Buffer.from("text")
    const sha256 = `sha256:${createHash("sha256").update(bytes).digest("hex")}` as const
    expect(
      await seedTaskWorldWorkspaceVolume({
        executable: docker,
        holder: names.holder,
        timeoutMs: 5_000,
        source: (path) => (path === "a/b" ? bytes : Buffer.alloc(0)),
        files: [{ path: "a/b", mode: "100755", sha256, size_bytes: 4 }],
      }),
    ).toMatchObject({ kind: "seeded" })
    expect(readFileSync(join(root, "seeded"), "utf8")).toBe(
      [
        preamble,
        line({ type: "dir", path: "a", mode: 0o755 }),
        line({ type: "file", path: "a/b", mode: 0o755, size: 4 }),
        "text",
        line({ type: "end", entries: 2 }),
      ].join(""),
    )
  })

  it.each(["a directory", "the caller's memory"])(
    "stops a seed at a file from %s that is not the one its roster names",
    async (from) => {
      const directory = join(root, "roster")
      mkdirSync(join(directory, ".git"), { recursive: true })
      writeFileSync(join(directory, "a"), "a")
      const { files } = scanTaskWorldWorkspace(directory)
      writeFileSync(join(directory, "a"), "b")
      behave({
        seed: `cat >/dev/null; printf '%s\\n' '{"ok":true,"entries":1}'`,
        statfs: statfsWithin,
      })
      expect(
        await seedTaskWorldWorkspaceVolume({
          executable: docker,
          holder: names.holder,
          timeoutMs: 5_000,
          source: from === "a directory" ? directory : () => Buffer.from("b"),
          files,
        }),
      ).toEqual({ kind: "unavailable", code: "WORKSPACE_SOURCE_INVALID", retryable: false })
    },
  )

  it("refuses to retry a seed whose volume reports another mount's counters", async () => {
    const source = join(root, "roster")
    mkdirSync(join(source, ".git"), { recursive: true })
    writeFileSync(join(source, "a"), "a")
    behave({
      seed: `cat >/dev/null; printf '%s\\n' '{"ok":true,"entries":1}'`,
      statfs: `printf '%s\\n' '{"bsize":16384,"blocks":8193,"bfree":8193,"files":10002,"ffree":10001}'`,
    })
    expect(
      await seedTaskWorldWorkspaceVolume({
        executable: docker,
        holder: names.holder,
        timeoutMs: 5_000,
        source,
        files: scanTaskWorldWorkspace(source).files,
      }),
    ).toEqual({
      kind: "unavailable",
      code: "DOCKER_UNAVAILABLE",
      retryable: false,
      detail: "WORKSPACE_MOUNT_MISMATCH",
    })
  })
})
