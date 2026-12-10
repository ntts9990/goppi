import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"
import { refuseLiveCommand } from "../../src/application/live-command.js"
import { createLocalCommandPort } from "../../src/application/live-execution/command.js"
import { createApplicationCommandService } from "../../src/application/orchestration/command-service.js"
import { runCli } from "../../src/cli/run.js"

const assetUrl = new URL("../../resources/codex/goppi-assessment/SKILL.md", import.meta.url)
const skillPath = ".agents/skills/goppi-assessment/SKILL.md"
const roots = new Set<string>()

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("Codex skill setup CLI", () => {
  it("installs one packaged skill, reports discovery honestly, and removes only that skill", async () => {
    const fixture = await commandFixture()

    const installed = await fixture.invoke(["setup", "codex", "--json-envelope"])
    expect(installed).toMatchObject({
      exit: 0,
      result: {
        command: "setup",
        status: "success",
        human_review: "required",
        data: {
          schema: "goppi.codex_skill_setup.v1",
          action: "install",
          outcome: "installed",
          path: skillPath,
          codex_discovery: "not_verified",
          next_invocation: "$goppi-assessment",
          verifier_process_starts: 0,
          model_or_provider_calls: 0,
        },
      },
    })
    expect(await readFile(join(fixture.root, skillPath), "utf8")).toBe(
      await readFile(assetUrl, "utf8"),
    )

    const repeated = await fixture.invoke(["setup", "codex", "--json-envelope"])
    expect(repeated).toMatchObject({
      exit: 0,
      result: { data: { outcome: "existing_identical" } },
    })
    const human = await fixture.invoke(["setup", "codex", "--human"])
    expect(human.exit).toBe(0)
    expect(human.stdout).toContain("Codex discovery: not verified")
    expect(human.stdout).toContain("$goppi-assessment")

    const removed = await fixture.invoke(["setup", "codex", "--remove", "--json-envelope"])
    expect(removed).toMatchObject({
      exit: 0,
      result: { data: { action: "remove", outcome: "removed", next_invocation: null } },
    })
    const absent = await fixture.invoke(["setup", "codex", "--remove", "--json-envelope"])
    expect(absent).toMatchObject({
      exit: 0,
      result: { data: { action: "remove", outcome: "absent" } },
    })
  })

  it("rejects unknown setup flags before writing a skill", async () => {
    const fixture = await commandFixture()

    const refused = await fixture.invoke(["setup", "codex", "--force", "--json-envelope"])

    expect(refused).toMatchObject({
      exit: 3,
      result: { command: "setup", status: "refused", code: "COMMAND_INPUT_INVALID" },
    })
    expect(refused.result.data.remediation).toContain("goppi setup codex")
  })

  it("does not expose the setup writer to Pi or MCP hosts", async () => {
    const fixture = await commandFixture()
    const result = await fixture.execute({
      schema: "goppi.command_request.v1",
      command: "setup",
      args: ["codex"],
      format: "json",
      host: { kind: "pi_extension", trusted: true, has_ui: false },
      system: {
        cwd: fixture.root,
        env: {},
        platform: process.platform,
        node_version: process.versions.node,
      },
    })

    expect(result).toMatchObject({ command: "setup", status: "refused", exit_code: 3 })

    const mcp = await fixture.execute({
      schema: "goppi.command_request.v2",
      command: "setup",
      args: ["codex"],
      format: "json",
      host: { kind: "mcp", trusted: true, has_ui: false },
      system: {
        cwd: fixture.root,
        env: {},
        platform: process.platform,
        node_version: process.versions.node,
      },
    })
    expect(mcp).toMatchObject({ command: "setup", status: "refused", exit_code: 3 })
  })

  it("includes the exact CLI setup contract in help", async () => {
    const fixture = await commandFixture()

    const help = await fixture.invoke(["setup", "--help"])

    expect(help.exit).toBe(0)
    expect(help.stdout).toContain("goppi setup codex [--remove]")
    expect(help.stdout).toContain("Existing Codex configuration")
  })
})

async function commandFixture() {
  const root = await mkdtemp(join(tmpdir(), "goppi-codex-setup-command-"))
  roots.add(root)
  const execute = createApplicationCommandService({
    executeLiveCommand: refuseLiveCommand,
    executeLocalCommand: createLocalCommandPort({ codexSkillAssetUrl: assetUrl }),
  })
  const invoke = async (argv: readonly string[]) => {
    let stdout = ""
    let stderr = ""
    const exit = await runCli(
      argv,
      {
        cwd: root,
        env: {},
        platform: process.platform,
        nodeVersion: process.versions.node,
        stdout: (value) => {
          stdout += value
        },
        stderr: (value) => {
          stderr += value
        },
      },
      execute,
    )
    return { exit, stdout, stderr, result: stdout.startsWith("{") ? JSON.parse(stdout) : null }
  }
  return { root, execute, invoke }
}
