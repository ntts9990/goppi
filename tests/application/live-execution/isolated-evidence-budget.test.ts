import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "vitest"
import {
  createIsolatedEvidenceReadBudget,
  createIsolatedRunReadScopes,
} from "../../../src/application/live-execution/isolated-evidence-port.js"
import { ensurePrivateProjectDirectory, readProjectFile } from "../../../src/project/artifacts.js"

describe("isolated execution read allowance", () => {
  it("supports an actual project read at the 200-case allowance without widening ordinary reads", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-isolated-read-budget-"))
    try {
      const directory = await ensurePrivateProjectDirectory(root, ".goppi/objects")
      await writeFile(join(directory, "sample.json"), "x", { mode: 0o600 })
      const budget = createIsolatedEvidenceReadBudget({
        currentCaseCount: 200,
        plannedRepeatCount: 1,
        existingObservationEntries: 0,
      })
      const initial = budget.remainingBytes

      await expect(readProjectFile(root, ".goppi/objects/sample.json", { budget })).resolves.toBe(
        "x",
      )
      expect(budget.remainingBytes).toBe(initial - 1)
      await expect(
        readProjectFile(root, ".goppi/objects/sample.json", {
          budget: { remainingBytes: 64 * 1024 * 1024 + 1 },
        }),
      ).rejects.toThrow("READ_BUDGET_INVALID")
      await expect(
        readProjectFile(root, ".goppi/objects/sample.json", {
          budget: {
            remainingBytes: 8 * 1024 * 1024 * 1024 + 1,
            maxBytes: 8 * 1024 * 1024 * 1024 + 1,
          },
        }),
      ).rejects.toThrow("READ_BUDGET_INVALID")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it.each([0, 201, 1.5])("rejects an unsupported case count %s", (caseCount) => {
    expect(() =>
      createIsolatedEvidenceReadBudget({
        currentCaseCount: caseCount,
        plannedRepeatCount: 1,
        existingObservationEntries: 0,
      }),
    ).toThrow("ISOLATED_CASE_COUNT_INVALID")
  })

  it("includes prior stages and all planned repeats, refusing an over-cap plan before a read", () => {
    const later = createIsolatedEvidenceReadBudget({
      currentCaseCount: 200,
      plannedRepeatCount: 2,
      existingObservationEntries: 500,
    })
    const first = createIsolatedEvidenceReadBudget({
      currentCaseCount: 200,
      plannedRepeatCount: 1,
      existingObservationEntries: 0,
    })
    expect(later.remainingBytes).toBeGreaterThan(first.remainingBytes)
    expect(() =>
      createIsolatedEvidenceReadBudget({
        currentCaseCount: 200,
        plannedRepeatCount: 4,
        existingObservationEntries: 0,
      }),
    ).toThrow("ISOLATED_EVIDENCE_READ_BUDGET_UNSUPPORTED")
  })

  it("keeps resumed stage scopes fixed rather than adding completed observations twice", () => {
    const scopes = createIsolatedRunReadScopes({ same_batch: 151, held_in: 151, held_out: 200 }, 1)
    const heldOut = scopes.get("held_out")
    if (heldOut === undefined) throw new Error("missing held-out read scope")
    expect(heldOut.existingObservationEntries).toBe(3 * 2 * (151 + 151))
    expect(() => createIsolatedEvidenceReadBudget(heldOut)).not.toThrow()
    expect(() =>
      createIsolatedEvidenceReadBudget({
        ...heldOut,
        existingObservationEntries: heldOut.existingObservationEntries + 3 * 2 * 151,
      }),
    ).toThrow("ISOLATED_EVIDENCE_READ_BUDGET_UNSUPPORTED")
  })
})
