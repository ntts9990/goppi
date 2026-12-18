import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { CliErrorV2Schema } from "../../src/application/command-presentation.js"
import { runWorldProbeCli } from "../../src/cli/world-probe.js"

const roots = new Set<string>()

afterEach(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true })
  roots.clear()
})

describe("world check-docker CLI boundary", () => {
  it("explains the model-free and unsealed result limits in help", async () => {
    const stdout: string[] = []
    const stderr: string[] = []
    const code = await runWorldProbeCli("check-docker", ["--help"], {
      cwd: "/tmp",
      stdout: (text) => stdout.push(text),
      stderr: (text) => stderr.push(text),
    })
    expect(code).toBe(0)
    expect(stdout.join("")).toContain("model-free")
    expect(stdout.join("")).toContain("does not run an agent or test")
    expect(stderr).toEqual([])
  })

  it("rejects unsafe attempt identifiers before inspecting a project path", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-world-probe-cli-"))
    roots.add(root)
    const project = join(root, "project")
    await mkdir(project)
    const stdout: string[] = []
    const stderr: string[] = []
    const code = await runWorldProbeCli(
      "show-attempt",
      ["--project", project, "--attempt", "../escape"],
      {
        cwd: root,
        stdout: (text) => stdout.push(text),
        stderr: (text) => stderr.push(text),
      },
    )
    expect(code).toBe(3)
    expect(stdout).toEqual([])
    expect(JSON.parse(stderr.join(""))).toMatchObject({
      error: {
        code: "world_check_usage_invalid",
        remediation: expect.stringContaining("goppi world check-docker --help"),
      },
    })
  })

  it("reports a missing local observation without creating project evidence", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-world-observation-cli-"))
    roots.add(root)
    const project = join(root, "project")
    await mkdir(project)
    const stdout: string[] = []
    const stderr: string[] = []
    const code = await runWorldProbeCli(
      "show-observation",
      ["--project", project, "--attempt", "missing"],
      {
        cwd: root,
        stdout: (text) => stdout.push(text),
        stderr: (text) => stderr.push(text),
      },
    )
    expect(code).toBe(3)
    expect(stdout).toEqual([])
    expect(JSON.parse(stderr.join(""))).toEqual({
      schema: "goppi.cli_error.v2",
      error: {
        code: "world_observation_not_found",
        attempt_id: "missing",
        next_action: "inspect_docker_attempt",
        remediation:
          "Run goppi world show-attempt --project <evidence-directory> --attempt <id> to inspect the attempt.",
      },
    })
    expect(await readdir(project)).toEqual([])
  })

  it("moves the agent envelope to show-check while preserving the old raw reads", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-world-check-cli-"))
    roots.add(root)
    const project = join(root, "project")
    await mkdir(project)
    for (const action of ["show-attempt", "show-observation"] as const) {
      const stdout: string[] = []
      const stderr: string[] = []
      expect(
        await runWorldProbeCli(
          action,
          ["--project", project, "--attempt", "missing", "--json-envelope"],
          { cwd: root, stdout: (text) => stdout.push(text), stderr: (text) => stderr.push(text) },
        ),
      ).toBe(3)
      expect(stdout).toEqual([])
      expect(JSON.parse(stderr.join(""))).toMatchObject({
        error: {
          code: "world_check_usage_invalid",
          remediation: expect.stringContaining("goppi world check-docker --help"),
        },
      })
    }
    const stdout: string[] = []
    const stderr: string[] = []
    expect(
      await runWorldProbeCli(
        "show-check",
        ["--project", project, "--attempt", "missing", "--json-envelope"],
        { cwd: root, stdout: (text) => stdout.push(text), stderr: (text) => stderr.push(text) },
      ),
    ).toBe(3)
    expect(JSON.parse(stdout.join(""))).toMatchObject({
      schema: "goppi.agent_result.v1",
      operation: "world.check",
      status: "not_found",
      error: { code: "world_attempt_not_found" },
    })
    expect(stderr).toEqual([])
    expect(await readdir(project)).toEqual([])
  })

  it("prints a versioned default show-check refusal without changing the agent envelope", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-world-check-error-"))
    roots.add(root)
    const project = join(root, "project")
    await mkdir(project)
    const stdout: string[] = []
    const stderr: string[] = []
    const exit = await runWorldProbeCli(
      "show-check",
      ["--project", project, "--attempt", "missing"],
      { cwd: root, stdout: (value) => stdout.push(value), stderr: (value) => stderr.push(value) },
    )
    expect(exit).toBe(3)
    expect(stdout).toEqual([])
    expect(CliErrorV2Schema.parse(JSON.parse(stderr.join("")))).toEqual({
      schema: "goppi.cli_error.v2",
      error: {
        code: "world_attempt_not_found",
        remediation: "Start a new goppi world check-docker attempt with a new attempt ID.",
      },
    })
  })

  it("uses the tool input schema for show-check in both JSON and human modes", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-world-check-input-"))
    roots.add(root)
    const project = join(root, "project")
    await mkdir(project)
    for (const human of [false, true]) {
      const stdout: string[] = []
      const stderr: string[] = []
      expect(
        await runWorldProbeCli(
          "show-check",
          ["--project", project, "--attempt", "../escape", ...(human ? ["--human"] : [])],
          { cwd: root, stdout: (text) => stdout.push(text), stderr: (text) => stderr.push(text) },
        ),
      ).toBe(3)
      expect(stdout).toEqual([])
      if (human) expect(stderr.join("")).toContain("Invalid arguments for goppi_get_world_check")
      else {
        expect(CliErrorV2Schema.parse(JSON.parse(stderr.join("")))).toEqual({
          schema: "goppi.cli_error.v2",
          error: {
            code: "MCP_INPUT_INVALID",
            remediation: "Run goppi world show-check --help and pass a valid attempt ID.",
          },
        })
        expect(stderr.join("")).not.toContain("../escape")
      }
    }
    expect(await readdir(project)).toEqual([])
  })

  it("treats a following option as a missing value and explains it in human mode", async () => {
    const stderr: string[] = []
    const code = await runWorldProbeCli(
      "check-docker",
      ["--project", "/tmp", "--docker", "--human"],
      {
        cwd: "/tmp",
        stdout: () => undefined,
        stderr: (text) => stderr.push(text),
      },
    )
    expect(code).toBe(3)
    expect(stderr.join("")).toContain("Invalid Docker check arguments")
    expect(stderr.join("")).not.toContain("world_docker_check_failed")
  })
})
