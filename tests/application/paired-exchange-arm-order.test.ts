import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { localPlanArmSchedule } from "../../src/application/live-execution/local-plan.js"
import { loadLocalNativeCyclePlan } from "../../src/application/live-execution/native-plan.js"
import type { PackageMeasurement } from "../../src/application/package-measurement.js"
import { pairedExchangeSchemaBytesV3 } from "../../src/application/paired-run-exchange.js"
import {
  exportPairedRun,
  verifyPairedRunExchange,
} from "../../src/application/paired-run-handoff.js"
import { runCli } from "../../src/cli/run.js"
import { exampleAnalysisPlan } from "../measurement/analysis-plan-fixture.js"
import { createHeldInClosedPairedTrajectoryFixture } from "./live-execution/paired-trajectory-fixture.js"

type Json = Record<string, unknown>
type Source = Awaited<ReturnType<typeof createHeldInClosedPairedTrajectoryFixture>>
const roots: string[] = []
const BUILD = {
  package_name: "goppi",
  package_version: "0.1.0",
  build_digest: { dirHash: "b".repeat(64) },
  build_digest_unavailable_reason: null,
} as const
const packageMeasurement: PackageMeasurement = {
  start: async () => BUILD,
  confirm: async () => BUILD,
}
/** The same run twice: one plan sealed with an arm schedule, one from the earlier version. */
let scheduled: Source
let earlier: Source

beforeAll(async () => {
  scheduled = await createHeldInClosedPairedTrajectoryFixture({
    projectRoot: await temporary("goppi-paired-order-scheduled-"),
    packageMeasurement,
    analysisPlan: exampleAnalysisPlan(),
    armSchedule: true,
  })
  earlier = await createHeldInClosedPairedTrajectoryFixture({
    projectRoot: await temporary("goppi-paired-order-earlier-"),
    packageMeasurement,
    analysisPlan: exampleAnalysisPlan(),
  })
}, 240_000)

afterAll(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("paired exchange of a run with a sealed arm schedule", () => {
  it("exports and verifies as v3 with the same files, schema bytes and fields as an earlier plan", async () => {
    // Given
    const exported = {
      scheduled: await exportAs(scheduled, "v3"),
      earlier: await exportAs(earlier, "v3"),
    }
    const sealedPlan = await loadLocalNativeCyclePlan(
      scheduled.projectRoot,
      String(
        ((await readJson(join(exported.scheduled, "paired", "execution.json")))["source"] as Json)[
          "plan_digest"
        ],
      ),
    )
    expect(sealedPlan.schema).toBe("goppi.local_native_cycle_plan.v2")
    expect(localPlanArmSchedule(sealedPlan)).toBeDefined()

    // Then
    for (const output of Object.values(exported)) {
      await expect(verifyPairedRunExchange({ inputRoot: output })).resolves.toMatchObject({
        status: "valid",
        format: "v3",
        trajectory: { status: "valid", format: "v2" },
      })
      expect(await readFile(join(output, "paired", "schema.json"))).toEqual(
        pairedExchangeSchemaBytesV3("extended"),
      )
    }
    const files = {
      scheduled: await listFiles(exported.scheduled),
      earlier: await listFiles(exported.earlier),
    }
    expect(files.scheduled.map(fileKind)).toEqual(files.earlier.map(fileKind))
    for (const name of ["execution.json", "manifest.json"]) {
      expect(keyPaths(await readJson(join(exported.scheduled, "paired", name)))).toEqual(
        keyPaths(await readJson(join(exported.earlier, "paired", name))),
      )
    }
    // The exchange names the plan by digest and carries no order of the arms.
    for (const file of files.scheduled) {
      const text = await readFile(join(exported.scheduled, file), "utf8")
      for (const word of ["arm_schedule", "first_arms", "arm_order", "balanced_first_arm"])
        expect(text.includes(word), `${file} has ${word}`).toBe(false)
    }
  })

  it("gives statistics-paired the same input shape and a measured result", async () => {
    const policyFixture = JSON.parse(
      await readFile(
        new URL("../../fixtures/statistics-contract/common-12-v1.json", import.meta.url),
        "utf8",
      ),
    ) as { policy: unknown }
    const parent = await temporary("goppi-paired-order-statistics-")
    const policy = join(parent, "policy.json")
    await writeFile(policy, `${JSON.stringify(policyFixture.policy)}\n`)
    const reports: Json[] = []
    for (const source of [scheduled, earlier]) {
      const output = await exportAs(source, "v3")
      const stdout = await cli([
        "run",
        "statistics-paired",
        "--exchange",
        output,
        "--stage",
        "same_batch",
        "--split",
        "explore",
        "--policy",
        policy,
        "--json",
      ])
      reports.push((JSON.parse(stdout) as { data: Json }).data)
    }
    const [withSchedule, withoutSchedule] = reports
    expect(withSchedule?.["schema"]).toBe("goppi_eosa.paired_binary_common_report.v1")
    expect(withSchedule?.["source"]).toMatchObject({ kind: "verified_goppi_exchange" })
    expect(withSchedule?.["result"]).toMatchObject({ state: "measured" })
    expect(keyPaths(withSchedule ?? {})).toEqual(keyPaths(withoutSchedule ?? {}))
  })
})

async function exportAs(source: Source, format: "v2" | "v3"): Promise<string> {
  const parent = await temporary("goppi-paired-order-export-")
  const output = join(parent, "exchange")
  await exportPairedRun(
    {
      projectRoot: source.projectRoot,
      alias: source.alias,
      outputRoot: output,
      exchangeFormat: format,
      assignmentSaltOutput: join(parent, "salt"),
    },
    { packageMeasurement },
  )
  return output
}

async function listFiles(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true })
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(root.length + 1))
    .sort()
}

/** A file path with content-addressed name parts replaced, so two exports can be compared. */
function fileKind(path: string): string {
  return path.replace(/[0-9a-f]{64}/gu, "<digest>")
}

/** Every key path of a JSON value, with array positions collapsed and digests left out. */
function keyPaths(value: unknown, prefix = ""): string[] {
  const paths = new Set<string>()
  const walk = (item: unknown, path: string) => {
    if (Array.isArray(item)) for (const entry of item) walk(entry, `${path}[]`)
    else if (item !== null && typeof item === "object")
      for (const [key, entry] of Object.entries(item))
        walk(entry, `${path}.${/^(?:sha256:)?[0-9a-f]{64}$/u.test(key) ? "<digest>" : key}`)
    else paths.add(path)
  }
  walk(value, prefix)
  return [...paths].sort()
}

async function cli(argv: readonly string[]): Promise<string> {
  let stdout = ""
  await runCli(argv, {
    cwd: tmpdir(),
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

async function readJson(path: string): Promise<Json> {
  return JSON.parse(await readFile(path, "utf8")) as Json
}

async function temporary(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix))
  roots.push(root)
  return root
}
