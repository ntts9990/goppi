import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { delimiter, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { installConsumerDependencies } from "./consumer-install.mjs"

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const originalPath = process.env.PATH
const corepackVariables = [
  "COREPACK_ENABLE_NETWORK",
  "COREPACK_ENV_FILE",
  "COREPACK_ENABLE_STRICT",
  "COREPACK_ENABLE_PROJECT_SPEC",
  "COREPACK_ENABLE_AUTO_PIN",
]
const originalCorepack = Object.fromEntries(
  corepackVariables.map((name) => [name, process.env[name]]),
)
const roots = []

beforeEach(() => {
  delete process.env.PNPM_FAKE_EXIT
  process.env.COREPACK_ENABLE_NETWORK = "1"
  process.env.COREPACK_ENV_FILE = "/untrusted/corepack.env"
  process.env.COREPACK_ENABLE_STRICT = "0"
  process.env.COREPACK_ENABLE_PROJECT_SPEC = "0"
  process.env.COREPACK_ENABLE_AUTO_PIN = "1"
})

afterEach(async () => {
  process.env.PATH = originalPath
  delete process.env.PNPM_FAKE_EXIT
  delete process.env.PNPM_FAKE_LOG
  delete process.env.PNPM_FAKE_VERSION
  for (const name of corepackVariables) {
    const value = originalCorepack[name]
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("installed consumer package manager", () => {
  it("probes from the repository and installs into the absolute consumer directory", async () => {
    const fixture = await fakePnpmFixture()
    const expectedVersion = await repositoryPnpmVersion()
    process.env.PNPM_FAKE_VERSION = expectedVersion

    const evidence = installConsumerDependencies(fixture.consumer)

    expect(evidence).toEqual({
      package_manager: "pnpm",
      package_manager_version: expectedVersion,
      consumer_directory: fixture.consumer,
    })
    const calls = await fixture.calls()
    expect(calls).toEqual([
      {
        argv: ["--version"],
        cwd: repository,
        corepack: corepackEnvironment(),
      },
      {
        argv: [
          "--dir",
          fixture.consumer,
          "install",
          "--prefer-offline",
          "--ignore-scripts",
          "--no-frozen-lockfile",
        ],
        cwd: repository,
        corepack: corepackEnvironment(),
      },
    ])
  })

  it("refuses a version mismatch before installation", async () => {
    const fixture = await fakePnpmFixture()
    process.env.PNPM_FAKE_VERSION = "0.0.0"

    expect(() => installConsumerDependencies(fixture.consumer)).toThrow(/pnpm version/u)
    expect(await fixture.calls()).toHaveLength(1)
  })

  it("keeps installer failures visible", async () => {
    const fixture = await fakePnpmFixture()
    process.env.PNPM_FAKE_VERSION = await repositoryPnpmVersion()
    process.env.PNPM_FAKE_EXIT = "7"

    expect(() => installConsumerDependencies(fixture.consumer)).toThrow(/install.*failed/u)
    expect(await fixture.calls()).toHaveLength(2)
  })
})

async function repositoryPnpmVersion() {
  const manifest = JSON.parse(await readFile(join(repository, "package.json"), "utf8"))
  return manifest.packageManager.slice("pnpm@".length)
}

async function fakePnpmFixture() {
  const root = await mkdtemp(join(tmpdir(), "goppi-consumer-install-"))
  roots.push(root)
  const bin = join(root, "bin")
  const consumer = join(root, "consumer")
  const log = join(root, "calls.jsonl")
  await Promise.all([mkdir(bin), mkdir(consumer)])
  const source = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
appendFileSync(process.env.PNPM_FAKE_LOG, JSON.stringify({argv:process.argv.slice(2),cwd:process.cwd(),corepack:{network:process.env.COREPACK_ENABLE_NETWORK,env_file:process.env.COREPACK_ENV_FILE,strict:process.env.COREPACK_ENABLE_STRICT,project_spec:process.env.COREPACK_ENABLE_PROJECT_SPEC,auto_pin:process.env.COREPACK_ENABLE_AUTO_PIN}})+"\\n");
if (process.argv[2] === "--version") process.stdout.write(process.env.PNPM_FAKE_VERSION+"\\n");
else { process.stderr.write("fake install failure\\n"); process.exitCode=Number(process.env.PNPM_FAKE_EXIT??0); }
`
  const executable = join(bin, "pnpm")
  await writeFile(executable, source)
  await chmod(executable, 0o755)
  await writeFile(join(bin, "pnpm.cmd"), `@"${process.execPath}" "%~dp0\\pnpm" %*\r\n`)
  process.env.PATH = `${bin}${delimiter}${originalPath ?? ""}`
  process.env.PNPM_FAKE_LOG = log
  return {
    consumer,
    calls: async () => {
      const text = await readFile(log, "utf8")
      return text
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    },
  }
}

function corepackEnvironment() {
  return { network: "0", env_file: "0", strict: "1", project_spec: "1", auto_pin: "0" }
}
