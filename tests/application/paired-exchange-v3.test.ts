import { createHash } from "node:crypto"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { ApplicationCommandRequest } from "../../src/application/command-contracts.js"
import { renderApplicationCommand } from "../../src/application/command-presentation.js"
import { loadLocalNativeCyclePlan } from "../../src/application/live-execution/native-plan.js"
import { executeApplicationCommand } from "../../src/application/orchestration/command-service.js"
import type { PackageMeasurement } from "../../src/application/package-measurement.js"
import {
  calculatePairedManifestDigest,
  PairedRunExchangeExecutionV3Schema,
  pairedExchangeSchemaBytes,
  pairedExchangeSchemaBytesV2,
  pairedExchangeSchemaBytesV3,
  pairedFileClaim,
} from "../../src/application/paired-run-exchange.js"
import {
  exportPairedRun,
  verifyPairedRunExchange,
} from "../../src/application/paired-run-handoff.js"
import { runCli } from "../../src/cli/run.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { exampleAnalysisPlan } from "../measurement/analysis-plan-fixture.js"
import { createHeldInClosedPairedTrajectoryFixture } from "./live-execution/paired-trajectory-fixture.js"

type Json = Record<string, unknown>
const roots: string[] = []
let source: Awaited<ReturnType<typeof createHeldInClosedPairedTrajectoryFixture>>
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

beforeAll(async () => {
  source = await createHeldInClosedPairedTrajectoryFixture({
    projectRoot: await temporary("goppi-paired-v3-source-"),
    packageMeasurement,
    analysisPlan: exampleAnalysisPlan(),
  })
}, 120_000)

