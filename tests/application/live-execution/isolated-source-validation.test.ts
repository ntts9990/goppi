import { createHash } from "node:crypto"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"
import { candidateOutputRequest } from "../../../src/application/live-execution/arm-requests.js"
import {
  EvaluationUnitIdentitySchema,
  sealPreparedCase,
} from "../../../src/application/live-execution/evaluation-checkpoint-contracts.js"
import { writeScorerSettlementCheckpoint } from "../../../src/application/live-execution/evaluation-checkpoint-store.js"
import { createIsolatedEvidencePort } from "../../../src/application/live-execution/isolated-evidence-port.js"
import {
  auditIsolatedArmInventory,
  auditIsolatedArmInventoryFromObservations,
  verifyPreparedRunnerSources,
  verifyProducerFailureSource,
  verifyProducerOutputSource,
  verifyScoredIsolatedSource,
  verifyScorerSettlementSource,
} from "../../../src/application/live-execution/isolated-source-validation.js"
import {
  loadLocalObservations,
  recordLocalObservation,
} from "../../../src/application/live-execution/observation-store.js"
import {
  sealProducerFailureV2,
  sealProducerFailureV3,
} from "../../../src/application/live-execution/producer-failure-checkpoint.js"
import { sealProducerOutputV2 } from "../../../src/application/live-execution/producer-output-checkpoint.js"
import { loadLocalRunInventories } from "../../../src/application/live-execution/run-inventories.js"
import {
  createLocalRunReservation,
  reserveLocalRun,
} from "../../../src/application/live-execution/run-store.js"
import { sealScorerSettlement } from "../../../src/application/live-execution/scorer-settlement.js"
import { calculateLengthPrefixedSha256 } from "../../../src/content-addressing/length-prefixed-sha256.js"
import { calculateCandidateJsonCallDigest } from "../../../src/evalset/candidate-call-contracts.js"
import { calculateRepeatRunId } from "../../../src/measurement/repeat-evidence.js"
import {
  type DockerProcessReceipt,
  type DockerProcessRequestV2,
  sealDockerProcessReceipt,
  validateDockerProcessRequest,
} from "../../../src/runtime/docker-contracts.js"
import { DIGEST_A, DIGEST_B } from "../../contracts/fixtures.js"
import { capturedOutput } from "../../runtime/captured-output.js"
import { dockerObservationRequest } from "./docker-observation-fixture.js"
import {
  PREPARED_CASE_TEST_KEY as key,
  preparedCaseFixture,
} from "./evaluation-checkpoint-fixtures.js"
import { producerOutputFixture } from "./producer-output-fixture.js"
import { SCORER_CANDIDATE_CALL, scorerSettlementFixture } from "./scorer-settlement-fixture.js"

const roots = new Set<string>()
const attemptId = "c".repeat(64)
const producerAttemptId = "d".repeat(64)
const call = SCORER_CANDIDATE_CALL
const candidateAnswer = JSON.stringify({
  schema: "goppi.companion_test_candidate_answer.v1",
  case_id: "case-001",
  files: [{ path: call.module_path, content: "export function answer() { return { value: 1 } }" }],
})
const requestInput = {
  runner: { image_repo_digest: `node@${DIGEST_A}` },
  resources: {
    workload_timeout_ms: 60_000,
    docker_cli_timeout_ms: 30_000,
    output_bytes: 65_536,
    memory_bytes: 134_217_728,
    cpu_count: 1,
    pids: 64,
    tmpfs_bytes: 16_777_216,
    work_tmpfs_bytes: 16_777_216,
  },
  harness: {
    bind: {
      source_leaf_relative: ".goppi/workspaces/test/candidate",
      source_digest: DIGEST_A,
      target: "/goppi/harness" as const,
      mode: "readonly" as const,
    },
  },
}
const evalCase = {
  budget: { max_steps: 10, max_tokens: 100, max_cost_usd: 1, timeout_ms: 1_000 },
}
const reservation = createLocalRunReservation({
  schema: "goppi.local_run_reservation.v3",
  backend: "docker",
  alias: "isolated-source",
  plan_digest: DIGEST_A,
  execution_identity_digest: DIGEST_A,
  run_id: DIGEST_A,
  workspace_namespace: "b".repeat(64),
  baseline_snapshot_digest: DIGEST_A,
  candidate_snapshot_digest: DIGEST_A,
  result_contract: { schema: "goppi.local_run_result.v4", holdout_exposure: "prohibited" },
})
if (reservation.schema !== "goppi.local_run_reservation.v3")
  throw new Error("fixture requires a current reservation")

function credentialScan(receipt: DockerProcessReceipt) {
  if (receipt.stdout_digest === null || receipt.stderr_digest === null)
    throw new Error("fixture receipt lacks stream digests")
  return {
    policy: "goppi.credential_leak_scan.v1" as const,
    passed: true as const,
    source: "producer_stdout_stderr" as const,
    producer_receipt_digest: receipt.content_digest,
    stdout_digest: receipt.stdout_digest,
    stderr_digest: receipt.stderr_digest,
    credential_count: 0,
    credential_set_tag: DIGEST_A,
  }
}

afterEach(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true })
  roots.clear()
})

