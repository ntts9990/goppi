import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"
import {
  BASELINE_CASE_EXCHANGE_ERROR_CODES,
  type BaselineCaseExchangeErrorCode,
} from "../../src/application/baseline-discovery/errors.js"
import { sealApplicationCommandResult } from "../../src/application/command-contracts.js"
import { renderApplicationCommand } from "../../src/application/command-presentation.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../src/content-addressing/length-prefixed-sha256.js"

const faults = vi.hoisted(() => ({
  batchBeforeWrite: false,
  batchAfterFirstWrite: false,
  manifestAfterWrite: false,
}))

vi.mock("../../src/project/immutable-artifacts.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/project/immutable-artifacts.js")>()
  return {
    ...actual,
    writeImmutableProjectBatch: async (
      ...args: Parameters<typeof actual.writeImmutableProjectBatch>
    ) => {
      if (faults.batchBeforeWrite) throw new Error("private batch canary")
      if (faults.batchAfterFirstWrite) {
        await actual.writeImmutableProjectBatch(args[0], args[1].slice(0, 1))
        throw new Error("private mid-batch canary")
      }
      return actual.writeImmutableProjectBatch(...args)
    },
    writeImmutableProjectJson: async (
      ...args: Parameters<typeof actual.writeImmutableProjectJson>
    ) => {
      const result = await actual.writeImmutableProjectJson(...args)
      if (faults.manifestAfterWrite) throw new Error("private manifest canary")
      return result
    },
  }
})

import { BaselineCaseExchangeError as PureBaselineCaseExchangeError } from "../../src/application/baseline-discovery/errors.js"
import {
  BaselineCaseExchangeError,
  publishBaselineExchangeFiles,
  reserveFreshBaselineExchangeOutput,
} from "../../src/application/baseline-discovery/export.js"
import {
  BASELINE_CASE_EXCHANGE_V1_FORMAT_SCOPE,
  BASELINE_CASE_EXCHANGE_V1_MANIFEST_DOMAIN,
  BASELINE_CASE_EXCHANGE_V1_MANIFEST_SCHEMA,
  BaselineCaseExchangeManifestSchema,
} from "../../src/application/baseline-discovery/export-manifest-contract.js"

const roots: string[] = []