afterAll(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("paired exchange v3", () => {
  it("pins the v3 schema bytes to the committed fixture and leaves v1 and v2 unchanged", async () => {
    for (const [variant, file, digest] of [
      ["base", "schema.json", "5e6ff45a7d6b095c5248bb558852f7874ddb9f8a3a6a7fd6adf0d4d553ae4cfa"],
      [
        "extended",
        "schema.extended.json",
        "946e5229875320a66b652454b8717b0e748a57a6a38a33f5302b1c705c9bdb40",
      ],
    ] as const) {
      const pinned = await readFile(
        new URL(`../../fixtures/conformance/paired-exchange-v3/${file}`, import.meta.url),
      )
      expect(pairedExchangeSchemaBytesV3(variant).equals(pinned)).toBe(true)
      expect(sha256(pinned)).toBe(digest)
    }
    expect(sha256(pairedExchangeSchemaBytes())).toBe(
      "72dd71c70e6677c774643952bdc52f8a26cb34bd36531c5bf1abfd6a76d27ab8",
    )
    expect(sha256(pairedExchangeSchemaBytesV2("base"))).toBe(
      "4deb9e768f2e31e198955597a78a10dada2da9acbbe712a5c498af198ebc553e",
    )
  })

  it("exports the sealed analysis plan, and verify-paired accepts it with the v2 companion", async () => {
    const parent = await temporary("goppi-paired-v3-cli-")
    const output = join(parent, "exchange")
    const exported = await executeApplicationCommand(
      runRequest(source.projectRoot, [
        "export-paired",
        "--run",
        source.alias,
        "--output",
        output,
        "--exchange-format",
        "v3",
        "--assignment-salt-output",
        join(parent, "salt"),
      ]),
    )
    const execution = PairedRunExchangeExecutionV3Schema.parse(
      await readJson(join(output, "paired", "execution.json")),
    )
    const plan = await loadLocalNativeCyclePlan(source.projectRoot, execution.source.plan_digest)
    expect(plan.analysis_plan_digest).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(exported).toMatchObject({
      status: "success",
      data: {
        format: "v3",
        trajectory: { format: "v2" },
        assignment_salt: "written_outside_exchange",
        analysis_plan_digest: plan.analysis_plan_digest,
      },
    })
    expect(renderApplicationCommand(exported)).toContain(
      `\nAnalysis plan: ${plan.analysis_plan_digest}\n`,
    )
    expect(execution.source.analysis_plan).toEqual(exampleAnalysisPlan())
    expect(execution.source.analysis_plan).toEqual(plan.analysis_plan)
    expect(execution.source.analysis_plan_digest).toBe(plan.analysis_plan_digest)
    expect(await readFile(join(output, "paired", "schema.json"))).toEqual(
      pairedExchangeSchemaBytesV3("extended"),
    )
    expect(execution.source.runner_declaration.thinking_level_source).toBe("not_sent")
    await expect(verifyPairedRunExchange({ inputRoot: output })).resolves.toMatchObject({
      status: "valid",
      format: "v3",
      layout: "paired_trajectory_handoff",
      trajectory: { status: "valid", format: "v2" },
    })
    const human = await cli(["run", "verify-paired", "--input", output, "--human"])
    expect(human).toContain("Format: v3\n")
  })

  it("keeps v2 free of the analysis plan for the same run", async () => {
    const parent = await temporary("goppi-paired-v3-as-v2-")
    const output = join(parent, "exchange")
    await exportPairedRun(
      {
        projectRoot: source.projectRoot,
        alias: source.alias,
        outputRoot: output,
        exchangeFormat: "v2",
        assignmentSaltOutput: join(parent, "salt"),
      },
      { packageMeasurement },
    )
    const execution = await readJson(join(output, "paired", "execution.json"))
    expect(execution["schema"]).toBe("goppi.paired_run_exchange.execution.v2")
    expect(execution["source"]).not.toHaveProperty("analysis_plan")
    expect(execution["source"]).not.toHaveProperty("analysis_plan_digest")
  })

  it("refuses an exchange whose analysis plan no longer matches its digest", async () => {
    const parent = await temporary("goppi-paired-v3-tamper-")
    const output = join(parent, "exchange")
    await exportPairedRun(
      {
        projectRoot: source.projectRoot,
        alias: source.alias,
        outputRoot: output,
        exchangeFormat: "v3",
        assignmentSaltOutput: join(parent, "salt"),
      },
      { packageMeasurement },
    )
    const paired = join(output, "paired")
    const execution = await readJson(join(paired, "execution.json"))
    const sourceRecord = execution["source"] as Json
    const analysis = sourceRecord["analysis_plan"] as Json
    const primary = analysis["primary_specification"] as Json
    // A changed primary specification is rewritten with a recomputed manifest, so only the
    // analysis plan digest can show the change.
    const executionBytes = Buffer.from(
      canonicalJson({
        ...execution,
        source: {
          ...sourceRecord,
          analysis_plan: {
            ...analysis,
            primary_specification: { ...primary, hypothesis_id: "held-in-pass-rate" },
            robustness_options: [],
          },
        },
      }),
    )
    await writeFile(join(paired, "execution.json"), executionBytes)
    const manifest = await readJson(join(paired, "manifest.json"))
    const files = (manifest["files"] as Json[]).map((file) =>
      file["path"] === "execution.json" ? pairedFileClaim("execution.json", executionBytes) : file,
    )
    const payload: Json = { ...manifest, files }
    delete payload["content_digest"]
    await writeFile(
      join(paired, "manifest.json"),
      canonicalJson({ ...payload, content_digest: calculatePairedManifestDigest(payload) }),
    )
    await expect(verifyPairedRunExchange({ inputRoot: paired })).rejects.toMatchObject({
      code: "PAIRED_VERIFY_EXCHANGE_INVALID",
    })
  })

  it("reads a v3 exchange with statistics-paired as it reads v2", async () => {
    const policyFixture = JSON.parse(
      await readFile(
        new URL("../../fixtures/statistics-contract/common-12-v1.json", import.meta.url),
        "utf8",
      ),
    ) as { policy: unknown }
    const parent = await temporary("goppi-paired-v3-statistics-")
    const policy = join(parent, "policy.json")
    await writeFile(policy, `${JSON.stringify(policyFixture.policy)}\n`)
    const results: Json[] = []
    for (const format of ["v2", "v3"] as const) {
      const output = join(parent, `exchange-${format}`)
      await exportPairedRun(
        {
          projectRoot: source.projectRoot,
          alias: source.alias,
          outputRoot: output,
          exchangeFormat: format,
          assignmentSaltOutput: join(parent, `salt-${format}`),
        },
        { packageMeasurement },
      )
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
      results.push((JSON.parse(stdout) as { data: Json }).data)
    }
    const [v2, v3] = results
    expect(v3?.["schema"]).toBe("goppi_eosa.paired_binary_common_report.v1")
    expect(v3?.["source"]).toMatchObject({ kind: "verified_goppi_exchange" })
    expect(v3?.["result"]).toEqual(v2?.["result"])
    expect(v3?.["result"]).toMatchObject({ state: "measured" })
  })
})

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
