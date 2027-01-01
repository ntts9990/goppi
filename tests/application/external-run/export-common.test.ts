import { mkdir, readFile, stat } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"

import { calculateCommonPaired } from "../../../src/measurement/common-paired.js"
import {
  type Arm,
  attach,
  declareAndReview,
  equalityVerifier,
  external,
  externalWorkspace,
  goppi,
  IMPORT_ALIAS,
  reserve,
  resultFile,
  writePrivateJson,
} from "./fixture.js"

const workspace = externalWorkspace()
afterEach(workspace.cleanup)
const exportCommon = (root: string, output: string) =>
  external(root, "export-common", "--import", IMPORT_ALIAS, "--output", output)
const close = (root: string) =>
  external(root, "grade", "--import", IMPORT_ALIAS, "--close-unattached")
const policy = (cases: number) => ({
  schema: "goppi_eosa.paired_binary_common_policy.v1",
  method: "paired_case_mean_percentile_sign_flip.v1",
  alpha: 0.05,
  case_order: "utf8_bytewise_ascending",
  independent_units: true,
  sign_flip_invariance: true,
  fixed_sample: true,
  pre_outcome_uniform_sampling: true,
  bootstrap_replicates: 64,
  bootstrap_indices: Array.from({ length: 64 }, (_, row) =>
    Array.from({ length: cases }, (_, column) => (row + column) % cases),
  ),
  max_work: 10_000,
})

describe("external common paired export", () => {
  it("maps every slot outcome to the common input and reaches statistics-paired", async () => {
    const root = await workspace.project((spec) => {
      const [first] = spec.cases
      if (first === undefined) throw new Error("fixture case missing")
      spec.cases = ["a-observed", "b-no-verdict", "c-condition", "d-reserved", "e-untouched"].map(
        (case_id) => ({
          ...first,
          case_id,
          private_material: case_id,
          control_pass: case_id,
          ...(case_id === "b-no-verdict"
            ? {
                verifier_source: equalityVerifier.replace(
                  "outcome:{",
                  'outcome:r.slot_kind==="subject"?{kind:"unknown",reason:"synthetic"}:{',
                ),
              }
            : {}),
        }),
      )
    })
    await declareAndReview(root)
    for (const caseId of ["a-observed", "b-no-verdict", "c-condition"])
      for (const arm of ["baseline", "candidate"] as Arm[]) {
        const nonce = await reserve(root, caseId, arm)
        const attached = await attach(
          root,
          caseId,
          arm,
          resultFile(nonce, arm, {
            answer: arm === "candidate" ? caseId : "wrong",
            ...(caseId === "c-condition" ? { inspection_method: "remote-sensor" } : {}),
          }),
        )
        expect(attached.exit).toBe(0)
      }
    await reserve(root, "d-reserved", "baseline")
    expect((await close(root)).exit).toBe(0)
    const output = join(await workspace.temporary("goppi-external-output-"), "export")
    const exported = await exportCommon(root, output)
    expect(exported.exit).toBe(0)
    const common = JSON.parse(await readFile(exported.data.input_path, "utf8"))
    const missing = (reason: string) => ({ status: "missing", reason })
    const both = (reason: string) => ({ baseline: missing(reason), candidate: missing(reason) })
    expect(common.cases).toEqual([
      {
        case_id: "a-observed",
        baseline: { status: "observed", value: 0 },
        candidate: { status: "observed", value: 1 },
      },
      { case_id: "b-no-verdict", ...both("verifier") },
      { case_id: "c-condition", ...both("unknown") },
      {
        case_id: "d-reserved",
        baseline: missing("unknown"),
        candidate: missing("not_started"),
      },
      { case_id: "e-untouched", ...both("not_started") },
    ])
    expect(calculateCommonPaired(common, policy(5))).toMatchObject({ state: "not_measured" })
    await writePrivateJson(join(root, "policy.json"), policy(5))
    expect(
      await goppi(root, [
        "run",
        "statistics-paired",
        "--input",
        exported.data.input_path,
        "--policy",
        join(root, "policy.json"),
      ]),
    ).toMatchObject({ exit: 0, data: { source: { kind: "operator_supplied" } } })
  })

  it("keeps a mismatched pair when the policy only records it", async () => {
    const root = await workspace.project((spec) => {
      spec.policy.invariant_mismatch = "record"
    })
    await declareAndReview(root)
    for (const arm of ["baseline", "candidate"] as Arm[]) {
      const nonce = await reserve(root, "pipe-a", arm)
      const changed = resultFile(nonce, arm, { inspection_method: "remote-sensor" })
      expect((await attach(root, "pipe-a", arm, changed)).exit).toBe(0)
    }
    await close(root)
    const output = join(await workspace.temporary("goppi-external-output-"), "export")
    const exported = await exportCommon(root, output)
    expect(exported.data.condition_findings[0]).toMatchObject({ case_id: "pipe-a", mismatch: true })
    const common = JSON.parse(await readFile(exported.data.input_path, "utf8"))
    expect(common.cases[0]).toMatchObject({
      baseline: { status: "observed", value: 0 },
      candidate: { status: "observed", value: 0 },
    })
  })

  it("writes only to a new directory outside the project", async () => {
    const root = await workspace.project()
    await declareAndReview(root)
    await close(root)
    const parent = await workspace.temporary("goppi-external-output-")
    const invalid = { exit: 3, data: { failure_code: "EXTERNAL_OUTPUT_INVALID" } }
    expect(await exportCommon(root, join(root, "export"))).toMatchObject(invalid)
    await mkdir(join(parent, "used"))
    expect(await exportCommon(root, join(parent, "used"))).toMatchObject(invalid)
    expect(await exportCommon(root, join(parent, "absent", "export"))).toMatchObject(invalid)
    expect(await exportCommon(root, "relative")).toMatchObject(invalid)
    const exported = await exportCommon(root, join(parent, "export"))
    expect(exported.exit).toBe(0)
    expect((await stat(join(parent, "export"))).mode & 0o777).toBe(0o700)
    expect((await stat(exported.data.input_path)).mode & 0o777).toBe(0o600)
  })
})
