import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { afterEach, describe, expect, it, vi } from "vitest"
import { z } from "zod"

import {
  BaselineFailureProjectionError,
  loadAuthenticatedBaselineFailureProjection,
  selectRecordedBaselineFailureCases,
} from "../../../src/application/baseline-discovery/projection.js"
import { loadAuthenticatedBaselineDiscoveryControlSource } from "../../../src/application/baseline-discovery/service.js"
import type { BaselineFailureSource } from "../../../src/application/live-execution/baseline-failure-source.js"
import { baselineFailureSource } from "../../../src/application/live-execution/baseline-failure-source-binding.js"
import { authorPairedPlanDraft } from "../../../src/application/live-execution/paired-plan-authoring.js"
import { authorProposalDraft } from "../../../src/application/live-execution/proposal-authoring.js"
import {
  importLocalProposal,
  LocalProposalImportError,
} from "../../../src/application/live-execution/proposal-import.js"

const FIXTURE = fileURLToPath(new URL("../../fixtures/paired-cycle-baseline/", import.meta.url))
const RUN = "pi-baseline"
const CASE = "aa-case-001"
const SPEC_PATH = ".goppi/authoring/reviewed-proposal-v2.json"
const roots = new Set<string>()

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("paired-cycle baseline failure source", () => {
  it("binds exactly the three baseline-discovery owners in a frozen port", () => {
    expect(Object.isFrozen(baselineFailureSource)).toBe(true)
    expect(Object.keys(baselineFailureSource).sort()).toEqual([
      "loadControlSource",
      "loadFailureProjection",
      "selectRecordedFailureCases",
    ])
    expect(baselineFailureSource.loadControlSource).toBe(
      loadAuthenticatedBaselineDiscoveryControlSource,
    )
    expect(baselineFailureSource.loadFailureProjection).toBe(
      loadAuthenticatedBaselineFailureProjection,
    )
    expect(baselineFailureSource.selectRecordedFailureCases).toBe(
      selectRecordedBaselineFailureCases,
    )
  })

  it("rejects invalid input before reading any baseline", async () => {
    const source = refusingSource(new Error("no baseline read is allowed"))
    const projectRoot = "/nonexistent-paired-cycle-project"

    await expect(
      authorProposalDraft({ projectRoot, alias: "Not A Run Alias" }, source),
    ).rejects.toBeInstanceOf(z.ZodError)
    await expect(
      authorProposalDraft({ projectRoot, alias: RUN, caseId: "" }, source),
    ).rejects.toMatchObject({ code: "PROPOSAL_DRAFT_SOURCE_INVALID" })
    await expect(
      importLocalProposal(projectRoot, { schema: "goppi.proposal_import_spec.v2" }, source),
    ).rejects.toBeInstanceOf(z.ZodError)
    for (const input of [
      { alias: "Not A Run Alias", caseId: CASE, repeats: "1" },
      { alias: RUN, caseId: "--case", repeats: "1" },
      { alias: RUN, caseId: CASE, repeats: "0" },
    ])
      await expect(
        authorPairedPlanDraft({ projectRoot, proposal: "reviewed-proposal", ...input }, source),
      ).rejects.toMatchObject({ code: "PAIRED_PLAN_DRAFT_INPUT_INVALID" })

    for (const member of Object.values(source)) expect(member).not.toHaveBeenCalled()
  })

  it("reports every refused baseline read with that refusal as its cause", async () => {
    const root = await materialize()
    const spec = JSON.parse(await readFile(join(root, SPEC_PATH), "utf8")) as unknown
    const refusal = new Error("refused by the bound baseline source")
    const source = refusingSource(refusal)

    const imported = await rejection(importLocalProposal(root, spec, source))
    expect(imported).toBeInstanceOf(LocalProposalImportError)
    expect(imported).toMatchObject({ code: "BASELINE_FAILURE_INVALID" })
    expect(imported.cause).toBe(refusal)

    const drafted = await rejection(
      authorProposalDraft({ projectRoot: root, alias: RUN, caseId: CASE }, source),
    )
    expect(drafted).toMatchObject({
      code: "PROPOSAL_DRAFT_SOURCE_INVALID",
      cause: { code: "BASELINE_FAILURE_INVALID" },
    })
    expect(causeAt(drafted, 2)).toBe(refusal)

    const selected = await rejection(authorProposalDraft({ projectRoot: root, alias: RUN }, source))
    expect(selected).toMatchObject({ code: "PROPOSAL_DRAFT_SOURCE_INVALID" })
    expect(selected.cause).toBe(refusal)

    const planInput = {
      projectRoot: root,
      proposal: "reviewed-proposal",
      alias: RUN,
      caseId: CASE,
      repeats: "2",
    }
    const planned = await rejection(authorPairedPlanDraft(planInput, source))
    expect(planned).toMatchObject({
      code: "PAIRED_PLAN_DRAFT_SOURCE_INVALID",
      cause: { code: "BASELINE_FAILURE_INVALID" },
    })
    expect(causeAt(planned, 2)).toBe(refusal)

    const controls = await rejection(
      authorPairedPlanDraft(planInput, {
        loadFailureProjection: baselineFailureSource.loadFailureProjection,
        loadControlSource: async () => {
          throw refusal
        },
      }),
    )
    expect(controls).toMatchObject({ code: "PAIRED_PLAN_DRAFT_SOURCE_INVALID" })
    expect(controls.cause).toBe(refusal)
  })

  it("keeps the baseline owner's projection refusal object as the import cause", async () => {
    const root = await materialize()
    const spec = JSON.parse(await readFile(join(root, SPEC_PATH), "utf8")) as {
      failure_summary: Record<string, unknown>
    }
    const result = join(root, `.goppi/baseline-discoveries/${RUN}/result.json`)
    const representative = {
      unknown_case: { alias: RUN, caseId: "aa-case-999", prepare: async () => {} },
      missing_baseline: { alias: "missing-baseline", caseId: CASE, prepare: async () => {} },
      tampered_result: {
        alias: RUN,
        caseId: CASE,
        prepare: async () => {
          const text = await readFile(result, "utf8")
          await writeFile(result, text.replace('"status":"complete"', '"status":"partial"'))
        },
      },
    }
    for (const [name, failure] of Object.entries(representative)) {
      await failure.prepare()
      const input = { projectRoot: root, alias: failure.alias, caseId: failure.caseId }
      expect(
        await rejection(loadAuthenticatedBaselineFailureProjection(input)),
        name,
      ).toBeInstanceOf(BaselineFailureProjectionError)

      let refused: unknown
      const observed = {
        loadFailureProjection: (request: typeof input) =>
          baselineFailureSource.loadFailureProjection(request).catch((cause: unknown) => {
            refused = cause
            throw cause
          }),
      }
      const imported = await rejection(
        importLocalProposal(
          root,
          {
            ...spec,
            failure_summary: {
              ...spec.failure_summary,
              baseline_failure: { run: failure.alias, case_id: failure.caseId },
            },
          },
          observed,
        ),
      )
      expect(imported, name).toMatchObject({ code: "BASELINE_FAILURE_INVALID" })
      expect(refused, name).toBeInstanceOf(BaselineFailureProjectionError)
      expect(imported.cause, name).toBe(refused)
    }
  })
})

