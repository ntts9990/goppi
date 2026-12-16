import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"

import { afterAll, describe, expect, it } from "vitest"

import {
  TASK_WORLD_LIVE_CANDIDATE_GID,
  TASK_WORLD_LIVE_CANDIDATE_UID,
} from "../../src/contracts/task-world-execution-v2.js"
import { resolveDockerExecutable } from "../../src/runtime/docker-cli.js"
import { DOCKER_CREATE_WITHOUT_PULL } from "../../src/runtime/docker-container-ops.js"
import { hostIdForContainerId } from "../../src/runtime/docker-user-namespace.js"
import {
  collectTaskWorldWorkspaceVolume,
  createTaskWorldWorkspaceVolume,
  measureTaskWorldWorkspaceVolume,
  removeTaskWorldWorkspaceVolume,
  seedTaskWorldWorkspaceVolume,
  startTaskWorldWorkspaceHolder,
} from "../../src/runtime/docker-workspace-volume.js"
import { scanTaskWorldWorkspace } from "../../src/runtime/task-world-workspace-reader.js"
import {
  TASK_WORLD_WORKSPACE_LIMITS,
  type TaskWorldWorkspaceNames,
  taskWorldWorkspaceCandidateArgs,
} from "../../src/runtime/task-world-workspace-volume.js"
import { REAL_DOCKER_LIMITS } from "./real-docker-limits.js"

const execFileAsync = promisify(execFile)
const enabled = process.env["GOPPI_DOCKER_TESTS"] === "1"
const describeDocker = enabled ? describe : describe.skip
// The pinned Node image the other Docker tests use, by its local image ID; nothing is pulled.
const image = "sha256:ba849c60be29959425b8734d57b8b4b7d56f98edd9504c9af091d5281095a71e"
const run = randomUUID().slice(0, 8)
const prefix = `goppi-tr3d-${run}`
const labels = { "dev.goppi.test": "tr3d-workspace-volume", "dev.goppi.attempt": run }
const timeoutMs = REAL_DOCKER_LIMITS.unboundCliTimeoutMs
const created: TaskWorldWorkspaceNames[] = []
let candidates = 0

function executable(): string {
  const resolved = resolveDockerExecutable(process.env["GOPPI_DOCKER_EXECUTABLE"] ?? "docker")
  if (resolved === null) throw new Error("DOCKER_EXECUTABLE_REQUIRED")
  return resolved
}

function environment(): NodeJS.ProcessEnv {
  const { EXAMPLE_PROVIDER_API_KEY: _providerKey, ...rest } = process.env
  return rest
}

async function docker(argv: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync(executable(), [...argv], {
    env: environment(),
    maxBuffer: 16 * 1024 * 1024,
  })
  return stdout
}

/**
 * Runs one candidate as the dedicated UID on the workspace volume alone: no host bind, no
 * network, a read-only root, no capabilities, and memory for the whole volume without swap.
 */
async function candidate(
  volume: string,
  script: string,
): Promise<Readonly<{ exitCode: number; oomKilled: boolean; output: string }>> {
  candidates += 1
  const name = `${prefix}-cand-${candidates}`
  await docker([
    ...DOCKER_CREATE_WITHOUT_PULL,
    "--name",
    name,
    "--label",
    `dev.goppi.test=${labels["dev.goppi.test"]}`,
    "--user",
    `${TASK_WORLD_LIVE_CANDIDATE_UID}:${TASK_WORLD_LIVE_CANDIDATE_GID}`,
    "--network",
    "none",
    "--read-only",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--pids-limit",
    "64",
    "--workdir",
    "/work",
    ...taskWorldWorkspaceCandidateArgs({
      volume,
      target: "/work",
      workingSetBytes: 128 * 1024 * 1024,
    }),
    "--entrypoint",
    "/usr/local/bin/node",
    image,
    "-e",
    `"use strict";const fs=require("node:fs");const cp=require("node:child_process");${script}`,
  ])
  try {
    const output = await docker(["start", "--attach", name])
    const state = JSON.parse(
      await docker(["inspect", "--format", "{{json .State}}", name]),
    ) as Readonly<{ ExitCode: number; OOMKilled: boolean }>
    return { exitCode: state.ExitCode, oomKilled: state.OOMKilled, output }
  } finally {
    await docker(["rm", "--force", name])
  }
}

