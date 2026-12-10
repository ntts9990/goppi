import { describe, expect, it } from "vitest"

import {
  createIsolatedScorerProgram,
  resolveIsolatedScorerPlanProgram,
} from "../../../src/application/live-execution/isolated-scorer-program.js"
import { createCompareVerifierProgram } from "../../../src/verifier/compare-verifier-scripts.js"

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
})
