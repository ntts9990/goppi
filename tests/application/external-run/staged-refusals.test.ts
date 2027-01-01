import { access, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"

import {
  readExternalJournal,
  sealExternalRecord,
} from "../../../src/application/offline-assessment/external-run/journal.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import {
  declareAndReview,
  external,
  externalWorkspace,
  goppi,
  IMPORT_ALIAS,
  resultFile,
  writePrivateJson,
} from "./fixture.js"
import {
  attachStaged,
  declareAndReviewStaged,
  fillStage,
  reserveStaged,
  STAGED_ALIAS,
  type StagedSpecFixture,
  stageArgs,
  stagedSlotArgs,
  stagedSpec,
  useOperatorVerifier,
} from "./staged-fixture.js"

const workspace = externalWorkspace()
afterEach(workspace.cleanup)
const refused = (failure_code: string, exit = 3) => ({ exit, data: { failure_code } })
async function project(change: (spec: StagedSpecFixture) => void = () => {}) {
  const root = await workspace.temporary("goppi-external-staged-")
  const spec = stagedSpec()
  change(spec)
  await declareAndReviewStaged(root, spec)
  return root
}
async function reserved(change?: (spec: StagedSpecFixture) => void) {
  const root = await project(change)
  return { root, nonce: await reserveStaged(root, "same_batch", "explore-a", "baseline") }
}
const attachFirst = (root: string, value: unknown) =>
  attachStaged(root, "same_batch", "explore-a", "baseline", value)

