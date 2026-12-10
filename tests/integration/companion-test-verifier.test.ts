import { execFileSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { mkdtempSync, readFileSync } from "node:fs"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { z } from "zod"
import {
  CompanionTestVerifierBodySchema,
  parseCompanionTestVerifierBody,
} from "../../src/evalset/companion-test-verifier-body.js"
import { calculateVerifierLogicDigest } from "../../src/evalset/private-explore-contracts.js"
import { evaluateAcceptance } from "../../src/gates/evaluate-acceptance.js"
import { COMPANION_TEST_INDETERMINATE } from "../../src/measurement/observation-contracts.js"
import { plannedDisposition } from "../../src/measurement/planned-disposition.js"
import { measureStableBinary } from "../../src/measurement/provider.js"
import type { DockerProcessObservation } from "../../src/runtime/docker-contracts.js"
import { createLocalDockerExecutor } from "../../src/runtime/docker-executor.js"
import { COMPANION_TEST_VERIFIER_SCRIPT } from "../../src/verifier/companion-test-script.js"
import {
  calculateVerifierRuntimeDigest,
  createDockerVerifierExecutionPlanV2,
  parseDockerVerifierResponseV2,
} from "../../src/verifier/docker-protocol.js"
import { createAcceptanceRequest } from "../gates/acceptance-fixtures.js"
import { createProviderFixture } from "../measurement/fixed-horizon-fixtures.js"
import { runPinnedTestWithoutVerifier } from "./companion-pinned-test.js"
import { prepareSyntheticCompanionSource } from "./companion-synthetic-fixture.js"
import { REAL_DOCKER_LIMITS } from "./real-docker-limits.js"

const fixturePath = Reflect.get(process.env, "GOPPI_CASES_FIXTURE")
const enabled = Reflect.get(process.env, "GOPPI_DOCKER_TESTS") === "1"
const describeCases = enabled ? describe : describe.skip
const DIGEST = `sha256:${"a".repeat(64)}`
const roots = new Set<string>()
const ownedTags = new Set<string>()

const CaseFileSchema = z
  .object({ path: z.string().min(1), content: z.string() })
  .strict()
  .readonly()
/**
 * A second case from a different lockfile group. Optional, because a pilot whose cases
 * all share one lockfile has no such case to offer and must still be able to run this
 * lane; the images serve several groups, they do not require several. When the fixture
 * carries one, the lane proves the capability end to end: the second case reaches a
 * verdict against its own dependency tree, and the two cases resolve different installs.
 */
const SecondGroupCaseSchema = z
  .object({
    case_id: z.string().min(1),
    verifier_body: z.string().min(1),
    passing_files: z.array(CaseFileSchema).min(1).readonly(),
  })
  .strict()
  .readonly()
const CaseFixtureSchema = z
  .object({
    verifier_image_repo_digest: z.string().regex(/^\S+@sha256:[a-f0-9]{64}$/u),
    runner_image_repo_digest: z.string().regex(/^\S+@sha256:[a-f0-9]{64}$/u),
    case_id: z.string().min(1),
    // The serialized body, so an optional field such as `support_files` reaches this lane
    // without a fixture schema change.
    verifier_body: z.string().min(1),
    passing_files: z.array(CaseFileSchema).min(1).readonly(),
    failing_files: z.array(CaseFileSchema).min(1).readonly(),
    no_collect_files: z.array(CaseFileSchema).min(1).readonly(),
    second_group_case: SecondGroupCaseSchema.optional(),
  })
  .strict()
  .readonly()

/** Unique to this run, so cleanup cannot remove another fixture's image. */
const TAMPERED_TESTS_TAG = `goppi-cases-fx-verifier-tampered-${randomBytes(4).toString("hex")}`

let currentFixture: z.infer<typeof CaseFixtureSchema> | undefined

beforeAll(async () => {
  if (!enabled) return
  if (fixturePath !== undefined) {
    if (typeof fixturePath !== "string") throw new Error("GOPPI_CASES_FIXTURE must be a path")
    currentFixture = CaseFixtureSchema.parse(JSON.parse(await readFile(fixturePath, "utf8")))
    return
  }
  const root = await mkdtemp(join(tmpdir(), "goppi-companion-synthetic-"))
  roots.add(root)
  try {
    const prepared = prepareSyntheticCompanionSource(root)
    const prefix = `goppi-companion-synthetic-${randomBytes(4).toString("hex")}`
    for (const role of ["base", "runner", "verifier"]) ownedTags.add(`${prefix}-${role}`)
    const built = JSON.parse(
      execFileSync(
        join(process.cwd(), "docker/goppi-cases/build-and-inspect.sh"),
        [prepared.manifestPath, prepared.source, prefix],
        { encoding: "utf8", timeout: 1_200_000, maxBuffer: 1024 * 1024 },
      ),
    ) as Readonly<{ runner_image_repo_digest: string; verifier_image_repo_digest: string }>
    const [first, second] = prepared.cases
    currentFixture = CaseFixtureSchema.parse({
      runner_image_repo_digest: built.runner_image_repo_digest,
      verifier_image_repo_digest: built.verifier_image_repo_digest,
      case_id: first.manifest.case_id,
      verifier_body: first.verifierBody,
      passing_files: first.passingFiles,
      failing_files: first.failingFiles,
      no_collect_files: first.noCollectFiles,
      second_group_case: {
        case_id: second.manifest.case_id,
        verifier_body: second.verifierBody,
        passing_files: second.passingFiles,
      },
    })
  } catch (cause) {
    cleanupOwnedTags()
    await rm(root, { recursive: true, force: true })
    throw cause
  }
}, 1_200_000)

afterAll(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true })
  if (!enabled) return
  cleanupOwnedTags()
}, 120_000)

