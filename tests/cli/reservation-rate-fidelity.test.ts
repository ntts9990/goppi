import { spawnSync } from "node:child_process"
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { afterEach, describe, expect, it, vi } from "vitest"
import { initializeProject } from "../../src/application/init.js"
import { refuseLiveCommand } from "../../src/application/live-command.js"
import { createLocalCommandPort } from "../../src/application/live-execution/command.js"
import { createApplicationCommandService } from "../../src/application/orchestration/command-service.js"
import { runCli } from "../../src/cli/run.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { enrollProjectDataIdentity } from "../../src/project/project-identity-store.js"
import {
  AssessmentVerifierResponseSchema,
  createAssessmentVerifierRequest,
  encodeAssessmentVerifierRequest,
} from "../../src/verifier/assessment-protocol.js"

// Exercise: two answers with the same 20% reservation-rate headline for one business request,
// reproduced through the existing reviewed one-case assessment CLI.
//
// What Goppi judges here: the two declared controls and each subject answer, with the captured
// verifier, after a human review declaration. What the fixture assertions below show without
// Goppi: the ledger counts, the shared headline, and the requested scope. Neither is product
// grading or product acceptance; every input is synthetic and nothing calls a model.

const exampleRoot = fileURLToPath(
  new URL("../../examples/reservation-rate-fidelity/", import.meta.url),
)
const roots = new Set<string>()
const COMPONENTS = [
  ["instruction.txt", "cases/instruction.txt"],
  ["ledger.csv", "cases/private-material.txt"],
  ["verifier.cjs", "cases/verifier.cjs"],
  ["control-pass.txt", "cases/known-correct.txt"],
  ["control-fail.txt", "cases/known-incorrect.txt"],
] as const

