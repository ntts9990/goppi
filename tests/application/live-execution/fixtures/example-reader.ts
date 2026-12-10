import { assertLocalExampleUnchanged } from "../../../../src/application/live-execution/example.js"

const root = process.argv[2]
if (root === undefined) throw new Error("project root required")

process.send?.({ kind: "ready" })
try {
  await assertLocalExampleUnchanged(root, {
    scenario: "better",
    approval: { reviewer_id: "example-driver", decided_at: "2026-09-10T02:00:00Z" },
  })
  process.send?.({ kind: "result", status: "accepted" })
} catch (error) {
  process.send?.({
    kind: "result",
    status: "rejected",
    code: error instanceof Error && "code" in error ? error.code : undefined,
  })
}