async function fixture(record = true) {
  const root = await mkdtemp(join(tmpdir(), "goppi-isolated-runner-source-"))
  roots.add(root)
  await reserveLocalRun(root, reservation, key, null)
  const { schema: _oldSchema, ...base } = dockerObservationRequest({
    attempt_id: attemptId,
    operation: "runner",
  })
  const request: DockerProcessRequestV2 = {
    ...base,
    schema: "goppi.docker_process_request.v2",
    harness_snapshot: {
      source_leaf_relative: ".goppi/workspaces/test/candidate",
      source_digest: DIGEST_A,
      target: "/goppi/harness",
      mode: "readonly",
    },
    work_tmpfs_bytes: 16_777_216,
    private_environment_names: [],
  }
  const validated = validateDockerProcessRequest(request)
  if (!validated.ok) throw new Error("fixture request must be valid")
  const receipt = sealDockerProcessReceipt({
    schema: "goppi.docker_process_receipt.v1",
    evidence_class: "trusted_local_operator_observation",
    attempt_id: attemptId,
    request_digest: validated.requestDigest,
    image_repo_digest: request.image_repo_digest,
    image_id: DIGEST_B,
    platform: "linux",
    architecture: "arm64",
    container_id: "a".repeat(64),
    termination_reason: "completed",
    exit_code: 0,
    oom_killed: false,
    output_available: true,
    stdout_digest: DIGEST_A,
    stderr_digest: DIGEST_B,
    observed_started_at: "2026-09-10T00:00:00.000Z",
    observed_finished_at: "2026-09-10T00:00:01.000Z",
    duration_ms: 1_000,
  })
  const prepared = sealPreparedCase(
    preparedCaseFixture({
      runner_attempt_id: attemptId,
      runner_request_digest: validated.requestDigest,
      runner_receipt_digest: receipt.content_digest,
    }),
    key,
  )
  if (record)
    await recordLocalObservation(
      root,
      reservation,
      { stage: "held_in", variant: "candidate", case_id: "case-001", operation: "runner", receipt },
      key,
    )
  return { root, request, receipt, prepared }
}

function verify(input: Awaited<ReturnType<typeof fixture>>) {
  return verifyPreparedRunnerSources({
    projectRoot: input.root,
    reservation,
    key,
    budget: { remainingBytes: 8 * 1_024 * 1_024 },
    preparedCases: [input.prepared],
    runnerRequests: [input.request],
  })
}

async function producerFixture(record = true, stdoutDigest?: string, rawSha256?: string) {
  const base = await fixture()
  const prepared = sealPreparedCase(
    preparedCaseFixture({
      answer: candidateAnswer,
      candidate_call_digest: calculateCandidateJsonCallDigest(call),
      runner_attempt_id: attemptId,
      runner_request_digest: base.prepared.runner_request_digest,
      runner_receipt_digest: base.receipt.content_digest,
    }),
    key,
  )
  const privateCase = { case_id: "case-001", candidate_call: call }
  const request = candidateOutputRequest(
    requestInput,
    privateCase,
    evalCase,
    candidateAnswer,
    producerAttemptId,
  )
  const validated = validateDockerProcessRequest(request)
  if (!validated.ok) throw new Error("producer fixture request must be valid")
  const outputText = '{"value":10e-1}'
  const producerOutput = capturedOutput(outputText)
  const { content_digest: _oldDigest, ...receiptPayload } = base.receipt
  const receipt = sealDockerProcessReceipt({
    ...receiptPayload,
    attempt_id: producerAttemptId,
    request_digest: validated.requestDigest,
    stdout_digest: stdoutDigest ?? producerOutput.stdout.digest("stdout"),
    stderr_digest: producerOutput.stderr.digest("stderr"),
  })
  const { schema: _schema, ...producerV1 } = producerOutputFixture({
    prepared_case_digest: prepared.content_digest,
    candidate_call_digest: prepared.candidate_call_digest,
    producer_attempt_id: producerAttemptId,
    producer_request_digest: validated.requestDigest,
    producer_receipt_digest: receipt.content_digest,
  })
  const producer = sealProducerOutputV2(
    {
      ...producerV1,
      schema: "goppi.isolated_json_producer_output.v2",
      credential_scan: credentialScan(receipt),
    },
    key,
  )
  if (record)
    await recordLocalObservation(
      base.root,
      reservation,
      {
        stage: "held_in",
        variant: "candidate",
        case_id: "case-001",
        operation: "candidate_output",
        receipt,
        raw_stdout: {
          bytes: producer.raw_stdout_bytes,
          sha256: rawSha256 ?? producer.raw_stdout_sha256,
        },
      },
      key,
    )
  return {
    ...base,
    prepared,
    producer,
    privateCase,
    producerRequest: request,
    producerReceipt: receipt,
  }
}

function verifyProducer(input: Awaited<ReturnType<typeof producerFixture>>) {
  return verifyProducerOutputSource({
    projectRoot: input.root,
    reservation,
    key,
    budget: { remainingBytes: 8 * 1_024 * 1_024 },
    prepared: input.prepared,
    producer: input.producer,
    privateCase: input.privateCase,
    evalCase,
    requestInput,
  })
}

