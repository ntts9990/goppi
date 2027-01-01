import { createHash } from "node:crypto"
import { readFile, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { runCli } from "../../../src/cli/run.js"
import { declareAndReview, externalWorkspace, slotArgs } from "./fixture.js"

const workspace = externalWorkspace()
afterEach(workspace.cleanup)
async function cli(root: string, args: string[]) {
  let stdout = "",
    stderr = ""
  const exit = await runCli(["external", ...args, "--json"], {
    cwd: root,
    env: {},
    platform: process.platform,
    nodeVersion: process.version,
    stdout: (s) => {
      stdout += s
    },
    stderr: (s) => {
      stderr += s
    },
  })
  return { exit, data: stdout ? JSON.parse(stdout) : null, stderr }
}
async function statistics(root: string, input: string, policy: string) {
  let stdout = "",
    stderr = ""
  const exit = await runCli(
    ["run", "statistics-paired", "--input", input, "--policy", policy, "--json"],
    {
      cwd: root,
      env: {},
      platform: process.platform,
      nodeVersion: process.version,
      stdout: (s) => {
        stdout += s
      },
      stderr: (s) => {
        stderr += s
      },
    },
  )
  return { exit, data: stdout ? JSON.parse(stdout) : null, stderr }
}
const policy = (n: number, independent_units: boolean) => ({
  schema: "goppi_eosa.paired_binary_common_policy.v1",
  method: "paired_case_mean_percentile_sign_flip.v1",
  alpha: 0.05,
  case_order: "utf8_bytewise_ascending",
  independent_units,
  sign_flip_invariance: true,
  fixed_sample: true,
  pre_outcome_uniform_sampling: true,
  bootstrap_replicates: 64,
  bootstrap_indices: Array.from({ length: 64 }, (_, i) =>
    Array.from({ length: n }, (_, j) => (i + j) % n),
  ),
  max_work: 1000,
})
describe("external run CLI", () => {
  it("refuses a retry reason on the first reservation", async () => {
    const root = await workspace.project()
    await declareAndReview(root)
    const args = ["reserve", ...slotArgs("pipe-a", "baseline")]
    const premature = await cli(root, [...args, "--retry-reason", "runner_crashed"])
    expect(premature).toMatchObject({
      exit: 3,
      data: { data: { failure_code: "EXTERNAL_RETRY_REASON_UNEXPECTED" } },
    })
    expect((await cli(root, args)).data.data.reservation_count).toBe(1)
  })

  it("keeps abandoned, unreserved, and exhausted retry histories distinct from execution claims", async () => {
    const root = await workspace.project()
    await declareAndReview(root)
    expect((await cli(root, ["reserve", ...slotArgs("pipe-a", "baseline")])).exit).toBe(0)
    expect((await cli(root, ["reserve", ...slotArgs("pipe-b", "baseline")])).exit).toBe(0)
    expect(
      (
        await cli(root, [
          "reserve",
          ...slotArgs("pipe-b", "baseline"),
          "--retry-reason",
          "runner_crashed",
        ])
      ).exit,
    ).toBe(0)
    expect((await cli(root, ["grade", "--import", "water-check", "--close-unattached"])).exit).toBe(
      0,
    )
    const parent = await workspace.temporary("goppi-external-output-")
    const exported = await cli(root, [
      "export-common",
      "--import",
      "water-check",
      "--output",
      join(parent, "export"),
    ])
    expect(exported.exit).toBe(0)
    const commonBytes = await readFile(exported.data.data.input_path)
    const common = JSON.parse(commonBytes.toString("utf8"))
    expect(common.cases).toEqual(
      ["pipe-a", "pipe-b"].map((case_id) => ({
        case_id,
        baseline: { status: "missing", reason: "unknown" },
        candidate: { status: "missing", reason: "not_started" },
      })),
    )
    const history = JSON.parse(await readFile(exported.data.data.history_path, "utf8"))
    expect(history.common_input_sha256).toBe(
      `sha256:${createHash("sha256").update(commonBytes).digest("hex")}`,
    )
    expect(
      history.slots.filter((slot: { repeat_index: number }) => slot.repeat_index === 0),
    ).toEqual([
      {
        case_id: "pipe-a",
        arm: "baseline",
        repeat_index: 0,
        reserved: true,
        reservation_count: 1,
        max_infra_retries: 1,
        terminal_state: "abandoned",
        outcome_origin: "not_evaluated",
      },
      {
        case_id: "pipe-a",
        arm: "candidate",
        repeat_index: 0,
        reserved: false,
        reservation_count: 0,
        max_infra_retries: 1,
        terminal_state: "not_started",
        outcome_origin: "not_evaluated",
      },
      {
        case_id: "pipe-b",
        arm: "baseline",
        repeat_index: 0,
        reserved: true,
        reservation_count: 2,
        max_infra_retries: 1,
        terminal_state: "abandoned_retry_limit",
        outcome_origin: "not_evaluated",
      },
      {
        case_id: "pipe-b",
        arm: "candidate",
        repeat_index: 0,
        reserved: false,
        reservation_count: 0,
        max_infra_retries: 1,
        terminal_state: "not_started",
        outcome_origin: "not_evaluated",
      },
    ])
    expect(history).toMatchObject({
      execution_observed_by_goppi: false,
      retry_reason_source: "operator_declared_unverified",
    })
    expect(exported.data.data.history_sha256).toMatch(/^sha256:[a-f0-9]{64}$/u)
    const manifest = JSON.parse(await readFile(exported.data.data.manifest_path, "utf8"))
    expect(manifest.files).toEqual([
      {
        path: "common-input.json",
        sha256: exported.data.data.input_sha256,
        bytes: commonBytes.length,
      },
      {
        path: "slot-history.json",
        sha256: exported.data.data.history_sha256,
        bytes: (await readFile(exported.data.data.history_path)).length,
      },
    ])
    expect(manifest).toMatchObject({
      declaration_digest: history.declaration_digest,
      source_closure_digest: history.source_closure_digest,
    })
  })
  it("requires review, binds reserved slots, grades stored answers and exports common input", async () => {
    const root = await workspace.project()
    const declared = await cli(root, ["declare", "--spec", "spec.json"])
    expect(declared.data.data).toMatchObject({
      state: "pending_human_review",
      identity_assurance: "declared",
    })
    const before = await cli(root, ["reserve", ...slotArgs("pipe-a", "baseline")])
    expect(before.stderr).toBe("")
    expect(before).toMatchObject({
      exit: 2,
      data: { data: { failure_code: "EXTERNAL_REVIEW_REQUIRED" } },
    })
    await declareAndReview(root)
    for (const caseId of ["pipe-a", "pipe-b"])
      for (const arm of ["baseline", "candidate"] as const) {
        const reserved = await cli(root, ["reserve", ...slotArgs(caseId, arm)])
        expect(reserved.exit).toBe(0)
        const path = join(root, `${caseId}-${arm}.json`)
        await writeFile(
          path,
          JSON.stringify({
            nonce: reserved.data.data.nonce,
            revision: arm === "baseline" ? "aaaaaaaa" : "bbbbbbbb",
            inspection_method: "visual",
            answer: arm === "candidate" ? caseId : "wrong",
          }),
          { mode: 0o600 },
        )
        expect(
          (
            await cli(root, [
              "attach",
              ...slotArgs(caseId, arm),
              "--external-run-id",
              `${caseId}-${arm}`,
              "--file",
              `result=${path}`,
            ])
          ).exit,
        ).toBe(0)
      }
    const graded = await cli(root, ["grade", "--import", "water-check"])
    expect(graded).toMatchObject({
      exit: 0,
      data: { data: { state: "closed", observed_slots: 4 } },
    })
    expect((await cli(root, ["grade", "--import", "water-check"])).data.data).toEqual(
      graded.data.data,
    )
    const parent = await workspace.temporary("goppi-external-output-")
    const exported = await cli(root, [
      "export-common",
      "--import",
      "water-check",
      "--output",
      join(parent, "export"),
    ])
    expect(exported.exit).toBe(0)
    const common = JSON.parse(await readFile(exported.data.data.input_path, "utf8"))
    expect(common.cases).toEqual(
      ["pipe-a", "pipe-b"].map((case_id) => ({
        case_id,
        baseline: { status: "observed", value: 0 },
        candidate: { status: "observed", value: 1 },
      })),
    )
    expect(exported.data.data).toMatchObject({
      identity_assurance: "declared",
      execution_observed_by_goppi: false,
    })
    const policyPath = join(root, "policy.json")
    await writeFile(policyPath, JSON.stringify(policy(2, true)), { mode: 0o600 })
    const measured = await statistics(root, exported.data.data.input_path, policyPath)
    expect(measured).toMatchObject({
      exit: 0,
      data: { data: { source: { kind: "operator_supplied" }, result: { state: "measured" } } },
    })
    await writeFile(policyPath, JSON.stringify(policy(2, false)), { mode: 0o600 })
    const dependent = await statistics(root, exported.data.data.input_path, policyPath)
    expect(dependent).toMatchObject({
      exit: 0,
      data: { data: { result: { state: "not_measured", reason: "independent_units_unasserted" } } },
    })
    const single = {
      ...common,
      cases: common.cases.slice(0, 1),
      additional_repeat_slots_excluded: 0,
    }
    const onePath = join(root, "one.json")
    await writeFile(onePath, JSON.stringify(single), { mode: 0o600 })
    await writeFile(policyPath, JSON.stringify(policy(1, true)), { mode: 0o600 })
    const one = await statistics(root, onePath, policyPath)
    expect(one).toMatchObject({
      exit: 0,
      data: { data: { result: { state: "not_measured", reason: "insufficient_cases" } } },
    })
  })

  it("refuses missing or mismatched nonce, forbidden fields, oversized and linked inputs", async () => {
    const root = await workspace.project()
    await declareAndReview(root)
    const args = slotArgs("pipe-a", "baseline")
    const reserved = await cli(root, ["reserve", ...args])
    expect(reserved.exit).toBe(0)
    const input = join(root, "input.json")
    const attach = () =>
      cli(root, [
        "attach",
        ...args,
        "--external-run-id",
        "synthetic-run",
        "--file",
        `result=${input}`,
      ])
    const base = { revision: "aaaaaaaa", inspection_method: "visual", answer: "wrong" }
    await writeFile(input, JSON.stringify(base), { mode: 0o600 })
    expect((await attach()).data.data.failure_code).toBe("EXTERNAL_NONCE_MISSING")
    await writeFile(input, JSON.stringify({ ...base, nonce: "wrong" }), { mode: 0o600 })
    expect((await attach()).data.data.failure_code).toBe("EXTERNAL_NONCE_MISMATCH")
    await writeFile(
      input,
      JSON.stringify({
        ...base,
        nonce: reserved.data.data.nonce,
        environment_guard: { evidence: { token: "private" } },
      }),
      { mode: 0o600 },
    )
    expect((await attach()).data.data.failure_code).toBe("EXTERNAL_FORBIDDEN_FIELD")
    await writeFile(input, "x".repeat(1_048_577), { mode: 0o600 })
    expect((await attach()).exit).toBe(3)
    const link = join(root, "link.json")
    await symlink(input, link)
    expect(
      (
        await cli(root, [
          "attach",
          ...args,
          "--external-run-id",
          "synthetic-run",
          "--file",
          `result=${link}`,
        ])
      ).exit,
    ).toBe(3)
  })

  it("reports a fixed condition that both arms violate and excludes its primary pair", async () => {
    const root = await workspace.project()
    await declareAndReview(root)
    for (const arm of ["baseline", "candidate"] as const) {
      const args = slotArgs("pipe-a", arm)
      const reserved = await cli(root, ["reserve", ...args])
      const path = join(root, `${arm}.json`)
      await writeFile(
        path,
        JSON.stringify({
          nonce: reserved.data.data.nonce,
          revision: arm === "baseline" ? "aaaaaaaa" : "bbbbbbbb",
          inspection_method: "remote-sensor",
          answer: "pipe-a",
        }),
        { mode: 0o600 },
      )
      expect(
        (
          await cli(root, [
            "attach",
            ...args,
            "--external-run-id",
            `synthetic-${arm}`,
            "--file",
            `result=${path}`,
          ])
        ).exit,
      ).toBe(0)
    }
    const shown = await cli(root, ["show", "--import", "water-check"])
    expect(shown.data.data.condition_findings[0]).toMatchObject({
      case_id: "pipe-a",
      mismatch: true,
      observed: ["remote-sensor", "remote-sensor"],
    })
    expect((await cli(root, ["grade", "--import", "water-check", "--close-unattached"])).exit).toBe(
      0,
    )
    const parent = await workspace.temporary("goppi-external-output-")
    const exported = await cli(root, [
      "export-common",
      "--import",
      "water-check",
      "--output",
      join(parent, "export"),
    ])
    const common = JSON.parse(await readFile(exported.data.data.input_path, "utf8"))
    expect(common.cases[0]).toMatchObject({
      baseline: { status: "missing", reason: "unknown" },
      candidate: { status: "missing", reason: "unknown" },
    })
    expect(exported.data.data.declaration_precedes_external_execution).toBe("unverified")
  })

  it("refuses export before closure and detects a changed declaration", async () => {
    const root = await workspace.project()
    await declareAndReview(root)
    const parent = await workspace.temporary("goppi-external-output-")
    const early = await cli(root, [
      "export-common",
      "--import",
      "water-check",
      "--output",
      join(parent, "export"),
    ])
    expect(early).toMatchObject({
      exit: 2,
      data: { data: { failure_code: "EXTERNAL_EXPORT_INCOMPLETE" } },
    })
    const stored = join(root, ".goppi", "external", "water-check", "declaration.json")
    await writeFile(stored, (await readFile(stored, "utf8")).replace("water-check", "water-claim"))
    const corrupted = await cli(root, ["show", "--import", "water-check"])
    expect(corrupted).toMatchObject({
      exit: 3,
      data: { data: { failure_code: "EXTERNAL_RECORD_INVALID" } },
    })
  })
})
