import { writeFile } from "node:fs/promises"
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
  readExternalSummary,
  showImport,
} from "../../src/application/offline-assessment/external-run/read-summary.js"
import {
  attachExternal,
  declareExternal,
  reserveExternal,
  reviewExternal,
} from "../../src/application/offline-assessment/external-run/service.js"
import {
  createGoppiExtension,
  type GoppiExtensionApi,
  type GoppiExtensionCommand,
  type GoppiExtensionCommandContext,
} from "../../src/extension.js"
import { temporaryDirectory } from "../support/temporary-directory.js"

describe("goppi Pi extension", () => {
  it("reads external imports and refuses a write through the Pi command", async () => {
    const root = await temporaryDirectory("goppi-extension-external-")
    const spec = {
      schema: "goppi.external_run_spec.v1",
      import_alias: "pipe-check",
      plan: { shape: "single_stage", stage: "same_batch", split: "explore" },
      runner: {
        profile: "external_declared_v1",
        runner_name: "synthetic-runner",
        model_route: "none",
        human_in_loop: "none",
        identity_assurance: "declared",
      },
      arms: {
        baseline: { kind: "opaque_label", value: "base" },
        candidate: { kind: "opaque_label", value: "candidate" },
      },
      cases: [
        {
          case_id: "case-a",
          instruction: "Inspect the pipe.",
          private_material: "synthetic answer",
          verifier_source: "process.stdout.write('synthetic')",
          control_pass: "pass",
          control_fail: "fail",
        },
      ],
      repeats: 1,
      policy: {
        attempt_policy: "declared_selection",
        max_infra_retries: 0,
        invariant_mismatch: "record",
        nonce_pointer: null,
        answer_pointer: "/answer",
        treatment_pointer: "/revision",
        // The answer itself is the fixed condition, so a shown value would show the answer.
        invariant_pointer: "/answer",
        invariant_expected: "EXPECTED-VALUE",
        forbidden_pointers: [],
      },
    }
    await writeFile(join(root, "spec.json"), JSON.stringify(spec), { mode: 0o600 })
    await declareExternal(root, "spec.json")
    const command = registeredCommand(createGoppiExtension(), "goppi-external")
    const context = { cwd: root, hasUI: false, isProjectTrusted: () => true }
    expect((await command.handler("", context)).data).toMatchObject({
      items: [{ import_alias: "pipe-check" }],
    })
    expect((await command.handler("show --import pipe-check", context)).data).toMatchObject({
      state: "pending_human_review",
    })
    expect((await command.handler("grade --import pipe-check", context)).status).toBe("refused")

    const imported = await showImport(root, "pipe-check", false)
    if ("stages" in imported) throw new Error("fixture shape differs")
    await writeFile(
      join(root, "review.json"),
      JSON.stringify({
        schema: "goppi.external_review_declaration.v1",
        import_alias: "pipe-check",
        spec_digest: imported.spec_digest,
        reviewer_id: "synthetic-reviewer",
        reviewed_at: "2026-12-21T00:00:00.000Z",
        reviewed_private_material: true,
        acknowledged_unverified_runner_identity: true,
        acknowledged_trusted_verifier: true,
      }),
      { mode: 0o600 },
    )
    await reviewExternal(root, "pipe-check", "review.json")
    const slot = { case_id: "case-a", arm: "candidate", repeat: 0 } as const
    await reserveExternal(root, "pipe-check", slot)
    const file = join(root, "result.json")
    await writeFile(file, JSON.stringify({ revision: "candidate", answer: "ANSWER-VALUE" }), {
      mode: 0o600,
    })
    await attachExternal(root, "pipe-check", slot, "run-1", file)
    const shown = await command.handler("show --import pipe-check", context)
    expect(shown.data).toMatchObject({ attachment_count: 1, condition_mismatch_count: 1 })
    const published = JSON.stringify([shown, await readExternalSummary(root, "pipe-check")])
    expect(published).not.toMatch(/ANSWER-VALUE|EXPECTED-VALUE/u)
  })
  it.each(["pi", "omp-compatible"] as const)(
    "registers the same seven commands on a %s capability host",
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
        "goppi-external",
        "goppi-cancel",
      ])
      expect(hostKind).toMatch(/^(pi|omp-compatible)$/)
    },
  )

  it("delegates exactly once without requiring UI", async () => {
    // Given
    const root = await temporaryDirectory("goppi-extension-delegate-")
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

  it.each([
    ["goppi-report", "report", (view: unknown) => view],
    ["goppi-evaluate", "cycle", (view: unknown) => view],
    ["goppi-runs", "run", (view: unknown) => ({ action: "get_run", view })],
  ] as const)(
    "reports a run view that /%s cannot read as an error",
    async (name, command, data) => {
      const notify = vi.fn()
      const sent: string[] = []
      const result = sealApplicationCommandResult({
        schema: "goppi.command_result.v1",
        command,
        status: "success",
        code: "COMMAND_COMPLETED",
        exit_code: 0,
        data: data({
          schema: "goppi.local_run_view.v7",
          classification: "improvement_observed",
          quality_exit_code: 4,
        }),
        human_review: "required",
        merge_authorized: false,
        revert_authorized: false,
      })
      const { handler } = registeredCommand(
        createGoppiExtension(async () => result),
        name,
        (content) => sent.push(content),
      )

      const details = await handler("--run six", {
        cwd: "/test-project",
        hasUI: true,
        isProjectTrusted: () => true,
        ui: { notify },
      })

      expect(notify.mock.calls).toEqual([
        [`goppi ${command}: the local run view cannot be read`, "error"],
      ])
      expect(sent).toHaveLength(1)
      expect(sent[0]).toContain("Decision: none. No classification was read")
      expect(details).toMatchObject({
        command,
        status: "refused",
        exit_code: 3,
        data: { failure_code: "LOCAL_RUN_VIEW_UNREADABLE" },
      })
      expect(JSON.stringify([sent, details])).not.toContain("improvement_observed")
    },
  )

  it("reports a removed local_run_view.v1 with VERSION_NOT_READ toast and view-regeneration guidance", async () => {
    const notify = vi.fn()
    const sent: string[] = []
    const result = sealApplicationCommandResult({
      schema: "goppi.command_result.v1",
      command: "report",
      status: "success",
      code: "COMMAND_COMPLETED",
      exit_code: 0,
      data: {
        schema: "goppi.local_run_view.v1",
        classification: "improvement_observed",
        quality_exit_code: 4,
      },
      human_review: "required",
      merge_authorized: false,
      revert_authorized: false,
    })
    const { handler } = registeredCommand(
      createGoppiExtension(async () => result),
      "goppi-report",
      (content) => sent.push(content),
    )

    const details = await handler("--run old", {
      cwd: "/test-project",
      hasUI: true,
      isProjectTrusted: () => true,
      ui: { notify },
    })

    expect(notify.mock.calls).toEqual([["goppi report: refused (VERSION_NOT_READ)", "error"]])
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain("goppi report: refused (VERSION_NOT_READ)")
    expect(sent[0]).toContain("Make the view again from the run.")
    expect(sent[0]).not.toContain("goppi defect")
    expect(details).toMatchObject({
      command: "report",
      status: "refused",
      code: "COMMAND_INPUT_INVALID",
      exit_code: 3,
      data: {
        failure_code: "VERSION_NOT_READ",
        remediation: "Make the view again from the run.",
      },
    })
  })

  it("returns a typed refusal for invalid command arguments", async () => {
    // Given
    const command = registeredCommand(createGoppiExtension(), "goppi-init")

    // When
    const result = await command.handler("--target", {
      cwd: await temporaryDirectory("goppi-extension-invalid-"),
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

function registeredCommand(
  extension: ReturnType<typeof createGoppiExtension>,
  name: string,
  onContent: (content: string) => void = () => undefined,
) {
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
      onContent(message.content)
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
