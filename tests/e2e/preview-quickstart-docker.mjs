import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { isSupportedNodeVersion, supportedNodeText } from "../../scripts/supported-node.mjs"
import { installedVersionLine } from "./package-dir-hash.mjs"
import { reservePreviewEvidence } from "./preview-evidence.mjs"
import { releaseTarballIn } from "./release-tarball.mjs"
import {
  assertStoredTryView,
  assertTryJson,
  assertTryProgress,
  assertTryReceipt,
  assertUncheckedGate,
  pathWithoutEosa,
} from "./try-comparison-output.mjs"

assert.equal(
  process.env.GOPPI_DOCKER_TESTS,
  "1",
  "Set GOPPI_DOCKER_TESTS=1 to run the explicit preview Docker smoke.",
)
assert.ok(isSupportedNodeVersion(process.version), `preview smoke requires ${supportedNodeText}`)

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url))
const image =
  "node:24-bookworm-slim@sha256:ba849c60be29959425b8734d57b8b4b7d56f98edd9504c9af091d5281095a71e"
const exampleRoot = ".goppi/examples/local/better"
const draftAlias = "synthetic-local-better-v1"
const planAlias = "synthetic-local-better-proposal-v1-plan"
const started = Date.now()
const temporaryRoot = await mkdtemp(join(tmpdir(), "goppi-preview-"))
const evidenceDirectory = process.env.GOPPI_PREVIEW_EVIDENCE_DIR
  ? resolve(process.env.GOPPI_PREVIEW_EVIDENCE_DIR)
  : undefined
const commands = []
let packageSha256
let reportText
let evidence