describe("isolated runner source inventory", () => {
  it("accepts one authenticated observation bound to the reconstructed request and checkpoint", async () => {
    await expect(verify(await fixture())).resolves.toBeUndefined()
  })

  it("keeps absent, mismatched and corrupted observations distinct", async () => {
    const absent = await fixture(false)
    await expect(verify(absent)).rejects.toThrow("ISOLATED_RUNNER_SOURCE_MISSING")

    const wrong = await fixture()
    const changed = sealPreparedCase(
      preparedCaseFixture({
        runner_attempt_id: attemptId,
        runner_request_digest: DIGEST_A,
        runner_receipt_digest: wrong.receipt.content_digest,
      }),
      key,
    )
    await expect(verify({ ...wrong, prepared: changed })).rejects.toThrow(
      "ISOLATED_RUNNER_SOURCE_MISMATCH",
    )

    const corrupt = await fixture()
    const path = join(
      corrupt.root,
      ".goppi/runs",
      DIGEST_A.slice(7),
      "docker-observations",
      `${attemptId}.json`,
    )
    const bytes = await readFile(path, "utf8")
    const tampered = bytes.replace('"case_id":"case-001"', '"case_id":"case-002"')
    expect(tampered).not.toBe(bytes)
    await writeFile(path, tampered)
    await expect(verify(corrupt)).rejects.toThrow("LOCAL_OBSERVATION_AUTHENTICATION_FAILED")
  })

  it("does not accept a legacy single-run observation for a repeated unit", async () => {
    const input = await fixture()
    const repeated = sealPreparedCase(
      preparedCaseFixture({
        repeat_count: 2,
        repeat_index: 1,
        runner_attempt_id: attemptId,
        runner_request_digest: input.prepared.runner_request_digest,
        runner_receipt_digest: input.receipt.content_digest,
      }),
      key,
    )
    await expect(verify({ ...input, prepared: repeated })).rejects.toThrow(
      "ISOLATED_RUNNER_SOURCE_MISSING",
    )
  })
})

