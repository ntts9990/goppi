import { createHash } from "node:crypto"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { z } from "zod"
import {
  validOfflineAssessmentPublicReason,
  validOfflineAssessmentTerminalSummary,
} from "../../../src/application/offline-assessment/contracts.js"
import { OperatorAnswerExchangeUme1ResultSchema } from "../../../src/application/offline-assessment/exchange-profile.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../../src/content-addressing/length-prefixed-sha256.js"

const root = join(import.meta.dirname, "../../../fixtures/conformance/reviewed-answer-exchange")
const names = [
  "assessment.json",
  "evidence-result.json",
  "identities.json",
  "manifest.json",
  "schemas.json",
  "source-salt.json",
  "synthetic-claim-packet.json",
  "ume1-schema.json",
] as const
const read = (n: (typeof names)[number]) => readFileSync(join(root, n))
const parse = (n: (typeof names)[number]) => JSON.parse(read(n).toString("utf8"))
const sha = (b: Uint8Array) => `sha256:${createHash("sha256").update(b).digest("hex")}`
const acceptedKeys = [
  "complete|2,0,0,0|verifier_binary_true|binary_true",
  "complete|2,0,0,0|verifier_binary_false|binary_false",
  "complete|2,0,0,0|verifier_unknown|verifier_unknown",
  "complete|2,0,0,0|verifier_indeterminate|verifier_indeterminate",
  "partial_operational|2,0,0,0|operational_failure|native_unavailable",
  "partial_operational|2,0,0,0|operational_failure|verifier_timeout",
  "partial_operational|2,0,0,0|operational_failure|verifier_exit_error",
  "partial_operational|2,0,0,0|operational_failure|verifier_protocol_error",
  "partial_operational|2,0,0,0|operational_failure|verifier_identity_mismatch",
  "partial_operational|2,0,0,0|operational_failure|verifier_output_limit",
  "partial_operational|2,0,0,0|operational_failure|verifier_process_failure",
  "partial_operational|2,0,0,0|operational_failure|cleanup_unresolved",
  "blocked_controls|1,1,0,0|not_started|not_started_after_control_mismatch",
  "blocked_controls|0,2,0,0|not_started|not_started_after_control_mismatch",
  "partial_operational|1,0,1,0|not_started|not_started_after_operational_failure",
  "partial_operational|0,1,1,0|not_started|not_started_after_operational_failure",
  "partial_operational|0,0,1,1|not_started|not_started_after_operational_failure",
] as const
const controls = [
  [0, 0, 0, 2],
  [0, 0, 1, 1],
  [0, 0, 2, 0],
  [0, 1, 0, 1],
  [0, 1, 1, 0],
  [0, 2, 0, 0],
  [1, 0, 0, 1],
  [1, 0, 1, 0],
  [1, 1, 0, 0],
  [2, 0, 0, 0],
] as const
const statuses = ["complete", "blocked_controls", "partial_operational"] as const
const ops = [
  "native_unavailable",
  "verifier_timeout",
  "verifier_exit_error",
  "verifier_protocol_error",
  "verifier_identity_mismatch",
  "verifier_output_limit",
  "verifier_process_failure",
  "cleanup_unresolved",
] as const
const pairs = [
  ["verifier_binary_true", "binary_true"],
  ["verifier_binary_false", "binary_false"],
  ["verifier_unknown", "verifier_unknown"],
  ["verifier_indeterminate", "verifier_indeterminate"],
  ...ops.map((r) => ["operational_failure", r] as const),
  ["not_started", "not_started_after_control_mismatch"],
  ["not_started", "not_started_after_operational_failure"],
] as const
type CountKey =
  | "binary_true"
  | "binary_false"
  | "unknown"
  | "indeterminate"
  | "operational_failure"
  | "not_started"
