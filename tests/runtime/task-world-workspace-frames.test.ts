import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

import {
  createTaskWorldWorkspaceFrameParser,
  TASK_WORLD_WORKSPACE_FRAME_HEADER_BYTES,
  TASK_WORLD_WORKSPACE_FRAMES,
  TASK_WORLD_WORKSPACE_STREAM_BYTES,
  type TaskWorldWorkspaceCollection,
  type TaskWorldWorkspaceFrameEvent,
  taskWorldWorkspaceCollectSource,
  taskWorldWorkspaceFrameLine,
  taskWorldWorkspaceSeedSource,
} from "../../src/runtime/task-world-workspace-frames.js"
import { TASK_WORLD_WORKSPACE_RUNTIME_BYTES } from "../../src/runtime/task-world-workspace-volume.js"

const CAP = TASK_WORLD_WORKSPACE_RUNTIME_BYTES
const preamble = `${JSON.stringify({ frames: TASK_WORLD_WORKSPACE_FRAMES })}\n`
const line = (value: unknown) => `${JSON.stringify(value)}\n`
const dir = (path: string, mode = 0o755) => line({ type: "dir", path, mode })
const fileHeader = (path: string, size: number, mode = 0o644) =>
  line({ type: "file", path, mode, size })
const refused = (path: string, kind: string) => line({ type: "refused", path, kind })
const end = (entries: number) => line({ type: "end", entries })

/** Parses a stream in chunks of `chunk` bytes, recording the write events. */
function parse(
  parts: readonly (string | Uint8Array)[],
  chunk = Number.POSITIVE_INFINITY,
): Readonly<{ result: TaskWorldWorkspaceCollection; events: TaskWorldWorkspaceFrameEvent[] }> {
  const stream = Buffer.concat(parts.map((part) => Buffer.from(part)))
  const parser = createTaskWorldWorkspaceFrameParser()
  const events: TaskWorldWorkspaceFrameEvent[] = []
  for (let offset = 0; offset < stream.byteLength; offset += Math.min(chunk, stream.byteLength)) {
    const piece = stream.subarray(offset, offset + Math.min(chunk, stream.byteLength))
    if (!parser.push(piece, (event) => events.push(event))) break
  }
  return { result: parser.finish(), events }
}

function codes(result: TaskWorldWorkspaceCollection): string[] {
  return result.kind === "refused" ? result.refusals.map((refusal) => refusal.code) : []
}

