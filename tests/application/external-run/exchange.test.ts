import { createHash } from "node:crypto"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import {
  ExternalExecutionSchema,
  exportExternalPairedExchange,
  verifyExternalPairedExchange,
} from "../../../src/application/offline-assessment/external-run/exchange.js"
import {
  attachExternal,
  declareExternal,
  gradeExternal,
  reserveExternal,
  reviewExternal,
} from "../../../src/application/offline-assessment/external-run/service.js"
import { runCli } from "../../../src/cli/run.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../../src/content-addressing/length-prefixed-sha256.js"
import { ExternalFixedConditionSchema } from "../../../src/contracts/external-run.js"
import {
  type Arm,
  attach,
  declareAndReview,
  external,
  externalSpec,
  goppi,
  reserve,
  resultFile,
  reviewDeclaration,
  writePrivateJson,
} from "./fixture.js"

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})
async function prepared(
  inspectionMethod = "visual",
  repeats = 1,
  recomputed = false,
  missingHistory = false,
  allUnattached = false,
  invariantMismatch: "exclude" | "record" = "exclude",
) {
  const root = await mkdtemp(join(tmpdir(), "goppi-external-exchange-"))
  roots.push(root)
  const base = externalSpec()
  await writePrivateJson(join(root, "spec.json"), {
    ...base,
    policy: { ...base.policy, invariant_mismatch: invariantMismatch },
    repeats,
    ...(recomputed
      ? {
          verifier_profile: "goppi_exact_match_v1",
          cases: base.cases.map((item) => ({ ...item, verifier_source: "goppi:exact-match:v1" })),
        }
      : {}),
  })
  const declared = await declareExternal(root, "spec.json")
  await writePrivateJson(join(root, "review.json"), reviewDeclaration(declared.spec_digest))
  await reviewExternal(root, "water-check", "review.json")
  for (const case_id of ["pipe-a", "pipe-b"])
    for (const arm of ["baseline", "candidate"] as const)
      for (let repeat = 0; repeat < repeats; repeat += 1) {
        const slot = { case_id, arm, repeat }
        if (allUnattached) continue
        if (missingHistory && case_id === "pipe-a" && arm === "candidate") continue
        const reserved = await reserveExternal(root, "water-check", slot)
        if (missingHistory && case_id === "pipe-b" && arm === "baseline")
          await reserveExternal(root, "water-check", slot, "runner_crashed")
        if (missingHistory && arm === "baseline") continue
        const path = join(root, `${case_id}-${arm}-${repeat}.json`)
        await writeFile(
          path,
          JSON.stringify({
            nonce: reserved.nonce,
            revision: arm === "baseline" ? "aaaaaaaa" : "bbbbbbbb",
            inspection_method: inspectionMethod,
            answer: arm === "candidate" ? case_id : "wrong",
          }),
          { mode: 0o600 },
        )
        await attachExternal(root, "water-check", slot, `${case_id}-${arm}-${repeat}`, path)
      }
  expect((await gradeExternal(root, "water-check", missingHistory || allUnattached)).state).toBe(
    "closed",
  )
  const parent = await mkdtemp(join(tmpdir(), "goppi-external-output-"))
  roots.push(parent)
  return { root, output: join(parent, "export") }
}
async function cli(root: string, input: string) {
  let stdout = "",
    stderr = ""
  const exit = await runCli(["run", "verify-paired", "--input", input, "--json"], {
    cwd: root,
    env: {},
    platform: process.platform,
    nodeVersion: process.version,
    stdout: (value) => {
      stdout += value
    },
    stderr: (value) => {
      stderr += value
    },
  })
  return { exit, result: stdout ? JSON.parse(stdout) : null, stderr }
}