describe("external staged refusals", { timeout: 60_000 }, () => {
  it.each([
    ["an arm value cut short", { revision: "release" }, "EXTERNAL_CONDITION_MISMATCH"],
    ["an issued token", { log: `ghp_${"A1b2".repeat(9)}` }, "EXTERNAL_SECRET_DETECTED"],
    ["an ungradable answer", { answer: "\ud800" }, "EXTERNAL_ANSWER_INVALID"],
    [
      "a fixed condition too long to export",
      { inspection_method: "x".repeat(1_025) },
      "EXTERNAL_CONDITION_INVALID",
    ],
  ])("applies the attachment rule to %s", async (_name, change, code) => {
    const { root, nonce } = await reserved((spec) => {
      spec.arms = {
        baseline: { kind: "opaque_label", value: "release-1" },
        candidate: { kind: "opaque_label", value: "release-2" },
      }
    })
    const value = resultFile(nonce, "baseline", { revision: "release-1", ...change })
    const result = await attachFirst(root, value)
    expect(result).toMatchObject(refused(code))
    expect(result.data.remediation).toMatch(/goppi external staged-attach/u)
  })

  it.each(["", " ", "1e0", "0x0", "00", "-0", "0.0"])(
    "refuses the repeat %j and reserves nothing",
    async (repeat) => {
      const root = await project()
      const slot = [...stagedSlotArgs("same_batch", "explore-a", "baseline").slice(0, -1), repeat]
      expect((await external(root, "staged-reserve", ...slot)).exit).not.toBe(0)
      const shown = await external(root, "staged-show", "--import", STAGED_ALIAS, "--include-slots")
      expect(shown.data.slots).toEqual([])
    },
  )

  it("refuses a repeated key in the staged spec and in its review", async () => {
    const root = await project()
    const spec = JSON.stringify({ ...stagedSpec(), import_alias: "repeated-key" })
    await writeFile(
      join(root, "repeated.json"),
      spec.replace("{", '{"import_alias":"first-value",'),
      { mode: 0o600 },
    )
    expect(await external(root, "staged-declare", "--spec", "repeated.json")).toMatchObject(
      refused("EXTERNAL_SPEC_INVALID"),
    )
    const review = await readFile(join(root, "review.json"), "utf8")
    await writeFile(
      join(root, "repeated.json"),
      review.replace("{", '{"reviewer_id":"first-value",'),
      { mode: 0o600 },
    )
    expect(
      await external(
        root,
        "staged-review",
        "--import",
        STAGED_ALIAS,
        "--declaration",
        "repeated.json",
      ),
    ).toMatchObject(refused("EXTERNAL_REVIEW_INVALID"))
  })

  it("keeps a full-size attachment readable", async () => {
    const { root, nonce } = await reserved()
    const answer = '"'.repeat(500_000)
    expect(await attachFirst(root, resultFile(nonce, "baseline", { answer }))).toMatchObject({
      exit: 0,
    })
    expect((await external(root, "staged-show", "--import", STAGED_ALIAS)).exit).toBe(0)
  })

  it("refuses a stored answer that its own stored file does not give", async () => {
    const { root, nonce } = await reserved()
    await attachFirst(root, resultFile(nonce, "baseline"))
    const journal = await readExternalJournal(root, STAGED_ALIAS)
    const attached = journal.events.at(-1)
    if (attached?.kind !== "attach") throw new Error("fixture attachment missing")
    const changed = { ...attached, value: { ...attached.value, answer: "explore-a" } }
    await writeFile(
      join(root, `.goppi/external/${STAGED_ALIAS}/events/000003.json`),
      `${canonicalJson(sealExternalRecord(changed, journal.key))}\n`,
    )
    expect(await external(root, "staged-show", "--import", STAGED_ALIAS)).toMatchObject(
      refused("EXTERNAL_JOURNAL_INVALID"),
    )
  })

  it("names an import of the other shape", async () => {
    const root = await workspace.project()
    await declareAndReview(root)
    const wrongShape = await external(root, "staged-show", "--import", IMPORT_ALIAS)
    expect(wrongShape).toMatchObject(refused("EXTERNAL_DECLARATION_INVALID"))
    // The named next step must itself work for this import.
    expect(wrongShape.data.remediation).toContain("Run goppi external show --import")
    expect((await external(root, "show", "--import", IMPORT_ALIAS)).exit).toBe(0)
    await writePrivateJson(join(root, "staged.json"), {
      ...stagedSpec(),
      import_alias: IMPORT_ALIAS,
    })
    expect(await external(root, "staged-declare", "--spec", "staged.json")).toMatchObject(
      refused("EXTERNAL_IMPORT_EXISTS_DIFFERENT"),
    )
  })

  it("shows a staged import and its slots through the same show command", async () => {
    const { root } = await reserved()
    const shown = await external(root, "show", "--import", STAGED_ALIAS, "--include-slots")
    expect(shown).toMatchObject({
      exit: 0,
      data: {
        schema: "goppi.external_staged_state.v1",
        slots: [{ kind: "reserve", slot: { stage: "same_batch", case_id: "explore-a" } }],
      },
    })
    expect(
      (await external(root, "staged-show", "--import", STAGED_ALIAS, "--include-slots")).data,
    ).toEqual(shown.data)
    expect(
      (await external(root, "staged-show", "--import", STAGED_ALIAS)).data.slots,
    ).toBeUndefined()
  })

  it("counts attached slots that the verifier could not judge", async () => {
    const root = await project((spec) => {
      useOperatorVerifier(spec)
      for (const item of spec.plan.stages[0]?.cases ?? []) item.control_fail = item.control_pass
    })
    const nonce = await reserveStaged(root, "same_batch", "explore-a", "baseline")
    await attachFirst(root, resultFile(nonce, "baseline"))
    expect(
      (await external(root, "staged-grade", ...stageArgs("same_batch"), "--close-unattached")).data,
    ).toMatchObject({ observed_slots: 0, verifier_missing_slots: 1, missing_slots: 5 })
  })

  it("names why a staged export did not run and writes no salt", async () => {
    const root = await project()
    const parent = await workspace.temporary("goppi-external-output-")
    const salt = join(parent, "salt")
    const run = (alias: string, output: string, saltOutput = salt) =>
      external(
        root,
        "staged-export",
        "--import",
        alias,
        "--output",
        output,
        "--assignment-salt-output",
        saltOutput,
      )
    const output = join(parent, "exchange")
    const incomplete = await run(STAGED_ALIAS, output)
    expect(incomplete).toMatchObject(refused("EXTERNAL_EXPORT_INCOMPLETE", 2))
    expect(incomplete.data.remediation).toContain("goppi external staged-gate")
    expect(await run("never-declared", output)).toMatchObject(refused("EXTERNAL_IMPORT_NOT_FOUND"))
    await external(root, "staged-grade", ...stageArgs("same_batch"), "--close-unattached")
    await external(root, "staged-gate", ...stageArgs("same_batch"))
    for (const [exchange, saltOutput] of [
      [join(root, "exchange"), salt],
      [output, output],
      [output, join(root, "salt")],
    ] as const)
      expect(await run(STAGED_ALIAS, exchange, saltOutput)).toMatchObject(
        refused("EXTERNAL_OUTPUT_INVALID"),
      )
    await expect(access(salt)).rejects.toMatchObject({ code: "ENOENT" })
    expect((await run(STAGED_ALIAS, output)).exit).toBe(0)
  })

  it("shows people the value each next staged step needs", async () => {
    const root = await project()
    const human = async (...args: string[]) =>
      (await goppi(root, ["external", ...args], "--human")).stdout
    expect(await human("list")).toContain(STAGED_ALIAS)
    const slot = stagedSlotArgs("same_batch", "explore-a", "baseline")
    const reservation = await human("staged-reserve", ...slot)
    expect(reservation).toMatch(/gx1_[a-f0-9]{64}/u)
    expect(reservation).toContain("same_batch, explore-a, baseline, repeat 0")
    expect(await human("staged-declare", "--spec", "spec.json")).toContain(
      "goppi external staged-review",
    )
    expect(
      await human("staged-review", "--import", STAGED_ALIAS, "--declaration", "review.json"),
    ).toContain("goppi external staged-reserve")
    expect(await human("staged-gate", ...stageArgs("same_batch"))).toContain(
      "EXTERNAL_STAGE_INCOMPLETE",
    )
    expect(await human("staged-grade", ...stageArgs("same_batch"), "--close-unattached")).toContain(
      "goppi external staged-gate",
    )
    const gate = await human("staged-gate", ...stageArgs("same_batch"))
    expect(gate).toContain("Stage same_batch: indeterminate")
    expect(gate).toContain("earlier_stage_indeterminate")
    expect(gate).toContain("goppi external staged-export")
  })

  it("opens the next stage only in the human view of a screened gate", async () => {
    const root = await project()
    await fillStage(root, "same_batch", "explore")
    const gate = await goppi(
      root,
      ["external", "staged-gate", ...stageArgs("same_batch")],
      "--human",
    )
    expect(gate.stdout).toContain("Stage same_batch: screened")
    expect(gate.stdout).toContain("goppi external staged-reserve for stage held_in")
  })
})