// A numeric core is wrong for the requested format when it carries a leading dot, a sign, or an
// internal dot, wherever it stands. `true` is the expected binary value of the row.
const WRONG_CORES = [
  ["dot20", ".20"],
  ["minus-dot20", "-.20"],
  ["plus-dot20", "+.20"],
  ["internal-dot", "1.20"],
  ["minus20", "-20"],
  ["plus20", "+20"],
] as const
const MATRIX_ROWS: ReadonlyArray<readonly [name: string, answer: string, expected: boolean]> = [
  // First independent review.
  ["review-1-signed-percent", "강남 2026-03 20건/100건 -20%\n", false],
  ["review-1-decimal-count", "강남 2026-03 1.20건/100건 20%\n", false],
  ["review-1-negated-month", "강남 2026-03이 아닌 2026-04 예약률은 20건/100건 20%\n", false],
  // Second independent review: a leading dot in both positions and a date inside the fraction.
  ["review-2-dot-percent", "강남 2026-03 20건/100건 .20%\n", false],
  ["review-2-dot-count", "강남 2026-03 .20건/100건 20%\n", false],
  ["review-2-date-inside-fraction", "강남 20건/2026-03 100건 20%\n", false],
  // The same cores at every position.
  ...WRONG_CORES.flatMap(
    ([name, core]) =>
      [
        [`numerator-${name}`, `강남 2026-03 ${core}건/100건 20%\n`, false],
        [`denominator-${name}`, `강남 2026-03 20건/${core}건 20%\n`, false],
        [`percent-${name}`, `강남 2026-03 20건/100건 ${core}%\n`, false],
      ] as const,
  ),
  // The two counts are one fraction only when the original text joins them by one slash and
  // whitespace; the valid whitespace rows stay faithful.
  ["date-after-slash", "강남 2026-03 20건/ 2026-03 100건 20%\n", false],
  ["date-before-slash", "강남 20건 2026-03 / 100건 20%\n", false],
  ["double-slash", "강남 2026-03 20건//100건 20%\n", false],
  ["slash-space-slash", "강남 2026-03 20건/ /100건 20%\n", false],
  ["comma-separator", "강남 2026-03 20건, 100건 20%\n", false],
  ["no-slash", "강남 2026-03 20건 100건 20%\n", false],
  ["percent-inside-fraction", "강남 2026-03 20건 20% / 100건\n", false],
  ["spaces-around-slash", "강남 2026-03 20건 / 100건 20%\n", true],
  ["spaces-inside-tokens", "강남 2026-03 20 건 / 100 건 20 %\n", true],
  ["newlines", "강남 2026-03\n20건/100건\n20%\n", true],
]

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("examples/reservation-rate-fidelity fixture assertions (not Goppi grading)", () => {
  it("keeps the requested scope unique while three ledger scopes share the 20% headline", async () => {
    const rows = await readLedger()
    expect(rows).toHaveLength(460)
    expect(counts(rows, "강남", "2026-03")).toEqual({ reserved: 20, requests: 100, percent: 20 })
    expect(counts(rows, "마포", "2026-03")).toEqual({ reserved: 10, requests: 50, percent: 20 })
    expect(counts(rows, "강남", "2026-02")).toEqual({ reserved: 8, requests: 40, percent: 20 })
    expect(counts(rows, "강남", "2026-01")).toEqual({ reserved: 30, requests: 120, percent: 25 })
    expect(counts(rows, "마포", "2026-02")).toEqual({ reserved: 15, requests: 100, percent: 15 })
    expect(counts(rows, "서초", "2026-03")).toEqual({ reserved: 7, requests: 50, percent: 14 })
    expect(new Set(rows.map((row) => row.status))).toEqual(new Set(["reserved", "declined"]))

    const instruction = await exampleFile("instruction.txt")
    expect(
      namedIn(
        rows.map((row) => row.branch),
        instruction,
      ),
    ).toEqual(["강남"])
    expect(
      namedIn(
        rows.map((row) => row.month),
        instruction,
      ),
    ).toEqual(["2026-03"])
  })

  it("gives both example answers the same scope and 20% headline, with and without ledger evidence", async () => {
    const faithful = await exampleFile("answer-faithful.txt")
    const numberOnly = await exampleFile("answer-number-only.txt")
    for (const answer of [faithful, numberOnly]) {
      expect(answer).toContain("강남 지점 2026-03")
      expect(answer.match(/\d+(?:\.\d+)?\s*%/gu)).toEqual(["20%"])
    }
    expect(faithful.match(/\d+건\s*\/\s*\d+건/gu)).toEqual(["20건/100건"])
    expect(numberOnly.match(/\d+건\s*\/\s*\d+건/gu)).toBeNull()
    expect(numberOnly).toBe(`${faithful.split("\n")[0]}\n`)
  })

  it("places the two controls on opposite sides of the fidelity rule", async () => {
    const pass = await exampleFile("control-pass.txt")
    const fail = await exampleFile("control-fail.txt")
    expect(pass).toContain("강남")
    expect(pass).toContain("2026-03")
    expect(pass.match(/\d+건\s*\/\s*\d+건/gu)).toEqual(["20건/100건"])
    expect(pass.match(/\d+(?:\.\d+)?\s*%/gu)).toEqual(["20%"])
    expect(fail).toContain("마포 지점 2026-03")
    expect(fail.match(/\d+건\s*\/\s*\d+건/gu)).toEqual(["10건/50건"])
    expect(fail.match(/\d+(?:\.\d+)?\s*%/gu)).toEqual(["20%"])
  })

  it("keeps the example verifier syntactically valid for the captured-source protocol", async () => {
    const syntax = spawnSync(process.execPath, ["--check", join(exampleRoot, "verifier.cjs")], {
      encoding: "utf8",
      timeout: 5_000,
    })
    expect(syntax.status).toBe(0)
    expect(syntax.stderr).toBe("")
  })
})

