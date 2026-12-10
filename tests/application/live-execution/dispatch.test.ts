import { tmpdir } from "node:os"

import { describe, expect, it, vi } from "vitest"

import {
  type ApplicationCommandRequest,
  ApplicationCommandResultSchema,
} from "../../../src/application/command-contracts.js"
import { refuseLiveCommand } from "../../../src/application/live-command.js"
import {
  type LocalCommandOutcome,
  type LocalCommandPort,
  sealLocalCommandOutcome,
} from "../../../src/application/local-command.js"
import {
  createApplicationCommandService,
  executeApplicationCommand,
} from "../../../src/application/orchestration/command-service.js"

const request: ApplicationCommandRequest = {
  schema: "goppi.command_request.v1",
  command: "cycle",
  args: ["--docker-plan", "example", "--run", "demo-1"],
  format: "json",
  host: { kind: "cli", trusted: true, has_ui: false },
  system: { cwd: tmpdir(), env: {}, node_version: "24.20.0", platform: process.platform },
}
const completed: LocalCommandOutcome = {
  status: "success",
  code: "COMMAND_COMPLETED",
  exit_code: 0,
  data: { classification: "indeterminate", quality_exit_code: 2 },
}

describe("explicit local command dispatch", () => {
  it("preserves default execution refusal for CLI and extension", async () => {
    for (const kind of ["cli", "pi_extension"] as const) {
      expect(
        await executeApplicationCommand({ ...request, host: { ...request.host, kind } }),
      ).toMatchObject({
        status: "setup_incomplete",
        code: "ISOLATED_EXECUTION_UNAVAILABLE",
        exit_code: 2,
      })
    }
  })

  it("dispatches explicit local commands and seals the fixed authority", async () => {
    const executeLocalCommand = vi.fn<LocalCommandPort>(async () => completed)
    const service = createApplicationCommandService({
      executeLiveCommand: refuseLiveCommand,
      executeLocalCommand,
    })
    const result = await service(request)
    expect(executeLocalCommand).toHaveBeenCalledOnce()
    expect(executeLocalCommand.mock.calls[0]?.[0]).toStrictEqual(request)
    expect(ApplicationCommandResultSchema.safeParse(result).success).toBe(true)
    expect(result).toMatchObject({
      ...completed,
      human_review: "required",
      merge_authorized: false,
      revert_authorized: false,
    })
  })

  it("checks host trust and help before invoking the local port", async () => {
    const executeLocalCommand = vi.fn(async () => completed)
    const service = createApplicationCommandService({
      executeLiveCommand: refuseLiveCommand,
      executeLocalCommand,
    })
    expect(await service({ ...request, host: { ...request.host, trusted: false } })).toMatchObject({
      code: "PROJECT_UNTRUSTED",
    })
    expect(await service({ ...request, args: [...request.args, "--help"] })).toMatchObject({
      code: "COMMAND_HELP",
    })
    expect(executeLocalCommand).not.toHaveBeenCalled()
  })

  it("keeps unconfigured cycle and fixture dispatch outside the local port", async () => {
    const executeLocalCommand = vi.fn(async () => completed)
    const service = createApplicationCommandService({
      executeLiveCommand: refuseLiveCommand,
      executeLocalCommand,
    })
    expect(await service({ ...request, args: [] })).toMatchObject({
      code: "ISOLATED_EXECUTION_UNAVAILABLE",
    })
    expect(await service({ ...request, args: [...request.args, "--fixture"] })).toMatchObject({
      code: "COMMAND_INPUT_INVALID",
    })
    expect(executeLocalCommand).not.toHaveBeenCalled()
  })

  it("rejects forged authority and inconsistent result tuples", () => {
    expect(() =>
      sealLocalCommandOutcome(request, { ...completed, merge_authorized: true }),
    ).toThrow()
    expect(() => sealLocalCommandOutcome(request, { ...completed, exit_code: 2 })).toThrow()
    expect(() => sealLocalCommandOutcome(request, { ...completed, data: undefined })).toThrow()
  })
})
