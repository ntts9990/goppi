import { existsSync, rmSync } from "node:fs"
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
    let callbackCalls = 0
    // The folder goes away only once both calls are past their lookup of an earlier attempt.
    const bothArrived = Promise.withResolvers<void>()
    const removed = bothArrived.promise.then(() => rm(root, { recursive: true }))
    const privateEnvironment = async () => {
      callbackCalls += 1
      if (callbackCalls === 2) bothArrived.resolve()
      await removed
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

  it("fails a call whose project folder disappears while it looks for an earlier attempt", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-docker-lookup-loss-"))
    roots.add(root)
    const executor = createLocalDockerExecutor({
      projectRoot: root,
      dockerExecutable: "/usr/bin/true",
    })
    const arrived: string[] = []
    let second: ReturnType<typeof executor.execute> | undefined
    const first = executor.execute(processRequestV2("lookup-loss-first"), {
      privateEnvironment: async () => {
        arrived.push("first")
        // `execute` returns at its first file operation, so the synchronous removal always lands
        // inside the second call's lookup.
        second = executor.execute(processRequestV2("lookup-loss-second"), {
          privateEnvironment: async () => {
            arrived.push("second")
            return { EXAMPLE_PROVIDER_API_KEY: "test-only-private-value" }
          },
        })
        rmSync(root, { recursive: true })
        return { EXAMPLE_PROVIDER_API_KEY: "test-only-private-value" }
      },
    })

    const failed = { kind: "unavailable", code: "STORAGE_FAILED", retryable: true }
    expect(await first).toEqual(failed)
    expect(await second).toEqual(failed)
    expect(arrived).toEqual(["first"])
    expect(existsSync(root)).toBe(false)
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

  it.each([
    { call: "context show", argv: ["context", "show"] },
    { call: "version", argv: ["version", "--format", "{{.Server.Version}}"] },
  ])(
    "aborts a hung docker $call before reserving an attempt",
    async ({ argv }) => {
      const root = await mkdtemp(join(tmpdir(), "goppi-docker-preflight-abort-"))
      roots.add(root)
      const marker = join(root, "hung-call")
      const docker = join(root, "docker-wrapper.mjs")
      // It answers the calls before the one under test, then hangs in exactly that call.
      await writeFile(
        docker,
        [
          "#!/usr/bin/env node",
          'import { writeFileSync } from "node:fs"',
          "const argv = process.argv.slice(2)",
          'if (argv[0] === "--context") argv.splice(0, 2)',
          `if (JSON.stringify(argv) === ${JSON.stringify(JSON.stringify(argv))}) {`,
          `  writeFileSync(${JSON.stringify(marker)}, "started")`,
          "  setInterval(() => {}, 1_000)",
          '} else if (argv[0] === "context") console.log("default")',
          'else if (argv[0] === "info") console.log(JSON.stringify("ENGINE"))',
          "else process.exitCode = 1",
        ].join("\n"),
      )
      await chmod(docker, 0o700)
      const base = processRequest("preflight-abort")
      // On a busy host the fake Docker can take seconds to start: neither the wait below nor the
      // request's own CLI limit may end before it has.
      const request = { ...base, limits: { ...base.limits, docker_cli_timeout_ms: 60_000 } }
      const controller = new AbortController()
      const executor = createLocalDockerExecutor({ projectRoot: root, dockerExecutable: docker })
      const operation = executor.execute(request, { signal: controller.signal })
      await vi.waitFor(() => expect(existsSync(marker)).toBe(true), { timeout: 30_000 })
      controller.abort()

      expect(await operation).toEqual({ kind: "unavailable", code: "ABORTED", retryable: false })
      expect(await hasDockerAttemptState(root, request.attempt_id)).toBe(false)
    },
    60_000,
  )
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
