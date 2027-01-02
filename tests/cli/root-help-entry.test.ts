import { spawnSync } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

import { rootUsage } from "../../src/commands/help.js"

const cli = fileURLToPath(new URL("../../dist/cli.mjs", import.meta.url))

describe("bundled CLI root help", () => {
  it("prints the source-owned usage from an unrelated directory", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "goppi-help-"))
    try {
      for (const args of [[], ["--help"]]) {
        const result = spawnSync(process.execPath, [cli, ...args], {
          cwd,
          encoding: "utf8",
        })
        expect(result.error).toBeUndefined()
        expect(result.status).toBe(0)
        expect(result.stdout).toBe(rootUsage())
        expect(result.stderr).toBe("")
      }
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })

  it("keeps extra help arguments on the normal refusal path", () => {
    for (const extra of ["--human", "x".repeat(16_000)]) {
      const result = spawnSync(process.execPath, [cli, "--help", extra], {
        encoding: "utf8",
      })
      expect(result.status).toBe(3)
      expect(result.stdout).toBe("")
      expect(JSON.parse(result.stderr)).toEqual({
        schema: "goppi.cli_error.v2",
        error: {
          code: "CLI_USAGE_INVALID",
          remediation: "Run goppi --help and select a supported command.",
        },
      })
    }
  })
})
