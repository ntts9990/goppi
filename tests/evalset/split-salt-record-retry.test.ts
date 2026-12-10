import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import { authorLocalEvalset } from "../../src/evalset/local-authoring.js"
import { splitSaltRecordPath, unreadableSplitSaltRecord } from "../../src/evalset/split-salt.js"
import { ProjectError, storageFailureMayClear } from "../../src/project/errors.js"

// A read of the record that runs out of scan budget may clear when it is run again, so the
// refusal keeps its own guidance even when the record beside it is unsound too.
vi.mock("../../src/project/artifacts.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/project/artifacts.js")>()
  return {
    ...actual,
    readProjectFile: (async (...args: Parameters<typeof actual.readProjectFile>) => {
      if (String(args[1]).includes("/split-salts/"))
        throw new ProjectError("PUBLICATION_SCAN_BUDGET_EXHAUSTED", {
          artifact: basename(String(args[1])),
          budget: "passes",
        })
      return actual.readProjectFile(...args)
    }) as typeof actual.readProjectFile,
  }
})

const EVALSET_ID = "split-salt-retry-v1"
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("split salt record read that may clear on retry", () => {
  it("keeps its own code and guidance and does not blame the record", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-split-salt-retry-"))
    roots.push(root)
    const record = join(root, splitSaltRecordPath(EVALSET_ID))
    await mkdir(dirname(record), { recursive: true, mode: 0o700 })
    await writeFile(record, "{}", { mode: 0o644 })

    const refused = await authorLocalEvalset(root, curatedSpec(), {
      hasEarlierDraft: async () => false,
    }).then(
      () => undefined,
      (cause: unknown) => cause,
    )

    expect(refused).toBeInstanceOf(ProjectError)
    expect(refused).toMatchObject({ code: "PUBLICATION_SCAN_BUDGET_EXHAUSTED" })
    expect(storageFailureMayClear(refused)).toBe(true)
    expect(unreadableSplitSaltRecord(refused)).toBeUndefined()
  })
})

function curatedSpec() {
  return {
    schema: "goppi.evalset_authoring_spec.v1",
    evalset_id: EVALSET_ID,
    created_at: "2026-11-24T00:00:00Z",
    classification: "curated_development",
    split_policy: {
      schema: "goppi.split_policy.v1",
      algorithm: "sha256_threshold_v1",
      confirm_fraction: 0.5,
    },
    cases: ["split-salt-retry-a", "split-salt-retry-b"].map((caseId, index) => ({
      case_id: caseId,
      family: "split-salt-retry",
      instruction: `Return ${index} plus ${index} as JSON with an answer field.`,
      verifier: { verifier_id: "split-salt-verifier-v1", outcome: "binary" },
      budget: { max_steps: 2, max_tokens: 256, max_cost_usd: 0, timeout_ms: 5_000 },
      source: { kind: "manual", reference: `manual:${caseId}` },
      verifier_body: JSON.stringify({ expected_answer: index * 2 }),
    })),
  }
}
