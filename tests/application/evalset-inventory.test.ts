import { access, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "vitest"
import {
  EvalsetInventoryResultSchema,
  inventoryEvalset,
} from "../../src/application/evalset-inventory.js"
import { executeApplicationCommand } from "../../src/application/orchestration/command-service.js"
import { inventoryGitCandidates } from "../../src/evalset/git-candidate-inventory.js"
import { GOPPI_LAYOUT } from "../../src/project/layout.js"
import {
  commandRequest,
  createInventoryFixture,
  createInventoryFixtureWithRepositorySuffix,
  createNestedProjectRepositoryFixture,
  createProjectRepositoryFixture,
  fingerprintRepository,
} from "./evalset-inventory-fixtures.js"

describe("evalset inventory command", () => {
  it("stores metadata-only immutable artifacts without mutating the source repository", async () => {
    // Given
    const fixture = await createInventoryFixture()
    const before = fingerprintRepository(fixture.repository)

    // When
    const result = await executeApplicationCommand(
      commandRequest(fixture.project, ["inventory", "--repo", fixture.repository, "--limit", "2"]),
    )

    // Then
    expect(result).toMatchObject({
      status: "success",
      code: "COMMAND_COMPLETED",
      exit_code: 0,
      human_review: "required",
      merge_authorized: false,
      revert_authorized: false,
      data: {
        schema: "goppi.evalset_inventory_result.v1",
        candidate_count: 2,
        review_status: "pending_human_review",
        execution_attempted: false,
        source_write_attempted: false,
      },
    })
    expect(fingerprintRepository(fixture.repository)).toBe(before)
    const serialized = JSON.stringify(result.data)
    expect(serialized).not.toContain(fixture.repository)
    expect(serialized).not.toContain("first candidate")
    expect(serialized).not.toContain("second candidate")
    const data = EvalsetInventoryResultSchema.parse(result.data)
    await expect(readFile(join(fixture.project, data.inventory_path), "utf8")).resolves.toContain(
      "goppi.git_candidate_inventory.v1",
    )
    expect(data.draft_artifacts).toHaveLength(2)
  })

  it("writes the same bytes to the same paths when repeated", async () => {
    // Given
    const fixture = await createInventoryFixture()
    const request = commandRequest(fixture.project, [
      "inventory",
      "--repo",
      fixture.repository,
      "--limit",
      "2",
    ])

    // When
    const first = await executeApplicationCommand(request)
    const second = await executeApplicationCommand({
      ...request,
      args: ["inventory", "--limit", "2", "--repo", fixture.repository],
    })

    // Then
    expect(second).toEqual(first)
  })

  it("preserves filesystem-significant whitespace in the source repository path", async () => {
    // Given
    const fixture = await createInventoryFixtureWithRepositorySuffix(" ")

    // When
    const result = await executeApplicationCommand(
      commandRequest(fixture.project, ["inventory", "--repo", fixture.repository, "--limit", "2"]),
    )

    // Then
    expect(result).toMatchObject({ status: "success", exit_code: 0 })
  })

  it.each([
    { args: ["inventory"] },
    { args: ["inventory", "--repo", "", "--limit", "2"] },
    { args: ["inventory", "--repo", "/tmp", "--limit", "0"] },
    { args: ["inventory", "--repo", "/tmp", "--limit", "41"] },
    { args: ["inventory", "--repo", "/tmp", "--limit", "2.5"] },
    { args: ["inventory", "--repo", "/tmp", "--limit", "two"] },
    { args: ["inventory", "--repo", "/tmp", "--repo", "/tmp", "--limit", "2"] },
    { args: ["inventory", "--repo", "/tmp", "--limit", "2", "--unknown", "x"] },
  ])("refuses invalid inventory arguments: $args", async ({ args }) => {
    // Given
    const fixture = await createInventoryFixture()

    // When
    const result = await executeApplicationCommand(commandRequest(fixture.project, args))

    // Then
    expect(result).toMatchObject({
      status: "refused",
      code: "COMMAND_INPUT_INVALID",
      exit_code: 3,
    })
  })

  it.each([
    ["missing", ["inventory", "--repo", "/missing"]],
    ["odd", ["inventory", "--repo", "/missing", "--limit"]],
    ["duplicate", ["inventory", "--repo", "/missing", "--repo", "other"]],
    ["unknown", ["inventory", "--repo", "/missing", "--other", "2"]],
    ["flag-looking value", ["inventory", "--repo", "--limit", "--limit", "2"]],
  ])("rejects %s inventory pairs before configuration or Git work", async (_label, args) => {
    const cwd = await mkdtemp(join(tmpdir(), "goppi-inventory-options-"))
    try {
      await expect(inventoryEvalset({ root: cwd, args })).rejects.toMatchObject({
        code: "CLI_USAGE_INVALID",
        context: { command: "evalset inventory" },
      })
      expect(await executeApplicationCommand(commandRequest(cwd, args))).toMatchObject({
        status: "refused",
        code: "COMMAND_INPUT_INVALID",
        exit_code: 3,
        data: { application_code: "CLI_USAGE_INVALID" },
      })
      expect(await readdir(cwd)).toEqual([])
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })

  it("keeps inventory domain errors and wrong-action rejection ahead of effects", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "goppi-inventory-domain-"))
    try {
      await expect(
        inventoryEvalset({
          root: cwd,
          args: ["inventory", "--repo", "/missing", "--limit", "two"],
        }),
      ).rejects.toMatchObject({
        code: "CLI_USAGE_INVALID",
        context: { command: "evalset inventory" },
        cause: expect.any(Error),
      })
      await expect(
        inventoryEvalset({ root: cwd, args: ["other", "--repo", "/missing", "--limit", "2"] }),
      ).rejects.toMatchObject({
        code: "CLI_USAGE_INVALID",
        context: { command: "evalset inventory" },
      })
      expect(await readdir(cwd)).toEqual([])
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })

  it("keeps other evalset commands fail-closed", async () => {
    // Given
    const fixture = await createInventoryFixture()

    // When
    const result = await executeApplicationCommand(
      commandRequest(fixture.project, ["show", "--draft", "sha256:invalid"]),
    )

    // Then
    expect(result).toMatchObject({
      status: "setup_incomplete",
      code: "ISOLATED_EXECUTION_UNAVAILABLE",
      exit_code: 2,
    })
  })

  it("refuses inventory when the project configuration is missing", async () => {
    // Given
    const fixture = await createInventoryFixture()
    await rm(join(fixture.project, ".goppi/config.json"))

    // When
    const result = await executeApplicationCommand(
      commandRequest(fixture.project, ["inventory", "--repo", fixture.repository, "--limit", "2"]),
    )

    // Then
    expect(result).toMatchObject({
      status: "refused",
      code: "COMMAND_INPUT_INVALID",
      exit_code: 3,
      data: { application_code: "PROJECT_CONFIG_MISSING" },
    })
  })

  it("refuses inventory when the project configuration needs migration", async () => {
    // Given
    const fixture = await createInventoryFixture()
    await writeFile(
      join(fixture.project, ".goppi/config.json"),
      '{"schema":"goppi.project_config.v0"}\n',
      "utf8",
    )

    // When
    const result = await executeApplicationCommand(
      commandRequest(fixture.project, ["inventory", "--repo", fixture.repository, "--limit", "2"]),
    )

    // Then
    expect(result).toMatchObject({
      status: "refused",
      code: "COMMAND_INPUT_INVALID",
      exit_code: 3,
      data: { application_code: "PROJECT_CONFIG_INVALID" },
    })
  })

  it("refuses before writing artifacts when the project is the source Git top-level", async () => {
    // Given
    const fixture = await createProjectRepositoryFixture()
    await removeInventoryArtifactDirectories(fixture.project)

    // When
    const result = await executeApplicationCommand(
      commandRequest(fixture.project, ["inventory", "--repo", fixture.repository, "--limit", "1"]),
    )

    // Then
    expect(result).toMatchObject({
      status: "refused",
      code: "COMMAND_INPUT_INVALID",
      exit_code: 3,
      data: { application_code: "EVALSET_SOURCE_PROJECT_OVERLAP" },
    })
    await expectInventoryArtifactsAbsent(fixture.project)
  })

  it("refuses a source subdirectory when the source Git top-level contains the project", async () => {
    // Given
    const fixture = await createNestedProjectRepositoryFixture()
    await removeInventoryArtifactDirectories(fixture.project)

    // When
    const result = await executeApplicationCommand(
      commandRequest(fixture.project, [
        "inventory",
        "--repo",
        fixture.repositorySubdirectory,
        "--limit",
        "1",
      ]),
    )

    // Then
    expect(result).toMatchObject({
      status: "refused",
      code: "COMMAND_INPUT_INVALID",
      exit_code: 3,
      data: { application_code: "EVALSET_SOURCE_PROJECT_OVERLAP" },
    })
    await expectInventoryArtifactsAbsent(fixture.project)
  })

  it("returns a typed refusal when immutable inventory bytes conflict", async () => {
    // Given
    const fixture = await createInventoryFixture()
    const inventory = inventoryGitCandidates({
      schema: "goppi.git_candidate_inventory_request.v1",
      repository_path: fixture.repository,
      limit: 2,
    })
    const artifact = `${GOPPI_LAYOUT.evalsetInventory}/${inventory.content_digest.slice("sha256:".length)}.json`
    await writeFile(join(fixture.project, artifact), '{"conflict":true}\n', {
      encoding: "utf8",
      mode: 0o600,
    })

    // When
    const result = await executeApplicationCommand(
      commandRequest(fixture.project, ["inventory", "--repo", fixture.repository, "--limit", "2"]),
    )

    // Then
    expect(result).toMatchObject({
      status: "refused",
      code: "COMMAND_FAILED",
      exit_code: 3,
      data: { project_code: "IMMUTABLE_CONFLICT" },
    })
  })
})

async function expectInventoryArtifactsAbsent(project: string): Promise<void> {
  await expect(access(join(project, GOPPI_LAYOUT.evalsetInventory))).rejects.toMatchObject({
    code: "ENOENT",
  })
  await expect(access(join(project, GOPPI_LAYOUT.evalsetCandidates))).rejects.toMatchObject({
    code: "ENOENT",
  })
}

async function removeInventoryArtifactDirectories(project: string): Promise<void> {
  await Promise.all([
    rm(join(project, GOPPI_LAYOUT.evalsetInventory), { recursive: true }),
    rm(join(project, GOPPI_LAYOUT.evalsetCandidates), { recursive: true }),
  ])
}
