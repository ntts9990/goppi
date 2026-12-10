import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { prepareBaselineDiscovery } from "../../../src/application/baseline-discovery/service.js"
import { ApplicationCommandResultSchema } from "../../../src/application/command-contracts.js"
import { refuseLiveCommand } from "../../../src/application/live-command.js"
import { createLocalCommandPort } from "../../../src/application/live-execution/command.js"
import {
  LocalIntegrityError,
  loadLocalIntegrityKey,
} from "../../../src/application/live-execution/integrity-key.js"
import { createApplicationCommandService } from "../../../src/application/orchestration/command-service.js"
import { runCli } from "../../../src/cli/run.js"
import { writeImmutableProjectJson } from "../../../src/project/immutable-artifacts.js"
import { createNativeAaFixture } from "../local-aa/native-fixtures.js"

describe("local integrity key lifecycle", () => {
  it("initializes once under concurrent callers and supports read-only loading", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-integrity-"))
    try {
      const missing = await loadLocalIntegrityKey(root, { create: false }).catch(
        (cause: unknown) => cause,
      )
      expect(missing).toMatchObject({
        code: "LOCAL_INTEGRITY_KEY_MISSING",
        message: "LOCAL_INTEGRITY_KEY_MISSING",
      })
      expect(missing).toHaveProperty("context", undefined)
      const [first, second] = await Promise.all([
        loadLocalIntegrityKey(root, { create: true }),
        loadLocalIntegrityKey(root, { create: true }),
      ])
      expect(first).toHaveLength(32)
      expect(first).toEqual(second)
      expect(await loadLocalIntegrityKey(root, { create: false })).toEqual(first)
      expect((await stat(join(root, ".goppi/local-integrity/key.json"))).mode & 0o777).toBe(0o600)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("does not regenerate a lost key to authenticate existing artifacts", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-integrity-loss-"))
    try {
      await loadLocalIntegrityKey(root, { create: true })
      await rm(join(root, ".goppi/local-integrity/key.json"))
      await expect(loadLocalIntegrityKey(root, { create: true })).rejects.toThrow(
        "LOCAL_INTEGRITY_KEY_MISSING",
      )
      await writeImmutableProjectJson(root, ".goppi/runs/by-alias/demo.json", {
        schema: "test-existing-run",
      })
      await rm(join(root, ".goppi/local-integrity"), { recursive: true })
      await expect(loadLocalIntegrityKey(root, { create: true })).rejects.toThrow(
        "LOCAL_INTEGRITY_KEY_MISSING",
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("rejects a replaced key without exposing its value", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-integrity-tamper-"))
    try {
      await loadLocalIntegrityKey(root, { create: true })
      await writeFile(
        join(root, ".goppi/local-integrity/key.json"),
        JSON.stringify({ schema: "goppi.local_integrity_key.v1", key_hex: "f".repeat(64) }),
      )
      const error = await loadLocalIntegrityKey(root, { create: false }).catch(
        (cause: unknown) => cause,
      )
      expect(error).toBeInstanceOf(LocalIntegrityError)
      expect(error).toMatchObject({
        code: "LOCAL_INTEGRITY_KEY_MISMATCH",
        message: "LOCAL_INTEGRITY_KEY_MISMATCH",
        context: {
          remediation:
            "Restore the original .goppi/local-integrity/key.json for this project. Do not generate or copy a replacement key; it cannot authenticate the existing history.",
        },
      })
      expect(JSON.stringify(error)).not.toContain("f".repeat(64))
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it.each([
    "aa-pairs",
    "baseline-discoveries",
    "execution-scopes",
    "offline-assessments",
    "case-inventory",
    "harness-adoption-studies",
    "native-study-collections",
  ])("does not remint a lost key or identity when only %s state remains", async (namespace) => {
    const root = await mkdtemp(join(tmpdir(), "goppi-aa-integrity-loss-"))
    try {
      await loadLocalIntegrityKey(root, { create: true })
      await writeImmutableProjectJson(root, `.goppi/${namespace}/pair/plan.json`, {
        fixture: true,
      })
      await rm(join(root, ".goppi/local-integrity/identity.json"))
      await expect(loadLocalIntegrityKey(root, { create: true })).rejects.toMatchObject({
        code: "LOCAL_INTEGRITY_IDENTITY_MISSING",
        message: "LOCAL_INTEGRITY_IDENTITY_MISSING",
      })
      await rm(join(root, ".goppi/local-integrity"), { recursive: true })
      await expect(loadLocalIntegrityKey(root, { create: true })).rejects.toThrow(
        "LOCAL_INTEGRITY_KEY_MISSING",
      )
      await expect(stat(join(root, ".goppi/local-integrity/key.json"))).rejects.toMatchObject({
        code: "ENOENT",
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("does not replace a lost key when only an offline admission slot remains", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-offline-admission-key-loss-"))
    try {
      await loadLocalIntegrityKey(root, { create: true })
      await writeImmutableProjectJson(root, ".goppi/offline-assessments/.admissions/0000.json", {
        fixture: true,
      })
      await rm(join(root, ".goppi/local-integrity"), { recursive: true })
      await expect(loadLocalIntegrityKey(root, { create: true })).rejects.toMatchObject({
        code: "LOCAL_INTEGRITY_KEY_MISSING",
      })
      await expect(stat(join(root, ".goppi/local-integrity/key.json"))).rejects.toMatchObject({
        code: "ENOENT",
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("does not mint a new key when only a reviewed assessment worksheet remains", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-worksheet-key-loss-"))
    try {
      await loadLocalIntegrityKey(root, { create: true })
      await writeImmutableProjectJson(
        root,
        ".goppi/authoring/offline-assessment-review-demo.json",
        {
          schema: "goppi.reviewed_assessment_preparation_worksheet.v1",
        },
      )
      await rm(join(root, ".goppi/local-integrity"), { recursive: true })

      await expect(loadLocalIntegrityKey(root, { create: true })).rejects.toMatchObject({
        code: "LOCAL_INTEGRITY_KEY_MISSING",
      })
      await expect(stat(join(root, ".goppi/local-integrity/key.json"))).rejects.toMatchObject({
        code: "ENOENT",
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("does not treat unrelated authoring files as local authenticated history", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-unrelated-authoring-"))
    try {
      await writeImmutableProjectJson(root, ".goppi/authoring/case-inventory-draft.json", {
        fixture: true,
      })
      await expect(loadLocalIntegrityKey(root, { create: true })).resolves.toHaveLength(32)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("reports a missing original key through the baseline inspect JSON envelope without writes", async () => {
    const fixture = await createNativeAaFixture()
    try {
      const alias = "missing-integrity-key"
      await prepareBaselineDiscovery({
        projectRoot: fixture.root,
        alias,
        plan: {
          schema: "goppi.baseline_discovery_plan_authoring.v1",
          plan_id: "missing-integrity-plan",
          approved_draft: fixture.authored.draft.content_digest,
          backend: "native",
          runner: fixture.plan.runner,
          verifier: fixture.plan.verifier,
          resources: fixture.plan.resources,
          rollout_budget: {
            max_fresh_runner_attempts: fixture.approved.partition.explore_case_ids.length,
            max_reported_cost_usd: 0,
            reported_cost_is_not_provider_billing_cap: true,
          },
          retention_profile: "verdict_only",
        },
      })
      const keyPath = join(fixture.root, ".goppi/local-integrity/key.json")
      const keyBytes = await readFile(keyPath, "utf8")
      const keyHex = String(JSON.parse(keyBytes).key_hex)
      await rm(keyPath)
      const before = await snapshot(fixture.root)
      const output = { stdout: "", stderr: "" }
      const execute = createApplicationCommandService({
        executeLiveCommand: refuseLiveCommand,
        executeLocalCommand: createLocalCommandPort({}),
      })

      expect(
        await runCli(
          ["baseline", "inspect", "--run", alias, "--json-envelope"],
          cliContext(fixture.root, output),
          execute,
        ),
      ).toBe(3)
      const result = ApplicationCommandResultSchema.parse(JSON.parse(output.stdout))
      expect(result).toMatchObject({
        command: "baseline",
        status: "refused",
        code: "COMMAND_FAILED",
        exit_code: 3,
        data: {
          failure_code: "LOCAL_INTEGRITY_KEY_MISSING",
          remediation:
            "Restore the original .goppi/local-integrity/key.json for this project. Do not generate or copy a replacement key; it cannot authenticate the existing history.",
        },
      })
      expect(await snapshot(fixture.root)).toEqual(before)
      expect(output.stdout).not.toContain(keyHex)
      expect(output.stderr).not.toContain(keyHex)
      await expect(
        stat(join(fixture.root, ".goppi/local-integrity/key.json")),
      ).rejects.toMatchObject({
        code: "ENOENT",
      })
    } finally {
      await rm(fixture.root, { recursive: true, force: true })
    }
  })
})

function cliContext(root: string, output: { stdout: string; stderr: string }) {
  return {
    cwd: root,
    env: {},
    platform: process.platform,
    nodeVersion: process.versions.node,
    stdout: (value: string) => {
      output.stdout += value
    },
    stderr: (value: string) => {
      output.stderr += value
    },
  }
}

async function snapshot(root: string): Promise<readonly string[]> {
  const entries: string[] = []
  for (const entry of (await readdir(root, { withFileTypes: true })).sort((left, right) =>
    left.name.localeCompare(right.name),
  )) {
    const path = join(root, entry.name)
    entries.push(path)
    if (entry.isDirectory()) entries.push(...(await snapshot(path)))
    else entries.push((await readFile(path)).toString("base64"))
  }
  return entries
}
