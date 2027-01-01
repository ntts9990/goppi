import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it, vi } from "vitest"

import { runCli } from "../../src/cli/run.js"

const packageJson = JSON.parse(
  await readFile(new URL("../../package.json", import.meta.url), "utf8"),
) as { name: string; version: string }

describe("CLI package identity", () => {
  it("prints the version, and no code number from source, without executing a project command", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "goppi-version-"))
    try {
      await writeFile(join(cwd, "package.json"), '{"name":"unrelated","version":"9.9.9"}')
      const output = { stdout: "", stderr: "" }
      const execute = vi.fn()

      expect(await runCli(["--version"], context(cwd, output), execute)).toBe(0)
      expect(output).toEqual({
        stdout: `${packageJson.name} ${packageJson.version} (code unknown)\n`,
        stderr: "",
      })
      expect(execute).not.toHaveBeenCalled()
      expect(await readdir(cwd)).toEqual(["package.json"])
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })

  it.each([
    ["--version", "--json"],
    ["--version", "extra"],
  ])("refuses a version flag mixed with other arguments: %j", async (...argv) => {
    const output = { stdout: "", stderr: "" }
    expect(await runCli(argv, context(tmpdir(), output))).toBe(3)
    expect(output.stdout).toBe("")
    expect(JSON.parse(output.stderr)).toEqual({
      schema: "goppi.cli_error.v2",
      error: {
        code: "CLI_USAGE_INVALID",
        remediation: "Run goppi --help and select a supported command.",
      },
    })
  })
})

function context(cwd: string, output: { stdout: string; stderr: string }) {
  return {
    cwd,
    env: {},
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
