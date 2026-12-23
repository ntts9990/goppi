import { describe, expect, it } from "vitest"

import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../src/content-addressing/length-prefixed-sha256.js"
import { TASK_WORLD_ACCEPTANCE_OUTPUT_LIMIT_BYTES } from "../../src/contracts/task-world-acceptance.js"
import { PROJECT_FILE_READ_MAX_BYTES } from "../../src/project/contracts.js"
import {
  DOCKER_LIMIT_CEILINGS,
  type DockerProcessRequestV1,
  type DockerProcessRequestV2,
  sealDockerProcessReceipt,
  type TaskWorldDockerRequestV3,
  type TaskWorldDockerRequestV4,
  type TaskWorldDockerRequestV4Retired,
  type TaskWorldPiDockerRequestV5,
  taskWorldBaseInventoryDigest,
  taskWorldPiGatewayArgv,
  validateDockerProcessRequest,
  validateTaskWorldDockerRequestV3,
  validateTaskWorldDockerRequestV4,
  validateTaskWorldPiDockerRequestV5,
  verifyDockerProcessReceipt,
} from "../../src/runtime/docker-contracts.js"
import { taskWorldCalibrationLoaderSource } from "../../src/runtime/task-world-calibration-loader.js"
import {
  TASK_WORLD_PI_CANDIDATE_OUTPUT_LIMIT_BYTES,
  taskWorldPiCandidateOutputMaxBytes,
} from "../../src/runtime/task-world-pi-candidate-output.js"
import {
  taskWorldPiFixtureDigest,
  taskWorldPiGatewaySourceDigest,
} from "../../src/runtime/task-world-pi-gateway-source.js"
import { dockerObservationRequest } from "../application/live-execution/docker-observation-fixture.js"
import { sealDockerProcessReceiptFixture } from "./docker-process-receipt-fixture.js"
import { taskWorldPiRequest } from "./task-world-pi-request-fixture.js"

const image = `node@sha256:${"a".repeat(64)}`
const PRIVATE_TEMP_ROOT = "/private" + "/tmp"

