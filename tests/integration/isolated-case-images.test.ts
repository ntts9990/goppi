import { execFileSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import { afterAll, describe, expect, it } from "vitest"
import { calculateVerifierLogicDigest } from "../../src/evalset/private-explore-contracts.js"
import { COMPANION_TEST_INDETERMINATE } from "../../src/measurement/observation-contracts.js"
import { createLocalDockerExecutor } from "../../src/runtime/docker-executor.js"
import { COMPANION_TEST_VERIFIER_SCRIPT } from "../../src/verifier/companion-test-script.js"
import {
  calculateVerifierRuntimeDigest,
  createDockerVerifierExecutionPlanV2,
  parseDockerVerifierResponseV2,
} from "../../src/verifier/docker-protocol.js"
import { runPinnedTestWithoutVerifier } from "./companion-pinned-test.js"
import { prepareSyntheticCompanionSource } from "./companion-synthetic-fixture.js"
import { REAL_DOCKER_LIMITS } from "./real-docker-limits.js"

const enabled = Reflect.get(process.env, "GOPPI_DOCKER_TESTS") === "1"
const describeDocker = enabled ? describe : describe.skip
const roots: string[] = []
const tags: string[] = []
const script = resolve("docker/goppi-cases/build-isolated.cjs")
const legacy = resolve("docker/goppi-cases/build-and-inspect.sh")
const fixed = `sha256:${"a".repeat(64)}`

afterAll(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true })
  for (const tag of tags) {
    try {
      execFileSync("docker", ["image", "rm", tag], { stdio: "ignore" })
    } catch {
      /* tag may not exist */
    }
  }
})

