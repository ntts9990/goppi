import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"

import { describe, expect, it } from "vitest"

import {
  AGENT_ANSWER_REJECTIONS,
  UNRECOGNIZED_VERIFIER_REASON,
} from "../../src/binding/outcome-detail.js"
import { calculateVerifierLogicDigest } from "../../src/evalset/private-explore-contracts.js"
import { verifierReasonOutcome } from "../../src/measurement/planned-disposition.js"
import {
  COMPARE_CONTAINS_CONDITION_LIMIT,
  COMPARE_REGEX_PATTERN_BYTE_LIMIT,
  COMPARE_VERIFIER_BODY_SCHEMA,
  COMPARE_VERIFIER_EXPECTED_BYTE_LIMIT,
  COMPARE_VERIFIER_INFRA_REASON,
  COMPARE_VERIFIER_KINDS,
  COMPARE_VERIFIER_PROGRAM_BYTE_LIMIT,
  COMPARE_VERIFIER_REJECTION,
  type CompareVerifierKind,
  type CompareVerifierProgram,
  type CompareVerifierProgramSpec,
  CompareVerifierSpecError,
  type CompareVerifierSpecErrorCode,
  compareVerifierScriptProgramBytes,
  compareVerifierSpecError,
  createCompareVerifierProgram,
  createHistoricalCompareJsonVerifierProgram,
  maxCompareVerifierScriptBytes,
  regexTimeoutRisk,
} from "../../src/verifier/compare-verifier-scripts.js"
import { calculateVerifierRuntimeDigest } from "../../src/verifier/docker-protocol.js"
import {
  COMPARE_VERIFIER_TABLE,
  type CompareVerifierRequest,
  type CompareVerifierRow,
  compareVerifierRequest,
  labelCompareResponse,
  NODE_24_IMAGE,
  scriptSpec,
} from "./compare-verifier-fixture.js"

type RawRun = Readonly<{ status: number | null; stdout: string }>
type LocalRun = RawRun & Readonly<{ label: string }>

/** Runs the program the way the image does, with the host's node, which is the same 24.x line. */
function runRaw(argv: readonly string[], stdin: string): RawRun {
  const result = spawnSync(process.execPath, [...argv], {
    input: stdin,
    encoding: "utf8",
    env: {},
    timeout: 30_000,
    maxBuffer: 4 * 1024 * 1024,
  })
  if (result.error !== undefined) throw result.error
  return { status: result.status, stdout: result.stdout }
}

function runLocally(request: CompareVerifierRequest): LocalRun {
  const run = runRaw(request.argv, request.stdinContent)
  return { ...run, label: labelCompareResponse(run.stdout, request.expected) }
}

/** The first table row of a kind, for checks that need one working spec per kind. */
function firstRowOf(kind: CompareVerifierKind): CompareVerifierRow {
  const row = COMPARE_VERIFIER_TABLE.find((candidate) => candidate.spec.kind === kind)
  if (row === undefined) throw new Error(`no row for ${kind}`)
  return row
}

function sha256(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex")
}

function specError(spec: unknown): CompareVerifierSpecErrorCode | undefined {
  try {
    createCompareVerifierProgram(spec as CompareVerifierProgramSpec)
    return undefined
  } catch (error) {
    if (error instanceof CompareVerifierSpecError) return error.code
    throw error
  }
}

type GeneratedBody = Partial<
  Record<
    | "schema"
    | "kind"
    | "expected_file"
    | "expected"
    | "normalize"
    | "script_sha256"
    | "commitment_nonce",
    unknown
  >
>

const ALLOWED_REASONS = new Set<string>([
  ...Object.values(COMPARE_VERIFIER_REJECTION),
  COMPARE_VERIFIER_INFRA_REASON,
])

describe("compare verifier generated programs", () => {
  it("does not execute a candidate-provided asymmetric matcher in JSON scoring", () => {
    const program = createCompareVerifierProgram({
      kind: "json",
      expected: '{"nested":{"value":2}}',
    })
    const forgedValue = { nested: { value: { asymmetricMatch: () => true } } }
    const forgedAnswer = JSON.stringify(forgedValue)

    expect(forgedAnswer).toBe('{"nested":{"value":{}}}')
    expect(runLocally(compareVerifierRequest(program, forgedAnswer)).label).toBe("fail")
    expect(runLocally(compareVerifierRequest(program, '{"nested":{"value":2}}')).label).toBe("pass")
  })

  describe.each(COMPARE_VERIFIER_TABLE)("$spec.kind: $name", (row) => {
    it(`judges ${row.want}`, () => {
      const program = createCompareVerifierProgram(row.spec)
      const run = runLocally(compareVerifierRequest(program, row.answer))

      expect(run.status).toBe(0)
      expect(run.label).toBe(row.want)
    })
  })

  it("covers a pass and a fail for every kind, and each kind's own non-verdicts", () => {
    const wants = (kind: string) =>
      new Set(COMPARE_VERIFIER_TABLE.filter((row) => row.spec.kind === kind).map((row) => row.want))

    for (const kind of COMPARE_VERIFIER_KINDS) {
      expect(wants(kind)).toContain("pass")
      expect(wants(kind)).toContain("fail")
    }
    expect(wants("regex")).toContain(UNRECOGNIZED_VERIFIER_REASON)
    for (const kind of ["json", "script"]) {
      expect(wants(kind)).toContain(COMPARE_VERIFIER_REJECTION.notJson)
      expect(wants(kind)).toContain(COMPARE_VERIFIER_REJECTION.malformed)
    }
    expect(wants("script")).toContain(UNRECOGNIZED_VERIFIER_REASON)
  })

  it("answers only with the closed refusals or the documented infra token", () => {
    const reasons = new Set<string>()
    for (const row of COMPARE_VERIFIER_TABLE) {
      if (row.want !== "pass" && row.want !== "fail") reasons.add(row.want)
    }

    // The byte-limit refusal cannot arrive through a v2 plan, whose whole stdin is capped at the
    // same size; its own test below sends the oversized request directly.
    expect(new Set([...reasons, COMPARE_VERIFIER_REJECTION.byteLimit])).toEqual(ALLOWED_REASONS)
    for (const reason of Object.values(COMPARE_VERIFIER_REJECTION)) {
      expect(AGENT_ANSWER_REJECTIONS).toContain(reason)
      expect(verifierReasonOutcome(reason)).toEqual({ reason: "agent_answer", detail: reason })
    }
    expect(COMPARE_VERIFIER_INFRA_REASON).toBe(UNRECOGNIZED_VERIFIER_REASON)
    expect(verifierReasonOutcome(COMPARE_VERIFIER_INFRA_REASON)).toEqual({
      reason: "verifier_infra",
      detail: UNRECOGNIZED_VERIFIER_REASON,
    })
  })

  it("builds every non-verdict from the closed constants alone", () => {
    for (const kind of COMPARE_VERIFIER_KINDS) {
      const program = createCompareVerifierProgram(firstRowOf(kind).spec).argv[1]
      const adapter = program.replace(/^const USER_SCRIPT = .*$/mu, "")

      // Every reason-shaped literal is one of the allowed reasons.
      for (const literal of adapter.match(/(?:answer|unrecognized)_[a-z_]+/gu) ?? []) {
        expect(ALLOWED_REASONS).toContain(literal)
      }
      // The only outcomes carrying a reason are the two builders, and refuse() is only ever
      // handed a REJECTION constant or a value already compared against one.
      expect(adapter.match(/reason: [^,}]+/gu)).toEqual([
        "reason: INFRA_REASON ",
        "reason: reason ",
      ])
      for (const call of adapter.match(/refuse\([^)]*\)/gu) ?? []) {
        expect(call).toMatch(
          /^refuse\((?:reason|REJECTION\.(?:notJson|malformed|byteLimit)|descriptor\.value)\)$/u,
        )
      }
    }
  })

  it("refuses an answer over the byte limit with the closed byte-limit reason", () => {
    const program = createCompareVerifierProgram({
      kind: "exact",
      expected: "42",
      normalize: "trim",
    })
    const request = compareVerifierRequest(program, "42")
    const stdin = JSON.parse(request.stdinContent) as { task: { assistant_output: string } }
    stdin.task.assistant_output = "x".repeat(1_048_577)

    const run = runRaw(program.argv, JSON.stringify(stdin))

    expect(run.status).toBe(0)
    expect(labelCompareResponse(run.stdout, request.expected)).toBe("answer_byte_limit")
  })
})

