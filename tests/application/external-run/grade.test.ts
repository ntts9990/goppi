import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"

import {
  type Arm,
  attach,
  declareAndReview,
  type ExternalSpecFixture,
  equalityVerifier,
  external,
  externalWorkspace,
  IMPORT_ALIAS,
  reserve,
  resultFile,
  slotArgs,
} from "./fixture.js"

const workspace = externalWorkspace()
afterEach(workspace.cleanup)
const grade = (root: string, ...args: string[]) =>
  external(root, "grade", "--import", IMPORT_ALIAS, ...args)

async function attachAnswer(root: string, caseId: string, arm: Arm, answer: string) {
  const nonce = await reserve(root, caseId, arm)
  const result = await attach(root, caseId, arm, resultFile(nonce, arm, { answer }))
  expect(result.exit).toBe(0)
}

/** A reviewed import whose verifier records the kind of each slot it judges. */
async function recordingImport(change: (item: ExternalSpecFixture["cases"][number]) => void) {
  const log = join(await workspace.temporary("goppi-external-calls-"), "calls")
  const root = await workspace.project((spec) => {
    for (const item of spec.cases) {
      item.verifier_source = equalityVerifier.replace(
        "process.stdout.write(",
        `fs.appendFileSync(${JSON.stringify(log)},r.slot_kind+"\\n");process.stdout.write(`,
      )
      change(item)
    }
  })
  await declareAndReview(root)
  return {
    root,
    calls: async (kind: "control" | "subject") =>
      (await readFile(log, "utf8")).split("\n").filter((line) => line === kind).length,
  }
}