describe("isolated evidence port", () => {
  it("allows a recorded runner receipt with no preparation before later cases start", async () => {
    const input = await fixture()
    const port = createIsolatedEvidencePort({
      projectRoot: input.root,
      reservation,
      key,
      readBudget: { remainingBytes: 8 * 1_024 * 1_024 },
    })
    await expect(
      port.readPrepared(input.prepared, input.request, ["case-001", "case-002"]),
    ).resolves.toBeUndefined()
  })

  it("writes and restores a prepared case only against the authenticated runner observation", async () => {
    const input = await fixture()
    const port = createIsolatedEvidencePort({
      projectRoot: input.root,
      reservation,
      key,
      readBudget: { remainingBytes: 8 * 1_024 * 1_024 },
    })
    const { content_digest: _digest, authentication_tag: _tag, ...payload } = input.prepared
    await expect(port.writePrepared(payload, input.request)).resolves.toEqual(input.prepared)
    await expect(port.readPrepared(input.prepared, input.request, ["case-001"])).resolves.toEqual(
      input.prepared,
    )
    await expect(
      port.readPrepared(
        input.prepared,
        {
          ...input.request,
          stdin: { ...input.request.stdin, content: "changed instruction" },
        },
        ["case-001"],
      ),
    ).rejects.toThrow("ISOLATED_RUNNER_SOURCE_MISMATCH")
  })

  it("does not publish a checkpoint when the runner observation is missing", async () => {
    const input = await fixture(false)
    const port = createIsolatedEvidencePort({
      projectRoot: input.root,
      reservation,
      key,
      readBudget: { remainingBytes: 8 * 1_024 * 1_024 },
    })
    const { content_digest: _digest, authentication_tag: _tag, ...payload } = input.prepared
    await expect(port.writePrepared(payload, input.request)).rejects.toThrow(
      "ISOLATED_RUNNER_SOURCE_MISSING",
    )
    await expect(
      port.readPrepared(input.prepared, input.request, ["case-001"]),
    ).resolves.toBeUndefined()
  })

  it("rejects missing preparation after a downstream verifier was already observed", async () => {
    const input = await fixture()
    const downstreamRequest = dockerObservationRequest({
      attempt_id: "e".repeat(64),
      operation: "verifier",
    })
    const validated = validateDockerProcessRequest(downstreamRequest)
    if (!validated.ok) throw new Error("downstream fixture request must be valid")
    const { content_digest: _digest, ...receiptPayload } = input.receipt
    const receipt = sealDockerProcessReceipt({
      ...receiptPayload,
      attempt_id: downstreamRequest.attempt_id,
      request_digest: validated.requestDigest,
    })
    await recordLocalObservation(
      input.root,
      reservation,
      {
        stage: "held_in",
        variant: "candidate",
        case_id: "case-001",
        operation: "verifier",
        receipt,
      },
      key,
    )
    const port = createIsolatedEvidencePort({
      projectRoot: input.root,
      reservation,
      key,
      readBudget: { remainingBytes: 8 * 1_024 * 1_024 },
    })
    await expect(port.readPrepared(input.prepared, input.request, ["case-001"])).rejects.toThrow(
      "ISOLATED_PREPARED_HISTORY_CONFLICT",
    )
  })

  it("rejects missing preparation when a later case already has a runner receipt", async () => {
    const input = await fixture()
    const laterRequest = dockerObservationRequest({
      attempt_id: "e".repeat(64),
      operation: "runner",
    })
    const validated = validateDockerProcessRequest(laterRequest)
    if (!validated.ok) throw new Error("later runner request must be valid")
    const { content_digest: _digest, ...receiptPayload } = input.receipt
    const receipt = sealDockerProcessReceipt({
      ...receiptPayload,
      attempt_id: laterRequest.attempt_id,
      request_digest: validated.requestDigest,
    })
    await recordLocalObservation(
      input.root,
      reservation,
      { stage: "held_in", variant: "candidate", case_id: "case-002", operation: "runner", receipt },
      key,
    )
    const port = createIsolatedEvidencePort({
      projectRoot: input.root,
      reservation,
      key,
      readBudget: { remainingBytes: 8 * 1_024 * 1_024 },
    })
    await expect(
      port.readPrepared(input.prepared, input.request, ["case-001", "case-002"]),
    ).rejects.toThrow("ISOLATED_PREPARED_HISTORY_CONFLICT")
  })

  it("records raw candidate output and publishes a producer checkpoint only after its observation", async () => {
    const input = await producerFixture(false)
    const port = createIsolatedEvidencePort({
      projectRoot: input.root,
      reservation,
      key,
      readBudget: { remainingBytes: 8 * 1_024 * 1_024 },
    })
    const material = {
      prepared: input.prepared,
      privateCase: input.privateCase,
      evalCase,
      requestInput,
    }
    await expect(
      port.inspectProducer(input.producer, material, input.producerRequest, "e".repeat(64)),
    ).resolves.toEqual({
      kind: "not_started",
    })
    const {
      content_digest: _digest,
      authentication_tag: _tag,
      schema: _schema,
      ...producerPayload
    } = input.producer
    const payload = producerPayload
    const firstScan = port.scanProducerOutput(
      {},
      capturedOutput(input.producer.output_text),
      input.producerReceipt,
    )
    if (firstScan.status !== "clean") throw new Error("fixture scan did not pass")
    await expect(port.writeProducer(payload, material, firstScan.handle)).rejects.toThrow(
      "ISOLATED_PRODUCER_SOURCE_MISSING",
    )
    await expect(port.writeProducer(payload, material, firstScan.handle)).rejects.toThrow(
      "ISOLATED_PRODUCER_SCAN_HANDLE_INVALID",
    )
    await port.recordCandidateOutput(input.producer, input.producerRequest, input.producerReceipt, {
      bytes: input.producer.raw_stdout_bytes,
      sha256: input.producer.raw_stdout_sha256,
    })
    await expect(
      port.inspectProducer(input.producer, material, input.producerRequest, "e".repeat(64)),
    ).resolves.toEqual({
      kind: "receipt_only",
      receipt: input.producerReceipt,
    })
    const secondScan = port.scanProducerOutput(
      {},
      capturedOutput(input.producer.output_text),
      input.producerReceipt,
    )
    if (secondScan.status !== "clean") throw new Error("fixture scan did not pass")
    const checkpoint = await port.writeProducer(payload, material, secondScan.handle)
    expect(checkpoint).toMatchObject({ schema: "goppi.isolated_json_producer_output.v2" })
    await expect(
      port.inspectProducer(input.producer, material, input.producerRequest, "e".repeat(64)),
    ).resolves.toEqual({
      kind: "completed",
      checkpoint,
    })
  })

  it("refuses a caller-assembled credential scan pass at the producer writer", async () => {
    const input = await producerFixture(false)
    const port = createIsolatedEvidencePort({
      projectRoot: input.root,
      reservation,
      key,
      readBudget: { remainingBytes: 8 * 1_024 * 1_024 },
    })
    await port.recordCandidateOutput(input.producer, input.producerRequest, input.producerReceipt, {
      bytes: input.producer.raw_stdout_bytes,
      sha256: input.producer.raw_stdout_sha256,
    })
    const {
      content_digest: _digest,
      authentication_tag: _tag,
      credential_scan: _scan,
      schema: _schema,
      ...payload
    } = input.producer
    await expect(
      port.writeProducer(
        payload,
        {
          prepared: input.prepared,
          privateCase: input.privateCase,
          evalCase,
          requestInput,
        },
        {},
      ),
    ).rejects.toThrow("ISOLATED_PRODUCER_SCAN_HANDLE_INVALID")
  })
})

