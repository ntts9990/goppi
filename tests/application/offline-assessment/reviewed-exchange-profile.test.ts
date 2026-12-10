import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  buildReviewedAnswerExchangeArtifacts,
  parseReviewedAnswerSourceSalt,
  type ReviewedAnswerExchangeArtifact,
  reviewedAnswerSourceCommitment,
  serializeReviewedAnswerSourceSalt,
  validateReviewedAnswerExchangeClosure,
} from "../../../src/application/offline-assessment/reviewed-exchange-profile.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../../src/content-addressing/length-prefixed-sha256.js"

const golden = join(import.meta.dirname, "../../../fixtures/conformance/reviewed-answer-exchange")
const read = (name: string) => readFileSync(join(golden, name))
type FixtureAssessment = {
  assessment_id: string
  terminal_status: string
  source: unknown
  case: { disposition: string; reason_code: string }
  controls: {
    controls_matched: number
    controls_mismatched: number
    controls_operational: number
    controls_unstarted: number
  }
  counts: Record<string, number | string>
  review_declarations: unknown
  exporter_local_chain_checks: unknown
}
const parse = (name: string) => JSON.parse(read(name).toString("utf8")) as FixtureAssessment

describe("reviewed answer exchange pure profile", () => {
  it("reproduces the approved binary-true G0 members byte for byte", () => {
    const artifacts = buildReviewedAnswerExchangeArtifacts(
      snapshot(parse("assessment.json")),
      read("ume1-schema.json"),
    )
    expect(artifacts.map(({ name }) => name)).toEqual([
      "assessment.json",
      "evidence-result.json",
      "schemas.json",
      "ume1-schema.json",
      "manifest.json",
    ])
    for (const artifact of artifacts)
      expect(Buffer.from(artifact.bytes)).toEqual(read(artifact.name))
    expect(validateReviewedAnswerExchangeClosure(artifacts)).toMatchObject({
      assessment: { assessment_id: "claim-shadow-001", terminal_status: "complete" },
      evidence_result: { items: [{ applicability: "applicable", method: null, policy: null }] },
    })
  })

  it.each([
    ["verifier_binary_false", "binary_false", "complete", [2, 0, 0, 0], "observed", false, null],
    [
      "verifier_unknown",
      "verifier_unknown",
      "complete",
      [2, 0, 0, 0],
      "abstained",
      null,
      "SOURCE_ABSTAINED",
    ],
    [
      "verifier_indeterminate",
      "verifier_indeterminate",
      "complete",
      [2, 0, 0, 0],
      "abstained",
      null,
      "SOURCE_ABSTAINED",
    ],
    [
      "operational_failure",
      "cleanup_unresolved",
      "partial_operational",
      [2, 0, 0, 0],
      "error",
      null,
      "SOURCE_ERROR",
    ],
    [
      "not_started",
      "not_started_after_operational_failure",
      "partial_operational",
      [0, 0, 1, 1],
      "missing",
      null,
      "SOURCE_MISSING",
    ],
  ] as const)(
    "preserves %s/%s while projecting the bounded UME state",
    (disposition, reason, status, controls, availability, value, umeReason) => {
      const base = parse("assessment.json")
      base.case.disposition = disposition
      base.case.reason_code = reason
      base.terminal_status = status
      ;[
        base.controls.controls_matched,
        base.controls.controls_mismatched,
        base.controls.controls_operational,
        base.controls.controls_unstarted,
      ] = controls
      for (const key of [
        "binary_true",
        "binary_false",
        "unknown",
        "indeterminate",
        "operational_failure",
        "not_started",
      ])
        base.counts[key] = 0
      base.counts[
        disposition === "verifier_binary_false"
          ? "binary_false"
          : disposition === "verifier_unknown"
            ? "unknown"
            : disposition === "verifier_indeterminate"
              ? "indeterminate"
              : disposition
      ] = 1

      const artifacts = buildReviewedAnswerExchangeArtifacts(
        snapshot(base),
        read("ume1-schema.json"),
      )
      const closure = validateReviewedAnswerExchangeClosure(artifacts)
      expect(closure.assessment.case).toMatchObject({ disposition, reason_code: reason })
      expect(closure.evidence_result.items[0]).toMatchObject({
        applicability: "applicable",
        availability,
        value,
        reason: umeReason,
        method: null,
        policy: null,
      })
      expect(Buffer.from(artifacts[2].bytes)).toEqual(read("schemas.json"))
    },
  )

  it("omits private review material", () => {
    const artifacts = buildReviewedAnswerExchangeArtifacts(
      snapshot(parse("assessment.json")),
      read("ume1-schema.json"),
    )
    const publicText = artifacts.map(({ bytes }) => Buffer.from(bytes).toString("utf8")).join("\n")
    for (const forbidden of [
      '"input_binding_digest":',
      '"reviewed_answer_set_spec_digest":',
      '"inventory_digest":',
      '"public_projection_digest":',
      '"reviewer_id":',
      '"reviewed_at":',
      '"submission_fingerprint":',
      '"review_authority":',
      '"raw_sha256":',
      '"source_byte_length":',
      createHash("sha256").update(read("synthetic-claim-packet.json")).digest("hex"),
    ])
      expect(publicText).not.toContain(forbidden)
  })

  it.each([
    ["assessment.json", true, true, "reviewed answer exchange JSON is not canonical"],
    ["evidence-result.json", false, true, "reviewed answer exchange JSON is not canonical"],
    // schemas.json is compared with its pinned digest before it is parsed.
    ["schemas.json", false, true, "reviewed answer exchange schemas mismatch"],
    ["manifest.json", false, false, "reviewed answer exchange JSON is not canonical"],
  ] as const)(
    "rejects a self-consistent BOM-prefixed %s closure",
    (name, updateEvidenceBinding, updateManifest, message) => {
      const artifacts = mutableArtifacts()
      const member = requiredArtifact(artifacts, name)
      member.bytes = Uint8Array.from([0xef, 0xbb, 0xbf, ...member.bytes])
      if (updateManifest) reclose(artifacts, updateEvidenceBinding)
      expect(() => validateReviewedAnswerExchangeClosure(artifacts)).toThrow(message)
    },
  )

  it("rejects valid-JSON member drift after the manifest is reclosed", () => {
    const assessmentDrift = mutableArtifacts()
    const assessment = parseArtifact(assessmentDrift, "assessment.json")
    assessment.source.source_commitment = `sha256:${"0".repeat(64)}`
    requiredArtifact(assessmentDrift, "assessment.json").bytes = jsonBytes(assessment)
    reclose(assessmentDrift, false)
    expect(() => validateReviewedAnswerExchangeClosure(assessmentDrift)).toThrow(
      "reviewed answer exchange source binding mismatch",
    )

    const evidenceDrift = mutableArtifacts()
    const evidence = parseArtifact(evidenceDrift, "evidence-result.json")
    evidence.items[0].value = false
    requiredArtifact(evidenceDrift, "evidence-result.json").bytes = jsonBytes(evidence)
    reclose(evidenceDrift, false)
    expect(() => validateReviewedAnswerExchangeClosure(evidenceDrift)).toThrow(
      "reviewed answer exchange UME-1 mapping mismatch",
    )
  })

  it("rejects a valid re-digested manifest with a false member claim", () => {
    const artifacts = mutableArtifacts()
    const manifest = parseArtifact(artifacts, "manifest.json")
    manifest.files[0].sha256 = `sha256:${"0".repeat(64)}`
    redigestManifest(manifest)
    requiredArtifact(artifacts, "manifest.json").bytes = jsonBytes(manifest)
    expect(() => validateReviewedAnswerExchangeClosure(artifacts)).toThrow(
      "reviewed answer exchange member mismatch: assessment.json",
    )
  })

  it("rejects member inventory and strict-shape tampering", () => {
    const original = mutableArtifacts()
    expect(() => validateReviewedAnswerExchangeClosure(original.slice(1))).toThrow(
      "reviewed answer exchange artifact order mismatch",
    )
    expect(() =>
      validateReviewedAnswerExchangeClosure([...original, original[0] as MutableArtifact]),
    ).toThrow("reviewed answer exchange artifact order mismatch")
    expect(() =>
      validateReviewedAnswerExchangeClosure([
        original[1] as MutableArtifact,
        original[0] as MutableArtifact,
        ...original.slice(2),
      ]),
    ).toThrow("reviewed answer exchange artifact order mismatch")

    const unknownField = mutableArtifacts()
    const assessment = parseArtifact(unknownField, "assessment.json")
    assessment.unexpected = true
    requiredArtifact(unknownField, "assessment.json").bytes = jsonBytes(assessment)
    reclose(unknownField, true)
    expect(() => validateReviewedAnswerExchangeClosure(unknownField)).toThrow()
  })

  it("rejects valid-JSON manifest role, order, length and digest tampering", () => {
    const role = mutableArtifacts()
    const roleManifest = parseArtifact(role, "manifest.json")
    roleManifest.files[0].role = "evidence_result"
    redigestManifest(roleManifest)
    requiredArtifact(role, "manifest.json").bytes = jsonBytes(roleManifest)
    expect(() => validateReviewedAnswerExchangeClosure(role)).toThrow()

    const order = mutableArtifacts()
    const orderManifest = parseArtifact(order, "manifest.json")
    ;[orderManifest.files[0], orderManifest.files[1]] = [
      orderManifest.files[1],
      orderManifest.files[0],
    ]
    redigestManifest(orderManifest)
    requiredArtifact(order, "manifest.json").bytes = jsonBytes(orderManifest)
    expect(() => validateReviewedAnswerExchangeClosure(order)).toThrow()

    const length = mutableArtifacts()
    const lengthManifest = parseArtifact(length, "manifest.json")
    lengthManifest.files[0].bytes += 1
    redigestManifest(lengthManifest)
    requiredArtifact(length, "manifest.json").bytes = jsonBytes(lengthManifest)
    expect(() => validateReviewedAnswerExchangeClosure(length)).toThrow(
      "reviewed answer exchange member mismatch: assessment.json",
    )

    const digest = mutableArtifacts()
    const digestManifest = parseArtifact(digest, "manifest.json")
    digestManifest.content_digest = `sha256:${"0".repeat(64)}`
    requiredArtifact(digest, "manifest.json").bytes = jsonBytes(digestManifest)
    expect(() => validateReviewedAnswerExchangeClosure(digest)).toThrow(
      "manifest content digest mismatch",
    )
  })

  it("rejects invalid terminal summaries and changed local-chain states", () => {
    const base = snapshot(parse("assessment.json"))
    expect(() =>
      buildReviewedAnswerExchangeArtifacts(
        {
          ...base,
          controls: { ...base.controls, controls_matched: 1 },
        },
        read("ume1-schema.json"),
      ),
    ).toThrow("terminal assessment summary mismatch")
    expect(() =>
      buildReviewedAnswerExchangeArtifacts(
        {
          ...base,
          exporter_local_chain_checks: {
            ...(base.exporter_local_chain_checks as Record<string, unknown>),
            public_projection: "not_checked",
          },
        },
        read("ume1-schema.json"),
      ),
    ).toThrow()
  })
})