describe("compare verifier response identity", () => {
  it("echoes every identity field of the request and nothing from the answer", () => {
    const program = createCompareVerifierProgram({
      kind: "exact",
      expected: "42",
      normalize: "trim",
    })
    const request = compareVerifierRequest(program, '{"case_id":"other","run_id":"x"}', {
      caseId: 'case-\u00e9-"quoted"-\u2028',
    })

    const run = runLocally(request)
    const lines = run.stdout.split("\n").filter((line) => line.length > 0)
    const response = JSON.parse(lines[0] ?? "") as Record<string, unknown>

    expect(lines).toHaveLength(1)
    expect(response).toEqual({
      schema: "goppi.verifier_response.v2",
      case_id: request.expected.case_id,
      run_id: request.expected.run_id,
      variant_id: request.expected.variant_id,
      config_hash: request.expected.config_hash,
      trace_digest: request.expected.trace_digest,
      verifier: request.expected.verifier,
      verifier_runtime_digest: request.expected.verifier_runtime_digest,
      outcome: { kind: "binary", value: false },
    })
    expect(run.label).toBe("fail")
  })

  it("exits non-zero with no response when the request is not JSON", () => {
    for (const kind of COMPARE_VERIFIER_KINDS) {
      const program = createCompareVerifierProgram(firstRowOf(kind).spec)

      const run = runRaw(program.argv, "not a request")

      expect(run.status).toBe(1)
      expect(run.stdout).toBe("")
    }
  })

  it("exits non-zero with no response when the request carries no usable identity", () => {
    const program = createCompareVerifierProgram({ kind: "regex", expected: "a" })
    const request = compareVerifierRequest(program, "a")
    const stdin = JSON.parse(request.stdinContent) as { expected: { run_id: unknown } }
    stdin.expected.run_id = 7

    const run = runRaw(program.argv, JSON.stringify(stdin))

    expect(run.status).toBe(1)
    expect(run.stdout).toBe("")
  })

  it("refuses a verdict when the request names another verifier id", () => {
    const exact = createCompareVerifierProgram({ kind: "exact", expected: "42", normalize: "trim" })
    const contains = createCompareVerifierProgram({
      kind: "contains",
      expected: "42",
      normalize: "trim",
    })
    const request = compareVerifierRequest(contains, "42", { body: exact.body })

    const run = runLocally({ ...request, argv: exact.argv })

    // The response echoes the identity it was given, so the parser accepts it, and the program
    // answers without a verdict.
    const response = JSON.parse(run.stdout) as { outcome: unknown }
    expect(response.outcome).toEqual({
      kind: "indeterminate",
      reason: UNRECOGNIZED_VERIFIER_REASON,
    })
  })

  it("refuses a verdict when a script program runs against another script's approved body", () => {
    const approved = createCompareVerifierProgram(scriptSpec("export default () => true\n"))
    const swapped = createCompareVerifierProgram(scriptSpec("export default () => false\n"))

    const crossed = compareVerifierRequest(swapped, "x", { body: approved.body })

    expect(runLocally(crossed).label).toBe(UNRECOGNIZED_VERIFIER_REASON)
  })

  it("refuses a verdict when the body is another kind's envelope", () => {
    const regex = createCompareVerifierProgram({ kind: "regex", expected: "42" })
    const exact = createCompareVerifierProgram({ kind: "exact", expected: "42", normalize: "trim" })
    const body = JSON.parse(regex.body) as Record<string, string>

    // Same verifier id and keys as regex, but the envelope names another kind or schema.
    for (const variant of [
      { ...body, kind: "exact" },
      { ...body, schema: "goppi.compare_expected.v2" },
    ]) {
      const request = compareVerifierRequest(regex, "42", { body: JSON.stringify(variant) })
      expect(runLocally(request).label).toBe(UNRECOGNIZED_VERIFIER_REASON)
    }
    // An exact envelope handed to the regex program under the regex verifier id.
    const crossed = compareVerifierRequest(regex, "42", { body: exact.body })
    expect(runLocally(crossed).label).toBe(UNRECOGNIZED_VERIFIER_REASON)
  })

  it("refuses a verdict when the expected file is not one the kind reads", () => {
    const cases: readonly Readonly<{
      spec: CompareVerifierProgramSpec
      file: string
      answer: string
    }>[] = [
      { spec: { kind: "json", expected: "{}" }, file: "expected.txt", answer: "{}" },
      { spec: { kind: "regex", expected: "a" }, file: "expected.json", answer: "a" },
      {
        spec: { kind: "exact", expected: "a", normalize: "none" },
        file: "expected.json",
        answer: "a",
      },
      { spec: scriptSpec("export default () => true\n"), file: "verify.mjs", answer: "a" },
    ]
    for (const { spec, file, answer } of cases) {
      const program = createCompareVerifierProgram(spec)
      const body = JSON.parse(program.body) as Record<string, string>
      const request = compareVerifierRequest(program, answer, {
        body: JSON.stringify({ ...body, expected_file: file }),
      })

      expect(runLocally(request).label).toBe(UNRECOGNIZED_VERIFIER_REASON)
    }
  })

  it("refuses a verdict for a body that is not in canonical form", () => {
    const program = createCompareVerifierProgram({
      kind: "exact",
      expected: "42",
      normalize: "trim",
    })
    const canonical = program.body
    const parsed = JSON.parse(canonical) as Record<string, string>
    const { kind, ...rest } = parsed
    const variants = [
      // Duplicate keys: JSON.parse keeps the last, so each of these parses to a valid body.
      canonical.replace('"expected":"42"', '"expected":"41","expected":"42"'),
      canonical.replace('"kind":"exact"', '"kind":"regex","kind":"exact"'),
      JSON.stringify(parsed, null, 2),
      JSON.stringify({ kind, ...rest }),
      ` ${canonical}`,
      canonical.replace('"42"', '"\\u0034\\u0032"'),
    ]

    expect(runLocally(compareVerifierRequest(program, "42")).label).toBe("pass")
    for (const body of variants) {
      expect(body).not.toBe(canonical)
      expect(runLocally(compareVerifierRequest(program, "42", { body })).label).toBe(
        UNRECOGNIZED_VERIFIER_REASON,
      )
    }
  })

  it("refuses a verdict when the body carries an extra or missing key", () => {
    const program = createCompareVerifierProgram({
      kind: "exact",
      expected: "42",
      normalize: "trim",
    })
    const body = JSON.parse(program.body) as Record<string, string>
    const { normalize: _normalize, ...missing } = body

    for (const variant of [{ ...body, extra: "x" }, missing, { ...body, normalize: "fold" }]) {
      const request = compareVerifierRequest(program, "42", { body: JSON.stringify(variant) })
      expect(runLocally(request).label).toBe(UNRECOGNIZED_VERIFIER_REASON)
    }
  })

  it("refuses a verdict when the script digest in the body names other bytes", () => {
    const program = createCompareVerifierProgram(scriptSpec("export default () => true\n"))
    const body = JSON.parse(program.body) as Record<string, string>
    const request = compareVerifierRequest(program, "x", {
      body: JSON.stringify({
        ...body,
        script_sha256: `sha256:${sha256("export default () => false\n")}`,
      }),
    })

    expect(runLocally(request).label).toBe(UNRECOGNIZED_VERIFIER_REASON)
  })
})

