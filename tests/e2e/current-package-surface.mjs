import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import {
  appendFile,
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, extname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

import ts from "typescript"

import { installConsumerDependencies } from "./consumer-install.mjs"
import { PI_COMMANDS } from "./installed-surface.mjs"
import { installedVersionLine, tarballDirHash } from "./package-dir-hash.mjs"
import { releaseTarballIn } from "./release-tarball.mjs"

const retiredRootRuntimeExports = Object.freeze([
  "AcceptanceReasonCodeSchema",
  "DecisionSchema",
  "EvidenceBundleSchema",
  "PatchManifestSchema",
  "RegressionAssessmentSchema",
  "SealedReportStageSchema",
  "assessRegression",
  "calculateGateClaimPolicyDigest",
  "createHistoricalCalibrationPlan",
  "createHistoricalCalibrationReceipt",
  "evaluateHistoricalCalibration",
  "getAuthoringCases",
  "parseAcceptanceDecision",
  "parseRegressionAssessment",
])

const retiredRootTypeExports = Object.freeze([
  "EvidenceAssemblyInput",
  "GateClaimRequirement",
  "PatchState",
])

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url))
const temporaryRoot = await mkdtemp(join(tmpdir(), "goppi-current-package-"))

try {
  const workspacePackageJson = JSON.parse(
    await readFile(join(repositoryRoot, "package.json"), "utf8"),
  )
  assert.equal(workspacePackageJson.name, "@ntts9990/goppi")
  assert.doesNotMatch(workspacePackageJson.scripts["test:e2e"], /\bnpx\b/)
  assert.match(workspacePackageJson.scripts["test:e2e"], /run-version-matrix\.mjs/)

  await releaseTarballIn(repositoryRoot, temporaryRoot)
  const packageTarball = await findTarball(temporaryRoot)
  const consumerRoot = join(temporaryRoot, "consumer")
  await mkdir(consumerRoot)
  await writeFile(
    join(consumerRoot, "package.json"),
    JSON.stringify({
      name: "goppi-current-package-consumer",
      private: true,
      type: "module",
      dependencies: { "@ntts9990/goppi": `file:../${basename(packageTarball)}` },
    }),
  )
  installConsumerDependencies(consumerRoot)

  const packageRoot = join(consumerRoot, "node_modules/@ntts9990/goppi")
  const packageJson = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"))
  assert.equal(packageJson.name, "@ntts9990/goppi")
  assert.deepEqual(packageJson.pi.extensions, ["./dist/extension.mjs"])
  assert.equal(packageJson.bin.goppi, "./dist/cli.mjs")
  assert.ok(packageJson.keywords.includes("pi-package"))
  assert.equal((await stat(join(packageRoot, "dist/cli.mjs"))).mode & 0o111, 0o111)
  await assertRetiredCompanionAuthoringSurface(packageRoot)

  const bin = join(consumerRoot, "node_modules/.bin/goppi")
  const unrelatedCwd = join(temporaryRoot, "unrelated")
  await mkdir(unrelatedCwd)
  await writeFile(join(unrelatedCwd, "package.json"), '{"name":"unrelated","version":"9.9.9"}')
  const version = spawnSync(bin, ["--version"], { cwd: unrelatedCwd, encoding: "utf8" })
  assert.equal(version.status, 0)
  assert.equal(version.stdout, await installedVersionLine(packageRoot))
  assert.equal(version.stderr, "")
  assert.deepEqual(await readdir(unrelatedCwd), ["package.json"])
  await assertVersionCode(consumerRoot, packageTarball)
  const help = spawnSync(bin, ["--help"], { cwd: consumerRoot, encoding: "utf8" })
  assert.equal(help.status, 0)
  assert.match(help.stdout, /goppi <command>/)
  assert.match(help.stdout, /^ {2}task$/mu)
  for (const command of [
    "init",
    "doctor",
    "config",
    "evalset",
    "run",
    "measure",
    "gate",
    "propose",
    "report",
    "cycle",
  ]) {
    const commandHelp = spawnSync(bin, [command, "--help"], {
      cwd: consumerRoot,
      encoding: "utf8",
    })
    assert.equal(commandHelp.status, 0, command)
    assert.match(commandHelp.stdout, new RegExp(`goppi ${command}`))
  }
  assert.match(help.stdout, /^ {2}try$/mu)
  const tryHelp = spawnSync(bin, ["try", "--help"], { cwd: unrelatedCwd, encoding: "utf8" })
  assert.equal(tryHelp.status, 0)
  assert.match(tryHelp.stdout, /^goppi try \[--dir <path>\]/u)
  assert.equal(tryHelp.stderr, "")
  const tryUsage = spawnSync(bin, ["try", "--approve"], { cwd: unrelatedCwd, encoding: "utf8" })
  assert.equal(tryUsage.status, 3)
  assert.equal(tryUsage.stdout, "")
  assert.equal(
    tryUsage.stderr,
    `${JSON.stringify({ schema: "goppi.cli_error.v2", error: { code: "CLI_USAGE_INVALID", remediation: "Run goppi try --help and check the required options." } })}\n`,
  )
  assert.deepEqual(await readdir(unrelatedCwd), ["package.json"])

  const worldPredictHelp = spawnSync(bin, ["world", "predict", "--help"], {
    cwd: unrelatedCwd,
    encoding: "utf8",
  })
  assert.equal(worldPredictHelp.status, 0)
  assert.match(worldPredictHelp.stdout, /source line is checked against the base Git blob/)
  assert.match(worldPredictHelp.stdout, /does not run the action or an acceptance test/)
  assert.equal(worldPredictHelp.stderr, "")

  const worldSelectFilesHelp = spawnSync(bin, ["world", "select-files", "--help"], {
    cwd: unrelatedCwd,
    encoding: "utf8",
  })
  assert.equal(worldSelectFilesHelp.status, 0)
  assert.match(worldSelectFilesHelp.stdout, /Lists the exact base files a candidate could receive/u)
  assert.match(worldSelectFilesHelp.stdout, /not a workspace or approval/u)
  assert.equal(worldSelectFilesHelp.stderr, "")

  const worldMakeWorkspaceHelp = spawnSync(bin, ["world", "make-workspace", "--help"], {
    cwd: unrelatedCwd,
    encoding: "utf8",
  })
  assert.equal(worldMakeWorkspaceHelp.status, 0)
  assert.match(worldMakeWorkspaceHelp.stdout, /only the selected base blobs/u)
  assert.match(worldMakeWorkspaceHelp.stdout, /does not review file contents/u)
  assert.equal(worldMakeWorkspaceHelp.stderr, "")

  const taskHelp = spawnSync(bin, ["task", "--help"], {
    cwd: unrelatedCwd,
    encoding: "utf8",
  })
  assert.equal(taskHelp.status, 0)
  assert.match(taskHelp.stdout, /goppi task create/u)
  assert.match(taskHelp.stdout, /goppi task show/u)
  assert.match(taskHelp.stdout, /goppi task list/u)
  assert.match(taskHelp.stdout, /goppi task check/u)
  assert.match(taskHelp.stdout, /goppi task files/u)
  assert.match(taskHelp.stdout, /goppi task review/u)
  assert.match(taskHelp.stdout, /goppi task test --help/u)
  assert.match(taskHelp.stdout, /goppi task resume/u)
  assert.match(taskHelp.stdout, /goppi task recover/u)
  assert.match(taskHelp.stdout, /goppi task evaluate/u)
  assert.match(taskHelp.stdout, /goppi task result/u)
  assert.match(taskHelp.stdout, /never rerun/u)
  assert.match(taskHelp.stdout, /not accepted/u)
  assert.match(taskHelp.stdout, /never restarts Pi, the gateway or the relay/u)
  assert.match(taskHelp.stdout, /must already exist and be separate/u)
  assert.equal(taskHelp.stderr, "")

  const taskTestHelp = spawnSync(bin, ["task", "test", "--help"], {
    cwd: unrelatedCwd,
    encoding: "utf8",
  })
  assert.equal(taskTestHelp.status, 0)
  assert.match(taskTestHelp.stdout, /goppi task test create/u)
  assert.match(taskTestHelp.stdout, /goppi task test review/u)
  assert.match(taskTestHelp.stdout, /goppi task test seal/u)
  assert.match(taskTestHelp.stdout, /goppi task test calibrate/u)
  assert.match(taskTestHelp.stdout, /goppi task test result/u)
  assert.match(taskTestHelp.stdout, /does not prove calibration/u)
  assert.equal(taskTestHelp.stderr, "")

  const worldProbeHelp = spawnSync(bin, ["world", "check-docker", "--help"], {
    cwd: unrelatedCwd,
    encoding: "utf8",
  })
  assert.equal(worldProbeHelp.status, 0)
  assert.match(worldProbeHelp.stdout, /model-free two-file Docker diagnostic/)
  assert.match(worldProbeHelp.stdout, /show-attempt/)
  assert.match(worldProbeHelp.stdout, /show-observation/)
  assert.match(worldProbeHelp.stdout, /immutable local model-free record/)
  const unsafeProbeInspect = spawnSync(
    bin,
    ["world", "show-attempt", "--project", consumerRoot, "--attempt", "../escape"],
    { cwd: unrelatedCwd, encoding: "utf8" },
  )
  assert.equal(unsafeProbeInspect.status, 3)
  assert.equal(unsafeProbeInspect.stdout, "")
  assert.deepEqual(JSON.parse(unsafeProbeInspect.stderr), {
    schema: "goppi.cli_error.v2",
    error: {
      code: "world_check_usage_invalid",
      remediation:
        "Run goppi world check-docker --help and provide the required project and workspace options.",
    },
  })
  assert.deepEqual(await readdir(unrelatedCwd), ["package.json"])

  const cycle = spawnSync(bin, ["cycle", "--json"], { cwd: consumerRoot, encoding: "utf8" })
  assert.equal(cycle.status, 2)
  const cliResult = JSON.parse(cycle.stdout)
  assert.equal(cliResult.code, "ISOLATED_EXECUTION_UNAVAILABLE")
  assert.equal(cliResult.merge_authorized, false)

  await assertRootAndDeepImportBoundaries(packageRoot, consumerRoot)
  const hostResult = await verifyExtensionHosts(packageRoot, consumerRoot)
  assert.equal(hostResult.content_digest, cliResult.content_digest)

  console.log(
    JSON.stringify({
      cli_exit: cycle.status,
      command_digest: cliResult.content_digest,
      extension_commands: hostResult.commands,
      node: process.version,
      package: packageTarball,
      status: "passed",
    }),
  )
} finally {
  await rm(temporaryRoot, { force: true, recursive: true })
}

