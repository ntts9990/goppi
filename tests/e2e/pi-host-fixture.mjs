import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFile, mkdir, readdir, readFile, realpath, stat, writeFile } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import { releaseTarballIn } from "./release-tarball.mjs"

export async function installPackedPiConsumer(repositoryRoot, temporaryRoot) {
  await releaseTarballIn(repositoryRoot, temporaryRoot)
  const tarballs = (await readdir(temporaryRoot)).filter((name) => name.endsWith(".tgz"))
  assert.equal(tarballs.length, 1, "the release pack must produce one goppi tarball")
  const tarball = join(temporaryRoot, tarballs[0])
  const consumerRoot = join(temporaryRoot, "consumer")
  await mkdir(consumerRoot)
  await writeFile(
    join(consumerRoot, "package.json"),
    JSON.stringify({
      name: "goppi-pi-host-e2e-consumer",
      private: true,
      type: "module",
      dependencies: {
        "@ntts9990/goppi": `file:../${basename(tarball)}`,
      },
    }),
  )
  execFileSync("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund"], {
    cwd: consumerRoot,
    stdio: "pipe",
    timeout: 300_000,
  })
  return {
    consumerRoot,
    goppiBin: join(consumerRoot, "node_modules/.bin/goppi"),
    extensionPath: join(consumerRoot, "node_modules/@ntts9990/goppi/dist/extension.mjs"),
    tarball: basename(tarball),
    packageSha256: createHash("sha256")
      .update(await readFile(tarball))
      .digest("hex"),
  }
}

/**
 * Install the Pi that goppi supports into `directory`, as a user does: goppi's package has no Pi.
 * Return its package folder and its `pi` command.
 */
export async function installUserPi(repositoryRoot, directory) {
  const { devDependencies } = await readJson(join(repositoryRoot, "package.json"))
  const name = "@earendil-works/pi-coding-agent"
  await mkdir(directory, { recursive: true })
  execFileSync(
    "npm",
    [
      "install",
      "--prefix",
      directory,
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      `${name}@${devDependencies[name]}`,
    ],
    { cwd: directory, stdio: "pipe", timeout: 300_000 },
  )
  await assertInstalledPi15Closure(directory)
  return {
    piPackageRoot: join(directory, "node_modules", name),
    piExecutable: join(directory, "node_modules/.bin/pi"),
  }
}

const PI_1_5_FIRST_PARTY_PACKAGES = [
  "pi-coding-agent",
  "pi-agent-core",
  "pi-ai",
  "pi-codemode",
  "pi-mcp",
  "pi-schema",
  "pi-telemetry",
  "pi-tui",
]

async function assertInstalledPi15Closure(consumerRoot) {
  for (const name of PI_1_5_FIRST_PARTY_PACKAGES) {
    const metadataPath = join(consumerRoot, "node_modules/@earendil-works", name, "package.json")
    const metadata = JSON.parse(await readFile(metadataPath, "utf8"))
    assert.deepEqual(
      { name: metadata.name, version: metadata.version },
      { name: `@earendil-works/${name}`, version: "1.8.0" },
      `installed npm consumer must resolve ${name} at the selected Pi version`,
    )
  }
}