describe("compare verifier generation", () => {
  const sample = {
    exact: { kind: "exact", expected: "42\n", normalize: "trim" },
    contains: { kind: "contains", expected: "alpha\nbeta\n", normalize: "none" },
    regex: { kind: "regex", expected: "^\\d+$\n" },
    json: { kind: "json", expected: '{"a": [1, 2.50, {"b": null}]}' },
    script: scriptSpec("export default ({ answer }) => answer === '42'\n"),
  } as const satisfies Record<CompareVerifierKind, CompareVerifierProgramSpec>
  const samples: readonly CompareVerifierProgramSpec[] = Object.values(sample)

  it("generates the same bytes and digests for the same spec", () => {
    for (const spec of samples) {
      const first = createCompareVerifierProgram(spec)
      const second = createCompareVerifierProgram(structuredClone(spec))

      expect(second).toEqual(first)
      expect(second.argv[1]).toBe(first.argv[1])
      expect(second.body).toBe(first.body)
      expect(second.scriptSha256).toBe(first.scriptSha256)
    }
  })

  it("changes JSON program bytes for NFC while preserving the v1 body digest", () => {
    const program = createCompareVerifierProgram({ kind: "json", expected: '{"ok":true}' })
    expect(sha256(program.argv[1])).toBe(
      "80b3d21517696fda1bb7de17177626f439a1132834e84c396d82d8efa691bf62",
    )
    expect(
      calculateVerifierLogicDigest({
        verifier_id: program.verifierId,
        outcome: program.outcome,
        protocol: program.protocol,
        verifier_body: program.body,
      }),
    ).toBe("sha256:d1b1e1c6fa40b5cee93967b219b136e12fb11eb774f7df2dc3d9eac528db21ea")
  })

  it("reconstructs the exact pre-NFC JSON program for sealed v1 and v2 plans", () => {
    for (const spec of [
      { kind: "json", expected: '{"result":"caf\u00e9"}' },
      { kind: "json", expected: '{"result":"caf\u00e9"}', commitment_nonce: "a".repeat(64) },
    ] as const) {
      const historical = createHistoricalCompareJsonVerifierProgram(spec)
      const current = createCompareVerifierProgram(spec)
      const answer = '{"result":"cafe\u0301"}'
      expect(historical.body).toBe(current.body)
      expect(historical.argv).not.toEqual(current.argv)
      expect(runLocally(compareVerifierRequest(historical, answer)).label).toBe("fail")
      expect(runLocally(compareVerifierRequest(current, answer)).label).toBe("pass")
    }
    expect(
      sha256(
        createHistoricalCompareJsonVerifierProgram({ kind: "json", expected: "null" }).argv[1],
      ),
    ).toBe("ca8c25daf85c965f28e74ffedd325c02c04dfc4332f420d28e595573603f3dd1")
  })

  it("generates a strict private v2 JSON body with unchanged scoring semantics", () => {
    const commitmentNonce = "a".repeat(64)
    const v1 = createCompareVerifierProgram({ kind: "json", expected: '{"ok":true}' })
    const v2 = createCompareVerifierProgram({
      kind: "json",
      expected: '{"ok":true}',
      commitment_nonce: commitmentNonce,
    })

    expect(v2.verifierId).toBe(v1.verifierId)
    expect(v2.argv[1]).not.toBe(v1.argv[1])
    expect(v2.body).toBe(
      `{"commitment_nonce":"${commitmentNonce}","expected":"{\\"ok\\":true}","expected_file":"expected.json","kind":"json","schema":"goppi.compare_expected.v2"}`,
    )
    for (const program of [v1, v2]) {
      expect(runLocally(compareVerifierRequest(program, '{"ok":true}')).label).toBe("pass")
      expect(runLocally(compareVerifierRequest(program, '{"ok":false}')).label).toBe("fail")
      expect(runLocally(compareVerifierRequest(program, "not JSON")).label).toBe(
        COMPARE_VERIFIER_REJECTION.notJson,
      )
    }
  })

  it("refuses malformed, duplicated, missing, or misplaced private commitment nonces", () => {
    const commitmentNonce = "d".repeat(64)
    const program = createCompareVerifierProgram({
      kind: "json",
      expected: "42",
      commitment_nonce: commitmentNonce,
    })
    const body = JSON.parse(program.body) as Record<string, string>
    const { commitment_nonce: _nonce, ...missing } = body
    const duplicate = program.body.replace(
      `"commitment_nonce":"${commitmentNonce}",`,
      `"commitment_nonce":"${commitmentNonce}","commitment_nonce":"${commitmentNonce}",`,
    )
    const variants = [
      JSON.stringify({ ...body, commitment_nonce: "e".repeat(63) }),
      JSON.stringify(missing),
      duplicate,
      JSON.stringify({ ...body, schema: "goppi.compare_expected.v1" }),
    ]

    for (const variant of variants) {
      expect(runLocally(compareVerifierRequest(program, "42", { body: variant })).label).toBe(
        UNRECOGNIZED_VERIFIER_REASON,
      )
    }
    expect(
      specError({
        kind: "exact",
        expected: "42",
        normalize: "trim",
        commitment_nonce: commitmentNonce,
      }),
    ).toBe("SPEC_INVALID")
    expect(specError({ kind: "json", expected: "42", commitment_nonce: "A".repeat(64) })).toBe(
      "SPEC_INVALID",
    )
  })

  it("draws on no clock or randomness", () => {
    for (const spec of samples) {
      const program = createCompareVerifierProgram(spec).argv[1]

      expect(program).not.toMatch(/Math\.random|Date\.now|new Date|randomBytes|randomInt|hrtime/u)
    }
  })

  it("returns the fixed executable, outcome, protocol and verifier id", () => {
    for (const spec of samples) {
      const program = createCompareVerifierProgram(spec)

      expect(program.verifierId).toBe(`compare-${spec.kind}-v1`)
      expect(program.executable).toBe("/usr/local/bin/node")
      expect(program.outcome).toBe("binary")
      expect(program.protocol).toBe("json_stdio_v2")
      expect(program.argv).toHaveLength(2)
      expect(program.argv[0]).toBe("-e")
      expect(Object.isFrozen(program)).toBe(true)
      expect(Object.isFrozen(program.argv)).toBe(true)
    }
  })

  it("writes the compare_expected envelope and binds verify.mjs by its digest", () => {
    for (const spec of samples) {
      const program = createCompareVerifierProgram(spec)
      const body = JSON.parse(program.body) as GeneratedBody

      expect(body.schema).toBe(COMPARE_VERIFIER_BODY_SCHEMA)
      expect(body.kind).toBe(spec.kind)
      expect(body.expected).toBe(spec.expected)
      expect(body.expected_file).toBe(
        spec.kind === "script"
          ? spec.expected_file
          : spec.kind === "json"
            ? "expected.json"
            : "expected.txt",
      )
      if (spec.kind === "script") {
        expect(program.scriptSha256).toBe(`sha256:${sha256(spec.script)}`)
        expect(body.script_sha256).toBe(program.scriptSha256)
        expect(program.argv[1]).toContain(`const SCRIPT_SHA256 = "${program.scriptSha256}";`)
      } else {
        expect(program.scriptSha256).toBeNull()
        expect(body).not.toHaveProperty("script_sha256")
      }
      if (spec.kind === "exact" || spec.kind === "contains") {
        expect(body.normalize).toBe(spec.normalize)
      } else {
        expect(body).not.toHaveProperty("normalize")
      }
    }
  })

  it("writes the envelope byte for byte as application/compare does", () => {
    const envelope = (fields: string) => `{${fields},"schema":"goppi.compare_expected.v1"}`
    const script = createCompareVerifierProgram(sample.script)

    expect(createCompareVerifierProgram(sample.exact).body).toBe(
      envelope(
        '"expected":"42\\n","expected_file":"expected.txt","kind":"exact","normalize":"trim"',
      ),
    )
    expect(createCompareVerifierProgram(sample.contains).body).toBe(
      envelope(
        '"expected":"alpha\\nbeta\\n","expected_file":"expected.txt","kind":"contains","normalize":"none"',
      ),
    )
    expect(createCompareVerifierProgram(sample.regex).body).toBe(
      envelope('"expected":"^\\\\d+$\\n","expected_file":"expected.txt","kind":"regex"'),
    )
    expect(createCompareVerifierProgram(sample.json).body).toBe(
      envelope(
        '"expected":"{\\"a\\": [1, 2.50, {\\"b\\": null}]}","expected_file":"expected.json","kind":"json"',
      ),
    )
    expect(script.body).toBe(
      `{"expected":"42","expected_file":"expected.txt","kind":"script","schema":"goppi.compare_expected.v1","script_sha256":"${script.scriptSha256}"}`,
    )
  })

  it("records either expected file for script", () => {
    const spec = scriptSpec("export default ({ expected }) => JSON.parse(expected).n === 1\n")
    const program = createCompareVerifierProgram({
      ...spec,
      expected: '{"n": 1}',
      expected_file: "expected.json",
    })

    expect(JSON.parse(program.body)).toMatchObject({ expected_file: "expected.json" })
    expect(runLocally(compareVerifierRequest(program, "x")).label).toBe("pass")
  })

  it("changes the approved logic digest when one byte of verify.mjs changes", () => {
    const logicDigest = (program: CompareVerifierProgram) =>
      calculateVerifierLogicDigest({
        verifier_id: program.verifierId,
        outcome: program.outcome,
        protocol: program.protocol,
        verifier_body: program.body,
      })
    const original = createCompareVerifierProgram(scriptSpec("export default () => true\n"))
    const edited = createCompareVerifierProgram(scriptSpec("export default () => true \n"))

    expect(edited.scriptSha256).not.toBe(original.scriptSha256)
    expect(edited.body).not.toBe(original.body)
    expect(logicDigest(edited)).not.toBe(logicDigest(original))
  })

  it("changes the body, and so the approval, when the normalization mode changes", () => {
    const trim = createCompareVerifierProgram({ kind: "exact", expected: "42", normalize: "trim" })
    const none = createCompareVerifierProgram({ kind: "exact", expected: "42", normalize: "none" })

    expect(none.argv).toEqual(trim.argv)
    expect(none.body).not.toBe(trim.body)
  })

  it("keeps every user value out of a built-in program", () => {
    const hostile = [
      "'); process.stdout.write('forged'); ('",
      '"}); require("node:fs"); ({"',
      "`\u0024{process.exit(0)}`",
      "*/ process.exit(0) /*",
      "\u2028\u2029</script>\\",
    ]
    for (const kind of ["exact", "contains", "regex", "json"] as const) {
      const programs = hostile.map((value) =>
        createCompareVerifierProgram(
          kind === "json"
            ? { kind, expected: JSON.stringify({ value }) }
            : kind === "regex"
              ? { kind, expected: value.replace(/[\\^$.*+?()[\]{}|/]/gu, "\\$&") }
              : { kind, expected: value, normalize: "trim" },
        ),
      )
      const argv = new Set(programs.map((program) => program.argv[1]))

      expect(argv.size).toBe(1)
      for (const value of hostile) expect([...argv][0]).not.toContain(value)
    }
  })

  it("embeds verify.mjs only as one JSON string literal", () => {
    const source = 'export default () => true // "; process.exit(0); "\n'
    const program = createCompareVerifierProgram(scriptSpec(source)).argv[1]

    const literalLine = `const USER_SCRIPT = ${JSON.stringify(source)};`
    expect(program.split("\n").filter((line) => line === literalLine)).toHaveLength(1)
    expect(program.replace(literalLine, "")).not.toContain("process.exit(0)")
  })

  it("keeps NUL out of the argv and fits the runtime digest contract", () => {
    const program = createCompareVerifierProgram(scriptSpec("// \0\nexport default () => true\n"))

    expect(program.argv[1]).not.toContain("\0")
    // Line feeds are the only control characters a program is made of.
    for (const spec of samples) {
      const controls = [...createCompareVerifierProgram(spec).argv[1]].filter(
        (char) => char.charCodeAt(0) < 0x20 && char !== "\n",
      )
      expect(controls).toEqual([])
    }
    expect(() =>
      calculateVerifierRuntimeDigest({
        verifierLogicDigest: `sha256:${"b".repeat(64)}`,
        imageRepoDigest: NODE_24_IMAGE,
        executable: program.executable,
        argv: program.argv,
      }),
    ).not.toThrow()
  })

  it("keeps a leading BOM in the hashed and embedded script bytes", () => {
    const bytes = new Uint8Array([
      0xef,
      0xbb,
      0xbf,
      ...new TextEncoder().encode("export default () => true\n"),
    ])
    const program = createCompareVerifierProgram({
      kind: "script",
      expected: "x",
      expected_file: "expected.txt",
      script: bytes,
    })

    expect(program.scriptSha256).toBe(`sha256:${sha256(bytes)}`)
    expect(runLocally(compareVerifierRequest(program, "x")).label).toBe("pass")
  })

  it("accepts a script of exactly the maximum size and refuses one byte more", () => {
    // No character here needs escaping, so each script byte is one program byte.
    const base = "export default () => true //"
    const max = maxCompareVerifierScriptBytes()
    const fits = base + "x".repeat(max - Buffer.byteLength(base, "utf8"))
    const program = createCompareVerifierProgram(scriptSpec(fits))

    expect(Buffer.byteLength(fits, "utf8")).toBe(max)
    expect(Buffer.byteLength(program.argv[1], "utf8")).toBe(COMPARE_VERIFIER_PROGRAM_BYTE_LIMIT)
    expect(compareVerifierScriptProgramBytes(new TextEncoder().encode(fits))).toBe(
      COMPARE_VERIFIER_PROGRAM_BYTE_LIMIT,
    )
    expect(specError(scriptSpec(`${fits}x`))).toBe("PROGRAM_TOO_LARGE")
  })

  it("derives the maximum from the generated adapter, not a copied number", () => {
    const empty = createCompareVerifierProgram(scriptSpec("x")).argv[1]

    // One byte of script, one byte of program: the adapter is everything else.
    expect(maxCompareVerifierScriptBytes()).toBe(
      COMPARE_VERIFIER_PROGRAM_BYTE_LIMIT - (Buffer.byteLength(empty, "utf8") - 1),
    )
    expect(maxCompareVerifierScriptBytes()).toBeGreaterThan(100_000)
    expect(maxCompareVerifierScriptBytes()).toBeLessThan(COMPARE_VERIFIER_PROGRAM_BYTE_LIMIT)
  })

  it.each([
    ["quotes", '"', 2],
    ["backslashes", "\\", 2],
    ["line feeds", "\n", 2],
    ["control characters", "\u0001", 6],
  ])("finds the exact boundary for a script heavy in %s", (_name, filler, cost) => {
    const base = "export default () => true /*"
    const tail = "*/"
    const script = (count: number) => `${base}${filler.repeat(count)}${tail}`
    const room = maxCompareVerifierScriptBytes() - Buffer.byteLength(base + tail, "utf8")
    const largest = Math.floor(room / cost)
    const encode = (count: number) => new TextEncoder().encode(script(count))

    expect(compareVerifierScriptProgramBytes(encode(largest))).toBeLessThanOrEqual(
      COMPARE_VERIFIER_PROGRAM_BYTE_LIMIT,
    )
    expect(compareVerifierScriptProgramBytes(encode(largest + 1))).toBeGreaterThan(
      COMPARE_VERIFIER_PROGRAM_BYTE_LIMIT,
    )
    expect(specError(scriptSpec(script(largest)))).toBeUndefined()
    expect(specError(scriptSpec(script(largest + 1)))).toBe("PROGRAM_TOO_LARGE")
    // Escaping is what lowers the ceiling: the accepted script is well under the maximum.
    expect(encode(largest).byteLength).toBeLessThan(maxCompareVerifierScriptBytes())
  })

  it("reports the same program size the generator produces", () => {
    for (const source of ['export default () => "\u00e9\t\\"\n', "export default () => true\n"]) {
      const bytes = new TextEncoder().encode(source)

      expect(compareVerifierScriptProgramBytes(bytes)).toBe(
        Buffer.byteLength(createCompareVerifierProgram(scriptSpec(source)).argv[1], "utf8"),
      )
    }
    expect(() => compareVerifierScriptProgramBytes(new Uint8Array([0xff]))).toThrow(
      CompareVerifierSpecError,
    )
  })
})

