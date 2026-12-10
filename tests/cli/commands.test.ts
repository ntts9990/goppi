import { chmod, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { runCli } from "../../src/cli/run.js"
import { safeHostEnvironment } from "../../src/commands/environment.js"
import {
  createInventoryFixture,
  fingerprintRepository,
} from "../application/evalset-inventory-fixtures.js"

const COMMANDS = [
  "init",
  "doctor",
  "config",
  "evalset",
  "run",
  "measure",
  "gate",
  "propose",
  "report",
  "cycle",
] as const

describe("complete CLI surface", () => {
  it.each(COMMANDS)("renders stable help for %s", async (command) => {
    // Given
    const output = capture()

    // When
    const exitCode = await runCli([command, "--help"], context(output))

    // Then
    expect(exitCode).toBe(0)
    expect(output.stdout).toContain(`goppi ${command}`)
    expect(output.stderr).toBe("")
  })

  it("renders a JSON setup-incomplete result for an unconfigured live cycle", async () => {
    // Given
    const output = capture()

    // When
    const exitCode = await runCli(["cycle", "--json"], context(output))

    // Then
    expect(exitCode).toBe(2)
    expect(JSON.parse(output.stdout)).toMatchObject({
      schema: "goppi.command_result.v1",
      command: "cycle",
      status: "setup_incomplete",
      code: "ISOLATED_EXECUTION_UNAVAILABLE",
      human_review: "required",
      merge_authorized: false,
      revert_authorized: false,
    })
  })

  it("runs the read-only evalset inventory through the CLI JSON surface", async () => {
    // Given
    const fixture = await createInventoryFixture()
    const output = capture()
    const before = fingerprintRepository(fixture.repository)

    // When
    const exitCode = await runCli(
      ["evalset", "inventory", "--repo", fixture.repository, "--limit", "2", "--json"],
      context(output, fixture.project),
    )

    // Then
    expect(exitCode).toBe(0)
    expect(JSON.parse(output.stdout)).toMatchObject({
      command: "evalset",
      status: "success",
      data: {
        schema: "goppi.evalset_inventory_result.v1",
        candidate_count: 2,
        execution_attempted: false,
        source_write_attempted: false,
      },
    })
    expect(fingerprintRepository(fixture.repository)).toBe(before)
    expect(output.stderr).toBe("")
  })

  it("uses one trusted absolute Git executable supplied by the host", async () => {
    // Given
    const fixture = await createInventoryFixture()
    const output = capture()
    const probe = join(fixture.project, "trusted-git-used")
    const trustedGit = join(fixture.project, "trusted-git.sh")
    await writeFile(
      trustedGit,
      ["#!/bin/sh", `printf x >> '${probe}'`, 'exec /usr/bin/git "$@"'].join("\n"),
      "utf8",
    )
    await chmod(trustedGit, 0o700)

    // When
    const exitCode = await runCli(
      ["evalset", "inventory", "--repo", fixture.repository, "--limit", "1", "--json"],
      context(output, fixture.project, safeHostEnvironment({ GOPPI_GIT_EXECUTABLE: trustedGit })),
    )

    // Then
    expect(exitCode).toBe(0)
    await expect(readFile(probe, "utf8")).resolves.toMatch(/^x+$/)
  })
})

type Capture = { stdout: string; stderr: string }

function capture(): Capture {
  return { stdout: "", stderr: "" }
}

function context(
  output: Capture,
  cwd = join(tmpdir(), "goppi-cli-surface"),
  env: Readonly<Record<string, string | undefined>> = {},
) {
  return {
    cwd,
    env,
    platform: process.platform,
    nodeVersion: process.versions.node,
    stdout: (text: string) => {
      output.stdout += text
    },
    stderr: (text: string) => {
      output.stderr += text
    },
  }
}