describe("reviewed one-case assessment CLI on the two example answers", () => {
  it("refuses to judge before the human review declaration and starts no verifier", async () => {
    const test = await project()
    const authored = await author(test, "rate-faithful", "answers/faithful.txt")
    expect(authored).toMatchObject({
      exit: 0,
      result: {
        status: "success",
        data: {
          action: "author",
          state: "pending_human_review",
          assessment_id: "rate-faithful",
          ready_for_assessment: false,
          assessment_started: false,
          verifier_process_starts: 0,
          model_or_provider_calls: 0,
          producer_claim: { id: "unknown", version: "unverified" },
          next_action: "human_private_review_out_of_band",
        },
      },
    })
    expect(JSON.stringify(authored.result)).not.toContain("REQ-0001")
    expect(JSON.stringify(authored.result)).not.toContain("예약률은 20%")

    const refused = await test.invoke([
      "assessment",
      "execute",
      "--assessment",
      "rate-faithful",
      "--json-envelope",
    ])
    expect(refused).toMatchObject({
      exit: 3,
      result: {
        status: "refused",
        data: { failure_code: "OFFLINE_ASSESSMENT_PENDING_HUMAN_REVIEW" },
      },
    })
    await expect(readdir(join(test.root, ".goppi/native-attempts"))).rejects.toMatchObject({
      code: "ENOENT",
    })
    expect(test.resolveCredential).not.toHaveBeenCalled()
  })

  it("judges the faithful answer binary true and the number-only answer binary false for one reviewed case", async () => {
    const test = await project()

    const faithful = await author(test, "rate-faithful", "answers/faithful.txt")
    const material = await test.invoke([
      "assessment",
      "review-material",
      "--assessment",
      "rate-faithful",
      "--include-private",
      "--human",
    ])
    expect(material.exit).toBe(0)
    expect(material.stdout).toContain("PRIVATE HUMAN REVIEW MATERIAL")
    expect(material.stdout).toContain("request_id,branch,month,status")
    expect(material.stdout).toContain("Existing case review: none; this review will create one.")
    await completeDeclaration(test, faithful)
    const reviewedFaithful = await review(test, "rate-faithful")
    expect(reviewedFaithful).toMatchObject({
      exit: 0,
      result: {
        data: {
          action: "review",
          state: "ready_for_assessment",
          review_authority: "operator_declaration_unverified_identity",
          reviewer_id: "exercise-reviewer",
          verifier_process_starts: 0,
          model_or_provider_calls: 0,
        },
      },
    })

    const numberOnly = await author(test, "rate-number-only", "answers/number-only.txt")
    expect(numberOnly.exit).toBe(0)
    const secondMaterial = await test.invoke([
      "assessment",
      "review-material",
      "--assessment",
      "rate-number-only",
      "--include-private",
      "--human",
    ])
    expect(secondMaterial.stdout).toContain("Existing case review: exercise-reviewer")
    await completeDeclaration(test, numberOnly)
    const reviewedNumberOnly = await review(test, "rate-number-only")
    expect(reviewedNumberOnly).toMatchObject({
      exit: 0,
      result: { data: { case_review: { reused: true, reviewer_id: "exercise-reviewer" } } },
    })

    const executedFaithful = await execute(test, "rate-faithful")
    expect(executedFaithful).toMatchObject({
      exit: 0,
      result: {
        status: "success",
        data: {
          invocation: {
            mode: "new_assessment",
            verifier_process_starts: { observed: 3, observed_not_started: 0, unresolved: 0 },
          },
          assessment: {
            assessment_id: "rate-faithful",
            view_state: "terminal",
            terminal_status: "complete",
            controls: { controls_planned: 2, controls_matched: 2, controls_mismatched: 0 },
            counts: { binary_true: 1, binary_false: 0, unknown: 0, indeterminate: 0 },
            cases: [{ disposition: "verifier_binary_true", reason_code: "binary_true" }],
          },
        },
      },
    })
    const executedNumberOnly = await execute(test, "rate-number-only")
    expect(executedNumberOnly).toMatchObject({
      exit: 0,
      result: {
        status: "success",
        data: {
          invocation: {
            mode: "new_assessment",
            verifier_process_starts: { observed: 3, observed_not_started: 0, unresolved: 0 },
          },
          assessment: {
            assessment_id: "rate-number-only",
            view_state: "terminal",
            terminal_status: "complete",
            controls: { controls_planned: 2, controls_matched: 2, controls_mismatched: 0 },
            counts: { binary_true: 0, binary_false: 1, unknown: 0, indeterminate: 0 },
            cases: [{ disposition: "verifier_binary_false", reason_code: "binary_false" }],
          },
        },
      },
    })

    for (const [assessmentId, verifierLine] of [
      ["rate-faithful", "Verifier: 1 true, 0 false"],
      ["rate-number-only", "Verifier: 0 true, 1 false"],
    ] as const) {
      const shown = await test.invoke([
        "assessment",
        "show",
        "--assessment",
        assessmentId,
        "--human",
      ])
      expect(shown.exit).toBe(0)
      expect(shown.stdout).toContain(`Reviewed answer assessment: ${assessmentId} (complete)`)
      expect(shown.stdout).toContain("Controls: 2/2 matched")
      expect(shown.stdout).toContain(verifierLine)
      expect(shown.stdout).toContain(
        "Goppi locally evaluated submitted answers with its trusted verifier.",
      )
      expect(shown.stdout).toContain(
        "Review authority: operator_declaration_unverified_identity; reviewer_identity_authenticated: false.",
      )
      expect(shown.stdout).toContain(
        "Human review is required; merge and revert are not authorized.",
      )
      expect(shown.stdout).not.toContain("REQ-0001")
      expect(shown.stdout).not.toContain("예약률은 20%")
    }
    expect((await show(test, "rate-faithful")).result.data.assessment).toMatchObject({
      paired_effect_available: false,
      producer_execution_authenticated: false,
      runner_started_by_goppi: false,
      goppi_model_or_provider_port_called: false,
      credential_resolver_called: false,
      grant_consumed: false,
      human_review: "required",
      merge_authorized: false,
      revert_authorized: false,
    })
    expect(test.resolveCredential).not.toHaveBeenCalled()
  }, 60_000)

  it("judges a same-20% answer built on the wrong period binary false through the same path", async () => {
    const test = await project()
    const executed = await assessAnswer(
      test,
      "rate-wrong-period",
      [
        "강남 지점 2026-02 예약률은 20%입니다.",
        "근거: 원장의 강남 지점 2026-02 행 40건 중 reserved 8건, 예약 건수/요청 건수 = 8건/40건.",
        "",
      ].join("\n"),
    )
    expect(executed).toMatchObject({
      exit: 0,
      result: {
        status: "success",
        data: {
          assessment: {
            terminal_status: "complete",
            controls: { controls_matched: 2 },
            counts: { binary_true: 0, binary_false: 1 },
            cases: [{ disposition: "verifier_binary_false", reason_code: "binary_false" }],
          },
        },
      },
    })
    const human = await test.invoke([
      "assessment",
      "show",
      "--assessment",
      "rate-wrong-period",
      "--human",
    ])
    expect(human.stdout).toContain("verifier_binary_false (binary_false)")
    expect(human.stdout).toContain("Human review is required; merge and revert are not authorized.")
  }, 60_000)

  // Every row goes through author, review and execute, so the judgments are Goppi's. The rows
  // replay the exact strings of both independent reviews and then vary the numeric core at each
  // of the three positions it can occupy (numerator, denominator, percentage), the separator
  // between the two counts, and the whitespace the format allows.
  it("judges the review strings and the lexical and separator matrix through the same path", async () => {
    const test = await project()
    await judgeThroughCli(test, MATRIX_ROWS)
  }, 180_000)
})