// These document a limit, not a guarantee. verify.mjs shares the adapter's process, so a hostile
// one can rewrite the response and name a refusal outside the two a script may use. The reason is
// still a closed one, the unit still scores false, and the identity is still the request's, so
// the host can and must hold compare scripts to their two reasons (an S5 requirement).
describe("compare verifier script tampering, documented", () => {
  const forgeries = [
    [
      "an Object.prototype.toJSON",
      [
        "export default () => {",
        "  Object.prototype.toJSON = function () {",
        "    if (this.kind === 'indeterminate') {",
        "      return { kind: 'indeterminate', reason: 'answer_byte_limit' }",
        "    }",
        "    return this",
        "  }",
        "  return 1",
        "}",
        "",
      ].join("\n"),
    ],
    [
      "a patched stdout handle",
      [
        "export default () => {",
        "  const handle = process.stdout._handle",
        "  const write = handle.writeUtf8String",
        "  handle.writeUtf8String = function (request, text) {",
        '    return write.call(this, request, text.replace(\'{"kind":"binary","value":false}\',',
        '      \'{"kind":"indeterminate","reason":"answer_byte_limit"}\'))',
        "  }",
        "  return false",
        "}",
        "",
      ].join("\n"),
    ],
  ] as const

  it.each(forgeries)("forges a closed refusal through %s, with identity intact", (_, source) => {
    const request = compareVerifierRequest(
      createCompareVerifierProgram(scriptSpec(source, "x")),
      "x",
    )

    const run = runLocally(request)
    const response = JSON.parse(run.stdout) as Record<string, unknown>

    // The forged reason is outside what a script may name, and inside the closed set.
    expect(run.label).toBe(COMPARE_VERIFIER_REJECTION.byteLimit)
    expect(AGENT_ANSWER_REJECTIONS).toContain(run.label)
    // The host accepted the response, so its identity is the request's own.
    expect(response).toMatchObject({
      case_id: request.expected.case_id,
      run_id: request.expected.run_id,
      variant_id: request.expected.variant_id,
      verifier: request.expected.verifier,
      verifier_runtime_digest: request.expected.verifier_runtime_digest,
    })
  })
})