describe("Docker process contracts", () => {
  it("preserves runner and verifier request digests while admitting a new operation", () => {
    const runner = validateDockerProcessRequest(dockerObservationRequest({ operation: "runner" }))
    const verifier = validateDockerProcessRequest(
      dockerObservationRequest({ operation: "verifier" }),
    )
    expect(runner.ok && runner.requestDigest).toBe(
      "sha256:1c51e8ac563a8a0fe5905e17d00d4da0ff59a1973407cc70405a04208407b094",
    )
    expect(verifier.ok && verifier.requestDigest).toBe(
      "sha256:59fc316dcced0a1ac0a8d0e955951630d69e96d3dcada781f3c4e9e48a712de8",
    )
  })

  it("accepts useful multiline commands and ordinary credential names", () => {
    const request = validRequest({
      argv: ["-e", "process.stdout.write('first')\nprocess.stdout.write('second')"],
      environment: { EXAMPLE_PROVIDER_API_KEY: "private-value" },
    })

    const result = validateDockerProcessRequest(request)

    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.request).toEqual(request)
      expect(result.requestDigest).toMatch(/^sha256:[a-f0-9]{64}$/)
      expect(Object.isFrozen(result.request)).toBe(true)
    }
  })

  it.each(["DOCKER_HOST", "NODE_OPTIONS", "LD_PRELOAD", "PATH"])(
    "rejects host and loader controlled environment name %s",
    (name) => {
      expect(
        validateDockerProcessRequest(validRequest({ environment: { [name]: "value" } })),
      ).toEqual({
        ok: false,
        code: "INVALID_REQUEST",
      })
    },
  )

  it("distinguishes oversized stdin from an invalid request", () => {
    expect(
      validateDockerProcessRequest(validRequest({ stdin: { content: "three", max_bytes: 2 } })),
    ).toEqual({ ok: false, code: "INPUT_LIMIT" })
  })

  it("seals v2 snapshot, work, and private-name identity without private values", () => {
    const request = validV2Request()
    const original = validateDockerProcessRequest(request)
    const changedSnapshot = validateDockerProcessRequest({
      ...request,
      harness_snapshot: { ...request.harness_snapshot, source_digest: `sha256:${"d".repeat(64)}` },
    })
    const changedWork = validateDockerProcessRequest({ ...request, work_tmpfs_bytes: 4_096 })

    expect(original.ok).toBe(true)
    expect(changedSnapshot.ok).toBe(true)
    expect(changedWork.ok).toBe(true)
    if (!original.ok || !changedSnapshot.ok || !changedWork.ok) return
    expect(
      new Set([original.requestDigest, changedSnapshot.requestDigest, changedWork.requestDigest]),
    ).toHaveLength(3)
    expect(JSON.stringify(original)).not.toContain("private-canary")
    expect(Object.isFrozen(original.request)).toBe(true)
  })

  it("admits candidate output only with a bound harness snapshot", () => {
    expect(
      validateDockerProcessRequest({ ...validRequest(), operation: "candidate_output" }),
    ).toEqual({
      ok: false,
      code: "INVALID_REQUEST",
    })
    const producerRequest = validV2Request({
      operation: "candidate_output",
      private_environment_names: [],
    })
    const producer = validateDockerProcessRequest(producerRequest)
    const runner = validateDockerProcessRequest(validV2Request({ operation: "runner" }))
    expect(producer.ok).toBe(true)
    expect(runner.ok).toBe(true)
    if (!producer.ok || !runner.ok) return
    expect(producer.requestDigest).not.toBe(runner.requestDigest)
    for (const amendment of [
      { network: "bridge" },
      { private_environment_names: ["EXAMPLE_PROVIDER_API_KEY"] },
      { environment: { CI: "1" } },
    ]) {
      expect(validateDockerProcessRequest({ ...producerRequest, ...amendment })).toEqual({
        ok: false,
        code: "INVALID_REQUEST",
      })
    }
  })

  it.each([
    { source_leaf_relative: "/tmp/harness" },
    { source_leaf_relative: ".goppi/workspaces/../escape/baseline" },
    { target: "/other" },
    { mode: "writable" },
  ])("rejects unsafe v2 bind amendment %#", (amendment) => {
    const request = validV2Request()
    expect(
      validateDockerProcessRequest({
        ...request,
        harness_snapshot: { ...request.harness_snapshot, ...amendment },
      }),
    ).toEqual({ ok: false, code: "INVALID_REQUEST" })
  })

  it("requires sorted unique private names that do not overlap public environment", () => {
    expect(
      validateDockerProcessRequest(
        validV2Request({ private_environment_names: ["EXAMPLE_PROVIDER_API_KEY", "A_KEY"] }),
      ),
    ).toEqual({ ok: false, code: "INVALID_REQUEST" })
    expect(
      validateDockerProcessRequest(
        validV2Request({
          environment: { A_KEY: "public" },
          private_environment_names: ["A_KEY"],
        }),
      ),
    ).toEqual({ ok: false, code: "INVALID_REQUEST" })
    expect(
      validateDockerProcessRequest(validV2Request({ private_environment_names: ["HOME"] })),
    ).toEqual({ ok: false, code: "INVALID_REQUEST" })
  })

  it("rejects v1/v2 field mixing and work tmpfs beyond the shared ceiling", () => {
    const v2 = validV2Request()
    expect(
      validateDockerProcessRequest({ ...validRequest(), harness_snapshot: v2.harness_snapshot }),
    ).toEqual({ ok: false, code: "INVALID_REQUEST" })
    expect(
      validateDockerProcessRequest(
        validV2Request({ work_tmpfs_bytes: 4 * 1024 * 1024 * 1024 + 1 }),
      ),
    ).toEqual({ ok: false, code: "INVALID_REQUEST" })
  })

  it("detects a receipt whose sealed fields were changed", () => {
    const receipt = sealDockerProcessReceipt({
      schema: "goppi.docker_process_receipt.v1",
      evidence_class: "trusted_local_operator_observation",
      attempt_id: "receipt-1",
      request_digest: `sha256:${"b".repeat(64)}`,
      image_repo_digest: image,
      image_id: `sha256:${"c".repeat(64)}`,
      platform: "linux",
      architecture: "amd64",
      container_id: null,
      termination_reason: "completed",
      exit_code: 0,
      oom_killed: false,
      output_available: true,
      stdout_digest: `sha256:${"d".repeat(64)}`,
      stderr_digest: `sha256:${"e".repeat(64)}`,
      observed_started_at: "2026-09-09T00:00:00.000Z",
      observed_finished_at: "2026-09-09T00:00:01.000Z",
      duration_ms: 1_000,
    })

    expect(verifyDockerProcessReceipt(receipt)).toEqual(receipt)
    expect(() => verifyDockerProcessReceipt({ ...receipt, exit_code: 9 })).toThrow(
      "DOCKER_RECEIPT_INVALID",
    )
    const { content_digest: _digest, ...payload } = receipt
    const missingFinish = sealDockerProcessReceipt({
      ...payload,
      observed_finished_at: null,
      duration_ms: null,
      duration_unavailable_reason: "docker_finish_time_missing",
    })
    expect(verifyDockerProcessReceipt(missingFinish)).toEqual(missingFinish)
    expect(() =>
      verifyDockerProcessReceipt({ ...missingFinish, duration_unavailable_reason: undefined }),
    ).toThrow("DOCKER_RECEIPT_INVALID")
    expect(() => verifyDockerProcessReceipt({ ...missingFinish, duration_ms: 1_000 })).toThrow(
      "DOCKER_RECEIPT_INVALID",
    )
  })

  it("keeps create recovery metadata out of the strict v1 receipt", () => {
    const receipt = sealDockerProcessReceipt({
      schema: "goppi.docker_process_receipt.v1",
      evidence_class: "trusted_local_operator_observation",
      attempt_id: "receipt-create-retry",
      request_digest: `sha256:${"b".repeat(64)}`,
      image_repo_digest: image,
      image_id: `sha256:${"c".repeat(64)}`,
      platform: "linux",
      architecture: "amd64",
      container_id: "a".repeat(64),
      termination_reason: "completed",
      exit_code: 0,
      oom_killed: false,
      output_available: true,
      stdout_digest: `sha256:${"d".repeat(64)}`,
      stderr_digest: `sha256:${"e".repeat(64)}`,
      observed_started_at: "2026-09-09T00:00:00.000Z",
      observed_finished_at: "2026-09-09T00:00:01.000Z",
      duration_ms: 1_000,
    })

    expect(verifyDockerProcessReceipt(receipt)).toEqual(receipt)
    const { content_digest: _contentDigest, ...receiptPayload } = receipt
    const legacyReceipt = sealDockerProcessReceiptFixture({
      ...receiptPayload,
      container_create: { calls: 2, adopted: true },
    } as never)
    expect(() => verifyDockerProcessReceipt(legacyReceipt)).toThrow("DOCKER_RECEIPT_INVALID")
  })

  it("seals the task-world workspace and excludes v3 from legacy requests", () => {
    const request = validTaskWorldRequest()
    const first = validateTaskWorldDockerRequestV3(request)
    const changed = validateTaskWorldDockerRequestV3({
      ...request,
      workspace: {
        ...request.workspace,
        identity: { ...request.workspace.identity, ino: "12" },
      },
    })
    expect(first.ok).toBe(true)
    expect(changed.ok).toBe(true)
    expect(validateDockerProcessRequest(request)).toEqual({ ok: false, code: "INVALID_REQUEST" })
    if (!first.ok || !changed.ok) return
    expect(first.requestDigest).not.toBe(changed.requestDigest)
    expect(Object.isFrozen(first.request.workspace.base_files)).toBe(true)
    expect(first.request.workspace.base_inventory_digest).toBe(
      taskWorldBaseInventoryDigest(first.request.workspace.base_files),
    )
  })

  it.each([
    (request: TaskWorldDockerRequestV3) => ({ ...request, network: "bridge" }),
    (request: TaskWorldDockerRequestV3) => ({ ...request, environment: { SECRET: "value" } }),
    (request: TaskWorldDockerRequestV3) => ({
      ...request,
      workspace: { ...request.workspace, source_leaf_relative: "other/workspace" },
    }),
    (request: TaskWorldDockerRequestV3) => ({
      ...request,
      workspace: { ...request.workspace, base_inventory_digest: `sha256:${"0".repeat(64)}` },
    }),
    (request: TaskWorldDockerRequestV3) => ({
      ...request,
      workspace: {
        ...request.workspace,
        base_files: [{ ...request.workspace.base_files[0], path: ".git/config" }],
      },
    }),
    (request: TaskWorldDockerRequestV3) => ({ ...request, user: { uid: 0, gid: 0 } }),
  ])("rejects unsafe task-world request amendment %#", (amend) => {
    expect(validateTaskWorldDockerRequestV3(amend(validTaskWorldRequest()))).toEqual({
      ok: false,
      code: "INVALID_REQUEST",
    })
  })

  it("seals a distinct read-only calibration request and excludes it from older profiles", () => {
    const request = validCalibrationRequest()
    const first = validateTaskWorldDockerRequestV4(request)
    const changed = validateTaskWorldDockerRequestV4({
      ...request,
      test: { ...request.test, declared_candidate_digest: `sha256:${"9".repeat(64)}` },
    })
    expect(first.ok).toBe(true)
    expect(changed.ok).toBe(true)
    expect(validateDockerProcessRequest(request)).toEqual({ ok: false, code: "INVALID_REQUEST" })
    expect(validateTaskWorldDockerRequestV3(request)).toEqual({
      ok: false,
      code: "INVALID_REQUEST",
    })
    if (!first.ok || !changed.ok) return
    expect(first.requestDigest).not.toBe(changed.requestDigest)
    expect(Object.isFrozen(first.request.workspace.files)).toBe(true)
    expect(Object.isFrozen(first.request.test)).toBe(true)
  })

  it.each([
    (request: TaskWorldDockerRequestV4) => ({ ...request, network: "bridge" }),
    (request: TaskWorldDockerRequestV4) => ({ ...request, environment: { SECRET: "value" } }),
    (request: TaskWorldDockerRequestV4) => ({ ...request, user: { uid: 0, gid: 0 } }),
    (request: TaskWorldDockerRequestV4) => ({ ...request, argv: ["-e", "secret"] }),
    (request: TaskWorldDockerRequestV4) => ({
      ...request,
      workspace: { ...request.workspace, mode: "readwrite" },
    }),
    (request: TaskWorldDockerRequestV4) => ({
      ...request,
      test: { ...request.test, source_leaf_relative: "other/test.mjs" },
    }),
    (request: TaskWorldDockerRequestV4) => ({
      ...request,
      workspace: { ...request.workspace, inventory_digest: `sha256:${"0".repeat(64)}` },
    }),
  ])("rejects unsafe calibration request amendment %#", (amend) => {
    expect(validateTaskWorldDockerRequestV4(amend(validCalibrationRequest()))).toEqual({
      ok: false,
      code: "INVALID_REQUEST",
    })
  })

  it("asks the Docker CLI for no more v4 output than its stored output keeps", () => {
    const request = validCalibrationRequest()
    const asking = (output_bytes: number) =>
      validateTaskWorldDockerRequestV4({ ...request, limits: { ...request.limits, output_bytes } })
    // A larger cap would let a run's output pass the CLI and fail to store: an unknown run
    // instead of the CLI's `output_limit` with its bytes kept.
    expect(asking(TASK_WORLD_ACCEPTANCE_OUTPUT_LIMIT_BYTES).ok).toBe(true)
    expect(asking(TASK_WORLD_ACCEPTANCE_OUTPUT_LIMIT_BYTES + 1)).toEqual({
      ok: false,
      code: "INVALID_REQUEST",
    })
  })

  it("keeps the calibration request digest and pairs attempt acceptance only with its workspace", () => {
    const calibrationRequest = validCalibrationRequest()
    const calibration = validateTaskWorldDockerRequestV4(calibrationRequest)
    expect(
      canonicalJson(calibrationRequest).replaceAll(PRIVATE_TEMP_ROOT, "{private-tmp}"),
    ).toMatchInlineSnapshot(
      `"{"argv":["--input-type=module","-e","import {createHash} from 'node:crypto'\\nimport {lstatSync,readdirSync,readFileSync} from 'node:fs'\\nimport {join} from 'node:path'\\nconst expectedWorkspace=\\"sha256:9920523f42b936d16cab884511b25ca95ff069efb0807af94c2a6d8d9fee0176\\"\\nconst expectedTest=\\"sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc\\"\\nconst hash=(bytes)=>'sha256:'+createHash('sha256').update(bytes).digest('hex')\\nconst framed=(parts)=>{const h=createHash('sha256');for(const part of parts){h.update(String(Buffer.byteLength(part,'utf8')));h.update(':');h.update(part)}return 'sha256:'+h.digest('hex')}\\nconst files=[];let total=0;let entries=0\\nconst walk=(dir,prefix)=>{for(const name of readdirSync(dir).sort()){entries++;if(entries>1285000)throw new Error('entry_limit');if(prefix===''&&name==='.git')continue;const path=prefix?prefix+'/'+name:name;const target=join(dir,name);const st=lstatSync(target);if(st.isSymbolicLink())throw new Error('linked_entry');if(st.isDirectory()){walk(target,path);continue}if(!st.isFile())throw new Error('special_entry');if(files.length>=5000||st.size>8388608)throw new Error('file_limit');const bytes=readFileSync(target);total+=bytes.length;if(total>67108864||bytes.length!==st.size)throw new Error('byte_limit');files.push({mode:(st.mode&0o111)?'100755':'100644',path,sha256:hash(bytes),size_bytes:bytes.length})}}\\nwalk('/work','');files.sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0)\\nconst observedWorkspace=framed(['goppi:task-world-base-inventory:v1',JSON.stringify(files)])\\nconst observedTest=hash(readFileSync('/goppi/acceptance/test.mjs'))\\nif(observedWorkspace!==expectedWorkspace||observedTest!==expectedTest)throw new Error('mounted_input_mismatch')\\nprocess.stdout.write(JSON.stringify({schema:'goppi.task_world_calibration_input_check.v1',workspace_inventory_digest:observedWorkspace,test_sha256:observedTest,status:'matches_request'})+'\\\\n')\\nawait import('file:///goppi/acceptance/test.mjs')"],"attempt_id":"calibration-1","environment":{},"executable":"/usr/local/bin/node","image_repo_digest":"node@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","limits":{"cpu_count":1,"docker_cli_timeout_ms":1000,"memory_bytes":134217728,"output_bytes":1024,"pids":64,"tmpfs_bytes":16777216,"workload_timeout_ms":1000},"network":"none","operation":"task_world_acceptance_calibration","profile":"node_esm_json_verdict.v1","schema":"goppi.docker_process_request.v4","stdin":{"content":"","max_bytes":1},"test":{"binding_provenance":"caller_supplied_unverified","canonical_path":"{private-tmp}/calibration-1/test/test.mjs","declared_candidate_digest":"sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd","declared_seal_digest":"sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee","identity":{"dev":"1","gid":20,"ino":"3","mode":33060,"uid":501},"mode":"readonly","sha256":"sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc","size_bytes":100,"source_kind":"caller_declared_private_test","source_leaf_relative":"calibration-1/test/test.mjs","target":"/goppi/acceptance/test.mjs"},"user":{"gid":65532,"uid":65532},"working_directory":"/work","workspace":{"canonical_path":"{private-tmp}/calibration-1/workspace","control_id":"base","files":[{"mode":"100644","path":"README.md","sha256":"sha256:1111111111111111111111111111111111111111111111111111111111111111","size_bytes":8}],"identity":{"dev":"1","gid":20,"ino":"2","mode":16877,"uid":501},"inventory_digest":"sha256:9920523f42b936d16cab884511b25ca95ff069efb0807af94c2a6d8d9fee0176","mode":"readonly","source_kind":"evaluator_calibration_workspace","source_leaf_relative":"calibration-1/workspace","source_provenance":"caller_supplied_locally_checked","target":"/work","task_id":"task-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","test_id":"test-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}}"`,
    )
    // The digest this request had before the attempt acceptance operation existed.
    expect(calibration.ok && calibration.requestDigest).toBe(
      "sha256:911feeb916d2f7c706d16f8b765148e16484b94866d393909e182d994d67dad4",
    )
    const attempt = validAttemptAcceptanceRequest()
    const validatedAttempt = validateTaskWorldDockerRequestV4(attempt)
    expect(
      canonicalJson(attempt).replaceAll(PRIVATE_TEMP_ROOT, "{private-tmp}"),
    ).toMatchInlineSnapshot(
      `"{"argv":["--input-type=module","-e","import {createHash} from 'node:crypto'\\nimport {lstatSync,readdirSync,readFileSync} from 'node:fs'\\nimport {join} from 'node:path'\\nconst expectedWorkspace=\\"sha256:9920523f42b936d16cab884511b25ca95ff069efb0807af94c2a6d8d9fee0176\\"\\nconst expectedTest=\\"sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc\\"\\nconst hash=(bytes)=>'sha256:'+createHash('sha256').update(bytes).digest('hex')\\nconst framed=(parts)=>{const h=createHash('sha256');for(const part of parts){h.update(String(Buffer.byteLength(part,'utf8')));h.update(':');h.update(part)}return 'sha256:'+h.digest('hex')}\\nconst files=[];let total=0;let entries=0\\nconst walk=(dir,prefix)=>{for(const name of readdirSync(dir).sort()){entries++;if(entries>1285000)throw new Error('entry_limit');if(prefix===''&&name==='.git')continue;const path=prefix?prefix+'/'+name:name;const target=join(dir,name);const st=lstatSync(target);if(st.isSymbolicLink())throw new Error('linked_entry');if(st.isDirectory()){walk(target,path);continue}if(!st.isFile())throw new Error('special_entry');if(files.length>=5000||st.size>8388608)throw new Error('file_limit');const bytes=readFileSync(target);total+=bytes.length;if(total>67108864||bytes.length!==st.size)throw new Error('byte_limit');files.push({mode:(st.mode&0o111)?'100755':'100644',path,sha256:hash(bytes),size_bytes:bytes.length})}}\\nwalk('/work','');files.sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0)\\nconst observedWorkspace=framed(['goppi:task-world-base-inventory:v1',JSON.stringify(files)])\\nconst observedTest=hash(readFileSync('/goppi/acceptance/test.mjs'))\\nif(observedWorkspace!==expectedWorkspace||observedTest!==expectedTest)throw new Error('mounted_input_mismatch')\\nprocess.stdout.write(JSON.stringify({schema:'goppi.task_world_calibration_input_check.v1',workspace_inventory_digest:observedWorkspace,test_sha256:observedTest,status:'matches_request'})+'\\\\n')\\nawait import('file:///goppi/acceptance/test.mjs')"],"attempt_id":"acc-ffffffffffffffffffffffffffffffff","environment":{},"executable":"/usr/local/bin/node","image_repo_digest":"node@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","limits":{"cpu_count":1,"docker_cli_timeout_ms":1000,"memory_bytes":134217728,"output_bytes":1024,"pids":64,"tmpfs_bytes":16777216,"workload_timeout_ms":1000},"network":"none","operation":"task_world_attempt_acceptance","profile":"node_esm_json_verdict.v1","schema":"goppi.docker_process_request.v4","stdin":{"content":"","max_bytes":1},"test":{"binding_provenance":"caller_supplied_unverified","canonical_path":"{private-tmp}/acc-ffffffffffffffffffffffffffffffff/test/test.mjs","declared_candidate_digest":"sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd","declared_seal_digest":"sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee","identity":{"dev":"1","gid":20,"ino":"3","mode":33060,"uid":501},"mode":"readonly","sha256":"sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc","size_bytes":100,"source_kind":"caller_declared_private_test","source_leaf_relative":"acc-ffffffffffffffffffffffffffffffff/test/test.mjs","target":"/goppi/acceptance/test.mjs"},"user":{"gid":65532,"uid":65532},"working_directory":"/work","workspace":{"canonical_path":"{private-tmp}/acc-ffffffffffffffffffffffffffffffff/workspace","control_id":"attempt_patch","files":[{"mode":"100644","path":"README.md","sha256":"sha256:1111111111111111111111111111111111111111111111111111111111111111","size_bytes":8}],"identity":{"dev":"1","gid":20,"ino":"2","mode":16877,"uid":501},"inventory_digest":"sha256:9920523f42b936d16cab884511b25ca95ff069efb0807af94c2a6d8d9fee0176","mode":"readonly","source_kind":"evaluator_attempt_workspace","source_leaf_relative":"acc-ffffffffffffffffffffffffffffffff/workspace","source_provenance":"caller_supplied_locally_checked","target":"/work","task_id":"task-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","test_id":"test-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}}"`,
    )
    expect(validatedAttempt.ok && validatedAttempt.requestDigest).toMatchInlineSnapshot(
      `"sha256:491adbc52c46648c44660d8232565480094038108a802312fa3a63f447b3fe1c"`,
    )
    expect(validatedAttempt.ok).toBe(true)
    for (const mixed of [
      { ...attempt, operation: "task_world_acceptance_calibration" },
      {
        ...attempt,
        workspace: { ...attempt.workspace, source_kind: "evaluator_calibration_workspace" },
      },
      { ...attempt, workspace: { ...attempt.workspace, control_id: "reference" } },
      { ...attempt, operation: "constructor" },
      { ...calibrationRequest, operation: "task_world_attempt_acceptance" },
      {
        ...calibrationRequest,
        workspace: { ...calibrationRequest.workspace, source_kind: "evaluator_attempt_workspace" },
      },
      {
        ...calibrationRequest,
        workspace: { ...calibrationRequest.workspace, control_id: "attempt_patch" },
      },
      // A non-string operation or control is refused, never coerced through `String()`.
      { ...attempt, operation: ["task_world_attempt_acceptance"] },
      { ...calibrationRequest, operation: ["task_world_acceptance_calibration"] },
      { ...attempt, operation: { toString: 1, valueOf: 1 } },
      { ...attempt, workspace: { ...attempt.workspace, control_id: ["attempt_patch"] } },
      {
        ...calibrationRequest,
        workspace: { ...calibrationRequest.workspace, control_id: ["base"] },
      },
      // Only a sealed attempt patch runs under an `acc-` ID, and it runs under no other.
      attemptUnder(`cal-${"f".repeat(32)}`),
      attemptUnder("calibration-1"),
      calibrationUnder(`acc-${"f".repeat(32)}`),
    ])
      expect(validateTaskWorldDockerRequestV4(mixed)).toEqual({
        ok: false,
        code: "INVALID_REQUEST",
      })
    // The crafted object would throw from `String()`; the validator answers instead.
    expect(() =>
      validateTaskWorldDockerRequestV4(
        JSON.parse('{"schema":"goppi.docker_process_request.v4","operation":{"toString":1}}'),
      ),
    ).not.toThrow()
  })
})