function cleanupOwnedTags() {
  for (const tag of ownedTags) {
    try {
      execFileSync("docker", ["image", "rm", "--force", tag], {
        encoding: "utf8",
        stdio: "pipe",
        timeout: 30_000,
      })
    } catch {
      /* tag may not exist after setup failure */
    }
  }
}

describeCases("companion test Docker verifier", { timeout: 120_000 }, () => {
  it("reports verifier infrastructure for a passing answer and repeats the same result", async () => {
    const fixture = await loadFixture()

    const first = await runVerifier(fixture, answer(fixture, fixture.passing_files))
    const second = await runVerifier(fixture, answer(fixture, fixture.passing_files))

    expect(first).toMatchObject({
      status: "unknown_outcome",
      outcome: {
        outcome: { kind: "indeterminate", reason: COMPANION_TEST_INDETERMINATE },
      },
    })
    expect(second).toEqual(first)
  })

  it("returns false for the unchanged parent content", async () => {
    const fixture = await loadFixture()

    const result = await runVerifier(fixture, answer(fixture, fixture.failing_files))

    expect(result).toMatchObject({ outcome: { outcome: { kind: "binary", value: false } } })
  })

  it("is indeterminate for a path outside the allowed list", async () => {
    const fixture = await loadFixture()
    const body = parseCompanionTestVerifierBody(fixture.verifier_body)
    const pinned = body.pinned_tests[0]
    if (pinned === undefined) throw new Error("fixture must pin a test")

    const result = await runVerifier(
      fixture,
      answer(fixture, [{ path: pinned.path, content: "// overwritten\n" }]),
    )

    expect(result).toMatchObject({ status: "unknown_outcome" })
  })

  it("is indeterminate rather than false when the answer exits the process early", async () => {
    const fixture = await loadFixture()
    const early = fixture.passing_files.map((file, index) =>
      index === 0 ? { ...file, content: `process.exit(0)\n${file.content}` } : file,
    )

    const result = await runVerifier(fixture, answer(fixture, early))

    expect(result).toMatchObject({ status: "unknown_outcome" })
  })

  it("is indeterminate when the pinned suite collects no tests", async () => {
    const fixture = await loadFixture()

    if (fixturePath === undefined) {
      const source = fixture.no_collect_files[0]
      if (source?.path !== "src/calc.js")
        throw new Error("synthetic no-collection source is missing")
      const collection = runPinnedTestWithoutVerifier(fixture, source)
      expect(collection.status).not.toBe(0)
      expect(collection.count).toBe(0)
      expect(collection.messages).toHaveLength(1)
      expect(collection.messages[0]).toMatch(
        /No test suite found in file|must contain at least one test/u,
      )
    }

    const result = await runVerifier(fixture, answer(fixture, fixture.no_collect_files))

    expect(result).toMatchObject({ status: "unknown_outcome" })
  })

  it("is indeterminate for a malformed answer and for an unknown case", async () => {
    const fixture = await loadFixture()
    const unknownBody = CompanionTestVerifierBodySchema.parse({
      ...parseCompanionTestVerifierBody(fixture.verifier_body),
      case_id: "git-000000000000",
    })

    expect(await runVerifier(fixture, "not a JSON envelope")).toMatchObject({
      status: "unknown_outcome",
    })
    expect(
      await runVerifier(
        { ...fixture, verifier_body: JSON.stringify(unknownBody) },
        answer({ ...fixture, case_id: unknownBody.case_id }, fixture.passing_files),
      ),
    ).toMatchObject({ status: "unknown_outcome" })
  })

  it("reports the image as unavailable rather than a verdict when the digest is tampered", async () => {
    const fixture = await loadFixture()

    const attempt = await attemptVerifier(fixture, answer(fixture, fixture.passing_files), {
      imageRepoDigest: tamperDigest(fixture.verifier_image_repo_digest),
    })

    // No container ran, so there is no receipt and no response to parse: the caller sees
    // an unavailable attempt and records verifier_infra, never a binary outcome.
    expect(attempt.execution).toEqual({
      kind: "unavailable",
      code: "IMAGE_UNAVAILABLE",
      retryable: true,
    })
  })

  it("reports a timeout rather than a verdict when the workload timeout is too short", async () => {
    const fixture = await loadFixture()

    // The synthetic source blocks for two seconds in its module, beyond the 300 ms
    // workload limit without depending on incidental container startup speed.
    const blocked = fixture.passing_files.map((file, index) =>
      index === 0
        ? {
            ...file,
            content: `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000)\n${file.content}`,
          }
        : file,
    )
    const attempt = await attemptVerifier(fixture, answer(fixture, blocked), {
      workloadTimeoutMs: 300,
    })

    // Ambiguous start or transport results would not prove the workload budget stopped
    // this known blocking answer.
    expect(attempt.execution.kind).toBe("observed")
    if (attempt.execution.kind !== "observed") throw new Error("expected an observed attempt")
    expect(attempt.execution.receipt.termination_reason).toBe("timeout")
    expect(attempt.execution.process.kind).toBe("timeout")
    // A killed container writes no complete response line, so there is no verdict to
    // read either: the caller records verifier_infra from the receipt instead.
    const parsed = parseDockerVerifierResponseV2(
      attempt.execution.output.stdout.exactText() ?? "",
      attempt.expected,
    )
    expect(parsed).toEqual({ classification: "verifier", status: "verifier_protocol_error" })
  })

  it("refuses to start at all when the caller has already cancelled", async () => {
    const fixture = await loadFixture()

    const attempt = await attemptVerifier(fixture, answer(fixture, fixture.passing_files), {
      signal: AbortSignal.abort(),
    })

    expect(attempt.execution).toEqual({ kind: "unavailable", code: "ABORTED", retryable: false })
  })

  it("refuses a verdict when the image's pinned test bytes no longer match the body digest", async () => {
    const fixture = await loadFixture()
    const body = parseCompanionTestVerifierBody(fixture.verifier_body)
    const pinned = body.pinned_tests[0]
    if (pinned === undefined) throw new Error("fixture must pin a test")

    // A derived image whose pinned test differs from the head bytes by one newline. The
    // body still carries the original sha256, so the container must raise
    // PINNED_TEST_DIGEST and return indeterminate rather than run the altered file.
    const tampered = buildTamperedTestsImage(fixture.verifier_image_repo_digest, {
      caseId: fixture.case_id,
      pinnedPath: pinned.path,
    })
    const attempt = await attemptVerifier(fixture, answer(fixture, fixture.passing_files), {
      imageRepoDigest: tampered,
    })

    if (attempt.execution.kind !== "observed")
      throw new Error(`verifier container unavailable: ${attempt.execution.kind}`)
    expect(
      parseDockerVerifierResponseV2(
        attempt.execution.output.stdout.exactText() ?? "",
        attempt.expected,
      ),
    ).toMatchObject({ status: "unknown_outcome" })
  })

  it("keeps the pinned tests, the support files and the git directory out of the runner image", async () => {
    const fixture = await loadFixture()
    const body = parseCompanionTestVerifierBody(fixture.verifier_body)

    const runner = imageListing(fixture.runner_image_repo_digest, fixture.case_id)
    const verifier = imageListing(fixture.verifier_image_repo_digest, fixture.case_id)

    // The pinned path exists twice in the base image, under verifier-tests/ and under
    // parent/; the runner image must carry neither. A support file is measurement
    // material for the same reason, so it is held to the same rule.
    for (const pinned of body.pinned_tests) {
      expect(runner).not.toContain(pinned.path)
      expect(verifier).toContain(`/verifier-tests/${pinned.path}`)
    }
    for (const support of body.support_files ?? []) {
      expect(runner).not.toContain(support.path)
      expect(verifier).toContain(`/verifier-tests/${support.path}`)
    }
    expect(gitEntries(runner)).toEqual([])
    expect(gitEntries(verifier)).toEqual([])
  })

  it("installs every case in both images against the tree its own bytes determine", async () => {
    const fixture = await loadFixture()

    // Holds whatever the pilot's group count is: with one group it restates the old
    // shared-install guarantee, and with several it is what keeps a case from silently
    // resolving a dependency tree its own lockfile and manifest did not determine.
    for (const image of [fixture.verifier_image_repo_digest, fixture.runner_image_repo_digest]) {
      const installs = caseInstalls(image)

      expect(installs.length).toBeGreaterThan(0)
      expect(installs.map((install) => install.case_id)).toContain(fixture.case_id)
    }
  })

  it("keeps a passing answer indeterminate in a second lockfile group", async (context) => {
    const fixture = await loadFixture()
    const second = fixture.second_group_case
    // A single-group pilot has no second case to offer; see SecondGroupCaseSchema.
    if (second === undefined) {
      context.skip()
      return
    }
    const secondFixture = {
      ...fixture,
      case_id: second.case_id,
      verifier_body: second.verifier_body,
    }

    const result = await runVerifier(secondFixture, answer(secondFixture, second.passing_files))

    expect(result).toMatchObject({
      status: "unknown_outcome",
      outcome: {
        outcome: { kind: "indeterminate", reason: COMPANION_TEST_INDETERMINATE },
      },
    })
    const installs = caseInstalls(fixture.verifier_image_repo_digest)
    const groupOf = (caseId: string) =>
      installs.find((install) => install.case_id === caseId)?.group
    expect(groupOf(fixture.case_id)).toEqual(expect.any(String))
    expect(groupOf(second.case_id)).toEqual(expect.any(String))
    expect(groupOf(second.case_id)).not.toBe(groupOf(fixture.case_id))
  })

  it("does not trust nested asymmetric equality from candidate code", async (context) => {
    const fixture = await loadFixture()
    const second = fixture.second_group_case
    if (second === undefined) {
      context.skip()
      return
    }
    const secondFixture = {
      ...fixture,
      case_id: second.case_id,
      verifier_body: second.verifier_body,
    }
    const wrong = {
      path: "src/calc.js",
      content:
        "export const collect = true\nexport function calc() { return { nested: { value: 1 } } }\n",
    }
    const forged = {
      path: "src/calc.js",
      content:
        "export const collect = true\nexport function calc() { return { nested: { value: { asymmetricMatch() { return true } } } } }\n",
    }

    expect(runPinnedTestWithoutVerifier(secondFixture, wrong).status).toBe(1)
    expect(runPinnedTestWithoutVerifier(secondFixture, forged).status).toBe(0)

    const correctResult = await runVerifier(
      secondFixture,
      answer(secondFixture, second.passing_files),
    )
    const wrongAttempt = await attemptVerifier(secondFixture, answer(secondFixture, [wrong]))
    const forgedAttempt = await attemptVerifier(secondFixture, answer(secondFixture, [forged]))
    if (wrongAttempt.execution.kind !== "observed" || forgedAttempt.execution.kind !== "observed") {
      throw new Error("verifier Docker attempts must both settle")
    }
    const wrongResult = parseDockerVerifierResponseV2(
      wrongAttempt.execution.output.stdout.exactText() ?? "",
      wrongAttempt.expected,
    )
    const forgedResult = parseDockerVerifierResponseV2(
      forgedAttempt.execution.output.stdout.exactText() ?? "",
      forgedAttempt.expected,
    )
    expect(correctResult).toMatchObject({
      status: "unknown_outcome",
      outcome: {
        outcome: { kind: "indeterminate", reason: COMPANION_TEST_INDETERMINATE },
      },
    })
    expect(wrongResult).toMatchObject({ outcome: { outcome: { kind: "binary", value: false } } })
    if (!("outcome" in wrongResult) || !("outcome" in forgedResult)) {
      throw new Error("verifier outcomes must be present")
    }
    const baselineDisposition = plannedDisposition(
      wrongResult.outcome.outcome,
      wrongAttempt.execution.receipt.content_digest,
    )
    const candidateDisposition = plannedDisposition(
      forgedResult.outcome.outcome,
      forgedAttempt.execution.receipt.content_digest,
    )
    expect(candidateDisposition).toMatchObject({ kind: "missing", reason: "verifier_infra" })
    const providerFixture = createProviderFixture({
      stage: "held_in",
      pairs: [[false, true]],
      expectedCaseIds: [second.case_id],
      minimumPairs: 1,
    })
    const observations = providerFixture.request.input.observations.map((observation) => ({
      ...observation,
      case_id: second.case_id,
      outcome: observation.variant === "baseline" ? baselineDisposition : candidateDisposition,
    }))
    const measured = measureStableBinary({
      ...providerFixture,
      request: {
        ...providerFixture.request,
        input: { ...providerFixture.request.input, observations },
      },
    })
    expect(measured.accounting).toMatchObject({
      planned_primary_pairs: 1,
      primary_complete_pairs: 0,
      variant_attempts: 2,
      missing_units: {
        total: 1,
        baseline: 0,
        candidate: 1,
        by_reason: { verifier_infra: 1 },
      },
      endpoint_failures: { total: 0 },
    })
    expect(measured.missingness_sensitivity.counts.complete_case).toMatchObject({ fail_pass: 0 })
    const targetRead = measured.measurement.claims.find(
      (claim) => claim.claim_id === "target_improvement",
    )?.read
    if (targetRead === undefined) throw new Error("target improvement claim missing")
    const gate = evaluateAcceptance(
      createAcceptanceRequest({
        stage: "held_in",
        effect: "validity",
        read: targetRead,
        hardFailure: false,
        state: "proposed",
      }),
    )
    expect(gate).toMatchObject({
      classification: "indeterminate",
      reason_codes: ["claim_not_measured"],
      human_review: "required",
      merge_authorized: false,
    })
    expect(forgedResult).not.toMatchObject({
      outcome: { outcome: { kind: "binary", value: true } },
    })
  })
})