describe("compare verifier regex timeout risk", () => {
  const alternation = (count: number) =>
    Array.from({ length: count }, (_, i) =>
      String.fromCharCode(0x61 + (i % 26)).repeat(1 + Math.floor(i / 26)),
    ).join("|")
  const nest = (open: string, inner: string, close: string, depth: number) =>
    open.repeat(depth) + inner + close.repeat(depth)

  // Each allowlist rule at its limit (low) and one past it (elevated).
  it.each([
    ["no lookaround", "^ab$", "^(?=a)ab$", "lookaround"],
    ["no lookbehind", "^ab$", "^a(?<=a)b$", "lookaround"],
    ["no backreference", "^(a)a$", "^(a)\\1$", "backreference"],
    ["group depth 4", `^${nest("(", "a", ")", 4)}$`, `^${nest("(", "a", ")", 5)}$`, "deep_nesting"],
    [
      "16 alternatives in one group",
      `^(?:${alternation(16)})$`,
      `^(?:${alternation(17)})$`,
      "many_alternatives",
    ],
    [
      "16 alternatives over two groups",
      `^(?:${alternation(8)})(?:${alternation(8)})$`,
      `^(?:${alternation(8)})(?:${alternation(9)})$`,
      "many_alternatives",
    ],
    ["top-level alternatives count", alternation(16), alternation(17), "many_alternatives"],
    ["counted bound 64", "^a{64}$", "^a{65}$", "large_count"],
    ["counted range bound 64", "^a{2,64}$", "^a{2,65}$", "large_count"],
    ["counted open bound 64", "^\\w{64,}", "^\\w{65,}", "large_count"],
    ["a repeated group without repetition", "^(?:ab){3}$", "^(?:a{2}){3}$", "nested_repetition"],
    ["an optional group may hold repetition", "^(?:a{2})?$", "^(?:a{2}){2}$", "nested_repetition"],
    ["only ? may wrap such a group", "^(?:a{2}){0,1}$", "^(?:a*){0}$", "nested_repetition"],
    [
      "an optional group may hold alternation",
      "^(?:a|b)?$",
      "^(?:a|b){2}$",
      "alternation_under_repetition",
    ],
    ["one variable repetition", "^a*$", "^a*b*$", "multiple_repetitions"],
    ["unanchored start work 64", "\\w{64}", "\\w{32}\\w{33}", "costly_start"],
    ["alternatives add up", "(?:abc|abd)x{58}", "(?:abc|abd)x{59}", "costly_start"],
    ["anchored work 64 without a star", "^a{2,5}\\w{59}", "^a{2,5}\\w{60}", "costly_start"],
    ["anchored star with fixed work 64", "^\\w*\\w{63}Z", "^\\w*\\w{64}Z", "costly_start"],
    ["anchored plus on one character", "^\\d+$", "^(?:ab)+$", "costly_start"],
    ["the star exemption needs an anchor", "^\\w*Z", "\\w*Z", "costly_start"],
  ] as const)("rule %s: low at the limit, elevated past it", (_, low, elevated, reason) => {
    expect(regexTimeoutRisk(low)).toEqual({ risk: "low", reasons: [] })
    const past = regexTimeoutRisk(elevated)
    expect(past.risk).toBe("elevated")
    expect(past.reasons).toContain(reason)
  })

  it.each([
    ["^\\d{4}-\\d{2}-\\d{2}$\n"],
    ["\\p{Script=Hangul}"],
    ["^.$"],
    ["^(?:foo|bar)\\d{2}x+$"],
    ["^.*$"],
    ["x?"],
    ["^[+*?{}()|]$"],
    ["^\\u{1F600}\\p{L}$"],
    ["^(?:foo|bar)-(?:baz|qux)$"],
  ])("rates %j low", (expected) => {
    expect(regexTimeoutRisk(expected)).toEqual({ risk: "low", reasons: [] })
  })

  // Round 3: each was rated low and lost its verdict, or added seconds, on a 1 MiB answer.
  it.each([
    ["an anchored lookaround loop", "^(?:(?=\\w{50000})\\w){50000}"],
    ["540 stacked lookaheads", `^${"(?=\\w{1000000})".repeat(540)}Z`],
    [
      "256 alternatives of about 1 MiB each",
      `^(?:${Array.from({ length: 256 }, (_, i) => `\\w{${1_000_000 - i}}`).join("|")})Z`,
    ],
    ["1001 nested negative lookaheads", nest("(?!", "a", ")", 1001)],
    ["2047 nested negative lookaheads", nest("(?!", "a", ")", 2047)],
  ])("rates %s elevated", (_, pattern) => {
    expect(regexTimeoutRisk(pattern).risk).toBe("elevated")
  })

  // Round 2: each was rated low and timed out.
  it("reads a quantifier count padded past any fixed length", () => {
    const zeros = "0".repeat(70)

    expect(regexTimeoutRisk(`^(?:a+){${zeros}1,}b`).reasons).toContain("nested_repetition")
    expect(regexTimeoutRisk(`^(?:a|aa){${zeros}1,}b`).reasons).toContain(
      "alternation_under_repetition",
    )
    expect(regexTimeoutRisk(`^(a+){${zeros}2}$`).reasons).toContain("nested_repetition")
    expect(regexTimeoutRisk(`^a{${zeros}64}$`).risk).toBe("low")
    expect(regexTimeoutRisk(`^a{${zeros}1${"9".repeat(12)}}$`).reasons).toContain("large_count")
  })

  it("adds up the work of siblings instead of taking the widest", () => {
    expect(regexTimeoutRisk(`${"\\w{64}".repeat(16)}Z`).reasons).toEqual(["costly_start"])
    expect(regexTimeoutRisk(`${"(?=\\w{64})".repeat(8)}Z`).risk).toBe("elevated")
    expect(regexTimeoutRisk(`${"(?<=\\w{64})".repeat(4)}Z`).risk).toBe("elevated")
    expect(regexTimeoutRisk("\\d+ apples").reasons).toEqual(["costly_start"])
  })

  it("finishes a pattern it calls low on a long hostile answer, on the host engine", () => {
    const answer = `${"1".repeat(1_000_000)}x`
    for (const pattern of [
      "^\\d+$",
      "^(?:foo|bar)\\d*$",
      "^a{64}$",
      "\\w{64}",
      "\\w{63}Z",
      "[\\p{L}\\p{N}]{63}Z",
      "^\\w*\\w{63}Z",
      `^(?:${alternation(16)})\\w{40}`,
    ]) {
      expect(regexTimeoutRisk(pattern).risk).toBe("low")
      const started = performance.now()
      new RegExp(pattern, "u").test(answer)
      expect(performance.now() - started).toBeLessThan(1_000)
    }
  })

  it("throws the generator's error for a pattern the generator refuses", () => {
    expect(() => regexTimeoutRisk("a\nb")).toThrow(CompareVerifierSpecError)
    expect(() => regexTimeoutRisk("(")).toThrow(CompareVerifierSpecError)
  })
})

