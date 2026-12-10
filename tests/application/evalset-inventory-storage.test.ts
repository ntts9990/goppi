import { access, mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { createAuthoringTaskDrafts } from "../../src/evalset/draft-task.js"
import { inventoryGitCandidates } from "../../src/evalset/git-candidate-inventory.js"
import { storeInventoryArtifacts } from "../../src/evalset/inventory-storage.js"
import { GOPPI_LAYOUT } from "../../src/project/layout.js"
import { createInventoryFixture } from "./evalset-inventory-fixtures.js"

/**
 * Each fixture initialises a real git repository and lands two commits through the git
 * binary, so a case costs as many `git` processes as it builds fixtures. That is the
 * point of the fixture -- the inventory reads real history -- and it is also why the
 * timeout allows room for process startup on a busy runner. The 45 s is deliberately not
 * the publication scan's own 30 s stop, so a stalled
 * scan surfaces as its own named error rather than racing this timeout.
 */
describe("evalset inventory artifact storage", { timeout: 45_000 }, () => {
  it("refuses different bytes at an existing content-addressed path", async () => {
    // Given
    const fixture = await createInventoryFixture()
    const inventory = inventoryGitCandidates({
      schema: "goppi.git_candidate_inventory_request.v1",
      repository_path: fixture.repository,
      limit: 2,
    })
    const path = `${GOPPI_LAYOUT.evalsetInventory}/${inventory.content_digest.slice("sha256:".length)}.json`
    await writeFile(join(fixture.project, path), '{"conflict":true}\n', {
      encoding: "utf8",
      mode: 0o600,
    })

    // When
    const store = storeInventoryArtifacts({
      project_root: fixture.project,
      inventory,
      drafts: createAuthoringTaskDrafts(inventory),
    })

    // Then
    await expect(store).rejects.toMatchObject({
      name: "ProjectError",
      code: "IMMUTABLE_CONFLICT",
    })
  })

  it("preflights every artifact before writing when a later draft conflicts", async () => {
    // Given
    const fixture = await createInventoryFixture()
    const inventory = inventoryGitCandidates({
      schema: "goppi.git_candidate_inventory_request.v1",
      repository_path: fixture.repository,
      limit: 2,
    })
    const drafts = createAuthoringTaskDrafts(inventory)
    const firstDraft = drafts.at(0)
    const laterDraft = drafts.at(1)
    if (firstDraft === undefined || laterDraft === undefined) {
      throw new Error("inventory fixture must create two drafts")
    }
    const inventoryPath = `${GOPPI_LAYOUT.evalsetInventory}/${inventory.content_digest.slice("sha256:".length)}.json`
    const firstDraftPath = `${GOPPI_LAYOUT.evalsetCandidates}/${firstDraft.content_digest.slice("sha256:".length)}.json`
    const laterDraftPath = `${GOPPI_LAYOUT.evalsetCandidates}/${laterDraft.content_digest.slice("sha256:".length)}.json`
    await mkdir(join(fixture.project, GOPPI_LAYOUT.evalsetCandidates), { recursive: true })
    await writeFile(join(fixture.project, laterDraftPath), '{"conflict":true}\n', {
      encoding: "utf8",
      mode: 0o600,
    })

    // When
    const store = storeInventoryArtifacts({
      project_root: fixture.project,
      inventory,
      drafts,
    })

    // Then
    await expect(store).rejects.toMatchObject({
      name: "ProjectError",
      code: "IMMUTABLE_CONFLICT",
    })
    await expect(access(join(fixture.project, inventoryPath))).rejects.toMatchObject({
      code: "ENOENT",
    })
    await expect(access(join(fixture.project, firstDraftPath))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })
})

/**
 * The compatibility case builds four of those git-backed fixtures and races two writers
 * over one of them. Its timeout allows room for concurrent process startup on a busy runner.
 */
describe("evalset immutable writer compatibility", { timeout: 45_000 }, () => {
  it("preserves generic bytes and typed inventory validation", async () => {
    const fixture = await createInventoryFixture()
    const inventory = inventoryGitCandidates({
      schema: "goppi.git_candidate_inventory_request.v1",
      repository_path: fixture.repository,
      limit: 2,
    })
    const drafts = createAuthoringTaskDrafts(inventory)
    const inventoryPath = join(
      fixture.project,
      GOPPI_LAYOUT.evalsetInventory,
      `${inventory.content_digest.slice("sha256:".length)}.json`,
    )

    const first = await storeInventoryArtifacts({
      project_root: fixture.project,
      inventory,
      drafts,
    })
    const originalBytes = await readFile(inventoryPath, "utf8")
    const second = await storeInventoryArtifacts({
      project_root: fixture.project,
      inventory,
      drafts,
    })
    const races = await Promise.allSettled([
      storeInventoryArtifacts({ project_root: fixture.project, inventory, drafts }),
      storeInventoryArtifacts({ project_root: fixture.project, inventory, drafts }),
    ])

    expect(second).toEqual(first)
    expect(await readFile(inventoryPath, "utf8")).toBe(originalBytes)
    expect(races.every((result) => result.status === "fulfilled")).toBe(true)

    for (const bytes of ['{"different":true}\n', "not-json\n"]) {
      const conflictingFixture = await createInventoryFixture()
      const conflictingInventory = inventoryGitCandidates({
        schema: "goppi.git_candidate_inventory_request.v1",
        repository_path: conflictingFixture.repository,
        limit: 2,
      })
      const path = join(
        conflictingFixture.project,
        GOPPI_LAYOUT.evalsetInventory,
        `${conflictingInventory.content_digest.slice("sha256:".length)}.json`,
      )
      await writeFile(path, bytes, { encoding: "utf8", mode: 0o600 })
      await expect(
        storeInventoryArtifacts({
          project_root: conflictingFixture.project,
          inventory: conflictingInventory,
          drafts: createAuthoringTaskDrafts(conflictingInventory),
        }),
      ).rejects.toMatchObject({ code: "IMMUTABLE_CONFLICT" })
    }

    const invalidFixture = await createInventoryFixture()
    await expect(
      storeInventoryArtifacts({
        project_root: invalidFixture.project,
        inventory: { ...inventory, schema: "goppi.invalid_inventory.v1" },
        drafts: [],
      }),
    ).rejects.toMatchObject({ name: "ZodError" })
  })
})