async function workspace(suffix: string): Promise<TaskWorldWorkspaceNames> {
  const names = {
    volume: `${prefix}-${suffix}-vol`,
    holder: `${prefix}-${suffix}-holder`,
    labels,
  }
  created.push(names)
  const volume = await createTaskWorldWorkspaceVolume({
    executable: executable(),
    names,
    timeoutMs,
  })
  expect(volume).toEqual({ kind: "created" })
  const holder = await startTaskWorldWorkspaceHolder({
    executable: executable(),
    names,
    image,
    timeoutMs,
  })
  expect(holder.kind).toBe("started")
  return names
}

async function roster(parent: string) {
  const root = join(parent, "roster")
  await mkdir(join(root, ".git"), { recursive: true })
  await mkdir(join(root, "src"))
  await mkdir(join(root, "bin"))
  await writeFile(join(root, "README.md"), "seeded readme\n")
  await writeFile(join(root, "src/state.js"), "export const state = 'broken'\n")
  await writeFile(join(root, "bin/run.sh"), "#!/bin/sh\necho run\n")
  await chmod(join(root, "bin/run.sh"), 0o755)
  return { root, files: scanTaskWorldWorkspace(root).files }
}

afterAll(async () => {
  if (!enabled) return
  for (const names of created) {
    const removed = await removeTaskWorldWorkspaceVolume({
      executable: executable(),
      names,
      timeoutMs,
    })
    expect(removed).toEqual({ kind: "removed" })
  }
  // Nothing this run created remains: candidates, holders or volumes.
  expect(await docker(["ps", "--all", "--quiet", "--filter", `name=${prefix}`])).toBe("")
  expect(await docker(["volume", "ls", "--quiet", "--filter", `name=${prefix}`])).toBe("")
}, 120_000)

