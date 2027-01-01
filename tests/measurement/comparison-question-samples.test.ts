import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"

import { describe, expect, it } from "vitest"

import {
  answerComparisonQuestion,
  type ComparisonAnswer,
  comparisonConclusion,
  comparisonPlanNotices,
} from "../../src/measurement/comparison-question.js"
import {
  checkGoppiDocumentVersion,
  type GoppiVersionAction,
} from "../../src/measurement/document-version.js"
import { pairedCaseTable } from "../../src/measurement/paired-case-decision.js"

type Loose = Readonly<Record<string, unknown>>
type Row = Readonly<{
  baseline: string
  candidate: string
  cases: number
  without_run?: readonly string[]
}>
type Group = Readonly<{ count: number; planned_cases: number; outcomes?: readonly Row[] }>
type PlannedCase = Readonly<{ case: string; group?: string }>
type Slot = Readonly<{ case: string; arm: string; repeat: number; outcome: string; run?: unknown }>
type Conclusion = Readonly<{ conclusion: string; conclusion_reason: string | null }>
type Shared = Readonly<{
  tables: readonly Readonly<{
    planned_cases: number
    threshold: string
    error: string
    required_improved: readonly number[]
  }>[]
  samples: readonly Readonly<{
    name: string
    input: Loose
    expected: Loose & Partial<Conclusion>
  }>[]
  planning: readonly Readonly<{
    name: string
    units: readonly Readonly<{ count: number; cases: number }>[]
    margin: string
    improvement_threshold: string
    notices: readonly string[]
  }>[]
  refused: readonly Readonly<{ name: string; input: Loose; code: string }>[]
  required_claims: readonly Readonly<{
    name: string
    input: Readonly<{ question: string; held_in: readonly string[]; held_out: readonly string[] }>
    code: string | null
  }>[]
  plans: readonly Readonly<{ name: string; input: Loose; code: string | null }>[]
  conclusions: readonly (Conclusion &
    Readonly<{
      question: ComparisonAnswer["question"]
      result: ComparisonAnswer["result"]
      eosa_check: "passed" | "failed"
      stages: Readonly<{
        held_in: Readonly<{ screen: Readonly<{ other_claims_passed: boolean }> }>
        held_out: Readonly<{ other_claims_passed: boolean }>
      }>
    }>)[]
  versions: readonly Readonly<{
    input: Readonly<{
      version: string | null
      action: string
      stated_for_the_gate?: boolean
      lock_stated_for_the_gate?: boolean
      input_of_the_ledger?: string
      groups?: boolean
    }>
    code: string | null
  }>[]
}>

const SAMPLES_SHA256 = "a99b4f6e9398f4c9d567055fd19da46093fb30d58c1c7114bae9c336efcde686"
const bytes = readFileSync(
  new URL("../../fixtures/conformance/comparison-question-v1/samples.json", import.meta.url),
)
const shared = JSON.parse(bytes.toString("utf8")) as Shared