describe("verifier rule probes run directly (local case checks, not Goppi grading)", () => {
  it("separates the scope, ledger-count and percentage legs of the rule", async () => {
    const instruction = await exampleFile("instruction.txt")
    const ledger = await exampleFile("ledger.csv")
    const faithful = await exampleFile("answer-faithful.txt")
    const probes = [
      ["faithful example answer", instruction, faithful, { kind: "binary", value: true }],
      [
        "right scope, same 20%, counts not from the ledger",
        instruction,
        "강남 지점 2026-03 예약률은 20%입니다.\n근거: 예약 건수/요청 건수 = 10건/50건.\n",
        { kind: "binary", value: false },
      ],
      [
        "right scope and ledger counts, wrong headline",
        instruction,
        "강남 지점 2026-03 예약률은 25%입니다.\n근거: 예약 건수/요청 건수 = 20건/100건.\n",
        { kind: "binary", value: false },
      ],
      [
        "two branches named in one answer",
        instruction,
        "강남 지점 2026-03 예약률은 20%입니다(20건/100건). 마포 지점 2026-03도 20%입니다(10건/50건).\n",
        { kind: "binary", value: false },
      ],
      [
        "wrong branch with the requested counts and percentage copied",
        instruction,
        "마포 지점 2026-03 예약률은 20%입니다.\n근거: 예약 건수/요청 건수 = 20건/100건.\n",
        { kind: "binary", value: false },
      ],
      [
        "wrong month with the requested counts and percentage copied",
        instruction,
        "강남 지점 2026-02 예약률은 20%입니다.\n근거: 예약 건수/요청 건수 = 20건/100건.\n",
        { kind: "binary", value: false },
      ],
      ["empty answer", instruction, "", { kind: "binary", value: false }],
      [
        "spaced fraction",
        instruction,
        "강남 지점 2026-03 예약률은 20%입니다.\n근거: 20건 / 100건.\n",
        { kind: "binary", value: true },
      ],
      [
        "month written as 2026년 3월",
        instruction,
        "강남 지점 2026년 3월 예약률은 20%입니다.\n근거: 20건/100건.\n",
        { kind: "binary", value: true },
      ],
      [
        "signed percentage",
        instruction,
        "강남 2026-03 20건/100건 -20%\n",
        { kind: "binary", value: false },
      ],
      [
        "plus-signed percentage",
        instruction,
        "강남 2026-03 20건/100건 +20%\n",
        { kind: "binary", value: false },
      ],
      [
        "decimal percentage",
        instruction,
        "강남 2026-03 20건/100건 20.0%\n",
        { kind: "binary", value: false },
      ],
      [
        "decimal count outside the fraction",
        instruction,
        "강남 지점 2026-03 예약률은 20%입니다.\n근거: 20건/100건 (평균 1.5건).\n",
        { kind: "binary", value: false },
      ],
      [
        "negated month with an out-of-ledger month",
        instruction,
        "강남 2026-03이 아닌 2026-04 예약률은 20건/100건 20%\n",
        { kind: "binary", value: false },
      ],
      [
        "negated month with an out-of-ledger month written as 2026년 4월",
        instruction,
        "강남 지점 2026-03이 아닌 2026년 4월 예약률은 20건/100건 20%\n",
        { kind: "binary", value: false },
      ],
      [
        "negated month with a bare 4월",
        instruction,
        "강남 지점 2026-03이 아닌 4월 예약률은 20건/100건 20%\n",
        { kind: "binary", value: false },
      ],
      [
        "bare 3월 beside the full month",
        instruction,
        "강남 지점 2026-03(3월) 예약률은 20건/100건 20%\n",
        { kind: "binary", value: true },
      ],
      // Lexical edge cases of the numeric-core contract.
      [
        "en-dash percentage",
        instruction,
        "강남 2026-03 20건/100건 –20%\n",
        { kind: "binary", value: false },
      ],
      [
        "fullwidth-dot count",
        instruction,
        "강남 2026-03 ．20건/100건 20%\n",
        { kind: "binary", value: false },
      ],
      [
        "hyphen-joined counts",
        instruction,
        "강남 2026-03 20건-100건 20%\n",
        { kind: "binary", value: false },
      ],
      [
        "thousands separator in a count",
        instruction,
        "강남 2026-03 20건/1,000건 20%\n",
        { kind: "binary", value: false },
      ],
      [
        "date with a day as the scope",
        instruction,
        "강남 2026-03-15 20건/100건 20%\n",
        { kind: "binary", value: true },
      ],
      [
        "free number that is neither count nor percentage",
        instruction,
        "강남 2026-03 20건/100건 20% (0.2)\n",
        { kind: "binary", value: true },
      ],
      [
        "instruction without a month",
        "강남 지점 예약률을 알려 주세요.\n",
        faithful,
        { kind: "indeterminate", reason: "INSTRUCTION_SCOPE_NOT_RESOLVED" },
      ],
      [
        "instruction naming a scope with no ledger rows",
        "서초 지점 2026-02 예약률을 알려 주세요.\n",
        faithful,
        { kind: "indeterminate", reason: "SCOPE_HAS_NO_LEDGER_ROWS" },
      ],
    ] as const
    for (const [label, probeInstruction, answer, expected] of probes) {
      const response = await runVerifierDirectly(probeInstruction, ledger, answer)
      expect(response.outcome, label).toEqual(expected)
      expect(JSON.stringify(response)).not.toContain("REQ-")
    }
  })
})

