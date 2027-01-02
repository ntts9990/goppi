import { execFile, execFileSync } from "node:child_process"
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { afterEach, describe, expect, it, vi } from "vitest"

import {
  exportBaselineSnapshot,
  inventoryHarness,
  materializeCandidateSnapshot,
} from "../../src/application/live-execution/harness-snapshot.js"
import * as filesystem from "../../src/project/private-filesystem.js"
import { createDeterministicProposalProvider } from "../../src/proposals/providers.js"
import { proposeReviewArtifact } from "../../src/proposals/service.js"
import {
  DOCKER_SNAPSHOT_MAX_FILE_BYTES,
  DOCKER_SNAPSHOT_MAX_FILES,
  DOCKER_SNAPSHOT_MAX_TOTAL_BYTES,
  validateDockerHarnessSnapshot,
} from "../../src/runtime/docker-snapshot.js"

const roots = new Set<string>()
const execFileAsync = promisify(execFile)
const harnessSnapshotUrl = pathToFileURL(
  join(import.meta.dirname, "../../src/application/live-execution/harness-snapshot.ts"),
).href

afterEach(async () => {
  vi.restoreAllMocks()
  for (const root of roots) await rm(root, { recursive: true, force: true })
  roots.clear()
})

describe("immutable harness snapshots", () => {
  it("inventories all components, exports controls separately, and materializes one proposal", async () => {
    const { root, runRoot } = await fixtureProject()
    const inventory = await inventoryHarness(root, "harness")
    expect(Object.keys(inventory.manifest)).toEqual([
      "system_prompt",
      "tool_descriptions",
      "tool_implementations",
      "middleware",
      "skills",
      "subagents",
      "memory",
    ])
    const controls = [
      { path: ".goppi-runtime/abcdef0123456789/models.json", content: '{"models":[]}\n' },
      { path: ".goppi-runtime/abcdef0123456789/settings.json", content: '{"settings":{}}\n' },
    ]
    const baseline = await exportBaselineSnapshot(runRoot, inventory, controls)
    const validated = await validateDockerHarnessSnapshot(root, baseline.bind)

    expect(validated.manifest.source_files).toHaveLength(7)
    expect(validated.manifest.generated_controls.map((file) => file.path)).toEqual(
      controls.map((control) => control.path),
    )
    await expect(readFile(join(validated.sourcePath, "system-prompt.md"), "utf8")).resolves.toBe(
      "system\n",
    )
    expect((await stat(join(validated.sourcePath, "system-prompt.md"))).mode & 0o777).toBe(0o444)
    expect((await stat(validated.sourcePath)).mode & 0o777).toBe(0o755)

    const proposal = await createProposal(inventory)
    const candidate = await materializeCandidateSnapshot(runRoot, baseline, proposal, controls)
    const candidatePath = join(root, candidate.bind.source_leaf_relative)
    expect(await readFile(join(candidatePath, "skills/check/SKILL.md"), "utf8")).toContain(
      "Run the verifier before reporting success.",
    )
    expect(candidate.harness_version).toBe(proposal.manifest.candidate.harness_version)
    expect(candidate.bind.source_digest).not.toBe(baseline.bind.source_digest)
    await expect(exportBaselineSnapshot(runRoot, inventory, controls)).resolves.toEqual(baseline)

    await chmod(join(validated.sourcePath, "system-prompt.md"), 0o644)
    await expect(validateDockerHarnessSnapshot(root, baseline.bind)).rejects.toThrow(
      "DOCKER_SNAPSHOT_FILE_INVALID",
    )
  })

  it("rejects invalid UTF-8 and source mutation before publication", async () => {
    const { root, runRoot } = await fixtureProject()
    const inventory = await inventoryHarness(root, "harness")
    await writeFile(join(root, "harness/system-prompt.md"), "changed\n")
    await expect(exportBaselineSnapshot(runRoot, inventory)).rejects.toThrow(
      "HARNESS_SOURCE_CHANGED",
    )

    await writeFile(join(root, "harness/system-prompt.md"), Buffer.from([0xc3, 0x28]))
    await expect(inventoryHarness(root, "harness")).rejects.toThrow()
  })

  it("names a link in the harness by its path from the project", async () => {
    const { root } = await fixtureProject()
    await mkdir(join(root, "harness/tools/lib"), { recursive: true })
    const named = (path: string, kind: string) => ({
      context: { remediation: expect.stringContaining(`"${path}" is a ${kind}`) },
    })
    for (const target of [join(root, "package.json"), "../../system-prompt.md", ".", "absent"]) {
      await symlink(target, join(root, "harness/tools/lib/x.md"))
      const refused = await inventoryHarness(root, "harness").catch((cause: unknown) => cause)
      expect(refused).toMatchObject({
        message: "HARNESS_ENTRY_INVALID",
        ...named("harness/tools/lib/x.md", "symbolic link"),
      })
      expect(JSON.stringify(refused)).not.toContain(root)
      await rm(join(root, "harness/tools/lib/x.md"))
    }
    await link(join(root, "harness/system-prompt.md"), join(root, "harness/AGENTS.instructions.md"))
    await expect(inventoryHarness(root, "harness")).rejects.toMatchObject(
      named("harness/AGENTS.instructions.md", "file with more than one name (a hard link)"),
    )
    await rm(join(root, "harness/AGENTS.instructions.md"))
    const odd = join(root, "harness/tools/lib/\u009b\u202e.md")
    await symlink("absent", odd)
    await expect(inventoryHarness(root, "harness")).rejects.toMatchObject(
      named("harness/tools/lib/\\u009b\\u202e.md", "symbolic link"),
    )
    await rename(join(root, "harness"), join(root, "elsewhere"))
    await symlink("elsewhere", join(root, "harness"))
    await expect(inventoryHarness(root, "harness")).rejects.toMatchObject(
      named("harness", "symbolic link"),
    )
  })

  it("rejects hard-linked and unrecognized harness files", async () => {
    const { root } = await fixtureProject()
    await link(join(root, "harness/system-prompt.md"), join(root, "harness/AGENTS.instructions.md"))
    await expect(inventoryHarness(root, "harness")).rejects.toThrow("HARNESS_FILE_INVALID")

    await rm(join(root, "harness/AGENTS.instructions.md"))
    await writeFile(join(root, "harness/unrecognized.txt"), "no component\n")
    await expect(inventoryHarness(root, "harness")).rejects.toThrow("HARNESS_PATH_UNRECOGNIZED")
  })

  it.skipIf(process.platform === "win32")(
    "rejects a harness leaf exchanged for a FIFO without waiting for a writer",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "goppi-harness-fifo-"))
      roots.add(root)
      const harness = join(root, "harness")
      const name = "system-prompt.md"
      await mkdir(harness)
      execFileSync("mkfifo", ["-m", "600", join(harness, name)])
      const script = `
        import { Dirent } from "node:fs";
        import { inventoryHarness } from ${JSON.stringify(harnessSnapshotUrl)};

        const originalIsFile = Dirent.prototype.isFile;
        Dirent.prototype.isFile = function () {
          return this.name === "system-prompt.md" || originalIsFile.call(this);
        };
        try {
          await inventoryHarness(process.argv[1], "harness");
          process.stdout.write(JSON.stringify({ status: "accepted" }));
        } catch (error) {
          process.stdout.write(JSON.stringify({ status: "rejected", message: error?.message }));
        }
      `

      const { stdout } = await execFileAsync(
        process.execPath,
        ["--import", "tsx", "--input-type=module", "--eval", script, root],
        { timeout: 2000, killSignal: "SIGKILL" },
      )
      expect(JSON.parse(stdout)).toEqual({
        status: "rejected",
        message: "HARNESS_FILE_INVALID",
      })
    },
  )

  it("preserves exact valid UTF-8 bytes including a BOM", async () => {
    const { root, runRoot } = await fixtureProject()
    const source = Buffer.from([0xef, 0xbb, 0xbf, 0x6d, 0x65, 0x6d, 0x6f, 0x72, 0x79, 0x0a])
    await writeFile(join(root, "harness/memory/check.md"), source)
    const snapshot = await exportBaselineSnapshot(runRoot, await inventoryHarness(root, "harness"))

    await expect(
      readFile(join(root, snapshot.bind.source_leaf_relative, "memory/check.md")),
    ).resolves.toEqual(source)
  })

  it("syncs the completed tree bottom-up before publication and the run root afterward", async () => {
    const { root, runRoot } = await fixtureProject()
    const actualSync = filesystem.syncDirectory
    const synced: string[] = []
    vi.spyOn(filesystem, "syncDirectory").mockImplementation(async (path) => {
      synced.push(path)
      await actualSync(path)
    })

    const snapshot = await exportBaselineSnapshot(
      runRoot,
      await inventoryHarness(root, "harness"),
      [{ path: ".goppi-runtime/abcdef0123456789/models.json", content: "{}\n" }],
    )
    const temporaryRoot = synced.find((path) => basename(path).startsWith(".baseline."))
    expect(temporaryRoot).toBeDefined()
    if (temporaryRoot === undefined) throw new TypeError("temporary snapshot sync missing")
    const runtimeRoot = join(temporaryRoot, ".goppi-runtime")
    const runtimeLeaf = join(runtimeRoot, "abcdef0123456789")
    expect(synced.indexOf(runtimeLeaf)).toBeLessThan(synced.indexOf(runtimeRoot))
    expect(synced.indexOf(runtimeRoot)).toBeLessThan(synced.indexOf(temporaryRoot))
    expect(synced.indexOf(temporaryRoot)).toBeLessThan(synced.indexOf(runRoot))
    expect(synced.at(-1)).toBe(runRoot)

    const published = join(root, snapshot.bind.source_leaf_relative)
    expect((await stat(published)).mode & 0o777).toBe(0o755)
    for (const entry of await readdir(published, { recursive: true, withFileTypes: true })) {
      const path = join(entry.parentPath, entry.name)
      expect((await stat(path)).mode & 0o777).toBe(entry.isDirectory() ? 0o755 : 0o444)
    }
  })

  it("reuses an exact snapshot across concurrent publication and reopen", async () => {
    const { root, runRoot } = await fixtureProject()
    const inventory = await inventoryHarness(root, "harness")
    const [left, right] = await Promise.all([
      exportBaselineSnapshot(runRoot, inventory),
      exportBaselineSnapshot(runRoot, inventory),
    ])
    expect(right).toEqual(left)
    const published = join(root, left.bind.source_leaf_relative)
    const inode = (await stat(published)).ino

    const reopened = JSON.parse(JSON.stringify(left.bind)) as typeof left.bind
    await expect(validateDockerHarnessSnapshot(root, reopened)).resolves.toMatchObject({
      sourcePath: await realpath(published),
    })
    await expect(exportBaselineSnapshot(runRoot, inventory)).resolves.toEqual(left)
    expect((await stat(published)).ino).toBe(inode)
  })

  it("rejects an occupied mismatching snapshot without replacing it", async () => {
    const { root, runRoot } = await fixtureProject()
    const original = await exportBaselineSnapshot(runRoot, await inventoryHarness(root, "harness"))
    const published = join(root, original.bind.source_leaf_relative)
    const before = await stat(published)
    const originalContent = await readFile(join(published, "system-prompt.md"), "utf8")

    await writeFile(join(root, "harness/system-prompt.md"), "different\n")
    const changedInventory = await inventoryHarness(root, "harness")
    await expect(exportBaselineSnapshot(runRoot, changedInventory)).rejects.toThrow(
      "DOCKER_SNAPSHOT_DIGEST_MISMATCH",
    )
    expect((await stat(published)).ino).toBe(before.ino)
    await expect(readFile(join(published, "system-prompt.md"), "utf8")).resolves.toBe(
      originalContent,
    )
  })

  it("rejects an occupied incomplete snapshot without replacing it", async () => {
    const { root, runRoot } = await fixtureProject()
    const occupied = join(runRoot, "baseline")
    await mkdir(occupied, { mode: 0o755 })
    const sentinel = join(occupied, "partial.txt")
    await writeFile(sentinel, "incomplete\n", { mode: 0o444 })
    await chmod(sentinel, 0o444)
    const before = await stat(occupied)

    await expect(
      exportBaselineSnapshot(runRoot, await inventoryHarness(root, "harness")),
    ).rejects.toThrow()
    expect((await stat(occupied)).ino).toBe(before.ino)
    await expect(readFile(sentinel, "utf8")).resolves.toBe("incomplete\n")
  })

  it("rejects a pre-existing empty target directory without replacing it", async () => {
    const { root, runRoot } = await fixtureProject()
    const occupied = join(runRoot, "baseline")
    await mkdir(occupied, { mode: 0o755 })
    const before = await stat(occupied)

    await expect(
      exportBaselineSnapshot(runRoot, await inventoryHarness(root, "harness")),
    ).rejects.toThrow()
    expect((await stat(occupied)).ino).toBe(before.ino)
    expect(await readdir(occupied)).toEqual([])
  })

  it("rejects an oversized serialized manifest before publication and permits a valid retry", async () => {
    const { root, runRoot } = await fixtureProject()
    const inventory = await inventoryHarness(root, "harness")
    const controls = Array.from({ length: 1_000 }, (_, index) =>
      index.toString(16).padStart(16, "0"),
    ).flatMap((controlId) => [
      { path: `.goppi-runtime/${controlId}/models.json`, content: "{}" },
      { path: `.goppi-runtime/${controlId}/settings.json`, content: "{}" },
    ])

    await expect(exportBaselineSnapshot(runRoot, inventory, controls)).rejects.toThrow(
      "HARNESS_SNAPSHOT_LIMIT_EXCEEDED",
    )
    await expect(stat(join(runRoot, "baseline"))).rejects.toMatchObject({ code: "ENOENT" })
    expect((await readdir(runRoot)).filter((name) => name.includes(".tmp"))).toEqual([])

    const snapshot = await exportBaselineSnapshot(runRoot, inventory)
    await expect(validateDockerHarnessSnapshot(root, snapshot.bind)).resolves.toBeDefined()
  })

  it("counts the manifest in snapshot file and total-byte limits", async () => {
    const countFixture = await fixtureProject()
    const countInventory = await inventoryHarness(countFixture.root, "harness")
    const controlsAtContentFileLimit = Array.from(
      { length: DOCKER_SNAPSHOT_MAX_FILES - countInventory.files.length },
      (_, index) => ({
        path: `.goppi-runtime/${index.toString(16).padStart(16, "0")}/models.json`,
        content: "{}",
      }),
    )

    await expect(
      exportBaselineSnapshot(countFixture.runRoot, countInventory, controlsAtContentFileLimit),
    ).rejects.toThrow("HARNESS_SNAPSHOT_LIMIT_EXCEEDED")
    await expect(stat(join(countFixture.runRoot, "baseline"))).rejects.toMatchObject({
      code: "ENOENT",
    })

    const byteFixture = await fixtureProject()
    const byteInventory = await inventoryHarness(byteFixture.root, "harness")
    let remainingBytes =
      DOCKER_SNAPSHOT_MAX_TOTAL_BYTES -
      byteInventory.files.reduce((total, file) => total + file.bytes, 0)
    const fullControl = "x".repeat(DOCKER_SNAPSHOT_MAX_FILE_BYTES)
    const controlsAtContentByteLimit: { path: string; content: string }[] = []
    for (let index = 0; remainingBytes > 0; index += 1) {
      const bytes = Math.min(remainingBytes, DOCKER_SNAPSHOT_MAX_FILE_BYTES)
      controlsAtContentByteLimit.push({
        path: `.goppi-runtime/${index.toString(16).padStart(16, "0")}/models.json`,
        content: bytes === DOCKER_SNAPSHOT_MAX_FILE_BYTES ? fullControl : "x".repeat(bytes),
      })
      remainingBytes -= bytes
    }

    await expect(
      exportBaselineSnapshot(byteFixture.runRoot, byteInventory, controlsAtContentByteLimit),
    ).rejects.toThrow("HARNESS_SNAPSHOT_LIMIT_EXCEEDED")
    await expect(stat(join(byteFixture.runRoot, "baseline"))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it("preserves a foreign tree that collides with its generated staging name", async () => {
    const { root, runRoot } = await fixtureProject()
    const uuid = "00000000-0000-4000-8000-000000000000"
    vi.spyOn(crypto, "randomUUID").mockReturnValue(uuid)
    const foreign = join(runRoot, `.baseline.${process.pid}.${uuid}.tmp`)
    await mkdir(foreign, { mode: 0o755 })
    const sentinel = join(foreign, "partial")
    await writeFile(sentinel, "untrusted\n")
    const before = await stat(foreign)

    await expect(
      exportBaselineSnapshot(runRoot, await inventoryHarness(root, "harness")),
    ).rejects.toMatchObject({ code: "EEXIST" })
    expect((await stat(foreign)).ino).toBe(before.ino)
    await expect(readFile(sentinel, "utf8")).resolves.toBe("untrusted\n")
  })

  it("leaves no published target when tree sync fails and succeeds on exact retry", async () => {
    const { root, runRoot } = await fixtureProject()
    const inventory = await inventoryHarness(root, "harness")
    const actualSync = filesystem.syncDirectory
    vi.spyOn(filesystem, "syncDirectory").mockImplementation(async (path) => {
      if (basename(path).startsWith(".baseline.")) throw new Error("tree sync fault")
      await actualSync(path)
    })

    await expect(exportBaselineSnapshot(runRoot, inventory)).rejects.toThrow("tree sync fault")
    await expect(stat(join(runRoot, "baseline"))).rejects.toMatchObject({ code: "ENOENT" })
    expect((await readdir(runRoot)).filter((name) => name.includes(".tmp"))).toEqual([])

    vi.restoreAllMocks()
    await expect(exportBaselineSnapshot(runRoot, inventory)).resolves.toBeDefined()
  })

  it("retains a published snapshot after parent sync failure and repairs durability on retry", async () => {
    const { root, runRoot } = await fixtureProject()
    const inventory = await inventoryHarness(root, "harness")
    const actualSync = filesystem.syncDirectory
    vi.spyOn(filesystem, "syncDirectory").mockImplementation(async (path) => {
      if (path === runRoot) throw new Error("run root sync fault")
      await actualSync(path)
    })

    await expect(exportBaselineSnapshot(runRoot, inventory)).rejects.toThrow("run root sync fault")
    await expect(stat(join(runRoot, "baseline"))).resolves.toMatchObject({
      mode: expect.any(Number),
    })

    vi.restoreAllMocks()
    const recovered = await exportBaselineSnapshot(runRoot, inventory)
    await expect(validateDockerHarnessSnapshot(root, recovered.bind)).resolves.toBeDefined()
  })

  it("keeps foreign staging residue non-authoritative through an interrupted publication", async () => {
    const { root, runRoot } = await fixtureProject()
    const inventory = await inventoryHarness(root, "harness")
    const foreign = join(runRoot, ".baseline.foreign.tmp")
    await mkdir(foreign, { mode: 0o755 })
    await writeFile(join(foreign, "partial"), "untrusted\n")
    const actualSync = filesystem.syncDirectory
    let changed = false
    vi.spyOn(filesystem, "syncDirectory").mockImplementation(async (path) => {
      await actualSync(path)
      if (!changed && basename(path).startsWith(".baseline.")) {
        changed = true
        await writeFile(join(root, "harness/system-prompt.md"), "changed during publish\n")
      }
    })

    await expect(exportBaselineSnapshot(runRoot, inventory)).rejects.toThrow(
      "HARNESS_SOURCE_CHANGED",
    )
    await expect(stat(join(runRoot, "baseline"))).rejects.toMatchObject({ code: "ENOENT" })
    await expect(readFile(join(foreign, "partial"), "utf8")).resolves.toBe("untrusted\n")
    expect((await readdir(runRoot)).filter((name) => name.startsWith(".baseline."))).toEqual([
      ".baseline.foreign.tmp",
    ])
  })
})

async function createProposal(inventory: Awaited<ReturnType<typeof inventoryHarness>>) {
  const target = inventory.files.find((file) => file.path === "harness/skills/check/SKILL.md")
  if (target === undefined) throw new TypeError("proposal target fixture missing")
  const result = await proposeReviewArtifact({
    request: {
      schema: "goppi.proposal_request.v1",
      proposal_id: "snapshot-proposal",
      created_at: "2026-09-10T00:00:00Z",
      parent: { harness_version: inventory.harness_version, manifest: inventory.manifest },
      failure_summary: {
        schema: "goppi.redacted_failure_summary.v1",
        summary_id: "snapshot-case",
        evidence_strength: "strong",
        failure_code: "verification_omitted",
        hypothesis: "The verification instruction is incomplete.",
        attributions: [{ component: "skills", evidence_refs: [`sha256:${"a".repeat(64)}`] }],
        evidence_refs: [{ kind: "evidence", digest: `sha256:${"b".repeat(64)}` }],
        redaction: { status: "redacted", confirm_material: false, solution_material: false },
      },
      target: {
        component: "skills",
        path: target.path,
        content: target.content,
        component_files: inventory.files
          .filter((file) => file.component === "skills")
          .map(({ path, digest }) => ({ path, digest })),
        evolve_blocks: [
          {
            id: "verification",
            start_marker: "<!-- GOPPI:EVOLVE:verification:START -->",
            end_marker: "<!-- GOPPI:EVOLVE:verification:END -->",
          },
        ],
      },
      limits: { max_runs: 100, max_cost_usd: 100 },
    },
    provider: createDeterministicProposalProvider(),
    store: {
      async put() {
        return { artifactPath: "unused.json", diffPath: "unused.diff" }
      },
    },
  })
  if (result.kind !== "proposal") throw new TypeError("proposal fixture failed")
  return result.artifact
}

async function fixtureProject(): Promise<Readonly<{ root: string; runRoot: string }>> {
  const root = await mkdtemp(join(tmpdir(), "goppi-snapshot-"))
  roots.add(root)
  const files = new Map([
    ["system-prompt.md", "system\n"],
    ["tool-descriptions/tool.md", "description\n"],
    ["tools/tool.ts", "export const tool = true\n"],
    ["middleware/check.ts", "export const check = true\n"],
    [
      "skills/check/SKILL.md",
      [
        "# Check",
        "<!-- GOPPI:EVOLVE:verification:START -->",
        "Check once.",
        "<!-- GOPPI:EVOLVE:verification:END -->",
        "",
      ].join("\n"),
    ],
    ["subagents/check.md", "subagent\n"],
    ["memory/check.md", "memory\n"],
  ])
  for (const [path, content] of files) {
    const target = join(root, "harness", path)
    await mkdir(join(target, ".."), { recursive: true })
    await writeFile(target, content)
  }
  const goppi = join(root, ".goppi")
  const workspaces = join(goppi, "workspaces")
  const runRoot = join(workspaces, "snapshot-run")
  for (const directory of [goppi, workspaces, runRoot]) {
    await mkdir(directory, { mode: 0o700 })
    await chmod(directory, 0o700)
  }
  return { root, runRoot }
}
