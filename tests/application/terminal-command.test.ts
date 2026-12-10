import { mkdtemp, readdir, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import { executeApplicationCommand } from "../../src/application/orchestration/command-service.js"

const roots: string[] = []
const digest = `sha256:${"a".repeat(64)}`
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})
async function root() {
  const path = await mkdtemp(join(tmpdir(), "goppi-terminal-command-"))
  roots.push(path)
  return path
}
function run(cwd: string, args: string[], trusted = true) {
  return executeApplicationCommand({
    schema: "goppi.command_request.v1",
    command: "run",
    args,
    format: "json",
    host: { kind: "cli", trusted, has_ui: false },
    system: { cwd, env: {}, node_version: process.version, platform: process.platform },
  })
}

it("requires an explicit quiescence declaration and trusted caller before output creation", async () => {
  const source = await root()
  const parent = await root()
  const target = join(parent, "archive")
  const args = ["archive-terminal", "--run", "old-run", "--output", target]
  expect(await run(source, args)).toMatchObject({
    status: "refused",
    data: { application_code: "CLI_USAGE_INVALID" },
  })
  expect(await run(source, [...args, "--writers-quiesced", "--writers-quiesced"])).toMatchObject({
    status: "refused",
  })
  expect(await run(source, [...args, "--writers-quiesced"], false)).toMatchObject({
    code: "PROJECT_UNTRUSTED",
  })
  expect(await readdir(source)).toEqual([])
  await expect(stat(target)).rejects.toMatchObject({ code: "ENOENT" })
})

it("keeps missing terminal queries/restores read-only and redacts filesystem details", async () => {
  const source = await root()
  const destination = await root()
  for (const args of [
    ["show-terminal", "--closure", digest],
    ["restore-terminal", "--archive-root", source, "--closure", digest],
  ]) {
    const result = await run(destination, args)
    expect(result).toMatchObject({
      status: "refused",
      data: { storage_code: expect.stringMatching(/^LEGACY_TERMINAL_CLOSURE_/) },
    })
    expect(JSON.stringify(result)).not.toContain(source)
    expect(JSON.stringify(result)).not.toContain(destination)
    expect(await readdir(destination)).toEqual([])
  }
})

it("refuses malformed closure IDs and unverified re-exports before reserving a target", async () => {
  const destination = await root()
  const target = join(await root(), "export")
  expect(await run(destination, ["show-terminal", "--closure", "../outside"])).toMatchObject({
    data: { application_code: "CLI_USAGE_INVALID" },
  })
  expect(
    await run(destination, ["export-terminal", "--closure", digest, "--output", target]),
  ).toMatchObject({ status: "refused" })
  expect(await readdir(destination)).toEqual([])
  await expect(stat(target)).rejects.toMatchObject({ code: "ENOENT" })
})