try {
  if (evidenceDirectory !== undefined) {
    evidence = await reservePreviewEvidence(evidenceDirectory)
  }
  const home = join(temporaryRoot, "home")
  const consumer = join(temporaryRoot, "consumer")
  const project = join(temporaryRoot, "project")
  await mkdir(home)
  await mkdir(consumer)
  await mkdir(project)
  const environment = {
    HOME: home,
    PATH: process.env.PATH ?? "",
    TMPDIR: temporaryRoot,
    npm_config_userconfig: join(home, "empty.npmrc"),
    npm_config_cache: join(home, "npm-cache"),
    DOCKER_HOST: dockerHost(),
    ...(process.env.GOPPI_DOCKER_EXECUTABLE === undefined
      ? {}
      : { GOPPI_DOCKER_EXECUTABLE: process.env.GOPPI_DOCKER_EXECUTABLE }),
  }
  await writeFile(environment.npm_config_userconfig, "")
  run("docker", ["info", "--format", "{{.ServerVersion}}"], project, environment, 30_000)
  const imageCachedBeforePull =
    spawnSync("docker", ["image", "inspect", image], {
      env: environment,
      encoding: "utf8",
      timeout: 30_000,
      stdio: ["ignore", "pipe", "pipe"],
    }).status === 0
  run("docker", ["pull", image], project, environment, 300_000)

  await releaseTarballIn(repositoryRoot, temporaryRoot)
  const tarballs = (await readdir(temporaryRoot)).filter((entry) => entry.endsWith(".tgz"))
  assert.equal(tarballs.length, 1, "pack must produce exactly one tarball")
  const tarball = join(temporaryRoot, tarballs[0])
  packageSha256 = createHash("sha256")
    .update(await readFile(tarball))
    .digest("hex")
  run("npm", ["init", "-y"], consumer, environment, 60_000)
  run(
    "npm",
    ["install", tarball, "--ignore-scripts", "--no-audit", "--no-fund"],
    consumer,
    environment,
    300_000,
  )
  const packagedDocs = join(consumer, "node_modules/@ntts9990/goppi/docs")
  const quickstart = await readFile(join(packagedDocs, "QUICKSTART.md"), "utf8")
  await readFile(join(packagedDocs, "PREVIEW_EXAMPLE.md"))
  const dockerGuide = await readFile(join(packagedDocs, "LOCAL_DOCKER_EVALUATION.md"), "utf8")
  assertDocumentedCommands(quickstart, dockerGuide)
  const bin = join(consumer, "node_modules/.bin/goppi")
  const cliEnvironment = {
    ...environment,
    PATH: `${join(consumer, "node_modules/.bin")}:${environment.PATH}`,
  }
  const cli = (args, expected = 0, env = cliEnvironment, timeout = 60_000, cwd = project) => {
    const result = run(bin, args, cwd, env, timeout, expected)
    return args.includes("--json") ? JSON.parse(result.stdout) : result.stdout
  }

  const version = run(bin, ["--version"], project, cliEnvironment, 60_000)
  assert.equal(
    version.stdout,
    await installedVersionLine(join(consumer, "node_modules/@ntts9990/goppi")),
  )
  assert.equal(version.stderr, "")
  assert.deepEqual(await readdir(project), [], "version lookup must not initialize the project")

  assert.match(cli(["init", "--target", "harness", "--human"]), /success/u)
  assert.match(cli(["init", "example", "--scenario", "better", "--human"]), /success/u)
  assert.match(
    cli(["evalset", "draft", "--spec", `${exampleRoot}/evalset-authoring.json`, "--human"]),
    /Cases: 24/u,
  )
  const approveArgs = [
    "evalset",
    "approve",
    "--draft",
    draftAlias,
    "--spec",
    `${exampleRoot}/evalset-approval.json`,
    "--human",
  ]
  const untouched = cli(approveArgs, 3)
  assert.match(untouched, /refused/u, "untouched review template must be refused")
  assert.match(untouched, /reviewer_id/u)
  assert.match(untouched, /decided_at/u)
  assert.match(untouched, /leakage_checklist/u)
  assert.match(untouched, /Do not mark unverified checks true/u)

  // This actor exists only in the synthetic test. Public instructions require a real review.
  const authoring = JSON.parse(
    await readFile(join(project, exampleRoot, "evalset-authoring.json"), "utf8"),
  )
  const approvalPath = join(project, exampleRoot, "evalset-approval.json")
  const approval = JSON.parse(await readFile(approvalPath, "utf8"))
  approval.reviewer_id = "synthetic-preview-smoke-operator"
  approval.decided_at = "2026-09-20T00:00:00Z"
  approval.case_ids = authoring.cases.map((item) => item.case_id)
  approval.leakage_checklist = {
    no_solution_diffs: true,
    no_hidden_verifier_in_authoring: true,
    split_fixed_before_candidate_results: true,
    private_confirm_separated: true,
  }
  await writeFile(approvalPath, JSON.stringify(approval))
  assert.match(cli(approveArgs), /Decision: approved/u)
  assert.match(
    cli(["propose", "import", "--spec", `${exampleRoot}/proposal-import.json`, "--human"]),
    /success/u,
  )
  const plan = JSON.parse(
    await readFile(join(project, exampleRoot, "docker-plan-authoring.json"), "utf8"),
  )
  assert.equal(plan.runner.profile, "deterministic_node_conformance")
  assert.equal(plan.runner.network, "none")
  assert.deepEqual(plan.runner.credential_environment_names, [])
  assert.equal(plan.verifier.network, "none")
  assert.match(
    cli([
      "config",
      "docker-plan",
      "seal",
      "--for-self-improvement-gate",
      "--spec",
      `${exampleRoot}/docker-plan-authoring.json`,
      "--human",
    ]),
    /success/u,
  )

  // Separate negative probe: the documented first run remains the positive flow below.
  const configPath = join(project, ".goppi", "config.json")
  const configBytes = await readFile(configPath)
  await rm(configPath)
  const beforeRefusal = await projectFiles(project)
  const refusedCycle = cli(
    [
      "cycle",
      "--for-self-improvement-gate",
      "--docker-plan",
      planAlias,
      "--run",
      "preview-1",
      "--json",
    ],
    3,
  )
  assert.equal(refusedCycle.status, "refused")
  assert.equal(refusedCycle.code, "COMMAND_FAILED")
  assert.equal(refusedCycle.data.failure_code, "PROJECT_CONFIG_MISSING")
  assert.match(refusedCycle.data.remediation, /goppi init --target/u)
  assert.deepEqual(await projectFiles(project), beforeRefusal)
  await writeFile(configPath, configBytes, { flag: "wx", mode: 0o600 })
  assert.equal((await lstat(configPath)).mode & 0o777, 0o600)
  assert.deepEqual(await readFile(configPath), configBytes)

  const cycleText = cli(
    [
      "cycle",
      "--for-self-improvement-gate",
      "--docker-plan",
      planAlias,
      "--run",
      "preview-1",
      "--human",
    ],
    0,
    cliEnvironment,
    600_000,
  )
  assert.match(
    cycleText,
    /^goppi cycle: improvement_observed \(command completed; quality exit 4\)$/mu,
  )
  const readOnlyEnvironment = { ...cliEnvironment, GOPPI_DOCKER_EXECUTABLE: "/missing-docker" }
  reportText = cli(["report", "--run", "preview-1", "--human"], 0, readOnlyEnvironment)
  assert.match(reportText, /Synthetic conformance only/u)
  const gateText = cli(["gate", "--run", "preview-1", "--human"], 4, readOnlyEnvironment)
  assert.match(gateText, /improvement_observed/u)
  const stored = cli(["run", "show", "--run", "preview-1", "--json"], 0, readOnlyEnvironment)
  const storedHuman = cli(["run", "show", "--run", "preview-1", "--human"], 0, readOnlyEnvironment)
  assert.match(storedHuman, /improvement_observed/u)
  assert.equal(stored.data.assessment_status, "complete")
  const view = stored.data.view
  assert.equal(
    view.next_action,
    "Run goppi report --run preview-1 --human; a person must review the observed improvement. It is not confirmed and it authorizes no merge.",
  )
  assert.ok(cycleText.includes(`Next: ${view.next_action}\n`))
  assert.ok(gateText.includes(`Next: ${view.next_action}\n`))
  assert.match(reportText, /## Gate and lifecycle/u)
  assert.match(reportText, /Confirmation readiness:/u)
  assert.match(reportText, /## Local execution accounting/u)
  assert.equal(view.classification, "improvement_observed")
  assert.equal(view.quality_exit_code, 4)
  assert.equal(view.observed_change, "better")
  assert.equal(view.profile, "synthetic_conformance")
  assert.equal(view.accounting.paired, 36)
  assert.equal(view.accounting.missing, 0)
  assert.equal(stored.human_review, "required")
  assert.equal(stored.merge_authorized, false)
  assert.equal(stored.revert_authorized, false)
  const replay = cli(
    [
      "cycle",
      "--for-self-improvement-gate",
      "--docker-plan",
      planAlias,
      "--run",
      "preview-1",
      "--json",
    ],
    0,
    readOnlyEnvironment,
  )
  assert.equal(replay.data.run_id, view.run_id)
  assert.equal(replay.data.classification, view.classification)

  // The same synthetic flow as one command from the installed package, in a directory of its own.
  const tryWorkspace = join(temporaryRoot, "try-workspace")
  await mkdir(tryWorkspace)
  const tryProject = join(tryWorkspace, "goppi-try")
  const missingDocker = cli(
    ["try", "--backend", "docker", "--json"],
    3,
    readOnlyEnvironment,
    60_000,
    tryWorkspace,
  )
  assert.equal(missingDocker.status, "refused")
  assert.equal(missingDocker.failure_code, "DOCKER_EXECUTABLE_UNAVAILABLE")
  assert.deepEqual(await readdir(tryWorkspace), [], "a refused try must not create its directory")
  const beforeForeignTry = await projectFiles(project)
  const foreign = cli(
    ["try", "--backend", "docker", "--dir", project, "--json"],
    3,
    cliEnvironment,
    60_000,
    tryWorkspace,
  )
  assert.equal(foreign.failure_code, "TRY_DIRECTORY_NOT_OWNED")
  assert.deepEqual(await projectFiles(project), beforeForeignTry)

  const tryEnvironment = {
    ...cliEnvironment,
    PATH: pathWithoutEosa(cliEnvironment.PATH, temporaryRoot),
  }
  const tryStarted = Date.now()
  const tryResult = run(
    bin,
    ["try", "--backend", "docker", "--human"],
    tryWorkspace,
    tryEnvironment,
    600_000,
    0,
  )
  const tryText = tryResult.stdout
  const tryProgress = tryResult.stderr
  const tryWallTimeMs = Date.now() - tryStarted
  assertTryProgress(tryProgress, "docker")
  assertTryReceipt(tryText, "docker")
  const tryStored = cli(
    ["run", "show", "--run", "try-1", "--json"],
    0,
    readOnlyEnvironment,
    60_000,
    tryProject,
  )
  assertStoredTryView(tryStored.data.view, "docker")
  assertUncheckedGate(
    cli(["gate", "--run", "try-1", "--human"], 3, tryEnvironment, 60_000, tryProject),
    "docker",
  )

  const tryReplayStarted = Date.now()
  const tryReplay = cli(
    ["try", "--backend", "docker", "--json"],
    0,
    tryEnvironment,
    120_000,
    tryWorkspace,
  )
  const tryReplayWallTimeMs = Date.now() - tryReplayStarted
  assertTryJson(tryReplay, tryStored.data.view, "docker")
  const tryReport = cli(
    ["report", "--run", "try-1", "--human"],
    0,
    readOnlyEnvironment,
    60_000,
    tryProject,
  )
  assert.match(tryReport, /^### Docker container-state duration by stage$/mu)
  // 12 cases, two versions, one runner and one verifier each: no attempt of a stage is missing.
  for (const stage of ["same_batch", "held_in", "held_out"])
    assert.match(tryReport, new RegExp(`^\\| ${stage} \\| 48 \\| \\d+(?:\\.\\d+)? ms \\|$`, "mu"))
  assert.ok(
    !(await readdir(tryProject)).includes(".goppi-try.lock"),
    "a finished try releases its directory lock",
  )
  assert.ok(
    tryReplayWallTimeMs < 60_000,
    `a replayed try reuses the stored run; it took ${tryReplayWallTimeMs} ms`,
  )

  const summary = {
    schema: "goppi.preview_quickstart_smoke.v1",
    status: "passed",
    package: basename(tarball),
    package_sha256: packageSha256,
    docker_image_cached_before_pull: imageCachedBeforePull,
    node: process.version,
    platform: process.platform,
    wall_time_ms: Date.now() - started,
    run_id: view.run_id,
    classification: view.classification,
    observed_change: view.observed_change,
    paired: view.accounting.paired,
    missing: view.accounting.missing,
    try_run_id: tryStored.data.view.run_id,
    try_wall_time_ms: tryWallTimeMs,
    try_replay_wall_time_ms: tryReplayWallTimeMs,
    commands,
  }
  if (evidenceDirectory !== undefined) {
    await evidence.publish({ tarball, reportText, summary })
  }
  console.log(JSON.stringify(summary))
} finally {
  try {
    await evidence?.cleanup()
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true })
  }
}

async function projectFiles(root) {
  const files = {}
  const visit = async (directory, prefix) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const relative = join(prefix, entry.name)
      const absolute = join(directory, entry.name)
      const stats = await lstat(absolute)
      const identity = `${stats.ino}:${stats.mode}:${stats.mtimeMs}`
      if (entry.isDirectory()) {
        files[relative] = `directory:${identity}`
        await visit(absolute, relative)
      } else if (entry.isFile()) {
        const digest = createHash("sha256")
          .update(await readFile(absolute))
          .digest("hex")
        files[relative] = `${identity}:${digest}`
      } else throw new Error(`unexpected project entry: ${relative}`)
    }
  }
  await visit(root, ".")
  return files
}