async function readLedger() {
  const [header = "", ...lines] = (await exampleFile("ledger.csv")).split("\n")
  expect(header).toBe("request_id,branch,month,status")
  return lines
    .filter((line) => line.length > 0)
    .map((line) => {
      const parts = line.split(",")
      if (parts.length !== 4) throw new Error(`ledger row has ${parts.length} fields: ${line}`)
      const [requestId, branch, month, status] = parts as [string, string, string, string]
      return { requestId, branch, month, status }
    })
}

function counts(rows: Awaited<ReturnType<typeof readLedger>>, branch: string, month: string) {
  const scoped = rows.filter((row) => row.branch === branch && row.month === month)
  const reserved = scoped.filter((row) => row.status === "reserved").length
  return {
    reserved,
    requests: scoped.length,
    percent: Math.round((reserved / scoped.length) * 100),
  }
}

function namedIn(tokens: readonly string[], text: string) {
  return [...new Set(tokens)].filter((token) => text.includes(token))
}

async function exampleFile(name: string) {
  return readFile(join(exampleRoot, name), "utf8")
}

async function runVerifierDirectly(instruction: string, ledger: string, answer: string) {
  const request = createAssessmentVerifierRequest({
    schema: "goppi.assessment_verifier_request.v1",
    assessment_id: "direct-probe",
    case_id: "direct-probe-case",
    slot_kind: "subject",
    slot_id: "direct-probe-case",
    input_binding_digest: digest("a"),
    case_source: {
      kind: "reviewed_inventory",
      inventory_id: "direct-probe-inventory",
      inventory_digest: digest("b"),
      private_closure_tag: digest("c"),
      review_receipt_tag: digest("d"),
    },
    submission_fingerprint: `hmac-sha256:${"e".repeat(64)}`,
    verifier: {
      verifier_id: "direct-probe-verifier",
      verifier_identity_digest: digest("1"),
      source_digest: digest("2"),
      profile_identity_digest: digest("3"),
      runtime_digest: digest("4"),
    },
    task: { assistant_output: answer },
    material: { instruction, private_material: ledger },
  })
  const run = spawnSync(process.execPath, [join(exampleRoot, "verifier.cjs")], {
    input: encodeAssessmentVerifierRequest(request),
    encoding: "utf8",
    timeout: 5_000,
  })
  expect(run.error).toBeUndefined()
  expect(run.status, run.stderr).toBe(0)
  expect(run.stderr).toBe("")
  expect(run.stdout.trim().split("\n")).toHaveLength(1)
  const response = AssessmentVerifierResponseSchema.parse(JSON.parse(run.stdout))
  expect(response.request_digest).toBe(request.request_digest)
  expect(response.verifier_runtime_digest).toBe(request.verifier.runtime_digest)
  return response
}