describe("isolated producer source inventory", () => {
  it("binds accepted JSON to the approved call, rebuilt request and authenticated stdout receipt", async () => {
    await expect(verifyProducer(await producerFixture())).resolves.toBeUndefined()
  })

  it("keeps missing observation, changed call and decoded stdout mismatch distinct", async () => {
    await expect(verifyProducer(await producerFixture(false))).rejects.toThrow(
      "ISOLATED_PRODUCER_SOURCE_MISSING",
    )
    const changedCall = await producerFixture()
    await expect(
      verifyProducerOutputSource({
        projectRoot: changedCall.root,
        reservation,
        key,
        budget: { remainingBytes: 8 * 1_024 * 1_024 },
        prepared: changedCall.prepared,
        producer: changedCall.producer,
        privateCase: {
          case_id: "case-001",
          candidate_call: { ...call, module_path: "src/other.mjs" },
        },
        evalCase,
        requestInput,
      }),
    ).rejects.toThrow("ISOLATED_PRODUCER_SOURCE_MISMATCH")
    await expect(verifyProducer(await producerFixture(true, DIGEST_A))).rejects.toThrow(
      "ISOLATED_PRODUCER_SOURCE_MISMATCH",
    )
    await expect(verifyProducer(await producerFixture(true, undefined, DIGEST_A))).rejects.toThrow(
      "ISOLATED_PRODUCER_SOURCE_MISMATCH",
    )
  })

  it("binds a producer failure's raw stdout to its receipt by the bytes, never their decoding", async () => {
    // Not UTF-8: a lone continuation byte, 0xFF, and a three-byte character cut at the end.
    const raw = Buffer.from("80ffe282", "hex")
    const verify = async (stdoutDigest: string) => {
      const input = await producerFixture(false, stdoutDigest)
      const failure = sealProducerFailureV2(
        {
          schema: "goppi.isolated_json_producer_failure.v2",
          run_id: input.prepared.run_id,
          stage: input.prepared.stage,
          stage_input_digest: input.prepared.stage_input_digest,
          repeat_count: input.prepared.repeat_count,
          repeat_index: input.prepared.repeat_index,
          evidence_run_id: input.prepared.evidence_run_id,
          arm: input.prepared.arm,
          case_id: input.prepared.case_id,
          evalset_digest: input.prepared.evalset_digest,
          candidate_call_digest: input.prepared.candidate_call_digest,
          prepared_case_digest: input.prepared.content_digest,
          producer_attempt_id: producerAttemptId,
          producer_request_digest: input.producerReceipt.request_digest,
          producer_receipt_digest: input.producerReceipt.content_digest,
          detail: "candidate_output_invalid",
          raw_stdout_base64: raw.toString("base64"),
          raw_stdout_bytes: raw.byteLength,
          raw_stdout_sha256: `sha256:${createHash("sha256").update(raw).digest("hex")}`,
          credential_scan: credentialScan(input.producerReceipt),
        },
        key,
      )
      await recordLocalObservation(
        input.root,
        reservation,
        {
          stage: "held_in",
          variant: "candidate",
          case_id: "case-001",
          operation: "candidate_output",
          receipt: input.producerReceipt,
          raw_stdout: { bytes: failure.raw_stdout_bytes, sha256: failure.raw_stdout_sha256 },
        },
        key,
      )
      return verifyProducerFailureSource({
        projectRoot: input.root,
        reservation,
        key,
        budget: { remainingBytes: 8 * 1_024 * 1_024 },
        prepared: input.prepared,
        producer: failure,
        privateCase: input.privateCase,
        evalCase,
        requestInput,
      })
    }
    // The receipt hashes the bytes the producer wrote.
    await expect(verify(rawStdoutDigest(raw))).resolves.toBeUndefined()
    // A digest of their replacement-character decoding names other bytes.
    await expect(
      verify(
        calculateLengthPrefixedSha256(["goppi:docker-stdout:v1", new TextDecoder().decode(raw)]),
      ),
    ).rejects.toThrow("ISOLATED_PRODUCER_SOURCE_MISMATCH")
  })

  it("binds a producer failure over the cap to its receipt by the scan, with no raw stdout observed", async () => {
    const raw = Buffer.from(JSON.stringify({ value: "a".repeat(64 * 1_024) }))
    const verify = async (observedRaw: Readonly<{ bytes: number; sha256: string }> | undefined) => {
      const input = await producerFixture(false, rawStdoutDigest(raw))
      const failure = sealProducerFailureV3(
        {
          schema: "goppi.isolated_json_producer_failure.v3",
          run_id: input.prepared.run_id,
          stage: input.prepared.stage,
          stage_input_digest: input.prepared.stage_input_digest,
          repeat_count: input.prepared.repeat_count,
          repeat_index: input.prepared.repeat_index,
          evidence_run_id: input.prepared.evidence_run_id,
          arm: input.prepared.arm,
          case_id: input.prepared.case_id,
          evalset_digest: input.prepared.evalset_digest,
          candidate_call_digest: input.prepared.candidate_call_digest,
          prepared_case_digest: input.prepared.content_digest,
          producer_attempt_id: producerAttemptId,
          producer_request_digest: input.producerReceipt.request_digest,
          producer_receipt_digest: input.producerReceipt.content_digest,
          detail: "candidate_output_invalid",
          raw_stdout_bytes: raw.byteLength,
          raw_stdout_sha256: `sha256:${createHash("sha256").update(raw).digest("hex")}`,
          credential_scan: credentialScan(input.producerReceipt),
        },
        key,
      )
      await recordLocalObservation(
        input.root,
        reservation,
        {
          stage: "held_in",
          variant: "candidate",
          case_id: "case-001",
          operation: "candidate_output",
          receipt: input.producerReceipt,
          ...(observedRaw === undefined ? {} : { raw_stdout: observedRaw }),
        },
        key,
      )
      return verifyProducerFailureSource({
        projectRoot: input.root,
        reservation,
        key,
        budget: { remainingBytes: 8 * 1_024 * 1_024 },
        prepared: input.prepared,
        producer: failure,
        privateCase: input.privateCase,
        evalCase,
        requestInput,
      })
    }
    await expect(verify(undefined)).resolves.toBeUndefined()
    // An observation that kept raw stdout names output within the cap, which keeps its bytes.
    await expect(verify({ bytes: 2, sha256: DIGEST_A })).rejects.toThrow(
      "ISOLATED_PRODUCER_SOURCE_MISMATCH",
    )
  })
})