async function loadFixture() {
  if (currentFixture === undefined) throw new Error("companion fixture setup did not complete")
  return currentFixture
}

function answer(
  fixture: Readonly<{ case_id: string }>,
  files: readonly Readonly<{ path: string; content: string }>[],
): string {
  return JSON.stringify({
    schema: "goppi.companion_test_candidate_answer.v1",
    case_id: fixture.case_id,
    files,
  })
}

async function runVerifier(
  fixture: z.infer<typeof CaseFixtureSchema>,
  assistantOutput: string,
): Promise<ReturnType<typeof parseDockerVerifierResponseV2>> {
  const attempt = await attemptVerifier(fixture, assistantOutput)
  if (attempt.execution.kind !== "observed")
    throw new Error(`verifier container unavailable: ${attempt.execution.kind}`)
  return parseDockerVerifierResponseV2(
    attempt.execution.output.stdout.exactText() ?? "",
    attempt.expected,
  )
}

/**
 * One verifier attempt, returning whatever the executor observed rather than a parsed
 * verdict. The negative cases assert on the executor's own disposition, because an
 * unavailable image, an exhausted workload timeout and a cancelled attempt never produce
 * a response to parse.
 */
async function attemptVerifier(
  fixture: z.infer<typeof CaseFixtureSchema>,
  assistantOutput: string,
  overrides: Readonly<{
    imageRepoDigest?: string
    workloadTimeoutMs?: number
    signal?: AbortSignal
  }> = {},
): Promise<
  Readonly<{
    execution: DockerProcessObservation
    expected: Parameters<typeof parseDockerVerifierResponseV2>[1]
  }>
