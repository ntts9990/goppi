import { chmod, copyFile, lstat, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { ApplicationCommandRequest } from "../../../src/application/command-contracts.js"
import { renderApplicationCommand } from "../../../src/application/command-presentation.js"
import { commandUsage } from "../../../src/application/command-usage.js"
import { createLocalCommandPort } from "../../../src/application/live-execution/command.js"
import { sealLocalCommandOutcome } from "../../../src/application/local-command.js"
import { executeAssessmentCommand } from "../../../src/application/offline-assessment/command.js"

const golden = join(import.meta.dirname, "../../../fixtures/conformance/reviewed-answer-exchange")
const roots = new Set<string>()
afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

function request(
  cwd: string,
  args: readonly string[],
  format: "json" | "human" = "json",
  host: Readonly<{ kind: "cli" | "pi_extension"; trusted: boolean; has_ui: boolean }> = {
    kind: "cli",
    trusted: true,
    has_ui: false,
  },
): ApplicationCommandRequest {
  return {
    schema: "goppi.command_request.v1",
    command: "assessment",
    args: [...args],
    format,
    host,
    system: { cwd, env: {}, node_version: process.versions.node, platform: process.platform },
  }
}

describe("reviewed exchange CLI boundary", () => {
  it("lists distinct export and portable verification commands with their limits", () => {
    const usage = commandUsage("assessment")
    expect(usage).toContain("assessment export --assessment")
    expect(usage).toContain("--source-salt-output <new-normalized-absolute-directory>")
    expect(usage).toContain("assessment verify-exchange --input")
    expect(usage).toContain("--source <normalized-absolute-retained-answer> --source-salt")
    expect(usage).toContain("salted commitment")
    expect(usage).toContain("does not reauthenticate the project key")
    expect(usage).toContain("operational authority")
  })

  it.each([
    ["export", "--assessment", "id"],
    ["export", "--assessment", "id", "--output", "/tmp/out"],
    [
      "export",
      "--assessment",
      "id",
      "--output",
      "/tmp/out",
      "--source-salt-output",
      "/tmp/salt",
      "--output",
      "/tmp/other",
    ],
    ["verify-exchange", "--input", "/tmp/in", "--source"],
    ["verify-exchange", "--input", "/tmp/in", "--source", "/tmp/a", "--source", "/tmp/b"],
    ["verify-exchange", "--input", "/tmp/in", "--source-salt"],
    [
      "verify-exchange",
      "--input",
      "/tmp/in",
      "--source",
      "/tmp/a",
      "--source-salt",
      "/tmp/s",
      "--source-salt",
      "/tmp/t",
    ],
    ["verify-exchange", "--input", "/tmp/in", "extra"],
  ])("rejects malformed exchange options before file effects: %s", async (...args) => {
    const cwd = await mkdtemp(join(tmpdir(), "goppi-reviewed-command-invalid-"))
    roots.add(cwd)
    await expect(executeAssessmentCommand(request(cwd, args))).rejects.toThrow()
    expect(await import("node:fs/promises").then((fs) => fs.readdir(cwd))).toEqual([])
  })

  it("rejects a non-CLI host before reading or writing for either command", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "goppi-reviewed-command-host-"))
    roots.add(cwd)
    const host = { kind: "pi_extension", trusted: true, has_ui: false } as const
    const outputRoot = join(cwd, "exchange")
    const saltRoot = join(cwd, "salt")
    await expect(
      executeAssessmentCommand(
        request(
          cwd,
          [
            "export",
            "--assessment",
            "id",
            "--output",
            outputRoot,
            "--source-salt-output",
            saltRoot,
          ],
          "json",
          host,
        ),
      ),
    ).rejects.toThrow("assessment export host")
    await expect(lstat(outputRoot)).rejects.toMatchObject({ code: "ENOENT" })
    await expect(lstat(saltRoot)).rejects.toMatchObject({ code: "ENOENT" })
    // A valid exchange that the CLI would verify is still refused for another host.
    const input = await goldenExchange()
    await expect(
      executeAssessmentCommand(request(input, ["verify-exchange", "--input", input], "json")),
    ).resolves.toMatchObject({ status: "success" })
    await expect(
      executeAssessmentCommand(request(input, ["verify-exchange", "--input", input], "json", host)),
    ).rejects.toThrow("assessment verify-exchange host")
  })

  it("renders content-only validity and the retained answer and salt guidance", async () => {
    const input = await goldenExchange()
    const commandRequest = request(input, ["verify-exchange", "--input", input], "human")
    const result = sealLocalCommandOutcome(
      commandRequest,
      await executeAssessmentCommand(commandRequest),
    )
    const human = renderApplicationCommand(result)
    expect(human).toContain("self-consistent content only")
    expect(human).toContain("compare the manifest digest with the one the exporter reported")
    expect(human).toContain("not independently reauthenticated")
    expect(human).toContain("--source and its private salt directory with --source-salt")
    expect(human).not.toContain(input)

    const saltRoot = await mkdtemp(join(tmpdir(), "goppi-reviewed-command-salt-"))
    roots.add(saltRoot)
    await chmod(saltRoot, 0o700)
    await copyFile(join(golden, "source-salt.json"), join(saltRoot, "source-salt.json"))
    await chmod(join(saltRoot, "source-salt.json"), 0o600)
    const sourceRequest = request(
      input,
      [
        "verify-exchange",
        "--input",
        input,
        "--source",
        join(golden, "synthetic-claim-packet.json"),
        "--source-salt",
        saltRoot,
      ],
      "human",
    )
    const sourceResult = sealLocalCommandOutcome(
      sourceRequest,
      await executeAssessmentCommand(sourceRequest),
    )
    expect(sourceResult.data).toMatchObject({
      source_check: "matched_source_commitment",
      next_action: "inspect_structural_actions",
    })
    const sourceHuman = renderApplicationCommand(sourceResult)
    expect(sourceHuman).toContain("inspect structural actions")
    expect(sourceHuman).not.toContain(join(golden, "synthetic-claim-packet.json"))
    expect(sourceHuman).not.toContain(saltRoot)
  })

  it("refuses a retained answer without its salt as input, naming both options", async () => {
    const input = await goldenExchange()
    const outcome = await createLocalCommandPort({})(
      request(input, [
        "verify-exchange",
        "--input",
        input,
        "--source",
        join(golden, "synthetic-claim-packet.json"),
      ]),
    )
    expect(outcome).toMatchObject({
      status: "refused",
      code: "COMMAND_INPUT_INVALID",
      data: { failure_code: "REVIEWED_ANSWER_VERIFY_SOURCE_PAIR_INCOMPLETE" },
    })
    expect(JSON.stringify(outcome.data)).toContain("--source-salt")
  })

  it.each([
    ["--source-salt", "relative-salt", "REVIEWED_ANSWER_VERIFY_SOURCE_SALT_INVALID"],
    ["--source", "relative-answer", "REVIEWED_ANSWER_VERIFY_SOURCE_INVALID"],
  ])("classifies an unusable %s path as invalid input", async (flag, value, failureCode) => {
    const input = await goldenExchange()
    const saltRoot = await mkdtemp(join(tmpdir(), "goppi-reviewed-command-class-salt-"))
    roots.add(saltRoot)
    await chmod(saltRoot, 0o700)
    await copyFile(join(golden, "source-salt.json"), join(saltRoot, "source-salt.json"))
    await chmod(join(saltRoot, "source-salt.json"), 0o600)
    const pair = {
      "--source": join(golden, "synthetic-claim-packet.json"),
      "--source-salt": saltRoot,
      [flag]: value,
    }
    const outcome = await createLocalCommandPort({})(
      request(input, [
        "verify-exchange",
        "--input",
        input,
        "--source",
        pair["--source"],
        "--source-salt",
        pair["--source-salt"],
      ]),
    )
    expect(outcome).toMatchObject({
      status: "refused",
      code: "COMMAND_INPUT_INVALID",
      data: { failure_code: failureCode },
    })
  })

  it("returns a typed refusal for damaged exchange input", async () => {
    const input = await mkdtemp(join(tmpdir(), "goppi-reviewed-command-damaged-"))
    roots.add(input)
    const outcome = await createLocalCommandPort({})(
      request(input, ["verify-exchange", "--input", input]),
    )
    expect(outcome).toMatchObject({
      status: "refused",
      code: "COMMAND_INPUT_INVALID",
      data: { failure_code: "REVIEWED_ANSWER_VERIFY_INPUT_INVALID" },
    })
    expect(JSON.stringify(outcome)).not.toContain(input)
  })
})

async function goldenExchange(): Promise<string> {
  const input = await mkdtemp(join(tmpdir(), "goppi-reviewed-command-verify-"))
  roots.add(input)
  await chmod(input, 0o700)
  for (const name of [
    "assessment.json",
    "evidence-result.json",
    "schemas.json",
    "ume1-schema.json",
    "manifest.json",
  ]) {
    await copyFile(join(golden, name), join(input, name))
    await chmod(join(input, name), 0o600)
  }
  return input
}
