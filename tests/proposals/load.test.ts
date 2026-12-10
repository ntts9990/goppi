import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"

import { loadStoredProposal } from "../../src/proposals/load.js"
import { createImportedProposalProvider } from "../../src/proposals/providers.js"
import { proposeReviewArtifact } from "../../src/proposals/service.js"
import { createFileProposalStore } from "../../src/proposals/store.js"
import { createProposalRequest, importedOutput } from "./fixtures.js"

const roots = new Set<string>()

afterEach(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true })
  roots.clear()
})

describe("stored proposal loader", () => {
  it("loads only when immutable JSON and diff bytes agree", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-proposal-load-"))
    roots.add(root)
    const result = await proposeReviewArtifact({
      request: createProposalRequest(),
      provider: createImportedProposalProvider(importedOutput),
      store: createFileProposalStore(root),
    })
    expect(result.kind).toBe("proposal")
    if (result.kind !== "proposal") return

    await expect(loadStoredProposal(root, result.artifact.content_digest)).resolves.toEqual(
      result.artifact,
    )
    await writeFile(result.diffPath, "substituted", { mode: 0o600 })
    await expect(loadStoredProposal(root, result.artifact.content_digest)).rejects.toThrow(
      "stored proposal artifacts disagree",
    )
  })
})