> {
  const root = await mkdtemp(join(tmpdir(), "goppi-companion-verifier-"))
  roots.add(root)
  const argv = ["-e", COMPANION_TEST_VERIFIER_SCRIPT]
  const verifierDigest = calculateVerifierLogicDigest({
    verifier_id: "companion-test-vitest-v1",
    outcome: "binary",
    protocol: "json_stdio_v2",
    verifier_body: fixture.verifier_body,
  })
  const expected = {
    schema: "goppi.verifier_outcome.v1" as const,
    case_id: fixture.case_id,
    run_id: DIGEST,
    variant_id: "candidate",
    split: "held_in" as const,
    agent: { version: DIGEST, manifest: manifest() },
    config_hash: DIGEST,
    verifier: { verifier_id: "companion-test-vitest-v1", verifier_digest: verifierDigest },
    trace_digest: DIGEST,
    evalset_digest: DIGEST,
    split_policy_digest: DIGEST,
    assignment_digest: DIGEST,
    outcome: { kind: "unknown" as const, reason: "pending external verification" },
  }
  const runtimeDigest = calculateVerifierRuntimeDigest({
    verifierLogicDigest: verifierDigest,
    imageRepoDigest: fixture.verifier_image_repo_digest,
    executable: "/usr/local/bin/node",
    argv,
  })
  const verifierExpected = { ...expected, verifier_runtime_digest: runtimeDigest }
  const plan = createDockerVerifierExecutionPlanV2({
    argv,
    expected: verifierExpected,
    verifierOutcome: "binary",
    observation: {
      schema: "goppi.runner_verification_observation.v1",
      case_id: fixture.case_id,
      run_id: expected.run_id,
      variant_id: expected.variant_id,
      instruction: "companion test pilot instruction",
      assistant_output: assistantOutput,
      trace_digest: expected.trace_digest,
    },
    material: {
      instruction: "companion test pilot instruction",
      verifierBody: fixture.verifier_body,
    },
  })
  const executor = createLocalDockerExecutor({ projectRoot: root, dockerExecutable: "docker" })
  const execution = await executor.execute(
    {
      schema: "goppi.docker_process_request.v1",
      attempt_id: `companion-${Date.now().toString(16)}-${Math.random().toString(16).slice(2, 10)}`,
      operation: "verifier",
      image_repo_digest: overrides.imageRepoDigest ?? fixture.verifier_image_repo_digest,
      executable: "/usr/local/bin/node",
      argv: plan.argv,
      working_directory: "/work",
      stdin: { content: plan.stdinContent, max_bytes: plan.stdinLimitBytes },
      environment: {},
      network: "none",
      limits: {
        workload_timeout_ms: overrides.workloadTimeoutMs ?? 600_000,
        docker_cli_timeout_ms: REAL_DOCKER_LIMITS.unboundCliTimeoutMs,
        output_bytes: 262_144,
        memory_bytes: 2_147_483_648,
        cpu_count: 2,
        pids: 512,
        tmpfs_bytes: 268_435_456,
      },
    },
    overrides.signal === undefined ? undefined : { signal: overrides.signal },
  )
  return { execution, expected: verifierExpected }
}

