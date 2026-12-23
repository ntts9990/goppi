import { describe, expect, it } from "vitest"
import {
  createOutputLineFilter,
  DROPPABLE_LINE_MAX_BYTES,
} from "../../src/runtime/output-line-filter.js"

const drops = (line: string) => line.startsWith("drop")

function filtered(input: Buffer, size: number): string {
  const filter = createOutputLineFilter(drops)
  const kept: Buffer[] = []
  for (let start = 0; start < input.length; start += size)
    kept.push(filter.push(input.subarray(start, start + size)))
  return Buffer.concat([...kept, filter.end()]).toString("utf8")
}

describe("output line filter", () => {
  const long = "x".repeat(DROPPABLE_LINE_MAX_BYTES)
  const lines = ["keep 1", "drop 1", "", "drop 2", "생각 é", `drop ${long}`, `${long}y`, "drop 3"]
  const kept = ["keep 1", "", "생각 é", `drop ${long}`, `${long}y`]

  it.each([1, 2, 7, 4_095, 4_096, 4_097, 1_000_000])(
    "drops the same whole short lines with chunks of %i bytes",
    (size) => {
      expect(filtered(Buffer.from(`${lines.join("\n")}\n`), size)).toBe(`${kept.join("\n")}\n`)
      // A last line without its end is output, whatever it starts with.
      expect(filtered(Buffer.from(`${lines.join("\n")}`), size)).toBe(`${kept.join("\n")}\ndrop 3`)
    },
  )

  it("does not hold back a line that is too long to be dropped", () => {
    const filter = createOutputLineFilter(drops)
    expect(filter.push(Buffer.from(`${long}yy`)).length).toBe(DROPPABLE_LINE_MAX_BYTES + 2)
    expect(filter.push(Buffer.from("drop\ndrop\nkeep")).toString()).toBe("drop\n")
    expect(filter.end().toString()).toBe("keep")
    expect(filter.end().length).toBe(0)
  })
})
