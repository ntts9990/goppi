import { spawnSync } from "node:child_process"
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { gunzipSync } from "node:zlib"
import { afterAll, beforeAll, expect, it } from "vitest"
import { cleanEnvironment, preparePolicyProject } from "../e2e/pi-host-fixture.mjs"

const guide = await readFile(new URL("../../docs/OPERATIONS_RUNBOOK.md", import.meta.url), "utf8")
const section = guide.match(/^## Back up a project\n([\s\S]*?)(?=^## )/mu)?.[1]
const [backUp, restore, readAa] = [...(section?.matchAll(/^```sh\n([\s\S]*?)^```$/gmu) ?? [])].map(
  (match) => match[1].trimEnd(),
)
if (!backUp || !restore || !readAa) throw new Error("missing backup, restore or A/A shell example")

const goppiBin = fileURLToPath(new URL("../../dist/cli.mjs", import.meta.url))
const runAlias = "backup-cycle"
const aaAlias = "backup-aa"
const aaPlan = ".goppi/examples/local/policy-better/aa-plan-authoring.json"
const completion = `.goppi/aa-pairs/${aaAlias}/completed.json`
const readSavedAa = readAa.replace("AA_ALIAS", aaAlias)
const env = { ...cleanEnvironment(), GOPPI_DOCKER_EXECUTABLE: "/missing-docker" }
const fixedDate = "date() { printf '%s\\n' 20261228-173000; }"
let root
let project
let backupDir
let archive
let savedAa
let snapshot

beforeAll(async () => {
  root = await mkdtemp(join(await realpath(tmpdir()), "goppi backup-"))
  project = join(root, "synthetic project")
  backupDir = join(root, "backup files")
  await symlink(goppiBin, join(root, "goppi"))
  env.PATH = `${root}:${env.PATH}`
  const fixture = await preparePolicyProject({
    goppiBin,
    projectRoot: project,
    backend: "native",
    casesPerSplit: 2,
  })
  expect(
    JSON.parse(
      success(goppiBin, [
        "cycle",
        "--for-self-improvement-gate",
        "--plan",
        fixture.plan,
        "--run",
        runAlias,
        "--json",
      ]),
    ).status,
  ).toBe("success")
  const originalAa = JSON.parse(
    success(goppiBin, [
      "aa",
      "--for-self-improvement-gate",
      "--plan",
      aaPlan,
      "--run",
      aaAlias,
      "--json",
    ]),
  )
  expect(originalAa).toMatchObject({ status: "complete", complete_pairs: 2, planned_pairs: 2 })
  const enrollment = JSON.parse(
    await readFile(join(project, `.goppi/aa-pairs/${aaAlias}/enrollment.json`), "utf8"),
  )
  snapshot = enrollment.harness.snapshot_bind.source_leaf_relative
  savedAa = success("/bin/sh", ["-c", readSavedAa])

  // A resource fork makes AppleDouble production observable even on a fresh macOS project.
  if (process.platform === "darwin")
    await writeFile(join(project, completion, "..namedfork/rsrc"), "synthetic backup test")
  success("/bin/sh", ["-c", backupInto(backupDir)])
  const names = await completedArchives(backupDir)
  expect(names).toHaveLength(1)
  archive = names[0]
})

afterAll(async () => {
  if (root !== undefined) await rm(root, { recursive: true, force: true })
})

it.each(["022", "027", "077"])(
  "restores and reads the run and A/A under umask %s",
  async (mask) => {
    const destination = join(backupDir, `restored ${mask}`)
    const output = success("/bin/sh", [
      "-c",
      `umask ${mask}\n${restoreInto(destination)} && {\n${readSavedAa}\n}`,
    ])
    expect(output).toContain("Stored runs: 1 (complete)\n")
    expect(output).toContain(`Stored run: ${runAlias}; complete;`)
    expect(savedAa).toMatch(/^A\/A conformance: complete \(2\/2 pairs\)\./u)
    expect(output.endsWith(savedAa)).toBe(true)
    for (const [path, mode] of [
      [backupDir, 0o700],
      [dirname(archive), 0o700],
      [archive, 0o600],
      [destination, 0o700],
      [join(destination, ".goppi/local-integrity"), 0o700],
      [join(destination, ".goppi/local-integrity/key.json"), 0o600],
      [join(destination, snapshot), 0o755],
      [join(destination, snapshot, ".goppi-snapshot.json"), 0o444],
      [join(destination, snapshot, "tools/task-runner.mjs"), 0o444],
    ]) {
      expect((await stat(path)).mode & 0o777, path).toBe(mode)
    }
  },
)

it("keeps both backups when project name and timestamp match", async () => {
  const [first, second] = await sameNamedProjects(join(root, "collision sources"))
  const destination = join(root, "collision backups")
  const script = `${fixedDate}\n${backupInto(destination)}`
  const firstResult = success("/bin/sh", ["-c", script], env, first)
  const [firstArchive] = await completedArchives(destination)
  const original = await readFile(firstArchive)

  const secondResult = success("/bin/sh", ["-c", script], env, second)
  expect(await readFile(firstArchive)).toEqual(original)
  const archives = await completedArchives(destination)
  expect(archives).toHaveLength(2)
  const other = archives.find((path) => path !== firstArchive)
  expect(firstResult).toBe(`${firstArchive}\n`)
  expect(secondResult).toBe(`${other}\n`)
  expect(await readFile(other)).not.toEqual(original)
  for (const saved of archives) {
    expect((await stat(saved)).mode & 0o777).toBe(0o600)
    expect((await stat(dirname(saved))).mode & 0o777).toBe(0o700)
  }
})

it("keeps earlier archives and publishes no finished file when tar writes and fails", async () => {
  const [first, second] = await sameNamedProjects(join(root, "failure sources"))
  const destination = join(root, "failure backups")
  success("/bin/sh", ["-c", `${fixedDate}\n${backupInto(destination)}`], env, first)
  const [earlier] = await completedArchives(destination)
  const original = await readFile(earlier)

  // Force a failure after writing bytes, even when tests run as an account that can read every file.
  const failedTar = 'tar() { command tar "$@" && return 2; }'
  for (const dir of [destination, join(root, "failure without earlier archive")]) {
    const script = `${fixedDate}\n${failedTar}\n${backupInto(dir)}`
    const result = invoke("/bin/sh", ["-c", script], env, second)
    expect(result.status).toBe(2)
    expect(result.stdout).toBe("")
    expect(await completedArchives(dir)).toEqual(dir === destination ? [earlier] : [])
  }
  expect(await readFile(earlier)).toEqual(original)
})

it("shows the detailed run as invalid when the backup lacks its key", async () => {
  const source = join(root, "missing key source")
  success("/bin/sh", ["-c", restoreInto(source)])
  await rm(join(source, ".goppi/local-integrity/key.json"))
  const backups = join(root, "missing key backups")
  success("/bin/sh", ["-c", backupInto(backups)], env, source)
  const [withoutKey] = await completedArchives(backups)
  const output = success("/bin/sh", [
    "-c",
    restoreInto(join(root, "missing key restore"), withoutKey),
  ])
  expect(output).toContain("Stored runs: 1 (complete)\n")
  expect(output).toContain(`Stored run: ${runAlias}; invalid;`)
  expect(output).toContain("Evidence: integrity_material_unavailable")
})

it.skipIf(process.platform !== "darwin")(
  "omits macOS AppleDouble entries from the backup",
  async () => {
    const legacy = join(root, "legacy.tar.gz")
    const legacyEnv = { ...env }
    delete legacyEnv.COPYFILE_DISABLE
    success("/usr/bin/tar", ["--create", "--gzip", "--file", legacy, ".goppi"], legacyEnv)
    // System tar on macOS hides AppleDouble entries even when listing an archive.
    const sidecar = completion.replace("completed.json", "._completed.json\0")
    expect(gunzipSync(await readFile(legacy)).includes(sidecar)).toBe(true)
    expect(gunzipSync(await readFile(archive)).includes(sidecar)).toBe(false)
    const output = success("/bin/sh", [
      "-c",
      `umask 077\n${restoreInto(join(backupDir, "legacy restore"), legacy)} && {\n${readSavedAa}\n}`,
    ])
    expect(output).toContain("Stored runs: 1 (complete)\n")
    expect(output.endsWith(savedAa)).toBe(true)
  },
)

it("stops verification when the restore directory already exists or the archive is truncated", async () => {
  const occupied = join(backupDir, "occupied")
  await mkdir(join(occupied, ".goppi"), { recursive: true })
  const sentinel = join(occupied, ".goppi/sentinel")
  await writeFile(sentinel, "existing project")
  const truncated = join(backupDir, "truncated.tar.gz")
  const bytes = await readFile(archive)
  await writeFile(truncated, bytes.subarray(0, Math.floor(bytes.length / 2)))
  for (const command of [
    restoreInto(occupied),
    restoreInto(join(backupDir, "truncated restore"), truncated),
  ]) {
    const result = invoke("/bin/sh", ["-c", command])
    expect(result.status).not.toBe(0)
    expect(result.stdout).toBe("")
  }
  expect(await readdir(join(occupied, ".goppi"))).toEqual(["sentinel"])
  expect(await readFile(sentinel, "utf8")).toBe("existing project")
})

it("leaves an A/A record awaiting completion publication alone", async () => {
  const destination = join(backupDir, "interrupted A A")
  success("/bin/sh", ["-c", restoreInto(destination)])
  // Model a controller stopped after saving the result and before publishing completion.
  const marker = join(destination, completion)
  await rm(marker)
  const result = invoke("/bin/sh", ["-c", `cd "${destination}" && {\n${readSavedAa}\n}`])
  expect(result.status).toBe(1)
  expect(result.stdout).toBe("")
  await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" })
})

function restoreInto(destination, from = archive) {
  return restore
    .replace("/absolute/path/goppi-backups/PROJECT-YYYYMMDD-HHMMSS-XXXXXXXX/backup.tar.gz", from)
    .replace("/absolute/path/goppi-backups/restored-project", destination)
    .replace("RUN_ALIAS", runAlias)
}

function backupInto(destination) {
  return backUp.replace("/absolute/path/goppi-backups", destination)
}

async function completedArchives(directory) {
  const names = await readdir(directory, { recursive: true })
  return names.filter((name) => name.endsWith(".tar.gz")).map((name) => join(directory, name))
}

async function sameNamedProjects(parent) {
  const paths = [join(parent, "first", "same project"), join(parent, "second", "same project")]
  for (const path of paths) {
    const store = join(path, ".goppi")
    await mkdir(store, { recursive: true })
    await writeFile(join(store, "synthetic.txt"), path)
  }
  return paths
}

function invoke(command, args, environment = env, cwd = project) {
  const result = spawnSync(command, args, {
    cwd,
    env: environment,
    encoding: "utf8",
    timeout: 120_000,
  })
  expect(result.error).toBeUndefined()
  expect(result.signal).toBeNull()
  return result
}

function success(command, args, environment, cwd) {
  const result = invoke(command, args, environment, cwd)
  expect(result.status, `${command} ${args.join(" ")}\n${result.stdout}\n${result.stderr}`).toBe(0)
  return result.stdout
}