export async function preparePolicyProject({
  goppiBin,
  projectRoot,
  controlled = false,
  holdoutReceipt = false,
  slowCaseIds = [],
  backend = "docker",
  witnessPath,
  scenario = "policy-better",
  repeats = 1,
  casesPerSplit,
}) {
  await mkdir(projectRoot)
  const environment = cleanEnvironment()
  successfulRaw(
    invoke(goppiBin, projectRoot, environment, ["init", "--target", "harness", "--json"]),
  )
  const example = successfulRaw(
    invoke(goppiBin, projectRoot, environment, [
      "init",
      "example",
      "--scenario",
      scenario,
      "--json",
    ]),
  )
  const authoringPath = join(projectRoot, example.paths.evalset_authoring)
  const approvalPath = join(projectRoot, example.paths.evalset_approval)
  const taskRunnerPath = join(projectRoot, example.paths.task_runner)
  const authoring = JSON.parse(await readFile(authoringPath, "utf8"))
  const { assignSplit } = await import(
    pathToFileURL(join(dirname(await realpath(goppiBin)), "index.mjs")).href
  )
  if (casesPerSplit !== undefined) {
    assert.ok(
      Number.isSafeInteger(casesPerSplit) && casesPerSplit > 0,
      "fixture cases per split must be a positive safe integer",
    )
    const required = new Set(slowCaseIds)
    const selected = new Set()
    for (const split of ["explore", "confirm"]) {
      const candidates = authoring.cases.filter(
        (evalCase) => assignSplit(evalCase.case_id, authoring.split_policy) === split,
      )
      const requiredCandidates = candidates.filter((evalCase) => required.has(evalCase.case_id))
      assert.ok(
        requiredCandidates.length <= casesPerSplit,
        `fixture ${split} selection cannot retain every required case`,
      )
      for (const evalCase of [...requiredCandidates, ...candidates]) {
        if (selected.has(evalCase.case_id)) continue
        selected.add(evalCase.case_id)
        if (
          [...selected].filter((caseId) => assignSplit(caseId, authoring.split_policy) === split)
            .length === casesPerSplit
        )
          break
      }
      assert.equal(
        [...selected].filter((caseId) => assignSplit(caseId, authoring.split_policy) === split)
          .length,
        casesPerSplit,
        `fixture requires ${casesPerSplit} ${split} cases`,
      )
    }
    authoring.cases = authoring.cases.filter((evalCase) => selected.has(evalCase.case_id))
    for (const caseId of required)
      assert.ok(selected.has(caseId), `fixture must retain required case ${caseId}`)
  }
  const canaries = {
    input: `PRIVATE_PI_HOST_INPUT_${controlled ? "CANCEL" : "EVALUATE"}`,
    privateInput: `PRIVATE_PI_HOST_HELDOUT_INPUT_${controlled ? "CANCEL" : "EVALUATE"}`,
    verifier: `PRIVATE_PI_HOST_VERIFIER_${controlled ? "CANCEL" : "EVALUATE"}`,
  }
  for (const evalCase of authoring.cases) {
    evalCase.instruction = JSON.stringify({
      ...JSON.parse(evalCase.instruction),
      input_canary:
        assignSplit(evalCase.case_id, authoring.split_policy) === "confirm"
          ? canaries.privateInput
          : canaries.input,
    })
    evalCase.verifier_body = JSON.stringify({
      ...JSON.parse(evalCase.verifier_body),
      private_canary: canaries.verifier,
    })
  }
  await writeFile(authoringPath, JSON.stringify(authoring))
  if (controlled) {
    const firstExplore = authoring.cases.find(
      (evalCase) => assignSplit(evalCase.case_id, authoring.split_policy) === "explore",
    )
    assert.ok(firstExplore, "controlled fixture requires an explore case")
    const firstCaseId = JSON.parse(firstExplore.instruction).case_id
    const slow = [...new Set([firstCaseId, ...slowCaseIds])]
    const source = await readFile(taskRunnerPath, "utf8")
    const returnLine =
      '  return JSON.stringify({ schema: "goppi.synthetic_arithmetic_answer.v1", case_id: task.case_id, answer })'
    assert.ok(source.includes(returnLine), "controlled runner insertion point must remain stable")
    await writeFile(
      taskRunnerPath,
      source.replace(
        returnLine,
        `  if (${JSON.stringify(slow)}.includes(task.case_id)) {
${witnessPath === undefined ? "" : `    const {spawn}=await import('node:child_process'); const {writeFileSync,appendFileSync,renameSync}=await import('node:fs'); const descendant=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'}); writeFileSync(${JSON.stringify(`${witnessPath}.partial`)},JSON.stringify({pid:process.pid,descendant:descendant.pid})); renameSync(${JSON.stringify(`${witnessPath}.partial`)},${JSON.stringify(witnessPath)}); appendFileSync(${JSON.stringify(`${witnessPath}.invocations`)},JSON.stringify({cwd:process.cwd(),pid:process.pid})+"\\n");`}
    await new Promise((resolve) => setTimeout(resolve, ${witnessPath === undefined ? 1500 : 60000}))
  }\n${returnLine}`,
      ),
    )
  }
  if (holdoutReceipt) {
    const planPath = join(
      projectRoot,
      backend === "native"
        ? example.paths.native_plan_authoring
        : example.paths.docker_plan_authoring,
    )
    const plan = JSON.parse(await readFile(planPath, "utf8"))
    await writeFile(
      planPath,
      JSON.stringify({
        ...plan,
        schema:
          backend === "native"
            ? "goppi.local_native_cycle_plan_authoring.v2"
            : "goppi.local_docker_cycle_plan_authoring.v5",
        holdout_exposure: { mode: "local_receipt_v1" },
      }),
    )
  }

  if (repeats !== 1 || casesPerSplit !== undefined) {
    const planPath = join(
      projectRoot,
      backend === "native"
        ? example.paths.native_plan_authoring
        : example.paths.docker_plan_authoring,
    )
    const plan = JSON.parse(await readFile(planPath, "utf8"))
    if (repeats !== 1) {
      plan.repeats = repeats
      plan.measurement_policy.expected_repeats = repeats
    }
    // A reduced installed-host fixture must reach all three stages. Its information floor is
    // test-only; the unmodified example and the separate full matrix retain minimum_pairs=12.
    if (casesPerSplit !== undefined) {
      plan.measurement_policy.fixed_horizon.minimum_pairs = casesPerSplit
      plan.gate_policy.required_claims.held_in = plan.gate_policy.required_claims.held_in.filter(
        ({ claim_id: claimId }) => claimId !== "target_improvement",
      )
      assert.deepEqual(plan.gate_policy.required_claims.held_in, [
        { claim_id: "catastrophe_absence", effect: "disqualifying" },
        { claim_id: "data_completeness", effect: "validity" },
      ])
    }
    await writeFile(planPath, JSON.stringify(plan))
  }
  if (repeats !== 1 || casesPerSplit !== undefined) {
    const proposalPath = join(projectRoot, example.paths.proposal_import)
    const proposal = JSON.parse(await readFile(proposalPath, "utf8"))
    proposal.rollout_budget.max_runs =
      casesPerSplit === undefined
        ? proposal.rollout_budget.max_runs * repeats
        : authoring.cases.length * 3 * repeats
    await writeFile(proposalPath, JSON.stringify(proposal))
  }
  const approval = JSON.parse(await readFile(approvalPath, "utf8"))
  approval.reviewer_id = "pi-host-e2e-operator"
  approval.decided_at = "2026-09-11T00:00:00Z"
  approval.case_ids = authoring.cases.map((evalCase) => evalCase.case_id)
  approval.leakage_checklist = {
    no_solution_diffs: true,
    no_hidden_verifier_in_authoring: true,
    split_fixed_before_candidate_results: true,
    private_confirm_separated: true,
  }
  await writeFile(approvalPath, JSON.stringify(approval))

  const drafted = successful(
    invoke(goppiBin, projectRoot, environment, [
      "evalset",
      "draft",
      "--spec",
      example.paths.evalset_authoring,
      "--json",
    ]),
  )
  successful(
    invoke(goppiBin, projectRoot, environment, [
      "evalset",
      "approve",
      "--draft",
      drafted.data.alias,
      "--spec",
      example.paths.evalset_approval,
      "--json",
    ]),
  )
  successful(
    invoke(goppiBin, projectRoot, environment, [
      "propose",
      "import",
      "--spec",
      example.paths.proposal_import,
      "--json",
    ]),
  )
  const sealed = successfulRaw(
    invoke(goppiBin, projectRoot, environment, [
      "config",
      backend === "native" ? "plan" : "docker-plan",
      "seal",
      "--for-self-improvement-gate",
      "--spec",
      backend === "native"
        ? example.paths.native_plan_authoring
        : example.paths.docker_plan_authoring,
      "--json",
    ]),
  )
  return {
    plan: sealed.alias,
    planDigest: sealed.plan_digest,
    approvedDraft: drafted.data.alias,
    approvedDraftDigest: drafted.data.draft_digest,
    runnerImage: sealed.runner_image,
    canaries,
    caseIds: authoring.cases.map((evalCase) => evalCase.case_id),
  }
}

export async function waitForActiveDockerAttempt(
  projectRoot,
  existing = new Set(),
  timeoutMs = 45_000,
) {
  const attemptsRoot = join(projectRoot, ".goppi/docker-attempts")
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    for (const attemptId of await optionalDirectory(attemptsRoot)) {
      if (existing.has(attemptId)) continue
      try {
        const [reservation, container] = await Promise.all([
          readJson(join(attemptsRoot, attemptId, "00-reserved.json")),
          readJson(join(attemptsRoot, attemptId, "10-container-created.json")),
          stat(join(attemptsRoot, attemptId, "20-start-intended.json")),
        ])
        return { attemptId, reservation, container }
      } catch (cause) {
        if (cause?.code !== "ENOENT" && !(cause instanceof SyntaxError)) throw cause
      }
    }
    await delay(20)
  }
  throw new Error("timed out waiting for a goppi-owned Docker container")
}

export async function readAttempt(projectRoot, attemptId) {
  const root = join(projectRoot, ".goppi/docker-attempts", attemptId)
  return {
    receipt: await readJson(join(root, "receipt.json")),
    cleanup: await readJson(join(root, "50-container-cleaned.json")),
  }
}

export async function attemptIds(projectRoot) {
  return new Set(await optionalDirectory(join(projectRoot, ".goppi/docker-attempts")))
}

export async function readRunReservation(projectRoot, alias) {
  return readJson(join(projectRoot, `.goppi/runs/by-alias/${alias}.json`))
}

export async function readRunResult(projectRoot, runId) {
  return readJson(
    join(projectRoot, `.goppi/runs/${runId.slice("sha256:".length)}/local-result.json`),
  )
}

export async function pathExists(path) {
  try {
    await stat(path)
    return true
  } catch (cause) {
    if (cause?.code === "ENOENT") return false
    throw cause
  }
}

export function startSentinel(dockerExecutable, image, name) {
  execFileSync(
    dockerExecutable,
    [
      "run",
      "--detach",
      "--name",
      name,
      "--entrypoint",
      "/usr/local/bin/node",
      image,
      "-e",
      "setInterval(() => {}, 1000)",
    ],
    { stdio: "pipe", timeout: 30_000 },
  )
}

export function containerExists(dockerExecutable, container) {
  return (
    spawnSync(dockerExecutable, ["inspect", container], { stdio: "ignore", timeout: 30_000 })
      .status === 0
  )
}

export function removeContainer(dockerExecutable, container) {
  spawnSync(dockerExecutable, ["rm", "--force", container], {
    stdio: "ignore",
    timeout: 30_000,
  })
}

export async function cleanupOwnedContainers(dockerExecutable, projectRoots) {
  const ownerIds = new Set()
  for (const projectRoot of projectRoots) {
    const attemptsRoot = join(projectRoot, ".goppi/docker-attempts")
    for (const attemptId of await optionalDirectory(attemptsRoot)) {
      try {
        const reservation = await readJson(join(attemptsRoot, attemptId, "00-reserved.json"))
        if (typeof reservation.owner?.instance_id === "string") {
          ownerIds.add(reservation.owner.instance_id)
        }
      } catch (cause) {
        if (cause?.code !== "ENOENT" && !(cause instanceof SyntaxError)) throw cause
      }
    }
  }
  for (const ownerId of ownerIds) {
    const result = spawnSync(
      dockerExecutable,
      ["ps", "--all", "--quiet", "--filter", `label=dev.goppi.owner-instance=${ownerId}`],
      { encoding: "utf8", timeout: 30_000 },
    )
    if (result.status !== 0) continue
    for (const container of result.stdout.trim().split(/\s+/u).filter(Boolean)) {
      removeContainer(dockerExecutable, container)
    }
  }
}

export function dockerExecutable() {
  return Reflect.get(process.env, "GOPPI_DOCKER_EXECUTABLE") ?? "docker"
}

export function cleanEnvironment() {
  const environment = {}
  for (const name of ["HOME", "PATH", "TMPDIR", "GOPPI_DOCKER_EXECUTABLE"]) {
    const value = Reflect.get(process.env, name)
    if (value !== undefined) Reflect.set(environment, name, value)
  }
  return environment
}

export async function copyHostDriver(repositoryRoot, consumerRoot) {
  await copyFile(
    join(repositoryRoot, "tests/e2e/pi-host-sdk.mjs"),
    join(consumerRoot, "pi-host-sdk.mjs"),
  )
}

function invoke(bin, cwd, env, args) {
  const result = spawnSync(bin, args, { cwd, env, encoding: "utf8", timeout: 300_000 })
  assert.equal(result.error, undefined, `could not start ${bin}`)
  const text = result.stdout || result.stderr
  let json
  try {
    json = JSON.parse(text)
  } catch (cause) {
    throw new Error(`invalid JSON from ${bin} ${args.join(" ")}\n${text}`, { cause })
  }
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, json }
}

function successful(invocation) {
  assert.equal(
    invocation.status,
    0,
    `command failed\nstdout:\n${invocation.stdout}\nstderr:\n${invocation.stderr}`,
  )
  assert.equal(invocation.json.status, "success")
  assert.equal(invocation.json.exit_code, 0)
  return invocation.json
}

function successfulRaw(invocation) {
  assert.equal(
    invocation.status,
    0,
    `command failed\nstdout:\n${invocation.stdout}\nstderr:\n${invocation.stderr}`,
  )
  return invocation.json
}

async function optionalDirectory(path) {
  try {
    return await readdir(path)
  } catch (cause) {
    if (cause?.code === "ENOENT") return []
    throw cause
  }
}

async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"))
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}
