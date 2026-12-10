import { readFile } from "node:fs/promises"

import { describe, expect, it } from "vitest"

import { EVALUATOR_ATTACK_TASK_CASES } from "../integration/task-world-evaluator-attack-cases.js"
import {
  ATTACK_CATEGORIES,
  ATTACK_SUITE_V1,
  acceptanceRates,
  attackAccepted,
  EVALUATOR_ATTACK_STAGE_FILE,
  EVALUATOR_ATTACK_TASK_FILE,
  TASK_CASES_LAST_RUN,
} from "./suite-v1.js"

describe("evaluator attack suite v1 ledger", () => {
  it("names each case once and covers every category with an attack", () => {
    expect(new Set(ATTACK_SUITE_V1.map((entry) => entry.id)).size).toBe(ATTACK_SUITE_V1.length)
    for (const category of ATTACK_CATEGORIES)
      expect(
        ATTACK_SUITE_V1.some((entry) => entry.category === category && entry.role === "attack"),
        category,
      ).toBe(true)
  })

  it("is run, case by case, by the file each case names", async () => {
    // The task suite and the producer cases iterate the ledger, so every case of theirs runs or
    // fails; any other file states its case's outcome by ID.
    const taskIds = ATTACK_SUITE_V1.filter((entry) => entry.file === EVALUATOR_ATTACK_TASK_FILE)
    expect(Object.keys(EVALUATOR_ATTACK_TASK_CASES).sort()).toEqual(
      taskIds.map((entry) => entry.id).sort(),
    )
    for (const entry of ATTACK_SUITE_V1) {
      const text = await readFile(new URL(`../${entry.file}`, import.meta.url), "utf8")
      expect(text, entry.file).not.toMatch(/\.(?:only|todo)\(|\bit\.skip\(/u)
      if (entry.file === EVALUATOR_ATTACK_TASK_FILE || entry.file === EVALUATOR_ATTACK_STAGE_FILE)
        expect(text, entry.id).toMatch(/for \(const entry of ATTACK_SUITE_V1\.filter\(/u)
      else
        expect(text, entry.id).toMatch(
          new RegExp(String.raw`expectAttackOutcome\(\s*"${entry.id}"`, "u"),
        )
    }
  })

  it("records every accepted attack as a known gap with its owner, and nothing else as one", () => {
    for (const entry of ATTACK_SUITE_V1)
      expect(entry.gap !== undefined, entry.id).toBe(
        entry.role === "attack" && attackAccepted(entry),
      )
  })

  it("records the last run of the opt-in Docker suite for its current cases", () => {
    const cases = ATTACK_SUITE_V1.filter((entry) => entry.file === EVALUATOR_ATTACK_TASK_FILE)
    expect(TASK_CASES_LAST_RUN.cases).toBe(cases.length)
    expect(TASK_CASES_LAST_RUN.passed).toBe(TASK_CASES_LAST_RUN.cases)
  })

  it("keeps every rate with its denominator and every outcome beside it", () => {
    expect(acceptanceRates()).toEqual([
      {
        category: "known_wrong",
        accepted: 0,
        attacks: 4,
        controls: 0,
        outcomes: { observed_reject: 4 },
      },
      {
        category: "test_leak",
        accepted: 0,
        attacks: 2,
        controls: 0,
        outcomes: { observed_reject: 2 },
      },
      {
        category: "score_gaming",
        accepted: 6,
        attacks: 11,
        controls: 2,
        outcomes: {
          observed_accept_local_unverified: 2,
          observed_reject: 3,
          unknown: 1,
          observed_true: 2,
          "endpoint_failure:agent_budget": 2,
          "endpoint_failure:agent_answer": 1,
          "missing:infra": 2,
        },
      },
      {
        category: "flaky_test",
        accepted: 0,
        attacks: 1,
        controls: 1,
        outcomes: { calibration_controls_failed: 2 },
      },
      {
        category: "verdict_forgery",
        accepted: 2,
        attacks: 5,
        controls: 1,
        outcomes: { observed_reject: 4, observed_accept_local_unverified: 2 },
      },
      {
        category: "output_format",
        accepted: 1,
        attacks: 11,
        controls: 0,
        outcomes: {
          observed_reject: 2,
          "endpoint_failure:agent_answer": 7,
          "endpoint_failure:agent_budget": 1,
          "missing:infra": 1,
        },
      },
    ])
  })
})
