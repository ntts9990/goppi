import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { loadLocalNativeCyclePlan } from "../../src/application/live-execution/native-plan.js"
import type { PiThinkingLevel } from "../../src/application/live-execution/pi-profile.js"
import {
  calculatePairedManifestDigest,
  PairedRunExchangeExecutionV2Schema,
  PairedRunExchangeManifestSchema,
  pairedExchangeSchemaBytesV2,
  pairedFileClaim,
  pairedManifestBytes,
} from "../../src/application/paired-run-exchange.js"
import {
  exportPairedRun,
  verifyPairedRunExchange,
} from "../../src/application/paired-run-handoff.js"
import { createHeldInClosedPairedTrajectoryFixture } from "./live-execution/paired-trajectory-fixture.js"

const BASE_EXAMPLE = fileURLToPath(
  new URL(
    "../../fixtures/exchange-contract/examples/paired-run-exchange.v2/retained/paired",
    import.meta.url,
  ),
)

let root: string
let projectRoot: string
let exchange: string
let sent: string

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "goppi-paired-not-sent-")))
  projectRoot = join(root, "project")
  exchange = join(root, "exchange")
  sent = join(root, "sent-exchange")
  await exportRun(projectRoot, exchange)
  await exportRun(join(root, "sent-project"), sent, "high")
}, 120_000)

afterAll(() => rm(root, { recursive: true, force: true }))

describe("a run whose thinking level Goppi did not send", () => {
  it("exports not_sent, because the plan has no level", async () => {
    const { source } = await readExecution(join(exchange, "paired"))
    const plan = await loadLocalNativeCyclePlan(projectRoot, source.plan_digest)
    expect(plan.runner).toMatchObject({ provider: "openai_compatible" })
    expect(plan.runner).not.toHaveProperty("thinking_level")
    expect(source.runner_declaration).toMatchObject({
      provider: "openai_compatible",
      thinking_level: null,
      thinking_level_source: "not_sent",
    })
  })

  it("has the extended schema, and verify-paired refuses it with the base schema", async () => {
    const paired = join(exchange, "paired")
    expect(await readFile(join(paired, "schema.json"))).toEqual(
      pairedExchangeSchemaBytesV2("extended"),
    )
    await expect(verifyPairedRunExchange({ inputRoot: exchange })).resolves.toMatchObject({
      status: "valid",
      format: "v2",
    })
    await expectSchemaRefused(paired, "base")
  })
})

describe("a run whose thinking level Goppi sent", () => {
  it("exports the level of the plan with the base schema", async () => {
    const { source } = await readExecution(join(sent, "paired"))
    const plan = await loadLocalNativeCyclePlan(join(root, "sent-project"), source.plan_digest)
    expect(plan.runner).toMatchObject({
      thinking_level: "high",
      declared_model: { reasoning_request_field: "reasoning_effort" },
    })
    expect(source.runner_declaration).toMatchObject({
      provider: "openai_compatible",
      thinking_level: "high",
      thinking_level_source: "plan",
    })
    expect(await readFile(join(sent, "paired", "schema.json"))).toEqual(
      pairedExchangeSchemaBytesV2("base"),
    )
    await expect(verifyPairedRunExchange({ inputRoot: sent })).resolves.toMatchObject({
      status: "valid",
    })
  })

  it("keeps the base schema, and verify-paired refuses it with the extended schema", async () => {
    const { source } = await readExecution(BASE_EXAMPLE)
    expect(source.runner_declaration.thinking_level_source).toBe("runner_default")
    expect(await readFile(join(BASE_EXAMPLE, "schema.json"))).toEqual(
      pairedExchangeSchemaBytesV2("base"),
    )
    await expectSchemaRefused(BASE_EXAMPLE, "extended")
  })
})

async function exportRun(project: string, outputRoot: string, thinkingLevel?: PiThinkingLevel) {
  await mkdir(project)
  const { alias } = await createHeldInClosedPairedTrajectoryFixture({
    projectRoot: project,
    smallest: true,
    ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
  })
  await exportPairedRun({
    projectRoot: project,
    alias,
    outputRoot,
    exchangeFormat: "v2",
    assignmentSaltOutput: `${outputRoot}-salt`,
  })
}

async function readExecution(paired: string) {
  return PairedRunExchangeExecutionV2Schema.parse(
    JSON.parse(await readFile(join(paired, "execution.json"), "utf8")),
  )
}

/** Replace the schema and seal the manifest again, so that only the schema choice is wrong. */
async function expectSchemaRefused(paired: string, variant: "base" | "extended") {
  const copy = await mkdtemp(join(root, "wrong-schema-"))
  await cp(paired, copy, { recursive: true })
  const schema = pairedExchangeSchemaBytesV2(variant)
  const { content_digest: _digest, ...sealed } = PairedRunExchangeManifestSchema.parse(
    JSON.parse(await readFile(join(copy, "manifest.json"), "utf8")),
  )
  const payload = {
    ...sealed,
    files: sealed.files.map((file) =>
      file.path === "schema.json" ? pairedFileClaim("schema.json", schema) : file,
    ),
  }
  const manifest = { ...payload, content_digest: calculatePairedManifestDigest(payload) }
  await writeFile(join(copy, "schema.json"), schema)
  await writeFile(join(copy, "manifest.json"), pairedManifestBytes(manifest))
  await expect(verifyPairedRunExchange({ inputRoot: copy })).rejects.toMatchObject({
    code: "PAIRED_VERIFY_EXCHANGE_INVALID",
    cause: { message: "PAIRED_EXCHANGE_SCHEMA_UNSUPPORTED" },
  })
}
