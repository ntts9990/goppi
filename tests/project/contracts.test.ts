import { describe, expect, it } from "vitest"

import {
  checkProjectConfigMigration,
  ProjectConfigPayloadSchema,
  ProjectConfigSchema,
  sealProjectConfig,
} from "../../src/project/contracts.js"

function validConfig() {
  return {
    schema: "goppi.project_config.v1",
    project_id: "local-pilot",
    target_root: "target",
    environment_allowlist: ["CI", "PATH"],
    runner: { schema: "goppi.runner_command.v1", executable: "pi", argv: ["--mode", "json", "-p"] },
    verifier: {
      schema: "goppi.verifier_command.v1",
      executable: "node",
      argv: ["verify.mjs"],
      protocol: "json_stdio_v1",
    },
    budgets: {
      case: { max_rollouts: 1, max_tokens: 1000, max_cost_usd: 1, timeout_ms: 1000 },
      stage: { max_rollouts: 2, max_tokens: 2000, max_cost_usd: 2, timeout_ms: 2000 },
      run: { max_rollouts: 4, max_tokens: 4000, max_cost_usd: 4, timeout_ms: 4000 },
    },
    proposal_provider: {
      schema: "goppi.proposal_provider.v1",
      kind: "deterministic",
      enabled: true,
    },
  }
}

describe("ProjectConfigSchema", () => {
  it("parses a strict versioned project configuration", () => {
    // Given
    const input = sealProjectConfig(validConfig())

    // When
    const parsed = ProjectConfigSchema.parse(input)

    // Then
    expect(parsed).toEqual(sealProjectConfig(validConfig()))
  })

  it.each([
    ["traversal", { target_root: "../outside" }],
    [
      "shell executable",
      {
        runner: { schema: "goppi.runner_command.v1", executable: "sh", argv: ["-c", "echo safe"] },
      },
    ],
    [
      "command substitution",
      { runner: { schema: "goppi.runner_command.v1", executable: "pi", argv: ["$(id)"] } },
    ],
    [
      "verifier shell executable",
      {
        verifier: {
          schema: "goppi.verifier_command.v1",
          executable: "sh",
          argv: ["-c", "exit 0"],
          protocol: "json_stdio_v1",
        },
      },
    ],
    [
      "windows-path shell executable",
      {
        runner: {
          schema: "goppi.runner_command.v1",
          executable: "C:\\Windows\\System32\\cmd.exe",
          argv: ["/c", "echo safe"],
        },
      },
    ],
    [
      "relative backslash shell executable",
      {
        runner: {
          schema: "goppi.runner_command.v1",
          executable: "bin\\bash",
          argv: ["-c", "exit"],
        },
      },
    ],
    [
      "windows-path powershell.exe",
      {
        runner: {
          schema: "goppi.runner_command.v1",
          executable: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
          argv: ["-Command", "exit"],
        },
      },
    ],
    [
      "windows-path pwsh.exe",
      {
        runner: {
          schema: "goppi.runner_command.v1",
          executable: "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
          argv: ["-Command", "exit"],
        },
      },
    ],
    [
      "wsl2 interop powershell.exe",
      {
        runner: {
          schema: "goppi.runner_command.v1",
          executable: "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe",
          argv: ["-Command", "exit"],
        },
      },
    ],
    [
      "verifier windows-path shell executable",
      {
        verifier: {
          schema: "goppi.verifier_command.v1",
          executable: "C:\\Windows\\System32\\cmd.exe",
          argv: ["/c", "exit"],
          protocol: "json_stdio_v1",
        },
      },
    ],
    ["secret environment name", { environment_allowlist: ["NPM_TOKEN"] }],
  ])("rejects %s", (_name, replacement) => {
    // Given
    const input = { ...validConfig(), ...replacement }

    // When
    const result = ProjectConfigPayloadSchema.safeParse(input)

    // Then
    expect(result.success).toBe(false)
  })

  it("reports migration without mutating an older config", () => {
    // Given
    const input = { schema: "goppi.project_config.v0", project_id: "legacy" }

    // When
    const result = checkProjectConfigMigration(input)

    // Then
    expect(result).toEqual({
      kind: "migration_required",
      from_schema: "goppi.project_config.v0",
      target_schema: "goppi.project_config.v1",
      automatic: false,
    })
    expect(input).toEqual({ schema: "goppi.project_config.v0", project_id: "legacy" })
  })
})