type Wire = {
  controls: {
    controls_planned: 2
    controls_matched: number
    controls_mismatched: number
    controls_operational: number
    controls_unstarted: number
  }
  counts: Record<CountKey, number> & {
    count_scope: "terminal_complete"
    cases_planned: number
    submissions_provided: number
    cases_not_provided: number
  }
  terminal_status: string
  case: { coordinate: { kind: string; index: number }; disposition: string; reason_code: string }
  [key: string]: unknown
}
const base = () => parse("assessment.json") as Wire
const summary = (c: readonly number[], status: string, d: string, r: string) => {
  const v = base()
  v.controls = {
    controls_planned: 2,
    controls_matched: c[0] ?? -1,
    controls_mismatched: c[1] ?? -1,
    controls_operational: c[2] ?? -1,
    controls_unstarted: c[3] ?? -1,
  }
  v.terminal_status = status
  v.case = { coordinate: { kind: "case", index: 0 }, disposition: d, reason_code: r }
  for (const k of [
    "binary_true",
    "binary_false",
    "unknown",
    "indeterminate",
    "operational_failure",
    "not_started",
  ] as const)
    v.counts[k] = 0
  const k: CountKey =
    d === "verifier_binary_true"
      ? "binary_true"
      : d === "verifier_binary_false"
        ? "binary_false"
        : d === "verifier_unknown"
          ? "unknown"
          : d === "verifier_indeterminate"
            ? "indeterminate"
            : (d as CountKey)
  v.counts[k] = 1
  return v
}