afterEach(async () => {
  faults.batchBeforeWrite = false
  faults.batchAfterFirstWrite = false
  faults.manifestAfterWrite = false
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("baseline exchange output boundary", () => {
  it("preserves the legacy error import identity", () => {
    expect(BaselineCaseExchangeError).toBe(PureBaselineCaseExchangeError)
  })

  it.each([
    [
      "BASELINE_EXCHANGE_SOURCE_INCOMPLETE",
      "Inspect the stored baseline read-only and export only after a completed result is available.",
    ],
    [
      "BASELINE_EXCHANGE_SOURCE_INVALID",
      "Inspect the stored baseline and retained evidence read-only before retrying the export.",
    ],
    [
      "BASELINE_EXCHANGE_ANSWER_UNAVAILABLE",
      "Retry the export without --include-answers, or use a baseline retained for private audit.",
    ],
    [
      "BASELINE_EXCHANGE_OUTPUT_INVALID",
      "Choose a fresh absolute output outside the project with an existing writable parent.",
    ],
  ] as const)("renders finite human remediation for %s", (code, remediation) => {
    expect(renderApplicationCommand(refusal(code))).toBe(
      `goppi run: refused (${code}, exit 3)\nNext: ${remediation}\n`,
    )
  })

  it("keeps malformed and unrelated storage failures on the generic fallback", () => {
    for (const data of [
      { storage_code: "private output canary" },
      { storage_code: 42 },
      { storage_code: "BASELINE_EXCHANGE_OUTPUT_INVALID", extra: "private output canary" },
    ]) {
      const malformed = sealApplicationCommandResult({ ...refusalPayload(), data })
      expect(renderApplicationCommand(malformed)).toBe(
        "goppi run: refused (COMMAND_FAILED, exit 3)\n",
      )
      expect(renderApplicationCommand(malformed)).not.toContain("private output canary")
    }
    const unrelated = sealApplicationCommandResult({
      ...refusalPayload(),
      command: "baseline",
      data: { storage_code: "BASELINE_EXCHANGE_OUTPUT_INVALID" },
    })
    expect(renderApplicationCommand(unrelated)).toBe(
      "goppi baseline: refused (COMMAND_FAILED, exit 3)\n",
    )
  })

  it.each(["existing target", "missing parent", "parent is not a directory"] as const)(
    "maps %s to the finite output error",
    async (scenario) => {
      const project = await temporary("project")
      const external = await temporary("external")
      let output = join(external, "exchange")
      if (scenario === "existing target") await mkdir(output, { mode: 0o700 })
      if (scenario === "missing parent") output = join(external, "missing", "exchange")
      if (scenario === "parent is not a directory") {
        const parentFile = join(external, "parent-file")
        await writeFile(parentFile, "not a directory", { mode: 0o600 })
        output = join(parentFile, "exchange")
      }

      await expect(reserveFreshBaselineExchangeOutput(project, output)).rejects.toMatchObject({
        code: "BASELINE_EXCHANGE_OUTPUT_INVALID",
      })
      if (scenario === "existing target") expect((await stat(output)).isDirectory()).toBe(true)
      if (scenario === "missing parent")
        await expect(stat(join(external, "missing"))).rejects.toMatchObject({ code: "ENOENT" })
    },
  )

  it("does not relabel a missing source project as a destination error", async () => {
    const missingProjectParent = await temporary("missing-project")
    const external = await temporary("external")
    const missingProject = join(missingProjectParent, "absent")
    let observed: unknown
    try {
      await reserveFreshBaselineExchangeOutput(missingProject, join(external, "exchange"))
    } catch (error) {
      observed = error
    }
    expect(observed).toBeDefined()
    expect(observed).not.toBeInstanceOf(BaselineCaseExchangeError)
  })

  it("maps a batch failure before publication and leaves no prefix", async () => {
    const parent = await temporary("batch")
    faults.batchBeforeWrite = true

    await expect(
      publishBaselineExchangeFiles(
        parent,
        [{ path: "exchange/export.json", content: "export\n" }],
        "exchange/manifest.json",
        manifestFixture(),
      ),
    ).rejects.toMatchObject({ code: "BASELINE_EXCHANGE_OUTPUT_INVALID" })
    await expect(stat(join(parent, "exchange"))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("maps a mid-batch failure and preserves only the published prefix", async () => {
    const parent = await temporary("mid-batch")
    faults.batchAfterFirstWrite = true

    await expect(
      publishBaselineExchangeFiles(
        parent,
        [
          { path: "exchange/export.json", content: "export\n" },
          { path: "exchange/rows.jsonl", content: "row\n" },
        ],
        "exchange/manifest.json",
        manifestFixture(),
      ),
    ).rejects.toMatchObject({ code: "BASELINE_EXCHANGE_OUTPUT_INVALID" })
    await expect(readFile(join(parent, "exchange/export.json"), "utf8")).resolves.toBe("export\n")
    await expect(stat(join(parent, "exchange/rows.jsonl"))).rejects.toMatchObject({
      code: "ENOENT",
    })
    await expect(stat(join(parent, "exchange/manifest.json"))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it("maps a post-write manifest failure and preserves the complete published prefix", async () => {
    const parent = await temporary("manifest")
    faults.manifestAfterWrite = true

    await expect(
      publishBaselineExchangeFiles(
        parent,
        [
          { path: "exchange/export.json", content: "export\n" },
          { path: "exchange/rows.jsonl", content: "row\n" },
        ],
        "exchange/manifest.json",
        manifestFixture(),
      ),
    ).rejects.toMatchObject({ code: "BASELINE_EXCHANGE_OUTPUT_INVALID" })
    await expect(readFile(join(parent, "exchange/export.json"), "utf8")).resolves.toBe("export\n")
    await expect(readFile(join(parent, "exchange/rows.jsonl"), "utf8")).resolves.toBe("row\n")
    const storedManifest = JSON.parse(
      await readFile(join(parent, "exchange/manifest.json"), "utf8"),
    )
    expect(BaselineCaseExchangeManifestSchema.parse(storedManifest)).toEqual(manifestFixture())
  })
})

async function temporary(name: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), `goppi-baseline-output-${name}-`))
  roots.push(root)
  return root
}

function manifestFixture() {
  const payload = {
    schema: BASELINE_CASE_EXCHANGE_V1_MANIFEST_SCHEMA,
    format_scope: BASELINE_CASE_EXCHANGE_V1_FORMAT_SCOPE,
    status: "complete" as const,
    manifest_written_last: true as const,
    immutable_fresh_output: true as const,
    source_result_digest: `sha256:${"a".repeat(64)}`,
    files: ["export.json", "rows.jsonl", "schema.json"].map((path) => ({
      path,
      sha256: `sha256:${"b".repeat(64)}`,
      bytes: 0,
    })),
  }
  return BaselineCaseExchangeManifestSchema.parse({
    ...payload,
    content_digest: calculateLengthPrefixedSha256([
      BASELINE_CASE_EXCHANGE_V1_MANIFEST_DOMAIN,
      canonicalJson(payload),
    ]),
  })
}

function refusal(code: BaselineCaseExchangeErrorCode) {
  expect(BASELINE_CASE_EXCHANGE_ERROR_CODES).toContain(code)
  return sealApplicationCommandResult({ ...refusalPayload(), data: { storage_code: code } })
}

function refusalPayload() {
  return {
    schema: "goppi.command_result.v1" as const,
    command: "run" as const,
    status: "refused" as const,
    code: "COMMAND_FAILED" as const,
    exit_code: 3 as const,
    human_review: "required" as const,
    merge_authorized: false as const,
    revert_authorized: false as const,
  }
}
