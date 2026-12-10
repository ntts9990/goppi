import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { createOfflineAssessmentPublicView } from "../../../src/application/offline-assessment/contracts.js"
import {
  buildOperatorAnswerExchangeArtifacts,
  OperatorAnswerExchangeAssessmentSchema,
  OperatorAnswerExchangeManifestSchema,
  OperatorAnswerExchangeSchemaBundleSchema,
  OperatorAnswerExchangeUme1ResultSchema,
  validateOperatorAnswerExchangeClosure,
} from "../../../src/application/offline-assessment/exchange-profile.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../../src/content-addressing/length-prefixed-sha256.js"

const root = join(import.meta.dirname, "../../../fixtures/conformance/operator-answer-exchange")
const read = (name: string) => readFileSync(join(root, name))
const snapshot = JSON.parse(read("snapshot.input.json").toString("utf8"))
const umeSchemaBytes = read("ume1-schema.json")
const artifactNames = [
  "assessment.json",
  "evidence-result.json",
  "schema.json",
  "ume1-schema.json",
  "manifest.json",
] as const

function publicViewWith(changes: Record<string, unknown>) {
  const { public_projection_digest: _digest, ...payload } = snapshot.public_view
  return createOfflineAssessmentPublicView({ ...payload, ...changes })
}

function completeView() {
  const cases = snapshot.public_view.cases.map(
    (row: { disposition: string; reason_code: string }, index: number) =>
      index === 5
        ? { ...row, disposition: "verifier_binary_false", reason_code: "binary_false" }
        : index === 6
          ? { ...row, disposition: "verifier_binary_true", reason_code: "binary_true" }
          : row,
  )
  return publicViewWith({
    terminal_status: "complete",
    cases,
    counts: {
      ...snapshot.public_view.counts,
      binary_true: 2,
      binary_false: 2,
      operational_failure: 0,
      not_started: 0,
    },
  })
}

// Earlier pins of the same schema: their bytes differ only in the contract ID, so in length too.
const FORMER_UME1_PINS = [
  {
    name: "underwrite",
    commit: "048daf268b63ba67c8c0ad54e3c29c01b14b11fe",
    sha256: "sha256:d36d9179ffdc28f6be43727dc5ed6ff3c006f100f523c5f3a2e8677c5b019631",
  },
  {
    name: "mapae",
    commit: "14f7257a74c303ce50991f0af1be636b35203abb",
    sha256: "sha256:4ce8e057bb2513aebb9c3b551a204b56bdbc1a99ef915ddfc99103f926c91f5e",
  },
] as const

