import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import type { ReadProjectFileOptions } from "../../../src/project/artifacts.js"

const reads = vi.hoisted(() => ({
  artifactPath: undefined as string | undefined,
  artifactReads: 0,
}))

vi.mock("../../../src/project/artifacts.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/project/artifacts.js")>()
  return {
    ...actual,
    async readProjectFile(root: string, input: unknown, options?: ReadProjectFileOptions) {
      if (typeof input === "string" && input === reads.artifactPath) {
        reads.artifactReads += 1
        if (reads.artifactReads === 2) {
          await writeFile(join(root, input), '{"corrupt":true}\n', "utf8")
        }
      }
      return actual.readProjectFile(root, input, options)
    },
  }
})

import { runManualCycle } from "../../../src/application/cycle/service.js"
import {
  createLocalStageStore,
  readAuthenticatedLocalPreparedStage,
} from "../../../src/application/live-execution/stage-store.js"
import { createFixture } from "../cycle-fixtures.js"

const KEY = Uint8Array.from({ length: 32 }, (_, index) => index + 1)
const IDENTITY = `sha256:${"a".repeat(64)}`
const roots = new Set<string>()

afterEach(async () => {
  reads.artifactPath = undefined
  reads.artifactReads = 0
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("authenticated local stage bounded reads", () => {
  it("does not reopen artifact bytes after the bounded file-store read", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-local-stage-single-read-"))
    roots.add(root)
    const fixture = createFixture(root)
    const local = createLocalStageStore({
      projectRoot: root,
      key: KEY,
      executionIdentityDigest: IDENTITY,
    })
    const result = await runManualCycle(fixture.input, {
      ...fixture.ports,
      ...local,
      context: { ...fixture.ports.context, artifactAttestationKey: KEY },
    })
    const artifact = result.stage_artifacts[0]
    if (artifact === undefined) throw new Error("missing test stage")
    reads.artifactPath = `.goppi/runs/${artifact.run_id.slice(7)}/artifacts/${artifact.content_digest.slice(7)}.json`

    await expect(
      readAuthenticatedLocalPreparedStage({
        projectRoot: root,
        key: KEY,
        executionIdentityDigest: IDENTITY,
        runId: artifact.run_id,
        stage: artifact.stage,
        stageInputDigest: artifact.stage_input_digest,
      }),
    ).resolves.toMatchObject({ artifact })
    expect(reads.artifactReads).toBe(1)
  })
})
