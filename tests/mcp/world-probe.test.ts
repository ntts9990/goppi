import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"

import { StdioServerTransport, serveStdio } from "@modelcontextprotocol/server/stdio"
import { describe, expect, it } from "vitest"
import { inspectTaskWorldDockerFixtureAttempt } from "../../src/application/task-world/docker-fixture-query.js"
import { MCP_PROTOCOL_VERSION } from "../../src/mcp/protocol.js"
import { createGoppiMcpServer } from "../../src/mcp/tools.js"
import {
  sealDockerProcessReceipt,
  type TaskWorldDockerRequestV3,
  taskWorldBaseInventoryDigest,
  validateTaskWorldDockerRequestV3,
} from "../../src/runtime/docker-contracts.js"
import {
  createDockerAttemptStore,
  sealTaskWorldMountCheckpoint,
} from "../../src/runtime/docker-store.js"

describe("MCP world check-docker inspection", () => {
  it("reports a retained nonzero Docker exit as failed", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-mcp-world-failed-"))
    try {
      const request = fixtureRequest()
      const validated = validateTaskWorldDockerRequestV3(request)
      expect(validated.ok).toBe(true)
      if (!validated.ok) return
      const store = await createDockerAttemptStore(root)
      await store.reserveTaskWorld({
        attempt_id: request.attempt_id,
        request_digest: validated.requestDigest,
        image_repo_digest: request.image_repo_digest,
        image_id: `sha256:${"b".repeat(64)}`,
        platform: "linux",
        architecture: "amd64",
        container_name: "goppi-world-failed-test",
        project_scope_id: store.projectScopeId,
        request,
      })
      const containerId = "c".repeat(64)
      await store.persistContainer(request.attempt_id, {
        schema: "goppi.docker_container_created.v1",
        container_id: containerId,
        container_name: "goppi-world-failed-test",
        image_id: `sha256:${"b".repeat(64)}`,
      })
      await store.persistMountCheck(
        request.attempt_id,
        sealTaskWorldMountCheckpoint({
          schema: "goppi.task_world_mount_checked.v1",
          container_id: containerId,
          source: request.workspace.canonical_path,
          target: "/work",
          rw: true,
          git_tmpfs: "ro,nosuid,nodev,size=1048576,mode=0555",
          user: "501:20",
          network: "none",
          readonly_rootfs: true,
          memory_bytes: request.limits.memory_bytes,
          nano_cpus: 1_000_000_000,
          pids: request.limits.pids,
        }),
      )
      await store.persistStartIntent(request.attempt_id)
      const receipt = sealDockerProcessReceipt({
        schema: "goppi.docker_process_receipt.v1",
        evidence_class: "trusted_local_operator_observation",
        attempt_id: request.attempt_id,
        request_digest: validated.requestDigest,
        image_repo_digest: request.image_repo_digest,
        image_id: `sha256:${"b".repeat(64)}`,
        platform: "linux",
        architecture: "amd64",
        container_id: containerId,
        termination_reason: "completed",
        exit_code: 23,
        oom_killed: false,
        output_available: true,
        stdout_digest: `sha256:${"d".repeat(64)}`,
        stderr_digest: `sha256:${"e".repeat(64)}`,
        observed_started_at: "2026-11-12T00:00:00.000Z",
        observed_finished_at: "2026-11-12T00:00:01.000Z",
        duration_ms: 1_000,
      })
      await store.persistTerminalObserved(request.attempt_id, receipt)
      await store.persistReceipt(request.attempt_id, receipt)
      await store.persistCleanup(request.attempt_id, containerId)
      await expect(
        inspectTaskWorldDockerFixtureAttempt(root, request.attempt_id),
      ).resolves.toMatchObject({
        process_status: "failed",
        termination_reason: "completed",
        exit_code: 23,
        cleanup: "removed",
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("reads the same attempt state as the CLI without enabling execution", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-mcp-world-probe-"))
    const request = fixtureRequest()
    const validated = validateTaskWorldDockerRequestV3(request)
    expect(validated.ok).toBe(true)
    if (!validated.ok) return
    const store = await createDockerAttemptStore(root)
    await store.reserveTaskWorld({
      attempt_id: request.attempt_id,
      request_digest: validated.requestDigest,
      image_repo_digest: request.image_repo_digest,
      image_id: `sha256:${"b".repeat(64)}`,
      platform: "linux",
      architecture: "amd64",
      container_name: "goppi-world-probe-test",
      project_scope_id: store.projectScopeId,
      request,
    })
    await writeFile(
      join(root, ".goppi/docker-attempts", request.attempt_id, "60-task-world-observation.json"),
      "{broken",
      { mode: 0o600 },
    )
    const before = await readdir(join(root, ".goppi/docker-attempts", request.attempt_id))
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
    try {
      stdin.write(
        `${JSON.stringify(call(1, "goppi_get_world_check", { attempt_id: request.attempt_id }))}\n` +
          `${JSON.stringify(call(2, "goppi_get_world_check", { attempt_id: "missing" }))}\n` +
          `${JSON.stringify(call(4, "goppi_get_world_attempt", { attempt_id: request.attempt_id }))}\n` +
          `${JSON.stringify(call(5, "goppi_get_world_observation", { attempt_id: request.attempt_id }))}\n` +
          `${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: { _meta: metadata() } })}\n`,
      )
      await until(() => frames.some((frame) => frame["id"] === 1))
      await until(() => frames.some((frame) => frame["id"] === 2))
      await until(() => frames.some((frame) => frame["id"] === 3))
      await until(() => frames.some((frame) => frame["id"] === 4))
      await until(() => frames.some((frame) => frame["id"] === 5))
      expect(resultFor(frames, 1)).toMatchObject({
        isError: true,
        structuredContent: {
          operation: "world.check",
          status: "unavailable",
          error: { code: "world_observation_read_failed" },
          subject: {
            schema: "goppi.world_check.v1",
            attempt_id: request.attempt_id,
            attempt: { request_digest: validated.requestDigest },
            observation: { state: "unavailable", record: null },
          },
          sealed_refs: [{ role: "docker_request", digest: validated.requestDigest }],
          next_actions: [{ action: "preserve_evidence", by: "person" }],
        },
      })
      expect(resultFor(frames, 2)).toMatchObject({
        isError: true,
        structuredContent: {
          status: "not_found",
          error: { code: "world_attempt_not_found" },
          next_actions: [{ action: "start_new_attempt", by: "operator" }],
        },
      })
      expect(frames.find((frame) => frame["id"] === 4)?.["error"]).toMatchObject({
        code: -32602,
        message: "Tool goppi_get_world_attempt not found",
      })
      expect(frames.find((frame) => frame["id"] === 5)?.["error"]).toMatchObject({
        code: -32602,
        message: "Tool goppi_get_world_observation not found",
      })
      const tools = resultFor(frames, 3)["tools"]
      if (!Array.isArray(tools)) throw new TypeError("MCP_TOOL_LIST_MISSING")
      const inspect = tools.find(
        (tool) =>
          typeof tool === "object" && tool !== null && tool["name"] === "goppi_get_world_check",
      ) as Record<string, unknown> | undefined
      expect(inspect?.["annotations"]).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      })
      expect(tools.some((tool) => tool?.["name"] === "goppi_get_world_attempt")).toBe(false)
      expect(tools.some((tool) => tool?.["name"] === "goppi_get_world_observation")).toBe(false)
      expect(await readdir(join(root, ".goppi/docker-attempts", request.attempt_id))).toEqual(
        before,
      )
      await writeFile(
        join(root, ".goppi/docker-attempts", request.attempt_id, "00-reserved.json"),
        "{broken",
      )
      stdin.write(
        `${JSON.stringify(call(7, "goppi_get_world_check", { attempt_id: request.attempt_id }))}\n`,
      )
      await until(() => frames.some((frame) => frame["id"] === 7))
      expect(resultFor(frames, 7)).toMatchObject({
        isError: true,
        structuredContent: {
          operation: "world.check",
          status: "unavailable",
          error: { code: "world_attempt_read_failed" },
          subject: null,
        },
      })
    } finally {
      await handle.close()
      await rm(root, { recursive: true, force: true })
    }
  })
})

function fixtureRequest(): TaskWorldDockerRequestV3 {
  return {
    schema: "goppi.docker_process_request.v3",
    operation: "task_world_fixture",
    attempt_id: "probe-one",
    image_repo_digest: `node@sha256:${"a".repeat(64)}`,
    executable: "/usr/local/bin/node",
    argv: ["--version"],
    working_directory: "/work",
    stdin: { content: "", max_bytes: 1 },
    environment: {},
    network: "none",
    limits: {
      workload_timeout_ms: 1_000,
      docker_cli_timeout_ms: 1_000,
      output_bytes: 1_024,
      memory_bytes: 128 * 1_024 * 1_024,
      cpu_count: 1,
      pids: 64,
      tmpfs_bytes: 16 * 1_024 * 1_024,
    },
    profile: "deterministic_two_file.v1",
    user: { uid: 501, gid: 20 },
    workspace: {
      source_kind: "candidate_workspace",
      source_provenance: "caller_supplied_unverified",
      source_leaf_relative: "probe-one/workspace",
      canonical_path: "/private/tmp/probe-one/workspace",
      identity: { dev: "1", ino: "2", uid: 501, gid: 20, mode: 16832 },
      materialize_receipt_digest: `sha256:${"2".repeat(64)}`,
      agent_draft_digest: `sha256:${"3".repeat(64)}`,
      base_tree_oid: "4".repeat(40),
      exposure_digest: `sha256:${"5".repeat(64)}`,
      base_inventory_digest: taskWorldBaseInventoryDigest([]),
      base_files: [],
      target: "/work",
      mode: "readwrite",
    },
  }
}

function metadata() {
  return {
    "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
    "io.modelcontextprotocol/clientCapabilities": {},
  }
}

function call(id: number, name: string, args: Record<string, unknown>) {
  return {
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args, _meta: metadata() },
  }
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