describe("reviewed answer source commitment", () => {
  const packet = read("synthetic-claim-packet.json")
  const fixtureSalt = Uint8Array.from({ length: 32 }, (_, index) => index)

  it("reproduces the G1 commitment from the fixture salt and the retained packet", () => {
    const commitment = reviewedAnswerSourceCommitment(fixtureSalt, packet)
    expect(commitment).toBe(
      calculateLengthPrefixedSha256([
        "goppi:reviewed-answer-source-commitment:v1",
        fixtureSalt,
        packet,
      ]),
    )
    expect(commitment).toBe(
      "sha256:acd941aefdfeb8383eb4a79a21ef8f0c7a6ed1e2711b1c56a1d2d0b262b32351",
    )
    expect(
      (parse("assessment.json").source as { source_commitment: string }).source_commitment,
    ).toBe(commitment)
    expect(Buffer.from(serializeReviewedAnswerSourceSalt(fixtureSalt, commitment))).toEqual(
      read("source-salt.json"),
    )
    expect(parseReviewedAnswerSourceSalt(read("source-salt.json"))).toEqual({
      salt: fixtureSalt,
      source_commitment: commitment,
    })
  })

  it("hides a short answer behind its salt", () => {
    const short = Buffer.from("deny\n")
    const otherSalt = Uint8Array.from({ length: 32 }, (_, index) => 255 - index)
    const first = reviewedAnswerSourceCommitment(fixtureSalt, short)
    expect(reviewedAnswerSourceCommitment(otherSalt, short)).not.toBe(first)
    expect(first).not.toContain(createHash("sha256").update(short).digest("hex"))
    expect(reviewedAnswerSourceCommitment(fixtureSalt, Buffer.from("deny\r"))).not.toBe(first)
  })

  it("refuses a salt that is not exactly 32 bytes", () => {
    for (const length of [0, 16, 31, 33])
      expect(() => reviewedAnswerSourceCommitment(new Uint8Array(length), packet)).toThrow(
        RangeError,
      )
  })

  it("refuses a salt file that is not the exact canonical record", () => {
    const commitment = reviewedAnswerSourceCommitment(fixtureSalt, packet)
    const record = JSON.parse(read("source-salt.json").toString("utf8"))
    const variants: unknown[] = [
      { ...record, schema: "goppi.reviewed_answer_exchange_source_salt.v2" },
      { ...record, salt: Buffer.alloc(31).toString("base64") },
      { ...record, salt: Buffer.alloc(33).toString("base64") },
      // Non-canonical base64: the final character carries nonzero padding bits.
      { ...record, salt: `${record.salt.slice(0, -2)}9=` },
      { ...record, source_commitment: "sha256:short" },
      { ...record, extra: true },
    ]
    for (const variant of variants)
      expect(() => parseReviewedAnswerSourceSalt(jsonBytes(variant))).toThrow()
    expect(() =>
      parseReviewedAnswerSourceSalt(Buffer.from(`${JSON.stringify(record, null, 2)}\n`)),
    ).toThrow("reviewed answer exchange JSON is not canonical")
    expect(() => parseReviewedAnswerSourceSalt(new Uint8Array(513))).toThrow(RangeError)
    expect(() => serializeReviewedAnswerSourceSalt(new Uint8Array(31), commitment)).toThrow()
  })

  it("refuses schemas.json that differs from the pinned bytes even when the manifest is reclosed", () => {
    const artifacts = mutableArtifacts()
    const bundle = parseArtifact(artifacts, "schemas.json")
    bundle.assessment.properties.source.description = "drifted"
    requiredArtifact(artifacts, "schemas.json").bytes = jsonBytes(bundle)
    reclose(artifacts, false)
    expect(() => validateReviewedAnswerExchangeClosure(artifacts)).toThrow(
      "reviewed answer exchange schemas mismatch",
    )
  })
})

