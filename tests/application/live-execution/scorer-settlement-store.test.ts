import { lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"
import {
  readScorerSettlementCheckpoint,
  SCORER_SETTLEMENT_MAX_BYTES,
  scorerSettlementCheckpointPath,
  writeScorerSettlementCheckpoint,
} from "../../../src/application/live-execution/evaluation-checkpoint-store.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import { sealDockerProcessReceipt } from "../../../src/runtime/docker-contracts.js"
import { PREPARED_CASE_TEST_KEY as key } from "./evaluation-checkpoint-fixtures.js"
import { scorerSettlementFixture as fixture, scorerResponse } from "./scorer-settlement-fixture.js"

const roots = new Set<string>()
const budget = () => ({ remainingBytes: SCORER_SETTLEMENT_MAX_BYTES })
async function projectRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "goppi-scorer-settlement-"))
  roots.add(root)
  return root
}

afterEach(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true })
  roots.clear()
})

describe("isolated JSON scorer settlement store", () => {
  it("leaves a failed scorer receipt unsettled but rejects a conflicting existing settlement", async () => {
    const root = await projectRoot()
    const input = fixture()
    const { content_digest: _digest, ...receipt } = input.scorer_receipt
    const failed = {
      ...input,
      scorer_receipt: sealDockerProcessReceipt({
        ...receipt,
        termination_reason: "aborted",
        exit_code: 143,
        output_available: false,
        stdout_digest: null,
      }),
    }
    await expect(
      readScorerSettlementCheckpoint(root, failed, key, budget()),
    ).resolves.toBeUndefined()
    await writeScorerSettlementCheckpoint(root, input, key, budget())
    await expect(readScorerSettlementCheckpoint(root, failed, key, budget())).rejects.toMatchObject(
      {
        code: "AUTHENTICATED_ARTIFACT_INVALID",
      },
    )
  })

  it("distinguishes an absent settlement from the immutable private record", async () => {
    const root = await projectRoot()
    const input = fixture()
    expect(await readScorerSettlementCheckpoint(root, input, key, budget())).toBeUndefined()
    const checkpoint = await writeScorerSettlementCheckpoint(root, input, key, budget())
    const path = scorerSettlementCheckpointPath(input.producer)
    expect(path).not.toContain(input.producer.case_id)
    expect((await lstat(join(root, path))).mode & 0o077).toBe(0)
    expect(await readFile(join(root, path), "utf8")).toBe(`${canonicalJson(checkpoint)}\n`)
    await expect(readScorerSettlementCheckpoint(root, input, key, budget())).resolves.toEqual(
      checkpoint,
    )
    await expect(writeScorerSettlementCheckpoint(root, input, key, budget())).resolves.toEqual(
      checkpoint,
    )
  })

  it("rejects a changed response, changed source, wrong key and corrupt bytes", async () => {
    const root = await projectRoot()
    const input = fixture()
    const path = scorerSettlementCheckpointPath(input.producer)
    const checkpoint = await writeScorerSettlementCheckpoint(root, input, key, budget())
    const changed = fixture({
      response_text: scorerResponse(input.expected, { kind: "binary", value: false }),
    })
    await expect(
      writeScorerSettlementCheckpoint(root, changed, key, budget()),
    ).rejects.toMatchObject({ code: "IMMUTABLE_CONFLICT" })
    await expect(
      readScorerSettlementCheckpoint(root, input, new Uint8Array(32).fill(8), budget()),
    ).rejects.toThrow()
    await writeFile(join(root, path), `${canonicalJson({ ...checkpoint, response_text: "{}" })}\n`)
    await expect(readScorerSettlementCheckpoint(root, input, key, budget())).rejects.toMatchObject({
      code: "AUTHENTICATED_ARTIFACT_INVALID",
    })
  })
})
