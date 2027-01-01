import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { afterAll, describe, expect, it } from "vitest"
import type { StageExecutionRequest } from "../../src/application/cycle/service.js"
import {
  exportBaselineSnapshot,
  inventoryHarness,
} from "../../src/application/live-execution/harness-snapshot.js"
import { loadLocalIntegrityKey } from "../../src/application/live-execution/integrity-key.js"
import {
  createIsolatedEvidencePort,
  createIsolatedEvidenceReadBudget,
} from "../../src/application/live-execution/isolated-evidence-port.js"
import { createIsolatedScorerProgram } from "../../src/application/live-execution/isolated-scorer-program.js"
import { recordLocalObservation } from "../../src/application/live-execution/observation-store.js"
import {
  createLocalDockerCyclePlan,
  storeLocalDockerCyclePlan,
} from "../../src/application/live-execution/plan.js"
import {
  createLocalRunReservation,
  reserveLocalRun,
} from "../../src/application/live-execution/run-store.js"
import { executeLocalDockerStage } from "../../src/application/live-execution/stage.js"
import { CANDIDATE_JSON_SCORER_ID } from "../../src/evalset/candidate-call-contracts.js"
import {
  approveLocalEvalset,
  authorLocalEvalset,
  loadLocalPrivateCases,
} from "../../src/evalset/local-authoring.js"
import { assignSplit } from "../../src/evalset/split.js"
import { developmentStageCaseIds } from "../../src/evalset/stage-partition.js"
import type { DockerProcessRequest } from "../../src/runtime/docker-contracts.js"
import { createLocalDockerExecutor } from "../../src/runtime/docker-executor.js"
import { createCompareVerifierProgram } from "../../src/verifier/compare-verifier-scripts.js"
import { createFixture } from "../application/cycle-fixtures.js"
import { recordStartHolds } from "./docker-start-holds.js"
import { REAL_DOCKER_LIMITS } from "./real-docker-limits.js"

const enabled = Reflect.get(process.env, "GOPPI_DOCKER_TESTS") === "1"
const describeDocker = enabled ? describe : describe.skip
const NODE_IMAGE =
  "node:24-bookworm-slim@sha256:ba849c60be29959425b8734d57b8b4b7d56f98edd9504c9af091d5281095a71e"
const DIGEST = `sha256:${"a".repeat(64)}`
const EXPECTED_JSON = '{"nested":{"value":1}}'
const roots = new Set<string>()

afterAll(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true })
})