async function findTarball(directory) {
  const tarballs = (await readdir(directory)).filter((name) => name.endsWith(".tgz"))
  assert.equal(tarballs.length, 1)
  const tarball = tarballs[0]
  assert.notEqual(tarball, undefined)
  return join(directory, tarball)
}

async function assertRootAndDeepImportBoundaries(packageRoot, consumerRoot) {
  assertRetiredRootTypeExports(packageRoot)
  const retiredRuntimeExports = JSON.stringify(retiredRootRuntimeExports)
  execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const sdk=await import("@ntts9990/goppi");const retired=${retiredRuntimeExports};const leaked=retired.filter((name)=>name in sdk);if("goppiExtension" in sdk||"executeApplicationCommand" in sdk||"authorGitTaskEvalsetSpec" in sdk||leaked.length>0){console.error(JSON.stringify({leaked}));process.exit(7)}`,
    ],
    { cwd: consumerRoot, stdio: "pipe" },
  )
  const deepImport = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", 'await import("@ntts9990/goppi/dist/extension.mjs")'],
    { cwd: consumerRoot, encoding: "utf8" },
  )
  assert.notEqual(deepImport.status, 0)
  assert.match(deepImport.stderr, /not defined|not exported/)
  const extensionSource = await readFile(join(packageRoot, "dist/extension.mjs"), "utf8")
  assert.doesNotMatch(extensionSource, /@earendil-works|@oh-my-pi|from\s+["']omp/)
}

function assertRetiredRootTypeExports(packageRoot) {
  const declarationRoot = join(packageRoot, "dist/index.d.mts")
  const program = ts.createProgram({
    rootNames: [declarationRoot],
    options: {
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      skipLibCheck: true,
    },
  })
  const declaration = program.getSourceFile(declarationRoot)
  assert.notEqual(declaration, undefined)
  const moduleSymbol = program.getTypeChecker().getSymbolAtLocation(declaration)
  assert.notEqual(moduleSymbol, undefined)
  const rootExports = new Set(
    program
      .getTypeChecker()
      .getExportsOfModule(moduleSymbol)
      .map((symbol) => symbol.getName()),
  )
  assert.deepEqual(
    retiredRootTypeExports.filter((name) => rootExports.has(name)),
    [],
    "retired type-only SDK names must not be exported from the package root",
  )
}

async function assertRetiredCompanionAuthoringSurface(packageRoot) {
  const declarationRoot = join(packageRoot, "dist/index.d.mts")
  const pending = [declarationRoot]
  const visited = new Set()
  const publicDeclarations = []

  while (pending.length > 0) {
    const declaration = pending.pop()
    assert.notEqual(declaration, undefined)
    if (visited.has(declaration)) continue
    visited.add(declaration)
    const source = await readFile(declaration, "utf8")
    publicDeclarations.push({ declaration, source })
    for (const match of source.matchAll(/\b(?:from|import)\s*(?:\(\s*)?["'](\.[^"']+)["']/gu)) {
      const specifier = match[1]
      assert.notEqual(specifier, undefined)
      const referenced = declarationPathForSpecifier(declaration, specifier)
      assert.ok(
        referenced.startsWith(`${resolve(packageRoot)}/`),
        `public declaration escaped the installed package: ${specifier}`,
      )
      pending.push(referenced)
    }
  }

  for (const { declaration, source } of publicDeclarations) {
    assert.ok(
      !/GitTaskAuthoringSpec|git-task-authoring/u.test(source),
      `retired companion authoring type leaked through ${declaration}`,
    )
  }
}

function declarationPathForSpecifier(importer, specifier) {
  const extension = extname(specifier)
  const declarationSpecifier =
    extension === ".mjs"
      ? `${specifier.slice(0, -extension.length)}.d.mts`
      : extension === ".js"
        ? `${specifier.slice(0, -extension.length)}.d.ts`
        : specifier
  return resolve(dirname(importer), declarationSpecifier)
}

async function verifyExtensionHosts(packageRoot, cwd) {
  const module = await import(pathToFileURL(join(packageRoot, "dist/extension.mjs")).href)
  assert.equal(typeof module.default, "function")
  let evaluated
  for (const hostKind of ["pi", "omp-compatible"]) {
    const commands = new Map()
    const messages = []
    module.default({
      registerCommand: (name, command) => commands.set(name, command),
      on: () => undefined,
      sendMessage: (message, options) => {
        assert.equal(message.display, true)
        assert.equal(options?.triggerTurn, false)
        messages.push(message)
      },
    })
    assert.deepEqual([...commands.keys()], PI_COMMANDS, hostKind)
    const evaluate = commands.get("goppi-evaluate")
    assert.notEqual(evaluate, undefined)
    const returned = await evaluate.handler("", {
      cwd,
      hasUI: false,
      isProjectTrusted: () => true,
    })
    assert.equal(returned, undefined, "Pi command handlers resolve void and display messages")
    evaluated = messages.at(-1)?.details
    const report = commands.get("goppi-report")
    await report.handler("", {
      cwd: "/must-not-be-opened",
      hasUI: false,
      isProjectTrusted: () => false,
    })
    const refused = messages.at(-1)?.details
    assert.equal(refused.code, "PROJECT_UNTRUSTED")
  }
  assert.notEqual(evaluated, undefined)
  return { ...evaluated, commands: PI_COMMANDS }
}

/**
 * The code number that `goppi --version` prints for the same package in another folder and after its
 * files changed. Each case starts from a new copy of the installed files.
 */
async function assertVersionCode(consumerRoot, tarball) {
  const code = async (change, { cwd = consumerRoot, shell = '"$0" "$1" --version' } = {}) => {
    const root = await mkdtemp(join(temporaryRoot, "code-"))
    const target = join(root, "node_modules/@ntts9990/goppi")
    await cp(join(consumerRoot, "node_modules"), join(root, "node_modules"), {
      recursive: true,
      verbatimSymlinks: true,
    })
    await change?.(target)
    const argv = ["-c", shell, process.execPath, join(target, "dist/cli.mjs")]
    const run = spawnSync("bash", argv, { cwd, encoding: "utf8" })
    assert.equal(run.status, 0, run.stderr)
    assert.equal(run.stderr, "")
    return /^@ntts9990\/goppi \S+ \(code ([0-9a-f]{12}|unknown)\)\n$/u.exec(run.stdout)?.[1]
  }
  const installed = (await tarballDirHash(tarball)).slice(0, 12)
  assert.equal(await code(), installed, "another folder")
  assert.equal(await code((root) => chmod(join(root, "README.md"), 0o600)), installed, "file mode")

  const changes = {
    "edited code": (root) => appendFile(join(root, "dist/index.mjs"), "\n"),
    "edited document": (root) => appendFile(join(root, "README.md"), "\n"),
    "added file": (root) => writeFile(join(root, "dist/added.mjs"), ""),
    "deleted file": (root) => rm(join(root, "docs/MCP.md")),
  }
  const seen = new Set([installed])
  for (const [name, change] of Object.entries(changes)) {
    const changed = await code(change)
    assert.match(changed ?? "", /^[0-9a-f]{12}$/u, name)
    assert.equal(seen.has(changed), false, `${name} must change the number`)
    seen.add(changed)
  }
  const unknown = {
    "source checkout": (root) => mkdir(join(root, "src")),
    "symbolic link": (root) => symlink("README.md", join(root, "LINK.md")),
    "no manifest": (root) => rm(join(root, "package.json")),
    "another version": (root) =>
      writeFile(
        join(root, "package.json"),
        '{"name":"@ntts9990/goppi","version":"9.9.9","type":"module"}',
      ),
  }
  // Root can read a file that has no read permission.
  if (process.getuid?.() !== 0)
    unknown["unreadable file"] = (root) => chmod(join(root, "README.md"), 0)
  for (const [name, change] of Object.entries(unknown))
    assert.equal(await code(change), "unknown", name)

  const removedDirectory = 'mkdir gone && cd gone && rmdir ../gone && "$0" "$1" --version'
  assert.equal(await code(undefined, { shell: removedDirectory, cwd: temporaryRoot }), installed)
  const closedPipe = 'set -o pipefail; "$0" "$1" --version | true && "$0" "$1" --version'
  assert.equal(await code(undefined, { shell: closedPipe }), installed)
}