describe("Docker v5 Pi socket pod contract", () => {
  it("binds the policy, claim, instruction, gateway source and fixture in its own digest domain", () => {
    const request = taskWorldPiRequest()
    const validated = validateTaskWorldPiDockerRequestV5(request)
    expect(validated.ok).toBe(true)
    if (!validated.ok) return
    expect(validated.requestDigest).toBe(
      calculateLengthPrefixedSha256(["goppi:docker-process-request:v5", canonicalJson(request)]),
    )
    expect(Object.isFrozen(validated.request.gateway.fixture)).toBe(true)
    expect(Object.isFrozen(validated.request.candidate.argv)).toBe(true)
    expect(taskWorldPiGatewaySourceDigest(taskWorldPiGatewayArgv(validated.request)[1] ?? "")).toBe(
      request.gateway.source_digest,
    )
    const digests = new Set([validated.requestDigest])
    for (const field of ["policy_digest", "claim_digest", "instruction_digest"] as const) {
      const changed = validateTaskWorldPiDockerRequestV5({
        ...taskWorldPiRequest(),
        [field]: `sha256:${"9".repeat(64)}`,
      })
      expect(changed.ok).toBe(true)
      if (changed.ok) digests.add(changed.requestDigest)
    }
    expect(digests.size).toBe(4)
  })

  it("is rejected by every legacy validator and rejects every legacy request", () => {
    const request = taskWorldPiRequest()
    expect(validateDockerProcessRequest(request)).toEqual({ ok: false, code: "INVALID_REQUEST" })
    expect(validateTaskWorldDockerRequestV3(request)).toEqual({
      ok: false,
      code: "INVALID_REQUEST",
    })
    expect(validateTaskWorldDockerRequestV4(request)).toEqual({
      ok: false,
      code: "INVALID_REQUEST",
    })
    for (const legacy of [
      validRequest(),
      validV2Request(),
      validTaskWorldRequest(),
      validCalibrationRequest(),
    ])
      expect(validateTaskWorldPiDockerRequestV5(legacy)).toEqual({
        ok: false,
        code: "INVALID_REQUEST",
      })
  })

  it.each([
    ["non-policy attempt id", (r: PiRequest) => ({ ...r, attempt_id: "pi-short" })],
    ["invalid task id", (r: PiRequest) => ({ ...r, task_id: "task-other" })],
    ["live provider profile", (r: PiRequest) => ({ ...r, profile: "pi_socket_live_v1" })],
    ["extra field", (r: PiRequest) => ({ ...r, provider_key: "secret" })],
    [
      "edited bootstrap argv",
      (r: PiRequest) => ({ ...r, candidate: { ...r.candidate, argv: [...r.candidate.argv, "x"] } }),
    ],
    [
      "candidate key value",
      (r: PiRequest) => ({
        ...r,
        candidate: {
          ...r.candidate,
          environment: { ...r.candidate.environment, EXAMPLE_PROVIDER_API_KEY: "real" },
        },
      }),
    ],
    [
      "root candidate",
      (r: PiRequest) => ({ ...r, candidate: { ...r.candidate, user: { uid: 0, gid: 20 } } }),
    ],
    [
      "networked candidate",
      (r: PiRequest) => ({ ...r, candidate: { ...r.candidate, network: "bridge" } }),
    ],
    [
      "unbound gateway source",
      (r: PiRequest) => ({
        ...r,
        gateway: { ...r.gateway, source_digest: `sha256:${"0".repeat(64)}` },
      }),
    ],
    [
      "changed fixture without digest",
      (r: PiRequest) => ({
        ...r,
        gateway: { ...r.gateway, fixture: [{ kind: "final", text: "other" }] },
      }),
    ],
    [
      "changed fixture with digest only",
      (r: PiRequest) => {
        const fixture = [{ kind: "final" as const, text: "other" }]
        return {
          ...r,
          gateway: { ...r.gateway, fixture, fixture_digest: taskWorldPiFixtureDigest(fixture) },
        }
      },
    ],
    [
      "remote fixture tool",
      (r: PiRequest) => ({
        ...r,
        gateway: { ...r.gateway, fixture: [{ kind: "tool_call", tool: "mcp", arguments: {} }] },
      }),
    ],
    [
      "gateway deadline before workload timeout",
      (r: PiRequest) => ({ ...r, gateway: { ...r.gateway, deadline_ms: 1_000 } }),
    ],
    [
      "gateway deadline without a CLI margin",
      (r: PiRequest) => ({
        ...r,
        gateway: { ...r.gateway, deadline_ms: r.limits.workload_timeout_ms },
      }),
    ],
    [
      "unbound instruction bytes",
      (r: PiRequest) => ({ ...r, stdin: { ...r.stdin, content: "Other instruction." } }),
    ],
    [
      "empty instruction",
      (r: PiRequest) => ({ ...r, stdin: { content: "  ", max_bytes: 4, sha256: r.stdin.sha256 } }),
    ],
    [
      "write path outside the base",
      (r: PiRequest) => ({
        ...r,
        workspace: { ...r.workspace, allowed_write_paths: ["src/other.js"] },
      }),
    ],
    [
      "held new path",
      (r: PiRequest) => ({
        ...r,
        workspace: { ...r.workspace, allowed_new_paths: ["tests/hidden.test.js"] },
      }),
    ],
    [
      "new path that already exists",
      (r: PiRequest) => ({
        ...r,
        workspace: { ...r.workspace, allowed_new_paths: ["src/state.js"] },
      }),
    ],
    [
      "another attempt's controls",
      (r: PiRequest) => ({
        ...r,
        controls: { ...r.controls, source_leaf_relative: "pi-other/controls" },
      }),
    ],
    [
      "ledger cap below the request budget",
      (r: PiRequest) => ({
        ...r,
        limits: { ...r.limits, gateway: { ...r.limits.gateway, output_bytes: 4_096 } },
      }),
    ],
    [
      "unbounded ledger bytes",
      (r: PiRequest) => ({
        ...r,
        limits: {
          ...r.limits,
          gateway: { ...r.limits.gateway, output_bytes: 1024 * 1024 + 1 },
        },
      }),
    ],
  ])("rejects %s", (_label, amend) => {
    expect(validateTaskWorldPiDockerRequestV5(amend(taskWorldPiRequest()))).toEqual({
      ok: false,
      code: "INVALID_REQUEST",
    })
  })

  it("asks the Docker CLI for no more v5 candidate output than its stored record can hold", () => {
    const request = taskWorldPiRequest()
    const asking = (output_bytes: number) =>
      validateTaskWorldPiDockerRequestV5({
        ...request,
        limits: { ...request.limits, candidate: { ...request.limits.candidate, output_bytes } },
      })
    // A larger cap would let a run keep a `25` record larger than a project file read admits.
    expect(TASK_WORLD_PI_CANDIDATE_OUTPUT_LIMIT_BYTES).toBeLessThan(
      DOCKER_LIMIT_CEILINGS.output_bytes,
    )
    expect(
      taskWorldPiCandidateOutputMaxBytes(TASK_WORLD_PI_CANDIDATE_OUTPUT_LIMIT_BYTES),
    ).toBeLessThanOrEqual(PROJECT_FILE_READ_MAX_BYTES)
    expect(
      taskWorldPiCandidateOutputMaxBytes(TASK_WORLD_PI_CANDIDATE_OUTPUT_LIMIT_BYTES + 1),
    ).toBeGreaterThan(PROJECT_FILE_READ_MAX_BYTES)
    expect(asking(TASK_WORLD_PI_CANDIDATE_OUTPUT_LIMIT_BYTES).ok).toBe(true)
    expect(asking(TASK_WORLD_PI_CANDIDATE_OUTPUT_LIMIT_BYTES + 1)).toEqual({
      ok: false,
      code: "INVALID_REQUEST",
    })
  })

  it("rejects a fixture whose generated gateway source exceeds one argument's budget", () => {
    // 30 KiB of quotes fits the 64 KiB fixture cap but escapes to far more than 96 KiB of source.
    const fixture = [
      {
        kind: "tool_call" as const,
        tool: "write" as const,
        arguments: { content: '"'.repeat(30_000) },
      },
    ]
    expect(() => taskWorldPiRequest({ fixture })).toThrow("TASK_WORLD_PI_GATEWAY_CONFIG_INVALID")
    // The validator reports the cap as INVALID_REQUEST instead of throwing from the generator.
    const request = taskWorldPiRequest()
    expect(
      validateTaskWorldPiDockerRequestV5({
        ...request,
        gateway: { ...request.gateway, fixture, fixture_digest: taskWorldPiFixtureDigest(fixture) },
      }),
    ).toEqual({ ok: false, code: "INVALID_REQUEST" })
  })
})