describe("external grading", () => {
  it("never judges an answer after a control misses its expected verdict", async () => {
    const { root, calls } = await recordingImport((item) => {
      item.control_fail = item.private_material
    })
    await attachAnswer(root, "pipe-a", "baseline", "wrong")
    await attachAnswer(root, "pipe-a", "candidate", "pipe-a")
    expect(await grade(root, "--close-unattached")).toMatchObject({
      exit: 0,
      data: { state: "closed", observed_slots: 0, verifier_missing_slots: 2, missing_slots: 2 },
    })
    expect(await calls("control")).toBeGreaterThan(0)
    expect(await calls("subject")).toBe(0)
  })

  it("stops at an unattached slot and judges each attached answer once", async () => {
    const { root, calls } = await recordingImport(() => {})
    await attachAnswer(root, "pipe-a", "baseline", "wrong")
    await attachAnswer(root, "pipe-a", "candidate", "pipe-a")
    expect(await grade(root)).toMatchObject({
      exit: 2,
      data: { state: "incomplete", missing_slots: 2 },
    })
    expect(await calls("subject")).toBe(2)
    await attachAnswer(root, "pipe-b", "baseline", "wrong")
    await attachAnswer(root, "pipe-b", "candidate", "pipe-b")
    const closed = await grade(root)
    expect(closed).toMatchObject({
      exit: 0,
      data: { state: "closed", observed_slots: 4, verifier_missing_slots: 0, missing_slots: 0 },
    })
    expect(await grade(root)).toMatchObject({ exit: 0, data: closed.data })
    expect(await calls("subject")).toBe(4)
  })

  it.each([
    ["an unknown verdict", '{kind:"unknown",reason:"synthetic"}'],
    ["an indeterminate verdict", '{kind:"indeterminate",reason:"synthetic"}'],
    ["a verifier crash", "(()=>{throw new Error('synthetic')})()"],
  ])("stores %s as a missing verdict, never as a failure", async (_name, outcome) => {
    const root = await workspace.project((spec) => {
      for (const item of spec.cases)
        item.verifier_source = equalityVerifier.replace(
          "outcome:{",
          `outcome:r.slot_kind==="subject"?${outcome}:{`,
        )
    })
    await declareAndReview(root)
    await attachAnswer(root, "pipe-a", "baseline", "pipe-a")
    expect(await grade(root, "--close-unattached")).toMatchObject({
      exit: 0,
      data: { observed_slots: 0, verifier_missing_slots: 1, missing_slots: 3 },
    })
  })

  it("grades answers and arms that the declared pointers find in arrays", async () => {
    const root = await workspace.project((spec) => {
      spec.policy.nonce_pointer = "/runs/0/nonce"
      spec.policy.treatment_pointer = "/runs/0/revision"
      spec.policy.invariant_pointer = "/runs/0/methods/1"
      spec.policy.answer_pointer = "/choices/0/message/content"
    })
    await declareAndReview(root)
    const file = async (caseId: string, arm: Arm, answer: string) => {
      const { nonce, revision } = resultFile(await reserve(root, caseId, arm), arm)
      return {
        runs: [{ nonce, revision, methods: ["listening", "visual"] }],
        choices: [{ message: { content: answer } }, { message: { content: "not selected" } }],
      }
    }
    for (const caseId of ["pipe-a", "pipe-b"]) {
      for (const arm of ["baseline", "candidate"] as const)
        expect(
          await attach(
            root,
            caseId,
            arm,
            await file(caseId, arm, arm === "candidate" ? caseId : "wrong"),
          ),
        ).toMatchObject({ exit: 0 })
    }
    expect(await grade(root)).toMatchObject({ exit: 0, data: { observed_slots: 4 } })
    const parent = await workspace.temporary("goppi-external-output-")
    const output = join(parent, "export")
    expect(
      await external(root, "export-common", "--import", IMPORT_ALIAS, "--output", output),
    ).toMatchObject({ exit: 0, data: { condition_findings: [{ mismatch: false }, {}] } })
    const common = JSON.parse(await readFile(join(output, "common-input.json"), "utf8"))
    expect(common.cases).toEqual(
      ["pipe-a", "pipe-b"].map((case_id) => ({
        case_id,
        baseline: { status: "observed", value: 0 },
        candidate: { status: "observed", value: 1 },
      })),
    )
  })

  it("reports a wrong fixed condition while its pair is incomplete and excludes that arm", async () => {
    const root = await workspace.project()
    await declareAndReview(root)
    const finding = async () =>
      (await external(root, "show", "--import", IMPORT_ALIAS)).data.condition_findings[0]
    expect(await finding()).toMatchObject({ mismatch: false, observed: [null, null] })
    const nonce = await reserve(root, "pipe-a", "candidate")
    const wrong = { answer: "pipe-a", inspection_method: "remote-sensor" }
    expect(
      (await attach(root, "pipe-a", "candidate", resultFile(nonce, "candidate", wrong))).exit,
    ).toBe(0)
    expect(await finding()).toMatchObject({ mismatch: true, observed: [null, "remote-sensor"] })
    await attachAnswer(root, "pipe-b", "baseline", "pipe-b")
    expect((await grade(root, "--close-unattached")).exit).toBe(0)
    const parent = await workspace.temporary("goppi-external-output-")
    const output = join(parent, "export")
    await external(root, "export-common", "--import", IMPORT_ALIAS, "--output", output)
    const common = JSON.parse(await readFile(join(output, "common-input.json"), "utf8"))
    expect(common.cases).toEqual([
      {
        case_id: "pipe-a",
        baseline: { status: "missing", reason: "not_started" },
        candidate: { status: "missing", reason: "unknown" },
      },
      {
        case_id: "pipe-b",
        baseline: { status: "observed", value: 1 },
        candidate: { status: "missing", reason: "not_started" },
      },
    ])
  })

  it("accepts no reservation or attachment after closure", async () => {
    const root = await workspace.project()
    await declareAndReview(root)
    const nonce = await reserve(root, "pipe-a", "baseline")
    expect((await grade(root, "--close-unattached")).exit).toBe(0)
    const closed = { exit: 3, data: { failure_code: "EXTERNAL_IMPORT_CLOSED" } }
    expect(await attach(root, "pipe-a", "baseline", resultFile(nonce, "baseline"))).toMatchObject(
      closed,
    )
    expect(await external(root, "reserve", ...slotArgs("pipe-a", "candidate"))).toMatchObject(
      closed,
    )
  })
})