describeDocker("self-contained isolated Git case images", () => {
  it("removes the sibling answer visible in the legacy shared image and keeps own verifier usable", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-isolated-docker-"))
    roots.push(root)
    const prepared = prepareSyntheticCompanionSource(root)
    const { source, manifestPath: manifest } = prepared
    const cases = prepared.cases.map((item) => item.manifest)
    const prefix = `goppi-isolation-fixture-${randomBytes(4).toString("hex")}`
    const stage = join(root, "isolated-stage")
    const stageOutput = execFileSync(process.execPath, [script, manifest, source, prefix], {
      cwd: source,
      encoding: "utf8",
      env: { ...process.env, GOPPI_CASES_STAGE_ONLY: stage },
    })
    expect(stageOutput).toBe("")
    for (const item of cases) {
      expect(
        existsSync(join(stage, item.case_id, "cases", item.case_id, "parent", "package.json")),
      ).toBe(true)
      expect(
        existsSync(
          join(stage, item.case_id, "cases", item.case_id, "verifier-tests", "tests", "helper.js"),
        ),
      ).toBe(true)
    }
    expect(git(source, ["status", "--porcelain"])).toBe("")
    for (const role of ["base", "runner", "verifier"]) tags.push(`${prefix}-shared-${role}`)
    const old = build(legacy, manifest, source, `${prefix}-shared`)
    const sharedSibling = imageRead(
      old.runner_image_repo_digest,
      `/cases/${cases[1]?.case_id}/parent/src/calc.js`,
    )
    expect(sharedSibling).toContain("return 1")

    for (const item of cases) {
      for (const role of ["base", "runner", "verifier"])
        tags.push(`${prefix}-${item.case_id}-${role}`)
    }
    const isolated = build(script, manifest, source, prefix)
    expect(isolated.case_images).toHaveLength(2)
    expect(isolated.runner_image_repo_digest).toBe(
      isolated.case_images[0]?.runner_image_repo_digest,
    )
    expect(isolated.verifier_image_repo_digest).toBe(
      isolated.case_images[0]?.verifier_image_repo_digest,
    )
    for (const [index, item] of cases.entries()) {
      const row = isolated.case_images[index]
      if (row === undefined) throw new Error("missing image row")
      expect(row.case_id).toBe(item.case_id)
      const own = `/cases/${item.case_id}`
      const sibling = cases[1 - index]
      if (sibling === undefined) throw new Error("missing sibling")
      for (const image of [row.runner_image_repo_digest, row.verifier_image_repo_digest]) {
        expect(imageListing(image)).toEqual([item.case_id])
        expect(imageRead(image, `${own}/parent/package.json`)).toContain("goppi-isolation-fixture")
        expect(imageRead(image, `/cases/${sibling.case_id}/parent/src/calc.js`, true)).toBe("")
      }
      expect(
        imageRead(row.runner_image_repo_digest, `${own}/parent/tests/calc.test.js`, true),
      ).toBe("")
      expect(imageRead(row.runner_image_repo_digest, `${own}/parent/tests/helper.js`, true)).toBe(
        "",
      )
      expect(
        imageRead(row.runner_image_repo_digest, `${own}/verifier-tests/tests/calc.test.js`, true),
      ).toBe("")
      expect(
        imageRead(row.runner_image_repo_digest, `${own}/verifier-tests/tests/helper.js`, true),
      ).toBe("")
      // The verifier image carries this case's own pinned test and helper, as its commit has them.
      for (const file of ["tests/calc.test.js", "tests/helper.js"])
        expect(
          imageRead(row.verifier_image_repo_digest, `${own}/verifier-tests/${file}`).trimEnd(),
        ).toBe(git(source, ["show", `${item.commit}:${file}`]))
      const synthetic = prepared.cases[index]
      if (synthetic === undefined) throw new Error("missing synthetic case")
      const body = synthetic.verifierBody
      const headContent = synthetic.passingFiles[0]?.content
      const parentContent = synthetic.failingFiles[0]?.content
      if (headContent === undefined || parentContent === undefined)
        throw new Error("missing synthetic answer")
      // Without the verifier, the image's one pinned test passes the fix and fails the parent.
      const pinned = {
        verifier_image_repo_digest: row.verifier_image_repo_digest,
        case_id: item.case_id,
      }
      expect(
        runPinnedTestWithoutVerifier(pinned, { path: "src/calc.js", content: headContent }),
      ).toMatchObject({ count: 1, status: 0 })
      expect(
        runPinnedTestWithoutVerifier(pinned, { path: "src/calc.js", content: parentContent }),
      ).toMatchObject({ count: 1, status: 1 })
      // The legacy companion method keeps an explicit failure but never trusts an all-passed run
      // (`COMPANION_TEST_VERIFIER_SCRIPT`): a usable verifier fails the parent and leaves the fix
      // indeterminate.
      expect(
        await verdict(root, row.verifier_image_repo_digest, item.case_id, body, headContent),
      ).toEqual({ kind: "indeterminate", reason: COMPANION_TEST_INDETERMINATE })
      expect(
        await verdict(root, row.verifier_image_repo_digest, item.case_id, body, parentContent),
      ).toEqual({ kind: "binary", value: false })
    }
  }, 1_800_000)
})

function run(command: string, args: string[], cwd: string, timeout = 30_000) {
  return execFileSync(command, args, { cwd, encoding: "utf8", timeout, maxBuffer: 1024 * 1024 })
}

function git(source: string, args: string[]) {
  return run("git", args, source).trimEnd()
}
function build(command: string, manifest: string, source: string, tag: string) {
  return JSON.parse(run(command, [manifest, source, tag], source, 1_200_000)) as {
    runner_image_repo_digest: string
    verifier_image_repo_digest: string
    case_images: {
      case_id: string
      runner_image_repo_digest: string
      verifier_image_repo_digest: string
    }[]
  }
}

