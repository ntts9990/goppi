import { createHash } from "node:crypto"
import { lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"
import {
  PRODUCER_OUTPUT_CHECKPOINT_MAX_BYTES,
  producerCheckpointPath,
  readProducerCheckpoint,
  writeProducerFailureCheckpoint,
  writeProducerOutputCheckpoint,
} from "../../../src/application/live-execution/evaluation-checkpoint-store.js"
import { ProducerFailurePayloadSchema } from "../../../src/application/live-execution/producer-failure-checkpoint.js"
import { sealProducerOutput } from "../../../src/application/live-execution/producer-output-checkpoint.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import { PREPARED_CASE_TEST_KEY as key } from "./evaluation-checkpoint-fixtures.js"
import { producerOutputFixture as producer } from "./producer-output-fixture.js"

const roots = new Set<string>()
const budget = () => ({ remainingBytes: PRODUCER_OUTPUT_CHECKPOINT_MAX_BYTES })
async function projectRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "goppi-producer-output-"))
  roots.add(root)
  return root
}

afterEach(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true })
  roots.clear()
})

describe("isolated JSON producer output store", () => {
  it("publishes one private authenticated record and reuses its exact bytes", async () => {
    const root = await projectRoot()
    const payload = producer()
    const path = producerCheckpointPath(payload)
    const checkpoint = await writeProducerOutputCheckpoint(root, payload, key, budget())

    expect(path).not.toContain(payload.case_id)
    expect((await lstat(join(root, path))).mode & 0o077).toBe(0)
    expect(await readFile(join(root, path), "utf8")).toBe(`${canonicalJson(checkpoint)}\n`)
    await expect(readProducerCheckpoint(root, payload, key, budget())).resolves.toEqual(checkpoint)
    await expect(writeProducerOutputCheckpoint(root, payload, key, budget())).resolves.toEqual(
      checkpoint,
    )
  })

  it("rejects conflicting output, wrong keys and corrupted stored bytes", async () => {
    const root = await projectRoot()
    const payload = producer()
    const path = producerCheckpointPath(payload)
    const checkpoint = await writeProducerOutputCheckpoint(root, payload, key, budget())
    const changed = producer({
      output_text: "2",
      raw_stdout_bytes: 1,
      raw_stdout_sha256: `sha256:${createHash("sha256").update("2").digest("hex")}`,
    })

    await expect(writeProducerOutputCheckpoint(root, changed, key, budget())).rejects.toMatchObject(
      {
        code: "IMMUTABLE_CONFLICT",
      },
    )
    await expect(
      readProducerCheckpoint(root, payload, new Uint8Array(32).fill(8), budget()),
    ).rejects.toMatchObject({ code: "AUTHENTICATED_ARTIFACT_INVALID" })
    await writeFile(join(root, path), `${canonicalJson({ ...checkpoint, output_text: "2" })}\n`)
    await expect(readProducerCheckpoint(root, payload, key, budget())).rejects.toMatchObject({
      code: "AUTHENTICATED_ARTIFACT_INVALID",
    })
  })

  it("distinguishes absent from a valid record stored under the wrong identity", async () => {
    const root = await projectRoot()
    const payload = producer()
    await expect(readProducerCheckpoint(root, payload, key, budget())).resolves.toBeUndefined()
    await writeProducerOutputCheckpoint(root, payload, key, budget())
    const other = sealProducerOutput(producer({ case_id: "case-002" }), key)
    await writeFile(join(root, producerCheckpointPath(payload)), `${canonicalJson(other)}\n`)

    await expect(readProducerCheckpoint(root, payload, key, budget())).rejects.toThrow(
      "PRODUCER_CHECKPOINT_IDENTITY_MISMATCH",
    )
  })

  it("stores a failed candidate output in the same immutable per-case slot", async () => {
    const root = await projectRoot()
    const success = producer()
    const {
      schema: _schema,
      output_text: _output,
      raw_stdout_bytes: _bytes,
      raw_stdout_sha256: _sha,
      ...identity
    } = success
    const raw = Buffer.from("not JSON")
    const failure = ProducerFailurePayloadSchema.parse({
      ...identity,
      schema: "goppi.isolated_json_producer_failure.v1",
      detail: "candidate_output_invalid",
      raw_stdout_base64: raw.toString("base64"),
      raw_stdout_bytes: raw.byteLength,
      raw_stdout_sha256: `sha256:${createHash("sha256").update(raw).digest("hex")}`,
    })
    const checkpoint = await writeProducerFailureCheckpoint(root, failure, key, budget())

    await expect(readProducerCheckpoint(root, failure, key, budget())).resolves.toEqual(checkpoint)
    await expect(writeProducerOutputCheckpoint(root, success, key, budget())).rejects.toMatchObject(
      {
        code: "IMMUTABLE_CONFLICT",
      },
    )
  })
})