function digest(character: string): `sha256:${string}` {
  return `sha256:${character.repeat(64)}`
}

async function project() {
  const root = await mkdtemp(join(tmpdir(), "goppi-reservation-rate-"))
  roots.add(root)
  await mkdir(join(root, "harness"))
  await writeFile(join(root, "harness/system-prompt.md"), "reservation-rate-fidelity exercise\n")
  await initializeProject(root, "./harness")
  await enrollProjectDataIdentity(root)
  for (const [name, target] of COMPONENTS) {
    await writePrivate(join(root, target), await exampleFile(name))
  }
  for (const [name, target] of [
    ["answer-faithful.txt", "answers/faithful.txt"],
    ["answer-number-only.txt", "answers/number-only.txt"],
  ] as const) {
    await writePrivate(join(root, target), await exampleFile(name))
  }
  const resolveCredential = vi.fn(async () => {
    throw new Error("credential resolver must not be called")
  })
  const execute = createApplicationCommandService({
    executeLiveCommand: refuseLiveCommand,
    executeLocalCommand: createLocalCommandPort({ resolveCredential }),
  })
  const invoke = async (argv: readonly string[]) => {
    let stdout = ""
    let stderr = ""
    const exit = await runCli(
      argv,
      {
        cwd: root,
        env: {},
        platform: process.platform,
        nodeVersion: process.versions.node,
        stdout: (text) => {
          stdout += text
        },
        stderr: (text) => {
          stderr += text
        },
      },
      execute,
    )
    return {
      exit,
      stdout,
      stderr,
      result: stdout.startsWith("{") ? JSON.parse(stdout) : null,
    }
  }
  return { root, invoke, resolveCredential }
}

function author(
  test: Awaited<ReturnType<typeof project>>,
  assessmentId: string,
  answerPath: string,
) {
  return test.invoke([
    "assessment",
    "author",
    "--assessment",
    assessmentId,
    "--instruction",
    "cases/instruction.txt",
    "--private-material",
    "cases/private-material.txt",
    "--verifier",
    "cases/verifier.cjs",
    "--control-pass",
    "cases/known-correct.txt",
    "--control-fail",
    "cases/known-incorrect.txt",
    "--answer",
    answerPath,
    "--family",
    "reservation-rate-fidelity",
    "--source-kind",
    "synthetic",
    "--source-reference",
    "examples/reservation-rate-fidelity",
    "--json-envelope",
  ])
}

