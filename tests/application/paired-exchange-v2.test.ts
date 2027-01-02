import { createHash } from "node:crypto"
import {
  chmod,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import {
  type ApplicationCommandRequest,
  calculateApplicationCommandResultDigest,
} from "../../src/application/command-contracts.js"
import { renderApplicationCommand } from "../../src/application/command-presentation.js"
import { loadLocalIntegrityKey } from "../../src/application/live-execution/integrity-key.js"
import { loadAuthenticatedNativePairedRun } from "../../src/application/live-execution/paired-run-projection.js"
import { loadLocalRunResult } from "../../src/application/live-execution/run-store.js"
import { executeApplicationCommand } from "../../src/application/orchestration/command-service.js"
import type { PackageMeasurement } from "../../src/application/package-measurement.js"
import {
  calculatePairedManifestDigest,
  isSupportedPairedExchangeSchemaBytesV2,
  PairedRunExchangeExecutionV2Schema,
  pairedAssignmentCommitment,
  pairedExchangeSchemaBytes,
  pairedExchangeSchemaBytesV2,
  pairedFileClaim,
  pairedNotRunReasonAfter,
} from "../../src/application/paired-run-exchange.js"
import {
  exportPairedRun,
  verifyPairedRunExchange,
} from "../../src/application/paired-run-handoff.js"
import { readPairedRunExchange } from "../../src/application/paired-run-verify.js"
import {
  prepareTrajectoryExchangeV2,
  trajectoryManifestDigest,
  trajectorySchemaBytes,
} from "../../src/application/paired-trajectory-exchange.js"
import { runCli } from "../../src/cli/run.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { calculateDirHash } from "../../src/content-addressing/dir-hash.js"
import type { ProducerBuild } from "../../src/contracts/producer-build.js"
import { loadApprovedEvalset } from "../../src/evalset/storage.js"
import {
  StoredArtifactAttestationSchema,
  sealStoredArtifactAttestation,
} from "../../src/measurement/stored-artifact-attestation.js"
import * as projectArtifacts from "../../src/project/artifacts.js"
import { createHeldInClosedPairedTrajectoryFixture } from "./live-execution/paired-trajectory-fixture.js"
import { canaryLocations, runCapturedCli } from "./split-salt-canary.js"

type Json = Record<string, unknown>
const roots: string[] = []
let source: Awaited<ReturnType<typeof createHeldInClosedPairedTrajectoryFixture>>
let plainAssignmentDigest: string
const syntheticBuildVector = JSON.parse(
  await readFile(
    new URL("../../fixtures/conformance/build-dir-hash/vector.json", import.meta.url),
    "utf8",
  ),
) as {
  dir_hash: string
  files: readonly Readonly<{ name: string; content: string; sha256: string }>[]
}
const laterBuildDirHash = calculateDirHash(
  syntheticBuildVector.files.map(({ name, content, sha256: digest }) => ({
    name,
    sha256:
      name === "README.md"
        ? sha256(Buffer.from(`${content}Later synthetic build tree.\n`))
        : digest,
  })),
)
const SEALED_BUILD = producerBuild(syntheticBuildVector.dir_hash)

beforeAll(async () => {
  const project = await temporary("goppi-paired-v2-source-")
  source = await createHeldInClosedPairedTrajectoryFixture({
    projectRoot: project,
    packageMeasurement: packageMeasurement(SEALED_BUILD),
  })
  const approvedDraft = await approvedDraftDigest(project)
  const approved = await loadApprovedEvalset(join(project, "goppi.project.json"), approvedDraft)
  plainAssignmentDigest = approved.partition.assignment_digest
}, 120_000)

afterAll(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("paired exchange v1 remains the default", () => {
  it("pins the 0.0.5 paired schema bytes after the Claude runner extension", () => {
    expect(sha256(pairedExchangeSchemaBytes())).toBe(
      "72dd71c70e6677c774643952bdc52f8a26cb34bd36531c5bf1abfd6a76d27ab8",
    )
    expect(sha256(pairedExchangeSchemaBytesV2("base"))).toBe(
      "4deb9e768f2e31e198955597a78a10dada2da9acbbe712a5c498af198ebc553e",
    )
    expect(sha256(pairedExchangeSchemaBytesV2("extended"))).toBe(
      "97cdae9b91f245ad6562d4fcb816fbfd480c073f1d37d1b7db067a364e74ce54",
    )
    expect(sha256(trajectorySchemaBytes())).toBe(
      "deb84e4b465302e143e5f9b583fd429fac3fb18b69fbeac7414366fce5dcf6ea",
    )
  })

  it.each([
    ["native-pi-v1 outer handoff, JSON", "paired-trajectory/native-pi-v1/", "outer", "json"],
    ["native-pi-v1 outer handoff, human", "paired-trajectory/native-pi-v1/", "outer", "human"],
    ["full-stage-v1 bare closure, JSON", "paired-exchange/full-stage-v1/", "bare", "json"],
  ] as const)(
    "prints the frozen v1 verify-paired output byte for byte: %s",
    async (_name, fixture, layout, format) => {
      const input = await copyV1Fixture(fixture, layout)
      const expectedFile =
        layout === "outer"
          ? `paired-trajectory/native-pi-v1/verify-result.${format === "json" ? "json" : "txt"}.raw`
          : "paired-exchange/full-stage-v1-verify-result.json.raw"
      const template = (await readFile(fixtureUrl(expectedFile), "utf8")).replaceAll(
        "<INPUT>",
        input,
      )
      const stdout = await cli(["run", "verify-paired", "--input", input, `--${format}`], tmpdir())
      if (format === "human") {
        expect(stdout).toBe(template)
        return
      }
      const expected = JSON.parse(template.replace('"<CONTENT_DIGEST>"', '"sha256:"')) as Json
      const { content_digest: _placeholder, ...payload } = expected
      const digest = calculateApplicationCommandResultDigest(payload as never)
      expect(stdout).toBe(template.replace("<CONTENT_DIGEST>", digest))
    },
  )

  it("exports v1 when no exchange format is selected", async () => {
    const output = join(await temporary("goppi-paired-v1-default-"), "exchange")
    const exported = await exportPairedRun({
      projectRoot: source.projectRoot,
      alias: source.alias,
      outputRoot: output,
    })
    expect(exported).toMatchObject({ format: "v1", trajectory: { format: "v1" } })
    expect(exported).not.toHaveProperty("assignment_binding")
    const execution = await readJson(join(output, "paired", "execution.json"))
    expect(execution["schema"]).toBe("goppi.paired_run_exchange.execution.v1")
    expect((execution["stages"] as unknown[]).length).toBe(2)
    expect(await readFile(join(output, "paired", "execution.json"), "utf8")).toContain(
      plainAssignmentDigest,
    )
  }, 60_000)
})

describe("paired exchange v2", () => {
  let v2: Awaited<ReturnType<typeof exportV2>>
  beforeAll(async () => {
    v2 = await exportV2()
  }, 60_000)

  it("refuses v2 projection when an executed stage record is missing", async () => {
    const v1Before = await exportV1Bytes()
    const prepared = await firstPreparedStageRecord()
    try {
      await rm(prepared.path)
      await expect(exportV1Bytes()).resolves.toEqual(v1Before)
      await expect(loadV2Projection()).rejects.toMatchObject({
        code: "PAIRED_EXPORT_SOURCE_INVALID",
      })
    } finally {
      await writeFile(prepared.path, prepared.bytes, { mode: 0o600 })
    }
  })

  it("refuses a forged HMAC on an executed stage record", async () => {
    const v1Before = await exportV1Bytes()
    const prepared = await firstPreparedStageRecord()
    const { authentication_tag: _tag, content_digest: _digest, ...unsigned } = prepared.attestation
    const wrongKey = Uint8Array.from(prepared.key)
    wrongKey[0] = (wrongKey[0] ?? 0) ^ 0xff
    const forged = sealStoredArtifactAttestation(unsigned, wrongKey)
    try {
      await writePreparedStageAttestation(prepared, forged)
      await expect(exportV1Bytes()).resolves.toEqual(v1Before)
      await expect(loadV2Projection()).rejects.toMatchObject({
        code: "PAIRED_EXPORT_SOURCE_INVALID",
      })
    } finally {
      await writeFile(prepared.path, prepared.bytes, { mode: 0o600 })
    }
  })

  it("refuses a valid HMAC whose stage ledger does not match the run", async () => {
    const v1Before = await exportV1Bytes()
    const prepared = await firstPreparedStageRecord()
    const { authentication_tag: _tag, content_digest: _digest, ...unsigned } = prepared.attestation
    const oneLedger = `sha256:${"b".repeat(64)}`
    const wrongLedger =
      prepared.attestation.ledger_digest === oneLedger ? `sha256:${"c".repeat(64)}` : oneLedger
    const mismatched = sealStoredArtifactAttestation(
      { ...unsigned, ledger_digest: wrongLedger },
      prepared.key,
    )
    try {
      await writePreparedStageAttestation(prepared, mismatched)
      await expect(exportV1Bytes()).resolves.toEqual(v1Before)
      await expect(loadV2Projection()).rejects.toMatchObject({
        code: "PAIRED_EXPORT_SOURCE_INVALID",
      })
    } finally {
      await writeFile(prepared.path, prepared.bytes, { mode: 0o600 })
    }
  })

  it("charges the v2-only local stage seals to the shared byte budget", async () => {
    const sharedReadBytes = await projectionSourceReadBytes()
    expect(sharedReadBytes).toBeGreaterThan(0)
    const unmodifiedV1 = await exportV1Bytes()
    await expect(exportV1Bytes({ maxSourceBytes: sharedReadBytes })).resolves.toEqual(unmodifiedV1)
    await expect(loadV2Projection({ maxSourceBytes: sharedReadBytes })).rejects.toMatchObject({
      code: "PAIRED_EXPORT_LIMIT_EXCEEDED",
    })
  })

  it("checks the cooperative deadline on the v2-only local stage seal read", async () => {
    const v1Before = await exportV1Bytes()
    let now = 0
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now)
    const readProject = projectArtifacts.readProjectFile
    const readSpy = vi
      .spyOn(projectArtifacts, "readProjectFile")
      .mockImplementation(async (root, path, options) => {
        if (String(path).includes("local-stages")) now = 30_001
        return readProject(root, path, options)
      })
    try {
      await expect(exportV1Bytes({ maxReadMs: 1 })).resolves.toEqual(v1Before)
      now = 0
      await expect(loadV2Projection({ maxReadMs: 1 })).rejects.toMatchObject({
        code: "PAIRED_EXPORT_LIMIT_EXCEEDED",
        cause: { message: "LOCAL_STAGE_READ_LIMIT_EXCEEDED" },
      })
      expect(readSpy.mock.calls.some(([, path]) => String(path).includes("local-stages"))).toBe(
        true,
      )
    } finally {
      readSpy.mockRestore()
      clock.mockRestore()
    }
  })

  it("records the export build and the authenticated build that sealed each executed stage", async () => {
    const execution = await readJson(join(v2.output, "paired", "execution.json"))
    const expected = {
      record_state: "recorded",
      package_name: "goppi",
      package_version: "0.1.0",
      build_digest: { dirHash: syntheticBuildVector.dir_hash },
      build_digest_unavailable_reason: null,
      identity_assurance: "self_reported",
    }
    expect(execution["export_build"]).toEqual(expected)
    expect((execution["source"] as Json)["runner_declaration"]).toMatchObject({
      thinking_level_source: "not_sent",
    })
    expect((execution["stages"] as Json[]).map((stage) => stage["stage_build"])).toEqual([
      expected,
      expected,
      null,
    ])
  })

  it("reports a v1 stage seal as not recorded in execution.v2", async () => {
    const key = await loadLocalIntegrityKey(source.projectRoot, { create: false })
    const result = await loadLocalRunResult(source.projectRoot, source.alias, key)
    const artifact = result.cycle.stage_artifacts[0]
    if (artifact === undefined) throw new Error("missing first fixture stage")
    const preparedPath = join(
      source.projectRoot,
      `.goppi/runs/${artifact.run_id.slice(7)}/local-stages/${artifact.stage}/${artifact.stage_input_digest.slice(7)}.json`,
    )
    const original = await readFile(preparedPath, "utf8")
    const prepared = JSON.parse(original) as Json
    const attestation = sealStoredArtifactAttestation(
      {
        schema: "goppi.stored_artifact_attestation.v1",
        run_id: artifact.run_id,
        stage: artifact.stage,
        stage_input_digest: artifact.stage_input_digest,
        artifact_digest: artifact.content_digest,
        ledger_digest: result.reservation.execution_identity_digest,
      },
      key,
    )
    try {
      await writeFile(preparedPath, `${canonicalJson({ ...prepared, attestation })}\n`, {
        mode: 0o600,
      })
      const legacy = await exportV2()
      const execution = await readJson(join(legacy.output, "paired", "execution.json"))
      expect((execution["stages"] as Json[])[0]?.["stage_build"]).toEqual({
        record_state: "not_recorded",
        package_name: null,
        package_version: null,
        build_digest: null,
        build_digest_unavailable_reason: null,
        identity_assurance: null,
      })
    } finally {
      await writeFile(preparedPath, original, { mode: 0o600 })
    }
  }, 60_000)

  it("keeps the sealed stage build distinct from a later export build", async () => {
    const later = await exportV2(laterBuildDirHash)
    const execution = await readJson(join(later.output, "paired", "execution.json"))
    expect(execution["export_build"]).toMatchObject({
      record_state: "recorded",
      build_digest: { dirHash: laterBuildDirHash },
    })
    expect((execution["stages"] as Json[]).map((stage) => stage["stage_build"])).toMatchObject([
      { record_state: "recorded", build_digest: { dirHash: syntheticBuildVector.dir_hash } },
      { record_state: "recorded", build_digest: { dirHash: syntheticBuildVector.dir_hash } },
      null,
    ])
  })

  it("records every planned stage with its producer classification and a closed not-run reason", async () => {
    expect(v2.result).toMatchObject({
      schema: "goppi.paired_run_export_result.v2",
      format: "v2",
      row_count: 48,
      trajectory: { format: "v2", status: "exported" },
      assignment_binding: { commitment_profile: "salted_length_prefixed_sha256_v1" },
      assignment_salt: "written_outside_exchange",
      split_salt: { origin: "synthetic_fixture_fixed", limitations: ["split_salt_guessable"] },
    })
    const execution = await readJson(join(v2.output, "paired", "execution.json"))
    expect(execution["schema"]).toBe("goppi.paired_run_exchange.execution.v2")
    const stages = execution["stages"] as Json[]
    expect(stages.map((stage) => [stage["stage"], stage["execution_status"]])).toEqual([
      ["same_batch", "evaluated"],
      ["held_in", "closed"],
      ["held_out", "not_run"],
    ])
    expect(stages.every((stage) => stage["planned"] === true)).toBe(true)
    expect(stages[0]).toMatchObject({
      classification: "screened",
      not_run_reason: null,
      exported_row_count: 48,
    })
    expect(stages[0]?.["decision_digest"]).toMatch(/^sha256:[0-9a-f]{64}$/u)
    expect(stages[1]).toMatchObject({
      classification: "indeterminate",
      not_run_reason: null,
      decision_digest: null,
      stop_reason: "partial",
      reason_code: "partial_stage",
    })
    expect(stages[2]).toEqual({
      execution_status: "not_run",
      stage: "held_out",
      split: "confirm",
      planned: true,
      not_run_reason: "earlier_stage_partial_stop",
      classification: "not_evaluated",
      decision_digest: null,
      planned_case_count: 12,
      authenticated_repeat_count: 0,
      exported_row_count: 0,
      stage_build: null,
    })
    expect(execution["counts"]).toEqual({
      stage_artifact_count: 2,
      evaluated_stage_count: 1,
      closed_stage_count: 1,
      not_run_stage_count: 1,
      planned_stage_case_count_total: 36,
      authenticated_repeat_count_total: 2,
      row_count: 48,
    })
    const executionSource = execution["source"] as Json
    expect(executionSource["runner_declaration"]).toEqual({
      provider: "openai_compatible",
      model: "example-model-1",
      thinking_level: null,
      thinking_level_source: "not_sent",
      profile: "pi_1_8_0",
      identity_assurance: "declared",
    })
    expect(executionSource["assignment_binding"]).toEqual({
      commitment_profile: "salted_length_prefixed_sha256_v1",
    })
    expect(executionSource["split_salt"]).toEqual({
      origin: "synthetic_fixture_fixed",
      limitations: ["split_salt_guessable"],
    })
    const rows = (await readFile(join(v2.output, "paired", "rows.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Json)
    expect(rows.every((row) => row["schema"] === "goppi.paired_run_exchange.row.v2")).toBe(true)
    expect(rows.some((row) => row["stage"] !== "same_batch")).toBe(false)
  })

  it("commits the assignment digest identically in the source, every row and every trajectory context", async () => {
    const execution = await readJson(join(v2.output, "paired", "execution.json"))
    const commitment = (execution["source"] as Json)["assignment_digest"]
    expect(commitment).toMatch(/^sha256:[0-9a-f]{64}$/u)
    expect(commitment).not.toBe(plainAssignmentDigest)
    expect(v2.result.assignment_binding?.assignment_commitment).toBe(commitment)
    const rows = (await readFile(join(v2.output, "paired", "rows.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Json)
    expect(new Set(rows.map((row) => row["assignment_digest"]))).toEqual(new Set([commitment]))
    const trajectory = await readJson(join(v2.output, "trajectory", "trajectory.json"))
    expect(trajectory["schema"]).toBe("goppi.paired_trajectory_exchange.document.v2")
    expect(trajectory["assignment_binding"]).toEqual({
      commitment_profile: "salted_length_prefixed_sha256_v1",
    })
    const contexts = (trajectory["units"] as Json[]).map((unit) => unit["context"] as Json)
    expect(contexts).toHaveLength(4)
    expect(new Set(contexts.map((context) => context["assignment_digest"]))).toEqual(
      new Set([commitment]),
    )
    for (const child of ["paired", "trajectory"])
      for (const name of await readdir(join(v2.output, child))) {
        const text = await readFile(join(v2.output, child, name), "utf8")
        expect(text).not.toContain(plainAssignmentDigest)
        expect(text).not.toContain(plainAssignmentDigest.slice("sha256:".length))
      }

    expect((await lstat(v2.saltOutput)).mode & 0o777).toBe(0o700)
    expect(await readdir(v2.saltOutput)).toEqual(["assignment-salt.json"])
    const saltPath = join(v2.saltOutput, "assignment-salt.json")
    expect((await lstat(saltPath)).mode & 0o777).toBe(0o600)
    const saltText = await readFile(saltPath, "utf8")
    const salt = JSON.parse(saltText) as Json
    expect(saltText).toBe(`${canonicalJson(salt)}\n`)
    expect(Object.keys(salt).sort()).toEqual(["assignment_commitment", "salt", "schema"])
    expect(salt["schema"]).toBe("goppi.paired_run_exchange_assignment_salt.v1")
    expect(salt["assignment_commitment"]).toBe(commitment)
    const saltBytes = Buffer.from(String(salt["salt"]), "base64")
    expect(saltBytes.byteLength).toBe(32)
    expect(pairedAssignmentCommitment(saltBytes, plainAssignmentDigest)).toBe(commitment)
  })

  it("verifies v2 with the unchanged verification result fields and only the format value extended", async () => {
    const result = await verifyPairedRunExchange({ inputRoot: v2.output })
    expect(result).toMatchObject({
      schema: "goppi.paired_run_verification_result.v2",
      status: "valid",
      layout: "paired_trajectory_handoff",
      format: "v2",
      format_scope: "terminal_native_paired_run",
      cycle_status: "stopped",
      row_count: 48,
      trajectory: { status: "valid", format: "v2" },
      integrity_scope: "self_consistent_content_closure",
      authenticity: "content_digest_only",
      privacy_status: "private_defaults_match",
    })
    const v1Fields = Object.keys(
      await verifyPairedRunExchange({
        inputRoot: await copyV1Fixture("paired-trajectory/native-pi-v1/", "outer"),
      }),
    )
    expect(Object.keys(result)).toEqual(v1Fields)
    await expect(
      verifyPairedRunExchange({ inputRoot: join(v2.output, "paired") }),
    ).resolves.toMatchObject({
      layout: "bare_paired",
      format: "v2",
      trajectory: { status: "not_supplied" },
    })
  })

  it("verifies a missing row in a current v2 closure and rereads it without changes", async () => {
    const copy = await copyExchange(v2.output)
    await rewritePaired(join(copy, "paired"), (execution, rows) => ({
      execution,
      rows: rows.map((row, index) =>
        index === 0
          ? {
              ...row,
              result: {
                status: "missing",
                verifier_value: null,
                scored_value: null,
                reason: "infra",
              },
            }
          : row,
      ),
    }))
    const paired = join(copy, "paired")
    const first = await verifyPairedRunExchange({ inputRoot: paired })
    expect(first).toMatchObject({ status: "valid", format: "v2" })
    expect(await verifyPairedRunExchange({ inputRoot: paired })).toEqual(first)
    const rows = await readFile(join(paired, "rows.jsonl"), "utf8")
    expect((JSON.parse(rows.split("\n")[0] ?? "{}") as Json)["result"]).toMatchObject({
      status: "missing",
      reason: "infra",
    })
  })

  it("requires coherent build records, split-salt limits and runner thinking source", async () => {
    const execution = await readJson(join(v2.output, "paired", "execution.json"))
    expect(PairedRunExchangeExecutionV2Schema.safeParse(execution).success).toBe(true)
    const { export_build: _exportBuild, ...withoutExportBuild } = execution
    expect(PairedRunExchangeExecutionV2Schema.safeParse(withoutExportBuild).success).toBe(false)
    const stages = execution["stages"] as Json[]
    const notRun = stages[2]
    expect(notRun).toMatchObject({ stage_build: null })
    expect(
      PairedRunExchangeExecutionV2Schema.safeParse(
        withStage(execution, 2, { stage_build: stages[0]?.["stage_build"] }),
      ).success,
    ).toBe(false)
    const source = execution["source"] as Json
    const declaration = source["runner_declaration"] as Json
    const accepts = (thinking_level: string | null, thinking_level_source: string | null) =>
      PairedRunExchangeExecutionV2Schema.safeParse(
        withSource(execution, {
          runner_declaration: { ...declaration, thinking_level, thinking_level_source },
        }),
      ).success
    expect(accepts(null, "not_sent")).toBe(true)
    expect(accepts("low", "plan")).toBe(true)
    expect(accepts("max", "runner_default")).toBe(true)
    expect(accepts("low", "runner_default")).toBe(false)
    expect(accepts("low", "not_sent")).toBe(false)
    expect(accepts(null, "plan")).toBe(false)
    expect(accepts(null, "runner_default")).toBe(false)
    expect(accepts(null, null)).toBe(false)
    expect(
      PairedRunExchangeExecutionV2Schema.safeParse(
        withSource(execution, {
          split_salt: { origin: "csprng_generated", limitations: ["split_salt_guessable"] },
        }),
      ).success,
    ).toBe(false)
  })

  it("names each not-run reason from the stage that stopped the cycle", () => {
    const evaluated = (classification: string) => ({
      execution_status: "evaluated",
      classification,
    })
    const closed = (stop_reason: string) => ({ execution_status: "closed", stop_reason })
    expect(pairedNotRunReasonAfter(evaluated("rejected") as never)).toBe("earlier_stage_rejected")
    expect(pairedNotRunReasonAfter(evaluated("indeterminate") as never)).toBe(
      "earlier_stage_indeterminate",
    )
    expect(pairedNotRunReasonAfter(evaluated("screened") as never)).toBeUndefined()
    expect(pairedNotRunReasonAfter(closed("partial") as never)).toBe("earlier_stage_partial_stop")
    expect(pairedNotRunReasonAfter(closed("budget") as never)).toBe("earlier_stage_budget_stop")
    expect(pairedNotRunReasonAfter(closed("hard_failure") as never)).toBe(
      "earlier_stage_hard_failure",
    )
  })

  it("declares no model for the deterministic runner and a complete model for a Pi runner", async () => {
    const execution = await readJson(join(v2.output, "paired", "execution.json"))
    const source = execution["source"] as Json
    const runner = source["runner"] as Json
    const parse = (runnerProfile: string, declaration: Json) =>
      PairedRunExchangeExecutionV2Schema.safeParse({
        ...execution,
        source: {
          ...source,
          runner: { ...runner, profile: runnerProfile },
          runner_declaration: declaration,
        },
      }).success
    const none = {
      provider: null,
      model: null,
      thinking_level: null,
      thinking_level_source: null,
      profile: "deterministic_node_conformance",
      identity_assurance: "declared",
    }
    expect(parse("deterministic_node_conformance", none)).toBe(true)
    expect(parse("deterministic_node_conformance", { ...none, model: "example-model-1" })).toBe(
      false,
    )
    const declared = source["runner_declaration"] as Json
    expect(parse("pi_1_8_0", declared)).toBe(true)
    expect(parse("pi_1_8_0", { ...declared, model: null })).toBe(false)
    expect(parse("pi_1_8_0", { ...declared, identity_assurance: "verified" })).toBe(false)
    expect(parse("pi_1_8_0", { ...declared, model: "api_key-example" })).toBe(false)
  })

  it("refuses at export a trajectory context whose runner differs from the declaration", async () => {
    const paired = await readPairedRunExchange({ inputRoot: join(v2.output, "paired") })
    const document = await readJson(join(v2.output, "trajectory", "trajectory.json"))
    const units = (document["units"] as Json[]).map((unit) => ({
      ...unit,
      context: {
        ...(unit["context"] as Json),
        assignment_digest: plainAssignmentDigest,
        runner_model: "example-model-2",
      },
    }))
    expect(() =>
      prepareTrajectoryExchangeV2(paired as never, units as never, plainAssignmentDigest),
    ).toThrow("PAIRED_TRAJECTORY_BINDING_INVALID")
    const matching = units.map((unit) => ({
      ...unit,
      context: { ...unit.context, runner_model: "example-model-1" },
    }))
    expect(
      prepareTrajectoryExchangeV2(paired as never, matching as never, plainAssignmentDigest).bytes[
        "trajectory.json"
      ],
    ).toEqual(await readFile(join(v2.output, "trajectory", "trajectory.json")))
  })

  it.each([
    [
      "runner model mismatch",
      "PAIRED_TRAJECTORY_BINDING_INVALID",
      (doc: Json) => setContexts(doc, { runner_model: "example-model-2" }),
    ],
    [
      "runner profile mismatch",
      "PAIRED_TRAJECTORY_BINDING_INVALID",
      (doc: Json) => setContexts(doc, { runner_profile: "pi_1_3_0" }),
    ],
    [
      "trajectory binding marker missing",
      "assignment_binding",
      (doc: Json) => delete doc["assignment_binding"],
    ],
    [
      "trajectory assignment differs from the source commitment",
      "PAIRED_TRAJECTORY_BINDING_INVALID",
      (doc: Json) => setContexts(doc, { assignment_digest: `sha256:${"e".repeat(64)}` }),
    ],
    [
      "unknown trajectory commitment profile",
      "commitment_profile",
      (doc: Json) => {
        doc["assignment_binding"] = { commitment_profile: "plain_sha256" }
      },
    ],
  ])("refuses a recomputed v2 trajectory with %s", async (_name, rule, mutate) => {
    const copy = await copyExchange(v2.output)
    await rewriteTrajectory(copy, mutate)
    expect(await refusalCause(verifyPairedRunExchange({ inputRoot: copy }))).toContain(rule)
  })

  it.each([
    [
      "rows in a not-run stage",
      "PAIRED_EXCHANGE_SOURCE_CLAIM_INVALID",
      (execution: Json, rows: Json[]) => ({
        execution,
        rows: [...rows, { ...rows[0], stage: "held_out", split: "confirm" }],
      }),
    ],
    [
      "an unknown not-run reason",
      "not_run_reason",
      (execution: Json, rows: Json[]) => ({
        execution: withStage(execution, 2, { not_run_reason: "operator_paused" }),
        rows,
      }),
    ],
    [
      "a not-run reason that contradicts the stopping stage",
      "paired export v2 stage inventory mismatch",
      (execution: Json, rows: Json[]) => ({
        execution: withStage(execution, 2, { not_run_reason: "earlier_stage_budget_stop" }),
        rows,
      }),
    ],
    [
      "an unknown classification",
      "classification",
      (execution: Json, rows: Json[]) => ({
        execution: withStage(execution, 0, { classification: "promising" }),
        rows,
      }),
    ],
    [
      "a not-run stage with a classification",
      "classification",
      (execution: Json, rows: Json[]) => ({
        execution: withStage(execution, 2, { classification: "rejected" }),
        rows,
      }),
    ],
    [
      "a missing execution binding marker",
      "assignment_binding",
      (execution: Json, rows: Json[]) => ({
        execution: withSource(execution, { assignment_binding: undefined }),
        rows,
      }),
    ],
    [
      "an unknown execution commitment profile",
      "commitment_profile",
      (execution: Json, rows: Json[]) => ({
        execution: withSource(execution, {
          assignment_binding: { commitment_profile: "plain_sha256" },
        }),
        rows,
      }),
    ],
    [
      "a malformed assignment commitment",
      "assignment_digest",
      (execution: Json, rows: Json[]) => {
        const malformed = `sha256:${"E".repeat(64)}`
        return {
          execution: withSource(execution, { assignment_digest: malformed }),
          rows: rows.map((row) => ({ ...row, assignment_digest: malformed })),
        }
      },
    ],
    [
      "a row assignment that differs from the source commitment",
      "PAIRED_EXCHANGE_ROW_BINDING",
      (execution: Json, rows: Json[]) => ({
        execution,
        rows: rows.map((row, index) =>
          index === 0 ? { ...row, assignment_digest: `sha256:${"e".repeat(64)}` } : row,
        ),
      }),
    ],
    [
      "a declaration for another runner profile",
      "paired export v2 runner declaration mismatch",
      (execution: Json, rows: Json[]) => ({
        execution: withSource(execution, {
          runner_declaration: {
            ...((execution["source"] as Json)["runner_declaration"] as Json),
            profile: "pi_1_3_0",
          },
        }),
        rows,
      }),
    ],
    [
      "a missing runner declaration",
      "runner_declaration",
      (execution: Json, rows: Json[]) => ({
        execution: withSource(execution, { runner_declaration: undefined }),
        rows,
      }),
    ],
  ])("refuses a recomputed v2 paired closure with %s", async (_name, rule, mutate) => {
    const copy = await copyExchange(v2.output)
    await rewritePaired(join(copy, "paired"), mutate)
    expect(
      await refusalCause(verifyPairedRunExchange({ inputRoot: join(copy, "paired") })),
    ).toContain(rule)
  })

  it("refuses a v2 trajectory beside a v1 paired closure and the reverse", async () => {
    const v1Root = join(await temporary("goppi-paired-mixed-"), "v1")
    await exportPairedRun({
      projectRoot: source.projectRoot,
      alias: source.alias,
      outputRoot: v1Root,
    })
    const mixed = await copyExchange(v2.output)
    await rm(join(mixed, "trajectory"), { recursive: true })
    await cp(join(v1Root, "trajectory"), join(mixed, "trajectory"), { recursive: true })
    expect(await refusalCause(verifyPairedRunExchange({ inputRoot: mixed }))).toContain(
      "goppi.paired_trajectory_exchange.document.v2",
    )
    const reverse = await copyExchange(v1Root)
    await rm(join(reverse, "trajectory"), { recursive: true })
    await cp(join(v2.output, "trajectory"), join(reverse, "trajectory"), { recursive: true })
    expect(await refusalCause(verifyPairedRunExchange({ inputRoot: reverse }))).toContain(
      "goppi.paired_trajectory_exchange.document.v1",
    )
  }, 60_000)

  it("refuses unusable salt destinations before writing either directory", async () => {
    const parent = await temporary("goppi-paired-v2-salt-")
    const output = join(parent, "exchange")
    const occupied = join(parent, "occupied")
    await mkdir(occupied, { mode: 0o700 })
    for (const assignmentSaltOutput of [
      "relative-salt",
      `${parent}/sub/../salt`,
      output,
      join(output, "salt"),
      occupied,
      join(source.projectRoot, "salt-inside-project"),
    ]) {
      await expect(
        exportPairedRun({
          projectRoot: source.projectRoot,
          alias: source.alias,
          outputRoot: output,
          exchangeFormat: "v2",
          assignmentSaltOutput,
        }),
      ).rejects.toMatchObject({ code: "PAIRED_EXPORT_SALT_OUTPUT_INVALID" })
      await expect(lstat(output)).rejects.toMatchObject({ code: "ENOENT" })
    }
    expect(await readdir(occupied)).toEqual([])
    await expect(lstat(join(source.projectRoot, "salt-inside-project"))).rejects.toMatchObject({
      code: "ENOENT",
    })
    const locked = join(parent, "locked")
    await mkdir(locked, { mode: 0o500 })
    await expect(
      exportPairedRun({
        projectRoot: source.projectRoot,
        alias: source.alias,
        outputRoot: join(locked, "exchange"),
        exchangeFormat: "v2",
        assignmentSaltOutput: join(parent, "locked-salt"),
      }),
    ).rejects.toMatchObject({ code: "PAIRED_EXPORT_OUTPUT_INVALID" })
    await expect(lstat(join(parent, "locked-salt"))).rejects.toMatchObject({ code: "ENOENT" })
    await chmod(locked, 0o700)
  }, 60_000)

  it("writes the salt before the exchange and leaves no complete exchange without it", async () => {
    const parent = await temporary("goppi-paired-v2-order-")
    const output = join(parent, "exchange")
    const assignmentSaltOutput = join(parent, "salt")
    const order: string[] = []
    await expect(
      exportPairedRun(
        {
          projectRoot: source.projectRoot,
          alias: source.alias,
          outputRoot: output,
          exchangeFormat: "v2",
          assignmentSaltOutput,
        },
        {
          afterAssignmentSaltWrite: () => {
            order.push("salt")
          },
          beforeWrite: (name) => {
            order.push(name)
            if (name === "paired/manifest.json") throw new Error("synthetic interruption")
          },
        },
      ),
    ).rejects.toMatchObject({ code: "PAIRED_EXPORT_OUTPUT_INVALID" })
    expect(order[0]).toBe("salt")
    expect(await readdir(assignmentSaltOutput)).toEqual(["assignment-salt.json"])
    await expect(lstat(join(output, "paired", "manifest.json"))).rejects.toMatchObject({
      code: "ENOENT",
    })
    const changed = join(parent, "changed-salt")
    await expect(
      exportPairedRun(
        {
          projectRoot: source.projectRoot,
          alias: source.alias,
          outputRoot: join(parent, "exchange-two"),
          exchangeFormat: "v2",
          assignmentSaltOutput: changed,
        },
        {
          afterAssignmentSaltWrite: () => chmod(join(changed, "assignment-salt.json"), 0o644),
        },
      ),
    ).rejects.toMatchObject({ code: "PAIRED_EXPORT_SALT_OUTPUT_INVALID" })
    await expect(lstat(join(parent, "exchange-two"))).rejects.toMatchObject({ code: "ENOENT" })
  }, 60_000)

  it("selects v2 only with both explicit CLI options", async () => {
    const parent = await temporary("goppi-paired-v2-cli-")
    const output = join(parent, "exchange")
    const salt = join(parent, "salt")
    const exported = await executeApplicationCommand(
      runRequest(source.projectRoot, [
        "export-paired",
        "--run",
        source.alias,
        "--output",
        output,
        "--exchange-format",
        "v2",
        "--assignment-salt-output",
        salt,
      ]),
    )
    expect(exported).toMatchObject({
      status: "success",
      data: { format: "v2", assignment_salt: "written_outside_exchange" },
    })
    expect(renderApplicationCommand(exported)).toContain(
      "\nEvaluation-set split salt: fixed by the synthetic fixture spec (public by design)\nLimitation: split_salt_guessable - the split_policy_digest that exports publish lets a reader guess this salt and compute the split of any guessed case ID. A new evaluation set drafted without split_policy.salt gets a generated salt.\nAssignment commitment: ",
    )
    const human = await cli(["run", "verify-paired", "--input", output, "--human"], tmpdir())
    expect(human).toContain("Format: v2\n")
    for (const args of [
      ["--exchange-format", "v2"],
      ["--assignment-salt-output", join(parent, "salt-only")],
      ["--exchange-format", "v1", "--assignment-salt-output", join(parent, "salt-v1")],
      ["--exchange-format", "v3"],
      ["--exchange-format", "v4"],
      ["--exchange-format", "v5", "--assignment-salt-output", join(parent, "salt-v5")],
      ["--exchange-format", "v2", "--assignment-salt-output", "relative-salt"],
      ["--exchange-format"],
    ]) {
      const refused = await executeApplicationCommand(
        runRequest(source.projectRoot, [
          "export-paired",
          "--run",
          source.alias,
          "--output",
          join(parent, "refused"),
          ...args,
        ]),
      )
      expect(refused).toMatchObject({
        status: "refused",
        code: "COMMAND_INPUT_INVALID",
        data: { application_code: "CLI_USAGE_INVALID" },
      })
    }
    expect((await readdir(parent)).sort()).toEqual(["exchange", "salt"])
  }, 60_000)

  it.each(["v3", "v4"])(
    "refuses %s without its required plan before writing anything",
    async (format) => {
      const parent = await temporary("goppi-paired-v3-without-plan-")
      const refused = await executeApplicationCommand(
        runRequest(source.projectRoot, [
          "export-paired",
          "--run",
          source.alias,
          "--output",
          join(parent, "exchange"),
          "--exchange-format",
          format,
          "--assignment-salt-output",
          join(parent, "salt"),
        ]),
      )
      expect(refused).toMatchObject({
        status: "refused",
        data: { storage_code: "PAIRED_EXPORT_UNSUPPORTED_SOURCE" },
      })
      expect(await readdir(parent)).toEqual([])
    },
  )

  it("writes the default v1 bytes when v1 is named explicitly", async () => {
    const parent = await temporary("goppi-paired-v1-named-")
    const runExport = async (output: string, format: readonly string[]) =>
      executeApplicationCommand(
        runRequest(source.projectRoot, [
          "export-paired",
          "--run",
          source.alias,
          "--output",
          output,
          ...format,
        ]),
      )
    const implicit = await runExport(join(parent, "implicit"), [])
    const named = await runExport(join(parent, "named"), ["--exchange-format", "v1"])
    expect(named).toMatchObject({ status: "success", data: { format: "v1" } })
    expect(named.data).not.toHaveProperty("assignment_salt")
    const relocated = JSON.parse(
      JSON.stringify(named.data).replaceAll(join(parent, "named"), join(parent, "implicit")),
    )
    expect(relocated).toEqual(implicit.data)
    for (const child of ["paired", "trajectory"])
      for (const name of await readdir(join(parent, "implicit", child)))
        expect(await readFile(join(parent, "named", child, name))).toEqual(
          await readFile(join(parent, "implicit", child, name)),
        )
  }, 60_000)

  it("tells a person what to do about an unusable v2 salt destination and leaves v1 refusals as they were", async () => {
    const parent = await temporary("goppi-paired-v2-salt-guidance-")
    const occupied = join(parent, "occupied")
    await mkdir(occupied, { mode: 0o700 })
    const v2Args = [
      "run",
      "export-paired",
      "--run",
      source.alias,
      "--output",
      join(parent, "exchange"),
      "--exchange-format",
      "v2",
      "--assignment-salt-output",
      occupied,
    ]
    expect(await cli([...v2Args, "--human"], source.projectRoot)).toBe(
      [
        "goppi run: refused (PAIRED_EXPORT_SALT_OUTPUT_INVALID, exit 3)",
        "Next: Use a fresh normalized absolute --assignment-salt-output directory outside the source project, under an existing writable parent and different from --output. Goppi writes the private salt there before the exchange and never overwrites a path; preserve any salt directory an interrupted export left and choose fresh paths for both.",
        "",
      ].join("\n"),
    )
    expect(JSON.parse(await cli([...v2Args, "--json"], source.projectRoot))).toMatchObject({
      status: "refused",
      code: "COMMAND_FAILED",
      exit_code: 3,
      data: { storage_code: "PAIRED_EXPORT_SALT_OUTPUT_INVALID" },
    })
    const v1Args = ["run", "export-paired", "--run", source.alias, "--output", occupied]
    expect(await cli([...v1Args, "--human"], source.projectRoot)).toBe(
      "goppi run: refused (COMMAND_FAILED, exit 3)\n",
    )
    const v1Json = JSON.parse(await cli([...v1Args, "--json"], source.projectRoot)) as Json
    expect(v1Json["data"]).toEqual({ storage_code: "PAIRED_EXPORT_OUTPUT_INVALID" })
    expect(await readdir(parent)).toEqual(["occupied"])
  }, 60_000)
})

describe("paired exchange v2 conformance fixtures", () => {
  const historical = new URL("../../fixtures/conformance/paired-exchange-v2/", import.meta.url)
  const rejections = new URL(
    "../../fixtures/conformance/paired-exchange-v2-rejections/",
    import.meta.url,
  )

  it("accepts only the two current v2 schemas", async () => {
    const prior = await readFile(new URL("paired/schema.json", historical))
    const changed = Buffer.from(prior)
    changed[0] = 0x5b
    expect(isSupportedPairedExchangeSchemaBytesV2(prior)).toBe(false)
    for (const variant of ["base", "extended"] as const)
      expect(isSupportedPairedExchangeSchemaBytesV2(pairedExchangeSchemaBytesV2(variant))).toBe(
        true,
      )
    expect(isSupportedPairedExchangeSchemaBytesV2(changed)).toBe(false)
  })

  it("keeps the prior fixture intact and refuses its old schema", async () => {
    const identities = JSON.parse(
      await readFile(new URL("identities.json", historical), "utf8"),
    ) as {
      source_assignment_digest: string
      paired_manifest_content_digest: string
      members: { path: string; bytes: number; sha256: string }[]
      assignment_salt: { path: string; bytes: number; sha256: string }
    }
    for (const member of [...identities.members, identities.assignment_salt]) {
      const bytes = await readFile(new URL(member.path, historical))
      expect({ bytes: bytes.byteLength, sha256: `sha256:${sha256(bytes)}` }).toEqual({
        bytes: member.bytes,
        sha256: member.sha256,
      })
    }
    const input = await copyGolden(historical)
    await expect(verifyPairedRunExchange({ inputRoot: input })).rejects.toMatchObject({
      code: "PAIRED_VERIFY_EXCHANGE_INVALID",
    })
  })

  it("verifies a current producer export and recomputes its commitment from the separate salt", async () => {
    const { output: input, saltOutput } = await exportV2()
    const result = await verifyPairedRunExchange({ inputRoot: input })
    expect(result).toMatchObject({
      format: "v2",
      cycle_status: "stopped",
      row_count: 48,
      trajectory: { status: "valid", format: "v2", availability_counts: { retained: 48 } },
    })
    const execution = await readJson(join(input, "paired", "execution.json"))
    expect(execution["export_build"]).toMatchObject({
      record_state: "recorded",
      package_name: "goppi",
      package_version: "0.1.0",
      build_digest: { dirHash: syntheticBuildVector.dir_hash },
      identity_assurance: "self_reported",
    })
    expect((execution["source"] as Json)["split_salt"]).toEqual({
      origin: "synthetic_fixture_fixed",
      limitations: ["split_salt_guessable"],
    })
    expect((execution["stages"] as Json[]).map((stage) => stage["stage_build"])).toMatchObject([
      { record_state: "recorded", build_digest: { dirHash: syntheticBuildVector.dir_hash } },
      { record_state: "recorded", build_digest: { dirHash: syntheticBuildVector.dir_hash } },
      null,
    ])
    await expect(
      verifyPairedRunExchange({ inputRoot: join(input, "paired") }),
    ).resolves.toMatchObject({ format: "v2", trajectory: { status: "not_supplied" } })
    const saltText = await readFile(join(saltOutput, "assignment-salt.json"), "utf8")
    const salt = JSON.parse(saltText) as Json
    expect(saltText).toBe(`${canonicalJson(salt)}\n`)
    const commitment = (execution["source"] as Json)["assignment_digest"]
    expect(salt["assignment_commitment"]).toBe(commitment)
    expect(
      pairedAssignmentCommitment(
        Buffer.from(String(salt["salt"]), "base64"),
        plainAssignmentDigest,
      ),
    ).toBe(commitment)
    for (const child of ["paired", "trajectory"])
      for (const name of await readdir(join(input, child)))
        expect(await readFile(join(input, child, name), "utf8")).not.toContain(
          plainAssignmentDigest,
        )
  })

  it("keeps v1's refusal precedence for v2: an over-limit rows file before an invalid manifest", async () => {
    const input = await copyExchange((await exportV2()).output)
    const paired = join(input, "paired")
    const manifest = await readJson(join(paired, "manifest.json"))
    await writeFile(
      join(paired, "manifest.json"),
      `${JSON.stringify({ ...manifest, unexpected: true })}\n`,
      { mode: 0o600 },
    )
    await writeFile(join(paired, "rows.jsonl"), "{}\n".repeat(10_001), { mode: 0o600 })
    await expect(verifyPairedRunExchange({ inputRoot: paired })).rejects.toMatchObject({
      code: "PAIRED_VERIFY_LIMIT_EXCEEDED",
    })
  })

  it.each([
    ["runner-model-mismatch", "outer", "PAIRED_TRAJECTORY_BINDING_INVALID"],
    ["not-run-stage-rows", "bare", "PAIRED_EXCHANGE_SOURCE_CLAIM_INVALID"],
    ["unknown-not-run-reason", "bare", "not_run_reason"],
    ["unknown-classification", "bare", "classification"],
    ["malformed-assignment-commitment", "bare", "assignment_digest"],
    ["trajectory-assignment-mismatch", "outer", "PAIRED_TRAJECTORY_BINDING_INVALID"],
    ["missing-execution-binding", "bare", "assignment_binding"],
    ["missing-trajectory-binding", "outer", "assignment_binding"],
    ["missing-export-build", "bare", "export_build"],
    ["malformed-export-build", "bare", "build_digest"],
    ["not-run-stage-build", "bare", "stage_build"],
    ["runner-default-level-mismatch", "bare", "thinking-level source mismatch"],
    ["split-salt-limit-mismatch", "bare", "split-salt limitation mismatch"],
  ] as const)("refuses the historical %s vector (%s)", async (name, layout, _rule) => {
    const input = await copyGolden(historical)
    const vector = new URL(`${name}/`, rejections)
    for (const child of ["paired", "trajectory"])
      for (const file of await readdir(new URL(`${child}/`, vector)).catch(() => []))
        await writeFile(
          join(input, child, file),
          await readFile(new URL(`${child}/${file}`, vector)),
          {
            mode: 0o600,
          },
        )
    const target = layout === "bare" ? join(input, "paired") : input
    await expect(verifyPairedRunExchange({ inputRoot: target })).rejects.toMatchObject({
      code: "PAIRED_VERIFY_EXCHANGE_INVALID",
    })
    const refused = await executeApplicationCommand(
      runRequest(tmpdir(), ["verify-paired", "--input", target]),
    )
    expect(refused).toMatchObject({
      status: "refused",
      code: "COMMAND_FAILED",
      exit_code: 3,
      data: { storage_code: "PAIRED_VERIFY_EXCHANGE_INVALID" },
    })
  })
})

function producerBuild(dirHash: string): ProducerBuild {
  return {
    package_name: "goppi",
    package_version: "0.1.0",
    build_digest: { dirHash },
    build_digest_unavailable_reason: null,
  }
}

function packageMeasurement(build: ProducerBuild): PackageMeasurement {
  return { start: async () => build, confirm: async () => build }
}

async function copyGolden(golden: URL): Promise<string> {
  const root = join(await temporary("goppi-paired-v2-golden-"), "exchange")
  await mkdir(root, { mode: 0o700 })
  for (const child of ["paired", "trajectory"]) {
    await mkdir(join(root, child), { mode: 0o700 })
    for (const name of await readdir(new URL(`${child}/`, golden)))
      await writeFile(
        join(root, child, name),
        await readFile(new URL(`${child}/${name}`, golden)),
        {
          mode: 0o600,
        },
      )
  }
  return root
}

describe("paired exchanges and the evaluation-set split salt", () => {
  it("keeps the salt out of v1 and v2 exchanges, the v2 salt destination and both output forms", async () => {
    // The local example's published synthetic salt, which only the example module spells.
    const salt = "local-docker-synthetic-split-18"
    expect(
      await canaryLocations(join(source.projectRoot, ".goppi/evalset/approved"), salt),
    ).not.toEqual([])
    const parent = await temporary("goppi-paired-salt-canary-")

    const runs = []
    for (const format of ["--json", "--human"]) {
      const exported = ["run", "export-paired", "--run", source.alias, "--output"]
      runs.push(
        await runCapturedCli(
          [...exported, join(parent, `v1${format}`), format],
          source.projectRoot,
        ),
      )
      runs.push(
        await runCapturedCli(
          [
            ...exported,
            join(parent, `v2${format}`),
            "--exchange-format",
            "v2",
            "--assignment-salt-output",
            join(parent, `v2-salt${format}`),
            format,
          ],
          source.projectRoot,
        ),
      )
    }

    expect(runs.map(({ exit }) => exit)).toEqual([0, 0, 0, 0])
    for (const { stdout, stderr } of runs) expect(`${stdout}${stderr}`).not.toContain(salt)
    expect(await readdir(parent)).toHaveLength(6)
    expect(await canaryLocations(parent, salt)).toEqual([])
  }, 60_000)
})

describe("paired exchanges of a generated evaluation-set split salt", () => {
  let generated: Awaited<ReturnType<typeof createHeldInClosedPairedTrajectoryFixture>>
  beforeAll(async () => {
    generated = await createHeldInClosedPairedTrajectoryFixture({
      projectRoot: await temporary("goppi-paired-generated-salt-source-"),
      generatedSplitSalt: true,
    })
  }, 120_000)

  it("names the salt as generated and outside the exchange in v1 and v2, JSON and human", async () => {
    const parent = await temporary("goppi-paired-generated-salt-")
    const exported = (leaf: string, format: string, v2: boolean) =>
      runCapturedCli(
        [
          "run",
          "export-paired",
          "--run",
          generated.alias,
          "--output",
          join(parent, leaf),
          ...(v2
            ? ["--exchange-format", "v2", "--assignment-salt-output", join(parent, `${leaf}-salt`)]
            : []),
          format,
        ],
        generated.projectRoot,
      )

    const json = [
      await exported("v1-json", "--json", false),
      await exported("v2-json", "--json", true),
    ]
    const human = [
      await exported("v1-human", "--human", false),
      await exported("v2-human", "--human", true),
    ]

    expect([...json, ...human].map(({ exit }) => exit)).toEqual([0, 0, 0, 0])
    expect(json.map(({ stdout }) => JSON.parse(stdout).data.format)).toEqual(["v1", "v2"])
    for (const { stdout } of json)
      expect(JSON.parse(stdout).data.split_salt).toEqual({
        origin: "csprng_generated",
        limitations: [],
      })
    for (const { stdout } of human) {
      expect(stdout).toContain(
        "\nEvaluation-set split salt: generated by goppi; not in this exchange\n",
      )
      expect(stdout).not.toContain("Limitation:")
    }
  }, 60_000)
})

async function exportV2(exportBuildDirHash = syntheticBuildVector.dir_hash) {
  const parent = await temporary("goppi-paired-v2-export-")
  const output = join(parent, "exchange")
  const saltOutput = join(parent, "salt")
  const result = (await exportPairedRun(
    {
      projectRoot: source.projectRoot,
      alias: source.alias,
      outputRoot: output,
      exchangeFormat: "v2",
      assignmentSaltOutput: saltOutput,
    },
    { packageMeasurement: packageMeasurement(producerBuild(exportBuildDirHash)) },
  )) as Json & {
    assignment_binding?: { assignment_commitment: string }
  }
  return { output, saltOutput, result }
}

async function exportV1Bytes(
  limits: Readonly<{ maxSourceBytes?: number; maxReadMs?: number }> = {},
): Promise<Readonly<Record<string, string>>> {
  const parent = await temporary("goppi-paired-v1-bytes-")
  const output = join(parent, "exchange")
  await exportPairedRun({
    projectRoot: source.projectRoot,
    alias: source.alias,
    outputRoot: output,
    limits,
  })
  const files: Record<string, string> = {}
  for (const directory of ["paired", "trajectory"]) {
    const directoryRoot = join(output, directory)
    for (const name of (await readdir(directoryRoot)).sort())
      files[`${directory}/${name}`] = await readFile(join(directoryRoot, name), "utf8")
  }
  return files
}

async function projectionSourceReadBytes(): Promise<number> {
  let bytes = 0
  const readProject = projectArtifacts.readProjectFile
  const readSpy = vi
    .spyOn(projectArtifacts, "readProjectFile")
    .mockImplementation(async (root, path, options) => {
      const content = await readProject(root, path, options)
      if (options?.budget !== undefined) bytes += Buffer.byteLength(content)
      return content
    })
  try {
    await loadAuthenticatedNativePairedRun({ projectRoot: source.projectRoot, alias: source.alias })
  } finally {
    readSpy.mockRestore()
  }
  return bytes
}

function loadV2Projection(limits: Readonly<{ maxSourceBytes?: number; maxReadMs?: number }> = {}) {
  return loadAuthenticatedNativePairedRun({
    projectRoot: source.projectRoot,
    alias: source.alias,
    includeLocalStageAttestations: true,
    ...limits,
  })
}

async function firstPreparedStageRecord() {
  const key = await loadLocalIntegrityKey(source.projectRoot, { create: false })
  const result = await loadLocalRunResult(source.projectRoot, source.alias, key)
  const artifact = result.cycle.stage_artifacts[0]
  if (artifact === undefined) throw new Error("missing first stored stage")
  const path = join(
    source.projectRoot,
    `.goppi/runs/${artifact.run_id.slice(7)}/local-stages/${artifact.stage}/${artifact.stage_input_digest.slice(7)}.json`,
  )
  const bytes = await readFile(path)
  const envelope = JSON.parse(bytes.toString("utf8")) as Json
  return {
    key,
    path,
    bytes,
    envelope,
    attestation: StoredArtifactAttestationSchema.parse(envelope["attestation"]),
  }
}

async function writePreparedStageAttestation(
  prepared: Awaited<ReturnType<typeof firstPreparedStageRecord>>,
  attestation: ReturnType<typeof sealStoredArtifactAttestation>,
): Promise<void> {
  await writeFile(prepared.path, `${canonicalJson({ ...prepared.envelope, attestation })}\n`, {
    mode: 0o600,
  })
}

/** The refused rule: the exchange code is fixed, and its cause names what refused it. */
async function refusalCause(verification: Promise<unknown>): Promise<string> {
  const error = await verification.then(
    () => {
      throw new Error("expected a refused exchange")
    },
    (cause: unknown) => cause,
  )
  expect(error).toMatchObject({ code: "PAIRED_VERIFY_EXCHANGE_INVALID" })
  const cause = (error as Error).cause
  return cause instanceof Error ? cause.message : String(cause)
}

function setContexts(document: Json, values: Json): void {
  document["units"] = (document["units"] as Json[]).map((unit) => ({
    ...unit,
    context: { ...(unit["context"] as Json), ...values },
  }))
}

function withStage(execution: Json, index: number, values: Json): Json {
  const stages = [...(execution["stages"] as Json[])]
  stages[index] = { ...stages[index], ...values }
  return { ...execution, stages }
}

function withSource(execution: Json, values: Json): Json {
  const merged: Json = { ...(execution["source"] as Json), ...values }
  for (const [key, value] of Object.entries(values)) if (value === undefined) delete merged[key]
  return { ...execution, source: merged }
}

async function rewritePaired(
  root: string,
  mutate: (execution: Json, rows: Json[]) => { execution: Json; rows: Json[] },
): Promise<void> {
  const rows = (await readFile(join(root, "rows.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Json)
  const changed = mutate(await readJson(join(root, "execution.json")), rows)
  const rowBytes = Buffer.from(changed.rows.map((row) => `${canonicalJson(row)}\n`).join(""))
  const executionBytes = Buffer.from(`${canonicalJson(changed.execution)}\n`)
  await writeFile(join(root, "rows.jsonl"), rowBytes, { mode: 0o600 })
  await writeFile(join(root, "execution.json"), executionBytes, { mode: 0o600 })
  const { content_digest: _old, ...manifest } = await readJson(join(root, "manifest.json"))
  const payload = {
    ...manifest,
    row_count: changed.rows.length,
    files: (manifest["files"] as Json[]).map((claim) =>
      claim["path"] === "rows.jsonl"
        ? pairedFileClaim("rows.jsonl", rowBytes)
        : claim["path"] === "execution.json"
          ? pairedFileClaim("execution.json", executionBytes)
          : claim,
    ),
  }
  await writeFile(
    join(root, "manifest.json"),
    `${canonicalJson({ ...payload, content_digest: calculatePairedManifestDigest(payload) })}\n`,
    { mode: 0o600 },
  )
}

async function rewriteTrajectory(root: string, mutate: (document: Json) => void): Promise<void> {
  const path = join(root, "trajectory", "trajectory.json")
  const document = await readJson(path)
  mutate(document)
  const bytes = Buffer.from(`${canonicalJson(document)}\n`)
  await writeFile(path, bytes, { mode: 0o600 })
  const { content_digest: _old, ...manifest } = await readJson(
    join(root, "trajectory", "manifest.json"),
  )
  const payload = {
    ...manifest,
    files: (manifest["files"] as Json[]).map((claim) =>
      claim["path"] === "trajectory.json"
        ? { path: "trajectory.json", sha256: `sha256:${sha256(bytes)}`, bytes: bytes.byteLength }
        : claim,
    ),
  }
  await writeFile(
    join(root, "trajectory", "manifest.json"),
    `${canonicalJson({ ...payload, content_digest: trajectoryManifestDigest(payload) })}\n`,
    { mode: 0o600 },
  )
}

async function copyExchange(from: string): Promise<string> {
  const target = join(await temporary("goppi-paired-v2-copy-"), "exchange")
  await cp(from, target, { recursive: true })
  return target
}

async function copyV1Fixture(fixture: string, layout: "outer" | "bare"): Promise<string> {
  const root = join(await temporary("goppi-paired-v1-frozen-"), "input")
  await mkdir(root, { mode: 0o700 })
  const groups =
    layout === "outer"
      ? ([
          ["paired/", ["rows.jsonl", "execution.json", "schema.json", "manifest.json"]],
          ["trajectory/", ["trajectory.json", "schema.json", "manifest.json"]],
        ] as const)
      : ([["", ["rows.jsonl", "execution.json", "schema.json", "manifest.json"]]] as const)
  for (const [child, names] of groups) {
    if (child !== "") await mkdir(join(root, child), { mode: 0o700 })
    for (const name of names)
      await writeFile(
        join(root, child, name),
        await readFile(fixtureUrl(`${fixture}${child}${name}.raw`)),
        { mode: 0o600 },
      )
  }
  return root
}

async function approvedDraftDigest(project: string): Promise<string> {
  const plans = await readdir(join(project, ".goppi", "native-plans"))
  for (const name of plans) {
    const plan = await readJson(join(project, ".goppi", "native-plans", name))
    if (plan["repeats"] === 2) return String(plan["approved_draft"])
  }
  throw new Error("fixture plan missing")
}

async function cli(argv: readonly string[], cwd: string): Promise<string> {
  let stdout = ""
  await runCli(argv, {
    cwd,
    env: {},
    platform: process.platform,
    nodeVersion: process.versions.node,
    stdout: (text) => {
      stdout += text
    },
    stderr: () => undefined,
  })
  return stdout
}

function runRequest(cwd: string, args: readonly string[]): ApplicationCommandRequest {
  return {
    schema: "goppi.command_request.v1",
    command: "run",
    args,
    format: "json",
    host: { kind: "cli", trusted: true, has_ui: false },
    system: { cwd, env: {}, node_version: process.version, platform: process.platform },
  }
}

function fixtureUrl(path: string): URL {
  return new URL(`../fixtures/${path}`, import.meta.url)
}

async function readJson(path: string): Promise<Json> {
  return JSON.parse(await readFile(path, "utf8")) as Json
}

async function temporary(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}
