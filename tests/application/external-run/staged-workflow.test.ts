import { readFile, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  readExternalJournal,
  sealExternalRecord,
} from "../../../src/application/offline-assessment/external-run/journal.js"
import { readExternalSummary } from "../../../src/application/offline-assessment/external-run/read-summary.js"
import { verifyExternalStagedExchange } from "../../../src/application/offline-assessment/external-run/staged-exchange-verify.js"
import { runCli } from "../../../src/cli/run.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import { external, externalWorkspace } from "./fixture.js"
import {
  declareAndReviewStaged,
  fillStage,
  recloseStaged,
  stagedSpec,
  useOperatorVerifier,
} from "./staged-fixture.js"

const workspace = externalWorkspace()
afterEach(workspace.cleanup)
const cli = (root: string, args: string[]) => external(root, ...args)
async function setup(independent = true, operatorVerifierMode = false) {
  const root = await workspace.temporary("goppi-external-staged-")
  const spec = stagedSpec(independent)
  if (operatorVerifierMode) useOperatorVerifier(spec)
  await declareAndReviewStaged(root, spec)
  return root
}

describe("external staged gate", { timeout: 180_000 }, () => {
  it("requires a fresh nonce and retry reason for a later reservation", async () => {
    const root = await setup()
    const slot = [
      "--import",
      "water-staged",
      "--stage",
      "same_batch",
      "--case",
      "explore-a",
      "--arm",
      "baseline",
      "--repeat",
      "0",
    ]
    expect(
      (await cli(root, ["staged-reserve", ...slot, "--retry-reason", "runner_crashed"])).exit,
    ).toBe(3)
    const first = await cli(root, ["staged-reserve", ...slot])
    expect(first.exit).toBe(0)
    expect((await cli(root, ["staged-reserve", ...slot])).exit).toBe(3)
    const second = await cli(root, ["staged-reserve", ...slot, "--retry-reason", "runner_crashed"])
    expect(second).toMatchObject({ exit: 0, data: { reservation_count: 2 } })
    expect(
      (await cli(root, ["staged-reserve", ...slot, "--retry-reason", "runner_crashed"])).exit,
    ).toBe(3)
    const file = join(root, "retry.json")
    const attach = () =>
      cli(root, [
        "staged-attach",
        ...slot,
        "--external-run-id",
        "retry-1",
        "--file",
        `result=${file}`,
      ])
    await writeFile(
      file,
      JSON.stringify({
        nonce: first.data.nonce,
        revision: "aaaaaaaa",
        inspection_method: "visual",
        answer: "wrong",
      }),
      { mode: 0o600 },
    )
    expect((await attach()).exit).toBe(3)
    await writeFile(
      file,
      JSON.stringify({
        nonce: second.data.nonce,
        revision: "aaaaaaaa",
        inspection_method: "visual",
        answer: "wrong",
      }),
      { mode: 0o600 },
    )
    expect((await attach()).exit).toBe(0)
  })

  it("exports blocked stages and rejects a reclosed signal claim", async () => {
    const root = await setup(false)
    await fillStage(root, "same_batch", "explore")
    expect(
      (await cli(root, ["staged-gate", "--import", "water-staged", "--stage", "same_batch"])).data
        .classification,
    ).toBe("indeterminate")
    const parent = await workspace.temporary("goppi-external-staged-blocked-")
    const output = join(parent, "exchange")
    expect(
      (
        await cli(root, [
          "staged-export",
          "--import",
          "water-staged",
          "--output",
          output,
          "--assignment-salt-output",
          join(parent, "salt"),
        ])
      ).exit,
    ).toBe(0)
    const verified = await verifyExternalStagedExchange(output)
    expect(verified).toMatchObject({
      row_count: 6,
      stages: [
        { stage: "same_batch", classification: "indeterminate" },
        {
          stage: "held_in",
          execution_status: "not_run",
          not_run_reason: "earlier_stage_indeterminate",
        },
        {
          stage: "held_out",
          execution_status: "not_run",
          not_run_reason: "earlier_stage_indeterminate",
        },
      ],
    })
    const forge = async (change: Parameters<typeof recloseStaged>[1], undo: typeof change) => {
      await recloseStaged(output, change)
      await expect(verifyExternalStagedExchange(output)).rejects.toMatchObject({
        code: "EXTERNAL_STAGED_EXCHANGE_INVALID",
      })
      await recloseStaged(output, undo)
      expect((await verifyExternalStagedExchange(output)).verified).toBe(true)
    }
    await forge(
      (document) => {
        document.stages[0].rows[0].case_id = "forged-case"
      },
      (document) => {
        document.stages[0].rows[0].case_id = "explore-a"
      },
    )
    await forge(
      (document) => {
        document.stages[1].case_ids[1] = "validate-a"
      },
      (document) => {
        document.stages[1].case_ids[1] = "validate-b"
      },
    )
    await forge(
      (document) => {
        Object.assign(document.stages[0].evidence.signals[2], { read: "pass", score: 1 })
      },
      (document) => {
        Object.assign(document.stages[0].evidence.signals[2], { read: "not_measured", score: 0 })
      },
    )
  })

  it("requires each previous screened gate and never confirms from external held-out records", async () => {
    const root = await setup()
    expect(
      (
        await cli(root, [
          "staged-reserve",
          "--import",
          "water-staged",
          "--stage",
          "held_in",
          "--case",
          "validate-a",
          "--arm",
          "baseline",
          "--repeat",
          "0",
        ])
      ).exit,
    ).toBe(2)
    await fillStage(root, "same_batch", "explore")
    expect(
      (
        await cli(root, [
          "staged-reserve",
          "--import",
          "water-staged",
          "--stage",
          "held_out",
          "--case",
          "confirm-a",
          "--arm",
          "baseline",
          "--repeat",
          "0",
        ])
      ).exit,
    ).toBe(2)
    expect(
      (await cli(root, ["staged-gate", "--import", "water-staged", "--stage", "same_batch"])).data,
    ).toMatchObject({ classification: "screened", confirmed: false })
    await fillStage(root, "held_in", "validate")
    expect(
      (await cli(root, ["staged-gate", "--import", "water-staged", "--stage", "held_in"])).data
        .classification,
    ).toBe("screened")
    await fillStage(root, "held_out", "confirm")
    expect(
      (await cli(root, ["staged-gate", "--import", "water-staged", "--stage", "held_out"])).data,
    ).toMatchObject({
      classification: "indeterminate",
      confirmed: false,
      execution_observed_by_goppi: false,
    })
    const shown = await cli(root, ["staged-show", "--import", "water-staged"])
    expect(
      shown.data.stages.map((item: { classification: string }) => item.classification),
    ).toEqual(["screened", "screened", "indeterminate"])
    expect(await readExternalSummary(root, "water-staged")).toMatchObject({
      shape: "staged",
      planned_slots: 18,
      execution_observed_by_goppi: false,
    })
    let human = ""
    expect(
      await runCli(["external", "staged-show", "--import", "water-staged", "--human"], {
        cwd: root,
        env: {},
        platform: process.platform,
        nodeVersion: process.version,
        stdout: (value) => {
          human += value
        },
        stderr: () => {},
      }),
    ).toBe(0)
    expect(human).toContain("held_out: gated; classification indeterminate")
    const parent = await workspace.temporary("goppi-external-staged-export-")
    const output = join(parent, "exchange")
    const saltOutput = join(parent, "salt")
    const exported = await cli(root, [
      "staged-export",
      "--import",
      "water-staged",
      "--output",
      output,
      "--assignment-salt-output",
      saltOutput,
    ])
    expect(exported).toMatchObject({
      exit: 0,
      data: { row_count: 18, assignment_salt: "written_outside_exchange" },
    })
    const salt = JSON.parse(await readFile(join(saltOutput, "assignment-salt.json"), "utf8"))
    expect(salt.assignment_commitment).toBe(exported.data.assignment_commitment)
    let verifiedText = ""
    expect(
      await runCli(["run", "verify-paired", "--input", output, "--json"], {
        cwd: root,
        env: {},
        platform: process.platform,
        nodeVersion: process.version,
        stdout: (value) => {
          verifiedText += value
        },
        stderr: () => {},
      }),
    ).toBe(0)
    const verified = JSON.parse(verifiedText).data
    expect(verified).toMatchObject({
      verified: true,
      format_scope: "external_declared_staged_run",
      row_count: 18,
      unsupported_units: 18,
      stages: [
        { stage: "same_batch", classification: "screened" },
        { stage: "held_in", classification: "screened" },
        { stage: "held_out", classification: "indeterminate" },
      ],
      claims: { confirmed: false, execution_observed_by_goppi: false },
    })
    await writeFile(
      join(output, "schema.json"),
      await readFile(join(process.cwd(), "tests/fixtures/external-paired-v1/paired/schema.json")),
    )
    await expect(verifyExternalStagedExchange(output)).rejects.toMatchObject({
      code: "EXTERNAL_STAGED_EXCHANGE_INVALID",
    })
  })

  it("blocks the next reservation when independent units were not asserted", async () => {
    const root = await setup(false)
    await fillStage(root, "same_batch", "explore")
    const gate = await cli(root, [
      "staged-gate",
      "--import",
      "water-staged",
      "--stage",
      "same_batch",
    ])
    expect(gate.data).toMatchObject({
      classification: "indeterminate",
      not_run_reason: "earlier_stage_indeterminate",
    })
    expect(
      (
        await cli(root, [
          "staged-reserve",
          "--import",
          "water-staged",
          "--stage",
          "held_in",
          "--case",
          "validate-a",
          "--arm",
          "baseline",
          "--repeat",
          "0",
        ])
      ).exit,
    ).toBe(2)
  })

  it("rejects both arms sharing a wrong fixed condition before the next stage", async () => {
    const root = await setup()
    await fillStage(root, "same_batch", "explore", "remote-sensor")
    const gate = await cli(root, [
      "staged-gate",
      "--import",
      "water-staged",
      "--stage",
      "same_batch",
    ])
    expect(gate.data).toMatchObject({
      classification: "rejected",
      not_run_reason: "earlier_stage_rejected",
    })
    expect(
      (
        await cli(root, [
          "staged-reserve",
          "--import",
          "water-staged",
          "--stage",
          "held_in",
          "--case",
          "validate-a",
          "--arm",
          "baseline",
          "--repeat",
          "0",
        ])
      ).exit,
    ).toBe(2)
  })

  it("keeps unjudged controls and effect not measured and refuses supplied evidence", async () => {
    const root = await setup()
    expect(
      (
        await cli(root, [
          "staged-grade",
          "--import",
          "water-staged",
          "--stage",
          "same_batch",
          "--close-unattached",
        ])
      ).data.state,
    ).toBe("closed")
    expect(
      (
        await cli(root, [
          "staged-gate",
          "--import",
          "water-staged",
          "--stage",
          "same_batch",
          "--evidence",
          "forged.json",
        ])
      ).exit,
    ).toBe(3)
    const gate = await cli(root, [
      "staged-gate",
      "--import",
      "water-staged",
      "--stage",
      "same_batch",
    ])
    expect(gate.data.classification).toBe("indeterminate")
    const journal = await readExternalJournal(root, "water-staged", 2000)
    const evidence = journal.events.find((event) => event.kind === "evidence")
    expect(evidence?.value["signals"]).toMatchObject([
      { claim_id: "external_conditions", read: "not_measured" },
      { claim_id: "external_controls", read: "not_measured" },
      { claim_id: "external_paired_effect", read: "not_measured" },
    ])
    expect(
      (
        await cli(root, [
          "staged-reserve",
          "--import",
          "water-staged",
          "--stage",
          "held_in",
          "--case",
          "validate-a",
          "--arm",
          "baseline",
          "--repeat",
          "0",
        ])
      ).exit,
    ).toBe(2)
  })

  it("does not screen a transcribed operator judgment even when controls pass", async () => {
    const root = await setup(true, true)
    await fillStage(root, "same_batch", "explore")
    const gate = await cli(root, [
      "staged-gate",
      "--import",
      "water-staged",
      "--stage",
      "same_batch",
    ])
    expect(gate.data).toMatchObject({
      classification: "indeterminate",
      not_run_reason: "earlier_stage_indeterminate",
    })
    const journal = await readExternalJournal(root, "water-staged", 2000)
    const evidence = journal.events.find((event) => event.kind === "evidence")
    expect(evidence?.value).toMatchObject({
      verifier_profile: "operator_json_stdio_v1",
      outcome_origin: "external_judgment_transcribed",
      limitations: expect.arrayContaining(["external_judgment_transcribed"]),
    })
    expect(evidence?.value["signals"]).toMatchObject([
      { claim_id: "external_conditions", read: "pass" },
      { claim_id: "external_controls", read: "pass" },
      { claim_id: "external_paired_effect", read: "not_measured" },
    ])
    expect(
      (
        await cli(root, [
          "staged-reserve",
          "--import",
          "water-staged",
          "--stage",
          "held_in",
          "--case",
          "validate-a",
          "--arm",
          "baseline",
          "--repeat",
          "0",
        ])
      ).exit,
    ).toBe(2)
  })

  it("counts no transcriptions when an operator verifier has no attached rows", async () => {
    const root = await setup(true, true)
    expect(
      (
        await cli(root, [
          "staged-grade",
          "--import",
          "water-staged",
          "--stage",
          "same_batch",
          "--close-unattached",
        ])
      ).data.state,
    ).toBe("closed")
    expect(
      (await cli(root, ["staged-gate", "--import", "water-staged", "--stage", "same_batch"])).data
        .classification,
    ).toBe("indeterminate")
    const journal = await readExternalJournal(root, "water-staged", 2000)
    const evidence = journal.events.find((event) => event.kind === "evidence")?.value
    expect(evidence?.["origin_counts"]).toEqual({
      transcribed: 0,
      recomputed: 0,
      not_evaluated: 6,
      transcription_coverage: "none",
    })
    expect(evidence?.["limitations"]).not.toContain("external_judgment_transcribed")
  })

  it("rejects a locally re-signed signal change after a screened decision", async () => {
    const root = await setup()
    await fillStage(root, "same_batch", "explore")
    expect(
      (await cli(root, ["staged-gate", "--import", "water-staged", "--stage", "same_batch"])).data
        .classification,
    ).toBe("screened")
    const journal = await readExternalJournal(root, "water-staged", 2000)
    const evidence = journal.events.find((event) => event.kind === "evidence")
    const gate = journal.events.find((event) => event.kind === "gate")
    if (!evidence || !gate) throw new Error("synthetic journal incomplete")
    const forged = structuredClone(evidence)
    const signals = forged.value["signals"]
    if (!Array.isArray(signals) || typeof signals[0] !== "object" || signals[0] === null)
      throw new Error("synthetic signals missing")
    signals[0].read = "fail"
    const evidenceRecord = sealExternalRecord(forged, journal.key)
    const path = (sequence: number) =>
      join(
        root,
        ".goppi",
        "external",
        "water-staged",
        "events",
        `${String(sequence).padStart(6, "0")}.json`,
      )
    await writeFile(path(evidence.sequence), `${canonicalJson(evidenceRecord)}\n`)
    const gateRecord = sealExternalRecord(
      { ...gate, previous_digest: evidenceRecord.content_digest },
      journal.key,
    )
    await writeFile(path(gate.sequence), `${canonicalJson(gateRecord)}\n`)
    const shown = await cli(root, ["staged-show", "--import", "water-staged"])
    expect(shown).toMatchObject({
      exit: 3,
      data: { failure_code: "EXTERNAL_STAGE_EVIDENCE_INVALID" },
    })
  })

  it("rejects a different stage's evidence even when its journal links are re-signed", async () => {
    const root = await setup()
    await fillStage(root, "same_batch", "explore")
    expect(
      (await cli(root, ["staged-gate", "--import", "water-staged", "--stage", "same_batch"])).data
        .classification,
    ).toBe("screened")
    await fillStage(root, "held_in", "validate")
    expect(
      (await cli(root, ["staged-gate", "--import", "water-staged", "--stage", "held_in"])).data
        .classification,
    ).toBe("screened")
    const journal = await readExternalJournal(root, "water-staged", 2000)
    const source = journal.events.find(
      (event) => event.kind === "evidence" && event.value["stage"] === "same_batch",
    )
    const target = journal.events.find(
      (event) => event.kind === "evidence" && event.value["stage"] === "held_in",
    )
    const gate = journal.events.find(
      (event) => event.kind === "gate" && event.value["stage"] === "held_in",
    )
    if (!source || !target || !gate) throw new Error("synthetic journal incomplete")
    const forged = { ...target, value: { ...source.value, stage: "held_in" } }
    const evidenceRecord = sealExternalRecord(forged, journal.key)
    const path = (sequence: number) =>
      join(
        root,
        ".goppi",
        "external",
        "water-staged",
        "events",
        `${String(sequence).padStart(6, "0")}.json`,
      )
    await writeFile(path(target.sequence), `${canonicalJson(evidenceRecord)}\n`)
    await writeFile(
      path(gate.sequence),
      `${canonicalJson(sealExternalRecord({ ...gate, previous_digest: evidenceRecord.content_digest }, journal.key))}\n`,
    )
    expect((await cli(root, ["staged-show", "--import", "water-staged"])).data).toMatchObject({
      failure_code: "EXTERNAL_STAGE_EVIDENCE_INVALID",
    })
  })

  it("rejects a missing evidence event before using a stored gate decision", async () => {
    const root = await setup()
    await fillStage(root, "same_batch", "explore")
    expect(
      (await cli(root, ["staged-gate", "--import", "water-staged", "--stage", "same_batch"])).data
        .classification,
    ).toBe("screened")
    const journal = await readExternalJournal(root, "water-staged", 2000)
    const evidence = journal.events.find((event) => event.kind === "evidence")
    if (!evidence) throw new Error("synthetic evidence missing")
    await unlink(
      join(
        root,
        ".goppi",
        "external",
        "water-staged",
        "events",
        `${String(evidence.sequence).padStart(6, "0")}.json`,
      ),
    )
    expect(
      (
        await cli(root, [
          "staged-reserve",
          "--import",
          "water-staged",
          "--stage",
          "held_in",
          "--case",
          "validate-a",
          "--arm",
          "baseline",
          "--repeat",
          "0",
        ])
      ).data,
    ).toMatchObject({ failure_code: "EXTERNAL_JOURNAL_INVALID" })
  })
})