describe("historical operator-answer descriptive UME-1 exchange profile", () => {
  it("reproduces every fixture member byte from the synthetic snapshot", () => {
    const artifacts = buildOperatorAnswerExchangeArtifacts(snapshot, umeSchemaBytes)
    expect(artifacts.map(({ name }) => name)).toEqual(artifactNames)
    for (const artifact of artifacts)
      expect(Buffer.from(artifact.bytes)).toEqual(read(artifact.name))
    const closure = validateOperatorAnswerExchangeClosure(artifacts)
    expect(closure.assessment.terminal_status).toBe("partial_operational")
    expect(closure.assessment.controls.controls_matched).toBe(2)
    expect(closure.assessment.cases.map(({ disposition }) => disposition)).toEqual([
      "verifier_binary_true",
      "verifier_binary_false",
      "verifier_unknown",
      "verifier_indeterminate",
      "not_provided",
      "operational_failure",
      "not_started",
    ])
    expect(closure.evidence_result.items.map(({ availability }) => availability)).toEqual([
      "observed",
      "observed",
      "abstained",
      "abstained",
      "missing",
      "error",
      "missing",
    ])
    expect(closure.evidence_result.items.map(({ value }) => value)).toEqual([
      true,
      false,
      null,
      null,
      null,
      null,
      null,
    ])
    expect(closure.evidence_result.population).toEqual({
      unit: "case",
      observed_count: 7,
      planned_count: 7,
    })
    expect(closure.evidence_result.verification).toEqual([])
    expect(closure.evidence_result.items.every(({ origin }) => origin === "source_claim")).toBe(
      true,
    )
    expect(
      closure.evidence_result.items.every(
        ({ permitted_effect }) => permitted_effect === "descriptive",
      ),
    ).toBe(true)
    expect(closure.manifest.files.map(({ path }) => path)).toEqual(artifactNames.slice(0, 4))
    expect(closure.schema_bundle.ume1).toMatchObject({
      project: "eosa",
      url: "https://github.com/ntts9990/eosa",
      commit: "36f6ace6d9cf2c2a278feb0cf56b26fb42c90b6a",
      sha256: "sha256:871b3967641728aae20974368e382fb1b571b1432b873e704ad1aae52e645245",
    })
    const serialized = artifacts.map(({ bytes }) => Buffer.from(bytes).toString("utf8")).join("\n")
    expect(serialized).not.toContain("hmac-sha256:")
    expect(serialized).not.toContain("assistant_output")
    expect(serialized).not.toContain("submission_fingerprint")
  })

  it("refuses altered member bytes, member order, resource pin, and profile-only authority claims", () => {
    const artifacts = buildOperatorAnswerExchangeArtifacts(snapshot, umeSchemaBytes)
    const altered = artifacts.map((entry, index) =>
      index === 0 ? { ...entry, bytes: Buffer.from("{}\n") } : entry,
    )
    expect(() => validateOperatorAnswerExchangeClosure(altered)).toThrow()
    expect(() => validateOperatorAnswerExchangeClosure([...artifacts].reverse())).toThrow()
    expect(() => buildOperatorAnswerExchangeArtifacts(snapshot, Buffer.from("{}\n"))).toThrow()
    // Each schema pinned before a rename differs only in its contract ID.
    for (const pin of FORMER_UME1_PINS) {
      const formerPin = Buffer.from(
        umeSchemaBytes.toString("utf8").replace("urn:eosa:contract:", `urn:${pin.name}:contract:`),
      )
      expect(`sha256:${createHash("sha256").update(formerPin).digest("hex")}`).toBe(pin.sha256)
      expect(() => buildOperatorAnswerExchangeArtifacts(snapshot, formerPin)).toThrow()
      const formerSchema = JSON.parse(read("schema.json").toString("utf8"))
      formerSchema.ume1 = {
        ...formerSchema.ume1,
        project: pin.name,
        url: `https://github.com/ntts9990/${pin.name}`,
        commit: pin.commit,
      }
      expect(OperatorAnswerExchangeSchemaBundleSchema.safeParse(formerSchema).success).toBe(false)
    }
    const result = JSON.parse(read("evidence-result.json").toString("utf8"))
    expect(
      OperatorAnswerExchangeUme1ResultSchema.safeParse({
        ...result,
        items: result.items.map((item: object, index: number) =>
          index === 1 ? { ...item, coordinate: { kind: "case", index: 0 } } : item,
        ),
      }).success,
    ).toBe(false)
    expect(
      OperatorAnswerExchangeUme1ResultSchema.safeParse({
        ...result,
        items: result.items.map((item: object, index: number) =>
          index === 0 ? { ...item, permitted_effect: "advisory" } : item,
        ),
      }).success,
    ).toBe(false)
    expect(
      OperatorAnswerExchangeUme1ResultSchema.safeParse({ ...result, verification: [{}] }).success,
    ).toBe(false)
    const manifest = JSON.parse(read("manifest.json").toString("utf8"))
    expect(
      OperatorAnswerExchangeManifestSchema.safeParse({
        ...manifest,
        files: manifest.files.slice(1),
      }).success,
    ).toBe(false)
  })

  it("retains the historical operator-answer reason policy and refuses raw answer, fingerprint, or invalid status combinations", () => {
    const assessment = JSON.parse(read("assessment.json").toString("utf8"))
    expect(
      OperatorAnswerExchangeAssessmentSchema.safeParse({
        ...assessment,
        cases: assessment.cases.map((row: object, index: number) =>
          index === 1 ? { ...row, reason_code: "verifier_unknown" } : row,
        ),
      }).success,
    ).toBe(false)
    expect(
      OperatorAnswerExchangeAssessmentSchema.safeParse({
        ...assessment,
        cases: assessment.cases.map((row: object, index: number) =>
          index === 0 ? { ...row, assistant_output: "PRIVATE_ANSWER_CANARY" } : row,
        ),
      }).success,
    ).toBe(false)
    expect(
      OperatorAnswerExchangeAssessmentSchema.safeParse({
        ...assessment,
        cases: assessment.cases.map((row: object, index: number) =>
          index === 0 ? { ...row, submission_fingerprint: "hmac-sha256:private" } : row,
        ),
      }).success,
    ).toBe(false)
    const complete = completeView()
    expect(() =>
      buildOperatorAnswerExchangeArtifacts({ ...snapshot, public_view: complete }, umeSchemaBytes),
    ).not.toThrow()
    const blocked = publicViewWith({
      terminal_status: "blocked_controls",
      controls: {
        controls_planned: 2,
        controls_matched: 1,
        controls_mismatched: 1,
        controls_operational: 0,
        controls_unstarted: 0,
      },
      cases: snapshot.public_view.cases.map((row: { disposition: string }) =>
        row.disposition === "not_provided"
          ? row
          : {
              ...row,
              disposition: "not_started",
              reason_code: "not_started_after_control_mismatch",
            },
      ),
      counts: {
        ...snapshot.public_view.counts,
        binary_true: 0,
        binary_false: 0,
        unknown: 0,
        indeterminate: 0,
        operational_failure: 0,
        not_started: 6,
      },
    })
    expect(() =>
      buildOperatorAnswerExchangeArtifacts({ ...snapshot, public_view: blocked }, umeSchemaBytes),
    ).not.toThrow()
    const invalidControls = {
      ...complete,
      controls: {
        controls_planned: 2,
        controls_matched: 1,
        controls_mismatched: 1,
        controls_operational: 0,
        controls_unstarted: 0,
      },
    }
    expect(() =>
      buildOperatorAnswerExchangeArtifacts(
        { ...snapshot, public_view: invalidControls },
        umeSchemaBytes,
      ),
    ).toThrow()
    const invalidPartial = {
      ...complete,
      terminal_status: "partial_operational",
    }
    expect(() =>
      buildOperatorAnswerExchangeArtifacts(
        { ...snapshot, public_view: invalidPartial },
        umeSchemaBytes,
      ),
    ).toThrow()
    const activity = publicViewWith({
      view_state: "activity_unknown",
      terminal_status: null,
      cases: [],
      counts: {
        ...snapshot.public_view.counts,
        count_scope: "authenticated_prefix",
        binary_true: 0,
        binary_false: 0,
        unknown: 0,
        indeterminate: 0,
        operational_failure: 0,
        not_started: 0,
      },
    })
    expect(() =>
      buildOperatorAnswerExchangeArtifacts({ ...snapshot, public_view: activity }, umeSchemaBytes),
    ).toThrow()
    expect(() =>
      buildOperatorAnswerExchangeArtifacts(
        { ...snapshot, approved_subject_ids: [...snapshot.approved_subject_ids].reverse() },
        umeSchemaBytes,
      ),
    ).toThrow()
  })

  it("rejects terminal summaries and subject sequences that a historical operator-answer assessment cannot produce", () => {
    const assessment = JSON.parse(read("assessment.json").toString("utf8"))
    const invalidBlocked = {
      ...assessment,
      terminal_status: "blocked_controls",
      controls: {
        controls_planned: 2,
        controls_matched: 1,
        controls_mismatched: 0,
        controls_operational: 0,
        controls_unstarted: 1,
      },
      cases: assessment.cases.map((row: object & { disposition: string }) =>
        row.disposition === "not_provided"
          ? row
          : {
              ...row,
              disposition: "not_started",
              reason_code: "not_started_after_control_mismatch",
            },
      ),
      counts: {
        ...assessment.counts,
        binary_true: 0,
        binary_false: 0,
        unknown: 0,
        indeterminate: 0,
        operational_failure: 0,
        not_started: 6,
      },
    }
    expect(OperatorAnswerExchangeAssessmentSchema.safeParse(invalidBlocked).success).toBe(false)
    const outOfOrder = {
      ...assessment,
      cases: assessment.cases.map((row: object, index: number) =>
        index === 5 ? assessment.cases[6] : index === 6 ? assessment.cases[5] : row,
      ),
    }
    expect(OperatorAnswerExchangeAssessmentSchema.safeParse(outOfOrder).success).toBe(false)
    const twoFailures = {
      ...assessment,
      cases: assessment.cases.map((row: object, index: number) =>
        index === 6
          ? { ...row, disposition: "operational_failure", reason_code: "native_unavailable" }
          : row,
      ),
      counts: { ...assessment.counts, operational_failure: 2, not_started: 0 },
    }
    expect(OperatorAnswerExchangeAssessmentSchema.safeParse(twoFailures).success).toBe(false)
    expect(
      OperatorAnswerExchangeAssessmentSchema.safeParse({
        ...assessment,
        controls: {
          controls_planned: 2,
          controls_matched: 0,
          controls_mismatched: 0,
          controls_operational: 2,
          controls_unstarted: 0,
        },
      }).success,
    ).toBe(false)
  })

  it("keeps validated bytes private, rejects oversized members, and checks self-consistent mapping", () => {
    const artifacts = buildOperatorAnswerExchangeArtifacts(snapshot, umeSchemaBytes)
    const original = artifacts[0].bytes[0]
    const exposed = artifacts[0].bytes
    exposed[0] = 0
    expect(artifacts[0].bytes[0]).toBe(original)
    expect(validateOperatorAnswerExchangeClosure(artifacts).assessment.cases).toHaveLength(7)
    for (const index of [0, 1, 2, 3, 4]) {
      const oversized = artifacts.map((item, current) =>
        current === index
          ? { name: item.name, bytes: new Uint8Array(index === 4 ? 65_537 : 1_048_577) }
          : item,
      )
      expect(() => validateOperatorAnswerExchangeClosure(oversized)).toThrow(/size limit/)
    }
    expect(() => buildOperatorAnswerExchangeArtifacts(snapshot, new Uint8Array(1_048_577))).toThrow(
      /size limit/,
    )
    const evidence = JSON.parse(read("evidence-result.json").toString("utf8"))
    evidence.items[1].value = true
    const evidenceBytes = Buffer.from(`${canonicalJson(evidence)}\n`)
    const manifest = JSON.parse(Buffer.from(artifacts[4].bytes).toString("utf8"))
    manifest.files[1].bytes = evidenceBytes.byteLength
    manifest.files[1].sha256 = `sha256:${createHash("sha256").update(evidenceBytes).digest("hex")}`
    const { content_digest: _digest, ...payload } = manifest
    manifest.content_digest = calculateLengthPrefixedSha256([
      "goppi:operator-answer-exchange-manifest:v1",
      canonicalJson(payload),
    ])
    const changed = artifacts.map((item, index) =>
      index === 1
        ? { name: item.name, bytes: evidenceBytes }
        : index === 4
          ? { name: item.name, bytes: Buffer.from(`${canonicalJson(manifest)}\n`) }
          : item,
    )
    expect(() => validateOperatorAnswerExchangeClosure(changed)).toThrow(/mapping mismatch/)
  })
})