type PiRequest = TaskWorldPiDockerRequestV5
type CalibrationRequest = Extract<
  TaskWorldDockerRequestV4Retired,
  { operation: "task_world_acceptance_calibration" }
>
type AttemptAcceptanceRequest = Extract<
  TaskWorldDockerRequestV4Retired,
  { operation: "task_world_attempt_acceptance" }
>

function validCalibrationRequest(): CalibrationRequest {
  const files = [
    {
      path: "README.md",
      mode: "100644" as const,
      sha256: `sha256:${"1".repeat(64)}`,
      size_bytes: 8,
    },
  ]
  const inventoryDigest = taskWorldBaseInventoryDigest(files)
  const testSha = `sha256:${"c".repeat(64)}`
  return {
    schema: "goppi.docker_process_request.v4",
    operation: "task_world_acceptance_calibration",
    attempt_id: "calibration-1",
    image_repo_digest: image,
    executable: "/usr/local/bin/node",
    argv: ["--input-type=module", "-e", taskWorldCalibrationLoaderSource(inventoryDigest, testSha)],
    working_directory: "/work",
    stdin: { content: "", max_bytes: 1 },
    environment: {},
    network: "none",
    limits: validRequest().limits,
    profile: "node_esm_json_verdict.v1",
    user: { uid: 65532, gid: 65532 },
    workspace: {
      source_kind: "evaluator_calibration_workspace",
      source_provenance: "caller_supplied_locally_checked",
      source_leaf_relative: "calibration-1/workspace",
      canonical_path: "/private/tmp/calibration-1/workspace",
      identity: { dev: "1", ino: "2", uid: 501, gid: 20, mode: 16877 },
      task_id: `task-${"a".repeat(32)}`,
      test_id: `test-${"b".repeat(32)}`,
      control_id: "base",
      inventory_digest: inventoryDigest,
      files,
      target: "/work",
      mode: "readonly",
    },
    test: {
      source_kind: "caller_declared_private_test",
      source_leaf_relative: "calibration-1/test/test.mjs",
      canonical_path: "/private/tmp/calibration-1/test/test.mjs",
      identity: { dev: "1", ino: "3", uid: 501, gid: 20, mode: 33060 },
      size_bytes: 100,
      sha256: testSha,
      declared_candidate_digest: `sha256:${"d".repeat(64)}`,
      declared_seal_digest: `sha256:${"e".repeat(64)}`,
      binding_provenance: "caller_supplied_unverified",
      target: "/goppi/acceptance/test.mjs",
      mode: "readonly",
    },
  }
}