function imageListing(image: string) {
  return JSON.parse(
    run(
      "docker",
      [
        "run",
        "--rm",
        "--network",
        "none",
        "--read-only",
        "--user",
        "65532:65532",
        "--entrypoint",
        "/usr/local/bin/node",
        image,
        "-e",
        "process.stdout.write(JSON.stringify(require('node:fs').readdirSync('/cases').sort()))",
      ],
      ".",
    ),
  ) as string[]
}
function imageRead(image: string, target: string, missing = false) {
  const program = missing
    ? "try { process.stdout.write(require('node:fs').readFileSync(process.argv[1], 'utf8')); } catch (e) { if (e.code !== 'ENOENT' && e.code !== 'EACCES') throw e; }"
    : "process.stdout.write(require('node:fs').readFileSync(process.argv[1], 'utf8'))"
  return run(
    "docker",
    [
      "run",
      "--rm",
      "--network",
      "none",
      "--read-only",
      "--user",
      "65532:65532",
      "--entrypoint",
      "/usr/local/bin/node",
      image,
      "-e",
      program,
      target,
    ],
    ".",
  )
}

async function verdict(root: string, image: string, caseId: string, body: string, content: string) {
  const argv = ["-e", COMPANION_TEST_VERIFIER_SCRIPT]
  const verifierDigest = calculateVerifierLogicDigest({
    verifier_id: "companion-test-vitest-v1",
    outcome: "binary",
    protocol: "json_stdio_v2",
    verifier_body: body,
  })
  const expected = {
    schema: "goppi.verifier_outcome.v1" as const,
    case_id: caseId,
    run_id: fixed,
    variant_id: "candidate",
    split: "held_in" as const,
    agent: {
      version: fixed,
      manifest: {
        system_prompt: fixed,
        tool_descriptions: fixed,
        tool_implementations: fixed,
        middleware: fixed,
        skills: fixed,
        subagents: fixed,
        memory: fixed,
      },
    },
    config_hash: fixed,
    verifier: { verifier_id: "companion-test-vitest-v1", verifier_digest: verifierDigest },
    verifier_runtime_digest: calculateVerifierRuntimeDigest({
      verifierLogicDigest: verifierDigest,
      imageRepoDigest: image,
      executable: "/usr/local/bin/node",
      argv,
    }),
    trace_digest: fixed,
    evalset_digest: fixed,
    split_policy_digest: fixed,
    assignment_digest: fixed,
    outcome: { kind: "unknown" as const, reason: "pending external verification" },
  }
  const plan = createDockerVerifierExecutionPlanV2({
    argv,
    expected,
    verifierOutcome: "binary",
    observation: {
      schema: "goppi.runner_verification_observation.v1",
      case_id: caseId,
      run_id: fixed,
      variant_id: "candidate",
      instruction: "fix calc",
      assistant_output: JSON.stringify({
        schema: "goppi.companion_test_candidate_answer.v1",
        case_id: caseId,
        files: [{ path: "src/calc.js", content }],
      }),
      trace_digest: fixed,
    },
    material: { instruction: "fix calc", verifierBody: body },
  })
  const executor = createLocalDockerExecutor({ projectRoot: root, dockerExecutable: "docker" })
  const execution = await executor.execute({
    schema: "goppi.docker_process_request.v1",
    attempt_id: `isolation-${randomBytes(8).toString("hex")}`,
    operation: "verifier",
    image_repo_digest: image,
    executable: "/usr/local/bin/node",
    argv: plan.argv,
    working_directory: "/work",
    stdin: { content: plan.stdinContent, max_bytes: plan.stdinLimitBytes },
    environment: {},
    network: "none",
    limits: {
      workload_timeout_ms: 120_000,
      docker_cli_timeout_ms: REAL_DOCKER_LIMITS.unboundCliTimeoutMs,
      output_bytes: 262_144,
      memory_bytes: 2_147_483_648,
      cpu_count: 2,
      pids: 512,
      tmpfs_bytes: 268_435_456,
    },
  })
  if (execution.kind !== "observed") throw new Error(`verifier unavailable: ${execution.kind}`)
  const result = parseDockerVerifierResponseV2(execution.output.stdout.exactText() ?? "", expected)
  if (!("outcome" in result))
    throw new Error(`verifier returned no outcome: ${JSON.stringify(result)}`)
  return result.outcome.outcome
}
