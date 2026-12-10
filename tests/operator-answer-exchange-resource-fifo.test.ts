import { expect, it, vi } from "vitest"

const open = vi.hoisted(() => vi.fn())
vi.mock("../src/project/file-descriptors.js", () => ({ openNonBlockingNoFollow: open }))

import { loadOperatorAnswerUme1SchemaBytes } from "../src/operator-answer-exchange-resource.js"

it("rejects a special-file resource before reading and closes its descriptor", async () => {
  const read = vi.fn()
  const close = vi.fn()
  open.mockResolvedValue({
    stat: async () => ({ isFile: () => false, size: 0 }),
    read,
    close,
  })

  await expect(loadOperatorAnswerUme1SchemaBytes()).rejects.toThrow(
    "operator answer UME-1 schema resource size mismatch",
  )
  expect(open).toHaveBeenCalledOnce()
  expect(read).not.toHaveBeenCalled()
  expect(close).toHaveBeenCalledOnce()
})
