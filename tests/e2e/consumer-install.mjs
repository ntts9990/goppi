import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const installArguments = ["install", "--prefer-offline", "--ignore-scripts", "--no-frozen-lockfile"]
const repository = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const packageManager = JSON.parse(
  readFileSync(resolve(repository, "package.json"), "utf8"),
).packageManager
const versionMatch = /^pnpm@([^\s]+)$/u.exec(packageManager)
assert.ok(
  versionMatch,
  `Expected package.json packageManager to declare pnpm, received ${packageManager}`,
)
const expectedVersion = versionMatch[1]

export function installConsumerDependencies(consumerDirectory) {
  const consumer = resolve(consumerDirectory)
  const environment = {
    ...process.env,
    COREPACK_ENABLE_NETWORK: "0",
    COREPACK_ENV_FILE: "0",
    COREPACK_ENABLE_STRICT: "1",
    COREPACK_ENABLE_PROJECT_SPEC: "1",
    COREPACK_ENABLE_AUTO_PIN: "0",
  }
  const probe = spawnSync("pnpm", ["--version"], {
    cwd: repository,
    encoding: "utf8",
    env: environment,
  })
  assert.equal(
    probe.error,
    undefined,
    `Could not start pnpm --version in ${repository}: ${probe.error?.message ?? "unknown error"}`,
  )
  assert.equal(
    probe.status,
    0,
    [
      `pnpm --version failed in ${repository}`,
      `signal: ${probe.signal ?? "none"}`,
      "stdout:",
      probe.stdout,
      "stderr:",
      probe.stderr,
    ].join("\n"),
  )
  const actualVersion = probe.stdout.trim()
  assert.equal(
    actualVersion,
    expectedVersion,
    `pnpm version mismatch: expected ${expectedVersion}, received ${actualVersion || "empty output"}`,
  )
  const arguments_ = ["--dir", consumer, ...installArguments]
  const result = spawnSync("pnpm", arguments_, {
    cwd: repository,
    encoding: "utf8",
    env: environment,
  })
  assert.equal(
    result.error,
    undefined,
    `Could not start pnpm install in ${consumer}: ${result.error?.message ?? "unknown error"}`,
  )
  assert.equal(
    result.status,
    0,
    [
      `pnpm ${arguments_.join(" ")} failed for ${consumer}`,
      `signal: ${result.signal ?? "none"}`,
      "stdout:",
      result.stdout,
      "stderr:",
      result.stderr,
    ].join("\n"),
  )
  return Object.freeze({
    package_manager: "pnpm",
    package_manager_version: actualVersion,
    consumer_directory: consumer,
  })
}
