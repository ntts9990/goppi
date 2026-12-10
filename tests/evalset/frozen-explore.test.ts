import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { calculateEvalsetApprovalReceiptDigest } from "../../src/evalset/authoring.js"
import {
  approveLocalEvalset,
  authorLocalEvalset,
  loadFrozenLocalExploreCases,
  loadLocalPrivateCases,
} from "../../src/evalset/local-authoring.js"

const MAX = 8 * 1024 * 1024
const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("frozen approved explore material", () => {
  it("preserves approval set semantics while keeping partition execution order", async () => {
    const { root, approved } = await fixture()
    const receipt = { ...approved.receipt, case_ids: [...approved.receipt.case_ids].reverse() }
    receipt.content_digest = calculateEvalsetApprovalReceiptDigest(receipt)
    const result = await loadFrozenLocalExploreCases(
      root,
      { ...approved, receipt },
      {
        maxBytes: MAX,
        readBudget: { remainingBytes: MAX },
      },
    )
    expect(result.map((item) => item.case_id)).toEqual(approved.partition.explore_case_ids)
  })

  it("matches legacy bytes and remains usable without current approval or confirm files", async () => {
    const { root, approved, privateRoot } = await fixture()
    const prior = await loadLocalPrivateCases(root, approved, "held_in")
    await rm(join(root, ".goppi/evalset/approved"), { recursive: true })
    await rm(join(privateRoot, "confirm.json"))
    const budget = { remainingBytes: MAX }
    const result = await loadFrozenLocalExploreCases(root, approved, {
      maxBytes: MAX,
      readBudget: budget,
    })
    expect(result).toEqual(prior)
    expect(result.map((item) => item.case_id)).toEqual(approved.partition.explore_case_ids)
    expect(budget.remainingBytes).toBeLessThan(MAX)
    await expect(loadLocalPrivateCases(root, approved, "held_in")).rejects.toThrow()
  })

  it("accepts exact private byte limits and rejects a one-byte deficient read budget", async () => {
    const { root, approved, privateRoot } = await fixture()
    const bytes = (await readFile(join(privateRoot, "explore.json"))).length
    const exact = { remainingBytes: bytes }
    await loadFrozenLocalExploreCases(root, approved, { maxBytes: bytes, readBudget: exact })
    expect(exact.remainingBytes).toBe(0)
    await expect(
      loadFrozenLocalExploreCases(root, approved, {
        maxBytes: bytes,
        readBudget: { remainingBytes: bytes - 1 },
      }),
    ).rejects.toThrow()
  })

  it("refuses oversized or missing material and incoherent frozen metadata", async () => {
    const { root, approved, privateRoot } = await fixture()
    const options = () => ({ maxBytes: MAX, readBudget: { remainingBytes: MAX } })
    await expect(
      loadFrozenLocalExploreCases(
        root,
        {
          ...approved,
          authoring: { ...approved.authoring, evalset_digest: `sha256:${"f".repeat(64)}` },
        },
        options(),
      ),
    ).rejects.toThrow()
    await writeFile(join(privateRoot, "explore.json"), " ".repeat(MAX + 1))
    await expect(loadFrozenLocalExploreCases(root, approved, options())).rejects.toThrow()
    await rm(join(privateRoot, "explore.json"))
    await expect(loadFrozenLocalExploreCases(root, approved, options())).rejects.toThrow()
  })

  it("does not permit callers to increase the private read ceiling", async () => {
    const { root, approved } = await fixture()
    await expect(
      loadFrozenLocalExploreCases(root, approved, {
        maxBytes: MAX + 1,
        readBudget: { remainingBytes: MAX },
      }),
    ).rejects.toThrow("FROZEN_EXPLORE_READ_LIMIT_INVALID")
    await expect(
      loadFrozenLocalExploreCases(root, approved, {
        maxBytes: MAX,
        readBudget: { remainingBytes: MAX + 1 },
      }),
    ).rejects.toThrow("FROZEN_EXPLORE_READ_LIMIT_INVALID")
  })
})

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "goppi-frozen-explore-"))
  roots.push(root)
  const authored = await authorLocalEvalset(
    root,
    {
      schema: "goppi.evalset_authoring_spec.v1",
      evalset_id: "local-authoring-v1",
      created_at: "2026-09-10T00:00:00Z",
      classification: "synthetic_fixture",
      split_policy: {
        schema: "goppi.split_policy.v1",
        algorithm: "sha256_threshold_v1",
        salt: "local-authoring-v1",
        confirm_fraction: 0.5,
      },
      cases: Array.from({ length: 8 }, (_, index) => {
        const id = `local-${String(index + 1).padStart(3, "0")}`
        return {
          case_id: id,
          family: "frozen-explore",
          instruction: id,
          verifier: { verifier_id: "frozen-verifier-v1", outcome: "binary" },
          budget: { max_steps: 1, max_tokens: 64, max_cost_usd: 0, timeout_ms: 1000 },
          source: { kind: "synthetic", reference: id },
          verifier_body: `private:${id}`,
        }
      }),
    },
    { hasEarlierDraft: async () => false },
  )
  const approved = await approveLocalEvalset(root, authored.draft.content_digest, {
    schema: "goppi.evalset_approval_spec.v1",
    decision: "approved",
    reviewer_id: "fixture",
    decided_at: "2026-09-10T01:00:00Z",
    case_ids: authored.public_case_ids,
    leakage_checklist: {
      no_solution_diffs: true,
      no_hidden_verifier_in_authoring: true,
      split_fixed_before_candidate_results: true,
      private_confirm_separated: true,
    },
  })
  return {
    root,
    approved,
    privateRoot: join(root, ".goppi/evalset/private", approved.evalset.content_digest.slice(7)),
  }
}
