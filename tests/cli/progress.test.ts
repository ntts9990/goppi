import { describe, expect, it } from "vitest"

import { createProgressPrinter } from "../../src/cli/progress.js"

describe("progress lines", () => {
  it("numbers steps when enabled and prints nothing otherwise", () => {
    let shownText = ""
    let hiddenText = ""
    const shown = createProgressPrinter({
      total: 3,
      enabled: true,
      write: (text) => (shownText += text),
    })
    const hidden = createProgressPrinter({
      total: 3,
      enabled: false,
      write: (text) => (hiddenText += text),
    })

    for (const printer of [shown, hidden]) {
      printer.line("heading")
      printer.step(1, "first")
      printer.step(3, "last")
    }

    expect(shownText).toBe("heading\n[1/3] first\n[3/3] last\n")
    expect(hiddenText).toBe("")
  })
})
