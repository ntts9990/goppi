import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { fileURLToPath } from "node:url"
import { isSupportedNodeVersion, supportedNodeText } from "../../scripts/supported-node.mjs"
import { installConsumerDependencies } from "./consumer-install.mjs"
import { assertPackedMcpReads } from "./mcp-client.mjs"
import { assertReviewedInstall, npmInstalledPackages } from "./package-dependencies.mjs"
import { installedVersionLine } from "./package-dir-hash.mjs"
import { releaseTarballIn } from "./release-tarball.mjs"

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url))
const temporaryRoot = await mkdtemp(join(tmpdir(), "goppi-packed-package-"))

try {
  assert.ok(
    isSupportedNodeVersion(process.version),
    `packed package smoke must run under ${supportedNodeText}`,
  )

  await releaseTarballIn(repositoryRoot, temporaryRoot)

  const packageTarball = await findPackedTarball(temporaryRoot)
  const consumerDirectory = join(temporaryRoot, "consumer")
  await writeConsumerFixture(consumerDirectory, packageTarball)

  installConsumerDependencies(consumerDirectory)
  execFileSync(process.execPath, ["consumer-smoke.mjs"], {
    cwd: consumerDirectory,
    stdio: "inherit",
  })
  const bin = join(consumerDirectory, "node_modules/.bin/goppi")
  const installedPackage = JSON.parse(
    await readFile(join(consumerDirectory, "node_modules/@ntts9990/goppi/package.json"), "utf8"),
  )
  assert.equal(installedPackage.name, "@ntts9990/goppi")
  const version = spawnSync(bin, ["--version"], { cwd: consumerDirectory, encoding: "utf8" })
  assert.equal(version.status, 0)
  assert.equal(
    version.stdout,
    await installedVersionLine(join(consumerDirectory, "node_modules/@ntts9990/goppi")),
  )
  assert.equal(version.stderr, "")
  const help = spawnSync(bin, ["--help"], { cwd: consumerDirectory, encoding: "utf8" })
  assert.equal(help.status, 0)
  assert.match(help.stdout, /goppi <command>/)
  const mcpHelp = spawnSync(bin, ["mcp", "--help"], { cwd: consumerDirectory, encoding: "utf8" })
  assert.equal(mcpHelp.status, 0)
  assert.equal(mcpHelp.stdout, "")
  for (const version of ["2025-06-18", "2025-11-25", "2026-07-28"]) {
    assert.ok(mcpHelp.stderr.includes(version), `MCP help omits ${version}`)
  }
  const cycle = spawnSync(bin, ["cycle", "--json"], {
    cwd: consumerDirectory,
    encoding: "utf8",
  })
  assert.equal(cycle.status, 2)
  assert.equal(JSON.parse(cycle.stdout).code, "ISOLATED_EXECUTION_UNAVAILABLE")
  const list = spawnSync(bin, ["run", "list", "--json-envelope"], {
    cwd: consumerDirectory,
    encoding: "utf8",
  })
  // `run list --json-envelope` prints the agent result the MCP list tool returns; its subject is
  // the sealed command result, whose exit code is the process status.
  assert.equal(list.status, 0)
  assert.equal(list.stderr, "")
  const listedRuns = JSON.parse(list.stdout)
  assert.equal(list.stdout, `${JSON.stringify(listedRuns)}\n`)
  assert.equal(listedRuns.schema, "goppi.agent_result.v1")
  assert.equal(listedRuns.status, "complete")
  assert.equal(listedRuns.subject.exit_code, list.status)
  assert.equal(listedRuns.operation, "run.list")
  assert.equal(listedRuns.subject.schema, "goppi.command_result.v1")
  assert.equal(listedRuns.subject.command, "run")
  assert.equal(listedRuns.subject.data.schema, "goppi.run_list_result.v1")
  assert.deepEqual(listedRuns.subject.data.items, [])

  const doctor = spawnSync(bin, ["doctor", "--json-envelope"], {
    cwd: consumerDirectory,
    encoding: "utf8",
  })
  const diagnosis = machineResult(doctor, 2)
  assert.equal(diagnosis.status, "setup_incomplete")
  assert.ok(
    diagnosis.data.checks.some(
      (check) =>
        check.code === "PROJECT_CONFIG_MISSING" &&
        check.remediation_command === "goppi init --target ./harness",
    ),
  )

  const invalid = spawnSync(bin, ["doctor", "--json-envelope", "--human"], {
    cwd: consumerDirectory,
    encoding: "utf8",
  })
  assert.equal(invalid.status, 3)
  assert.equal(invalid.stdout, "")
  assert.deepEqual(JSON.parse(invalid.stderr), {
    schema: "goppi.cli_error.v2",
    error: {
      code: "CLI_USAGE_INVALID",
      remediation: "Check the required options: goppi doctor --json|--human|--json-envelope",
    },
  })
  const errorSchema = JSON.parse(
    await readFile(
      join(
        consumerDirectory,
        "node_modules/@ntts9990/goppi/resources/cli-error/cli_error.v2.schema.json",
      ),
      "utf8",
    ),
  )
  assert.equal(errorSchema.properties.schema.const, "goppi.cli_error.v2")
  assert.equal(errorSchema.additionalProperties, false)
  assert.equal(errorSchema.properties.error.additionalProperties, false)
  await assertPackedMcpReads(bin, consumerDirectory, installedPackage.version)
  assert.ok(
    !(await readdir(consumerDirectory)).includes(".goppi"),
    "MCP reads must not initialize a project",
  )
  await assertInstallWithoutPi(packageTarball)
} finally {
  await rm(temporaryRoot, { force: true, recursive: true })
}

