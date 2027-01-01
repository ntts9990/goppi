import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { StdioServerTransport, serveStdio } from "@modelcontextprotocol/server/stdio"
import { describe, expect, it, vi } from "vitest"
import { sealApplicationCommandResult } from "../../src/application/command-contracts.js"
import { initializeProject } from "../../src/application/init.js"
import { baselineFailureSource } from "../../src/application/live-execution/baseline-failure-source-binding.js"
import { initLocalExample } from "../../src/application/live-execution/example.js"
import { FIXED_PROGRAM_VERSION } from "../../src/application/live-execution/fixed-program-version.js"
import { loadLocalIntegrityKey } from "../../src/application/live-execution/integrity-key.js"
import {
  createLocalDockerCyclePlan,
  storeLocalDockerCyclePlan,
} from "../../src/application/live-execution/plan.js"
import { importLocalProposal } from "../../src/application/live-execution/proposal-import.js"
import {
  createLocalRunReservation,
  reserveLocalRun,
} from "../../src/application/live-execution/run-store.js"
import { COMPARISON_LOCK_INPUT_CODES } from "../../src/contracts/comparison-refusals.js"
import { approveLocalEvalset, authorLocalEvalset } from "../../src/evalset/local-authoring.js"
import { developmentStageCaseIds } from "../../src/evalset/stage-partition.js"
import { MCP_FRAME_BYTES, MCP_PROTOCOL_VERSION } from "../../src/mcp/protocol.js"
import { createGoppiMcpServer } from "../../src/mcp/tools.js"
import { withServer } from "../agent-surface/l1-harness.js"
import { recordFixtureGate } from "../application/live-execution/plan-version-fixtures.js"

