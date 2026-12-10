import { lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"
import { sealPreparedCase } from "../../../src/application/live-execution/evaluation-checkpoint-contracts.js"
import {
  PREPARED_CASE_MAX_BYTES,
  preparedCaseCheckpointPath,
  readPreparedCaseCheckpoint,
  writePreparedCaseCheckpoint,
} from "../../../src/application/live-execution/evaluation-checkpoint-store.js"
import { calculateTraceDigest } from "../../../src/binding/trace-digest.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import {
  PREPARED_CASE_TEST_KEY as key,
  preparedCaseFixture as prepared,
} from "./evaluation-checkpoint-fixtures.js"

const roots = new Set<string>()
async function projectRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "goppi-prepared-case-"))
  roots.add(root)
  return root
}
const budget = () => ({ remainingBytes: PREPARED_CASE_MAX_BYTES })

afterEach(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true })
  roots.clear()
})

describe("isolated JSON prepared case store", () => {
  it("writes one private authenticated checkpoint and reads it without a new runner", async () => {
    const root = await projectRoot()
    const payload = prepared()
    const path = preparedCaseCheckpointPath(payload)
    const checkpoint = await writePreparedCaseCheckpoint(root, payload, key, budget())

    expect(path).not.toContain(payload.case_id)
    expect((await lstat(join(root, path))).mode & 0o077).toBe(0)
    expect(await readFile(join(root, path), "utf8")).toBe(`${canonicalJson(checkpoint)}\n`)
    await expect(readPreparedCaseCheckpoint(root, payload, key, budget())).resolves.toEqual(
      checkpoint,
    )
    await expect(writePreparedCaseCheckpoint(root, payload, key, budget())).resolves.toEqual(
      checkpoint,
    )
  })

  it("refuses a conflicting write or another project key", async () => {
    const root = await projectRoot()
    const payload = prepared()
    await writePreparedCaseCheckpoint(root, payload, key, budget())

    await expect(
      writePreparedCaseCheckpoint(root, prepared({ answer: "different" }), key, budget()),
    ).rejects.toMatchObject({ code: "IMMUTABLE_CONFLICT" })
    await expect(
      readPreparedCaseCheckpoint(root, payload, new Uint8Array(32).fill(8), budget()),
    ).rejects.toMatchObject({ code: "AUTHENTICATED_ARTIFACT_INVALID" })
  })

  it("distinguishes an absent checkpoint from corruption and a wrong bound identity", async () => {
    const root = await projectRoot()
    const payload = prepared()
    await expect(readPreparedCaseCheckpoint(root, payload, key, budget())).resolves.toBeUndefined()
    const path = preparedCaseCheckpointPath(payload)
    const checkpoint = await writePreparedCaseCheckpoint(root, payload, key, budget())
    await writeFile(join(root, path), `${canonicalJson({ ...checkpoint, answer: "tampered" })}\n`)
    await expect(readPreparedCaseCheckpoint(root, payload, key, budget())).rejects.toMatchObject({
      code: "AUTHENTICATED_ARTIFACT_INVALID",
    })

    const otherRoot = await projectRoot()
    const other = sealPreparedCase(prepared({ case_id: "case-002" }), key)
    await writePreparedCaseCheckpoint(otherRoot, payload, key, budget())
    await writeFile(join(otherRoot, path), `${canonicalJson(other)}\n`)
    await expect(readPreparedCaseCheckpoint(otherRoot, payload, key, budget())).rejects.toThrow(
      "PREPARED_CASE_IDENTITY_MISMATCH",
    )
  })

  it("accepts a long approved case ID while rejecting surrogate path collisions", async () => {
    const root = await projectRoot()
    const longCase = prepared({ case_id: "x".repeat(300) })
    const checkpoint = await writePreparedCaseCheckpoint(root, longCase, key, budget())

    await expect(readPreparedCaseCheckpoint(root, longCase, key, budget())).resolves.toEqual(
      checkpoint,
    )
    expect(() => preparedCaseCheckpointPath({ ...longCase, case_id: "\ud800" })).toThrow()
    expect(() => preparedCaseCheckpointPath({ ...longCase, case_id: "\udc00" })).toThrow()
  })

  it("refuses an oversized prepared trace before publishing its checkpoint", async () => {
    const root = await projectRoot()
    const base = prepared()
    const resource = base.trace.resourceSpans[0]
    const scope = resource?.scopeSpans[0]
    const span = scope?.spans[0]
    if (resource === undefined || scope === undefined || span === undefined) {
      throw new Error("trace fixture incomplete")
    }
    const trace = {
      ...base.trace,
      resourceSpans: [
        {
          ...resource,
          scopeSpans: [
            {
              ...scope,
              spans: [
                {
                  ...span,
                  attributes: [
                    ...span.attributes,
                    {
                      key: "oversize",
                      value: { stringValue: "x".repeat(PREPARED_CASE_MAX_BYTES) },
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    }
    const payload = prepared({ trace, trace_digest: calculateTraceDigest(trace) })

    await expect(writePreparedCaseCheckpoint(root, payload, key, budget())).rejects.toMatchObject({
      code: "ARTIFACT_TOO_LARGE",
    })
    await expect(readPreparedCaseCheckpoint(root, payload, key, budget())).resolves.toBeUndefined()
  })
})