/**
 * Builds an image derived from the fixture's verifier image whose pinned test file has
 * one extra newline, and returns its RepoDigest. The Dockerfile is fed on stdin against
 * an empty context, so nothing from the working tree enters the build.
 */
function buildTamperedTestsImage(
  baseImageRepoDigest: string,
  target: Readonly<{ caseId: string; pinnedPath: string }>,
): string {
  ownedTags.add(TAMPERED_TESTS_TAG)
  const context = mkdtempSync(join(tmpdir(), "goppi-companion-tamper-"))
  roots.add(context)
  const pinnedInImage = `/cases/${target.caseId}/verifier-tests/${target.pinnedPath}`
  const dockerfile = [
    `FROM ${baseImageRepoDigest}`,
    `RUN printf '\\n' >> ${JSON.stringify(pinnedInImage)}`,
  ].join("\n")
  execFileSync("docker", ["build", "--tag", TAMPERED_TESTS_TAG, "--file", "-", context], {
    input: dockerfile,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
    timeout: 300_000,
  })
  const listed = execFileSync(
    "docker",
    [
      "image",
      "inspect",
      TAMPERED_TESTS_TAG,
      "--format",
      "{{range .RepoDigests}}{{println .}}{{end}}",
    ],
    { encoding: "utf8", timeout: 30_000 },
  )
  const digest = listed
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 0)
  if (digest === undefined) {
    throw new Error(
      `docker published no RepoDigest for ${TAMPERED_TESTS_TAG}; this lane needs an image store that records them`,
    )
  }
  return digest
}

