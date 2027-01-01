import { describe, expect, it } from "vitest"

import type { TaskWorldObservedFile } from "../../src/runtime/task-world-workspace-reader.js"
import {
  checkTaskWorldWorkspaceRoster,
  judgeTaskWorldWorkspaceStatfs,
  TASK_WORLD_WORKSPACE_MOUNT,
  taskWorldWorkspaceCandidateArgs,
  taskWorldWorkspaceExecArgv,
  taskWorldWorkspaceHolderCreateArgv,
  taskWorldWorkspaceVolumeCreateArgv,
} from "../../src/runtime/task-world-workspace-volume.js"

const names = {
  volume: "goppi-tr3d-vol",
  holder: "goppi-tr3d-holder",
  labels: { "dev.goppi.role": "workspace", "dev.goppi.attempt": "pi-1" },
}

/** statfs counters of the exact mount with this usage. */
function statfs(pages: number, entries: number) {
  return {
    bsize: 4096,
    blocks: 32_769,
    bfree: 32_769 - pages,
    files: 10_002,
    ffree: 10_001 - entries,
  }
}

function file(path: string, size: number): TaskWorldObservedFile {
  return { path, mode: "100644", sha256: `sha256:${"0".repeat(64)}`, size_bytes: size }
}

describe("workspace volume Docker argv", () => {
  it("creates the measured tmpfs volume with sorted owner labels", () => {
    expect(taskWorldWorkspaceVolumeCreateArgv(names)).toEqual([
      "volume",
      "create",
      "--driver",
      "local",
      "--label",
      "dev.goppi.attempt=pi-1",
      "--label",
      "dev.goppi.role=workspace",
      "--opt",
      "device=tmpfs",
      "--opt",
      "o=size=134221824,nr_inodes=10002,uid=61000,gid=61000,mode=0700,nosuid,nodev",
      "--opt",
      "type=tmpfs",
      "goppi-tr3d-vol",
    ])
  })

  it("holds the volume as a confined non-root Node without pulling", () => {
    const argv = taskWorldWorkspaceHolderCreateArgv(names, "sha256:abc")
    expect(argv.slice(0, 3)).toEqual(["create", "--pull", "never"])
    expect(argv.join(" ")).toContain(
      "--user 65534:65534 --network none --read-only --cap-drop ALL --security-opt no-new-privileges --memory 268435456 --memory-swap 268435456 --pids-limit 64 --mount type=volume,src=goppi-tr3d-vol,dst=/ws,volume-nocopy=true --entrypoint /usr/local/bin/node sha256:abc -e",
    )
    expect(() => taskWorldWorkspaceHolderCreateArgv(names, "-v /:/host")).toThrow(
      "TASK_WORLD_WORKSPACE_IMAGE_INVALID",
    )
    expect(() =>
      taskWorldWorkspaceHolderCreateArgv({ ...names, holder: "--privileged" }, "sha256:abc"),
    ).toThrow("TASK_WORLD_WORKSPACE_NAME_INVALID")
    expect(() =>
      taskWorldWorkspaceHolderCreateArgv({ ...names, labels: { "a=b": "c" } }, "sha256:abc"),
    ).toThrow("TASK_WORLD_WORKSPACE_LABEL_INVALID")
    expect(() => taskWorldWorkspaceVolumeCreateArgv({ ...names, labels: {} })).toThrow(
      "TASK_WORLD_WORKSPACE_LABELS_REQUIRED",
    )
  })

  it("runs programs in the holder as the candidate UID, with stdin only when asked", () => {
    expect(taskWorldWorkspaceExecArgv("goppi-tr3d-holder", "0", true)).toEqual([
      "exec",
      "-i",
      "--user",
      "61000:61000",
      "goppi-tr3d-holder",
      "/usr/local/bin/node",
      "-e",
      "0",
    ])
    expect(taskWorldWorkspaceExecArgv("goppi-tr3d-holder", "0", false)).not.toContain("-i")
  })

  it("gives the candidate the volume and memory for all of it with no swap", () => {
    const args = taskWorldWorkspaceCandidateArgs({
      volume: "goppi-tr3d-vol",
      target: "/work",
      workingSetBytes: 128 * 1024 * 1024,
    })
    const memory = String(TASK_WORLD_WORKSPACE_MOUNT.bytes + 128 * 1024 * 1024)
    expect(args).toEqual([
      "--mount",
      "type=volume,src=goppi-tr3d-vol,dst=/work,volume-nocopy=true",
      "--memory",
      memory,
      "--memory-swap",
      memory,
    ])
    expect(() =>
      taskWorldWorkspaceCandidateArgs({ volume: "v1", target: "/work", workingSetBytes: 1 }),
    ).toThrow("TASK_WORLD_WORKSPACE_MEMORY_INVALID")
    expect(() =>
      taskWorldWorkspaceCandidateArgs({
        volume: "v1",
        target: "/work,readonly=false",
        workingSetBytes: 128 * 1024 * 1024,
      }),
    ).toThrow("TASK_WORLD_WORKSPACE_TARGET_INVALID")
  })

  it("mounts the volume read-only for a container that must not change it", () => {
    const input = { volume: "goppi-tr3d-vol", target: "/work", workingSetBytes: 128 * 1024 * 1024 }
    expect(taskWorldWorkspaceCandidateArgs({ ...input, readOnly: true })[1]).toBe(
      "type=volume,src=goppi-tr3d-vol,dst=/work,volume-nocopy=true,readonly",
    )
    // Writable unless asked otherwise, as every earlier caller has it.
    expect(taskWorldWorkspaceCandidateArgs({ ...input, readOnly: false })).toEqual(
      taskWorldWorkspaceCandidateArgs(input),
    )
  })
})

