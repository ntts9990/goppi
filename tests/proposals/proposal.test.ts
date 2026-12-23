import { execFileSync } from "node:child_process"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  calculateProposalArtifactDigest,
  ProposalArtifactSchema,
} from "../../src/proposals/contracts.js"
import { calculateHarnessFileDigest } from "../../src/proposals/digests.js"
import {
  createDeterministicProposalProvider,
  createImportedProposalProvider,
} from "../../src/proposals/providers.js"
import { proposeReviewArtifact } from "../../src/proposals/service.js"
import { createFileProposalStore } from "../../src/proposals/store.js"
import { temporaryDirectory } from "../support/temporary-directory.js"
import { createProposalRequest, importedOutput } from "./fixtures.js"

describe("proposeReviewArtifact", () => {
  it("creates a review-only proposal without changing the target or Git", async () => {
    // Given
    const root = await temporaryDirectory("goppi-proposal-")
    await mkdir(join(root, "harness", "skills", "verification"), { recursive: true })
    await writeFile(
      join(root, "harness", "skills", "verification", "SKILL.md"),
      createProposalRequest().target.content,
      "utf8",
    )
    await writeFile(join(root, ".gitignore"), ".goppi/\n", "utf8")
    execFileSync("git", ["init", "-q"], { cwd: root })
    execFileSync("git", ["add", "."], { cwd: root })
    const beforeFile = await readFile(
      join(root, "harness", "skills", "verification", "SKILL.md"),
      "utf8",
    )
    const beforeGit = execFileSync("git", ["status", "--porcelain=v1"], {
      cwd: root,
      encoding: "utf8",
    })

    // When
    const result = await proposeReviewArtifact({
      request: createProposalRequest(),
      provider: createDeterministicProposalProvider(),
      store: createFileProposalStore(root),
    })

    // Then
    expect(result.kind).toBe("proposal")
    if (result.kind !== "proposal") return
    expect(result.artifact.manifest.changes).toHaveLength(1)
    expect(result.artifact.unified_diff).toContain("@@")
    expect(result.artifact.provider.identity.kind).toBe("deterministic")
    expect(result.artifact.provider.output_digest).toMatch(/^sha256:[a-f0-9]{64}$/)
    expect(result.artifact.authority).toEqual({
      human_review: "required",
      apply_authorized: false,
      merge_authorized: false,
    })
    expect(
      await readFile(join(root, "harness", "skills", "verification", "SKILL.md"), "utf8"),
    ).toBe(beforeFile)
    expect(execFileSync("git", ["status", "--porcelain=v1"], { cwd: root, encoding: "utf8" })).toBe(
      beforeGit,
    )
    const stored = JSON.parse(await readFile(result.artifactPath, "utf8"))
    expect(stored.content_digest).toBe(result.artifact.content_digest)
    expect(await readFile(result.diffPath, "utf8")).toBe(result.artifact.unified_diff)
    const applyRoot = await temporaryDirectory("goppi-proposal-apply-")
    const applyTarget = join(applyRoot, "harness", "skills", "verification", "SKILL.md")
    await mkdir(join(applyRoot, "harness", "skills", "verification"), { recursive: true })
    await writeFile(applyTarget, beforeFile, "utf8")
    execFileSync("patch", ["-p1", "-i", result.diffPath], { cwd: applyRoot })
    const appliedContent = await readFile(applyTarget, "utf8")
    expect(calculateHarnessFileDigest(appliedContent)).toBe(result.artifact.target.after_digest)
    const block = createProposalRequest().target.evolve_blocks[0]
    if (block === undefined) return
    expect(appliedContent.slice(0, appliedContent.indexOf(block.start_marker))).toBe(
      beforeFile.slice(0, beforeFile.indexOf(block.start_marker)),
    )
    expect(appliedContent.slice(appliedContent.indexOf(block.end_marker))).toBe(
      beforeFile.slice(beforeFile.indexOf(block.end_marker)),
    )

    const tamperedPayload = {
      ...result.artifact,
      target: { ...result.artifact.target, before_digest: result.artifact.target.after_digest },
    }
    const tampered = {
      ...tamperedPayload,
      content_digest: calculateProposalArtifactDigest(tamperedPayload),
    }
    expect(ProposalArtifactSchema.safeParse(tampered).success).toBe(false)
  })

  it.each([
    ["weak evidence", { evidence_strength: "weak" }, "insufficient_evidence"],
    ["ambiguous evidence", { evidence_strength: "ambiguous" }, "ambiguous_attribution"],
  ] as const)("returns no proposal for %s", async (_label, summaryPatch, reason) => {
    // Given
    const root = await temporaryDirectory("goppi-proposal-")
    const request = createProposalRequest({ failure_summary: summaryPatch })

    // When
    const result = await proposeReviewArtifact({
      request,
      provider: createDeterministicProposalProvider(),
      store: createFileProposalStore(root),
    })

    // Then
    expect(result).toMatchObject({ kind: "no_proposal", reason })
  })

  it("requires an ablation for multi-component attribution", async () => {
    // Given
    const root = await temporaryDirectory("goppi-proposal-")
    const request = createProposalRequest({
      failure_summary: {
        attributions: [
          { component: "skills", evidence_refs: [`sha256:${"c".repeat(64)}`] },
          { component: "memory", evidence_refs: [`sha256:${"d".repeat(64)}`] },
        ],
      },
    })

    // When
    const result = await proposeReviewArtifact({
      request,
      provider: createImportedProposalProvider(importedOutput),
      store: createFileProposalStore(root),
    })

    // Then
    expect(result).toMatchObject({ kind: "no_proposal", reason: "ablation_required" })
  })
})