describe("MCP tool result guards", () => {
  it("preserves every comparison lock refusal in the validate_plan envelope", async ({
    onTestFinished,
  }) => {
    const root = await mkdtemp(join(tmpdir(), "goppi-mcp-refusals-"))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    let failureCode: string
    await withServer(
      root,
      false,
      async (invoke) => {
        for (const code of [
          ...COMPARISON_LOCK_INPUT_CODES,
          "VERSION_NOT_READ",
          "VERSION_ONLY_FOR_THE_GATE",
        ]) {
          failureCode = code
          const response = await invoke("goppi_validate_plan", { plan: "comparison" })
          expect(response.structuredContent).toMatchObject({ status: "refused", error: { code } })
        }
      },
      {
        executeRead: async () =>
          sealApplicationCommandResult({
            schema: "goppi.command_result.v1",
            command: "config",
            status: "refused",
            code: "COMMAND_INPUT_INVALID",
            exit_code: 3,
            data: {
              failure_code: failureCode,
              message: failureCode,
              remediation: "Check the plan.",
            },
            human_review: "required",
            merge_authorized: false,
            revert_authorized: false,
          }),
      },
    )
  })
  it("transports authenticated v3 inventory presence as a human-gated unfinished run", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-mcp-v3-query-"))
    const digest = `sha256:${"a".repeat(64)}`
    const reserved = createLocalRunReservation({
      schema: "goppi.local_run_reservation.v3",
      for_self_improvement_gate: true,
      backend: "docker",
      alias: "future-run",
      plan_digest: digest,
      execution_identity_digest: digest,
      run_id: digest,
      workspace_namespace: "b".repeat(64),
      baseline_snapshot_digest: digest,
      candidate_snapshot_digest: digest,
      result_contract: { schema: "goppi.local_run_result.v4", holdout_exposure: "prohibited" },
    })
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const frames: Record<string, unknown>[] = []
    stdout.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString("utf8").split("\n")) {
        if (line.length > 0) frames.push(JSON.parse(line) as Record<string, unknown>)
      }
    })
    let handle: Awaited<ReturnType<typeof serveStdio>> | undefined
    try {
      const key = await loadLocalIntegrityKey(root, { create: true })
      await recordFixtureGate(root, "docker", digest)
      await reserveLocalRun(root, reserved, key, null)
      handle = serveStdio(
        () =>
          createGoppiMcpServer({
            projectRoot: root,
            allowExecution: false,
            shutdownSignal: new AbortController().signal,
            track: async (operation) => operation,
          }),
        { legacy: "reject", transport: new StdioServerTransport(stdin, stdout) },
      )
      stdin.write(
        `${JSON.stringify(call(71, "goppi_get_run", { run_alias: "future-run" }))}\n${JSON.stringify(
          call(72, "goppi_get_execution_state", { run_alias: "future-run" }),
        )}\n`,
      )
      await until(() => frames.some((frame) => frame["id"] === 71))
      await until(() => frames.some((frame) => frame["id"] === 72))
      expect(resultFor(frames, 71)["structuredContent"]).toMatchObject({
        subject: {
          data: {
            assessment_status: "unfinished",
            reason_codes: ["activity_unknown", "run_unfinished"],
            next_actions: [
              {
                action: "evaluate",
                arguments: {
                  plan: reserved.plan_digest,
                  run_alias: reserved.alias,
                },
              },
            ],
            requires_user_decision: true,
          },
        },
      })
      // The envelope names the resume as a decision with its cost, a tool this read-only
      // server lacks and the CLI command that runs it, and keeps the evidence locations pointers.
      expect(resultFor(frames, 71)["structuredContent"]).toMatchObject({
        verdict: { kind: "run_classification", value: "unfinished", authority: "not_established" },
        evidence: [
          {
            kind: "project_file",
            ref: `.goppi/runs/${"a".repeat(64)}/inventory-presence.json`,
            check: "not_checked",
          },
          {
            kind: "project_file",
            ref: ".goppi/runs/by-alias/future-run.json",
            check: "not_checked",
          },
        ],
        limits: {
          merge_authorized: false,
          human_review: "required",
          codes: ["activity_unknown", "evidence_refs_not_proof", "not_merge_approval"],
        },
        next_actions: [
          {
            action: "evaluate",
            by: "operator",
            via: [
              {
                kind: "mcp_tool",
                tool: "goppi_evaluate_plan",
                arguments: {
                  plan: reserved.plan_digest,
                  run_alias: reserved.alias,
                  for_self_improvement_gate: true,
                },
                available: false,
              },
              {
                kind: "cli",
                argv: [
                  "goppi",
                  "cycle",
                  "--docker-plan",
                  reserved.plan_digest,
                  "--run",
                  reserved.alias,
                  "--for-self-improvement-gate",
                ],
              },
            ],
            requires_user_decision: true,
            effects: "spends_model_budget",
          },
        ],
      })
      expect(resultFor(frames, 72)["structuredContent"]).toMatchObject({
        operation: "run.state",
        limits: {
          codes: expect.arrayContaining(["activity_unknown", "billing_settlement_unknown"]),
        },
        subject: { data: { result_record: "unfinished", resume_possible: "requires_validation" } },
      })
    } finally {
      await handle?.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  it("guides an initialized project with no runs to a user-chosen synthetic try", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-mcp-first-run-"))
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const frames: Record<string, unknown>[] = []
    stdout.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString("utf8").split("\n")) {
        if (line.length > 0) frames.push(JSON.parse(line) as Record<string, unknown>)
      }
    })
    let handle: Awaited<ReturnType<typeof serveStdio>> | undefined
    try {
      await mkdir(join(root, "harness"))
      await initializeProject(root, "harness")
      handle = serveStdio(
        () =>
          createGoppiMcpServer({
            projectRoot: root,
            allowExecution: false,
            shutdownSignal: new AbortController().signal,
            track: async (operation) => operation,
          }),
        { legacy: "reject", transport: new StdioServerTransport(stdin, stdout) },
      )
      stdin.write(
        `${JSON.stringify(call(31, "goppi_inspect_project", {}))}\n${JSON.stringify(
          call(32, "goppi_list_runs", {}),
        )}\n`,
      )
      await until(() => frames.some((frame) => frame["id"] === 31))
      await until(() => frames.some((frame) => frame["id"] === 32))

      expect(resultFor(frames, 31)["structuredContent"]).toMatchObject({
        limits: { codes: ["execution_readiness_unknown", "not_merge_approval"] },
        next_actions: [{ action: "list_runs", by: "agent", effects: "read_only" }],
        subject: {
          data: {
            execution_readiness: "unknown",
            next_actions: [{ action: "list_runs", arguments: {} }],
          },
        },
      })
      // The synthetic try is an operator's decision that starts native work, not an evaluation.
      expect(resultFor(frames, 32)["structuredContent"]).toMatchObject({
        limits: { codes: ["not_merge_approval", "synthetic_example_not_evaluation"] },
        next_actions: [
          {
            action: "try",
            by: "operator",
            via: [{ kind: "cli", argv: ["goppi", "try", "--human"] }],
            requires_user_decision: true,
            effects: "starts_native",
          },
        ],
        subject: {
          data: {
            items: [],
            next_actions: [{ action: "try", arguments: {} }],
            requires_user_decision: true,
          },
        },
      })
    } finally {
      await handle?.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  it("advertises evaluation as non-idempotent and open-world", async () => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const frames: Record<string, unknown>[] = []
    stdout.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString("utf8").split("\n")) {
        if (line.length > 0) frames.push(JSON.parse(line) as Record<string, unknown>)
      }
    })
    const handle = serveStdio(
      () =>
        createGoppiMcpServer({
          projectRoot: process.cwd(),
          allowExecution: true,
          shutdownSignal: new AbortController().signal,
          track: async (operation) => operation,
        }),
      { legacy: "reject", transport: new StdioServerTransport(stdin, stdout) },
    )

    stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      })}\n`,
    )
    await until(() => frames.some((frame) => frame["id"] === 1))

    const listed = resultFor(frames, 1)["tools"]
    if (!Array.isArray(listed)) throw new TypeError("MCP_TOOL_LIST_MISSING")
    const evaluate = listed.find(
      (tool) => typeof tool === "object" && tool !== null && tool["name"] === "goppi_evaluate_plan",
    ) as Record<string, unknown> | undefined
    expect(evaluate?.["annotations"]).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    })

    await handle.close()
  })

  it("sends an agent to a changed-program run's charges, then to a new alias", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-mcp-changed-"))
    const key = await loadLocalIntegrityKey(root, { create: true })
    await recordFixtureGate(root, "docker", `sha256:${"a".repeat(64)}`)
    await reserveLocalRun(
      root,
      reservation("changed-program", `sha256:${"a".repeat(64)}`),
      key,
      FIXED_PROGRAM_VERSION + 1,
    )
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const frames: Record<string, unknown>[] = []
    stdout.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString("utf8").split("\n")) {
        if (line.length > 0) frames.push(JSON.parse(line) as Record<string, unknown>)
      }
    })
    const handle = serveStdio(
      () =>
        createGoppiMcpServer({
          projectRoot: root,
          allowExecution: false,
          shutdownSignal: new AbortController().signal,
          track: async (operation) => operation,
        }),
      { legacy: "reject", transport: new StdioServerTransport(stdin, stdout) },
    )

    stdin.write(`${JSON.stringify(call(51, "goppi_get_run", { run_alias: "changed-program" }))}\n`)
    await until(() => frames.some((frame) => frame["id"] === 51))
    const structured = resultFor(frames, 51)["structuredContent"] as {
      verdict: { reason_codes: readonly string[] }
      next_actions: ReadonlyArray<{ action: string }>
    }
    expect(structured.verdict.reason_codes).toContain("run_fixed_program_changed")
    expect(structured.next_actions.map((next) => next.action)).toEqual([
      "get_execution_state",
      "edit_input",
    ])

    await handle.close()
    await rm(root, { recursive: true, force: true })
  })

  it("forwards native and Docker resume actions unchanged through the public evaluate tool", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-mcp-resume-"))
    const nativePlan = `sha256:${"a".repeat(64)}`
    const dockerPlan = `sha256:${"b".repeat(64)}`
    const key = await loadLocalIntegrityKey(root, { create: true })
    await recordFixtureGate(root, "native", nativePlan)
    await recordFixtureGate(root, "docker", dockerPlan)
    await reserveLocalRun(root, reservation("native-resume", nativePlan, "native"), key, null)
    await reserveLocalRun(root, reservation("docker-resume", dockerPlan), key, null)
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const frames: Record<string, unknown>[] = []
    stdout.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString("utf8").split("\n")) {
        if (line.length > 0) frames.push(JSON.parse(line) as Record<string, unknown>)
      }
    })
    const evaluate = vi.fn(async () =>
      failureResult("LOCAL_PLAN_INVALID", "Inspect the sealed plan, then retry."),
    )
    const handle = serveStdio(
      () =>
        createGoppiMcpServer({
          projectRoot: root,
          allowExecution: true,
          shutdownSignal: new AbortController().signal,
          track: async (operation) => operation,
          evaluate,
        }),
      { legacy: "reject", transport: new StdioServerTransport(stdin, stdout) },
    )

    stdin.write(
      `${JSON.stringify(call(41, "goppi_get_run", { run_alias: "native-resume" }))}\n${JSON.stringify(
        call(42, "goppi_get_run", { run_alias: "docker-resume" }),
      )}\n`,
    )
    await until(() => frames.some((frame) => frame["id"] === 41))
    await until(() => frames.some((frame) => frame["id"] === 42))
    const nativeArguments = resumeArguments(resultFor(frames, 41))
    const dockerArguments = resumeArguments(resultFor(frames, 42))
    expect(nativeArguments).toEqual({
      plan: nativePlan,
      run_alias: "native-resume",
      for_self_improvement_gate: true,
    })
    expect(dockerArguments).toEqual({
      plan: dockerPlan,
      run_alias: "docker-resume",
      for_self_improvement_gate: true,
    })

    stdin.write(
      `${JSON.stringify(call(43, "goppi_evaluate_plan", nativeArguments))}\n${JSON.stringify(
        call(44, "goppi_evaluate_plan", dockerArguments),
      )}\n`,
    )
    await until(() => frames.some((frame) => frame["id"] === 43))
    await until(() => frames.some((frame) => frame["id"] === 44))

    expect(evaluate).toHaveBeenNthCalledWith(
      1,
      nativeArguments,
      expect.objectContaining({
        signal: expect.any(AbortSignal),
        onProgress: expect.any(Function),
      }),
    )
    expect(evaluate).toHaveBeenNthCalledWith(
      2,
      dockerArguments,
      expect.objectContaining({
        signal: expect.any(AbortSignal),
        onProgress: expect.any(Function),
      }),
    )
    expect(resultFor(frames, 43)["structuredContent"]).toMatchObject({
      operation: "plan.evaluate",
      status: "blocked",
      error: { code: "COMMAND_FAILED", category: "precondition_unmet" },
      summary: "goppi cycle: refused (LOCAL_PLAN_INVALID)",
      subject: failureResult("LOCAL_PLAN_INVALID", "Inspect the sealed plan, then retry."),
    })

    stdin.write(
      `${JSON.stringify(
        call(45, "goppi_evaluate_plan", {
          plan: nativePlan,
          run_alias: "native-resume",
          backend: "native",
        }),
      )}\n`,
    )
    await until(() => frames.some((frame) => frame["id"] === 45))
    const redundantBackend = resultFor(frames, 45)
    expect(redundantBackend["isError"]).toBe(true)
    expect(redundantBackend["structuredContent"]).toMatchObject({
      status: "refused",
      error: { code: "MCP_INPUT_INVALID" },
      summary:
        "Invalid arguments for goppi_evaluate_plan: an argument this tool does not take. Correct them against the input schema and call again.",
    })
    expect(evaluate).toHaveBeenCalledTimes(2)

    await handle.close()
    await rm(root, { recursive: true, force: true })
  })

  it("forwards the validated plan continuation through the public evaluate tool", async () => {
    const fixture = await storedValidPlanFixture()
    const plan = fixture.planDigest
    const runAlias = `run-${plan.slice("sha256:".length)}`
    const beforeValidation = await executionStorageSnapshot(fixture.root)
    expect(beforeValidation).toEqual({
      runs: { state: "missing" },
      workspaces: { state: "missing" },
    })
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const frames: Record<string, unknown>[] = []
    stdout.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString("utf8").split("\n")) {
        if (line.length > 0) frames.push(JSON.parse(line) as Record<string, unknown>)
      }
    })
    const evaluate = vi.fn(async () =>
      failureResult("LOCAL_PLAN_INVALID", "Inspect the sealed plan, then retry."),
    )
    const handle = serveStdio(
      () =>
        createGoppiMcpServer({
          projectRoot: fixture.root,
          allowExecution: true,
          shutdownSignal: new AbortController().signal,
          track: async (operation) => operation,
          evaluate,
        }),
      { legacy: "reject", transport: new StdioServerTransport(stdin, stdout) },
    )

    stdin.write(`${JSON.stringify(call(51, "goppi_validate_plan", { plan }))}\n`)
    await until(() => frames.some((frame) => frame["id"] === 51))
    const validated = resultFor(frames, 51)
    const evaluateArguments = resumeArguments(validated)
    expect(evaluateArguments).toEqual({
      plan,
      run_alias: runAlias,
      for_self_improvement_gate: true,
    })
    expect(JSON.stringify(validated["content"])).toContain(runAlias)
    expect(evaluate).not.toHaveBeenCalled()
    expect(await executionStorageSnapshot(fixture.root)).toEqual(beforeValidation)

    stdin.write(`${JSON.stringify(call(52, "goppi_evaluate_plan", evaluateArguments))}\n`)
    await until(() => frames.some((frame) => frame["id"] === 52))
    expect(evaluate).toHaveBeenCalledWith(
      evaluateArguments,
      expect.objectContaining({
        signal: expect.any(AbortSignal),
        onProgress: expect.any(Function),
      }),
    )

    await handle.close()
    await rm(fixture.root, { recursive: true, force: true })
  })

  it("redacts dependency failures and replaces oversized application output", async () => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const frames: Record<string, unknown>[] = []
    stdout.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString("utf8").split("\n")) {
        if (line.length > 0) frames.push(JSON.parse(line) as Record<string, unknown>)
      }
    })
    const privateCanary = `/private/project/credential-${Date.now()}`
    const refused = new Map([
      [
        "preflight-plan",
        failureResult(
          "DOCKER_EXECUTABLE_UNAVAILABLE",
          "Inspect the referenced local artifact or Docker prerequisite, then retry.",
        ),
      ],
      [
        "credential-plan",
        failureResult(
          "PROVIDER_CREDENTIAL_MISSING",
          "Inspect the referenced local artifact or Docker prerequisite, then retry.",
        ),
      ],
    ])
    const handle = serveStdio(
      () =>
        createGoppiMcpServer({
          projectRoot: process.cwd(),
          allowExecution: true,
          shutdownSignal: new AbortController().signal,
          track: async (operation) => operation,
          executeRead: async () => {
            throw new Error(privateCanary)
          },
          evaluate: async (input) =>
            refused.get(input.plan) ??
            sealApplicationCommandResult({
              schema: "goppi.command_result.v1",
              command: "cycle",
              status: "success",
              code: "COMMAND_COMPLETED",
              exit_code: 0,
              data: {
                schema: "goppi.local_run_view.v6",
                action: "cycle",
                run_id: `sha256:${"a".repeat(64)}`,
                run_alias: "run-1",
                command_completed: true,
                classification: "indeterminate",
                quality_exit_code: 2,
                comparison_result: "not_available",
                comparison_result_reason: "not_measured",
                hard_failures: [],
                evidence_scope: {
                  schema: "goppi.local_evidence_scope.v1",
                  subject: {
                    run_id: `sha256:${"a".repeat(64)}`,
                    reservation_digest: `sha256:${"a".repeat(64)}`,
                    cycle_digest: `sha256:${"a".repeat(64)}`,
                    result_payload_digest: `sha256:${"a".repeat(64)}`,
                  },
                  result_authentication: "checked",
                  stages: [],
                  producer_origin: "not_established",
                  limits: {
                    verifier_validity: "not_established",
                    statistical_independence: "not_established",
                    operator_independence: "not_established",
                    container_identity_separation: "not_compared",
                  },
                },
                observed_change: "not_measured",
                accounting: {
                  paired: 0,
                  missing: 0,
                  effects: [],
                  cost: { status: "not_measured" },
                  duration: { status: "not_measured" },
                },
                limitations: [],
                next_action: "Review the stored run.",
                payload: "x".repeat(MCP_FRAME_BYTES),
              },
              human_review: "required",
              merge_authorized: false,
              revert_authorized: false,
            }),
        }),
      { legacy: "reject", transport: new StdioServerTransport(stdin, stdout) },
    )

    stdin.write(
      `${JSON.stringify(call(1, "goppi_inspect_project", {}))}\n${JSON.stringify(
        call(2, "goppi_evaluate_plan", { plan: "plan-1", run_alias: "run-1" }),
      )}\n${JSON.stringify(
        call(3, "goppi_evaluate_plan", { plan: "preflight-plan", run_alias: "run-2" }),
      )}\n${JSON.stringify(
        call(4, "goppi_evaluate_plan", { plan: "credential-plan", run_alias: "run-3" }),
      )}\n`,
    )
    await until(() => frames.some((frame) => frame["id"] === 1))
    await until(() => frames.some((frame) => frame["id"] === 2))
    await until(() => frames.some((frame) => frame["id"] === 3))
    await until(() => frames.some((frame) => frame["id"] === 4))
    const readError = resultFor(frames, 1)
    const sizeError = resultFor(frames, 2)

    expect(readError["isError"]).toBe(true)
    expect(readError["structuredContent"]).toMatchObject({
      status: "unavailable",
      error: { code: "MCP_RESULT_INVALID", category: "integrity_unverifiable", retryable: "no" },
      next_actions: [{ action: "preserve_evidence", by: "person" }],
      subject: null,
    })
    expect(JSON.stringify(readError)).not.toContain(privateCanary)
    // A result too large for one frame keeps its verdict and next actions without its subject,
    // which an operator reads with the stored run's CLI command.
    expect(sizeError["isError"]).toBeUndefined()
    expect(sizeError["structuredContent"]).toMatchObject({
      status: "complete",
      verdict: { kind: "run_classification", value: "indeterminate" },
      limits: { codes: ["not_merge_approval", "subject_omitted"] },
      next_actions: [
        {
          action: "read_with_cli",
          by: "operator",
          via: [{ kind: "cli", argv: ["goppi", "run", "show", "--run", "run-1"] }],
          requires_user_decision: false,
        },
        { action: "get_run" },
      ],
      subject: null,
    })
    expect(
      Buffer.byteLength(JSON.stringify(frames.find((frame) => frame["id"] === 2))),
    ).toBeLessThan(MCP_FRAME_BYTES)
    for (const [id, plan, code, error, actions] of [
      [
        3,
        "preflight-plan",
        "DOCKER_EXECUTABLE_UNAVAILABLE",
        "EVALUATION_INFRASTRUCTURE_UNAVAILABLE",
        ["run_doctor", "get_execution_state"],
      ],
      [
        4,
        "credential-plan",
        "PROVIDER_CREDENTIAL_MISSING",
        "COMMAND_FAILED",
        ["get_execution_state", "run_doctor"],
      ],
    ] as const) {
      const errorResult = resultFor(frames, id)
      expect(errorResult["isError"]).toBe(true)
      // A refused evaluation keeps its command result whole, names its failure family's error and
      // keeps its activity and charges unknown.
      expect(errorResult["structuredContent"]).toMatchObject({
        status: "blocked",
        error: { code: error },
        summary: `goppi cycle: refused (${code})`,
        limits: { codes: ["activity_unknown", "billing_settlement_unknown", "not_merge_approval"] },
        next_actions: actions.map((action) => ({ action })),
        subject: refused.get(plan),
      })
      expect(JSON.stringify(errorResult)).not.toContain("MCP_RESULT_INVALID")
    }

    await handle.close()
  })

  it("threads the get-run opt-in and uses the shared human renderer", async () => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const frames: Record<string, unknown>[] = []
    const queries: unknown[] = []
    stdout.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString("utf8").split("\n")) {
        if (line.length > 0) frames.push(JSON.parse(line) as Record<string, unknown>)
      }
    })
    const handle = serveStdio(
      () =>
        createGoppiMcpServer({
          projectRoot: process.cwd(),
          allowExecution: false,
          shutdownSignal: new AbortController().signal,
          track: async (operation) => operation,
          executeRead: async (_root, query) => {
            queries.push(query)
            const includeAttempts =
              typeof query === "object" &&
              query !== null &&
              "include_attempts" in query &&
              query.include_attempts === true
            return sealApplicationCommandResult({
              schema: "goppi.command_result.v1",
              command: "run",
              status: "success",
              code: "COMMAND_COMPLETED",
              exit_code: 0,
              data: {
                schema: includeAttempts ? "goppi.run_get_result.v2" : "goppi.run_get_result.v1",
                action: "get_run",
                assessment_status: "unavailable",
                reason_codes: ["run_not_found"],
                evidence_refs: [],
                next_actions: [{ action: "list_runs", arguments: {} }],
                required_fields: [],
                requires_user_decision: false,
                storage_state: "missing",
                activity: "unknown",
                ...(includeAttempts
                  ? {
                      attempt_diagnostics: {
                        schema: "goppi.run_attempt_diagnostics.v1",
                        status: "unavailable",
                      },
                    }
                  : {}),
              },
              human_review: "required",
              merge_authorized: false,
              revert_authorized: false,
            })
          },
        }),
      { legacy: "reject", transport: new StdioServerTransport(stdin, stdout) },
    )

    stdin.write(
      `${JSON.stringify(call(11, "goppi_get_run", { run_alias: "absent" }))}\n${JSON.stringify(
        call(12, "goppi_get_run", { run_alias: "absent", include_attempts: true }),
      )}\n${JSON.stringify(
        call(13, "goppi_get_run", { run_alias: "absent", include_attempts: false }),
      )}\n`,
    )
    await until(() => frames.some((frame) => frame["id"] === 11))
    await until(() => frames.some((frame) => frame["id"] === 12))
    await until(() => frames.some((frame) => frame["id"] === 13))

    expect(queries).toEqual([
      { action: "get_run", run_alias: "absent" },
      { action: "get_run", run_alias: "absent", include_attempts: true },
      { action: "get_run", run_alias: "absent", include_attempts: false },
    ])
    expect(resultFor(frames, 11)["structuredContent"]).toMatchObject({
      subject: { data: { schema: "goppi.run_get_result.v1" } },
    })
    const optedIn = resultFor(frames, 12)
    // The headline is the first line the CLI's human renderer prints for the same result.
    expect(optedIn["structuredContent"]).toMatchObject({
      status: "not_found",
      summary: "Stored run: unavailable; missing; assessment unavailable; activity unknown",
      subject: {
        data: {
          schema: "goppi.run_get_result.v2",
          attempt_diagnostics: { status: "unavailable" },
        },
      },
    })
    expect(resultFor(frames, 13)["structuredContent"]).toMatchObject({
      subject: { data: { schema: "goppi.run_get_result.v1" } },
    })

    await handle.close()
  })
})

async function storedValidPlanFixture() {
  const root = await mkdtemp(join(tmpdir(), "goppi-mcp-validate-plan-"))
  try {
    const paths = (await initLocalExample(root, { scenario: "better" })).paths
    const evalsetSpec = JSON.parse(await readFile(join(root, paths.evalset_authoring), "utf8"))
    const authored = await authorLocalEvalset(root, evalsetSpec, {
      hasEarlierDraft: async () => false,
    })
    const approved = await approveLocalEvalset(root, authored.draft.content_digest, {
      schema: "goppi.evalset_approval_spec.v1",
      decision: "approved",
      reviewer_id: "mcp-transport-reviewer",
      decided_at: "2026-10-28T00:00:00.000Z",
      leakage_checklist: {
        no_solution_diffs: true,
        no_hidden_verifier_in_authoring: true,
        split_fixed_before_candidate_results: true,
        private_confirm_separated: true,
      },
      case_ids: evalsetSpec.cases.map((evalCase: { case_id: string }) => evalCase.case_id),
    })
    const proposalSpec = JSON.parse(await readFile(join(root, paths.proposal_import), "utf8"))
    const proposal = await importLocalProposal(
      root,
      {
        ...proposalSpec,
        rollout_budget: {
          ...proposalSpec.rollout_budget,
          max_runs: approved.partition.assignments.length * 2,
        },
      },
      baselineFailureSource,
    )
    if (proposal.kind !== "proposal") throw new Error("fixture proposal declined")
    const authoring = JSON.parse(await readFile(join(root, paths.docker_plan_authoring), "utf8"))
    const plan = createLocalDockerCyclePlan(authoring, {
      forSelfImprovementGate: true,
      approvedDraftDigest: authored.draft.content_digest,
      proposalDigest: proposal.artifact.content_digest,
      stageCases: developmentStageCaseIds(approved.partition),
    })
    await storeLocalDockerCyclePlan(root, plan, { forSelfImprovementGate: true })
    return { root, planDigest: plan.content_digest }
  } catch (error) {
    await rm(root, { recursive: true, force: true })
    throw error
  }
}

async function executionStorageSnapshot(root: string) {
  return {
    runs: await pathSnapshot(join(root, ".goppi/runs")),
    workspaces: await pathSnapshot(join(root, ".goppi/workspaces")),
  }
}

async function pathSnapshot(path: string) {
  try {
    const metadata = await stat(path)
    return { state: "present" as const, size: metadata.size, modified_ms: metadata.mtimeMs }
  } catch (error) {
    if (isFileSystemError(error) && error.code === "ENOENT") return { state: "missing" as const }
    throw error
  }
}

function isFileSystemError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error
}

function call(id: number, name: string, args: Record<string, unknown>) {
  return {
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: {
      name,
      arguments: args,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    },
  }
}

function failureResult(failureCode: string, remediation: string) {
  return sealApplicationCommandResult({
    schema: "goppi.command_result.v1",
    command: "cycle",
    status: "refused",
    code: "COMMAND_FAILED",
    exit_code: 3,
    data: { failure_code: failureCode, remediation },
    human_review: "required",
    merge_authorized: false,
    revert_authorized: false,
  })
}

function reservation(alias: string, planDigest: string, backend?: "native") {
  return createLocalRunReservation({
    schema: "goppi.local_run_reservation.v3",
    for_self_improvement_gate: true,
    backend: backend ?? "docker",
    alias,
    plan_digest: planDigest,
    execution_identity_digest: `sha256:${"c".repeat(64)}`,
    run_id: `sha256:${alias === "native-resume" ? "d".repeat(64) : "e".repeat(64)}`,
    workspace_namespace: "f".repeat(64),
    baseline_snapshot_digest: `sha256:${"1".repeat(64)}`,
    candidate_snapshot_digest: `sha256:${"2".repeat(64)}`,
    result_contract: {
      schema: "goppi.local_run_result.v4",
      holdout_exposure: "prohibited",
    },
  })
}

/** The evaluate action's tool arguments, as the agent result names them. */
function resumeArguments(result: Record<string, unknown>): Record<string, unknown> {
  const structured = result["structuredContent"] as {
    next_actions: ReadonlyArray<{ action: string; via: ReadonlyArray<Record<string, unknown>> }>
  }
  const evaluate = structured.next_actions.find((next) => next.action === "evaluate")
  return evaluate?.via[0]?.["arguments"] as Record<string, unknown>
}

function resultFor(frames: Record<string, unknown>[], id: number): Record<string, unknown> {
  const frame = frames.find((candidate) => candidate["id"] === id)
  const result = frame?.["result"]
  if (typeof result !== "object" || result === null || Array.isArray(result)) {
    throw new TypeError("MCP_RESULT_MISSING")
  }
  return result as Record<string, unknown>
}

async function until(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise<void>((resolveTurn) => setTimeout(resolveTurn, 1))
  }
  throw new Error("MCP_TEST_TIMEOUT")
}
