import { existsSync } from "node:fs"
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import type {
  DockerProcessRequestV1,
  DockerProcessRequestV2,
} from "../../src/runtime/docker-contracts.js"
import { createLocalDockerExecutor } from "../../src/runtime/docker-executor.js"
import { hasDockerAttemptState } from "../../src/runtime/docker-store.js"
import { taskWorldPiRequest } from "./task-world-pi-request-fixture.js"

const roots = new Set<string>()

afterEach(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true })
  roots.clear()
})

describe("Docker image preflight cancellation", () => {
  it("retries after a transient opening failure seen by concurrent calls", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-docker-store-retry-"))
    roots.add(root)
    let sabotage: Promise<void> | undefined
    let callbackCalls = 0
    const privateEnvironment = async () => {
      callbackCalls += 1
      sabotage ??= (async () => {
        await rm(root, { recursive: true })
      })()
      await sabotage
      return { EXAMPLE_PROVIDER_API_KEY: "test-only-private-value" }
    }
    const executor = createLocalDockerExecutor({
      projectRoot: root,
      dockerExecutable: "/usr/bin/true",
    })
    const first = executor.execute(processRequestV2("store-retry-first"), { privateEnvironment })
    const second = executor.execute(processRequestV2("store-retry-second"), {
      privateEnvironment,
    })
    const results = await Promise.all([first, second])
    expect(callbackCalls).toBe(2)
    expect(existsSync(root)).toBe(false)
    expect(results).toEqual([
      { kind: "unavailable", code: "STORAGE_FAILED", retryable: true },
      { kind: "unavailable", code: "STORAGE_FAILED", retryable: true },
    ])

    await mkdir(root, { mode: 0o700 })
    expect(
      await executor.execute(processRequestV2("store-retry-third"), { privateEnvironment }),
    ).toEqual({
      kind: "unavailable",
      code: "DOCKER_UNAVAILABLE",
      retryable: true,
    })
    expect(existsSync(join(root, ".goppi", "docker-attempts"))).toBe(true)
  })

  it("does not create the attempt namespace for request-only refusals", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-docker-lazy-store-"))
    roots.add(root)
    const namespace = join(root, ".goppi", "docker-attempts")
    const executor = createLocalDockerExecutor({
      projectRoot: root,
      dockerExecutable: "/bin/true",
      workspaceRoot: root,
    })
    const aborted = new AbortController()
    aborted.abort()

    expect(
      await executor.execute(processRequest("lazy-v1-aborted"), { signal: aborted.signal }),
    ).toEqual({ kind: "unavailable", code: "ABORTED", retryable: false })
    expect(
      await executor.executeTaskWorldPi(taskWorldPiRequest(), {
        confirmBinding: () => true,
        gatewayEnvironment: {},
        signal: aborted.signal,
      }),
    ).toEqual({ kind: "unavailable", code: "ABORTED", retryable: false })
    expect(
      await executor.executeTaskWorldPi(taskWorldPiRequest(), {
        gatewayEnvironment: {},
      } as never),
    ).toEqual({ kind: "unavailable", code: "INVALID_REQUEST", retryable: false })
    expect(existsSync(namespace)).toBe(false)
  })

  it("aborts a hung daemon version check before reserving an attempt", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-docker-preflight-abort-"))
    roots.add(root)
    const marker = join(root, "version-started")
    const docker = join(root, "docker-wrapper.mjs")
    await writeFile(
      docker,
      [
        "#!/usr/bin/env node",
        'import { writeFileSync } from "node:fs"',
        `writeFileSync(${JSON.stringify(marker)}, "started")`,
        "setInterval(() => {}, 1_000)",
      ].join("\n"),
    )
    await chmod(docker, 0o700)
    const request = processRequest("preflight-abort")
    const controller = new AbortController()
    const executor = createLocalDockerExecutor({ projectRoot: root, dockerExecutable: docker })
    const operation = executor.execute(request, { signal: controller.signal })
    await vi.waitFor(() => expect(existsSync(marker)).toBe(true), { timeout: 2_000 })
    controller.abort()

    expect(await operation).toEqual({ kind: "unavailable", code: "ABORTED", retryable: false })
    expect(await hasDockerAttemptState(root, request.attempt_id)).toBe(false)
  }, 5_000)
})

function processRequest(attemptId: string): DockerProcessRequestV1 {
  return {
    schema: "goppi.docker_process_request.v1",
    attempt_id: attemptId,
    operation: "conformance",
    image_repo_digest: `node@sha256:${"a".repeat(64)}`,
    executable: "/usr/local/bin/node",
    argv: ["--version"],
    working_directory: "/tmp",
    stdin: { content: "", max_bytes: 1 },
    environment: {},
    network: "none",
    limits: {
      workload_timeout_ms: 10_000,
      docker_cli_timeout_ms: 10_000,
      output_bytes: 1_024,
      memory_bytes: 128 * 1_024 * 1_024,
      cpu_count: 1,
      pids: 64,
      tmpfs_bytes: 16 * 1_024 * 1_024,
    },
  }
}

function processRequestV2(attemptId: string): DockerProcessRequestV2 {
  const { schema: _schema, ...base } = processRequest(attemptId)
  return {
    ...base,
    schema: "goppi.docker_process_request.v2",
    harness_snapshot: {
      source_leaf_relative: ".goppi/workspaces/test/baseline",
      source_digest: `sha256:${"c".repeat(64)}`,
      target: "/goppi/harness",
      mode: "readonly",
    },
    work_tmpfs_bytes: 16 * 1_024 * 1_024,
    private_environment_names: ["EXAMPLE_PROVIDER_API_KEY"],
  }
}