describe("workspace volume statfs judgment", () => {
  it("passes the exact runtime limit and judges one page or one entry more exceeded", () => {
    expect(judgeTaskWorldWorkspaceStatfs("runtime", statfs(32_768, 10_000))).toEqual({
      kind: "within_limit",
      usage: { pages: 32_768, entries: 10_000 },
    })
    expect(judgeTaskWorldWorkspaceStatfs("runtime", statfs(32_769, 10_000))).toEqual({
      kind: "workspace_quota_exceeded",
      usage: { pages: 32_769, entries: 10_000 },
      exceeded: ["pages"],
    })
    expect(judgeTaskWorldWorkspaceStatfs("runtime", statfs(0, 10_001))).toMatchObject({
      kind: "workspace_quota_exceeded",
      exceeded: ["entries"],
    })
  })

  it("applies the initial limits after a seed", () => {
    expect(judgeTaskWorldWorkspaceStatfs("initial", statfs(16_384, 5_000)).kind).toBe(
      "within_limit",
    )
    expect(judgeTaskWorldWorkspaceStatfs("initial", statfs(16_385, 5_001))).toMatchObject({
      kind: "workspace_quota_exceeded",
      exceeded: ["pages", "entries"],
    })
  })

  it("is unavailable for counters of any other mount or malformed output", () => {
    for (const output of [
      null,
      [],
      "x",
      { ...statfs(0, 0), bsize: 16_384 },
      { ...statfs(0, 0), blocks: 32_768 },
      { ...statfs(0, 0), files: 10_000 },
      { ...statfs(0, 0), extra: 1 },
      { ...statfs(0, 0), bfree: 40_000 },
      { ...statfs(0, 0), ffree: 10_002 },
      { ...statfs(0, 0), ffree: -1 },
      { ...statfs(0, 0), bfree: 1.5 },
      { ...statfs(0, 0), bfree: "1" },
    ])
      expect(judgeTaskWorldWorkspaceStatfs("runtime", output)).toEqual({
        kind: "unavailable",
        cause: "mount_mismatch",
      })
  })
})

describe("initial workspace roster precheck", () => {
  it("accepts a roster at the initial limits and derives its directories", () => {
    const files = [file("src/a.js", 4096), file("README.md", 1), file("src/lib/b.js", 0)]
    const checked = checkTaskWorldWorkspaceRoster(files)
    expect(checked).toEqual({
      kind: "accepted",
      roster: {
        directories: ["src", "src/lib"],
        files: [files[1], files[0], files[2]],
        usage: { pages: 2, entries: 5 },
        bytes: 4097,
      },
    })
    const full = Array.from({ length: 4 }, (_, index) => file(`f${index}`, 16 * 1024 * 1024))
    expect(checkTaskWorldWorkspaceRoster(full).kind).toBe("accepted")
    const many = Array.from({ length: 4_999 }, (_, index) => file(`d/f${index}`, 1))
    expect(checkTaskWorldWorkspaceRoster(many).kind).toBe("accepted")
  })

  it("refuses before Docker what the seeded volume could not hold", () => {
    const refused = (files: TaskWorldObservedFile[]) => {
      const checked = checkTaskWorldWorkspaceRoster(files)
      return checked.kind === "refused" ? checked.reason : null
    }
    expect(refused([file("a", 64 * 1024 * 1024 + 1)])).toBe("initial_quota_exceeded")
    // 1,025 one-byte files beside 60 MiB fit in bytes, but each takes a page: 16,385 pages.
    expect(
      refused([
        file("big", 60 * 1024 * 1024),
        ...Array.from({ length: 1_025 }, (_, index) => file(`s${index}`, 1)),
      ]),
    ).toBe("initial_quota_exceeded")
    // 5,000 files plus their directory are 5,001 entries.
    expect(refused(Array.from({ length: 5_000 }, (_, index) => file(`d/f${index}`, 0)))).toBe(
      "initial_quota_exceeded",
    )
    expect(refused(Array.from({ length: 5_001 }, (_, index) => file(`f${index}`, 0)))).toBe(
      "initial_quota_exceeded",
    )
    // Directories count: 2 directories and 4,999 files exceed 5,000 entries, which the workspace
    // reader's 5,000-file limit alone would admit.
    expect(
      refused([
        file("b/one", 0),
        ...Array.from({ length: 4_998 }, (_, index) => file(`a/f${index}`, 0)),
      ]),
    ).toBe("initial_quota_exceeded")
    for (const [left, right] of [
      ["\u03c3", "\u03c2"],
      ["stra\u00dfe", "strasse"],
      ["\u0345", "\u03b9"],
    ] as const)
      expect(refused([file(left, 1), file(right, 1)]), right).toBe("path_collision")
    for (const path of [".git/config", "x/.GIT/hooks", "/etc/hostname", "a/../b", "a\\b", "a\0b"])
      expect(refused([file(path, 1)])).toBe("path_unsupported")
    expect(refused([file(`${"n".repeat(256)}`, 1)])).toBe("path_unsupported")
    // Admitted by the versioned path rule, but a target file system may fold it to `.git`.
    expect(refused([file(".g\u0131t/config", 1)])).toBe("git_alias")
    expect(refused([file("Readme", 1), file("README", 1)])).toBe("path_collision")
    expect(refused([file("Src/a", 1), file("src/b", 1)])).toBe("path_collision")
    expect(refused([file("café", 1), file("café", 1)])).toBe("path_collision")
    expect(refused([file("a", 1), file("a", 1)])).toBe("path_collision")
    expect(refused([file("a", 1), file("a/b", 1)])).toBe("file_directory_conflict")
    expect(refused([file("a", -1)])).toBe("size_invalid")
    expect(refused([file("a", 0.5)])).toBe("size_invalid")
  })
})