/** The receipt's framed stdout digest, computed over raw bytes independently of the code. */
function rawStdoutDigest(raw: Uint8Array): string {
  const domain = "goppi:docker-stdout:v1"
  const hash = createHash("sha256")
  hash.update(`${Buffer.byteLength(domain)}:${domain}${raw.byteLength}:`)
  hash.update(raw)
  return `sha256:${hash.digest("hex")}`
}

describe("isolated scorer source inventory", () => {
  it("requires the recorded verifier receipt for an authenticated settlement", async () => {
    const base = await fixture(false)
    const context = scorerSettlementFixture()
    const settlement = sealScorerSettlement(context, key)
    const options = {
      projectRoot: base.root,
      reservation,
      key,
      budget: { remainingBytes: 8 * 1_024 * 1_024 },
      context,
      settlement,
    }
    await expect(verifyScorerSettlementSource(options)).rejects.toThrow(
      "ISOLATED_SCORER_SOURCE_MISSING",
    )
    await recordLocalObservation(
      base.root,
      reservation,
      {
        stage: context.producer.stage,
        variant: context.producer.arm,
        case_id: context.producer.case_id,
        operation: "verifier",
        receipt: context.scorer_receipt,
      },
      key,
    )
    await expect(verifyScorerSettlementSource(options)).resolves.toBeUndefined()
  })

  it("does not treat an authenticated runner-labelled receipt as scorer evidence", async () => {
    const base = await fixture(false)
    const context = scorerSettlementFixture()
    const settlement = sealScorerSettlement(context, key)
    await recordLocalObservation(
      base.root,
      reservation,
      {
        stage: context.producer.stage,
        variant: context.producer.arm,
        case_id: context.producer.case_id,
        operation: "runner",
        receipt: context.scorer_receipt,
      },
      key,
    )
    await expect(
      verifyScorerSettlementSource({
        projectRoot: base.root,
        reservation,
        key,
        budget: { remainingBytes: 8 * 1_024 * 1_024 },
        context,
        settlement,
      }),
    ).rejects.toThrow("ISOLATED_SCORER_SOURCE_MISSING")
  })
})

async function scoredFixture(omit?: "runner" | "candidate_output" | "verifier") {
  const base = await fixture(false)
  const original = scorerSettlementFixture()
  const prepared = sealPreparedCase(
    preparedCaseFixture({
      answer: candidateAnswer,
      evalset_digest: original.prepared.evalset_digest,
      candidate_call_digest: original.prepared.candidate_call_digest,
      verifier_digest: original.prepared.verifier_digest,
      runner_attempt_id: attemptId,
      runner_request_digest: base.prepared.runner_request_digest,
      runner_receipt_digest: base.receipt.content_digest,
    }),
    key,
  )
  const privateCase = { case_id: prepared.case_id, candidate_call: call }
  const producerRequest = candidateOutputRequest(
    requestInput,
    privateCase,
    evalCase,
    candidateAnswer,
    producerAttemptId,
  )
  const validatedProducer = validateDockerProcessRequest(producerRequest)
  if (!validatedProducer.ok) throw new Error("producer request must be valid")
  const outputText = '{"value":10e-1}'
  const { content_digest: _oldDigest, ...baseReceipt } = base.receipt
  const producerReceipt = sealDockerProcessReceipt({
    ...baseReceipt,
    attempt_id: producerAttemptId,
    request_digest: validatedProducer.requestDigest,
    stdout_digest: calculateLengthPrefixedSha256(["goppi:docker-stdout:v1", outputText]),
  })
  const { schema: _schema, ...producerV1 } = producerOutputFixture({
    prepared_case_digest: prepared.content_digest,
    evalset_digest: prepared.evalset_digest,
    candidate_call_digest: prepared.candidate_call_digest,
    producer_attempt_id: producerAttemptId,
    producer_request_digest: validatedProducer.requestDigest,
    producer_receipt_digest: producerReceipt.content_digest,
  })
  const producer = sealProducerOutputV2(
    {
      ...producerV1,
      schema: "goppi.isolated_json_producer_output.v2",
      credential_scan: credentialScan(producerReceipt),
    },
    key,
  )
  const context = { ...original, prepared, prepared_case_set: [prepared], producer }
  const settlement = sealScorerSettlement(context, key)
  if (omit !== "runner")
    await recordLocalObservation(
      base.root,
      reservation,
      {
        stage: "held_in",
        variant: "candidate",
        case_id: prepared.case_id,
        operation: "runner",
        receipt: base.receipt,
      },
      key,
    )
  if (omit !== "candidate_output")
    await recordLocalObservation(
      base.root,
      reservation,
      {
        stage: "held_in",
        variant: "candidate",
        case_id: prepared.case_id,
        operation: "candidate_output",
        receipt: producerReceipt,
        raw_stdout: { bytes: producer.raw_stdout_bytes, sha256: producer.raw_stdout_sha256 },
      },
      key,
    )
  if (omit !== "verifier")
    await recordLocalObservation(
      base.root,
      reservation,
      {
        stage: "held_in",
        variant: "candidate",
        case_id: prepared.case_id,
        operation: "verifier",
        receipt: context.scorer_receipt,
      },
      key,
    )
  return { root: base.root, context, settlement, runnerRequests: [base.request], privateCase }
}