/** The attempt acceptance request moved under another attempt ID, with matching leaves. */
function attemptUnder(attemptId: string): AttemptAcceptanceRequest {
  return reattempt(validAttemptAcceptanceRequest(), attemptId)
}

/** The calibration request moved under another attempt ID, with matching leaves. */
function calibrationUnder(attemptId: string): CalibrationRequest {
  return reattempt(validCalibrationRequest(), attemptId)
}

function reattempt(request: CalibrationRequest, attemptId: string): CalibrationRequest
function reattempt(request: AttemptAcceptanceRequest, attemptId: string): AttemptAcceptanceRequest
function reattempt(
  request: TaskWorldDockerRequestV4Retired,
  attemptId: string,
): TaskWorldDockerRequestV4Retired {
  const moved = {
    attempt_id: attemptId,
    test: {
      ...request.test,
      source_leaf_relative: `${attemptId}/test/test.mjs`,
      canonical_path: `/private/tmp/${attemptId}/test/test.mjs`,
    },
  }
  const movedWorkspace = {
    source_leaf_relative: `${attemptId}/workspace`,
    canonical_path: `/private/tmp/${attemptId}/workspace`,
  }
  switch (request.operation) {
    case "task_world_acceptance_calibration":
      return {
        ...request,
        ...moved,
        workspace: {
          ...request.workspace,
          ...movedWorkspace,
        },
      }
    case "task_world_attempt_acceptance":
      return {
        ...request,
        ...moved,
        workspace: {
          ...request.workspace,
          ...movedWorkspace,
        },
      }
  }
}

