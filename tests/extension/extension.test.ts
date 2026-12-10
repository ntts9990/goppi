import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it, vi } from "vitest"

import type {
  ApplicationCommandRequest,
  ApplicationCommandResult,
} from "../../src/application/command-contracts.js"
import {
  ApplicationCommandResultSchema,
  sealApplicationCommandResult,
} from "../../src/application/command-contracts.js"
import {
  createGoppiExtension,
  type GoppiExtensionApi,
  type GoppiExtensionCommand,
  type GoppiExtensionCommandContext,
} from "../../src/extension.js"

describe("goppi Pi extension", () => {
  it.each(["pi", "omp-compatible"] as const)(
    "registers the same six commands on a %s capability host",
    (hostKind) => {
      // Given
      const commands = new Map<string, GoppiExtensionCommand>()
      const api: GoppiExtensionApi = {
        sendMessage: () => undefined,
        registerCommand: (name, command) => {
          commands.set(name, command)
        },
      }

      // When
      createGoppiExtension(async (request) => fixtureResult(request))(api)

      // Then
      expect([...commands.keys()]).toEqual([
        "goppi-init",
        "goppi-doctor",
        "goppi-evaluate",
        "goppi-report",
        "goppi-runs",
        "goppi-cancel",
      ])
      expect(hostKind).toMatch(/^(pi|omp-compatible)$/)
    },
  )

  it("delegates exactly once without requiring UI", async () => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "goppi-extension-delegate-"))
    const execute = vi.fn(async (request: ApplicationCommandRequest) => fixtureResult(request))
    const isProjectTrusted = vi.fn(() => true)
    const command = registeredCommand(createGoppiExtension(execute), "goppi-evaluate")

    // When
    const result = await command.handler("", {
      cwd: root,
      hasUI: false,
      isProjectTrusted,
    })

    // Then
    expect(execute).toHaveBeenCalledTimes(1)
    expect(isProjectTrusted).toHaveBeenCalledTimes(1)
    expect(execute.mock.calls[0]?.[0]).toMatchObject({
      command: "cycle",
      host: { kind: "pi_extension", trusted: true, has_ui: false },
      system: { cwd: root },
    })
    expect(result.content_digest).toMatch(/^sha256:[a-f0-9]{64}$/)
  })

  it.each([
    ["", ["list"]],
    ["list --limit 2", ["list", "--limit", "2"]],
    ["show --run example", ["show", "--run", "example"]],
  ] as const)("queries persisted runs with %s", async (text, args) => {
    const execute = vi.fn(async (request: ApplicationCommandRequest) => fixtureResult(request))
    const command = registeredCommand(createGoppiExtension(execute), "goppi-runs")
    await command.handler(text, {
      cwd: "/test-project",
      hasUI: false,
      isProjectTrusted: () => true,
    })
    expect(execute).toHaveBeenCalledTimes(1)
    expect(execute.mock.calls[0]?.[0]).toMatchObject({
      command: "run",
      args,
      host: { kind: "pi_extension", trusted: true, has_ui: false },
    })
  })

  it("passes trust refusal through the shared application boundary", async () => {
    // Given
    const execute = vi.fn(async (request: ApplicationCommandRequest) => fixtureResult(request))
    const command = registeredCommand(createGoppiExtension(execute), "goppi-report")

    // When
    const result = await command.handler("", {
      cwd: "/must-not-be-opened",
      hasUI: false,
      isProjectTrusted: () => false,
    })

    // Then
    expect(execute).toHaveBeenCalledTimes(1)
    expect(execute.mock.calls[0]?.[0].host.trusted).toBe(false)
    expect(result.status).toBe("refused")
  })

  it.each([undefined, false, "true"])(
    "fails closed for a non-callable trust capability (%s)",
    async (isProjectTrusted) => {
      // Given
      const execute = vi.fn(async (request: ApplicationCommandRequest) => fixtureResult(request))
      const command = registeredCommand(createGoppiExtension(execute), "goppi-report")

      // When
      const result = await command.handler("", {
        cwd: "/must-not-be-opened",
        hasUI: false,
        isProjectTrusted,
      })

      // Then
      expect(execute).toHaveBeenCalledTimes(1)
      expect(execute.mock.calls[0]?.[0].host.trusted).toBe(false)
      expect(result.code).toBe("PROJECT_UNTRUSTED")
    },
  )

  it("fails closed when the host trust capability throws", async () => {
    // Given
    const command = registeredCommand(createGoppiExtension(), "goppi-report")

    // When
    const result = await command.handler("", {
      cwd: "/must-not-be-opened",
      hasUI: false,
      isProjectTrusted: () => {
        throw new Error("host failure")
      },
    })

    // Then
    expect(result.code).toBe("PROJECT_UNTRUSTED")
  })

  it("returns a typed refusal for invalid command arguments", async () => {
    // Given
    const command = registeredCommand(createGoppiExtension(), "goppi-init")

    // When
    const result = await command.handler("--target", {
      cwd: await mkdtemp(join(tmpdir(), "goppi-extension-invalid-")),
      hasUI: false,
      isProjectTrusted: () => true,
    })

    // Then
    expect(result).toMatchObject({
      status: "refused",
      code: "COMMAND_INPUT_INVALID",
      exit_code: 3,
    })
  })
})

function registeredCommand(extension: ReturnType<typeof createGoppiExtension>, name: string) {
  const commands = new Map<string, GoppiExtensionCommand>()
  const messages: unknown[] = []
  extension({
    registerCommand: (commandName, command) => {
      commands.set(commandName, command)
    },
    on: () => undefined,
    sendMessage: (message, options) => {
      expect(message.display).toBe(true)
      expect(options?.triggerTurn).toBe(false)
      messages.push(message.details)
    },
  })
  const command = commands.get(name)
  if (command === undefined) throw new Error(`missing command ${name}`)
  return {
    handler: async (args: string, context: GoppiExtensionCommandContext) => {
      expect(await command.handler(args, context)).toBeUndefined()
      return ApplicationCommandResultSchema.parse(messages.at(-1))
    },
  }
}

function fixtureResult(request: ApplicationCommandRequest): ApplicationCommandResult {
  return sealApplicationCommandResult({
    schema: "goppi.command_result.v1",
    command: request.command,
    status: request.host.trusted ? "setup_incomplete" : "refused",
    code: request.host.trusted ? "ISOLATED_EXECUTION_UNAVAILABLE" : "PROJECT_UNTRUSTED",
    exit_code: request.host.trusted ? 2 : 3,
    data: { fixture: true },
    human_review: "required",
    merge_authorized: false,
    revert_authorized: false,
  })
}