function scoredInput(
  input: Awaited<ReturnType<typeof scoredFixture>>,
  budget: { remainingBytes: number },
) {
  return {
    projectRoot: input.root,
    reservation,
    key,
    budget,
    context: input.context,
    settlement: input.settlement,
    runnerRequests: input.runnerRequests,
    privateCase: input.privateCase,
    evalCase,
    requestInput,
  }
}

describe("complete isolated scored source", () => {
  it("retains an authenticated cancelled scorer as receipt-only evidence", async () => {
    const input = await scoredFixture("verifier")
    const { content_digest: _digest, ...receipt } = input.context.scorer_receipt
    const cancelled = sealDockerProcessReceipt({
      ...receipt,
      termination_reason: "aborted",
      exit_code: 143,
      output_available: false,
      stdout_digest: null,
    })
    const context = { ...input.context, scorer_receipt: cancelled }
    const port = createIsolatedEvidencePort({
      projectRoot: input.root,
      reservation,
      key,
      readBudget: { remainingBytes: 16 * 1_024 * 1_024 },
    })
    const sources = {
      runnerRequests: input.runnerRequests,
      producerMaterial: {
        prepared: context.prepared,
        privateCase: input.privateCase,
        evalCase,
        requestInput,
      },
    }
    await port.recordScorer(context.producer, context.scorer_request, cancelled)
    await expect(port.inspectScorer(context, sources)).resolves.toEqual({
      kind: "receipt_only",
      receipt: cancelled,
    })
  })

  it("publishes and reopens a scorer settlement only after the third authenticated observation", async () => {
    const input = await scoredFixture("verifier")
    const port = createIsolatedEvidencePort({
      projectRoot: input.root,
      reservation,
      key,
      readBudget: { remainingBytes: 16 * 1_024 * 1_024 },
    })
    const sources = {
      runnerRequests: input.runnerRequests,
      producerMaterial: {
        prepared: input.context.prepared,
        privateCase: input.privateCase,
        evalCase,
        requestInput,
      },
    }
    await expect(port.inspectScorer(input.context, sources)).resolves.toEqual({
      kind: "not_started",
    })
    await expect(port.writeScorer(input.context, sources)).rejects.toThrow(
      "ISOLATED_SCORER_SOURCE_MISSING",
    )
    await port.recordScorer(
      input.context.producer,
      input.context.scorer_request,
      input.context.scorer_receipt,
    )
    await expect(port.inspectScorer(input.context, sources)).resolves.toEqual({
      kind: "receipt_only",
      receipt: input.context.scorer_receipt,
    })
    await expect(port.writeScorer(input.context, sources)).resolves.toEqual(input.settlement)
    await expect(port.inspectScorer(input.context, sources)).resolves.toEqual({
      kind: "settled",
      checkpoint: input.settlement,
      receipt: input.context.scorer_receipt,
    })
  })

  it("refuses an orphaned settlement before a scorer can be restarted", async () => {
    const input = await scoredFixture("verifier")
    const port = createIsolatedEvidencePort({
      projectRoot: input.root,
      reservation,
      key,
      readBudget: { remainingBytes: 16 * 1_024 * 1_024 },
    })
    await writeScorerSettlementCheckpoint(input.root, input.context, key, {
      remainingBytes: 16 * 1_024 * 1_024,
    })
    await expect(
      port.inspectScorer(input.context, {
        runnerRequests: input.runnerRequests,
        producerMaterial: {
          prepared: input.context.prepared,
          privateCase: input.privateCase,
          evalCase,
          requestInput,
        },
      }),
    ).rejects.toThrow("ISOLATED_SCORER_SOURCE_MISSING")
  })

  it("uses bounded exact source reads for scorer lookup and settlement verification", async () => {
    const input = await scoredFixture()
    await writeScorerSettlementCheckpoint(input.root, input.context, key, {
      remainingBytes: 16 * 1_024 * 1_024,
    })
    const readBudget = { remainingBytes: 128 * 1_024 }
    const port = createIsolatedEvidencePort({
      projectRoot: input.root,
      reservation,
      key,
      readBudget,
    })
    await expect(
      port.inspectScorer(input.context, {
        runnerRequests: input.runnerRequests,
        producerMaterial: {
          prepared: input.context.prepared,
          privateCase: input.privateCase,
          evalCase,
          requestInput,
        },
      }),
    ).resolves.toMatchObject({ kind: "settled", checkpoint: input.settlement })
    expect(readBudget.remainingBytes).toBeGreaterThan(0)
  })

  it("requires all three authenticated attempts from one inventory read", async () => {
    const input = await scoredFixture()
    const expectedBudget = { remainingBytes: 8 * 1_024 * 1_024 }
    await loadLocalRunInventories(input.root, reservation, key, expectedBudget)
    const budget = { remainingBytes: 8 * 1_024 * 1_024 }
    await expect(verifyScoredIsolatedSource(scoredInput(input, budget))).resolves.toEqual(
      input.settlement,
    )
    expect(budget.remainingBytes).toBe(expectedBudget.remainingBytes)
  })

  it.each([
    ["runner", "ISOLATED_RUNNER_SOURCE_MISSING"],
    ["candidate_output", "ISOLATED_PRODUCER_SOURCE_MISSING"],
    ["verifier", "ISOLATED_SCORER_SOURCE_MISSING"],
  ] as const)("refuses a missing %s observation", async (omitted, reason) => {
    const input = await scoredFixture(omitted)
    await expect(
      verifyScoredIsolatedSource(scoredInput(input, { remainingBytes: 8 * 1_024 * 1_024 })),
    ).rejects.toThrow(reason)
  })
})