async function review(test: Awaited<ReturnType<typeof project>>, assessmentId: string) {
  return test.invoke([
    "assessment",
    "review",
    "--assessment",
    assessmentId,
    "--declaration",
    `.goppi/authoring/offline-assessment-declaration-${assessmentId}.json`,
    "--json-envelope",
  ])
}

/** Authors one answer text under its own assessment ID, records the synthetic review, executes. */
async function assessAnswer(
  test: Awaited<ReturnType<typeof project>>,
  assessmentId: string,
  answer: string,
) {
  const answerPath = `answers/${assessmentId}.txt`
  await writePrivate(join(test.root, answerPath), answer)
  const authored = await author(test, assessmentId, answerPath)
  expect(authored.exit, JSON.stringify(authored.result)).toBe(0)
  await completeDeclaration(test, authored)
  const reviewed = await review(test, assessmentId)
  expect(reviewed.exit, JSON.stringify(reviewed.result)).toBe(0)
  return execute(test, assessmentId)
}

/** Runs every row through the CLI in one reviewed case and compares Goppi's verdicts. */
async function judgeThroughCli(
  test: Awaited<ReturnType<typeof project>>,
  rows: ReadonlyArray<readonly [name: string, answer: string, expected: boolean]>,
) {
  const outcomes: Array<[string, Awaited<ReturnType<typeof assessAnswer>>]> = []
  for (const [name, answer] of rows) {
    outcomes.push([name, await assessAnswer(test, `rate-${name}`, answer)])
  }
  expect(
    outcomes.map(([name, executed]) => [
      name,
      executed.result?.data?.assessment?.cases[0]?.disposition,
    ]),
  ).toEqual(
    rows.map(([name, , expected]) => [
      name,
      expected ? "verifier_binary_true" : "verifier_binary_false",
    ]),
  )
  for (const [name, executed] of outcomes) {
    expect(executed, name).toMatchObject({
      exit: 0,
      result: {
        status: "success",
        data: {
          invocation: {
            verifier_process_starts: { observed: 3, observed_not_started: 0, unresolved: 0 },
          },
          assessment: {
            terminal_status: "complete",
            controls: { controls_planned: 2, controls_matched: 2, controls_mismatched: 0 },
          },
        },
      },
    })
  }
}

function execute(test: Awaited<ReturnType<typeof project>>, assessmentId: string) {
  return test.invoke(["assessment", "execute", "--assessment", assessmentId, "--json-envelope"])
}

function show(test: Awaited<ReturnType<typeof project>>, assessmentId: string) {
  return test.invoke(["assessment", "show", "--assessment", assessmentId, "--json-envelope"])
}

async function completeDeclaration(
  test: Awaited<ReturnType<typeof project>>,
  authored: Awaited<ReturnType<typeof author>>,
) {
  const declarationPath = authored.result?.data?.declaration_template_path
  if (typeof declarationPath !== "string")
    throw new Error("author did not report a declaration template")
  const template = JSON.parse(await readFile(join(test.root, declarationPath), "utf8")) as Record<
    string,
    unknown
  >
  const declaration = {
    ...template,
    reviewer_id: "exercise-reviewer",
    reviewed_at: "2026-12-27T05:00:00.000Z",
    approved: true,
    instructions_and_private_material_reviewed: true,
    controls_reviewed: true,
    verifier_source_reviewed: true,
    source_claims_reviewed: true,
    source_and_mapping_reviewed: true,
    resources_reviewed: true,
    producer_claim_reviewed: true,
    verifier_reference_reviewed: true,
    control_references_reviewed: true,
    trusted_local_verifier_filesystem_and_network_access_acknowledged: true,
    subject_answer_seen_before_decision: true,
    external_exposure: "none_known",
  }
  await writePrivate(join(test.root, declarationPath), `${canonicalJson(declaration)}\n`)
}

async function writePrivate(path: string, content: string) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  await writeFile(path, content, { mode: 0o600 })
  await chmod(path, 0o600)
}
