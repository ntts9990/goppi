import { execFileSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"

import { StdioServerTransport, serveStdio } from "@modelcontextprotocol/server/stdio"
import { describe, expect, it } from "vitest"
import {
  createTaskWorldAcceptanceCandidate,
  reviewTaskWorldAcceptanceCandidate,
  sealTaskWorldAcceptance,
} from "../../src/application/task-world/acceptance-service.js"
import { createTaskWorldCandidateScope } from "../../src/application/task-world/candidate-scope.js"
import {
  createTaskWorldTask,
  describeTaskWorldTaskLookupFailure,
  readTaskWorldFileManifest,
  readTaskWorldTask,
  recordTaskWorldFileReview,
} from "../../src/application/task-world/task-service.js"
import { TaskWorldTaskResultSchema } from "../../src/contracts/task-world-task-result.js"
import { MCP_PROTOCOL_VERSION } from "../../src/mcp/protocol.js"
import { createGoppiMcpServer } from "../../src/mcp/tools.js"

describe("MCP task-world task read", () => {
  it("shares the CLI application view and never exposes the private fix", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-mcp-task-world-"))
    const source = join(root, "source")
    const project = join(root, "project")
    const workspaces = join(root, "workspaces")
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    try {
      await mkdir(source)
      await mkdir(project)
      await mkdir(workspaces)
      const git = (args: readonly string[]) =>
        execFileSync("git", ["-C", source, ...args], { encoding: "utf8" }).trim()
      git(["init", "-q"])
      git(["config", "user.name", "Task MCP Test"])
      git(["config", "user.email", "task-world@example.invalid"])
      await mkdir(join(source, "src"))
      await writeFile(join(source, "src/service.ts"), "export const status = 'damaged'\n")
      await writeFile(join(source, "src/service.test.ts"), "HELD_TEST_SECRET\n")
      git(["add", "."])
      git(["commit", "-qm", "base"])
      await writeFile(join(source, "src/service.ts"), "export const status = 'fixed'\n")
      git(["add", "src/service.ts"])
      git(["commit", "-qm", "fix"])
      const fix = git(["rev-parse", "HEAD"])
      const selection = {
        schema: "goppi.task_world_candidate_scope_request.v1",
        draft: {
          schema: "goppi.task_world_draft_request.v1",
          repository_path: source,
          fix_commit: fix,
          problem: "service status is damaged",
          action: "show the service status",
          expected: "status is fixed",
        },
        include: ["src/"],
      }
      const created = await createTaskWorldTask({
        schema: "goppi.task_world_task_create_request.v1",
        task_id: `task-${randomBytes(16).toString("hex")}`,
        project_root: project,
        workspace_root: workspaces,
        selection,
        expected_scope_digest: createTaskWorldCandidateScope(selection).content_digest,
      })
      const manifest = await readTaskWorldFileManifest(project, created.task_id)
      await recordTaskWorldFileReview({
        project_root: project,
        task_id: created.task_id,
        manifest_digest: manifest?.content_digest,
        decision: "acceptable",
        reviewer_label: "private-reviewer-label",
        reason: "Private review note must stay in project evidence",
      })
      const testId = `test-${randomBytes(16).toString("hex")}`
      const privateTest = "process.stdout.write('SECRET_ACCEPTANCE_SOURCE')"
      const privateExercise = "process.stdout.write('SECRET_EXERCISE_SOURCE')"
      await createTaskWorldAcceptanceCandidate({
        project_root: project,
        task_id: created.task_id,
        test_id: testId,
        requirement: "show the fixed status",
        exercise_script: privateExercise,
        judge_script: privateTest,
        image_repo_digest: `node@sha256:${"a".repeat(64)}`,
        timeout_ms: 10_000,
        author_label: "test-author",
      })
      await reviewTaskWorldAcceptanceCandidate({
        project_root: project,
        task_id: created.task_id,
        test_id: testId,
        reviewer_label: "test-reviewer",
        decision: "approve",
        reason: "Private acceptance review note",
        requirement_and_source_reviewed: true,
        target_patch_seen: false,
        reference_fix_seen: false,
        exercise_reports_observations_only: true,
      })
      await sealTaskWorldAcceptance(project, created.task_id, testId)
      const expected = await readTaskWorldTask(project, created.task_id, true)
      const before = await readdir(join(project, ".goppi/task-world-tasks", created.task_id))
      const frames: Record<string, unknown>[] = []
      stdout.on("data", (chunk: Buffer) => {
        for (const line of chunk.toString("utf8").split("\n")) {
          if (line.length > 0) frames.push(JSON.parse(line) as Record<string, unknown>)
        }
      })
      const handle = serveStdio(
        () =>
          createGoppiMcpServer({
            projectRoot: project,
            allowExecution: false,
            shutdownSignal: new AbortController().signal,
            track: async (operation) => operation,
          }),
        { legacy: "reject", transport: new StdioServerTransport(stdin, stdout) },
      )
      try {
        const meta = {
          "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
        }
        stdin.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "goppi_get_task", arguments: { task_id: created.task_id, check_workspace: true }, _meta: meta } })}\n` +
            `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "goppi_get_task", arguments: { task_id: `task-${"0".repeat(32)}` }, _meta: meta } })}\n` +
            `${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: { _meta: meta } })}\n` +
            `${JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "goppi_list_tasks", arguments: {}, _meta: meta } })}\n`,
        )
        await until(() => [1, 2, 3, 4].every((id) => frames.some((frame) => frame["id"] === id)))
        const envelope = resultFor(frames, 1)["structuredContent"] as Record<string, unknown>
        // goppi_get_task returns the agent result; its subject is the task result read model,
        // whose view is goppi task check's.
        expect(envelope).toMatchObject({
          schema: "goppi.agent_result.v1",
          operation: "task.result",
          status: "complete",
          verdict: { kind: "task_acceptance", value: "not_applicable" },
          limits: { merge_authorized: false, human_review: "required" },
        })
        expect(envelope["limits"]).toMatchObject({
          codes: expect.arrayContaining(["file_review_unverified", "not_merge_approval"]),
        })
        const actual = envelope["subject"]
        expect(actual).toMatchObject({
          schema: "goppi.task_world_task_result.v1",
          view: expected,
          attempt: { attempt_id: null, evaluation_attempt_id: null, reason_code: null },
          // No attempt ran, so no candidate output is kept, and no gateway exchange is recorded.
          attempt_trace: {
            candidate_output: { state: "not_available", size_bytes: null, sha256: null },
            gateway_exchange: { state: "not_recorded", size_bytes: null, sha256: null },
          },
          world_prediction: "not_bound",
          limits: { merge_authorized: false },
        })
        expect((actual as { view: unknown }).view).toMatchObject({
          content_review: "declared_acceptable_current",
          file_review_provenance: "operator_declared_unverified",
          independent_acceptance: "sealed_uncalibrated",
          acceptance_test_count: 1,
          missing: ["independent_acceptance", "execution_policy"],
          readiness: "blocked",
        })
        expect(JSON.stringify(actual)).not.toContain(fix)
        expect(JSON.stringify(actual)).not.toContain("HELD_TEST_SECRET")
        expect(JSON.stringify(actual)).not.toContain("private-reviewer-label")
        expect(JSON.stringify(actual)).not.toContain("Private review note")
        expect(JSON.stringify(actual)).not.toContain(privateTest)
        expect(JSON.stringify(actual)).not.toContain(privateExercise)
        expect(JSON.stringify(actual)).not.toContain("Private acceptance review note")
        expect(JSON.stringify(actual)).not.toContain("test-reviewer")
        expect(JSON.stringify(resultFor(frames, 1))).toContain("operator_declared_unverified")
        expect(JSON.stringify(resultFor(frames, 1))).toContain("sealed_uncalibrated")
        expect(JSON.stringify(resultFor(frames, 1))).not.toContain("private-reviewer-label")
        expect(JSON.stringify(resultFor(frames, 1))).not.toContain("Private review note")
        // An unknown task is a tool error: its agent result states its code and next action, and
        // its text is that result's JSON.
        const missing = resultFor(frames, 2)
        expect(missing).toMatchObject({
          isError: true,
          structuredContent: {
            status: "not_found",
            error: { code: "task_not_found" },
            next_actions: [{ action: "list_tasks" }],
            summary: describeTaskWorldTaskLookupFailure(`task-${"0".repeat(32)}`, "not_found"),
          },
        })
        expect(missing["content"]).toEqual([
          { type: "text", text: JSON.stringify(missing["structuredContent"]) },
        ])
        expect(resultFor(frames, 4)["structuredContent"]).toMatchObject({
          operation: "task.list",
          subject: {
            schema: "goppi.task_world_task_list.v1",
            task_ids: [created.task_id],
            count: 1,
          },
        })
        const listed = resultFor(frames, 3)["tools"] as Record<string, unknown>[]
        const tool = listed.find((item) => item["name"] === "goppi_get_task")
        expect(tool?.["annotations"]).toMatchObject({
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        })
        // The description keeps the limits a reader acts on (L4).
        expect(tool?.["description"]).toContain("an accept stays local and unverified")
        expect(tool?.["description"]).toContain(
          "a file review is an unverified operator declaration",
        )
        // The output schema is the agent result envelope: a client can check the merge and review
        // constants from tools/list alone (F5, F1, AX-1).
        const output = tool?.["outputSchema"] as {
          properties: Record<string, { properties?: Record<string, unknown>; const?: unknown }>
        }
        expect(output.properties["operation"]).toEqual({ type: "string", const: "task.result" })
        expect(output.properties["limits"]?.properties?.["merge_authorized"]).toEqual({
          type: "boolean",
          const: false,
        })
        expect(output.properties["limits"]?.properties?.["human_review"]).toEqual({
          type: "string",
          const: "required",
        })
        // The agent result names its subject's schema, the read model contract a client reads it by.
        expect(envelope["sealed_refs"]).toContainEqual({
          role: "subject",
          schema: "goppi.task_world_task_result.v1",
          digest: (actual as { content_digest: string }).content_digest,
        })
        // The trace slots declare every state a client may read; the gateway exchange only one.
        // outputSchema top level is the envelope; the trace states are owned by the read model contract.
        const contract = TaskWorldTaskResultSchema["~standard"].jsonSchema.output({
          target: "draft-2020-12",
        }) as { properties: Record<string, { properties?: Record<string, unknown> }> }
        const trace = contract.properties["attempt_trace"]?.properties as Record<
          string,
          { properties: { state: { enum: readonly string[] } } }
        >
        expect(trace["candidate_output"]?.properties.state.enum).toEqual([
          "recorded",
          "withheld",
          "not_recorded",
          "not_available",
          "not_vouched",
          "invalid",
        ])
        expect(trace["gateway_exchange"]?.properties.state.enum).toEqual([
          "recorded",
          "partial",
          "withheld",
          "unavailable",
          "not_recorded",
          "invalid",
        ])
        const listTool = listed.find((item) => item["name"] === "goppi_list_tasks")
        expect(listTool?.["annotations"]).toMatchObject({ readOnlyHint: true })
        expect(await readdir(join(project, ".goppi/task-world-tasks", created.task_id))).toEqual(
          before,
        )
      } finally {
        await handle.close()
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

function resultFor(frames: Record<string, unknown>[], id: number): Record<string, unknown> {
  const frame = frames.find((candidate) => candidate["id"] === id)
  const result = frame?.["result"]
  if (typeof result !== "object" || result === null || Array.isArray(result))
    throw new TypeError("MCP_RESULT_MISSING")
  return result as Record<string, unknown>
}

async function until(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise<void>((resolveTurn) => setTimeout(resolveTurn, 1))
  }
  throw new Error("MCP_TASK_TIMEOUT")
}