describeDocker("bounded candidate workspace volume on a real Docker daemon", () => {
  it("seeds, lets a confined candidate edit, persists, measures and collects to the exact limit", async () => {
    const parent = await mkdtemp(join(tmpdir(), "goppi-tr3d-"))
    try {
      const { root, files } = await roster(parent)
      const names = await workspace("main")
      const docker0 = { executable: executable(), holder: names.holder, timeoutMs }

      // A second create of the same name with other labels is not this attempt's volume.
      expect(
        await createTaskWorldWorkspaceVolume({
          executable: executable(),
          names: { ...names, labels: { "dev.goppi.test": "other" } },
          timeoutMs,
        }),
      ).toMatchObject({ kind: "unavailable", code: "RESOURCE_OWNERSHIP_MISMATCH" })

      const seeded = await seedTaskWorldWorkspaceVolume({ ...docker0, source: root, files })
      expect(seeded).toEqual({ kind: "seeded", usage: { pages: 3, entries: 5 } })
      // The seeder refuses a volume that already holds entries.
      expect(await seedTaskWorldWorkspaceVolume({ ...docker0, source: root, files })).toEqual({
        kind: "unavailable",
        code: "DOCKER_UNAVAILABLE",
        retryable: false,
        detail: "SEED_VOLUME_NOT_EMPTY",
      })

      const edit = await candidate(
        names.volume,
        `const mounts=fs.readFileSync("/proc/mounts","utf8").split("\\n").filter((l)=>l.includes(" /work "));
const maps={uid:fs.readFileSync("/proc/self/uid_map","utf8"),gid:fs.readFileSync("/proc/self/gid_map","utf8")};
console.log(JSON.stringify({uid:process.getuid(),gid:process.getgid(),maps,mounts,state:fs.readFileSync("src/state.js","utf8")}));
fs.writeFileSync("src/state.js","export const state = 'fixed'\\n");fs.writeFileSync("NOTES.md","candidate\\n");`,
      )
      expect(edit.exitCode).toBe(0)
      const seen = JSON.parse(edit.output) as {
        uid: number
        gid: number
        maps: { uid: string; gid: string }
        mounts: string[]
        state: string
      }
      expect(seen.uid).toBe(TASK_WORLD_LIVE_CANDIDATE_UID)
      expect(seen.gid).toBe(TASK_WORLD_LIVE_CANDIDATE_GID)
      expect(seen.state).toBe("export const state = 'broken'\n")
      // The workspace is the tmpfs volume, not a host bind (`fakeowner` on Docker Desktop).
      expect(seen.mounts).toHaveLength(1)
      // /proc/mounts prints tmpfs uid=/gid= as host IDs: the candidate IDs themselves on a rootful
      // daemon, their subordinate IDs on a rootless one. The container's own maps give both.
      const hostUid = hostIdForContainerId(seen.maps.uid, TASK_WORLD_LIVE_CANDIDATE_UID)
      const hostGid = hostIdForContainerId(seen.maps.gid, TASK_WORLD_LIVE_CANDIDATE_GID)
      expect(hostUid).not.toBeNull()
      expect(hostGid).not.toBeNull()
      expect(seen.mounts[0]).toMatch(
        new RegExp(
          `^tmpfs /work tmpfs rw,nosuid,nodev,.*size=131076k,nr_inodes=10002,mode=700,uid=${hostUid},gid=${hostGid}(?:,|\\s)`,
          "u",
        ),
      )

      // The candidate is gone; the holder kept the data.
      const first = join(parent, "first")
      const collected = await collectTaskWorldWorkspaceVolume({ ...docker0, destination: first })
      expect(collected).toMatchObject({
        kind: "collected",
        destination: first,
        directories: ["bin", "src"],
      })
      expect(
        collected.kind === "collected" ? collected.files.map((file) => file.path) : [],
      ).toEqual(["NOTES.md", "README.md", "bin/run.sh", "src/state.js"])
      expect(
        collected.kind === "collected"
          ? collected.files.find((file) => file.path === "bin/run.sh")?.mode
          : null,
      ).toBe("100755")
      expect(await readFile(join(first, "src/state.js"), "utf8")).toBe(
        "export const state = 'fixed'\n",
      )
      expect((await stat(join(first, "bin/run.sh"))).mode & 0o777).toBe(0o600)
      expect((await stat(join(first, "src"))).mode & 0o777).toBe(0o700)

      // Fill the volume to exactly the runtime limit: 32,768 pages and 10,000 entries.
      const { pages, entries } = TASK_WORLD_WORKSPACE_LIMITS.runtime
      const fill = await candidate(
        names.volume,
        `const s=fs.statfsSync("/work");const used=s.blocks-s.bfree;const count=s.files-s.ffree-1;
const fd=fs.openSync("fill","wx");const page=Buffer.alloc(4096,97);for(let i=used;i<${pages};i+=1)fs.writeSync(fd,page);fs.closeSync(fd);fs.mkdirSync("many");
for(let i=0;i<${entries}-count-2;i+=1)fs.writeFileSync("many/f"+i,"");
const t=fs.statfsSync("/work");console.log(JSON.stringify({pages:t.blocks-t.bfree,entries:t.files-t.ffree-1}));`,
      )
      expect(fill.exitCode).toBe(0)
      expect(JSON.parse(fill.output)).toEqual({ pages, entries })
      expect(await measureTaskWorldWorkspaceVolume({ ...docker0, stage: "runtime" })).toEqual({
        kind: "within_limit",
        usage: { pages, entries },
      })
      const full = await collectTaskWorldWorkspaceVolume({
        ...docker0,
        destination: join(parent, "full"),
      })
      expect(full.kind).toBe("collected")
      if (full.kind === "collected")
        expect(full.directories.length + full.files.length).toBe(entries)

      // One page and one entry more are judged exceeded; the kernel stops the next of each.
      const over = await candidate(
        names.volume,
        `const r={};fs.appendFileSync("fill","x");r.page="ok";fs.writeFileSync("extra","");r.entry="ok";
try{fs.appendFileSync("fill",Buffer.alloc(4096))}catch(e){r.nextPage=e.code}
try{fs.writeFileSync("extra2","")}catch(e){r.nextEntry=e.code}console.log(JSON.stringify(r));`,
      )
      expect(over.oomKilled).toBe(false)
      expect(JSON.parse(over.output)).toEqual({
        page: "ok",
        entry: "ok",
        nextPage: "ENOSPC",
        nextEntry: "ENOSPC",
      })
      expect(await measureTaskWorldWorkspaceVolume({ ...docker0, stage: "runtime" })).toEqual({
        kind: "workspace_quota_exceeded",
        usage: { pages: pages + 1, entries: entries + 1 },
        exceeded: ["pages", "entries"],
      })
    } finally {
      await rm(parent, { recursive: true, force: true })
    }
  }, 600_000)

  it("refuses links, FIFOs, sparse files, special bits, .git aliases and collisions at collection", async () => {
    const parent = await mkdtemp(join(tmpdir(), "goppi-tr3d-"))
    try {
      const { root, files } = await roster(parent)
      const names = await workspace("hostile")
      const docker0 = { executable: executable(), holder: names.holder, timeoutMs }
      expect((await seedTaskWorldWorkspaceVolume({ ...docker0, source: root, files })).kind).toBe(
        "seeded",
      )
      const hostile = await candidate(
        names.volume,
        `const r={};fs.symlinkSync("/etc/hostname","esc_abs");fs.symlinkSync("${process.env["HOME"] ?? "/root"}/.ssh","esc_host");
try{fs.linkSync("/etc/hostname","hard_out")}catch(e){r.hardOut=e.code}
fs.linkSync("README.md","hard_in");cp.execFileSync("mkfifo",["fifo1"]);
fs.writeFileSync("sparse","");fs.truncateSync("sparse",10737418240);
fs.writeFileSync("suid","x");fs.chmodSync("suid",0o4755);
fs.mkdirSync(".GIT/hooks",{recursive:true});fs.writeFileSync(".GIT/hooks/post-checkout","evil");
fs.writeFileSync("Case","a");fs.writeFileSync("case","b");
for(const [dir,mode] of [["r400",0o400],["r600",0o600]]){fs.mkdirSync(dir);fs.writeFileSync(dir+"/inside","x");fs.chmodSync(dir,mode)}
console.log(JSON.stringify(r));`,
      )
      expect(hostile.exitCode).toBe(0)
      expect(JSON.parse(hostile.output)).toEqual({ hardOut: "EXDEV" })
      const destination = join(parent, "hostile")
      const collected = await collectTaskWorldWorkspaceVolume({ ...docker0, destination })
      expect(collected.kind).toBe("refused")
      const refusals = collected.kind === "refused" ? collected.refusals : []
      // In the collector's byte order of names; `Case` is admitted before `case` collides.
      expect(refusals).toEqual([
        { code: "git_alias", path: null },
        { code: "git_alias", path: null },
        { code: "git_alias", path: null },
        { code: "hardlink", path: "README.md" },
        { code: "path_collision", path: "case" },
        { code: "symlink", path: "esc_abs" },
        { code: "symlink", path: "esc_host" },
        { code: "fifo", path: "fifo1" },
        { code: "hardlink", path: "hard_in" },
        // Listable but not searchable: a candidate defect, not a collector failure.
        { code: "unreadable", path: "r400/inside" },
        { code: "unreadable", path: "r600/inside" },
        { code: "file_too_large", path: "sparse" },
        { code: "special_mode_bits", path: "suid" },
      ])
      // A refused collection leaves nothing on the host.
      expect(await readdir(parent)).toEqual(["roster"])
    } finally {
      await rm(parent, { recursive: true, force: true })
    }
  }, 300_000)

  it("refuses a roster before Docker, a source changed during the seed and a missing holder", async () => {
    const parent = await mkdtemp(join(tmpdir(), "goppi-tr3d-"))
    try {
      const { root, files } = await roster(parent)
      const absent = { executable: executable(), holder: `${prefix}-absent`, timeoutMs }
      // Refused from the roster alone: no holder exists, so a Docker call could not succeed.
      expect(
        await seedTaskWorldWorkspaceVolume({
          ...absent,
          source: root,
          files: [...files, { ...files[0], path: ".GIT/config" } as (typeof files)[number]],
        }),
      ).toEqual({ kind: "refused", reason: "path_unsupported" })
      const destination = join(parent, "absent")
      expect(await collectTaskWorldWorkspaceVolume({ ...absent, destination })).toMatchObject({
        kind: "unavailable",
        code: "DOCKER_UNAVAILABLE",
      })
      expect(await measureTaskWorldWorkspaceVolume({ ...absent, stage: "runtime" })).toEqual({
        kind: "unavailable",
        cause: "measurement_failed",
      })
      expect(await readdir(parent)).toEqual(["roster"])

      const names = await workspace("changed")
      await writeFile(join(root, "src/state.js"), "export const state = 'swapped'\n")
      expect(
        await seedTaskWorldWorkspaceVolume({
          executable: executable(),
          holder: names.holder,
          timeoutMs,
          source: root,
          files,
        }),
      ).toMatchObject({ kind: "unavailable", code: "WORKSPACE_SOURCE_INVALID" })
    } finally {
      await rm(parent, { recursive: true, force: true })
    }
  }, 120_000)
})