describe("isolated arm final inventory audit", () => {
  it("rejects incompatible observation shapes and repeat identity in a repeated arm", async () => {
    const input = await scoredFixture()
    const original = await loadLocalObservations(input.root, reservation.run_id, key)
    const repeatRunId = calculateRepeatRunId({
      runId: reservation.run_id,
      stage: input.context.prepared.stage,
      stageInputDigest: input.context.prepared.stage_input_digest,
      repeatIndex: 0,
    })
    const repeated = original.map((observation) => ({
      ...observation,
      schema: "goppi.local_process_observation.v2" as const,
      repeat_index: 0,
      repeat_run_id: repeatRunId,
    }))
    const identity = EvaluationUnitIdentitySchema.parse({
      run_id: reservation.run_id,
      stage: input.context.prepared.stage,
      stage_input_digest: input.context.prepared.stage_input_digest,
      repeat_count: 2,
      repeat_index: 0,
      evidence_run_id: repeatRunId,
      arm: input.context.prepared.arm,
      case_id: input.context.prepared.case_id,
    })
    const units = [
      {
        caseId: identity.case_id,
        runnerAttemptId: input.context.prepared.runner_attempt_id,
        producerAttemptId: input.context.producer.producer_attempt_id,
        scorerAttemptId: input.context.scorer_request.attempt_id,
      },
    ]
    const audit = (observations: Parameters<typeof auditIsolatedArmInventoryFromObservations>[1]) =>
      auditIsolatedArmInventoryFromObservations({ reservation, identity, units }, observations)
    expect(() => audit(repeated)).not.toThrow()
    const singleRepeat = original[0]
    const wrongRepeat = repeated[0]
    if (singleRepeat === undefined || wrongRepeat === undefined)
      throw new Error("fixture did not record the planned attempts")
    expect(() => audit([...repeated, singleRepeat])).toThrow("ISOLATED_ARM_INVENTORY_MISMATCH")
    expect(() => audit([...repeated, { ...wrongRepeat, repeat_run_id: DIGEST_A }])).toThrow(
      "ISOLATED_ARM_INVENTORY_MISMATCH",
    )
  })

  it("accepts exactly the planned three attempts and rejects missing or extra scorer history", async () => {
    const input = await scoredFixture()
    const audit = (root: string) =>
      auditIsolatedArmInventory({
        projectRoot: root,
        reservation,
        key,
        budget: { remainingBytes: 8 * 1_024 * 1_024 },
        identity: input.context.prepared,
        units: [
          {
            caseId: input.context.prepared.case_id,
            runnerAttemptId: input.context.prepared.runner_attempt_id,
            producerAttemptId: input.context.producer.producer_attempt_id,
            scorerAttemptId: input.context.scorer_request.attempt_id,
          },
        ],
      })
    await expect(audit(input.root)).resolves.toBeUndefined()

    const { content_digest: _digest, ...receipt } = input.context.scorer_receipt
    await recordLocalObservation(
      input.root,
      reservation,
      {
        stage: input.context.prepared.stage,
        variant: input.context.prepared.arm,
        case_id: input.context.prepared.case_id,
        operation: "verifier",
        receipt: sealDockerProcessReceipt({ ...receipt, attempt_id: "f".repeat(64) }),
      },
      key,
    )
    await expect(audit(input.root)).rejects.toThrow("ISOLATED_ARM_INVENTORY_MISMATCH")
    const missing = await scoredFixture("verifier")
    await expect(
      auditIsolatedArmInventory({
        projectRoot: missing.root,
        reservation,
        key,
        budget: { remainingBytes: 8 * 1_024 * 1_024 },
        identity: missing.context.prepared,
        units: [
          {
            caseId: missing.context.prepared.case_id,
            runnerAttemptId: missing.context.prepared.runner_attempt_id,
            producerAttemptId: missing.context.producer.producer_attempt_id,
            scorerAttemptId: missing.context.scorer_request.attempt_id,
          },
        ],
      }),
    ).rejects.toThrow("ISOLATED_ARM_INVENTORY_MISMATCH")
  })
})
