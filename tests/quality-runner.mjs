import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { EventEmitter, once } from "node:events"
import { globSync } from "node:fs"
import {
  access,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { productTestFiles, shardRunProblems } from "../scripts/check-vitest-shards.mjs"
import {
  localVitestReportPaths,
  prepareLocalVitestReports,
} from "../scripts/prepare-local-vitest-reports.mjs"
import {
  assertAcceptanceScope,
  assertSupportedNode,
  getAcceptanceCiStages,
  getAcceptanceStagesAfterFull,
  getGate,
  getGateIdentity,
  nativeAcceptanceScenarioGroups,
  nativeAcceptanceScenarios,
  parseArguments,
  parseNativeAcceptanceSelectors,
  runQualityGate,
  runStages,
} from "../scripts/quality.mjs"
import {
  checkQualityReceipt,
  createVerificationSnapshot,
  getQualityReceiptPath,
  writeQualityReceipt,
} from "../scripts/quality-receipt.mjs"
import { assertNoFailureTurnedGreen, workflowJobs } from "./quality/ci-workflow.mjs"
import { workflowRunners } from "./quality/workflow-runners.mjs"

const qualityScript = fileURLToPath(new URL("../scripts/quality.mjs", import.meta.url))
const nativeAcceptanceScript = fileURLToPath(
  new URL("./e2e/local-native-cycle-smoke.mjs", import.meta.url),
)

function listedStage(stage) {
  return `${stage.command} ${stage.args.join(" ")} (${stage.timeoutMs / 60_000} min)`
}

function git(root, args) {
  const result = spawnSync("git", args, {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(root, "isolated-global.gitconfig"),
    },
  })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.trim()
}

async function qualityReceiptFixture() {
  const root = await mkdtemp(join(tmpdir(), "goppi-quality-receipt-"))
  git(root, ["init", "-q"])
  await mkdir(join(root, "node_modules", ".pnpm"), { recursive: true })
  await writeFile(join(root, "node_modules", ".modules.yaml"), "layoutVersion: 5\n")
  await writeFile(join(root, "node_modules", ".pnpm", "lock.yaml"), "lockfileVersion: 9\n")
  await writeFile(join(root, ".gitignore"), "node_modules/\nignored-output\n")
  await writeFile(join(root, "tracked.txt"), "tracked\n")
  await writeFile(join(root, "executable.sh"), "#!/bin/sh\n")
  await chmod(join(root, "executable.sh"), 0o755)
  await symlink("tracked.txt", join(root, "tracked-link"))
  git(root, ["add", ".gitignore", "tracked.txt", "executable.sh", "tracked-link"])
  return root
}

test("verification snapshots cover tracked, nonignored untracked, modes, symlinks, environment, dependencies, and gate identity", async () => {
  const root = await qualityReceiptFixture()
  const toolBin = await mkdtemp(join(tmpdir(), "goppi-quality-tools-"))
  const baseEnvironment = { ...process.env, GOPPI_TEST_RECEIPT_SCOPE: "one" }
  const snapshot = () =>
    createVerificationSnapshot({ root, gateIdentity: "full-v1", environment: baseEnvironment })
  try {
    const original = await snapshot()
    git(root, ["config", "user.name", "Quality Receipt Test"])
    git(root, ["config", "user.email", "quality-receipt@example.invalid"])
    git(root, ["commit", "-qm", "fixture"])
    assert.equal((await snapshot()).digest, original.digest)
    await writeFile(join(root, "ignored-output"), "generated\n")
    assert.equal((await snapshot()).digest, original.digest)
    await rm(join(root, "ignored-output"))
    const mutations = [
      async (fixture) => writeFile(join(fixture, "tracked.txt"), "changed\n"),
      async (fixture) => rm(join(fixture, "tracked.txt")),
      async (fixture) => chmod(join(fixture, "executable.sh"), 0o644),
      async (fixture) => {
        await rm(join(fixture, "tracked-link"))
        await symlink("executable.sh", join(fixture, "tracked-link"))
      },
      async (fixture) => writeFile(join(fixture, "untracked\nname.txt"), "untracked\n"),
      async (fixture) =>
        writeFile(join(fixture, "node_modules", ".modules.yaml"), "layoutVersion: 6\n"),
    ]
    for (const mutate of mutations) {
      const isolated = await qualityReceiptFixture()
      try {
        const before = await createVerificationSnapshot({
          root: isolated,
          gateIdentity: "full-v1",
          environment: baseEnvironment,
        })
        await mutate(isolated)
        const after = await createVerificationSnapshot({
          root: isolated,
          gateIdentity: "full-v1",
          environment: baseEnvironment,
        })
        assert.notEqual(after.digest, before.digest)
      } finally {
        await rm(isolated, { recursive: true, force: true })
      }
    }

    await writeFile(join(root, "untracked\nname.txt"), "untracked\n")
    assert.notEqual((await snapshot()).digest, original.digest)
    await rm(join(root, "untracked\nname.txt"))
    assert.notEqual(
      (
        await createVerificationSnapshot({
          root,
          gateIdentity: "full-v2",
          environment: baseEnvironment,
        })
      ).digest,
      original.digest,
    )
    assert.notEqual(
      (
        await createVerificationSnapshot({
          root,
          gateIdentity: "full-v1",
          environment: { ...baseEnvironment, GOPPI_TEST_RECEIPT_SCOPE: "two" },
        })
      ).digest,
      original.digest,
    )
    await writeFile(join(root, "node_modules", ".modules.yaml"), "layoutVersion: 6\n")
    assert.notEqual((await snapshot()).digest, original.digest)

    await writeFile(join(toolBin, "pnpm"), "#!/bin/sh\nprintf '%s\\n' '9.15.9'\n")
    await chmod(join(toolBin, "pnpm"), 0o755)
    const toolEnvironment = {
      ...baseEnvironment,
      PATH: `${toolBin}:${process.env.PATH}`,
    }
    const beforeToolChange = await createVerificationSnapshot({
      root,
      gateIdentity: "full-v1",
      environment: toolEnvironment,
    })
    await writeFile(join(toolBin, "pnpm"), "#!/bin/sh\nprintf '%s\\n' '9.99.0'\n")
    const afterToolChange = await createVerificationSnapshot({
      root,
      gateIdentity: "full-v1",
      environment: toolEnvironment,
    })
    assert.notEqual(afterToolChange.digest, beforeToolChange.digest)
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(toolBin, { recursive: true, force: true })
  }
})