const sha = (bytes: string | Uint8Array) =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`

describe("workspace frame parser", () => {
  it("admits directories and files in order, whatever the chunking", () => {
    const stream = [
      preamble,
      dir("src"),
      fileHeader("src/a.js", 5),
      "hello",
      fileHeader("run.sh", 2, 0o755),
      "#!",
      fileHeader("empty", 0),
      end(4),
    ]
    for (const chunk of [1, 3, 4096, Number.POSITIVE_INFINITY]) {
      const { result, events } = parse(stream, chunk)
      expect(result).toEqual({
        kind: "accepted",
        directories: ["src"],
        files: [
          { path: "src/a.js", mode: "100644", sha256: sha("hello"), size_bytes: 5 },
          { path: "run.sh", mode: "100755", sha256: sha("#!"), size_bytes: 2 },
          { path: "empty", mode: "100644", sha256: sha(""), size_bytes: 0 },
        ],
        bytes: 7,
      })
      const written = Buffer.concat(
        events.flatMap((event) => (event.kind === "file_bytes" ? [event.bytes] : [])),
      )
      expect(written.toString()).toBe("hello#!")
      expect(events.filter((event) => event.kind !== "file_bytes")).toEqual([
        { kind: "directory", path: "src" },
        { kind: "file_start", path: "src/a.js" },
        { kind: "file_end" },
        { kind: "file_start", path: "run.sh" },
        { kind: "file_end" },
        { kind: "file_start", path: "empty" },
        { kind: "file_end" },
      ])
    }
  })

  it("breaks on a stream that violates the frame contract", () => {
    const long = `${line({ type: "dir", path: "a", mode: 0o755 }).slice(0, -2)}${" ".repeat(TASK_WORLD_WORKSPACE_FRAME_HEADER_BYTES)}}\n`
    const cases: [readonly (string | Uint8Array)[], string][] = [
      [[long], "frame_header_too_large"],
      [[preamble, long], "frame_header_too_large"],
      [[line({ frames: "goppi.task_world_workspace_frames.v2" })], "frame_schema_unsupported"],
      [[line({ frames: TASK_WORLD_WORKSPACE_FRAMES, extra: 1 })], "frame_malformed"],
      [[preamble, "not json\n"], "frame_malformed"],
      [[preamble, Buffer.from([0x7b, 0xff, 0x7d, 0x0a])], "frame_malformed"],
      [[preamble, line([])], "frame_malformed"],
      [[preamble, line({ type: "dir", path: "a", mode: 0o755, x: 1 })], "frame_malformed"],
      [[preamble, line({ type: "dir", path: "a", mode: -1 })], "frame_malformed"],
      [[preamble, line({ type: "dir", path: "a", mode: 0o10000 })], "frame_malformed"],
      [[preamble, line({ type: "file", path: "a", mode: 0o644, size: 1.5 })], "frame_malformed"],
      [[preamble, line({ type: "file", path: "a", mode: 0o644, size: -1 })], "frame_malformed"],
      [[preamble, line({ type: "link", path: "a", mode: 0o644 })], "frame_malformed"],
      [[preamble, refused("a", "teleport")], "frame_malformed"],
      [[preamble, line({ type: "dir", path: "a".repeat(513), mode: 0o755 })], "frame_malformed"],
      [[preamble, end(1)], "frame_malformed"],
      // A size that undercounts its bytes leaves content where a header must be.
      [[preamble, fileHeader("a", 3), "abcde", end(1)], "frame_malformed"],
      // A size that overcounts runs past the end of the stream.
      [[preamble, fileHeader("a", 10), "abcde"], "stream_truncated"],
      [[preamble, dir("a")], "stream_truncated"],
      [[preamble, dir("a"), '{"type":"end"'], "stream_truncated"],
      [[], "stream_truncated"],
      [[preamble, end(0), "x"], "trailing_bytes"],
      [[preamble, end(0), end(0)], "trailing_bytes"],
      [[preamble, fileHeader("a", CAP + 1)], "file_too_large"],
      [
        [
          preamble,
          fileHeader("a", CAP / 2 + 1),
          Buffer.alloc(CAP / 2 + 1),
          fileHeader("b", CAP / 2),
        ],
        "content_limit",
      ],
    ]
    for (const [stream, code] of cases) {
      const { result } = parse(stream)
      expect(codes(result), code).toEqual([code])
      expect(result.kind === "refused" ? result.refusals[0]?.path : "", code).toBeNull()
    }
  })

  it("accepts a header of exactly the line limit", () => {
    const head = `{"type":"dir","path":"a","mode":493`
    const exact = `${head}${" ".repeat(TASK_WORLD_WORKSPACE_FRAME_HEADER_BYTES - head.length - 2)}}\n`
    expect(Buffer.byteLength(exact)).toBe(TASK_WORLD_WORKSPACE_FRAME_HEADER_BYTES)
    expect(parse([preamble, exact, end(1)]).result.kind).toBe("accepted")
    expect(codes(parse([preamble, ` ${exact}`, end(1)]).result)).toEqual(["frame_header_too_large"])
  })

  it("refuses links, special files and special mode bits without writing anything", () => {
    const { result, events } = parse([
      preamble,
      dir("src"),
      fileHeader("src/ok.js", 2),
      "ok",
      refused("esc_host", "symlink"),
      refused("fifo1", "fifo"),
      refused("hard", "hardlink"),
      refused("sparse", "file_too_large"),
      refused("sock", "socket"),
      refused("dev", "device"),
      refused("bad", "name_not_utf8"),
      refused("deep", "path_limit"),
      refused("locked", "unreadable"),
      refused("more", "content_limit"),
      refused("odd", "unsupported_type"),
      fileHeader("suid", 1, 0o4755),
      "x",
      dir("sticky", 0o1777),
      fileHeader("after", 1),
      "y",
      end(16),
    ])
    expect(result).toEqual({
      kind: "refused",
      refusals: [
        { code: "symlink", path: "esc_host" },
        { code: "fifo", path: "fifo1" },
        { code: "hardlink", path: "hard" },
        { code: "file_too_large", path: "sparse" },
        { code: "socket", path: "sock" },
        { code: "device", path: "dev" },
        { code: "name_not_utf8", path: "bad" },
        { code: "path_limit", path: "deep" },
        { code: "unreadable", path: "locked" },
        { code: "content_limit", path: "more" },
        { code: "unsupported_type", path: "odd" },
        { code: "special_mode_bits", path: "suid" },
        { code: "special_mode_bits", path: "sticky" },
      ],
    })
    // Writing stops at the first refusal: nothing after it reaches the host.
    expect(events.map((event) => ("path" in event ? event.path : event.kind))).toEqual([
      "src",
      "src/ok.js",
      "file_bytes",
      "file_end",
    ])
  })

  it("refuses every .git alias, collisions, unsupported paths and orphans", () => {
    const { result, events } = parse([
      preamble,
      dir(".git"),
      dir(".GIT"),
      dir(".Git"),
      dir("sub"),
      dir("sub/.gIt"),
      fileHeader(".git.", 1),
      "x",
      fileHeader("A", 1),
      "a",
      fileHeader("a", 1),
      "b",
      fileHeader("café", 0),
      fileHeader("café", 0),
      dir("..", 0o755),
      dir("/etc"),
      dir("x\\y"),
      dir("x\0y"),
      dir("x‌y"),
      dir(" lead"),
      dir("n".repeat(256)),
      fileHeader("missing/child", 0),
      fileHeader("sub", 0),
      refused("evil\n", "symlink"),
      end(20),
    ])
    expect(result).toEqual({
      kind: "refused",
      refusals: [
        { code: "git_alias", path: null },
        { code: "git_alias", path: null },
        { code: "git_alias", path: null },
        { code: "git_alias", path: null },
        { code: "git_alias", path: null },
        { code: "path_collision", path: "a" },
        { code: "path_collision", path: "café" },
        { code: "path_unsupported", path: null },
        { code: "path_unsupported", path: null },
        { code: "path_unsupported", path: null },
        { code: "path_unsupported", path: null },
        { code: "path_unsupported", path: null },
        { code: "path_unsupported", path: null },
        { code: "path_unsupported", path: null },
        { code: "parent_missing", path: "missing/child" },
        { code: "path_collision", path: "sub" },
        { code: "symlink", path: null },
      ],
    })
    expect(events).toEqual([])
  })

  it("admits 10,000 entries and breaks at the next", () => {
    const entries = Array.from({ length: 10_000 }, (_, index) => dir(`d${index}`))
    expect(parse([preamble, ...entries, end(10_000)]).result.kind).toBe("accepted")
    expect(codes(parse([preamble, ...entries, dir("one-more"), end(10_001)]).result)).toEqual([
      "entry_limit",
    ])
  })

  it("refuses a file that failed mid-read as unreadable even at the entry limit", () => {
    const entries = Array.from({ length: 9_999 }, (_, index) => dir(`d${index}`))
    const { result } = parse([
      preamble,
      ...entries,
      fileHeader("last", 2),
      "\0\0",
      refused("last", "unreadable"),
      end(10_000),
    ])
    expect(result).toEqual({ kind: "refused", refusals: [{ code: "unreadable", path: "last" }] })
    // A note for another path is an entry of its own.
    expect(
      codes(parse([preamble, fileHeader("a", 0), refused("b", "unreadable"), end(1)]).result),
    ).toEqual(["unreadable", "frame_malformed"])
  })

  it("refuses a name a target file system may fold to .git", () => {
    expect(parse([preamble, dir(".g\u0131t"), end(1)]).result).toEqual({
      kind: "refused",
      refusals: [{ code: "git_alias", path: ".g\u0131t" }],
    })
  })

  it("admits a file of the whole runtime capacity", () => {
    const { result } = parse([preamble, fileHeader("big", CAP), Buffer.alloc(CAP), end(1)], 1 << 20)
    expect(result).toMatchObject({ kind: "accepted", bytes: CAP })
    expect(TASK_WORLD_WORKSPACE_STREAM_BYTES).toBe(CAP + 10_002 * 4_096)
  })
})

describe("workspace seed and collect programs", () => {
  /** Runs one program source with the host's Node, as the holder's Node runs it. */
  function run(source: string, input?: Buffer) {
    const result = spawnSync(process.execPath, ["-e", source], {
      input: input ?? Buffer.alloc(0),
      maxBuffer: 64 * 1024 * 1024,
    })
    return { status: result.status, stdout: result.stdout, stderr: result.stderr.toString() }
  }

  function withRoot(test: (root: string) => void): void {
    const parent = mkdtempSync(join(tmpdir(), "goppi-tr3d-frames-"))
    const root = join(parent, "ws")
    mkdirSync(root)
    try {
      test(root)
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  }

  async function withRootAsync(test: (root: string) => Promise<void>): Promise<void> {
    const parent = mkdtempSync(join(tmpdir(), "goppi-tr3d-frames-"))
    const root = join(parent, "ws")
    mkdirSync(root)
    try {
      await test(root)
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  }

  it("seeds exactly the host's frames and collects them back unchanged", () => {
    withRoot((root) => {
      const content = Buffer.from("export const state = 'broken'\n")
      const seed = Buffer.concat([
        taskWorldWorkspaceFrameLine({ frames: TASK_WORLD_WORKSPACE_FRAMES }),
        taskWorldWorkspaceFrameLine({ type: "dir", path: "src", mode: 0o755 }),
        taskWorldWorkspaceFrameLine({
          type: "file",
          path: "src/state.js",
          mode: 0o644,
          size: content.length,
        }),
        content,
        taskWorldWorkspaceFrameLine({ type: "file", path: "run.sh", mode: 0o755, size: 0 }),
        taskWorldWorkspaceFrameLine({ type: "end", entries: 3 }),
      ])
      const seeded = run(taskWorldWorkspaceSeedSource(60_000, root), seed)
      expect(seeded).toMatchObject({ status: 0, stderr: "" })
      expect(seeded.stdout.toString()).toBe('{"ok":true,"entries":3}\n')
      expect(readFileSync(join(root, "src/state.js"))).toEqual(content)

      const collected = run(taskWorldWorkspaceCollectSource(60_000, root))
      expect(collected.status).toBe(0)
      expect(parse([collected.stdout]).result).toEqual({
        kind: "accepted",
        directories: ["src"],
        files: [
          { path: "run.sh", mode: "100755", sha256: sha(""), size_bytes: 0 },
          {
            path: "src/state.js",
            mode: "100644",
            sha256: sha(content),
            size_bytes: content.length,
          },
        ],
        bytes: content.length,
      })
    })
  })

  it("refuses to seed a volume that already holds an entry or a broken stream", () => {
    withRoot((root) => {
      writeFileSync(join(root, "stale"), "x")
      const result = run(taskWorldWorkspaceSeedSource(60_000, root), Buffer.from(preamble))
      expect(result.status).toBe(1)
      expect(result.stdout.toString()).toBe('{"ok":false,"code":"volume_not_empty"}\n')
    })
    for (const [stream, code] of [
      [preamble + dir("a"), "stream_truncated"],
      [preamble + end(0) + "x", "trailing_bytes"],
      [preamble + dir("../escape"), "frame_malformed"],
      [preamble + dir("/abs"), "frame_malformed"],
      [line({ frames: "other" }), "frame_schema_unsupported"],
    ] as const)
      withRoot((root) => {
        const result = run(taskWorldWorkspaceSeedSource(60_000, root), Buffer.from(stream))
        expect(result.stdout.toString(), code).toBe(`${JSON.stringify({ ok: false, code })}\n`)
        expect(result.status).toBe(1)
        expect(readdirSync(join(root, ".."))).toEqual(["ws"])
      })
  })

  it("reports links, FIFOs, hard links, special bits and sparse files without their bytes", () => {
    withRoot((root) => {
      writeFileSync(join(root, "README.md"), "seed\n")
      symlinkSync("/etc/hostname", join(root, "esc_abs"))
      symlinkSync("../../../../etc", join(root, "esc_rel"))
      linkSync(join(root, "README.md"), join(root, "hard_in"))
      expect(spawnSync("mkfifo", [join(root, "fifo1")]).status).toBe(0)
      writeFileSync(join(root, "suid"), "x")
      chmodSync(join(root, "suid"), 0o4755)
      writeFileSync(join(root, "sparse"), "")
      truncateSync(join(root, "sparse"), 10 * 1024 * 1024 * 1024)
      mkdirSync(join(root, ".GIT/hooks"), { recursive: true })
      writeFileSync(join(root, ".GIT/hooks/post-checkout"), "evil")
      writeFileSync(join(root, "ok.txt"), "fine")

      const collected = run(taskWorldWorkspaceCollectSource(60_000, root))
      expect(collected.status).toBe(0)
      // The 10 GiB sparse file and the hard-linked bytes never enter the stream.
      expect(collected.stdout.byteLength).toBeLessThan(4096)
      expect(parse([collected.stdout]).result).toEqual({
        kind: "refused",
        refusals: [
          { code: "git_alias", path: null },
          { code: "git_alias", path: null },
          { code: "git_alias", path: null },
          { code: "hardlink", path: "README.md" },
          { code: "symlink", path: "esc_abs" },
          { code: "symlink", path: "esc_rel" },
          { code: "fifo", path: "fifo1" },
          { code: "hardlink", path: "hard_in" },
          { code: "file_too_large", path: "sparse" },
          { code: "special_mode_bits", path: "suid" },
        ],
      })
    })
  })

  it("reports entries of a listable but unsearchable directory as unreadable", () => {
    for (const mode of [0o400, 0o600])
      withRoot((root) => {
        mkdirSync(join(root, "locked"))
        writeFileSync(join(root, "locked/inside"), "x")
        writeFileSync(join(root, "unopened"), "y")
        chmodSync(join(root, "unopened"), 0)
        chmodSync(join(root, "locked"), mode)
        try {
          const collected = run(taskWorldWorkspaceCollectSource(60_000, root))
          expect(collected.status, mode.toString(8)).toBe(0)
          expect(parse([collected.stdout]).result).toEqual({
            kind: "refused",
            refusals: [
              { code: "unreadable", path: "locked/inside" },
              { code: "unreadable", path: "unopened" },
            ],
          })
        } finally {
          chmodSync(join(root, "locked"), 0o700)
        }
      })
  })

  it("ends a seed whose stream never finishes at its deadline", async () => {
    await withRootAsync(async (root) => {
      const child = spawn(process.execPath, ["-e", taskWorldWorkspaceSeedSource(300, root)])
      const stdout: Buffer[] = []
      child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk))
      child.stdin.write(preamble)
      const status = await new Promise<number | null>((resolve) => child.on("close", resolve))
      expect(status).toBe(1)
      expect(Buffer.concat(stdout).toString()).toBe('{"ok":false,"code":"deadline"}\n')
    })
  })

  it("reports an over-long path and an unreadable directory instead of failing", () => {
    withRoot((root) => {
      let path = root
      for (let depth = 0; depth < 6; depth += 1) {
        path = join(path, "d".repeat(100))
        mkdirSync(path)
      }
      mkdirSync(join(root, "locked"))
      chmodSync(join(root, "locked"), 0)
      try {
        const collected = run(taskWorldWorkspaceCollectSource(60_000, root))
        expect(collected.status).toBe(0)
        expect(codes(parse([collected.stdout]).result)).toEqual(["path_limit", "unreadable"])
      } finally {
        chmodSync(join(root, "locked"), 0o700)
      }
    })
  })
})