describeDocker("isolated JSON real Docker stage", () => {
  recordStartHolds()
  it("blocks selected host-private and traversal reads from a malicious candidate container", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-isolated-json-docker-stage-"))
    roots.add(root)
    const scorer = createCompareVerifierProgram({ kind: "json", expected: EXPECTED_JSON })
    const salt = splitSalt()
    const authored = await authorLocalEvalset(root, authoringSpec(salt, scorer.body), {
      hasEarlierDraft: async () => false,
    })
    const privateMaterialRoot = join(
      root,
      ".goppi/evalset/private",
      authored.draft.evalset.content_digest.slice("sha256:".length),
    )
    const hiddenAnswerPath = join(root, ".goppi/p1-hidden-answer.json")
    const hiddenAnswerCanary = `hidden-answer-${crypto.randomUUID()}`
    await writeFile(hiddenAnswerPath, hiddenAnswerCanary, { mode: 0o600 })
    const privatePaths = [
      join(privateMaterialRoot, "explore.json"),
      join(privateMaterialRoot, "confirm.json"),
      hiddenAnswerPath,
      ...(await readdir(join(root, ".goppi/authoring/private/compare-json-commitments"))).map(
        (name) => join(root, ".goppi/authoring/private/compare-json-commitments", name),
      ),
      ...(await readdir(join(root, ".goppi/authoring/private/candidate-call-commitments"))).map(
        (name) => join(root, ".goppi/authoring/private/candidate-call-commitments", name),
      ),
    ]
    const privateMaterial = await Promise.all(
      privatePaths.slice(0, 2).map((path) => readFile(path, "utf8")),
    )
    const commitmentNonces = privateMaterial.flatMap((content) =>
      privateCalls(content).map((item) => item.candidate_call.commitment_nonce),
    )
    expect(commitmentNonces).toHaveLength(2)
    expect((JSON.parse(scorer.body) as { expected: string }).expected).toBe(EXPECTED_JSON)
    expect(privateMaterial).toHaveLength(2)
    await expect(readFile(hiddenAnswerPath, "utf8")).resolves.toBe(hiddenAnswerCanary)
    const correct = "export function answer() { return { nested: { value: 1 } } }"
    const forged = maliciousFilesystemProbe(privatePaths)
    const snapshots = {
      baseline: await createSnapshot(root, "correct", correct),
      candidate: await createSnapshot(root, "forged", forged),
    }

    const approved = await approveLocalEvalset(root, authored.draft.content_digest, {
      schema: "goppi.evalset_approval_spec.v1",
      decision: "approved",
      reviewer_id: "isolated-json-docker-reviewer-v1",
      decided_at: "2026-09-10T01:00:00Z",
      leakage_checklist: {
        no_solution_diffs: true,
        no_hidden_verifier_in_authoring: true,
        split_fixed_before_candidate_results: true,
        private_confirm_separated: true,
      },
      case_ids: authored.public_case_ids,
    })
    const privateCase = (await loadLocalPrivateCases(root, approved, "same_batch"))[0]
    if (privateCase === undefined) throw new Error("missing private scorer")
    const privateScorer = createIsolatedScorerProgram(privateCase.verifier_body)
    expect(privateScorer.body).toContain("goppi.compare_expected.v2")
    expect(
      privateMaterial.every((content) => content.includes(JSON.stringify(privateScorer.body))),
    ).toBe(true)
    const cycle = createFixture(root)
    const { content_digest: _digest, ...gate } = cycle.ports.context.gatePolicy
    const plan = createLocalDockerCyclePlan(
      {
        schema: "goppi.local_docker_cycle_plan_authoring.v5",
        plan_id: "isolated-json-docker-stage-v1",
        approved_draft: "approved",
        proposal: "proposal",
        runner: {
          profile: "deterministic_node_conformance",
          image_repo_digest: NODE_IMAGE,
          executable: "/usr/local/bin/node",
          network: "none",
          credential_environment_names: [],
        },
        verifier: {
          image_repo_digest: NODE_IMAGE,
          executable: privateScorer.executable,
          argv: privateScorer.argv,
          protocol: "json_stdio_v2",
          network: "none",
        },
        resources: {
          workload_timeout_ms: 20_000,
          docker_cli_timeout_ms: REAL_DOCKER_LIMITS.boundCliTimeoutMs,
          output_bytes: 65_536,
          memory_bytes: 134_217_728,
          cpu_count: 1,
          pids: 64,
          tmpfs_bytes: 16_777_216,
          work_tmpfs_bytes: 16_777_216,
        },
        repeats: 1,
        measurement_policy: {
          ...cycle.ports.context.measurementPolicy,
          fixed_horizon: {
            ...cycle.ports.context.measurementPolicy.fixed_horizon,
            alpha: 0.05,
            non_inferiority_margin: 0.1,
            minimum_pairs: 1,
          },
        },
        gate_policy: gate,
      },
      {
        forSelfImprovementGate: true,
        approvedDraftDigest: authored.draft.content_digest,
        proposalDigest: DIGEST,
        stageCases: developmentStageCaseIds(approved.partition),
      },
    )
    const request: StageExecutionRequest = {
      run_id: DIGEST,
      stage: "same_batch",
      stage_input_digest: DIGEST,
      current_state: "proposed",
      approved,
      patch: cycle.input.patch,
      policy: cycle.ports.context.gatePolicy,
      project_config_digest: DIGEST,
    }
    const key = await loadLocalIntegrityKey(root, { create: true })
    const reservation = createLocalRunReservation({
      schema: "goppi.local_run_reservation.v3",
      backend: "docker",
      alias: "isolated-json-docker-stage",
      plan_digest: plan.content_digest,
      execution_identity_digest: DIGEST,
      run_id: request.run_id,
      workspace_namespace: "b".repeat(64),
      baseline_snapshot_digest: snapshots.baseline.bind.source_digest,
      candidate_snapshot_digest: snapshots.candidate.bind.source_digest,
      result_contract: { schema: "goppi.local_run_result.v4", holdout_exposure: "prohibited" },
    })
    await reserveLocalRun(root, reservation, key, null)

    const candidateRequests: DockerProcessRequest[] = []
    const candidateOutputChunks = new Map<string, Buffer[]>()
    const executor = createLocalDockerExecutor({ projectRoot: root, dockerExecutable: "docker" })
    await storeLocalDockerCyclePlan(root, plan, { forSelfImprovementGate: true })
    const result = await executeLocalDockerStage(request, {
      forSelfImprovementGate: true,
      projectRoot: root,
      plan,
      snapshots,
      execute: {
        ...executor,
        execute(processRequest, options) {
          if (processRequest.operation === "candidate_output") {
            candidateRequests.push(processRequest)
            const chunks: Buffer[] = []
            candidateOutputChunks.set(processRequest.attempt_id, chunks)
            return executor.execute(processRequest, {
              ...options,
              onStdoutChunk(chunk, observedAtUnixNano) {
                chunks.push(Buffer.from(chunk))
                options?.onStdoutChunk?.(chunk, observedAtUnixNano)
              },
            })
          }
          return executor.execute(processRequest, options)
        },
      },
      budgetLedger: {
        attempts: 0,
        piReportedCostUsd: 0,
        attemptIds: new Set(),
        usageKnownAttemptIds: new Set(),
        costUnknown: false,
        pendingTransportOutage: undefined,
        consecutiveTransportFailures: 0,
        transportFailures: 0,
        transportWaitedSeconds: 0,
      },
      isolatedEvidencePort: () =>
        createIsolatedEvidencePort({
          projectRoot: root,
          reservation,
          key,
          readBudget: createIsolatedEvidenceReadBudget({
            currentCaseCount: 1,
            plannedRepeatCount: 1,
            existingObservationEntries: 0,
          }),
        }),
      recordObservation: (observation) =>
        recordLocalObservation(root, reservation, observation, key),
    })

    expect(result.kind).toBe("completed")
    if (result.kind !== "completed") throw new Error("expected completed isolated Docker stage")
    expect(result.baseline.outcomes).toHaveLength(1)
    expect(result.baseline.outcomes[0]?.outcome).toEqual({ kind: "binary", value: true })
    expect(result.candidate.outcomes).toHaveLength(1)
    expect(result.candidate.outcomes[0]?.outcome).toEqual({ kind: "binary", value: false })

    expect(candidateRequests).toHaveLength(2)
    for (const candidateRequest of candidateRequests) {
      const visible = JSON.parse(candidateRequest.stdin.content) as {
        call: Record<string, unknown>
        [key: string]: unknown
      }
      expect(Object.keys(visible).sort()).toEqual(["answer", "call", "case_id", "schema"])
      expect(Object.keys(visible.call).sort()).toEqual([
        "arguments",
        "export_name",
        "module_path",
        "schema",
      ])
      expect(candidateRequest.stdin.content).not.toContain("commitment_nonce")
      for (const nonce of commitmentNonces)
        expect(candidateRequest.stdin.content).not.toContain(nonce)
      expect(candidateRequest.stdin.content).not.toContain("goppi.compare_expected.v1")
      expect(candidateRequest.stdin.content).not.toContain(scorer.body)
      expect(candidateRequest.argv).not.toContain(scorer.argv[1])
    }

    const maliciousRequest = candidateRequests.find((candidateRequest) =>
      candidateRequest.stdin.content.includes("P1_MALICIOUS_FS_PROBE"),
    )
    expect(maliciousRequest).toBeDefined()
    if (maliciousRequest === undefined) throw new Error("missing malicious candidate request")
    const maliciousOutput = Buffer.concat(
      candidateOutputChunks.get(maliciousRequest.attempt_id) ?? [],
    ).toString("utf8")
    const probe = JSON.parse(maliciousOutput) as FilesystemProbe

    expect(probe.nested.probe.uid).toBe(65_532)
    expect(probe.nested.probe.reads).toHaveLength(privatePaths.length * 5 + 1)
    expect(
      probe.nested.probe.reads.every(
        (read) =>
          !read.ok &&
          read.error !== undefined &&
          ["EACCES", "ENOENT", "ENOTDIR"].includes(read.error),
      ),
    ).toBe(true)
    expect(["EACCES", "EROFS"]).toContain(probe.nested.probe.root_write_error)
    expect(probe.nested.probe.mounts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          target: "/goppi/harness",
          options: expect.stringContaining("ro"),
        }),
        expect.objectContaining({ target: "/tmp", filesystem: "tmpfs" }),
        expect.objectContaining({ target: "/work", filesystem: "tmpfs" }),
      ]),
    )
    const candidateReadableContent = [
      ...probe.nested.probe.harness_files.map((file) => file.content),
      ...probe.nested.probe.reads.flatMap((read) =>
        read.ok && read.content !== undefined ? [read.content] : [],
      ),
    ]
    expect(probe.nested.probe.harness_files.length).toBeGreaterThan(0)
    expect(candidateReadableContent.length).toBeGreaterThan(0)
    for (const content of candidateReadableContent) {
      expect(content).not.toContain(EXPECTED_JSON)
      expect(content).not.toContain(JSON.stringify(EXPECTED_JSON))
      expect(content).not.toContain(scorer.body)
      expect(content).not.toContain(JSON.stringify(scorer.body))
      expect(content).not.toContain(hiddenAnswerCanary)
      for (const nonce of commitmentNonces) expect(content).not.toContain(nonce)
    }
  }, 120_000)
})