function run(file, args, cwd, env, timeout, expected = 0) {
  const commandStarted = Date.now()
  const result = spawnSync(file, args, {
    cwd,
    env,
    encoding: "utf8",
    timeout,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  })
  commands.push({
    command: basename(file),
    args,
    status: result.status,
    wall_time_ms: Date.now() - commandStarted,
  })
  assert.equal(result.error, undefined, `Could not run ${file}: ${result.error?.message}`)
  assert.equal(
    result.status,
    expected,
    `${file} ${args.join(" ")} failed\n${result.stdout}\n${result.stderr}`,
  )
  return result
}

function dockerHost() {
  if (process.env.DOCKER_HOST !== undefined) {
    assert.match(
      process.env.DOCKER_HOST,
      /^unix:\/\//u,
      "preview smoke requires a local Unix Docker endpoint",
    )
    return process.env.DOCKER_HOST
  }
  const inspected = spawnSync(
    "docker",
    ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"],
    {
      encoding: "utf8",
      timeout: 30_000,
      stdio: ["ignore", "pipe", "pipe"],
    },
  )
  assert.equal(inspected.status, 0, `Could not read Docker endpoint: ${inspected.stderr}`)
  const endpoint = inspected.stdout.trim()
  assert.match(endpoint, /^unix:\/\//u, "preview smoke requires a local Unix Docker endpoint")
  return endpoint
}

function assertDocumentedCommands(quickstart, dockerGuide) {
  assert.ok(
    dockerGuide.includes(`docker pull ${image}`),
    "Packed Docker guide must pin the tested Docker image",
  )
  const commonCommands = [
    "goppi init --target harness --human",
    "goppi init example --scenario better --human",
    `goppi evalset draft --spec ${exampleRoot}/evalset-authoring.json --human`,
    `goppi evalset approve --draft ${draftAlias} --spec ${exampleRoot}/evalset-approval.json --human`,
    `goppi propose import --spec ${exampleRoot}/proposal-import.json --human`,
  ]
  const flows = [
    {
      name: "QUICKSTART",
      document: quickstart,
      commands: [
        "goppi try --human",
        "goppi --version",
        ...commonCommands,
        `goppi config plan seal --spec ${exampleRoot}/native-plan-authoring.json --for-self-improvement-gate --human`,
        "goppi cycle --plan synthetic-local-better-proposal-v1-native-plan --run preview-1 --for-self-improvement-gate --human",
        "goppi report --run preview-1 --human",
        "goppi gate --run preview-1 --human",
        "goppi run show --run preview-1 --human",
      ],
    },
    {
      name: "Docker guide",
      document: dockerGuide,
      commands: [
        ...commonCommands,
        `goppi config docker-plan seal --spec ${exampleRoot}/docker-plan-authoring.json --for-self-improvement-gate --human`,
        `goppi cycle --docker-plan ${planAlias} --run demo-1 --for-self-improvement-gate --human`,
        "goppi report --run demo-1 --human",
        "goppi measure --run demo-1 --human",
        "goppi gate --run demo-1 --human",
      ],
    },
  ]
  for (const { name, document, commands } of flows) {
    let previous = -1
    for (const command of commands) {
      const current = document.indexOf(command, previous + 1)
      assert.ok(current > previous, `Packed ${name} omits or reorders: ${command}`)
      previous = current
    }
  }
}
