import { describe, expect, it, vi } from "vitest"

import { sealApplicationCommandResult } from "../../src/application/command-contracts.js"
import { runCli } from "../../src/cli/run.js"

describe("explicit machine envelope", () => {
  it.each(["init", "doctor", "config", "run"] as const)(
    "preserves legacy %s JSON and exposes the sealed result on request",
    async (command) => {
      const result = sealApplicationCommandResult({
        schema: "goppi.command_result.v1",
        command,
        status: "success",
        code: "COMMAND_COMPLETED",
        exit_code: 0,
        data: { useful: true },
        human_review: "required",
        merge_authorized: false,
        revert_authorized: false,
      })
      const execute = vi.fn(async () => result)
      const stdout = vi.fn()
      const context = {
        cwd: "/test-project",
        env: {},
        platform: process.platform,
        nodeVersion: process.versions.node,
        stdout,
        stderr: vi.fn(),
      }
      expect(await runCli([command, "--json"], context, execute)).toBe(0)
      expect(stdout).toHaveBeenLastCalledWith(
        `${JSON.stringify(command === "run" ? result : result.data)}\n`,
      )
      expect(await runCli([command, "--json-envelope"], context, execute)).toBe(0)
      expect(stdout).toHaveBeenLastCalledWith(`${JSON.stringify(result)}\n`)
      expect(execute).toHaveBeenLastCalledWith(
        expect.objectContaining({ args: [], format: "json" }),
      )
    },
  )

  it.each(["--json", "--human"])("rejects envelope with %s before dispatch", async (flag) => {
    const execute = vi.fn()
    const stdout = vi.fn()
    const stderr = vi.fn()
    expect(
      await runCli(
        ["doctor", "--json-envelope", flag],
        {
          cwd: "/test-project",
          env: {},
          platform: process.platform,
          nodeVersion: process.versions.node,
          stdout,
          stderr,
        },
        execute,
      ),
    ).toBe(3)
    expect(execute).not.toHaveBeenCalled()
    expect(stdout).not.toHaveBeenCalled()
    expect(JSON.parse(stderr.mock.calls[0]?.[0] as string)).toMatchObject({
      schema: "goppi.cli_error.v2",
      error: { code: "CLI_USAGE_INVALID", remediation: expect.stringContaining("goppi doctor") },
    })
  })
})