function validAttemptAcceptanceRequest(): AttemptAcceptanceRequest {
  const request = calibrationUnder(`acc-${"f".repeat(32)}`)
  return {
    ...request,
    operation: "task_world_attempt_acceptance",
    workspace: {
      ...request.workspace,
      source_kind: "evaluator_attempt_workspace",
      control_id: "attempt_patch",
    },
  }
}

function validRequest(overrides: Partial<DockerProcessRequestV1> = {}): DockerProcessRequestV1 {
  return {
    schema: "goppi.docker_process_request.v1",
    attempt_id: "unit-1",
    operation: "conformance",
    image_repo_digest: image,
    executable: "/usr/local/bin/node",
    argv: ["--version"],
    working_directory: "/tmp",
    stdin: { content: "", max_bytes: 1_024 },
    environment: {},
    network: "none",
    limits: {
      workload_timeout_ms: 1_000,
      docker_cli_timeout_ms: 1_000,
      output_bytes: 1_024,
      memory_bytes: 128 * 1_024 * 1_024,
      cpu_count: 1,
      pids: 64,
      tmpfs_bytes: 16 * 1_024 * 1_024,
    },
    ...overrides,
  }
}

function validV2Request(overrides: Partial<DockerProcessRequestV2> = {}): DockerProcessRequestV2 {
  const { schema: _schema, ...base } = validRequest()
  return {
    ...base,
    schema: "goppi.docker_process_request.v2",
    harness_snapshot: {
      source_leaf_relative: ".goppi/workspaces/run-1/baseline",
      source_digest: `sha256:${"c".repeat(64)}`,
      target: "/goppi/harness",
      mode: "readonly",
    },
    work_tmpfs_bytes: 16 * 1_024 * 1_024,
    private_environment_names: ["EXAMPLE_PROVIDER_API_KEY"],
    ...overrides,
  }
}