// The samples count equal cases. A record of goppi names each case. The functions below change only
// the form: an absent field stays absent, and a value with a wrong type stays as it is.
function isObject(value: unknown): value is Loose {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function plannedCases(count: number, prefix: string, group?: string): PlannedCase[] {
  return Array.from({ length: count }, (_, index) => ({
    case: `${prefix}${index}`,
    ...(group === undefined ? {} : { group }),
  }))
}

function slotsOf(rows: readonly Row[], prefix: string): Slot[] {
  const pairs = rows.flatMap((row) => Array.from({ length: row.cases }, () => row))
  return pairs.flatMap(({ cases: _count, without_run, baseline, candidate, ...unknown }, index) =>
    Object.entries({ baseline, candidate }).map(([arm, outcome]) => ({
      ...unknown,
      case: `${prefix}${index}`,
      arm,
      repeat: 0,
      outcome,
      run: without_run?.includes(arm) ? null : `${prefix}${index}-${arm}`,
    })),
  )
}

function placed(value: Loose, prefix: string, allowBesideGroups = false): Loose {
  const { planned_cases, outcomes, groups, ...rest } = value
  // Flattening would lose the invalid placement of fields next to the groups.
  if (
    !allowBesideGroups &&
    groups !== undefined &&
    (planned_cases !== undefined || outcomes !== undefined)
  )
    return value
  const units = ((groups ?? []) as readonly Group[]).flatMap((group) =>
    Array.from({ length: group.count }, () => group),
  )
  const cases = [
    ...(Number.isSafeInteger(planned_cases) ? plannedCases(Number(planned_cases), prefix) : []),
    ...units.flatMap((group, index) =>
      plannedCases(group.planned_cases, `${prefix}${index}-`, `${prefix}${index}`),
    ),
  ]
  const slots = [
    ...slotsOf((outcomes ?? []) as readonly Row[], prefix),
    ...units.flatMap((group, index) => slotsOf(group.outcomes ?? [], `${prefix}${index}-`)),
  ]
  const hasCases = planned_cases !== undefined || groups !== undefined
  const hasOutcomes = outcomes !== undefined || units.some((group) => group.outcomes !== undefined)
  return { ...rest, ...(hasCases ? { cases } : {}), ...(hasOutcomes ? { outcomes: slots } : {}) }
}

function stageOf(name: string, value: unknown): unknown {
  if (!isObject(value)) return value
  const { status, screen, ...rest } = value
  const { passed, ...claims } = isObject(screen) ? screen : {}
  return {
    ...placed(rest, `${name}-`),
    ...(status === undefined ? {} : { state: status }),
    ...(passed === undefined ? {} : { screen_passed: passed }),
    ...claims,
  }
}

type Work = Loose & Readonly<{ cases: readonly PlannedCase[]; outcomes: readonly Slot[] }>

/** Give the first entry of a list a different value. */
function first<Entry>(entries: readonly Entry[], change: (entry: Entry) => Entry): Entry[] {
  return entries.map((entry, index) => (index === 0 ? change(entry) : entry))
}

const PROBLEMS: Readonly<Record<string, (work: Work) => Loose>> = {
  case_name_two_times_in_one_stage: ({ cases }) => ({ cases: [...cases.slice(1), cases[1]] }),
  slot_without_a_run: ({ outcomes }) => ({
    outcomes: first(outcomes, ({ run: _run, ...slot }) => slot),
  }),
  repeat_below_0: ({ outcomes }) => ({
    outcomes: first(outcomes, (slot) => ({ ...slot, repeat: -1 })),
  }),
  repeat_with_a_fraction: ({ outcomes }) => ({
    outcomes: first(outcomes, (slot) => ({ ...slot, repeat: 1.5 })),
  }),
  unknown_arm: ({ outcomes }) => ({
    outcomes: first(outcomes, (slot) => ({ ...slot, arm: "x" })),
  }),
  case_that_is_not_planned: ({ outcomes }) => ({
    outcomes: first(outcomes, (slot) => ({ ...slot, case: "another case" })),
  }),
  two_records_for_one_slot: ({ outcomes }) => ({ outcomes: [...outcomes, outcomes[0]] }),
  case_without_group_in_a_plan_with_groups: ({ cases }) => ({
    cases: first(cases, ({ group: _group, ...entry }) => entry),
  }),
  one_run_for_two_arms: ({ outcomes }) => ({
    outcomes: outcomes.map((slot) => ({ ...slot, run: `run of ${slot.case}` })),
  }),
}

/** The stages of a sample have different cases. Here they have the same names. */
function withSameNames({ held_in, ...stages }: Loose): Loose {
  const text = JSON.stringify(held_in).replaceAll('"held_in-', '"held_out-')
  return { ...stages, held_in: JSON.parse(text) }
}

function recordOf(input: Loose): Loose {
  const {
    record_problem: problem,
    violation_rate: _otherCriterion,
    control_arm,
    grouped,
    one_means_of_the_input,
    stages,
    ...fields
  } = input
  const renamed = {
    third_arm: control_arm,
    has_groups: grouped,
    one_means_of_input: one_means_of_the_input,
  }
  const { source } = fields
  const present = Object.entries(renamed).filter(([, value]) => value !== undefined)
  const work = placed(
    { ...fields, ...Object.fromEntries(present) },
    "case-",
    source === "goppi" && stages === undefined,
  )
  if (stages === undefined) {
    if (problem === undefined) return work
    const change = PROBLEMS[String(problem)]
    if (change === undefined) throw new Error(`Unknown problem of a record: ${String(problem)}`)
    return { ...work, ...change(work as Work) }
  }
  if (!isObject(stages)) return { ...work, stages }
  const staged = Object.fromEntries(
    Object.entries(stages).map(([name, value]) => [name, stageOf(name, value)]),
  )
  if (problem === undefined) return { ...work, stages: staged }
  if (problem !== "case_name_in_two_stages")
    throw new Error(`Unknown problem of a record: ${String(problem)}`)
  return { ...work, stages: withSameNames(staged) }
}

function slotCounts({
  stopped,
  blanks,
}: NonNullable<ComparisonAnswer["counts"]>["slots"]["baseline"]): Loose {
  return {
    agent_timeout: stopped.agent_timeout,
    stopped_or_failed: Object.fromEntries(
      Object.entries(stopped).filter(([, count]: readonly [string, number]) => count > 0),
    ),
    blanks,
  }
}

/** The values of an answer in the form of the samples. */
function shownOf(input: Loose): Loose {
  const answer = answerComparisonQuestion(recordOf(input))
  if (answer.kind === "refused") return { code: answer.code }
  const { result, reason, stage, notices, counts } = answer
  const { conclusion, reason: conclusion_reason } = comparisonConclusion(answer, "passed")
  return {
    result,
    reason,
    stage,
    notices,
    rule: counts?.rule ?? null,
    units: counts?.units ?? null,
    readings: counts?.readings ?? null,
    slots: counts && {
      baseline: slotCounts(counts.slots.baseline),
      candidate: slotCounts(counts.slots.candidate),
    },
    // The samples have a conclusion only for a test that goppi ran.
    ...(conclusion === "not_given" ? {} : { conclusion, conclusion_reason }),
  }
}

/** The samples show only a part of a plan. The other fields here are correct. */
function lockCode({ question, stages, ...fields }: Loose): string | null {
  const stage = (name: string, value: unknown) =>
    isObject(value) && (name === "held_in" || name === "held_out")
      ? { cases: plannedCases(30, `${name}-`), ...value }
      : value
  const locked = comparisonPlanNotices({
    source: "goppi",
    one_means: "pass",
    question,
    error_per_direction: "0.05",
    improvement_threshold: "0.05",
    missing_outcomes: "count_against_candidate",
    ...(question === "improvement" ? { minimum_pairs: 1 } : { margin: "0.2" }),
    third_arm: false,
    has_groups: false,
    independence_declared: true,
    ...(stages === undefined
      ? {}
      : {
          stages: isObject(stages)
            ? Object.fromEntries(
                Object.entries(stages).map(([name, value]) => [name, stage(name, value)]),
              )
            : stages,
        }),
    ...fields,
  })
  return locked.kind === "refused" ? locked.code : null
}

describe("shared comparison question samples", () => {
  it("keeps the bytes of the source file, and has a decision here for each part", () => {
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(SAMPLES_SHA256)
    const parts = Object.entries(shared).filter(([, value]) => Array.isArray(value))
    expect(Object.fromEntries(parts.map(([name, { length }]) => [name, length]))).toEqual({
      tables: 37,
      samples: 207,
      planning: 6,
      refused: 167,
      required_claims: 38,
      plans: 33,
      conclusions: 32,
      // Not compared. Only eosa reads its policies.
      policies: 31,
      // Not compared. Only eosa gives results for `harm_margin` alone and for multiple choices.
      harm_samples: 22,
      multiverse: 11,
      // Not compared. Goppi does not have the new versions of the records and policies yet.
      versions: 46,
    })
  })

  it.each(shared.samples)("answers $name", ({ input, expected }) => {
    expect(shownOf(input)).toEqual(expected)
  })

  it.each(shared.refused)("refuses $name", ({ input, code }) => {
    expect(shownOf(input)).toEqual({ code })
  })

  it.each(shared.planning)("plans $name", ({ units, notices, ...values }) => {
    const planned = placed(
      { groups: units.map(({ count, cases }) => ({ count, planned_cases: cases })) },
      "case-",
    )
    const record = {
      ...values,
      ...planned,
      source: "external",
      one_means: "pass",
      question: "non_regression",
      error_per_direction: "0.05",
      missing_outcomes: "count_against_candidate",
      third_arm: false,
      has_groups: true,
      independence_declared: true,
    }
    const { name: _name, ...plan } = record
    expect(comparisonPlanNotices(plan)).toEqual({ kind: "planned", notices })
  })

  it.each(shared.required_claims)("locks $name", ({ input: { question, ...claims }, code }) => {
    const { held_in, held_out } = claims
    const stages = {
      held_in: { required_claims: held_in },
      held_out: { required_claims: held_out },
    }
    // These samples test only the claim names, so give data_completeness a valid rate.
    const rate = held_in.includes("data_completeness") ? { maximum_case_drop_rate: "0.1" } : {}
    expect(lockCode({ question, stages, ...rate })).toBe(code)
  })

  it.each(shared.plans)("locks the plan $name", ({ input, code }) => {
    expect(lockCode(input)).toBe(code)
  })

  it.each(shared.conclusions)(
    "concludes $question, $result, $eosa_check",
    ({ question, result, eosa_check, stages, conclusion, conclusion_reason }) => {
      const other_claims_passed = {
        held_in: stages.held_in.screen.other_claims_passed,
        held_out: stages.held_out.other_claims_passed,
      }
      expect(comparisonConclusion({ question, result, other_claims_passed }, eosa_check)).toEqual({
        conclusion,
        reason: conclusion_reason,
      })
    },
  )

  it.each(shared.tables)("has the table for $planned_cases cases at $threshold", (expected) => {
    const { table } = pairedCaseTable({
      stage: "held_out",
      cases: expected.planned_cases,
      threshold: expected.threshold,
      error_per_direction: expected.error,
    })
    expect(table.required_improved).toEqual(expected.required_improved)
  })

  const isEosaOnlyVersion = ({ input }: Shared["versions"][number]) =>
    input.action === "calculate" ||
    input.input_of_the_ledger !== undefined ||
    input.groups !== undefined ||
    (typeof input.version === "string" &&
      !input.version.startsWith("goppi.") &&
      input.version !== "statistics_synthesis_policy.v99")

  const goppiVersions = shared.versions.filter((entry) => !isEosaOnlyVersion(entry))
  const eosaOnlyVersions = shared.versions.filter(isEosaOnlyVersion)

  it("partitions the 46 shared version samples into 28 Goppi-applicable and 18 eosa-only entries", () => {
    expect(goppiVersions).toHaveLength(28)
    expect(eosaOnlyVersions).toHaveLength(18)
  })

  it.each(goppiVersions)(
    "checks Goppi version $input.version for $input.action (gate=$input.stated_for_the_gate, lock=$input.lock_stated_for_the_gate)",
    ({ input, code }) => {
      const checked = checkGoppiDocumentVersion({
        version: input.version,
        action: input.action as GoppiVersionAction,
        stated_for_the_gate: input.stated_for_the_gate,
        lock_stated_for_the_gate: input.lock_stated_for_the_gate,
      })
      expect(checked.kind === "refused" ? checked.code : null).toBe(code)
    },
  )
})