describe("reviewed exchange G1", () => {
  it("closes exact source and five members", () => {
    expect(readdirSync(root).sort()).toEqual(names)
    const ids = parse("identities.json")
    expect(ids.source).toEqual({
      path: "synthetic-claim-packet.json",
      bytes: read("synthetic-claim-packet.json").length,
      sha256: sha(read("synthetic-claim-packet.json")),
    })
    expect(ids.source).toEqual({
      path: "synthetic-claim-packet.json",
      bytes: 719,
      sha256: "sha256:8e166d2d99bcbfe95ce762fddc10eaa7c07c4b1dbd237aa6e7ef06ef910b7a24",
    })
    for (const i of ids.members) {
      const b = read(i.path)
      expect(i).toEqual({ path: i.path, bytes: b.length, sha256: sha(b) })
    }
    for (const n of [
      "assessment.json",
      "evidence-result.json",
      "schemas.json",
      "manifest.json",
    ] as const)
      expect(read(n).toString()).toBe(`${canonicalJson(parse(n))}\n`)
    const m = parse("manifest.json")
    const { content_digest: _, ...p } = m
    expect(m.content_digest).toBe(
      calculateLengthPrefixedSha256([
        "goppi:reviewed-answer-exchange-manifest:v1",
        canonicalJson(p),
      ]),
    )
    expect(ids.manifest_content_digest).toBe(m.content_digest)
    expect(ids.source_salt).toEqual({
      path: "source-salt.json",
      bytes: read("source-salt.json").length,
      sha256: sha(read("source-salt.json")),
    })
  })
  it("commits to the retained packet only through the salt kept outside the exchange", () => {
    const salt = parse("source-salt.json")
    expect(read("source-salt.json").toString()).toBe(`${canonicalJson(salt)}\n`)
    expect(Object.keys(salt).sort()).toEqual(["salt", "schema", "source_commitment"])
    expect(salt.schema).toBe("goppi.reviewed_answer_exchange_source_salt.v1")
    const saltBytes = Buffer.from(salt.salt, "base64")
    expect(saltBytes).toEqual(Buffer.from(Array.from({ length: 32 }, (_, index) => index)))
    const commitment = calculateLengthPrefixedSha256([
      "goppi:reviewed-answer-source-commitment:v1",
      saltBytes,
      read("synthetic-claim-packet.json"),
    ])
    expect(commitment).toBe(
      "sha256:acd941aefdfeb8383eb4a79a21ef8f0c7a6ed1e2711b1c56a1d2d0b262b32351",
    )
    expect(salt.source_commitment).toBe(commitment)
    expect(parse("assessment.json").source).toEqual({
      commitment_profile: "salted_length_prefixed_sha256_v1",
      decode_profile: "utf8_strict_v1",
      read_profile: "single_utf8_final_message",
      source_commitment: commitment,
    })
    const plain = createHash("sha256").update(read("synthetic-claim-packet.json")).digest("hex")
    for (const n of [
      "assessment.json",
      "evidence-result.json",
      "schemas.json",
      "manifest.json",
    ] as const) {
      const text = read(n).toString()
      expect(text).not.toContain(plain)
      expect(text).not.toContain(salt.salt)
      expect(text).not.toContain("source_byte_length")
      expect(text).not.toContain("raw_sha256")
    }
  })
  it("fixes privacy and UME item semantics", () => {
    const a = parse("assessment.json")
    expect(a).not.toHaveProperty("review_authority")
    expect(a).not.toHaveProperty("reviewer_identity_authenticated")
    expect(a.review_declarations.reviewer_identity_authenticated).toBe(false)
    const e = parse("evidence-result.json")
    expect(e.items[0]).toMatchObject({
      applicability: "applicable",
      method: null,
      policy: null,
      availability: "observed",
      value: true,
    })
    expect(e.items[0]).not.toHaveProperty("coverage")
    expect(e.source.identity.raw_hash).toBe(sha(read("assessment.json")))
    expect(read("ume1-schema.json")).toEqual(
      readFileSync("resources/operator-answer-exchange/evidence_result.v1.schema.json"),
    )
  })
  it("freezes 17-key 420-case domain/schema parity", () => {
    expect(new Set(acceptedKeys).size).toBe(17)
    const set = new Set<string>(acceptedKeys)
    const bitmap: number[] = []
    const schema = z.fromJSONSchema(parse("schemas.json").assessment)
    for (const c of controls)
      for (const status of statuses)
        for (const [d, r] of pairs) {
          const key = `${status}|${c.join(",")}|${d}|${r}`
          const expected = set.has(key)
          bitmap.push(expected ? 1 : 0)
          const wire = summary(c, status, d, r)
          const domain = validOfflineAssessmentTerminalSummary({
            terminal_status: status,
            controls: wire.controls,
            counts: wire.counts,
            cases: [{ case_id: "parity-case", disposition: d, reason_code: r }],
          })
          expect(domain, key).toBe(expected)
          expect(schema.safeParse(wire).success, key).toBe(expected)
        }
    expect(bitmap).toHaveLength(420)
    expect(bitmap.reduce((a, b) => a + b, 0)).toBe(17)
    expect(
      calculateLengthPrefixedSha256([
        "goppi:reviewed-answer-exchange-schema-parity:v1",
        canonicalJson({
          control_partitions: controls,
          statuses,
          subject_pairs: pairs,
          accepted_tuple_keys: acceptedKeys,
          bitmap,
        }),
      ]),
    ).toBe("sha256:84addffe7afb845395cdbc673beb3e80e7ebe0134c6ff3682fc46e6af83ad8c4")
  })
  it("accepts all three operational-control shapes and domain-only cleanup", () => {
    const schema = z.fromJSONSchema(parse("schemas.json").assessment)
    for (const c of [
      [0, 0, 1, 1],
      [1, 0, 1, 0],
      [0, 1, 1, 0],
    ])
      expect(
        schema.safeParse(
          summary(c, "partial_operational", "not_started", "not_started_after_operational_failure"),
        ).success,
      ).toBe(true)
    const cleanup = summary(
      [2, 0, 0, 0],
      "partial_operational",
      "operational_failure",
      "cleanup_unresolved",
    )
    expect(schema.safeParse(cleanup).success).toBe(true)
    expect(validOfflineAssessmentPublicReason("operational_failure", "cleanup_unresolved")).toBe(
      true,
    )
    expect(
      validOfflineAssessmentTerminalSummary({
        terminal_status: "partial_operational",
        controls: cleanup.controls,
        counts: cleanup.counts,
        cases: [
          {
            case_id: "cleanup",
            disposition: "operational_failure",
            reason_code: "cleanup_unresolved",
          },
        ],
      }),
    ).toBe(true)
    const cleanupEvidence = structuredClone(parse("evidence-result.json"))
    cleanupEvidence.source.format = "goppi.operator_answer_assessment"
    cleanupEvidence.items[0] = {
      applicability: "applicable",
      availability: "error",
      coordinate: { index: 0, kind: "case" },
      method: null,
      metric: { semantic_binding: "unbound", source_metric_index: 0 },
      next_action: "inspect_source",
      origin: "source_claim",
      permitted_effect: "descriptive",
      policy: null,
      reason: "SOURCE_ERROR",
      value: null,
    }
    expect(() => OperatorAnswerExchangeUme1ResultSchema.parse(cleanupEvidence)).not.toThrow()
  })
})