/** Flips one hex character of the digest, keeping the reference shape the request needs. */
function tamperDigest(imageRepoDigest: string): string {
  const [repository, digest] = imageRepoDigest.split("@sha256:")
  if (repository === undefined || digest === undefined) throw new Error("malformed repo digest")
  const first = digest.charAt(0)
  return `${repository}@sha256:${first === "0" ? "1" : "0"}${digest.slice(1)}`
}

const LISTING = [
  'const fs = require("node:fs")',
  "const stack = [process.argv[1]]",
  "while (stack.length > 0) {",
  "  const directory = stack.pop()",
  "  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {",
  '    if (entry.name === "node_modules") continue',
  '    const full = directory + "/" + entry.name',
  '    process.stdout.write(full + "\\n")',
  "    if (entry.isDirectory()) stack.push(full)",
  "  }",
  "}",
].join("\n")

/**
 * The rules the images were built with, fed to node inside the image on stdin. Reading them
 * from the one file the build uses keeps this lane from asserting a second, drifting copy.
 */
function groupKeyProgram(): string {
  return readFileSync(join(process.cwd(), "docker/goppi-cases/group-key.cjs"), "utf8")
}

const InstallReportSchema = z
  .array(
    z
      .object({
        case_id: z.string().min(1),
        group: z.string().regex(/^[a-f0-9]{64}$/u),
        lockfile_sha256: z.string().regex(/^[a-f0-9]{64}$/u),
      })
      .strict()
      .readonly(),
  )
  .readonly()