function validTaskWorldRequest(): TaskWorldDockerRequestV3 {
  const {
    schema: _schema,
    operation: _operation,
    environment: _environment,
    network: _network,
    working_directory: _workingDirectory,
    stdin: _stdin,
    ...base
  } = validRequest()
  const baseFiles = [
    {
      path: "README.md",
      mode: "100644" as const,
      sha256: `sha256:${"1".repeat(64)}`,
      size_bytes: 8,
    },
  ]
  return {
    ...base,
    schema: "goppi.docker_process_request.v3",
    operation: "task_world_fixture",
    working_directory: "/work",
    stdin: { content: "", max_bytes: 1 },
    environment: {},
    network: "none",
    profile: "deterministic_two_file.v1",
    user: { uid: 501, gid: 20 },
    workspace: {
      source_kind: "candidate_workspace",
      source_provenance: "caller_supplied_unverified",
      source_leaf_relative: "unit-1/workspace",
      canonical_path: "/tmp/world/unit-1/workspace",
      identity: { dev: "1", ino: "11", uid: 501, gid: 20, mode: 16832 },
      materialize_receipt_digest: `sha256:${"2".repeat(64)}`,
      agent_draft_digest: `sha256:${"3".repeat(64)}`,
      base_tree_oid: "4".repeat(40),
      exposure_digest: `sha256:${"5".repeat(64)}`,
      base_inventory_digest: taskWorldBaseInventoryDigest(baseFiles),
      base_files: baseFiles,
      target: "/work",
      mode: "readwrite",
    },
  }
}
