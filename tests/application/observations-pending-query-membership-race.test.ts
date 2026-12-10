import { mkdtemp, rename, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, expect, it, vi } from "vitest"

const pendingChildMove = vi.hoisted(() => ({ enabled: false }))

vi.mock("../../src/project/artifacts.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/project/artifacts.js")>()
  return {
    ...actual,
    readProjectFile: async (...args: Parameters<typeof actual.readProjectFile>) => {
      const contents = await actual.readProjectFile(...args)
      const relative = String(args[1])
      if (
        pendingChildMove.enabled &&
        relative.startsWith(".goppi/observations/private/pending-baseline/")
      ) {
        pendingChildMove.enabled = false
        await rename(
          join(args[0], relative),
          join(args[0], ".goppi/observations/private/moved-checkpoint.json"),
        )
      }
      return contents
    },
  }
})

import { listPendingBaselineAnswerMetadata } from "../../src/application/observations/pending-query.js"
import { savePendingBaselineAnswer } from "../../src/application/observations/store.js"

const EVALSET = `sha256:${"a".repeat(64)}`
const INPUT = `sha256:${"b".repeat(64)}`
const VERIFIER = `sha256:${"c".repeat(64)}`
const roots = new Set<string>()

afterEach(async () => {
  pendingChildMove.enabled = false
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

it("fails closed when a filtered checkpoint child is moved during enumeration", async () => {
  const root = await mkdtemp(join(tmpdir(), "goppi-pending-query-membership-race-"))
  roots.add(root)
  await savePendingBaselineAnswer(root, {
    identity: {
      case_id: "case-selected",
      repeat_index: 0,
      attempt_id: "filtered-out",
      evalset_digest: EVALSET,
      input_digest: INPUT,
      verifier_digest: VERIFIER,
    },
    retention_profile: "audit_private",
    answer: { value: "private answer" },
    runner_receipt: { attempt_id: "filtered-out" },
  })
  pendingChildMove.enabled = true

  expect(
    await listPendingBaselineAnswerMetadata(root, {
      expected_attempt_ids: ["selected"],
      evalset_digest: EVALSET,
    }),
  ).toMatchObject({
    inventory_complete: false,
    reason_codes: ["invalid_entry"],
    scanned_entries: 1,
    items: [],
  })
})
