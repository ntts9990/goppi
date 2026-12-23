import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

import {
  assertExactVersions,
  assertReviewedInstall,
  dependencyClosure,
  npmInstalledPackages,
  REVIEWED_INSTALL_PACKAGES,
} from "../e2e/package-dependencies.mjs"

const manifestPath = fileURLToPath(new URL("../../package.json", import.meta.url))
const providerPackages = [
  "openai",
  "@anthropic-ai/sdk",
  "@google/genai",
  "@aws-sdk/client-bedrock-runtime",
  "@earendil-works/pi-coding-agent",
]

test("an install of Goppi adds only the reviewed packages", async () => {
  const names = await dependencyClosure(manifestPath)
  assertReviewedInstall(names)
  assert.deepEqual([...names].sort(), [...REVIEWED_INSTALL_PACKAGES].sort())
})

test("each dependency names one exact version", async () => {
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"))
  assertExactVersions(manifest)
  assertExactVersions({ dependencies: { zod: "4.6.6", other: "1.0.0-beta.2" } })
  for (const version of [
    "https://registry.example.com/zod/-/x.tgz",
    "github:example/zod",
    "example/zod",
    "git+https://github.com/example/zod.git#v4.6.6",
    "git+ssh://github.com/example/zod.git",
    "file:../zod-4.6.6.tgz",
    "link:../zod",
    "workspace:4.6.6",
    "npm:openai@4.6.6",
    "^4.6.6",
    "~4.6.6",
    ">=4.6.6",
    "4.6.x",
    "4.6",
    "4.6.6 || 5.0.0",
    "4.6.6\n",
    "*",
    "",
    "latest",
  ])
    for (const field of ["dependencies", "optionalDependencies", "peerDependencies"])
      assert.throws(
        () => assertExactVersions({ ...manifest, [field]: { ...manifest[field], zod: version } }),
        (error) =>
          error.message.startsWith(`package.json's ${field} must name one exact version of zod`),
        `${field} accepted ${version}`,
      )
})

test("Pi is a development dependency at the version that native runs support", async () => {
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"))
  assert.equal(manifest.devDependencies["@earendil-works/pi-coding-agent"], "1.8.0")
  assert.deepEqual(manifest.pi.extensions, ["./dist/extension.mjs"])
})

for (const provider of providerPackages)
  test(`the install check refuses ${provider}, however it is declared`, async () => {
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"))
    const direct = [
      { dependencies: { ...manifest.dependencies, [provider]: "1.0.0" } },
      { optionalDependencies: { [provider]: "1.0.0" } },
      { peerDependencies: { [provider]: "1.0.0" } },
      {
        peerDependencies: { [provider]: "1.0.0" },
        peerDependenciesMeta: { [provider]: { optional: true } },
      },
    ]
    for (const change of direct)
      await withPackages({ "": { ...manifest, ...change } }, async (root) => {
        const names = await dependencyClosure(join(root, "package.json"))
        assert.ok(names.has(provider))
        assert.throws(() => assertReviewedInstall(names), refusalOf(provider))
      })
    // A reviewed package that brings the SDK, or that is the SDK under an alias.
    const server = "@modelcontextprotocol/server"
    for (const nested of [
      { name: server, dependencies: { [provider]: "1.0.0" } },
      { name: provider },
    ])
      await withPackages({ "": manifest, [server]: nested }, async (root) => {
        const names = await dependencyClosure(join(root, "package.json"))
        assert.throws(() => assertReviewedInstall(names), refusalOf(provider))
      })
  })

test("the install check refuses a provider SDK that npm installed with the tarball", async () => {
  const provider = "@anthropic-ai/sdk"
  await withPackages({}, async (root) => {
    const environment = {
      ...process.env,
      npm_config_cache: join(root, "cache"),
      npm_config_offline: "true",
      npm_config_audit: "false",
      npm_config_fund: "false",
      npm_config_update_notifier: "false",
    }
    const npm = (cwd, ...args) =>
      execFileSync("npm", args, { cwd, env: environment, encoding: "utf8", timeout: 60_000 })
    const pack = async (name, manifest) => {
      const source = join(root, name)
      await mkdir(source)
      await writeFile(
        join(source, "package.json"),
        JSON.stringify({ version: "1.0.0", ...manifest }),
      )
      const [{ filename }] = JSON.parse(npm(source, "pack", "--ignore-scripts", "--json"))
      return `file:${join(source, filename)}`
    }
    const sdk = await pack("sdk", { name: provider })
    const clean = await pack("clean", { name: "goppi-fixture" })
    const changed = await pack("changed", {
      name: "goppi-fixture",
      optionalDependencies: { [provider]: sdk },
    })
    const install = async (name, tarball) => {
      const consumer = join(root, name)
      await mkdir(consumer)
      await writeFile(
        join(consumer, "package.json"),
        JSON.stringify({ private: true, dependencies: { "goppi-fixture": tarball } }),
      )
      npm(consumer, "install", "--ignore-scripts")
      return npmInstalledPackages(consumer, "goppi-fixture")
    }
    assertReviewedInstall(await install("clean-consumer", clean))
    const names = await install("changed-consumer", changed)
    assert.deepEqual([...names], [provider])
    assert.throws(() => assertReviewedInstall(names), refusalOf(provider))
  })
})

function refusalOf(provider) {
  return (error) => error.message.startsWith(`Goppi's install must not add ${provider}`)
}

/** Writes each manifest below a temporary folder: "" is the root package, others are installed. */
async function withPackages(manifests, run) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "goppi-package-dependencies-")))
  try {
    for (const [name, manifest] of Object.entries(manifests)) {
      const directory = name === "" ? root : join(root, "node_modules", name)
      await mkdir(directory, { recursive: true })
      await writeFile(join(directory, "package.json"), JSON.stringify(manifest))
    }
    await run(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}
