import { mkdir, mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it, vi } from "vitest"
import type { ApplicationCommandRequest } from "../../src/application/command-contracts.js"
import { ApplicationError } from "../../src/application/errors.js"
import type { LiveCommandPort } from "../../src/application/live-command.js"
import { ObservationStoreError } from "../../src/application/observations/store.js"
import {
  type ApplicationCommandService,
  createApplicationCommandService,
  executeApplicationCommand,
  runReadQuery,
} from "../../src/application/orchestration/command-service.js"
import { ProjectError } from "../../src/project/errors.js"
import { ProjectDataIdentityError } from "../../src/project/project-identity-store.js"

const legacyApplicationCommandService: ApplicationCommandService = executeApplicationCommand

const fixedRunRequest = {
  schema: "goppi.command_request.v1",
  command: "run",
  args: [],
  format: "json",
  host: { kind: "cli", trusted: true, has_ui: false },
  system: {
    cwd: "/workspace",
    env: {},
    node_version: "24.20.0",
    platform: "linux",
  },
} satisfies ApplicationCommandRequest

describe("executeApplicationCommand", () => {
  it("refuses an untrusted host before project initialization", async () => {
    // Given
    const root = join(await mkdtemp(join(tmpdir(), "goppi-untrusted-")), "missing")

    // When
    const result = await executeApplicationCommand({
      schema: "goppi.command_request.v1",
      command: "init",
      args: ["--target", "./harness"],
      format: "json",
      host: { kind: "pi_extension", trusted: false, has_ui: false },
      system: system(root),
    })

    // Then
    expect(result).toMatchObject({
      status: "refused",
      code: "PROJECT_UNTRUSTED",
      exit_code: 3,
      human_review: "required",
      merge_authorized: false,
      revert_authorized: false,
    })
  })

  it("preserves the existing one-argument command service signature", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-command-signature-"))

    const result = await legacyApplicationCommandService(commandRequest(root, "run"))

    expect(result).toMatchObject({
      status: "setup_incomplete",
      code: "ISOLATED_EXECUTION_UNAVAILABLE",
      exit_code: 2,
    })
  })

  it("initializes through the shared service when trusted", async () => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "goppi-command-init-"))
    await mkdir(join(root, "harness"))

    // When
    const result = await executeApplicationCommand({
      schema: "goppi.command_request.v1",
      command: "init",
      args: ["--target", "./harness"],
      format: "json",
      host: { kind: "cli", trusted: true, has_ui: false },
      system: system(root),
    })

    // Then
    expect(result.status).toBe("success")
    expect(result.code).toBe("COMMAND_COMPLETED")
    expect(result.content_digest).toMatch(/^sha256:[a-f0-9]{64}$/)
  })

  it.each(["evalset", "run", "measure", "gate", "propose", "report", "cycle"] as const)(
    "fails closed without spawning for the unconfigured %s command",
    async (command) => {
      // Given
      const root = await mkdtemp(join(tmpdir(), `goppi-${command}-`))

      // When
      const result = await executeApplicationCommand({
        schema: "goppi.command_request.v1",
        command,
        args: [],
        format: "json",
        host: { kind: "cli", trusted: true, has_ui: false },
        system: system(root),
      })

      // Then
      expect(result).toMatchObject({
        status: "setup_incomplete",
        code: "ISOLATED_EXECUTION_UNAVAILABLE",
        exit_code: 2,
      })
    },
  )

  it("seals an injected refusal-only outcome for a trusted non-fixture command", async () => {
    const executeLiveCommand = vi.fn<LiveCommandPort>(async () => ({
      status: "setup_incomplete",
      code: "ISOLATED_EXECUTION_UNAVAILABLE",
      exit_code: 2,
    }))
    const service = createApplicationCommandService({ executeLiveCommand })

    const result = await service(fixedRunRequest)

    expect(executeLiveCommand).toHaveBeenCalledOnce()
    expect(executeLiveCommand).toHaveBeenCalledWith(fixedRunRequest)
    expect(result).toEqual({
      schema: "goppi.command_result.v1",
      command: "run",
      status: "setup_incomplete",
      code: "ISOLATED_EXECUTION_UNAVAILABLE",
      exit_code: 2,
      data: {
        spawn_attempted: false,
        remediation: "Complete project setup and use the fixture pilot before live execution.",
      },
      human_review: "required",
      merge_authorized: false,
      revert_authorized: false,
      content_digest: "sha256:298f9c3f1adf152f519149db8e4365db2452b5608a91c75de49f0cb023ba0455",
    })
  })

  it("locks the exact refusal, help, and unavailable command results", async () => {
    await expect(
      executeApplicationCommand({
        ...fixedRunRequest,
        host: { ...fixedRunRequest.host, trusted: false },
      }),
    ).resolves.toEqual({
      schema: "goppi.command_result.v1",
      command: "run",
      status: "refused",
      code: "PROJECT_UNTRUSTED",
      exit_code: 3,
      data: { access: "denied" },
      human_review: "required",
      merge_authorized: false,
      revert_authorized: false,
      content_digest: "sha256:34b56fcfd8e171fcd8a15d3933150b202ee646e427bc6d67a06cb1dad54322d8",
    })
    await expect(
      executeApplicationCommand({ ...fixedRunRequest, args: ["--help"] }),
    ).resolves.toEqual({
      schema: "goppi.command_result.v1",
      command: "run",
      status: "success",
      code: "COMMAND_HELP",
      exit_code: 0,
      data: { help: true },
      human_review: "required",
      merge_authorized: false,
      revert_authorized: false,
      content_digest: "sha256:e64b47b34b9c72791a51217b80c935aca310ccb5e97f8e05ae393da0f4684bcb",
    })
    await expect(executeApplicationCommand(fixedRunRequest)).resolves.toEqual({
      schema: "goppi.command_result.v1",
      command: "run",
      status: "setup_incomplete",
      code: "ISOLATED_EXECUTION_UNAVAILABLE",
      exit_code: 2,
      data: {
        spawn_attempted: false,
        remediation: "Complete project setup and use the fixture pilot before live execution.",
      },
      human_review: "required",
      merge_authorized: false,
      revert_authorized: false,
      content_digest: "sha256:298f9c3f1adf152f519149db8e4365db2452b5608a91c75de49f0cb023ba0455",
    })
  })

  it("locks the exact evalset help topic result", async () => {
    await expect(
      executeApplicationCommand({
        ...fixedRunRequest,
        command: "evalset",
        args: ["export-assessment", "--help"],
      }),
    ).resolves.toEqual({
      schema: "goppi.command_result.v1",
      command: "evalset",
      status: "success",
      code: "COMMAND_HELP",
      exit_code: 0,
      data: { help: true, topic: "export-assessment" },
      human_review: "required",
      merge_authorized: false,
      revert_authorized: false,
      content_digest: "sha256:13e6fbd3d80d55fd0017cd7c66144bceffe9f17d4216da4b6a0a3ff87d595a61",
    })
  })

  it("passes the validated request fields to the injected live command port", async () => {
    const executeLiveCommand = vi.fn<LiveCommandPort>(async () => ({
      status: "setup_incomplete",
      code: "ISOLATED_EXECUTION_UNAVAILABLE",
      exit_code: 2,
    }))
    const service = createApplicationCommandService({ executeLiveCommand })

    await service(fixedRunRequest)

    expect(executeLiveCommand.mock.calls[0]?.[0]).toStrictEqual(fixedRunRequest)
  })

  it("locks run read-query parsing and malformed argument refusal", () => {
    expect(runReadQuery(["list"])).toEqual({ action: "list_runs" })
    expect(runReadQuery(["list", "--limit", "25", "--cursor", "next"])).toEqual({
      action: "list_runs",
      limit: 25,
      cursor: "next",
    })
    expect(runReadQuery(["show", "--run", "demo", "--include-attempts"])).toEqual({
      action: "get_run",
      run_alias: "demo",
      include_attempts: true,
    })
    expect(runReadQuery(["diagnose", "--run", "demo"])).toEqual({
      action: "diagnose_run",
      run_alias: "demo",
    })
    expect(runReadQuery(["state", "--run", "demo"])).toEqual({
      action: "get_execution_state",
      run_alias: "demo",
    })
    expect(() => runReadQuery(["show"])).toThrow("CLI_USAGE_INVALID")
    expect(() => runReadQuery(["list", "--limit", "0"])).toThrow("CLI_USAGE_INVALID")
  })

  it("does not call the injected live command port for an untrusted command", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-live-untrusted-"))
    const executeLiveCommand = vi.fn()
    const service = createApplicationCommandService({ executeLiveCommand })

    const result = await service({
      ...commandRequest(root, "run"),
      host: { kind: "pi_extension", trusted: false, has_ui: false },
    })

    expect(executeLiveCommand).not.toHaveBeenCalled()
    expect(result).toMatchObject({ status: "refused", code: "PROJECT_UNTRUSTED", exit_code: 3 })
  })

  it("does not call the injected live command port for a fixture command", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-live-fixture-"))
    const executeLiveCommand = vi.fn()
    const service = createApplicationCommandService({ executeLiveCommand })

    const result = await service({ ...commandRequest(root, "run"), args: ["--fixture"] })

    expect(executeLiveCommand).not.toHaveBeenCalled()
    expect(result).toMatchObject({
      status: "refused",
      code: "COMMAND_INPUT_INVALID",
      exit_code: 3,
    })
  })

  it.each([
    {
      name: "thrown error",
      port: async () => {
        throw new Error("secret stderr: api-token")
      },
    },
    {
      name: "authority-bearing success",
      port: async () => ({
        status: "success",
        code: "COMMAND_COMPLETED",
        exit_code: 0,
        data: { stderr: "secret stderr: api-token" },
      }),
    },
    {
      name: "refusal with extra private data",
      port: async () => ({
        status: "setup_incomplete",
        code: "ISOLATED_EXECUTION_UNAVAILABLE",
        exit_code: 2,
        data: { stderr: "secret api-token" },
      }),
    },
  ])("redacts and seals a malformed live $name", async ({ port }) => {
    const executeLiveCommand = port as unknown as LiveCommandPort
    const service = createApplicationCommandService({ executeLiveCommand })

    const result = await service(fixedRunRequest)

    expect(result).toEqual({
      schema: "goppi.command_result.v1",
      command: "run",
      status: "refused",
      code: "COMMAND_FAILED",
      exit_code: 3,
      data: { failure: "redacted" },
      human_review: "required",
      merge_authorized: false,
      revert_authorized: false,
      content_digest: "sha256:3fdfd3f5aa53f8e55adc8e863ac2a79a1e177db3b9c5f1a67885496ab59e1436",
    })
    expect(JSON.stringify(result)).not.toContain("api-token")
  })

  it.each([
    {
      name: "identity error",
      cause: new ProjectDataIdentityError(),
      expected: {
        schema: "goppi.command_result.v1",
        command: "run",
        status: "refused",
        code: "COMMAND_FAILED",
        exit_code: 3,
        data: { identity_code: "PROJECT_DATA_IDENTITY_INVALID" },
        human_review: "required",
        merge_authorized: false,
        revert_authorized: false,
        content_digest: "sha256:31465816b2015da97ef5b9e36395acd95b915aaab0b43a9b87dd5fee52b0e2e7",
      },
    },
    {
      name: "storage error",
      cause: new ObservationStoreError("OBSERVATION_ARTIFACT_INVALID"),
      expected: {
        schema: "goppi.command_result.v1",
        command: "run",
        status: "refused",
        code: "COMMAND_FAILED",
        exit_code: 3,
        data: { storage_code: "OBSERVATION_ARTIFACT_INVALID" },
        human_review: "required",
        merge_authorized: false,
        revert_authorized: false,
        content_digest: "sha256:f2e4f385b74fd475fe7b7c987a4502941d98a6e1c4a03945f94c0a95139ee8c6",
      },
    },
    {
      name: "application error",
      cause: new ApplicationError("CLI_USAGE_INVALID"),
      expected: {
        schema: "goppi.command_result.v1",
        command: "run",
        status: "refused",
        code: "COMMAND_INPUT_INVALID",
        exit_code: 3,
        data: { application_code: "CLI_USAGE_INVALID" },
        human_review: "required",
        merge_authorized: false,
        revert_authorized: false,
        content_digest: "sha256:fc70bd67323e23d422e1fa9b141e9894d222db8daa56eea0ab8871ceffe6e370",
      },
    },
    {
      name: "project error",
      cause: new ProjectError("PATH_INVALID", { artifact: "private-canary" }),
      expected: {
        schema: "goppi.command_result.v1",
        command: "run",
        status: "refused",
        code: "COMMAND_FAILED",
        exit_code: 3,
        data: { project_code: "PATH_INVALID" },
        human_review: "required",
        merge_authorized: false,
        revert_authorized: false,
        content_digest: "sha256:f90ef14875fa8cc58769754d008ce64a307a90adba442de717bec45c08c57e47",
      },
    },
  ] as const)(
    "seals the exact public result for a representative $name",
    async ({ cause, expected }) => {
      const executeLiveCommand = vi.fn<LiveCommandPort>(async () => {
        throw cause
      })
      const service = createApplicationCommandService({ executeLiveCommand })

      const result = await service(fixedRunRequest)

      expect(result).toEqual(expected)
      expect(JSON.stringify(result)).not.toContain("private-canary")
    },
  )
})

function commandRequest(cwd: string, command: "run") {
  return {
    schema: "goppi.command_request.v1" as const,
    command,
    args: [],
    format: "json" as const,
    host: { kind: "cli" as const, trusted: true, has_ui: false },
    system: system(cwd),
  }
}

function system(cwd: string) {
  return {
    cwd,
    env: {},
    node_version: process.versions.node,
    platform: process.platform,
  }
}