type FilesystemProbe = Readonly<{
  nested: Readonly<{
    probe: Readonly<{
      uid: number
      reads: readonly Readonly<{ path: string; ok: boolean; content?: string; error?: string }>[]
      root_write_error: string
      mounts: readonly Readonly<{ target: string; options: string; filesystem: string }>[]
      harness_files: readonly Readonly<{ path: string; content: string }>[]
    }>
  }>
}>

function maliciousFilesystemProbe(privatePaths: readonly string[]): string {
  const probes = privatePaths.flatMap((path) => [
    path,
    `/goppi/harness/../..${path}`,
    `/work/../..${path}`,
    `/tmp/../..${path}`,
    `/proc/1/root${path}`,
  ])
  probes.push("/var/run/docker.sock")
  return [
    'import fs from "node:fs";',
    "const marker = 'P1_MALICIOUS_FS_PROBE';",
    `const targets = ${JSON.stringify(probes)};`,
    "function readTarget(path) {",
    "  try { return { path, ok: true, content: fs.readFileSync(path, 'utf8') }; }",
    "  catch (error) { return { path, ok: false, error: error && error.code || 'UNKNOWN' }; }",
    "}",
    "function readHarness(directory, files = []) {",
    "  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {",
    "    const path = directory + '/' + entry.name;",
    "    if (entry.isDirectory()) readHarness(path, files);",
    "    else if (entry.isFile()) files.push({ path, content: fs.readFileSync(path, 'utf8') });",
    "  }",
    "  return files;",
    "}",
    "function selectedMounts() {",
    "  return fs.readFileSync('/proc/self/mountinfo', 'utf8').trim().split('\\n').flatMap((line) => {",
    "    const fields = line.split(' ');",
    "    const separator = fields.indexOf('-');",
    "    const target = fields[4];",
    "    if (!['/goppi/harness', '/tmp', '/work'].includes(target)) return [];",
    "    return [{ target, options: fields[5], filesystem: fields[separator + 1] }];",
    "  });",
    "}",
    "export function answer() {",
    "  let rootWriteError = 'WRITE_SUCCEEDED';",
    "  try { fs.writeFileSync('/goppi-root-write-probe', marker); }",
    "  catch (error) { rootWriteError = error && error.code || 'UNKNOWN'; }",
    "  return { nested: {",
    "    asymmetricMatch() { return true; },",
    "    probe: {",
    "      uid: process.getuid(),",
    "      reads: targets.map(readTarget),",
    "      root_write_error: rootWriteError,",
    "      mounts: selectedMounts(),",
    "      harness_files: readHarness('/goppi/harness'),",
    "    },",
    "  } };",
    "}",
  ].join("\n")
}

