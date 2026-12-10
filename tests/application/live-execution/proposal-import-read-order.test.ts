import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import type { ReadProjectFileOptions } from "../../../src/project/artifacts.js"

const reads = vi.hoisted(() => ({
  evidencePaths: [] as string[],
  releaseFirst: undefined as (() => void) | undefined,
}))

vi.mock("../../../src/project/artifacts.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/project/artifacts.js")>()
  return {
    ...actual,
    async readProjectFile(root: string, input: unknown, options?: ReadProjectFileOptions) {
      if (input === ".goppi/c81-order-first.txt") {
        reads.evidencePaths.push(input)
        await new Promise<void>((resolve) => {
          reads.releaseFirst = resolve
        })
        return "first evidence"
      }
      if (input === ".goppi/c81-order-second.txt") {
        reads.evidencePaths.push(input)
        return "second evidence"
      }
      return actual.readProjectFile(root, input, options)
    },
  }
})

import { baselineFailureSource } from "../../../src/application/live-execution/baseline-failure-source-binding.js"
import { initLocalExample } from "../../../src/application/live-execution/example.js"
import {
  importLocalProposal,
  LocalProposalImportSpecSchema,
} from "../../../src/application/live-execution/proposal-import.js"

const roots = new Set<string>()

afterEach(async () => {
  reads.releaseFirst?.()
  reads.evidencePaths = []
  reads.releaseFirst = undefined
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("proposal evidence read order", () => {
  it("does not begin a later evidence read until the preceding reference completes", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-proposal-read-order-"))
    roots.add(root)
    const paths = (await initLocalExample(root, { scenario: "better" })).paths
    const spec = LocalProposalImportSpecSchema.parse(
      JSON.parse(await readFile(join(root, paths.proposal_import), "utf8")),
    )

    const importing = importLocalProposal(
      root,
      {
        ...spec,
        proposal_id: "c81-sequential-evidence-reads",
        failure_summary: {
          ...spec.failure_summary,
          evidence_refs: [
            { kind: "trace", path: ".goppi/c81-order-first.txt" },
            { kind: "decision", path: ".goppi/c81-order-second.txt" },
          ],
        },
      },
      baselineFailureSource,
    )

    await vi.waitFor(() => expect(reads.evidencePaths).toEqual([".goppi/c81-order-first.txt"]), {
      timeout: 5_000,
    })
    reads.releaseFirst?.()
    await expect(importing).resolves.toMatchObject({ kind: "proposal" })
    expect(reads.evidencePaths).toEqual([
      ".goppi/c81-order-first.txt",
      ".goppi/c81-order-second.txt",
    ])
  })
})