function refusingSource(refusal: Error) {
  const refuse = async () => {
    throw refusal
  }
  return {
    loadControlSource: vi.fn(refuse),
    loadFailureProjection: vi.fn(refuse),
    selectRecordedFailureCases: vi.fn(refuse),
  } satisfies BaselineFailureSource
}

async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise
  } catch (error) {
    if (error instanceof Error) return error
    throw new Error("expected an Error rejection")
  }
  throw new Error("expected a rejection")
}

function causeAt(error: Error, depth: number): unknown {
  let current: unknown = error
  for (let index = 0; index < depth; index += 1)
    current = current instanceof Error ? current.cause : undefined
  return current
}

async function materialize(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "goppi-baseline-failure-source-"))
  roots.add(root)
  const manifest = JSON.parse(await readFile(join(FIXTURE, "manifest.json"), "utf8")) as Readonly<{
    files: readonly Readonly<{ path: string; sha256: string }>[]
  }>
  for (const file of manifest.files) {
    const bytes = await readFile(join(FIXTURE, "project", file.path))
    if (createHash("sha256").update(bytes).digest("hex") !== file.sha256)
      throw new Error(`fixture bytes changed: ${file.path}`)
    await mkdir(dirname(join(root, file.path)), { recursive: true, mode: 0o700 })
    await writeFile(join(root, file.path), bytes, { flag: "wx", mode: 0o600 })
  }
  return root
}