test("a commit of an already verified deletion and addition keeps the receipt reusable", async () => {
  const root = await qualityReceiptFixture()
  const gateIdentity = "a".repeat(64)
  const snapshot = () => createVerificationSnapshot({ root, gateIdentity })
  try {
    git(root, ["config", "user.name", "Quality Receipt Test"])
    git(root, ["config", "user.email", "quality-receipt@example.invalid"])
    git(root, ["commit", "-qm", "fixture"])
    const original = await snapshot()
    await rm(join(root, "tracked.txt"))
    await writeFile(join(root, "replacement.txt"), "replacement\n")
    const verified = await snapshot()
    assert.notEqual(verified.digest, original.digest)
    await writeQualityReceipt({ root, completedGate: "full", snapshot: verified })

    git(root, ["add", "-A"])
    git(root, ["commit", "-qm", "verified working tree"])
    assert.equal((await snapshot()).digest, verified.digest)
    assert.equal(
      (await checkQualityReceipt({ root, requiredGate: "full", gateIdentity })).reusable,
      true,
    )

    await writeFile(join(root, "replacement.txt"), "changed\n")
    assert.equal(
      (await checkQualityReceipt({ root, requiredGate: "full", gateIdentity })).reusable,
      false,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("quality receipts are worktree-local, atomic mode 0600, and fail closed", async () => {
  const root = await qualityReceiptFixture()
  const linked = `${root}-linked`
  const fullIdentity = "a".repeat(64)
  const acceptanceIdentity = "c".repeat(64)
  try {
    const snapshot = await createVerificationSnapshot({
      root,
      gateIdentity: fullIdentity,
      environment: process.env,
    })
    await writeQualityReceipt({
      root,
      completedGate: "acceptance",
      completedGateIdentity: acceptanceIdentity,
      snapshot,
    })
    const receiptPath = getQualityReceiptPath(root)
    assert.equal((await lstat(receiptPath)).mode & 0o777, 0o600)
    assert.equal(
      (
        await checkQualityReceipt({
          root,
          requiredGate: "full",
          gateIdentity: fullIdentity,
          completedGateIdentities: { full: fullIdentity, acceptance: acceptanceIdentity },
        })
      ).reusable,
      true,
    )
    assert.equal(
      (
        await checkQualityReceipt({
          root,
          requiredGate: "full",
          gateIdentity: "b".repeat(64),
          completedGateIdentities: {
            full: "b".repeat(64),
            acceptance: acceptanceIdentity,
          },
        })
      ).reusable,
      false,
    )
    await chmod(receiptPath, 0o644)
    assert.equal(
      (
        await checkQualityReceipt({
          root,
          requiredGate: "full",
          gateIdentity: fullIdentity,
          completedGateIdentities: { full: fullIdentity, acceptance: acceptanceIdentity },
        })
      ).reusable,
      false,
    )
    await chmod(receiptPath, 0o600)
    const inconsistent = JSON.parse(await readFile(receiptPath, "utf8"))
    inconsistent.extra = true
    await writeFile(receiptPath, `${JSON.stringify(inconsistent)}\n`, { mode: 0o600 })
    assert.equal(
      (
        await checkQualityReceipt({
          root,
          requiredGate: "full",
          gateIdentity: fullIdentity,
          completedGateIdentities: { full: fullIdentity, acceptance: acceptanceIdentity },
        })
      ).reusable,
      false,
    )
    delete inconsistent.extra
    inconsistent.satisfies = ["full"]
    await writeFile(receiptPath, `${JSON.stringify(inconsistent)}\n`, { mode: 0o600 })
    assert.equal(
      (
        await checkQualityReceipt({
          root,
          requiredGate: "full",
          gateIdentity: fullIdentity,
          completedGateIdentities: { full: fullIdentity, acceptance: acceptanceIdentity },
        })
      ).reusable,
      false,
    )
    await writeFile(receiptPath, "not-json\n", { mode: 0o600 })
    assert.equal(
      (
        await checkQualityReceipt({
          root,
          requiredGate: "full",
          gateIdentity: fullIdentity,
          completedGateIdentities: { full: fullIdentity, acceptance: acceptanceIdentity },
        })
      ).reusable,
      false,
    )

    git(root, ["config", "user.name", "Quality Receipt Test"])
    git(root, ["config", "user.email", "quality-receipt@example.invalid"])
    git(root, ["commit", "-qm", "fixture"])
    git(root, ["worktree", "add", "-q", "-b", "linked", linked])
    assert.notEqual(getQualityReceiptPath(linked), receiptPath)
    await assert.rejects(access(getQualityReceiptPath(linked)), { code: "ENOENT" })
  } finally {
    if (
      await access(linked)
        .then(() => true)
        .catch(() => false)
    )
      git(root, ["worktree", "remove", "--force", linked])
    await rm(root, { recursive: true, force: true })
    await rm(linked, { recursive: true, force: true })
  }
})

test("only unchanged successful full and acceptance gates leave reusable receipts", async () => {
  const root = await qualityReceiptFixture()
  const receiptPath = getQualityReceiptPath(root)
  const fullIdentity = getGateIdentity("full")
  const writeExistingReceipt = async () => {
    const snapshot = await createVerificationSnapshot({
      root,
      gateIdentity: fullIdentity,
      environment: process.env,
    })
    await writeQualityReceipt({ root, completedGate: "full", snapshot })
  }
  try {
    await writeExistingReceipt()
    await assert.rejects(
      runQualityGate("full", [], {
        root,
        run: async () => {
          throw new Error("stage failed")
        },
      }),
      /stage failed/,
    )
    await assert.rejects(access(receiptPath), { code: "ENOENT" })

    await writeExistingReceipt()
    await assert.rejects(
      runQualityGate("full", [], {
        root,
        run: async () => writeFile(join(root, "tracked.txt"), "changed while running\n"),
      }),
      /source or environment changed while it ran/,
    )
    await assert.rejects(access(receiptPath), { code: "ENOENT" })
    await writeFile(join(root, "tracked.txt"), "tracked\n")

    await writeExistingReceipt()
    await assert.rejects(
      runQualityGate("full", [], {
        root,
        run: async () => {
          await rm(join(root, "tracked.txt"))
          await writeFile(join(root, "replacement.txt"), "replacement\n")
        },
      }),
      /source or environment changed while it ran/,
    )
    await assert.rejects(access(receiptPath), { code: "ENOENT" })
    await rm(join(root, "replacement.txt"))
    await writeFile(join(root, "tracked.txt"), "tracked\n")

    await runQualityGate("acceptance", [], { root, run: async () => {} })
    assert.equal(
      (
        await checkQualityReceipt({
          root,
          requiredGate: "full",
          gateIdentity: fullIdentity,
          completedGateIdentities: {
            full: fullIdentity,
            acceptance: getGateIdentity("acceptance"),
          },
        })
      ).reusable,
      true,
    )

    const beforeQuick = await readFile(receiptPath, "utf8")
    await runQualityGate("quick", [], { root, run: async () => {} })
    assert.equal(await readFile(receiptPath, "utf8"), beforeQuick)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("explicit acceptance reuse runs only the suffix for an exact full receipt", async () => {
  const root = await qualityReceiptFixture()
  const fullIdentity = getGateIdentity("full")
  const stages = getGate("acceptance")
  try {
    const snapshot = await createVerificationSnapshot({ root, gateIdentity: fullIdentity })
    await writeQualityReceipt({ root, completedGate: "full", snapshot })
    const calls = []
    await runQualityGate("acceptance", stages, {
      root,
      reuseFull: true,
      run: async (selected) => calls.push(selected.map((stage) => stage.label)),
    })
    assert.deepEqual(calls, [stages.slice(getGate("full").length).map((stage) => stage.label)])
    assert.equal(
      (
        await checkQualityReceipt({
          root,
          requiredGate: "acceptance",
          gateIdentity: fullIdentity,
          completedGateIdentities: {
            full: fullIdentity,
            acceptance: getGateIdentity("acceptance"),
          },
        })
      ).reusable,
      true,
    )
    const acceptanceReceiptCalls = []
    await runQualityGate("acceptance", stages, {
      root,
      reuseFull: true,
      run: async (selected) => acceptanceReceiptCalls.push(selected.map((stage) => stage.label)),
    })
    assert.deepEqual(acceptanceReceiptCalls, [
      stages.slice(getGate("full").length).map((stage) => stage.label),
    ])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("acceptance reuse falls back to every stage when the full receipt is stale", async () => {
  const root = await qualityReceiptFixture()
  const stages = getGate("acceptance")
  try {
    const snapshot = await createVerificationSnapshot({
      root,
      gateIdentity: getGateIdentity("full"),
    })
    await writeQualityReceipt({ root, completedGate: "full", snapshot })
    await writeFile(join(root, "tracked.txt"), "changed after full verification\n")
    const calls = []
    await runQualityGate("acceptance", stages, {
      root,
      reuseFull: true,
      run: async (selected) => calls.push(selected.map((stage) => stage.label)),
    })
    assert.deepEqual(calls, [stages.map((stage) => stage.label)])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("a failing reused acceptance suffix destroys the old full receipt", async () => {
  const root = await qualityReceiptFixture()
  const receiptPath = getQualityReceiptPath(root)
  try {
    const snapshot = await createVerificationSnapshot({
      root,
      gateIdentity: getGateIdentity("full"),
    })
    await writeQualityReceipt({ root, completedGate: "full", snapshot })
    await assert.rejects(
      runQualityGate("acceptance", getGate("acceptance"), {
        root,
        reuseFull: true,
        run: async () => {
          throw new Error("suffix failed")
        },
      }),
      /suffix failed/,
    )
    await assert.rejects(access(receiptPath), { code: "ENOENT" })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("reused acceptance refuses a source change during its suffix", async () => {
  const root = await qualityReceiptFixture()
  const receiptPath = getQualityReceiptPath(root)
  try {
    const snapshot = await createVerificationSnapshot({
      root,
      gateIdentity: getGateIdentity("full"),
    })
    await writeQualityReceipt({ root, completedGate: "full", snapshot })
    await assert.rejects(
      runQualityGate("acceptance", getGate("acceptance"), {
        root,
        reuseFull: true,
        run: async (selected) => {
          assert.equal(selected[0]?.label, "test:native")
          await writeFile(join(root, "tracked.txt"), "changed during acceptance\n")
        },
      }),
      /source or environment changed while it ran/,
    )
    await assert.rejects(access(receiptPath), { code: "ENOENT" })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("ordinary acceptance always runs its complete gate even with a full receipt", async () => {
  const root = await qualityReceiptFixture()
  const stages = getGate("acceptance")
  try {
    const snapshot = await createVerificationSnapshot({
      root,
      gateIdentity: getGateIdentity("full"),
    })
    await writeQualityReceipt({ root, completedGate: "full", snapshot })
    const calls = []
    await runQualityGate("acceptance", stages, {
      root,
      run: async (selected) => calls.push(selected.map((stage) => stage.label)),
    })
    assert.deepEqual(calls, [stages.map((stage) => stage.label)])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("acceptance reuse falls back to every stage without a receipt", async () => {
  const root = await qualityReceiptFixture()
  const stages = getGate("acceptance")
  try {
    const calls = []
    await runQualityGate("acceptance", stages, {
      root,
      reuseFull: true,
      run: async (selected) => calls.push(selected.map((stage) => stage.label)),
    })
    assert.deepEqual(calls, [stages.map((stage) => stage.label)])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("acceptance reuse rejects a caller-supplied partial gate before consuming a receipt", async () => {
  const root = await qualityReceiptFixture()
  const receiptPath = getQualityReceiptPath(root)
  try {
    const snapshot = await createVerificationSnapshot({
      root,
      gateIdentity: getGateIdentity("full"),
    })
    await writeQualityReceipt({ root, completedGate: "full", snapshot })
    await assert.rejects(
      runQualityGate("acceptance", getGate("acceptance").slice(2), {
        root,
        reuseFull: true,
        run: async () => assert.fail("partial gate must not run"),
      }),
      /complete canonical acceptance gate/,
    )
    await access(receiptPath)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("manual CI offers the quick, full and acceptance profiles", async () => {
  const workflow = await readFile(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8")
  const profile = /^ {6}profile:\n(?: {8}.*\n)*? {8}options: \[(.*)\]$/m.exec(workflow)
  assert.deepEqual(profile?.[1].split(", "), ["quick", "full", "acceptance"])
})

test("no CI job or step turns a failed or skipped check into a green run", async () => {
  const workflow = await readFile(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8")
  assertNoFailureTurnedGreen(workflow)
})

test("GitHub-hosted CI jobs run on one pinned Linux image or one pinned macOS image", async () => {
  const workflow = await readFile(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8")
  // A new image changes test results and measured times, so moving to one changes every job on
  // that OS together, plus a new measurement (docs/LOCAL_CI.md). The development workflow runs its
  // Linux check jobs on a self-hosted runner and its macOS check in a manual workflow of its own
  // (covered by development CI tests); the public snapshot build refuses a self-hosted
  // runner in the public one.
  // One form of expression is allowed: a pull request that a repository variable moves from the
  // self-hosted runner to a hosted image. It counts as that image; any other one fails as itself.
  const hosted = [...workflowRunners(workflow).values()]
    .map(
      (runner) =>
        /^\$\{\{ github\.event_name == 'pull_request' && vars\.\w+ == 'github' && '([\w.-]+)' \|\| fromJSON\('\["self-hosted", [^']*\]'\) \}\}$/.exec(
          runner,
        )?.[1] ?? runner,
    )
    .filter((runner) => !runner?.startsWith("[self-hosted,"))
  for (const runner of hosted) assert.ok(["macos-26", "ubuntu-26.04"].includes(runner), runner)
})

test("the macOS CI job selects its tests through a package script", async () => {
  const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"))
  const directory = new URL("../.github/workflows/", import.meta.url)
  const workflows = await Promise.all(
    (await readdir(directory))
      .filter((name) => name.endsWith(".yml"))
      .map((name) => readFile(new URL(name, directory), "utf8")),
  )
  // The public CI workflow has the job; the development repository keeps it in a manual workflow.
  const macos = workflows.flatMap((workflow) => workflowJobs(workflow).get("runtime-macos") ?? [])
  assert.equal(macos.length, 1)
  assert.match(macos[0], /^\s+run: pnpm run test:native:runtime$/m)
  assert.match(manifest.scripts["test:native:runtime"], /^vitest run /)
  // Package scripts own the test selections; the workflows only name them.
  for (const workflow of workflows) assert.doesNotMatch(workflow, /vitest run/)
})

test("every Docker CI job prepares its host with one local action", async () => {
  const workflow = await readFile(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8")
  const docker = [...workflowJobs(workflow).values()].filter((job) => job.includes("inputs.docker"))
  assert.equal(docker.length, 3)
  for (const job of docker) {
    assert.match(job, /^\s+uses: \.\/\.github\/actions\/docker-host-setup$/m)
  }
  assert.doesNotMatch(workflow, /docker\/setup-docker-action|docker pull/)
  await access(new URL("../.github/actions/docker-host-setup/action.yml", import.meta.url))
})

test("manual packaged Docker CI runs every default scenario in its own job", async () => {
  const [workflow, smoke] = await Promise.all([
    readFile(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"),
    readFile(new URL("./e2e/local-docker-cycle-smoke.mjs", import.meta.url), "utf8"),
  ])
  const defaults = /configured === undefined\s+\? \[([^\]]+)\]/su.exec(smoke)
  assert.ok(defaults, "the packaged Docker smoke declares its default scenarios")
  const expected = [...defaults[1].matchAll(/"([^"]+)"/gu)].map((match) => match[1])
  assert.deepEqual(expected, ["better", "worse", "unchanged", "incomplete", "holdout-receipt"])

  const job = workflowJobs(workflow).get("docker-e2e")
  const matrix = /^ {8}scenario: \[([^\]]+)\]$/m.exec(job)
  assert.ok(matrix, "the packaged Docker job uses a scenario matrix")
  const selected = matrix[1].split(",").map((scenario) => scenario.trim())
  assert.deepEqual(selected, expected)
  assert.equal(new Set(selected).size, expected.length)
  assert.match(
    job,
    /^ {4}name: Docker packaged evaluation \/ Node \d+ \/ Linux \(\$\{\{ matrix\.scenario \}\}\)$/m,
  )
  assert.match(job, /^ {6}fail-fast: false$/m)
  assert.match(job, /^ {4}timeout-minutes: 22$/m)
  assert.match(job, /^ {4}if: github\.event_name == 'workflow_dispatch' && inputs\.docker$/m)
  assert.match(job, /^ {10}GOPPI_ACCEPTANCE_SCENARIOS: \$\{\{ matrix\.scenario \}\}$/m)
  assert.match(job, /^ {8}run: pnpm run test:e2e:docker$/m)
})

test("manual Docker CI builds the selected packaged Pi runtime", async () => {
  const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"))
  const version = manifest.devDependencies["@earendil-works/pi-coding-agent"]
  const context = `docker/pi-${version}`
  const workflow = await readFile(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8")
  const builds = [
    ...workflow.matchAll(/^[ \t]*run:[ \t]*bash (docker\/pi-[^/\s]+\/build-and-inspect\.sh)/gm),
  ]
  // The integration shards and the installed task path each need the Pi runtime in their own job.
  assert.deepEqual(
    builds.map((match) => match[1]),
    [`${context}/build-and-inspect.sh`, `${context}/build-and-inspect.sh`],
  )
  assert.ok(
    manifest.files.includes(context),
    "the CI runtime must also be available in the package",
  )
  await access(new URL(`../${context}/build-and-inspect.sh`, import.meta.url))
})

test("manual Docker CI runs the installed task path up to the claim in its own job", async () => {
  const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"))
  const workflow = await readFile(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8")
  const job = workflowJobs(workflow).get("docker-task-run")
  assert.ok(job, "the installed task path has its own manual Docker job")
  assert.equal(
    manifest.scripts["test:e2e:task-run:docker"],
    "GOPPI_DOCKER_TESTS=1 node tests/e2e/task-world-live-install-docker.mjs",
  )
  assert.match(job, /^ {4}timeout-minutes: 5$/m)
  assert.match(job, /^ {4}if: github\.event_name == 'workflow_dispatch' && inputs\.docker$/m)
  assert.match(job, /^ {8}run: bash docker\/pi-[^/\s]+\/build-and-inspect\.sh$/m)
  assert.match(job, /^ {8}run: pnpm run test:e2e:task-run:docker$/m)
  // It refuses before the claim: neither the job nor the workflow-wide settings above every job may
  // hand it a credential or name the secrets context at all, in any expression form or case.
  const header = workflow.slice(0, workflow.search(/^jobs:$/m))
  for (const scope of [job, header])
    assert.doesNotMatch(scope, /EXAMPLE_PROVIDER_API_KEY|EXAMPLE_PROVIDER_API_KEY|\bsecrets\b/i)
})

test("manual Docker integration CI runs every integration file in one of five bounded shards", async () => {
  const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"))
  const workflow = await readFile(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8")
  const job = workflowJobs(workflow).get("docker-integration")

  assert.equal(
    manifest.scripts["test:docker"],
    "pnpm run build && GOPPI_DOCKER_TESTS=1 vitest run tests/integration --maxWorkers=1",
  )
  assert.match(
    job,
    /^ {4}name: Docker integration \/ Node \d+ \/ Linux \(\$\{\{ matrix\.shard \}\}\/\$\{\{ strategy\.job-total \}\}\)$/m,
  )
  assert.match(job, /^ {4}timeout-minutes: 35$/m)
  assert.match(job, /^ {4}if: github\.event_name == 'workflow_dispatch' && inputs\.docker$/m)
  assert.match(job, /^ {6}fail-fast: false$/m)
  assert.match(job, /^ {8}shard: \[1, 2, 3, 4, 5\]$/m)
  assert.match(
    job,
    /^ {8}run: pnpm run test:docker --shard=\$\{\{ matrix\.shard \}\}\/\$\{\{ strategy\.job-total \}\} --reporter=default --reporter=json --outputFile\.json=\.vitest-durations\/docker-\$\{\{ matrix\.shard \}\}-\$\{\{ strategy\.job-total \}\}\.json$/m,
  )
})

test("CI stages run every acceptance stage after full, test:e2e:native once per scenario", () => {
  const ciStages = getAcceptanceCiStages()
  const stagesAfterFull = getAcceptanceStagesAfterFull()
  const sameScript = (left, right) => JSON.stringify(left.args) === JSON.stringify(right.args)
  assert.ok(
    ciStages.every((ciStage) => stagesAfterFull.some((stage) => sameScript(ciStage, stage))),
  )
  assert.equal(new Set(ciStages.map((ciStage) => ciStage.label)).size, ciStages.length)
  for (const stage of stagesAfterFull) {
    const parts = ciStages.filter((ciStage) => sameScript(ciStage, stage))
    for (const part of parts) {
      assert.equal(part.command, stage.command)
      assert.equal(part.timeoutMs, stage.timeoutMs)
    }
    // Only the scenario selector narrows a part, so the parts together keep the default repeats.
    assert.deepEqual(
      parts.map((part) => part.environment),
      stage.label === "test:e2e:native"
        ? nativeAcceptanceScenarios.map((scenario) => ({ GOPPI_ACCEPTANCE_SCENARIOS: scenario }))
        : [undefined],
    )
  }
})

test("one CI stage runs alone under its stage limit and leaves receipts alone", async () => {
  const ciStages = getAcceptanceCiStages()
  const bin = await mkdtemp(join(tmpdir(), "goppi-quality-stage-"))
  const calls = join(bin, "calls")
  const gitCalls = join(bin, "git-calls")
  // The Git stand-in names this directory as the Git directory, so the receipt kept there is the
  // one a receipt write or removal would reach; it also logs every call.
  const receipt = join(bin, basename(getQualityReceiptPath()))
  try {
    await writeFile(
      join(bin, "pnpm"),
      `#!/bin/sh\nprintf '%s %s\\n' "$*" "\${GOPPI_ACCEPTANCE_SCENARIOS-unset}" >> ${JSON.stringify(calls)}\n`,
    )
    await writeFile(
      join(bin, "git"),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(gitCalls)}\nprintf '%s\\n' ${JSON.stringify(bin)}\n`,
    )
    await chmod(join(bin, "pnpm"), 0o755)
    await chmod(join(bin, "git"), 0o755)
    await writeFile(receipt, "an earlier full receipt\n")
    const selected = [
      ciStages.find((ciStage) => ciStage.environment === undefined),
      ciStages.find((ciStage) => ciStage.environment !== undefined),
    ]
    for (const stage of selected) {
      const result = spawnSync(
        process.execPath,
        [qualityScript, "acceptance", `--ci-stage=${stage.label}`],
        {
          env: { PATH: bin },
          encoding: "utf8",
          timeout: 10_000,
        },
      )
      assert.equal(result.status, 0, result.stderr)
      assert.match(
        result.stdout,
        new RegExp(
          `^→ ${stage.label} \\(${stage.timeoutMs / 60_000} min limit\\)\\n✓ ${stage.label} \\(`,
        ),
      )
    }
    assert.deepEqual(
      (await readFile(calls, "utf8")).trim().split("\n"),
      selected.map(
        (stage) =>
          `${stage.args.join(" ")} ${stage.environment?.GOPPI_ACCEPTANCE_SCENARIOS ?? "unset"}`,
      ),
    )
    assert.equal(await readFile(receipt, "utf8"), "an earlier full receipt\n")
    await assert.rejects(
      access(gitCalls),
      { code: "ENOENT" },
      "a CI stage never looks up a receipt",
    )
  } finally {
    await rm(bin, { recursive: true, force: true })
  }
})

test("product test files are the files test:vitest runs", async () => {
  // Vitest resolves the include of vitest.config.ts and the excludes of test:vitest in a child
  // process, since resolving a config writes process.env; Node then globs the files on disk.
  // Vitest 4.1.11 returns the resolved config as vitestConfig. Recheck when upgrading Vitest.
  const root = fileURLToPath(new URL("..", import.meta.url))
  const { scripts } = JSON.parse(await readFile(join(root, "package.json"), "utf8"))
  const resolveGlobs = [
    'const { parseCLI, resolveConfig } = await import("vitest/node")',
    "const { vitestConfig } = await resolveConfig(parseCLI(process.argv[1]).options)",
    "process.stdout.write(JSON.stringify([vitestConfig.include, vitestConfig.exclude]))",
  ].join("\n")
  const [include, exclude] = JSON.parse(
    execFileSync(
      process.execPath,
      ["--input-type=module", "--eval", resolveGlobs, scripts["test:vitest"]],
      { cwd: root, encoding: "utf8" },
    ),
  )
  // Pinned so that test:vitest cannot narrow the suite: every test file but these two directories.
  assert.deepEqual([...exclude].sort(), ["tests/course/**", "tests/integration/**"])
  const files = productTestFiles()
  assert.deepEqual(files, globSync(include, { cwd: root, exclude }).sort())
  // A narrowed include drops test files that this wider glob still finds.
  const wide = globSync("tests/**/*.{test,spec}.*", { cwd: root, exclude })
  assert.deepEqual(
    wide.filter((file) => !files.includes(file)),
    [],
  )
})

test("a merged shard run covers every product test file exactly once", () => {
  const expected = ["tests/a.test.ts", "tests/b.test.ts", "tests/c.test.ts"]
  const complete = {
    expected,
    reported: [...expected],
    reports: ["blob-1-2.json", "blob-2-2.json"],
  }
  assert.deepEqual(shardRunProblems(complete), [])
  // Without a shard's report the merged run lacks its files too; they are not listed as not run.
  const advice =
    "a missing report may have expired or may not have been uploaded; in CI, re-run all jobs, not only the failed jobs"
  assert.deepEqual(
    shardRunProblems({ expected, reported: ["tests/b.test.ts"], reports: ["blob-2-3.json"] }),
    ["missing shard 1/3", "missing shard 3/3", advice],
  )
  // What is wrong with the reports that did arrive still shows.
  assert.deepEqual(
    shardRunProblems({ expected, reported: [], reports: ["blob-1-2.json", "blob-3-2.json", "x"] }),
    ["not a shard report: x", "shard 3/2 out of range", "missing shard 2/2", advice],
  )
  assert.deepEqual(shardRunProblems({ ...complete, reported: expected.slice(0, 2) }), [
    "not run: tests/c.test.ts",
  ])
  assert.deepEqual(shardRunProblems({ ...complete, reported: [...expected, "tests/b.test.ts"] }), [
    "ran 2 times: tests/b.test.ts",
  ])
  assert.deepEqual(
    shardRunProblems({ ...complete, reported: [...expected, "tests/integration/x.test.ts"] }),
    ["not a product test file: tests/integration/x.test.ts"],
  )
  assert.deepEqual(shardRunProblems({ ...complete, reports: ["blob-1-2.json", "blob-2-3.json"] }), [
    "shard reports disagree on N: 2, 3",
  ])
  assert.deepEqual(
    shardRunProblems({ ...complete, reports: [...complete.reports, "blob-3-2.json"] }),
    ["shard 3/2 out of range"],
  )
  assert.deepEqual(shardRunProblems({ ...complete, reports: [...complete.reports, "notes.txt"] }), [
    "not a shard report: notes.txt",
  ])
  assert.deepEqual(shardRunProblems({ ...complete, reports: [] }), ["no shard reports", advice])
  assert.deepEqual(shardRunProblems({ ...complete, reported: [] }), [
    "the merged report lists no test files, as when the merge runs from another checkout path than the shards",
  ])
})

test("the shard checker dynamically rejects missing reports, missing files and duplicate files", async () => {
  const root = fileURLToPath(new URL("..", import.meta.url))
  const fixture = await mkdtemp(join(tmpdir(), "goppi-shard-check-"))
  const reports = join(fixture, "reports")
  const merged = join(fixture, "merged.json")
  const expected = productTestFiles(root)
  const writeMerged = (files) =>
    writeFile(
      merged,
      `${JSON.stringify({ testResults: files.map((file) => ({ name: join(root, file) })) })}\n`,
    )
  const check = () =>
    spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL("../scripts/check-vitest-shards.mjs", import.meta.url)),
        reports,
        merged,
      ],
      { cwd: root, encoding: "utf8" },
    )
  const advice = /^goppi: a missing report may have expired .* re-run all jobs/mu
  try {
    // When every report expired, the download leaves no directory and the merge writes no report.
    const none = check()
    assert.equal(none.status, 1)
    assert.match(none.stderr, /^goppi: no shard reports$/mu)
    assert.match(none.stderr, advice)

    await mkdir(reports)
    await writeFile(join(reports, "blob-1-2.json"), "{}\n")
    await writeMerged(expected.slice(1))
    const missing = check()
    assert.equal(missing.status, 1)
    assert.match(missing.stderr, /^goppi: missing shard 2\/2$/mu)
    assert.match(missing.stderr, advice)
    assert.doesNotMatch(missing.stderr, /not run/u)

    await writeFile(join(reports, "blob-3-2.json"), "{}\n")
    await writeFile(join(reports, "notes.txt"), "")
    const mixed = check()
    assert.equal(mixed.status, 1)
    assert.match(mixed.stderr, /^goppi: missing shard 2\/2$/mu)
    assert.match(mixed.stderr, /^goppi: not a shard report: notes\.txt$/mu)
    assert.match(mixed.stderr, /^goppi: shard 3\/2 out of range$/mu)
    await rm(join(reports, "blob-3-2.json"))
    await rm(join(reports, "notes.txt"))

    await writeFile(join(reports, "blob-2-2.json"), "{}\n")
    const notRun = check()
    assert.equal(notRun.status, 1)
    assert.equal(notRun.stderr, `goppi: not run: ${expected[0]}\n`)

    await writeMerged([...expected, expected[0]])
    const duplicate = check()
    assert.equal(duplicate.status, 1)
    assert.match(duplicate.stderr, /ran 2 times:/u)
  } finally {
    await rm(fixture, { recursive: true, force: true })
  }
})

test("local shard report preparation clears only its stale reports and refuses symlink ancestors", async () => {
  const root = await mkdtemp(join(tmpdir(), "goppi-local-shard-reports-"))
  const outside = await mkdtemp(join(tmpdir(), "goppi-local-shard-outside-"))
  try {
    const paths = localVitestReportPaths(root)
    await mkdir(paths.blobs, { recursive: true })
    await mkdir(paths.timingDirectory, { recursive: true })
    await writeFile(join(paths.blobs, "blob-1-6.json"), "stale\n")
    await writeFile(paths.merged, "stale\n").catch(async () => {
      await mkdir(join(paths.root, "merged"), { recursive: true })
      await writeFile(paths.merged, "stale\n")
    })
    await writeFile(paths.timing, "stale\n")
    await writeFile(join(root, "qa-evidence", "keep.txt"), "keep\n")
    await prepareLocalVitestReports(root)
    assert.deepEqual(await readdir(paths.blobs), [])
    assert.deepEqual(await readdir(paths.mergedDirectory), [])
    await assert.rejects(access(paths.timing), { code: "ENOENT" })
    assert.equal(await readFile(join(root, "qa-evidence", "keep.txt"), "utf8"), "keep\n")

    await rm(join(root, "qa-evidence"), { recursive: true })
    await symlink(outside, join(root, "qa-evidence"))
    await writeFile(join(outside, "sentinel"), "outside\n")
    await assert.rejects(prepareLocalVitestReports(root), /symbolic link/u)
    assert.equal(await readFile(join(outside, "sentinel"), "utf8"), "outside\n")

    await rm(paths.evidence, { recursive: true, force: true })
    await mkdir(paths.evidence)
    await symlink(outside, paths.root)
    await assert.rejects(prepareLocalVitestReports(root), /symbolic link/u)
    assert.equal(await readFile(join(outside, "sentinel"), "utf8"), "outside\n")
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

test("Vitest 4.1.11 blob merge supports JSON but not the existing timing reporter by path", async () => {
  const root = fileURLToPath(new URL("..", import.meta.url))
  const fixture = await mkdtemp(join(tmpdir(), "goppi-vitest-merge-timing-"))
  const reports = join(fixture, "reports")
  const merged = join(fixture, "merged.json")
  const config = join(fixture, "vitest.config.mjs")
  const binary = join(root, "node_modules", ".bin", "vitest")
  const timing = join(fixture, "qa-evidence", "vitest-timing", "product-files.json")
  try {
    await mkdir(reports)
    await writeFile(
      config,
      'export default { test: { globals: true, include: ["sample.test.js"] } }\n',
    )
    await writeFile(join(fixture, "sample.test.js"), 'test("tiny", () => expect(1).toBe(1))\n')
    const shard = spawnSync(
      binary,
      [
        "run",
        "--config",
        config,
        "--reporter=blob",
        `--outputFile.blob=${join(reports, "blob-1-1.json")}`,
      ],
      { cwd: fixture, encoding: "utf8" },
    )
    assert.equal(shard.status, 0, shard.stderr)
    const supportedMerge = spawnSync(
      binary,
      [
        `--merge-reports=${reports}`,
        "--config",
        config,
        "--reporter=json",
        `--outputFile.json=${merged}`,
      ],
      { cwd: fixture, encoding: "utf8" },
    )
    assert.equal(supportedMerge.status, 0, supportedMerge.stderr)
    assert.equal(JSON.parse(await readFile(merged, "utf8")).testResults.length, 1)
    const merge = spawnSync(
      binary,
      [
        `--merge-reports=${reports}`,
        "--config",
        config,
        "--reporter=json",
        `--reporter=${join(root, "scripts", "vitest-timing-reporter.ts")}`,
        `--outputFile.json=${merged}`,
      ],
      { cwd: fixture, encoding: "utf8" },
    )
    assert.equal(merge.status, 1)
    assert.match(merge.stderr, /paths\[0\].*Object|ERR_INVALID_ARG_TYPE/su)
    await assert.rejects(access(timing), { code: "ENOENT" })
  } finally {
    await rm(fixture, { recursive: true, force: true })
  }
})

test("a failed local product shard removes a stale receipt and never reaches merge", async () => {
  const root = await qualityReceiptFixture()
  const receiptPath = getQualityReceiptPath(root)
  const reached = []
  try {
    const snapshot = await createVerificationSnapshot({
      root,
      gateIdentity: getGateIdentity("full"),
      environment: process.env,
    })
    await writeQualityReceipt({ root, completedGate: "full", snapshot })
    await assert.rejects(
      runQualityGate("full", getGate("full"), {
        root,
        run: async (stages) => {
          for (const stage of stages) {
            reached.push(stage.label)
            if (stage.label === "test:vitest/3/12") throw new Error("fixture shard failed")
          }
        },
      }),
      /fixture shard failed/u,
    )
    assert.equal(reached.at(-1), "test:vitest/3/12")
    assert.equal(reached.includes("test:vitest/merge"), false)
    await assert.rejects(access(receiptPath), { code: "ENOENT" })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

/**
 * Child-process code that publishes `path` whole: it writes beside the path and renames into place,
 * so `waitForFile` never reads a file the child has created but not yet written.
 */
function publishFileCode(path, expression) {
  const partial = JSON.stringify(`${path}.partial`)
  return `fs.writeFileSync(${partial}, ${expression}); fs.renameSync(${partial}, ${JSON.stringify(path)})`
}

/**
 * Ends a test whose processes hang. It never decides a result: a test passes or fails on the state
 * it observes, however long a busy computer takes to reach that state.
 */
const hangLimitMs = 60_000

async function waitForFile(path, parse = (text) => text) {
  const giveUp = performance.now() + hangLimitMs
  while (performance.now() < giveUp) {
    try {
      const text = await readFile(path, "utf8")
      if (text !== "") return parse(text)
    } catch (error) {
      if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.fail(`hung before writing ${path}`)
}

/** A process ID read from a ready file; 0 or a negative value would signal a process group. */
function pidOf(text) {
  const pid = Number(text)
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new SyntaxError(`not a process ID: ${text}`)
  return pid
}

/** Wait for a child's PID file and return a positive process ID. */
function waitForPid(path) {
  return waitForFile(path, pidOf)
}

async function rejectionOf(promise) {
  try {
    await promise
  } catch (error) {
    return error
  }
  assert.fail("expected promise to reject")
}

function closeOf(child) {
  return new Promise((resolve) => child.once("close", (...result) => resolve(result)))
}

async function startInterruptedFixture({
  attemptGroupSignal,
  attemptChildSignal,
  forceDelayMs = 5_000,
}) {
  const directory = await mkdtemp(join(tmpdir(), "goppi-quality-interruption-fixture-"))
  const ready = join(directory, "ready")
  const signalSource = new EventEmitter()
  const childCode = [
    "const fs = require('node:fs')",
    // Handle SIGTERM before the ready file invites it.
    "process.on('SIGTERM', () => {})",
    publishFileCode(ready, "String(process.pid)"),
    "setInterval(() => {}, 1000)",
  ].join(";")
  const completion = runStages(
    [
      {
        label: "controlled-interruption",
        command: process.execPath,
        args: ["-e", childCode],
        timeoutMs: hangLimitMs,
      },
    ],
    {
      log: () => {},
      stdio: "ignore",
      signalSource,
      forceDelayMs,
      attemptGroupSignal,
      attemptChildSignal,
    },
  )
  const childPid = await waitForPid(ready)
  void completion.catch(() => {})
  signalSource.emit("SIGTERM")
  return {
    childPid,
    completion,
    async cleanup() {
      try {
        process.kill(childPid, "SIGKILL")
      } catch (error) {
        if (error.code !== "ESRCH") throw error
      }
      await rm(directory, { recursive: true, force: true })
    },
  }
}

test("gate lists are ordered and acceptance includes native preview, Pi, A/A, answers, and paired statistics", () => {
  assert.deepEqual(
    getGate("quick").map((stage) => stage.label),
    ["format:check", "typecheck", "architecture:check", "quality:test", "test:exchange-contract"],
  )
  const fullLabels = [
    "quality:test",
    "architecture:check",
    "format:check",
    "typecheck",
    "build",
    "test:vitest/prepare",
    "test:vitest/1/12",
    "test:vitest/2/12",
    "test:vitest/3/12",
    "test:vitest/4/12",
    "test:vitest/5/12",
    "test:vitest/6/12",
    "test:vitest/7/12",
    "test:vitest/8/12",
    "test:vitest/9/12",
    "test:vitest/10/12",
    "test:vitest/11/12",
    "test:vitest/12/12",
    "test:vitest/merge",
    "test:vitest/coverage",
    "test:e2e",
  ]
  assert.deepEqual(
    getGate("full").map((stage) => stage.label),
    fullLabels,
  )
  assert.deepEqual(
    getGate("acceptance").map((stage) => stage.label),
    [
      ...fullLabels,
      "test:native",
      "test:e2e:preview",
      "test:e2e:native",
      "test:e2e:pi-install",
      "test:e2e:aa-install",
      "test:e2e:answers",
      "test:e2e:pi-host",
      "test:e2e:statistics-paired",
      "test:e2e:statistics-cross",
    ],
  )
})

test("invalid arguments fail before running a command", () => {
  for (const args of [[], ["unknown"], ["quick", "--unexpected"], ["quick", "--list", "extra"]]) {
    assert.throws(() => parseArguments(args), /Usage:/)
  }
  assert.throws(() => getGate("unknown"), /Usage:/)
  assert.deepEqual(parseArguments(["quick", "--list"]), {
    gate: "quick",
    list: true,
  })
  assert.throws(() => parseArguments(["full", "--pre-push"]), /Usage:/)
  assert.throws(() => parseArguments(["quick", "--pre-push"]), /Usage:/)
  assert.throws(() => parseArguments(["acceptance", "--pre-push"]), /Usage:/)
  assert.deepEqual(parseArguments(["acceptance", "--reuse-full"]), {
    gate: "acceptance",
    list: false,
    reuseFull: true,
  })
  assert.throws(() => parseArguments(["full", "--reuse-full"]), /Usage:/)
  assert.throws(() => parseArguments(["quick", "--reuse-full"]), /Usage:/)
  assert.deepEqual(parseArguments(["acceptance", "--ci-stages"]), {
    gate: "acceptance",
    list: false,
    ciStages: true,
  })
  for (const ciStage of ["test:e2e:preview", "test:e2e:native/better"]) {
    assert.deepEqual(parseArguments(["acceptance", `--ci-stage=${ciStage}`]), {
      gate: "acceptance",
      list: false,
      ciStage,
    })
  }
  // Only a listed CI stage runs alone; the full jobs run the others, and native runs by scenario.
  for (const args of [
    ["full", "--ci-stages"],
    ["full", "--ci-stage=check"],
    ["quick", "--ci-stage=typecheck"],
    ["acceptance", "--ci-stage=check"],
    ["acceptance", "--ci-stage=quality:test"],
    ["acceptance", "--ci-stage=test:e2e:native"],
    ["acceptance", "--ci-stage=test:e2e:native/unknown"],
    ["acceptance", "--ci-stage=test:e2e:preview/better"],
    ["acceptance", "--ci-stage=unknown"],
    ["acceptance", "--ci-stage="],
    ["acceptance", "--ci-stage"],
    ["acceptance", "--ci-stage=test:native", "--ci-stage=test:e2e:preview"],
  ]) {
    assert.throws(() => parseArguments(args), /Usage:/)
  }
  assert.throws(
    () => assertSupportedNode("25.2.0"),
    /24\.x \(24\.11\.0 or later\) or 26\.x \(26\.15\.1 or later\) is required.*\.nvmrc/,
  )
  assert.throws(() => assertSupportedNode("27.0.0"), /26\.15\.1 or later/)
  assert.throws(() => assertSupportedNode("24.10.0"), /24\.11\.0 or later/)
  assert.doesNotThrow(() => assertSupportedNode("24.11.0"))
  assert.doesNotThrow(() => assertSupportedNode("24.20.0"))
  assert.throws(() => assertSupportedNode("26.15.0"), /26\.15\.1 or later/)
  assert.doesNotThrow(() => assertSupportedNode("26.15.1"))
})

test("--list prints planned commands without executing them", () => {
  const output = execFileSync(process.execPath, [qualityScript, "quick", "--list"], {
    encoding: "utf8",
  })
  assert.match(output, /^pnpm run format:check \(2 min\)/)
  assert.match(output, /pnpm run architecture:check \(2 min\)/)
  assert.match(output, /pnpm run quality:test \(5 min\)/)
  assert.doesNotMatch(output, /→|✓/)
})

test("pnpm forwards gate options without a separator argument", () => {
  const result = spawnSync("pnpm", ["run", "quality:full", "--list"], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    encoding: "utf8",
    timeout: 5_000,
  })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /pnpm run quality:test \(5 min\)/)
  assert.doesNotMatch(result.stdout, /→|✓/)
})

test("only acceptance refuses every defined scope selector", () => {
  assert.doesNotThrow(() => assertAcceptanceScope("acceptance", {}))
  const variables = [
    "GOPPI_ACCEPTANCE_TARBALL",
    "GOPPI_ACCEPTANCE_SCENARIOS",
    "GOPPI_ACCEPTANCE_REPEATS",
  ]
  for (const variable of variables) {
    for (const value of ["", `PRIVATE_${variable}_VALUE`]) {
      const environment = { [variable]: value }
      assert.throws(() => assertAcceptanceScope("acceptance", environment), /current checkout/)
      for (const gate of ["quick", "full"]) {
        assert.doesNotThrow(() => assertAcceptanceScope(gate, environment))
      }
    }
  }
  assert.throws(
    () =>
      assertAcceptanceScope("acceptance", {
        GOPPI_ACCEPTANCE_TARBALL: "PRIVATE_TARBALL",
        GOPPI_ACCEPTANCE_SCENARIOS: "PRIVATE_SCENARIOS",
        GOPPI_ACCEPTANCE_REPEATS: "PRIVATE_REPEATS",
      }),
    /GOPPI_ACCEPTANCE_TARBALL.*GOPPI_ACCEPTANCE_SCENARIOS.*GOPPI_ACCEPTANCE_REPEATS/,
  )
})

test("actual acceptance refuses scope selectors without starting stages or disclosing values", () => {
  const cases = [
    { GOPPI_ACCEPTANCE_TARBALL: "" },
    { GOPPI_ACCEPTANCE_TARBALL: "/PRIVATE_ARTIFACT_SELECTOR.tgz" },
    { GOPPI_ACCEPTANCE_SCENARIOS: "" },
    { GOPPI_ACCEPTANCE_SCENARIOS: "PRIVATE_SCENARIO_SELECTOR" },
    { GOPPI_ACCEPTANCE_REPEATS: "" },
    { GOPPI_ACCEPTANCE_REPEATS: "PRIVATE_REPEAT_SELECTOR" },
    {
      GOPPI_ACCEPTANCE_TARBALL: "PRIVATE_COMBINED_TARBALL",
      GOPPI_ACCEPTANCE_SCENARIOS: "PRIVATE_COMBINED_SCENARIOS",
      GOPPI_ACCEPTANCE_REPEATS: "PRIVATE_COMBINED_REPEATS",
    },
  ]
  for (const environment of cases) {
    const result = spawnSync(process.execPath, [qualityScript, "acceptance"], {
      env: { PATH: "", ...environment },
      encoding: "utf8",
      timeout: 5_000,
      maxBuffer: 64 * 1024,
    })
    assert.equal(result.error, undefined)
    assert.equal(result.status, 1)
    assert.equal(result.stdout, "")
    for (const variable of Object.keys(environment))
      assert.match(result.stderr, new RegExp(variable))
    assert.match(result.stderr, /standalone acceptance checks/)
    assert.doesNotMatch(result.stderr, /PRIVATE_|→|✓|could not start/)
  }
  const reused = spawnSync(process.execPath, [qualityScript, "acceptance", "--reuse-full"], {
    env: { PATH: "", GOPPI_ACCEPTANCE_TARBALL: "PRIVATE_REUSE_SELECTOR" },
    encoding: "utf8",
    timeout: 5_000,
    maxBuffer: 64 * 1024,
  })
  assert.equal(reused.status, 1)
  assert.equal(reused.stdout, "")
  assert.match(reused.stderr, /GOPPI_ACCEPTANCE_TARBALL/)
  assert.doesNotMatch(reused.stderr, /PRIVATE_REUSE_SELECTOR|→|✓|could not start/)
  const stage = spawnSync(
    process.execPath,
    [qualityScript, "acceptance", "--ci-stage=test:e2e:native/better"],
    {
      env: { PATH: "", GOPPI_ACCEPTANCE_SCENARIOS: "PRIVATE_STAGE_SELECTOR" },
      encoding: "utf8",
      timeout: 5_000,
      maxBuffer: 64 * 1024,
    },
  )
  assert.equal(stage.status, 1)
  assert.equal(stage.stdout, "")
  assert.match(stage.stderr, /GOPPI_ACCEPTANCE_SCENARIOS/)
  assert.doesNotMatch(stage.stderr, /PRIVATE_STAGE_SELECTOR|→|✓|could not start/)
})

test("acceptance listing remains available with a private artifact selector", () => {
  const output = execFileSync(process.execPath, [qualityScript, "acceptance", "--list"], {
    env: { PATH: "", GOPPI_ACCEPTANCE_TARBALL: "/PRIVATE_ARTIFACT_SELECTOR.tgz" },
    encoding: "utf8",
    timeout: 5_000,
    maxBuffer: 64 * 1024,
  })
  assert.deepEqual(output.trim().split("\n"), getGate("acceptance").map(listedStage))
  assert.doesNotMatch(output, /PRIVATE_ARTIFACT_SELECTOR|→|✓/)
})

test("all gate listings remain available with every acceptance selector", () => {
  const environment = {
    PATH: "",
    GOPPI_ACCEPTANCE_TARBALL: "PRIVATE_LIST_TARBALL",
    GOPPI_ACCEPTANCE_SCENARIOS: "PRIVATE_LIST_SCENARIOS",
    GOPPI_ACCEPTANCE_REPEATS: "PRIVATE_LIST_REPEATS",
  }
  for (const gate of ["quick", "full", "acceptance"]) {
    const output = execFileSync(process.execPath, [qualityScript, gate, "--list"], {
      env: environment,
      encoding: "utf8",
      timeout: 5_000,
      maxBuffer: 64 * 1024,
    })
    assert.deepEqual(output.trim().split("\n"), getGate(gate).map(listedStage))
    assert.doesNotMatch(output, /PRIVATE_|→|✓/)
  }
  // Manual CI reads this list into a job matrix.
  assert.deepEqual(
    getAcceptanceStagesAfterFull(),
    getGate("acceptance").slice(getGate("full").length),
  )
  const output = execFileSync(process.execPath, [qualityScript, "acceptance", "--ci-stages"], {
    env: environment,
    encoding: "utf8",
    timeout: 5_000,
    maxBuffer: 64 * 1024,
  })
  assert.equal(output, `${JSON.stringify(getAcceptanceCiStages().map((stage) => stage.label))}\n`)
})

test("native acceptance selectors default to complete canonical coverage", () => {
  assert.deepEqual(nativeAcceptanceScenarioGroups, {
    policy: ["better", "worse", "unchanged", "incomplete", "holdout-receipt"],
    interruption: ["signal-int-human", "signal-term-json", "controller-kill"],
  })
  assert.deepEqual(nativeAcceptanceScenarios, [
    "better",
    "worse",
    "unchanged",
    "incomplete",
    "holdout-receipt",
    "signal-int-human",
    "signal-term-json",
    "controller-kill",
  ])
  assert.deepEqual(parseNativeAcceptanceSelectors({}), {
    scenarios: nativeAcceptanceScenarios,
    repeats: 2,
  })
})

test("native acceptance selectors accept exact subsets in canonical order", () => {
  assert.deepEqual(
    parseNativeAcceptanceSelectors({
      GOPPI_ACCEPTANCE_SCENARIOS: "controller-kill,better,holdout-receipt",
      GOPPI_ACCEPTANCE_REPEATS: "1",
    }),
    { scenarios: ["better", "holdout-receipt", "controller-kill"], repeats: 1 },
  )
  assert.deepEqual(parseNativeAcceptanceSelectors({ GOPPI_ACCEPTANCE_REPEATS: "2" }), {
    scenarios: nativeAcceptanceScenarios,
    repeats: 2,
  })
})

test("native acceptance selectors reject malformed, ambiguous, and oversized inputs", () => {
  for (const value of [
    "",
    ",better",
    "better,",
    "better,,worse",
    " better",
    "better ",
    "better,worse ",
    "unknown",
    "better,better",
    "x".repeat(513),
    1,
    null,
  ]) {
    assert.throws(
      () => parseNativeAcceptanceSelectors({ GOPPI_ACCEPTANCE_SCENARIOS: value }),
      /GOPPI_ACCEPTANCE_SCENARIOS/,
    )
  }
  for (const value of ["", "0", "01", "3", " 1", "1 ", 1, null]) {
    assert.throws(
      () => parseNativeAcceptanceSelectors({ GOPPI_ACCEPTANCE_REPEATS: value }),
      /GOPPI_ACCEPTANCE_REPEATS/,
    )
  }
})

test("native acceptance rejects invalid selectors before creating temporary work", async () => {
  const directory = await mkdtemp(join(tmpdir(), "goppi-native-selector-refusal-"))
  try {
    for (const environment of [
      { GOPPI_ACCEPTANCE_SCENARIOS: "unknown" },
      { GOPPI_ACCEPTANCE_REPEATS: "3" },
    ]) {
      const result = spawnSync(process.execPath, [nativeAcceptanceScript], {
        env: { PATH: "", TMPDIR: directory, ...environment },
        encoding: "utf8",
        timeout: 5_000,
        maxBuffer: 64 * 1024,
      })
      assert.equal(result.error, undefined)
      assert.equal(result.status, 1)
      assert.equal(result.stdout, "")
      assert.match(result.stderr, /GOPPI_ACCEPTANCE_(?:SCENARIOS|REPEATS)/)
      assert.doesNotMatch(result.stderr, /unknown|could not start|ENOENT/)
      assert.deepEqual(await readdir(directory), [])
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("standalone installed-artifact helper still installs the supplied local tarball offline", async () => {
  const directory = await mkdtemp(join(tmpdir(), "goppi-quality-retained-artifact-"))
  try {
    const source = join(directory, "source")
    const destination = join(directory, "destination")
    const home = join(directory, "home")
    const cache = join(directory, "cache")
    const temporary = join(directory, "tmp")
    await Promise.all([source, destination, home, cache, temporary].map((path) => mkdir(path)))
    await writeFile(
      join(source, "package.json"),
      JSON.stringify({
        name: "@ntts9990/goppi",
        version: "0.0.0",
        private: true,
      }),
    )
    await writeFile(join(source, "artifact-marker.txt"), "retained-artifact-fixture\n")
    const environment = {
      PATH: process.env.PATH,
      HOME: home,
      TMPDIR: temporary,
      npm_config_cache: cache,
      npm_config_offline: "true",
      npm_config_update_notifier: "false",
      npm_config_audit: "false",
      npm_config_fund: "false",
    }
    const packed = JSON.parse(
      execFileSync("npm", ["pack", "--ignore-scripts", "--offline", "--json"], {
        cwd: source,
        env: environment,
        encoding: "utf8",
        timeout: 20_000,
        maxBuffer: 1024 * 1024,
      }),
    )
    const archive = join(source, packed[0].filename)
    const archiveDigest = createHash("sha256")
      .update(await readFile(archive))
      .digest("hex")
    const fixtureModule = fileURLToPath(new URL("./e2e/pi-host-fixture.mjs", import.meta.url))
    const code = [
      `import {installPackedPiConsumer} from ${JSON.stringify(pathToFileURL(fixtureModule).href)}`,
      `const result = await installPackedPiConsumer(${JSON.stringify(join(directory, "repository-does-not-exist"))}, ${JSON.stringify(destination)})`,
      "console.log(JSON.stringify(result))",
    ].join(";\n")
    const installed = JSON.parse(
      execFileSync(process.execPath, ["--input-type=module", "-e", code], {
        cwd: directory,
        env: { ...environment, GOPPI_ACCEPTANCE_TARBALL: archive },
        encoding: "utf8",
        timeout: 20_000,
        maxBuffer: 1024 * 1024,
      }),
    )
    assert.equal(installed.tarball, packed[0].filename)
    assert.equal(installed.packageSha256, archiveDigest)
    assert.equal(
      createHash("sha256")
        .update(await readFile(join(destination, packed[0].filename)))
        .digest("hex"),
      archiveDigest,
    )
    assert.equal(
      await readFile(
        join(installed.consumerRoot, "node_modules/@ntts9990/goppi/artifact-marker.txt"),
        "utf8",
      ),
      "retained-artifact-fixture\n",
    )
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("a failing stage prevents later commands from running", async () => {
  const directory = await mkdtemp(join(tmpdir(), "goppi-quality-fail-fast-"))
  const marker = join(directory, "should-not-exist")
  try {
    await assert.rejects(
      runStages(
        [
          {
            label: "failure",
            command: process.execPath,
            args: ["-e", "process.exit(7)"],
            timeoutMs: 5_000,
          },
          {
            label: "skipped",
            command: process.execPath,
            args: ["-e", "require('node:fs').writeFileSync(process.argv[1], 'ran')", marker],
            timeoutMs: 5_000,
          },
        ],
        { log: () => {}, stdio: "ignore" },
      ),
      /failure failed \(exit 7\)/,
    )
    await assert.rejects(access(marker), { code: "ENOENT" })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("a hanging stage is terminated at its timeout", async () => {
  const groupSignals = []
  await assert.rejects(
    runStages(
      [
        {
          label: "hung",
          command: process.execPath,
          args: ["-e", "setInterval(() => {}, 1000)"],
          timeoutMs: 100,
        },
      ],
      {
        log: () => {},
        stdio: "ignore",
        forceDelayMs: hangLimitMs,
        attemptGroupSignal(child, signal) {
          groupSignals.push(signal)
          return process.kill(-child.pid, signal)
        },
      },
    ),
    /hung timed out after 100 ms/,
  )
  // SIGTERM ended the stage: only the final sweep followed, not the forced kill.
  assert.deepEqual(groupSignals, ["SIGTERM", "SIGKILL"])
})

test("a close-time group cleanup failure rejects without escaping its callback", async () => {
  const directory = await mkdtemp(join(tmpdir(), "goppi-quality-close-cleanup-"))
  const ready = join(directory, "ready")
  const skipped = join(directory, "skipped")
  const signalSource = new EventEmitter()
  const groupSignals = []
  const exactChildSignals = []
  let childPid
  try {
    const childCode = [
      "const fs = require('node:fs')",
      "process.on('SIGTERM', () => process.exit(0))",
      publishFileCode(ready, "String(process.pid)"),
      "setInterval(() => {}, 1000)",
    ].join(";")
    const completion = runStages(
      [
        {
          label: "waiting",
          command: process.execPath,
          args: ["-e", childCode],
          timeoutMs: hangLimitMs,
        },
        {
          label: "must-not-run",
          command: process.execPath,
          args: ["-e", "require('node:fs').writeFileSync(process.argv[1], 'ran')", skipped],
          timeoutMs: hangLimitMs,
        },
      ],
      {
        log: () => {},
        stdio: "ignore",
        signalSource,
        attemptGroupSignal(child, signal) {
          groupSignals.push(signal)
          if (signal === "SIGKILL") {
            throw Object.assign(new Error("operation not permitted"), { code: "EPERM" })
          }
          return process.kill(-child.pid, signal)
        },
        attemptChildSignal(_child, signal) {
          exactChildSignals.push(signal)
          return true
        },
      },
    )
    childPid = await waitForPid(ready)
    signalSource.emit("SIGTERM")
    await assert.rejects(completion, (error) => {
      assert.match(error.message, /waiting cleanup failed.*final-close.*SIGTERM/)
      assert.match(error.message, /EPERM: operation not permitted/)
      assert.equal(error.cleanupPhase, "final-close")
      assert.equal(error.cleanupTrigger, "SIGTERM")
      assert.equal(error.cause?.code, "EPERM")
      assert.equal(Object.hasOwn(error, "signal"), false)
      return true
    })
    assert.deepEqual(groupSignals, ["SIGTERM", "SIGKILL"])
    assert.deepEqual(exactChildSignals, [])
    await assert.rejects(access(skipped), { code: "ENOENT" })
  } finally {
    if (childPid) {
      try {
        process.kill(childPid, "SIGKILL")
      } catch {}
    }
    await rm(directory, { recursive: true, force: true })
  }
})

test("a timeout close cleanup failure retains the timeout trigger without fallback", async () => {
  const groupSignals = []
  const exactChildSignals = []
  let childPid
  try {
    const completion = runStages(
      [
        {
          label: "timed-cleanup",
          command: process.execPath,
          args: ["-e", "setInterval(() => {}, 1000)"],
          timeoutMs: 200,
        },
      ],
      {
        log: () => {},
        stdio: "ignore",
        attemptGroupSignal(child, signal) {
          childPid = child.pid
          groupSignals.push(signal)
          if (signal === "SIGKILL") {
            throw Object.assign(new Error("operation not permitted"), { code: "EPERM" })
          }
          return process.kill(-child.pid, signal)
        },
        attemptChildSignal(_child, signal) {
          exactChildSignals.push(signal)
          return true
        },
      },
    )
    const error = await rejectionOf(completion)
    assert.match(error.message, /timed-cleanup cleanup failed.*final-close.*timeout/)
    assert.match(error.message, /EPERM: operation not permitted/)
    assert.equal(error.cleanupPhase, "final-close")
    assert.equal(error.cleanupTrigger, "timeout")
    assert.equal(error.cause?.code, "EPERM")
    assert.equal(Object.hasOwn(error, "signal"), false)
    assert.deepEqual(groupSignals, ["SIGTERM", "SIGKILL"])
    assert.deepEqual(exactChildSignals, [])
  } finally {
    if (childPid) {
      try {
        process.kill(childPid, "SIGKILL")
      } catch {}
    }
  }
})

test("an initial group signal failure rejects immediately after one exact-child fallback", async () => {
  const primary = Object.assign(new Error("group signal refused"), { code: "EPERM" })
  const groupSignals = []
  const exactChildSignals = []
  let fallbackClose
  let childClosed = false
  const fixture = await startInterruptedFixture({
    attemptGroupSignal(_child, signal) {
      groupSignals.push(signal)
      throw primary
    },
    attemptChildSignal(child, signal) {
      exactChildSignals.push({ pid: child.pid, signal })
      fallbackClose = closeOf(child).then(() => {
        childClosed = true
      })
      return child.kill(signal)
    },
  })
  try {
    const error = await rejectionOf(fixture.completion)
    assert.equal(childClosed, false, "the rejection waited for the child")
    assert.match(error.message, /controlled-interruption cleanup failed.*initial.*SIGTERM/)
    assert.equal(error.cleanupPhase, "initial")
    assert.equal(error.cleanupTrigger, "SIGTERM")
    assert.equal(error.cause, primary)
    assert.deepEqual(error.cleanupFallback, { status: "sent" })
    assert.match(error.message, /exact-child fallback sent$/)
    assert.equal(Object.hasOwn(error, "signal"), false)
    assert.deepEqual(groupSignals, ["SIGTERM"])
    assert.deepEqual(exactChildSignals, [{ pid: fixture.childPid, signal: "SIGKILL" }])
    await fallbackClose
    assert.deepEqual(groupSignals, ["SIGTERM"])
    assert.deepEqual(exactChildSignals, [{ pid: fixture.childPid, signal: "SIGKILL" }])
  } finally {
    await fixture.cleanup()
  }
})

test("a delayed group force failure preserves its cause and rejects after one fallback", async () => {
  const primary = Object.assign(new Error("group force refused"), { code: "EPERM" })
  const groupSignals = []
  const exactChildSignals = []
  let fallbackClose
  const fixture = await startInterruptedFixture({
    forceDelayMs: 20,
    attemptGroupSignal(_child, signal) {
      groupSignals.push(signal)
      if (signal === "SIGKILL") throw primary
      return true
    },
    attemptChildSignal(child, signal) {
      exactChildSignals.push({ pid: child.pid, signal })
      fallbackClose = closeOf(child)
      return child.kill(signal)
    },
  })
  try {
    const error = await rejectionOf(fixture.completion)
    assert.match(error.message, /controlled-interruption cleanup failed.*delayed-force.*SIGTERM/)
    assert.equal(error.cleanupPhase, "delayed-force")
    assert.equal(error.cleanupTrigger, "SIGTERM")
    assert.equal(error.cause, primary)
    assert.deepEqual(error.cleanupFallback, { status: "sent" })
    assert.match(error.message, /exact-child fallback sent$/)
    assert.equal(Object.hasOwn(error, "signal"), false)
    assert.deepEqual(groupSignals, ["SIGTERM", "SIGKILL"])
    assert.deepEqual(exactChildSignals, [{ pid: fixture.childPid, signal: "SIGKILL" }])
    await fallbackClose
    assert.deepEqual(groupSignals, ["SIGTERM", "SIGKILL"])
    assert.deepEqual(exactChildSignals, [{ pid: fixture.childPid, signal: "SIGKILL" }])
  } finally {
    await fixture.cleanup()
  }
})

test("an exact-child fallback failure is recorded without replacing the group failure", async () => {
  const primary = Object.assign(new Error("group signal refused"), { code: "EPERM" })
  const fallback = Object.assign(new Error("child signal refused"), { code: "EACCES" })
  const groupSignals = []
  const exactChildSignals = []
  let fallbackClose
  const fixture = await startInterruptedFixture({
    attemptGroupSignal(_child, signal) {
      groupSignals.push(signal)
      throw primary
    },
    attemptChildSignal(child, signal) {
      exactChildSignals.push({ pid: child.pid, signal })
      fallbackClose = closeOf(child)
      child.emit("error", fallback)
      return false
    },
  })
  try {
    const error = await rejectionOf(fixture.completion)
    assert.equal(error.cleanupPhase, "initial")
    assert.equal(error.cause, primary)
    assert.deepEqual(error.cleanupFallback, { status: "failed", error: fallback })
    assert.match(error.message, /exact-child fallback failed \(EACCES: child signal refused\)$/)
    assert.deepEqual(groupSignals, ["SIGTERM"])
    assert.deepEqual(exactChildSignals, [{ pid: fixture.childPid, signal: "SIGKILL" }])
    await fixture.cleanup()
    await fallbackClose
    assert.deepEqual(groupSignals, ["SIGTERM"])
    assert.deepEqual(exactChildSignals, [{ pid: fixture.childPid, signal: "SIGKILL" }])
  } finally {
    await fixture.cleanup()
  }
})

test("ESRCH cleanup attempts remain benign and preserve ordinary interruption", async () => {
  const groupSignals = []
  const exactChildSignals = []
  const fixture = await startInterruptedFixture({
    forceDelayMs: hangLimitMs,
    attemptGroupSignal(child, signal) {
      groupSignals.push(signal)
      child.kill("SIGKILL")
      throw Object.assign(new Error("already gone"), { code: "ESRCH" })
    },
    attemptChildSignal(_child, signal) {
      exactChildSignals.push(signal)
      return true
    },
  })
  try {
    const error = await rejectionOf(fixture.completion)
    assert.match(error.message, /controlled-interruption interrupted by SIGTERM/)
    assert.equal(error.signal, "SIGTERM")
    assert.equal(error.cause, undefined)
    assert.deepEqual(groupSignals, ["SIGTERM", "SIGKILL"])
    assert.deepEqual(exactChildSignals, [])
  } finally {
    await fixture.cleanup()
  }
})

test("successful force escalation retains ordinary interruption semantics", async () => {
  const groupSignals = []
  const fixture = await startInterruptedFixture({
    forceDelayMs: 20,
    attemptGroupSignal(child, signal) {
      groupSignals.push(signal)
      return process.kill(-child.pid, signal)
    },
  })
  try {
    const error = await rejectionOf(fixture.completion)
    assert.match(error.message, /controlled-interruption interrupted by SIGTERM/)
    assert.equal(error.signal, "SIGTERM")
    assert.deepEqual(groupSignals, ["SIGTERM", "SIGKILL", "SIGKILL"])
  } finally {
    await fixture.cleanup()
  }
})

for (const [runnerSignal, expectedExitCode] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
]) {
  test(`${runnerSignal} to the runner terminates its detached child`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "goppi-quality-signal-"))
    const ready = join(directory, "ready")
    const stopped = join(directory, "stopped")
    const childCode = [
      "const fs = require('node:fs')",
      `process.on(${JSON.stringify(runnerSignal)}, () => { fs.writeFileSync(${JSON.stringify(stopped)}, ${JSON.stringify(runnerSignal)}); process.exit(0) })`,
      publishFileCode(ready, "String(process.pid)"),
      "setInterval(() => {}, 1000)",
    ].join(";")
    const parentCode = [
      `import { runStages } from ${JSON.stringify(pathToFileURL(qualityScript).href)}`,
      `await runStages([{label:'waiting',command:process.execPath,args:['-e',${JSON.stringify(childCode)}],timeoutMs:${hangLimitMs}}],{log:()=>{},stdio:'ignore'}).catch(error => { process.exitCode = error.signal === 'SIGINT' ? 130 : error.signal === 'SIGTERM' ? 143 : 1 })`,
    ].join("\n")
    const parent = spawn(process.execPath, ["--input-type=module", "-e", parentCode], {
      stdio: "ignore",
    })
    let childPid
    try {
      childPid = await waitForPid(ready)
      parent.kill(runnerSignal)
      const [code, signal] = await once(parent, "close")
      assert.equal(signal, null)
      assert.equal(code, expectedExitCode)
      assert.equal(await readFile(stopped, "utf8"), runnerSignal)
    } finally {
      parent.kill("SIGKILL")
      if (childPid) {
        try {
          process.kill(childPid, "SIGKILL")
        } catch {}
      }
      await rm(directory, { recursive: true, force: true })
    }
  })
}

test("gate interruption lets the native supervisor clean its detached workload group", {
  skip: process.platform !== "darwin" && process.platform !== "linux",
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), "goppi-quality-native-cancel-"))
  const ready = join(directory, "workload-ready.json")
  const signalSource = new EventEmitter()
  const workloadCode = [
    "const { spawn } = require('node:child_process')",
    "const fs = require('node:fs')",
    "process.on('SIGTERM', () => {})",
    "const child = spawn(process.execPath, ['-e', 'process.on(\"SIGTERM\", () => {}); setInterval(() => {}, 1000)'], { stdio: 'ignore' })",
    publishFileCode(ready, "JSON.stringify([process.pid, child.pid])"),
    "setInterval(() => {}, 1000)",
  ].join(";\n")
  const kernelUrl = new URL("../src/runtime/native-kernel.ts", import.meta.url).href
  const controllerCode = [
    `const { runNativeProcess } = await import(${JSON.stringify(kernelUrl)})`,
    `await runNativeProcess({ executable: process.execPath, argv: ['-e', ${JSON.stringify(workloadCode)}], cwd: ${JSON.stringify(directory)}, environment: {}, stdin: '', limits: { workload_timeout_ms: 30000, termination_grace_ms: 50, stdout_bytes: 1024, stderr_bytes: 1024 } })`,
  ].join(";\n")
  const completion = runStages(
    [
      {
        label: "native-kernel-cancellation",
        command: process.execPath,
        args: ["--import", "tsx", "--input-type=module", "-e", controllerCode],
        timeoutMs: 15_000,
      },
    ],
    { log: () => {}, stdio: "ignore", signalSource, forceDelayMs: 250 },
  )
  void completion.catch(() => {})
  let owned = []
  const running = (pid) => {
    try {
      process.kill(pid, 0)
      return true
    } catch (error) {
      if (error.code === "ESRCH") return false
      throw error
    }
  }
  try {
    owned = await waitForFile(ready, JSON.parse)
    assert.equal(owned.length, 2)
    assert.ok(owned.every((pid) => Number.isSafeInteger(pid) && pid > 0 && running(pid)))
    signalSource.emit("SIGTERM")
    const error = await rejectionOf(completion)
    assert.match(error.message, /native-kernel-cancellation/)
    assert.equal(error.signal, "SIGTERM")
    for (let attempt = 0; attempt < 250 && owned.some(running); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    assert.deepEqual(owned.map(running), [false, false], "native workload group remained alive")
  } finally {
    signalSource.emit("SIGTERM")
    await completion.catch(() => {})
    const ownedDirectory = await realpath(directory)
    for (const pid of owned) {
      if (!Number.isSafeInteger(pid) || pid <= 0 || !running(pid)) continue
      const processDirectory =
        process.platform === "linux"
          ? await realpath(`/proc/${pid}/cwd`).catch(() => undefined)
          : spawnSync("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], {
              encoding: "utf8",
            }).stdout?.match(/^n(.+)$/m)?.[1]
      if (processDirectory === ownedDirectory) process.kill(pid, "SIGKILL")
    }
    await rm(directory, { recursive: true, force: true })
  }
})