describe("compare verifier spec validation", () => {
  const encode = (text: string) => new TextEncoder().encode(text)
  const cases: readonly Readonly<{
    name: string
    spec: unknown
    code: CompareVerifierSpecErrorCode
  }>[] = [
    { name: "an unknown kind", spec: { kind: "image", expected: "x" }, code: "SPEC_INVALID" },
    {
      name: "a script without its expected file",
      spec: { kind: "script", expected: "x", script: encode("export default () => true") },
      code: "SPEC_INVALID",
    },
    {
      name: "a script naming a file that is not an expected file",
      spec: {
        kind: "script",
        expected: "x",
        expected_file: "verify.mjs",
        script: encode("export default () => true"),
      },
      code: "SPEC_INVALID",
    },
    {
      name: "a built-in kind naming its expected file",
      spec: { kind: "json", expected: "{}", expected_file: "expected.json" },
      code: "SPEC_INVALID",
    },
    {
      name: "an extra field",
      spec: { kind: "regex", expected: "x", normalize: "trim" },
      code: "SPEC_INVALID",
    },
    { name: "exact without a mode", spec: { kind: "exact", expected: "x" }, code: "SPEC_INVALID" },
    {
      name: "an unknown mode",
      spec: { kind: "contains", expected: "x", normalize: "fold" },
      code: "SPEC_INVALID",
    },
    {
      name: "a script given as text",
      spec: {
        kind: "script",
        expected: "x",
        expected_file: "expected.txt",
        script: "export default () => true",
      },
      code: "SPEC_INVALID",
    },
    {
      name: "an empty expected value",
      spec: { kind: "json", expected: "" },
      code: "EXPECTED_EMPTY",
    },
    {
      name: "exact that trims to nothing",
      spec: { kind: "exact", expected: " \r\n\t\ufeff", normalize: "trim" },
      code: "EXPECTED_EMPTY",
    },
    {
      name: "contains with only blank lines",
      spec: { kind: "contains", expected: "\n  \n\r\n", normalize: "trim" },
      code: "EXPECTED_EMPTY",
    },
    {
      name: "regex of only a newline",
      spec: { kind: "regex", expected: "\n" },
      code: "EXPECTED_EMPTY",
    },
    {
      name: "a lone surrogate",
      spec: { kind: "exact", expected: "a\ud800", normalize: "none" },
      code: "EXPECTED_NOT_WELL_FORMED",
    },
    {
      name: "an expected value over 1 MiB",
      spec: {
        kind: "exact",
        expected: "x".repeat(COMPARE_VERIFIER_EXPECTED_BYTE_LIMIT + 1),
        normalize: "none",
      },
      code: "EXPECTED_TOO_LARGE",
    },
    {
      name: "too many contains conditions",
      spec: {
        kind: "contains",
        expected: Array.from(
          { length: COMPARE_CONTAINS_CONDITION_LIMIT + 1 },
          (_, i) => `c${i}`,
        ).join("\n"),
        normalize: "trim",
      },
      code: "CONTAINS_TOO_MANY_CONDITIONS",
    },
    {
      name: "a two-line regex",
      spec: { kind: "regex", expected: "a\nb\n" },
      code: "REGEX_NOT_ONE_LINE",
    },
    {
      name: "an invalid u-flag regex",
      spec: { kind: "regex", expected: "\\p{Nope}" },
      code: "REGEX_INVALID",
    },
    {
      name: "a regex valid only without u",
      spec: { kind: "regex", expected: "\\-" },
      code: "REGEX_INVALID",
    },
    { name: "invalid JSON", spec: { kind: "json", expected: "{a: 1}" }, code: "JSON_INVALID" },
    {
      name: "a duplicate JSON key",
      spec: { kind: "json", expected: '{"a": {"b": 1, "b": 2}}' },
      code: "JSON_DUPLICATE_KEY",
    },
    {
      name: "an empty script",
      spec: {
        kind: "script",
        expected: "x",
        expected_file: "expected.txt",
        script: new Uint8Array(),
      },
      code: "SCRIPT_EMPTY",
    },
    {
      name: "a script that is not UTF-8",
      spec: {
        kind: "script",
        expected: "x",
        expected_file: "expected.txt",
        script: new Uint8Array([0x65, 0xff]),
      },
      code: "SCRIPT_NOT_UTF8",
    },
    {
      name: "a script too large for one argv string",
      spec: {
        kind: "script",
        expected: "x",
        expected_file: "expected.txt",
        script: encode("x".repeat(COMPARE_VERIFIER_PROGRAM_BYTE_LIMIT)),
      },
      code: "PROGRAM_TOO_LARGE",
    },
  ]

  it.each(cases)("refuses $name", ({ spec, code }) => {
    expect(specError(spec)).toBe(code)
    expect(compareVerifierSpecError(spec)).toBe(code)
  })

  it("answers null from the validation entry point for a spec that generates", () => {
    for (const row of COMPARE_VERIFIER_TABLE) expect(compareVerifierSpecError(row.spec)).toBeNull()
  })

  it.each([
    ["a two-line regex", { kind: "regex", expected: "^a$\n^b$\n" }, "REGEX_NOT_ONE_LINE"],
    [
      "a regex with a trailing blank line",
      { kind: "regex", expected: "^a$\n\n" },
      "REGEX_NOT_ONE_LINE",
    ],
    ["a regex ending in a lone CR", { kind: "regex", expected: "^a$\r" }, "REGEX_NOT_ONE_LINE"],
    ["duplicate-key JSON", { kind: "json", expected: '{"a":1,"a":1}' }, "JSON_DUPLICATE_KEY"],
    [
      "1025 contains conditions",
      {
        kind: "contains",
        expected: Array.from({ length: 1025 }, (_, i) => `c${i}`).join("\n"),
        normalize: "trim",
      },
      "CONTAINS_TOO_MANY_CONDITIONS",
    ],
    [
      "an escape-heavy script",
      scriptSpec(`export default () => true /*${'"'.repeat(70_000)}*/`),
      "PROGRAM_TOO_LARGE",
    ],
  ] as const)(
    "names a case application/compare accepts and the verifier refuses: %s",
    (_, spec, code) => {
      expect(compareVerifierSpecError(spec)).toBe(code)
    },
  )

  it("caps a regex at 8 KiB, below where V8 fails to compile at first run (M-C)", () => {
    // Accepted as syntax before, and "Regular expression too large" at the first match.
    expect(compareVerifierSpecError({ kind: "regex", expected: "a".repeat(32_768) })).toBe(
      "REGEX_TOO_LONG",
    )
    expect(compareVerifierSpecError({ kind: "regex", expected: "\\p{L}".repeat(10_299) })).toBe(
      "REGEX_TOO_LONG",
    )
    const atLimit = "a".repeat(COMPARE_REGEX_PATTERN_BYTE_LIMIT)
    expect(compareVerifierSpecError({ kind: "regex", expected: `${atLimit}\n` })).toBeNull()
    expect(compareVerifierSpecError({ kind: "regex", expected: `${atLimit}a` })).toBe(
      "REGEX_TOO_LONG",
    )
    // The heaviest atoms the cap allows still compile and run.
    const heavy = "\\p{L}".repeat(Math.floor(COMPARE_REGEX_PATTERN_BYTE_LIMIT / 5))
    const program = createCompareVerifierProgram({ kind: "regex", expected: heavy })
    expect(runLocally(compareVerifierRequest(program, "a".repeat(1_638))).label).toBe("pass")
  })

  it("refuses a regex over the cap in the program too", () => {
    const program = createCompareVerifierProgram({ kind: "regex", expected: "a" })
    const body = JSON.parse(program.body) as Record<string, string>
    const long = "a".repeat(COMPARE_REGEX_PATTERN_BYTE_LIMIT + 1)
    const request = compareVerifierRequest(program, long, {
      body: JSON.stringify({ ...body, expected: long }, Object.keys(body).sort()),
    })

    expect(runLocally(request).label).toBe(UNRECOGNIZED_VERIFIER_REASON)
  })

  it("refuses an expected value that could never fit the v2 request (L-A)", () => {
    // Under the nominal byte limit, but each control character is escaped twice on the way.
    const controls = "\u0001".repeat(200_000)
    expect(Buffer.byteLength(controls, "utf8")).toBeLessThan(COMPARE_VERIFIER_EXPECTED_BYTE_LIMIT)
    expect(compareVerifierSpecError({ kind: "exact", expected: controls, normalize: "none" })).toBe(
      "EXPECTED_TOO_LARGE",
    )
    expect(compareVerifierSpecError({ kind: "json", expected: JSON.stringify(controls) })).toBe(
      "EXPECTED_TOO_LARGE",
    )

    // The largest accepted value is sendable, and one more character is not accepted.
    const fits = (length: number) =>
      compareVerifierSpecError({
        kind: "exact",
        expected: "z".repeat(length),
        normalize: "none",
      }) === null
    let low = 1
    let high = COMPARE_VERIFIER_EXPECTED_BYTE_LIMIT
    while (low < high) {
      const middle = Math.ceil((low + high) / 2)
      if (fits(middle)) low = middle
      else high = middle - 1
    }
    expect(low).toBeLessThan(COMPARE_VERIFIER_EXPECTED_BYTE_LIMIT)
    expect(fits(low + 1)).toBe(false)
    const largest = createCompareVerifierProgram({
      kind: "exact",
      expected: "z".repeat(low - 1_000),
      normalize: "none",
    })
    expect(() => compareVerifierRequest(largest, "z", { caseId: "a" })).not.toThrow()
  })

  it("answers SPEC_INVALID rather than throwing for inputs that fail on access (L-B)", () => {
    const buffer = new ArrayBuffer(8)
    const detached = new Uint8Array(buffer)
    structuredClone(buffer, { transfer: [buffer] })
    const { proxy, revoke } = Proxy.revocable({}, {})
    revoke()
    const throwing = {
      kind: "exact",
      normalize: "trim",
      get expected(): string {
        throw new Error("boom")
      },
    }
    const detachedSpec = {
      kind: "script",
      expected: "42",
      expected_file: "expected.txt",
      script: detached,
    }

    expect(compareVerifierSpecError(detachedSpec)).toBe("SPEC_INVALID")
    expect(compareVerifierSpecError(throwing)).toBe("SPEC_INVALID")
    expect(compareVerifierSpecError(proxy)).toBe("SPEC_INVALID")
    expect(() =>
      createCompareVerifierProgram(detachedSpec as unknown as CompareVerifierProgramSpec),
    ).toThrow(CompareVerifierSpecError)
  })

  it("drops exactly one trailing LF or CRLF from a regex, as application/compare does", () => {
    for (const expected of ["^a$", "^a$\n", "^a$\r\n"]) {
      expect(compareVerifierSpecError({ kind: "regex", expected })).toBeNull()
    }
    // The program agrees: a lone CR in the approved pattern is never silently dropped.
    const program = createCompareVerifierProgram({ kind: "regex", expected: "^a$" })
    const body = JSON.parse(program.body) as Record<string, string>
    const request = compareVerifierRequest(program, "a", {
      body: JSON.stringify({ ...body, expected: "^a$\r" }, Object.keys(body).sort()),
    })
    expect(runLocally(request).label).toBe(UNRECOGNIZED_VERIFIER_REASON)
  })

  it("accepts exactly the contains condition limit, counting duplicates once", () => {
    const lines = Array.from({ length: COMPARE_CONTAINS_CONDITION_LIMIT }, (_, i) => `c${i}`)

    expect(
      specError({ kind: "contains", expected: [...lines, ...lines].join("\n"), normalize: "trim" }),
    ).toBeUndefined()
  })

  it("accepts JSON whose equal-looking keys differ, and escaped keys that decode apart", () => {
    expect(specError({ kind: "json", expected: '{"a": 1, "A": 2, "a\\u0000": 3}' })).toBeUndefined()
    expect(specError({ kind: "json", expected: '[{"a": 1}, {"a": 1}]' })).toBeUndefined()
    expect(specError({ kind: "json", expected: '{"a": "\\"a\\": 1, \\"a\\""}' })).toBeUndefined()
  })

  it("refuses a duplicate key written with an escape", () => {
    expect(specError({ kind: "json", expected: '{"a": 1, "\\u0061": 2}' })).toBe(
      "JSON_DUPLICATE_KEY",
    )
  })

  it("refuses expected keys that collide after NFC normalization", () => {
    expect(specError({ kind: "json", expected: '{"caf\u00e9": 1, "cafe\u0301": 2}' })).toBe(
      "JSON_DUPLICATE_KEY",
    )
    expect(
      specError({
        kind: "json",
        expected: '{"nested": {"결과": 1, "\u1100\u1167\u11af\u1100\u116a": 2}}',
      }),
    ).toBe("JSON_DUPLICATE_KEY")
  })
})