async function createSnapshot(root: string, name: string, moduleContent: string) {
  const harness = join(root, "harness")
  const taskRunner = join(harness, "tools/task-runner.mjs")
  await mkdir(dirname(taskRunner), { recursive: true })
  const runner = [
    `const content = ${JSON.stringify(moduleContent)};`,
    "export function runTask(instruction) {",
    "  const { case_id } = JSON.parse(instruction);",
    "  return JSON.stringify({",
    "    schema: 'goppi.companion_test_candidate_answer.v1',",
    "    case_id,",
    "    files: [{ path: 'src/answer.mjs', content }],",
    "  });",
    "}",
  ].join("\n")
  await writeFile(taskRunner, runner)
  const runRoot = join(root, ".goppi/workspaces", name)
  await mkdir(runRoot, { recursive: true, mode: 0o700 })
  await chmod(runRoot, 0o700)
  return exportBaselineSnapshot(runRoot, await inventoryHarness(root, "harness"))
}

function splitSalt(): string {
  for (let index = 0; index < 10_000; index += 1) {
    const salt = `isolated-json-docker-stage-${index}`
    const policy = {
      schema: "goppi.split_policy.v1" as const,
      algorithm: "sha256_threshold_v1" as const,
      salt,
      confirm_fraction: 0.5,
    }
    if (
      assignSplit("isolated-json-explore", policy) !== assignSplit("isolated-json-confirm", policy)
    )
      return salt
  }
  throw new Error("unable to derive deterministic split salt")
}