const sha = (bytes: Uint8Array) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`
const canonical = (value: unknown) => `${canonicalJson(value)}\n`
async function reclose(output: string) {
  const pairedRoot = join(output, "paired")
  const trajectoryRoot = join(output, "trajectory")
  const pairedManifestPath = join(pairedRoot, "manifest.json")
  const pairedManifest = JSON.parse(await readFile(pairedManifestPath, "utf8"))
  for (const file of pairedManifest.files) {
    const bytes = await readFile(join(pairedRoot, file.path))
    file.sha256 = sha(bytes)
    file.bytes = bytes.length
  }
  const { content_digest: _pairedDigest, ...pairedPayload } = pairedManifest
  pairedManifest.content_digest = calculateLengthPrefixedSha256([
    "goppi:external-paired-manifest:v1",
    canonicalJson(pairedPayload),
  ])
  await writeFile(pairedManifestPath, canonical(pairedManifest))
  const pairedManifestBytes = await readFile(pairedManifestPath)
  const trajectoryPath = join(trajectoryRoot, "trajectory.json")
  const trajectory = JSON.parse(await readFile(trajectoryPath, "utf8"))
  trajectory.paired_manifest_digest = pairedManifest.content_digest
  trajectory.paired_manifest_sha256 = sha(pairedManifestBytes)
  await writeFile(trajectoryPath, canonical(trajectory))
  const trajectoryManifestPath = join(trajectoryRoot, "manifest.json")
  const trajectoryManifest = JSON.parse(await readFile(trajectoryManifestPath, "utf8"))
  trajectoryManifest.paired_manifest_digest = pairedManifest.content_digest
  trajectoryManifest.paired_manifest_sha256 = sha(pairedManifestBytes)
  for (const file of trajectoryManifest.files) {
    const bytes = await readFile(join(trajectoryRoot, file.path))
    file.sha256 = sha(bytes)
    file.bytes = bytes.length
  }
  const { content_digest: _trajectoryDigest, ...trajectoryPayload } = trajectoryManifest
  trajectoryManifest.content_digest = calculateLengthPrefixedSha256([
    "goppi:external-trajectory-manifest:v1",
    canonicalJson(trajectoryPayload),
  ])
  await writeFile(trajectoryManifestPath, canonical(trajectoryManifest))
}

describe("external paired exchange", () => {
  it("keeps the largest plan's execution record inside the verifier's 1 MiB", async () => {
    // A control character takes six bytes in JSON, the most that one byte of text can take.
    const condition = ExternalFixedConditionSchema.parse("\u0001".repeat(1_024))
    const fixture = new URL(
      "../../fixtures/external-paired-v1/paired/execution.json",
      import.meta.url,
    )
    const execution = ExternalExecutionSchema.parse(JSON.parse(await readFile(fixture, "utf8")))
    const [finding] = execution.condition_findings
    const [caseVerifier] = execution.case_verifiers
    const ids = Array.from({ length: 40 }, (_, index) => String(index).padStart(128, "c"))
    const largest = ExternalExecutionSchema.parse({
      ...execution,
      case_ids: ids,
      case_verifiers: ids.map((case_id) => ({ ...caseVerifier, case_id })),
      conditions: { ...execution.conditions, invariant_expected: condition },
      condition_findings: ids.map((case_id) => ({
        ...finding,
        case_id,
        expected: condition,
        observed: [condition, condition],
      })),
    })
    expect(Buffer.byteLength(canonical(largest))).toBeLessThan(1_048_576)
  })

  it("names an unusable output directory and shows people where the exchange is", async () => {
    const { root, output } = await prepared()
    const args = ["external", "export-paired", "--import", "water-check", "--output"]
    for (const path of [join(root, "export"), root, "relative"])
      expect(await goppi(root, [...args, path])).toMatchObject({
        exit: 3,
        data: { failure_code: "EXTERNAL_OUTPUT_INVALID" },
      })
    const exported = await goppi(root, [...args, output], "--human")
    expect(exported.exit).toBe(0)
    expect(exported.stdout).toContain(output)
    expect(exported.stdout).toContain("goppi run verify-paired")
    expect(exported.stdout).toContain("Goppi did not observe the external execution")
    expect((await cli(root, output)).exit).toBe(0)
  })

  it("verifies the committed synthetic exchange and pins both external schema hashes", async () => {
    const fixture = resolve(
      fileURLToPath(new URL("../../fixtures/external-paired-v1/", import.meta.url)),
    )
    const result = await verifyExternalPairedExchange(fixture)
    expect(result).toMatchObject({ verified: true, row_count: 4, unsupported_units: 4 })
    expect(result.file_sha256.paired["schema.json"]).toBe(
      "sha256:5ee0e96f5568e2196d729b828311c1eb60111fc6a7e70a0da0d885f5ec921609",
    )
    expect(result.file_sha256.trajectory["schema.json"]).toBe(
      "sha256:0396e13adaa6510eb4eb3fe543f581f2bfc747f0538390d8515a69afd6341d92",
    )
  })
  it("verifies the committed synthetic missing-history exchange", async () => {
    const fixture = resolve(
      fileURLToPath(new URL("../../fixtures/external-paired-v1-missing/", import.meta.url)),
    )
    const result = await verifyExternalPairedExchange(fixture)
    expect(result.slots.map((slot) => slot.history.terminal_state)).toEqual([
      "abandoned",
      "not_started",
      "abandoned_retry_limit",
      "graded_observed",
    ])
    expect(result.slots.map((slot) => slot.outcome_origin)).toEqual([
      "not_evaluated",
      "not_evaluated",
      "not_evaluated",
      "external_judgment_transcribed",
    ])
  })
  it("verifies the committed all-unjudged exchange without a transcription claim", async () => {
    const fixture = resolve(
      fileURLToPath(new URL("../../fixtures/external-paired-v1-unjudged/", import.meta.url)),
    )
    const result = await verifyExternalPairedExchange(fixture)
    expect(result).toMatchObject({
      origin_counts: {
        transcribed: 0,
        recomputed: 0,
        not_evaluated: 4,
        transcription_coverage: "none",
      },
      claims: { external_judgment_transcribed: false, execution_observed_by_goppi: false },
    })
    expect(result.slots.every((slot) => slot.outcome_origin === "not_evaluated")).toBe(true)
  })
  it("exports one external paired and trajectory closure that verify-paired accepts", async () => {
    const { root, output } = await prepared()
    let stdout = ""
    const exportExit = await runCli(
      ["external", "export-paired", "--import", "water-check", "--output", output, "--json"],
      {
        cwd: root,
        env: {},
        platform: process.platform,
        nodeVersion: process.version,
        stdout: (value) => {
          stdout += value
        },
        stderr: () => {},
      },
    )
    expect(exportExit).toBe(0)
    const exported = JSON.parse(stdout).data
    const verified = await verifyExternalPairedExchange(output)
    expect(exported).toMatchObject({ row_count: 4, unsupported_units: 4 })
    expect(verified).toMatchObject({
      schema: "goppi.external_paired_verification.v1",
      verified: true,
      outcome_origin: "external_judgment_transcribed",
      origin_counts: {
        transcribed: 4,
        recomputed: 0,
        not_evaluated: 0,
        transcription_coverage: "all",
      },
      format_scope: "external_declared_paired_run",
      import_id: "water-check",
      row_count: 4,
      unsupported_units: 4,
      claims: {
        execution_observed_by_goppi: false,
        declaration_precedes_external_execution: "unverified",
      },
    })
    const execution = JSON.parse(await readFile(join(output, "paired", "execution.json"), "utf8"))
    const rows = (await readFile(join(output, "paired", "rows.jsonl"), "utf8"))
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line))
    expect(execution.verifier.outcome_origin).toBe("external_judgment_transcribed")
    expect(execution.counts.origin_counts).toEqual(verified.origin_counts)
    expect(
      rows.every((row) => row.verifier.outcome_origin === "external_judgment_transcribed"),
    ).toBe(true)
    expect(
      rows.every(
        (row) =>
          row.slot_history.reserved &&
          row.slot_history.reservation_count === 1 &&
          row.slot_history.terminal_state === "graded_observed",
      ),
    ).toBe(true)
    expect((await cli(root, output)).result.data).toMatchObject({
      verified: true,
      import_id: "water-check",
    })
    let human = ""
    expect(
      await runCli(["run", "verify-paired", "--input", output, "--human"], {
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
    expect(human).toContain("unsupported trajectory units: 4")
    expect(human).toContain("Configured outcome origin: external_judgment_transcribed")
    expect(human).toContain("Actual origins: 4 transcribed, 0 recomputed, 0 not evaluated")
  })

  it("uses a Goppi-owned exact-match verifier for a recomputed origin", async () => {
    const { root, output } = await prepared("visual", 1, true)
    await exportExternalPairedExchange(root, "water-check", output)
    const verified = await verifyExternalPairedExchange(output)
    expect(verified).toMatchObject({
      outcome_origin: "goppi_verifier_recomputed",
      origin_counts: {
        transcribed: 0,
        recomputed: 4,
        not_evaluated: 0,
        transcription_coverage: "none",
      },
      claims: { external_judgment_transcribed: false },
    })
    expect(
      verified.slots.every(
        (slot) =>
          slot.outcome_origin === "goppi_verifier_recomputed" &&
          slot.history.terminal_state === "graded_observed",
      ),
    ).toBe(true)
  })

  it("binds reserved, unreserved and retry-limit slots without claiming external attempts", async () => {
    const { root, output } = await prepared("visual", 1, false, true)
    await exportExternalPairedExchange(root, "water-check", output)
    const verified = await verifyExternalPairedExchange(output)
    expect(verified.slots).toMatchObject([
      {
        slot_key: "pipe-a:baseline:0",
        history: { reserved: true, reservation_count: 1, terminal_state: "abandoned" },
        outcome_origin: "not_evaluated",
        result_status: "missing",
      },
      {
        slot_key: "pipe-a:candidate:0",
        history: { reserved: false, reservation_count: 0, terminal_state: "not_started" },
        outcome_origin: "not_evaluated",
        result_status: "missing",
      },
      {
        slot_key: "pipe-b:baseline:0",
        history: { reserved: true, reservation_count: 2, terminal_state: "abandoned_retry_limit" },
        outcome_origin: "not_evaluated",
        result_status: "missing",
      },
      {
        slot_key: "pipe-b:candidate:0",
        history: { reserved: true, reservation_count: 1, terminal_state: "graded_observed" },
        outcome_origin: "external_judgment_transcribed",
        result_status: "observed",
      },
    ])
    expect(verified.claims).toMatchObject({
      execution_observed_by_goppi: false,
      external_judgment_transcribed: true,
    })
    expect(verified.origin_counts).toEqual({
      transcribed: 1,
      recomputed: 0,
      not_evaluated: 3,
      transcription_coverage: "partial",
    })
  })

  it("counts no transcriptions when all slots are unattached under the operator JSON profile", async () => {
    const { root, output } = await prepared("visual", 1, false, false, true)
    await exportExternalPairedExchange(root, "water-check", output)
    const verified = await verifyExternalPairedExchange(output)
    expect(verified).toMatchObject({
      outcome_origin: "external_judgment_transcribed",
      origin_counts: {
        transcribed: 0,
        recomputed: 0,
        not_evaluated: 4,
        transcription_coverage: "none",
      },
      claims: { external_judgment_transcribed: false, execution_observed_by_goppi: false },
    })
    expect(verified.slots.every((slot) => slot.outcome_origin === "not_evaluated")).toBe(true)
  })

  it.each(["claim", "count", "count-balanced"])(
    "rejects a reclosed %s that invents transcription for unjudged slots",
    async (kind) => {
      const { root, output } = await prepared("visual", 1, false, false, true)
      await exportExternalPairedExchange(root, "water-check", output)
      const path = join(output, "paired", "execution.json")
      const execution = JSON.parse(await readFile(path, "utf8"))
      if (kind === "claim") execution.claims.external_judgment_transcribed = true
      else {
        execution.counts.origin_counts.transcribed = 1
        if (kind === "count-balanced") execution.counts.origin_counts.not_evaluated = 3
      }
      await writeFile(path, canonical(execution))
      await reclose(output)
      await expect(verifyExternalPairedExchange(output)).rejects.toThrow()
      expect((await cli(root, output)).exit).toBe(3)
    },
  )

  it("refuses a reclosed exchange without per-origin counts", async () => {
    const { root, output } = await prepared("visual", 1, false, false, true)
    await exportExternalPairedExchange(root, "water-check", output)
    const path = join(output, "paired", "execution.json")
    const execution = JSON.parse(await readFile(path, "utf8"))
    delete execution.counts.origin_counts
    await writeFile(path, canonical(execution))
    await reclose(output)
    await expect(verifyExternalPairedExchange(output)).rejects.toMatchObject({
      code: "EXTERNAL_PAIRED_EXCHANGE_INVALID",
    })
    expect(await cli(root, output)).toMatchObject({
      exit: 3,
      result: {
        data: {
          storage_code: "EXTERNAL_PAIRED_EXCHANGE_INVALID",
          remediation: expect.stringContaining("goppi external export-paired"),
        },
      },
    })
    const shown = await goppi(root, ["run", "verify-paired", "--input", output], "--human")
    expect(shown.stdout).toContain("refused (EXTERNAL_PAIRED_EXCHANGE_INVALID, exit 3)\nNext: ")
  })

  it("counts partial direct regrading without claiming transcription", async () => {
    const { root, output } = await prepared("visual", 1, true, true)
    await exportExternalPairedExchange(root, "water-check", output)
    const verified = await verifyExternalPairedExchange(output)
    expect(verified).toMatchObject({
      origin_counts: {
        transcribed: 0,
        recomputed: 1,
        not_evaluated: 3,
        transcription_coverage: "none",
      },
      claims: { external_judgment_transcribed: false },
    })
  })

  it("exports both arms as unknown when their shared fixed condition is wrong", async () => {
    const { root, output } = await prepared("remote-sensor")
    await exportExternalPairedExchange(root, "water-check", output)
    expect((await verifyExternalPairedExchange(output)).verified).toBe(true)
    const execution = JSON.parse(await readFile(join(output, "paired", "execution.json"), "utf8"))
    expect(execution.condition_findings).toEqual(
      ["pipe-a", "pipe-b"].map((case_id) => ({
        case_id,
        attached: [true, true],
        expected: "visual",
        mismatch: true,
        observed: ["remote-sensor", "remote-sensor"],
      })),
    )
    const rows = (await readFile(join(output, "paired", "rows.jsonl"), "utf8"))
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line))
    expect(
      rows.every((row) => row.result.status === "missing" && row.result.reason === "unknown"),
    ).toBe(true)
  })

  it.each(["exclude", "record"] as const)(
    "gives both exports the same result when one attached arm breaks the fixed condition (%s)",
    async (invariantMismatch) => {
      const root = await mkdtemp(join(tmpdir(), "goppi-external-exchange-"))
      const parent = await mkdtemp(join(tmpdir(), "goppi-external-output-"))
      roots.push(root, parent)
      const base = externalSpec()
      const [first] = base.cases
      const planned: Record<string, { attached: Arm; other: "reserved" | "untouched" }> = {
        "a-candidate": { attached: "candidate", other: "untouched" },
        "b-candidate": { attached: "candidate", other: "reserved" },
        "c-baseline": { attached: "baseline", other: "untouched" },
        "d-baseline": { attached: "baseline", other: "reserved" },
      }
      await writePrivateJson(join(root, "spec.json"), {
        ...base,
        cases: Object.keys(planned).map((case_id) => ({ ...first, case_id })),
        policy: { ...base.policy, invariant_mismatch: invariantMismatch },
      })
      await declareAndReview(root)
      for (const [caseId, { attached, other }] of Object.entries(planned)) {
        const nonce = await reserve(root, caseId, attached)
        const file = resultFile(nonce, attached, { inspection_method: "remote-sensor" })
        expect((await attach(root, caseId, attached, file)).exit).toBe(0)
        if (other === "reserved")
          await reserve(root, caseId, attached === "baseline" ? "candidate" : "baseline")
      }
      const args = ["--import", "water-check"]
      expect((await external(root, "grade", ...args, "--close-unattached")).exit).toBe(0)
      const common = await external(
        root,
        "export-common",
        ...args,
        "--output",
        join(parent, "common"),
      )
      const output = join(parent, "paired")
      expect((await external(root, "export-paired", ...args, "--output", output)).exit).toBe(0)
      const verified = await cli(root, output)
      expect(verified).toMatchObject({ exit: 0, result: { data: { verified: true } } })

      const input = JSON.parse(await readFile(common.data.input_path, "utf8"))
      const rows = (await readFile(join(output, "paired", "rows.jsonl"), "utf8"))
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line))
      // A row has no `not_started` reason; its slot history says that nobody reserved the slot.
      const fromRows = Object.keys(planned).map((case_id) => {
        const arm = (name: Arm) => {
          const row = rows.find((item) => item.case_id === case_id && item.arm === name)
          if (row.result.status === "observed")
            return { status: "observed", value: row.result.scored_value ? 1 : 0 }
          const untouched = row.slot_history.terminal_state === "not_started"
          return { status: "missing", reason: untouched ? "not_started" : row.result.reason }
        }
        return { case_id, baseline: arm("baseline"), candidate: arm("candidate") }
      })
      expect(fromRows).toEqual(input.cases)
      const graded =
        invariantMismatch === "exclude"
          ? { status: "missing", reason: "unknown" }
          : { status: "observed", value: 0 }
      const unattached = (other: string) => ({
        status: "missing",
        reason: other === "reserved" ? "unknown" : "not_started",
      })
      expect(input.cases).toEqual(
        Object.entries(planned).map(([case_id, { attached, other }]) => ({
          case_id,
          baseline: attached === "baseline" ? graded : unattached(other),
          candidate: attached === "candidate" ? graded : unattached(other),
        })),
      )
    },
  )

  // With "record" no row depends on the finding, so only the check of the finding itself refuses it.
  it.each(["exclude", "record"] as const)(
    "rejects a reclosed claim that hides the mismatch of a single attached arm (%s)",
    async (policy) => {
      const { root, output } = await prepared("remote-sensor", 1, false, true, false, policy)
      await exportExternalPairedExchange(root, "water-check", output)
      const path = join(output, "paired", "execution.json")
      const execution = JSON.parse(await readFile(path, "utf8"))
      expect(execution.condition_findings[1]).toMatchObject({
        attached: [false, true],
        mismatch: true,
      })
      expect((await verifyExternalPairedExchange(output)).verified).toBe(true)
      execution.condition_findings[1].mismatch = false
      await writeFile(path, canonical(execution))
      await reclose(output)
      await expect(verifyExternalPairedExchange(output)).rejects.toThrow()
    },
  )

  it.each([
    ["pipe-a", 0, true, "an unattached arm as attached"],
    ["pipe-b", 1, false, "a graded arm as unattached"],
  ] as const)(
    "rejects a reclosed finding that names %s %i attached=%s: %s",
    async (caseId, arm, attached, _name) => {
      const { root, output } = await prepared("visual", 1, false, true)
      await exportExternalPairedExchange(root, "water-check", output)
      const path = join(output, "paired", "execution.json")
      const execution = JSON.parse(await readFile(path, "utf8"))
      const finding = execution.condition_findings.find(
        (item: { case_id: string }) => item.case_id === caseId,
      )
      finding.attached[arm] = attached
      finding.observed[arm] = attached ? finding.expected : null
      await writeFile(path, canonical(execution))
      await reclose(output)
      await expect(verifyExternalPairedExchange(output)).rejects.toThrow()
    },
  )

  it.each([
    [
      "a missing file",
      (output: string) => rm(join(output, "paired", "manifest.json")),
      "PAIRED_VERIFY_INPUT_INVALID",
    ],
    [
      "an added file",
      (output: string) => writeFile(join(output, "paired", ".DS_Store"), ""),
      "PAIRED_VERIFY_INPUT_INVALID",
    ],
    [
      "an added file beside the two directories",
      (output: string) => writeFile(join(output, ".DS_Store"), ""),
      "EXTERNAL_PAIRED_EXCHANGE_INVALID",
    ],
  ] as const)("tells what to do about %s", async (_name, change, code) => {
    const { root, output } = await prepared()
    await exportExternalPairedExchange(root, "water-check", output)
    await change(output)
    const refused = await cli(root, output)
    expect(refused).toMatchObject({
      exit: 3,
      result: {
        data: { storage_code: code, remediation: expect.stringMatching(/missing, added,/u) },
      },
    })
    expect(JSON.stringify(refused.result)).not.toContain(output)
    const human = await goppi(root, ["run", "verify-paired", "--input", output], "--human")
    expect(human.stdout).toContain(`refused (${code}, exit 3)\nNext: `)
  })

  it("keeps repeat rows separate from the two planned independent cases", async () => {
    const { root, output } = await prepared("visual", 2)
    await exportExternalPairedExchange(root, "water-check", output)
    const verified = await verifyExternalPairedExchange(output)
    expect(verified).toMatchObject({ row_count: 8, unsupported_units: 8 })
    const rows = (await readFile(join(output, "paired", "rows.jsonl"), "utf8"))
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line))
    expect(new Set(rows.map((row) => row.case_id)).size).toBe(2)
    expect(rows.filter((row) => row.primary_inference)).toHaveLength(4)
    expect(rows.filter((row) => row.repeat_index === 1 && row.primary_inference)).toHaveLength(0)
  })

  it("rejects a reclosed claim that hides a shared fixed-condition mismatch", async () => {
    const { root, output } = await prepared("remote-sensor")
    await exportExternalPairedExchange(root, "water-check", output)
    const path = join(output, "paired", "execution.json")
    const execution = JSON.parse(await readFile(path, "utf8"))
    execution.condition_findings[0].mismatch = false
    await writeFile(path, canonical(execution))
    await reclose(output)
    await expect(verifyExternalPairedExchange(output)).rejects.toThrow()
  })

  it.each([
    "paired/rows.jsonl",
    "paired/execution.json",
    "paired/schema.json",
    "paired/manifest.json",
    "trajectory/trajectory.json",
    "trajectory/schema.json",
    "trajectory/manifest.json",
  ])("rejects a byte change in %s", async (name) => {
    const { root, output } = await prepared()
    await exportExternalPairedExchange(root, "water-check", output)
    const path = join(output, name)
    await writeFile(path, Buffer.concat([await readFile(path), Buffer.from(" ")]))
    await expect(verifyExternalPairedExchange(output)).rejects.toThrow()
    expect((await cli(root, output)).exit).toBe(3)
  })

  it.each([
    [
      "duplicate row",
      async (output: string) => {
        const path = join(output, "paired", "rows.jsonl")
        const lines = (await readFile(path, "utf8")).trimEnd().split("\n")
        const first = lines[0]
        if (first === undefined) throw new Error("fixture row missing")
        lines[1] = first
        await writeFile(path, `${lines.join("\n")}\n`)
      },
    ],
    [
      "native runner profile",
      async (output: string) => {
        const path = join(output, "paired", "execution.json")
        const value = JSON.parse(await readFile(path, "utf8"))
        value.runner.profile = "pi_1_8_0"
        await writeFile(path, canonical(value))
      },
    ],
    [
      "native capture claim",
      async (output: string) => {
        const path = join(output, "trajectory", "trajectory.json")
        const value = JSON.parse(await readFile(path, "utf8"))
        value.claims.native_capture = true
        await writeFile(path, canonical(value))
      },
    ],
    [
      "broken grade join",
      async (output: string) => {
        const path = join(output, "trajectory", "trajectory.json")
        const value = JSON.parse(await readFile(path, "utf8"))
        value.units[0].grade_digest = `sha256:${"0".repeat(64)}`
        await writeFile(path, canonical(value))
      },
    ],
    [
      "native format scope",
      async (output: string) => {
        const path = join(output, "paired", "execution.json")
        const value = JSON.parse(await readFile(path, "utf8"))
        value.format_scope = "terminal_native_paired_run"
        await writeFile(path, canonical(value))
      },
    ],
    [
      "forged recomputed origin",
      async (output: string) => {
        const executionPath = join(output, "paired", "execution.json")
        const execution = JSON.parse(await readFile(executionPath, "utf8"))
        execution.verifier.outcome_origin = "goppi_verifier_recomputed"
        execution.claims.external_judgment_transcribed = false
        await writeFile(executionPath, canonical(execution))
        const rowsPath = join(output, "paired", "rows.jsonl")
        const rows = (await readFile(rowsPath, "utf8"))
          .trimEnd()
          .split("\n")
          .map((line) => JSON.parse(line))
        for (const row of rows) {
          row.verifier.outcome_origin = "goppi_verifier_recomputed"
          row.slot_history.outcome_origin = "goppi_verifier_recomputed"
        }
        await writeFile(rowsPath, `${rows.map((row) => canonicalJson(row)).join("\n")}\n`)
      },
    ],
    [
      "reservation history mismatch",
      async (output: string) => {
        const path = join(output, "paired", "rows.jsonl")
        const rows = (await readFile(path, "utf8"))
          .trimEnd()
          .split("\n")
          .map((line) => JSON.parse(line))
        rows[0].slot_history.reservation_count = 0
        await writeFile(path, `${rows.map((row) => canonicalJson(row)).join("\n")}\n`)
      },
    ],
    [
      "terminal state forgery",
      async (output: string) => {
        const path = join(output, "paired", "rows.jsonl")
        const rows = (await readFile(path, "utf8"))
          .trimEnd()
          .split("\n")
          .map((line) => JSON.parse(line))
        rows[0].slot_history.terminal_state = "not_started"
        await writeFile(path, `${rows.map((row) => canonicalJson(row)).join("\n")}\n`)
      },
    ],
  ] as const)("rejects a reclosed %s claim", async (_name, mutate) => {
    const { root, output } = await prepared()
    await exportExternalPairedExchange(root, "water-check", output)
    await mutate(output)
    await reclose(output)
    await expect(verifyExternalPairedExchange(output)).rejects.toThrow()
    expect((await cli(root, output)).exit).toBe(3)
  })
})
