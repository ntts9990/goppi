import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { describe, expect, it } from "vitest"
import { z } from "zod"
import {
  createFixturePolicy,
  FIXTURE_MEASUREMENT_POLICY,
} from "../../src/application/fixture-pilot/data.js"
import { executeFixtureCommand } from "../../src/application/fixture-pilot/service.js"
import { initializeProject } from "../../src/application/init.js"
import { parseMeasurementPolicy } from "../../src/measurement/policy.js"
import { measureStableBinary } from "../../src/measurement/provider.js"
import { createProviderFixture } from "../measurement/fixed-horizon-fixtures.js"

describe("fixture pilot safety defaults", () => {
  it("uses primary-repeat inference and keeps confirmation disabled", () => {
    // When
    const policy = parseMeasurementPolicy(FIXTURE_MEASUREMENT_POLICY)
    if (policy.schema !== "goppi.measurement_policy.v2") throw new Error("expected policy v2")

    // Then
    expect(policy.primary_inference_repeat_index).toBe(0)
    expect(policy.confirmation).toEqual({ mode: "disabled" })
    expect(policy.stable_claims).toContain("confirmation_readiness")
  })

  it("requires non-regression and confirmation readiness to validate held-out results", () => {
    // When
    const policy = createFixturePolicy()

    // Then
    expect(policy.required_claims.held_out).toEqual([
      { claim_id: "confirmation_readiness", effect: "validity" },
      { claim_id: "non_regression", effect: "validity" },
    ])
  })

  it("does not let supplied confirmation-looking fixture data override disabled confirmation", () => {
    // Given
    const fixture = createProviderFixture({ pairs: Array.from({ length: 80 }, () => [true, true]) })
    const request = { ...fixture.request, policy: FIXTURE_MEASUREMENT_POLICY }

    // When
    const result = measureStableBinary({
      ...fixture,
      request,
      confirmation_evidence: {
        schema: "goppi.confirmation_evidence.v1",
        evidence_that_would_be_untrusted_without_an_enabled_policy: true,
      },
    })

    // Then
    const readiness = result.measurement.claims.find(
      (claim) => claim.claim_id === "confirmation_readiness",
    )
    expect(readiness).toMatchObject({
      read: "not_measured",
      limitations: ["confirmation_disabled"],
    })
  })

  it("stops a resumed fixture cycle as screened and indeterminate without confirmation evidence", async () => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "goppi-fixture-safety-"))
    await mkdir(join(root, "harness"))
    await initializeProject(root, "./harness")

    try {
      const draft = DraftResultSchema.parse(
        await executeFixtureCommand(command(root, "evalset", ["draft", "--fixture"])),
      )
      await executeFixtureCommand(
        command(root, "evalset", [
          "approve",
          "--fixture",
          "--draft",
          draft.draft_digest,
          "--reviewer",
          "fixture-human-reviewer",
        ]),
      )
      const paused = PausedCycleSchema.parse(
        await executeFixtureCommand(
          command(root, "cycle", [
            "--fixture",
            "--draft",
            draft.draft_digest,
            "--pause-after",
            "same_batch",
          ]),
        ),
      )

      // When
      const resumed = TerminalCycleSchema.parse(
        await executeFixtureCommand(
          command(root, "cycle", [
            "--fixture",
            "--draft",
            draft.draft_digest,
            "--resume",
            paused.run_id,
          ]),
        ),
      )

      // Then
      expect(resumed).toMatchObject({
        status: "stopped",
        classification: "indeterminate",
        lifecycle_state: "screened",
        human_review: "required",
        merge_authorized: false,
        revert_authorized: false,
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe("fixture pilot immutable writer compatibility", () => {
  it("preserves generic bytes and typed receipt validation", async () => {
    const root = await createFixtureProject("goppi-fixture-compat-")
    try {
      const draft = DraftResultSchema.parse(
        await executeFixtureCommand(command(root, "evalset", ["draft", "--fixture"])),
      )
      const draftPath = join(
        root,
        ".goppi/.goppi/evalset/draft",
        `${draft.draft_digest.slice("sha256:".length)}.json`,
      )
      const draftBytes = await readFile(draftPath, "utf8")
      await executeFixtureCommand(command(root, "evalset", ["draft", "--fixture"]))
      const approval = ApprovalResultSchema.parse(
        await executeFixtureCommand(
          command(root, "evalset", [
            "approve",
            "--fixture",
            "--draft",
            draft.draft_digest,
            "--reviewer",
            "fixture-human-reviewer",
          ]),
        ),
      )
      const receiptPath = join(
        root,
        ".goppi/.goppi/evalset/approved",
        draft.draft_digest.slice("sha256:".length),
        "approval-receipt.json",
      )
      const receiptBytes = await readFile(receiptPath, "utf8")
      const firstMeasurement = await executeFixtureCommand(
        command(root, "measure", ["--fixture", "--draft", draft.draft_digest]),
      )
      const secondMeasurement = await executeFixtureCommand(
        command(root, "measure", ["--fixture", "--draft", draft.draft_digest]),
      )

      expect(await readFile(draftPath, "utf8")).toBe(draftBytes)
      expect(JSON.parse(receiptBytes)).toMatchObject({
        content_digest: approval.receipt_digest,
        draft_digest: draft.draft_digest,
      })
      expect(secondMeasurement).toEqual(firstMeasurement)
      expect((await stat(dirname(receiptPath))).mode & 0o077).toBe(0)
      expect((await stat(receiptPath)).mode & 0o077).toBe(0)
      expect(receiptBytes).not.toContain("confirm.json")
    } finally {
      await rm(root, { recursive: true, force: true })
    }

    const conflictRoot = await createFixtureProject("goppi-fixture-compat-conflict-")
    try {
      const draft = DraftResultSchema.parse(
        await executeFixtureCommand(command(conflictRoot, "evalset", ["draft", "--fixture"])),
      )
      await executeFixtureCommand(
        command(conflictRoot, "evalset", [
          "approve",
          "--fixture",
          "--draft",
          draft.draft_digest,
          "--reviewer",
          "fixture-human-reviewer",
        ]),
      )
      const receiptPath = join(
        conflictRoot,
        ".goppi/.goppi/evalset/approved",
        draft.draft_digest.slice("sha256:".length),
        "approval-receipt.json",
      )
      await writeFile(receiptPath, '{"different":true}\n', { encoding: "utf8", mode: 0o600 })

      await expect(
        executeFixtureCommand(
          command(conflictRoot, "evalset", [
            "approve",
            "--fixture",
            "--draft",
            draft.draft_digest,
            "--reviewer",
            "fixture-human-reviewer",
          ]),
        ),
      ).rejects.toMatchObject({
        code: "IMMUTABLE_ARTIFACT_EXISTS",
      })
    } finally {
      await rm(conflictRoot, { recursive: true, force: true })
    }

    const invalidRoot = await createFixtureProject("goppi-fixture-compat-invalid-")
    try {
      const draft = DraftResultSchema.parse(
        await executeFixtureCommand(command(invalidRoot, "evalset", ["draft", "--fixture"])),
      )
      await executeFixtureCommand(
        command(invalidRoot, "evalset", [
          "approve",
          "--fixture",
          "--draft",
          draft.draft_digest,
          "--reviewer",
          "fixture-human-reviewer",
        ]),
      )
      const receiptPath = join(
        invalidRoot,
        ".goppi/.goppi/evalset/approved",
        draft.draft_digest.slice("sha256:".length),
        "approval-receipt.json",
      )
      const receipt = JSON.parse(await readFile(receiptPath, "utf8"))
      await writeFile(
        receiptPath,
        `${JSON.stringify({ ...receipt, content_digest: `sha256:${"f".repeat(64)}` })}\n`,
        { encoding: "utf8", mode: 0o600 },
      )

      await expect(
        executeFixtureCommand(
          command(invalidRoot, "cycle", ["--fixture", "--draft", draft.draft_digest]),
        ),
      ).rejects.toMatchObject({ code: "STORED_ARTIFACT_INVALID" })
    } finally {
      await rm(invalidRoot, { recursive: true, force: true })
    }
  })
})

const DraftResultSchema = z.object({ draft_digest: z.string() }).passthrough()
const ApprovalResultSchema = z
  .object({ receipt_digest: z.string(), draft_digest: z.string() })
  .passthrough()
const PausedCycleSchema = z
  .object({ status: z.literal("paused"), run_id: z.string() })
  .passthrough()
const TerminalCycleSchema = z
  .object({
    status: z.literal("stopped"),
    classification: z.literal("indeterminate"),
    lifecycle_state: z.literal("screened"),
    human_review: z.literal("required"),
    merge_authorized: z.literal(false),
    revert_authorized: z.literal(false),
  })
  .passthrough()

function command(root: string, command: "evalset" | "measure" | "cycle", args: readonly string[]) {
  return {
    schema: "goppi.command_request.v1" as const,
    command,
    args,
    format: "json" as const,
    host: { kind: "cli" as const, trusted: true, has_ui: false },
    system: { cwd: root, env: {}, node_version: process.versions.node, platform: process.platform },
  }
}

async function createFixtureProject(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix))
  await mkdir(join(root, "harness"))
  await initializeProject(root, "./harness")
  return root
}