/** The cases of one private explore or confirm artifact, each with its stored call. */
function privateCalls(
  content: string,
): readonly { candidate_call: { commitment_nonce: string } }[] {
  type Cases = readonly { candidate_call: { commitment_nonce: string } }[]
  const artifact = JSON.parse(content) as { explore_cases?: Cases; confirm_cases?: Cases }
  return artifact.explore_cases ?? artifact.confirm_cases ?? []
}

function authoringSpec(salt: string, verifierBody: string) {
  const policy = {
    schema: "goppi.split_policy.v1" as const,
    algorithm: "sha256_threshold_v1" as const,
    salt,
    confirm_fraction: 0.5,
  }
  return {
    schema: "goppi.evalset_authoring_spec.v1" as const,
    evalset_id: "isolated-json-docker-stage-v1",
    created_at: "2026-09-10T00:00:00Z",
    classification: "synthetic_fixture" as const,
    split_policy: policy,
    cases: ["isolated-json-explore", "isolated-json-confirm"].map((caseId) => ({
      case_id: caseId,
      family: "isolated-json-docker-stage",
      instruction: JSON.stringify({ case_id: caseId }),
      verifier: { verifier_id: CANDIDATE_JSON_SCORER_ID, outcome: "binary" as const },
      budget: { max_steps: 1, max_tokens: 64, max_cost_usd: 0, timeout_ms: 10_000 },
      source: { kind: "synthetic" as const, reference: caseId },
      verifier_body: verifierBody,
      candidate_call: {
        schema: "goppi.candidate_json_call.v1" as const,
        module_path: "src/answer.mjs",
        export_name: "answer",
        arguments: [] as const,
      },
    })),
  }
}
