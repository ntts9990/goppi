import { describe, expect, it } from "vitest"

import { identifierGrammars, patternSources } from "./identifier-grammar-owners.js"
import { ratchetLedgers } from "./ratchets.js"

describe("identifier grammar owners", () => {
  it("registers each grammar as a rule of the copies ledger, with the owner rule", () => {
    expect(Object.keys(ratchetLedgers.identifier_grammar_copies.rules)).toEqual([
      ...Object.keys(identifierGrammars),
      "grammar_owner_once",
    ])
  })

  it("reads literals and string RegExp calls, and no pattern inside text or a larger pattern", () => {
    const task = identifierGrammars["task_world_task_id"]?.pattern.source
    const sources = patternSources(
      "probe.ts",
      [
        "const a = /^task-[a-f0-9]{32}$/u",
        "const b = /^task-[a-f0-9]{32}$/",
        'const c = new RegExp("^task-[a-f0-9]{32}$", "u")',
        'const d = RegExp("^task-[a-f0-9]{32}$")',
        'const e = "/^task-[a-f0-9]{32}$/u"',
        "const f = `^task-[a-f0-9]{32}$`",
        "// /^task-[a-f0-9]{32}$/u",
        "const g = /^task-[a-f0-9]{32}$|^draft$/u",
      ].join("\n"),
    )
    expect(sources.filter((source) => source === task)).toHaveLength(4)
    // A slash written plainly in a RegExp string has the escaped source of the literal.
    expect(patternSources("probe.ts", 'new RegExp("^a/b$")')).toEqual(
      patternSources("probe.ts", "/^a\\/b$/"),
    )
  })
})