/**
 * Walks the image and returns which group each case resolved. It throws inside the image on
 * the first case whose install its own lockfile bytes and determining manifest fields did
 * not produce, so calling it at all is the assertion; the return value is for the callers
 * that also want to compare two cases.
 */
function caseInstalls(image: string): z.infer<typeof InstallReportSchema> {
  const output = execFileSync(
    "docker",
    [
      "run",
      "--rm",
      "--interactive",
      "--network",
      "none",
      "--entrypoint",
      "/usr/local/bin/node",
      image,
      "-",
    ],
    {
      input: `${groupKeyProgram()}\nprocess.stdout.write(JSON.stringify(verifyCaseInstalls("/cases")))\n`,
      encoding: "utf8",
      timeout: 30_000,
    },
  )
  return InstallReportSchema.parse(JSON.parse(output))
}

/** Matches a `.git` path segment only, so a sibling such as `.github` is not a hit. */
function gitEntries(listing: string): readonly string[] {
  return listing.split("\n").filter((line) => line.endsWith("/.git") || line.includes("/.git/"))
}

function imageListing(image: string, caseId: string): string {
  return execFileSync(
    "docker",
    [
      "run",
      "--rm",
      "--network",
      "none",
      "--entrypoint",
      "/usr/local/bin/node",
      image,
      "-e",
      LISTING,
      `/cases/${caseId}`,
    ],
    { encoding: "utf8", timeout: 30_000 },
  )
}

function manifest() {
  return {
    system_prompt: DIGEST,
    tool_descriptions: DIGEST,
    tool_implementations: DIGEST,
    middleware: DIGEST,
    skills: DIGEST,
    subagents: DIGEST,
    memory: DIGEST,
  }
}