/** The npm install that a user runs, in an empty folder on a machine without Pi. */
async function assertInstallWithoutPi(packageTarball) {
  const consumer = join(temporaryRoot, "npm-consumer")
  await mkdir(consumer)
  execFileSync(
    "npm",
    ["install", "--no-audit", "--no-fund", "--ignore-scripts", join("..", packageTarball)],
    { cwd: consumer, stdio: "pipe", timeout: 300_000 },
  )
  assertReviewedInstall(await npmInstalledPackages(consumer, "@ntts9990/goppi"))

  const path = join(temporaryRoot, "path-without-pi")
  await mkdir(path)
  await symlink(process.execPath, join(path, "node"))
  const profile = (format) =>
    spawnSync(join(consumer, "node_modules/.bin/goppi"), ["config", "plan", "profile", format], {
      cwd: consumer,
      encoding: "utf8",
      env: { HOME: temporaryRoot, PATH: path },
    })
  const human = profile("--human")
  assert.equal(human.status, 3)
  assert.equal(human.stdout, "")
  assert.match(
    human.stderr,
    /^ERROR: NATIVE_PI_NOT_FOUND\nRemediation: [^\n]+ Run npm install -g [^\n]+\n$/u,
  )
  const json = profile("--json")
  assert.equal(json.status, 3)
  const { schema, error } = JSON.parse(json.stderr)
  assert.equal(schema, "goppi.cli_error.v2")
  assert.equal(error.code, "NATIVE_PI_NOT_FOUND")
  assert.deepEqual(JSON.parse(json.stdout), {
    failure_code: error.code,
    remediation: error.remediation,
  })
}

function machineResult(processResult, expectedStatus) {
  assert.equal(processResult.status, expectedStatus)
  assert.equal(processResult.stderr, "")
  assert.equal(processResult.stdout.endsWith("\n"), true)
  const result = JSON.parse(processResult.stdout)
  assert.equal(result.exit_code, processResult.status)
  assert.match(result.content_digest, /^sha256:[0-9a-f]{64}$/)
  return result
}

async function findPackedTarball(directory) {
  const packageFiles = await readdir(directory)
  const tarballs = packageFiles.filter((fileName) => fileName.endsWith(".tgz"))

  assert.equal(tarballs.length, 1, "the release pack must create exactly one package tarball")
  const [tarball] = tarballs
  assert.notEqual(tarball, undefined)
  return tarball
}

async function writeConsumerFixture(consumerDirectory, packageTarball) {
  const packageJson = {
    name: "goppi-packed-package-smoke-consumer",
    private: true,
    type: "module",
    dependencies: {
      "@ntts9990/goppi": `file:../${basename(packageTarball)}`,
    },
  }

  await mkdir(consumerDirectory)
  await writeFile(join(consumerDirectory, "package.json"), JSON.stringify(packageJson, null, 2))
  await copyFile(
    join(repositoryRoot, "tests/e2e/packed-consumer.mjs"),
    join(consumerDirectory, "consumer-smoke.mjs"),
  )
  await copyFile(
    join(repositoryRoot, "tests/e2e/supported-public-api.mjs"),
    join(consumerDirectory, "supported-public-api.mjs"),
  )
}
