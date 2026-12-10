import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import {
  calculateExecutionScopeRunnerCeiling,
  calculateScopedExecutionIdentity,
  loadLocalExecutionScope,
  sealLocalExecutionScope,
  storeLocalExecutionScope,
} from "../../../src/application/live-execution/execution-scope.js"

const DIGEST = `sha256:${"a".repeat(64)}`
const key = Uint8Array.from({ length: 32 }, (_, index) => index)
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("authenticated local execution scope", () => {
  it("binds the pause ceiling and refuses authenticated-byte tampering", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-execution-scope-"))
    roots.push(root)
    const scoped = calculateScopedExecutionIdentity({
      baseExecutionIdentityDigest: DIGEST,
      pauseAfterStage: "same_batch",
      maxFreshRunnerAttempts: 42,
    })
    const scope = sealLocalExecutionScope(
      {
        schema: "goppi.local_execution_scope.v1",
        alias: "study-run",
        backend: "native",
        plan_digest: DIGEST,
        base_execution_identity_digest: DIGEST,
        scoped_execution_identity_digest: scoped,
        approved_draft_digest: DIGEST,
        evalset_digest: DIGEST,
        assignment_digest: DIGEST,
        pause_after_stage: "same_batch",
        max_fresh_runner_attempts: 42,
      },
      key,
    )
    await storeLocalExecutionScope(root, scope, key)
    await expect(loadLocalExecutionScope(root, "study-run", key)).resolves.toEqual(scope)

    const path = join(root, ".goppi/execution-scopes/study-run.json")
    const stored = JSON.parse(await readFile(path, "utf8"))
    await writeFile(path, `${JSON.stringify({ ...stored, max_fresh_runner_attempts: 84 })}\n`)
    await expect(loadLocalExecutionScope(root, "study-run", key)).rejects.toMatchObject({
      code: "LOCAL_EXECUTION_SCOPE_INVALID",
    })
  })

  it("computes exact cumulative ceilings without granting confirm access", () => {
    const assignments = [
      ...Array.from({ length: 21 }, () => ({ split: "explore" as const })),
      ...Array.from({ length: 4 }, () => ({ split: "confirm" as const })),
    ]
    expect(calculateExecutionScopeRunnerCeiling(assignments, 1, "same_batch")).toBe(42)
    expect(calculateExecutionScopeRunnerCeiling(assignments, 1, "held_in")).toBe(84)
  })
})
