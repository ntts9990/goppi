import { describe, expect, it } from "vitest"

import {
  createIsolatedScorerProgram,
  resolveIsolatedScorerPlanProgram,
} from "../../../src/application/live-execution/isolated-scorer-program.js"
import {
  createCompareVerifierProgram,
  createHistoricalCompareJsonVerifierProgram,
} from "../../../src/verifier/compare-verifier-scripts.js"

describe("isolated JSON scorer reconstruction", () => {
  it("recreates historical v1 and private v2 programs from exact stored bodies", () => {
    for (const program of [
      createCompareVerifierProgram({ kind: "json", expected: '{"ok":true}' }),
      createCompareVerifierProgram({
        kind: "json",
        expected: '{"ok":true}',
        commitment_nonce: "a".repeat(64),
      }),
    ]) {
      expect(createIsolatedScorerProgram(program.body)).toEqual(program)
    }
  })

  it("refuses a malformed private nonce before reconstructing a scorer", () => {
    const program = createCompareVerifierProgram({
      kind: "json",
      expected: "true",
      commitment_nonce: "b".repeat(64),
    })
    expect(() =>
      createIsolatedScorerProgram(program.body.replace("b".repeat(64), "B".repeat(64))),
    ).toThrow("ISOLATED_JSON_SCORER_BODY_INVALID")
  })

  it("upgrades only the historical generated JSON scorer to the approved private program", () => {
    const old = createCompareVerifierProgram({ kind: "json", expected: "true" })
    const privateProgram = createCompareVerifierProgram({
      kind: "json",
      expected: "false",
      commitment_nonce: "c".repeat(64),
    })
    expect(resolveIsolatedScorerPlanProgram(old, [privateProgram.body])).toEqual({
      executable: privateProgram.executable,
      argv: privateProgram.argv,
    })
    expect(resolveIsolatedScorerPlanProgram(privateProgram, [privateProgram.body])).toEqual(
      privateProgram,
    )
    expect(resolveIsolatedScorerPlanProgram(old, [old.body])).toBe(old)
  })

  it("refuses unrelated programs, empty material, and mixed scorer generations", () => {
    const old = createCompareVerifierProgram({ kind: "json", expected: "true" })
    const privateProgram = createCompareVerifierProgram({
      kind: "json",
      expected: "true",
      commitment_nonce: "d".repeat(64),
    })
    for (const [submitted, bodies] of [
      [{ executable: old.executable, argv: ["-e", "custom"] }, [privateProgram.body]],
      [old, []],
      [old, [old.body, privateProgram.body]],
    ] as const) {
      expect(() => resolveIsolatedScorerPlanProgram(submitted, bodies)).toThrow(
        "ISOLATED_JSON_VERIFIER_PLAN_MISMATCH",
      )
    }
  })

  it("keeps sealed v1 and v2 programs on their original JSON semantics", () => {
    for (const spec of [
      { kind: "json", expected: '{"result":"caf\u00e9"}' },
      { kind: "json", expected: '{"result":"caf\u00e9"}', commitment_nonce: "e".repeat(64) },
    ] as const) {
      const old = createHistoricalCompareJsonVerifierProgram(spec)
      const current = createCompareVerifierProgram(spec)
      expect(createIsolatedScorerProgram(old.body, old)).toEqual(old)
      expect(createIsolatedScorerProgram(current.body, current)).toEqual(current)
      expect(resolveIsolatedScorerPlanProgram(old, [old.body])).toEqual(old)
      expect(resolveIsolatedScorerPlanProgram(current, [current.body])).toEqual(current)
    }
    const oldPlaceholder = createHistoricalCompareJsonVerifierProgram({
      kind: "json",
      expected: "null",
    })
    const oldPrivate = createHistoricalCompareJsonVerifierProgram({
      kind: "json",
      expected: '{"result":"caf\u00e9"}',
      commitment_nonce: "f".repeat(64),
    })
    expect(resolveIsolatedScorerPlanProgram(oldPlaceholder, [oldPrivate.body])).toEqual({
      executable: oldPrivate.executable,
      argv: oldPrivate.argv,
    })
  })

  it("keeps old colliding keys readable only with their pinned old program", () => {
    const old = createHistoricalCompareJsonVerifierProgram({
      kind: "json",
      expected: '{"caf\u00e9":1,"cafe\u0301":2}',
    })
    expect(createIsolatedScorerProgram(old.body, old)).toEqual(old)
    expect(() => createIsolatedScorerProgram(old.body)).toThrow()
    expect(() =>
      resolveIsolatedScorerPlanProgram({ executable: old.executable, argv: ["-e", "forged"] }, [
        old.body,
      ]),
    ).toThrow("ISOLATED_JSON_VERIFIER_PLAN_MISMATCH")
  })
})