function snapshot(assessment: FixtureAssessment) {
  return {
    assessment_id: assessment.assessment_id,
    terminal_status: assessment.terminal_status,
    source: assessment.source,
    case: assessment.case,
    controls: assessment.controls,
    counts: assessment.counts,
    review_declarations: assessment.review_declarations,
    exporter_local_chain_checks: assessment.exporter_local_chain_checks,
  }
}

type MutableArtifact = { name: ReviewedAnswerExchangeArtifact["name"]; bytes: Uint8Array }

function mutableArtifacts(): MutableArtifact[] {
  return buildReviewedAnswerExchangeArtifacts(
    snapshot(parse("assessment.json")),
    read("ume1-schema.json"),
  ).map(({ name, bytes }) => ({ name, bytes: Uint8Array.from(bytes) }))
}

function requiredArtifact(artifacts: MutableArtifact[], name: MutableArtifact["name"]) {
  const found = artifacts.find((artifact) => artifact.name === name)
  if (found === undefined) throw new Error(`missing artifact: ${name}`)
  return found
}

function parseArtifact(artifacts: MutableArtifact[], name: MutableArtifact["name"]) {
  return JSON.parse(Buffer.from(requiredArtifact(artifacts, name).bytes).toString("utf8"))
}

function jsonBytes(value: unknown): Uint8Array {
  return Buffer.from(`${canonicalJson(value)}\n`, "utf8")
}

function rawSha256(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`
}

function reclose(artifacts: MutableArtifact[], updateEvidenceBinding: boolean): void {
  if (updateEvidenceBinding) {
    const assessment = requiredArtifact(artifacts, "assessment.json")
    const evidence = parseArtifact(artifacts, "evidence-result.json")
    evidence.source.identity.raw_hash = rawSha256(assessment.bytes)
    requiredArtifact(artifacts, "evidence-result.json").bytes = jsonBytes(evidence)
  }
  const manifest = parseArtifact(artifacts, "manifest.json")
  for (const file of manifest.files) {
    const member = requiredArtifact(artifacts, file.path)
    file.bytes = member.bytes.byteLength
    file.sha256 = rawSha256(member.bytes)
  }
  redigestManifest(manifest)
  requiredArtifact(artifacts, "manifest.json").bytes = jsonBytes(manifest)
}

function redigestManifest(manifest: ReturnType<typeof parseArtifact>): void {
  const { content_digest: _contentDigest, ...payload } = manifest
  manifest.content_digest = calculateLengthPrefixedSha256([
    "goppi:reviewed-answer-exchange-manifest:v1",
    canonicalJson(payload),
  ])
}
