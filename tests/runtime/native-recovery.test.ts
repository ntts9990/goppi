import { execFile, spawn } from "node:child_process"
import { lstat, mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { describe, expect, it, vi } from "vitest"
import { createLocalNativeExecutor } from "../../src/runtime/native-executor.js"
import { locateNativeRunRoot } from "../../src/runtime/native-run-directory.js"
import { createNativeAttemptStore } from "../../src/runtime/native-store.js"

const exec = promisify(execFile)
const digest = `sha256:${"a".repeat(64)}`
describe("native restart recovery", () => {
  it("retains unknown reservation outcomes without rerun or signalling unrelated processes", async () => {
    // Given: real separate owner exits after the authentic reservation publication.
    const root = await mkdtemp(join(tmpdir(), "goppi-native-recovery-"))
    const sentinel = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
      stdio: "ignore",
    })
    try {
      const storeModule = new URL("../../src/runtime/native-store.ts", import.meta.url).href
      const metadata = {
        attempt_id: "crashed",
        request_digest: digest,
        executable_digest: digest,
        executable_source: "private_content_snapshot" as const,
        profile_identity_digest: digest,
        snapshot_digest: digest,
      }
      await exec(process.execPath, [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        `const {createNativeAttemptStore}=await import(${JSON.stringify(storeModule)});const store=await createNativeAttemptStore(${JSON.stringify(root)});await store.reserve(${JSON.stringify(metadata)});`,
      ])
      const executor = createLocalNativeExecutor({
        projectRoot: root,
        snapshotValidator: async () => {
          throw new Error("recovery must not validate or execute")
        },
      })
      // When
      const result = await executor.recover("crashed")
      // Then
      expect(result).toMatchObject({
        kind: "recovered",
        cleanup: "pending",
        output_available: false,
        receipt: {
          termination_reason: "outcome_unknown_after_start",
          observed_pid: null,
          observed_pgid: null,
          process_instance_id: null,
        },
      })
      const pid = sentinel.pid
      if (pid !== undefined) expect(() => process.kill(pid, 0)).not.toThrow()
      const repeated = await executor.recover("crashed")
      expect(repeated).toMatchObject({
        kind: "recorded",
        cleanup: "pending",
        output_available: false,
      })
    } finally {
      sentinel.kill("SIGKILL")
      await rm(root, { recursive: true, force: true })
    }
  })
  it("recovers authenticated cleanup from the independent supervisor after controller death", async () => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "goppi-native-witness-"))
    const module = new URL("../../src/runtime/native-executor.ts", import.meta.url).href
    const marker = join(root, "marker")
    const script = `const {spawn}=require("node:child_process");const {writeFileSync}=require("node:fs");const child=spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"inherit"});writeFileSync(${JSON.stringify(marker)},process.pid+"\\n"+child.pid+"\\n");setInterval(()=>{},1000)`
    const request = {
      schema: "goppi.native_process_request.v1",
      attempt_id: "witness",
      operation: "runner",
      profile_identity_digest: digest,
      executable: { path: process.execPath, content_digest: "computed" },
      argv: ["-e", script],
      harness_snapshot: {
        source_leaf_relative: `.goppi/workspaces/${"a".repeat(64)}/baseline`,
        source_digest: digest,
      },
      working_directory_relative: ".",
      stdin: { content: "", max_bytes: 1024 },
      environment: {},
      private_environment_names: [],
      limits: {
        workload_timeout_ms: 10000,
        termination_grace_ms: 30,
        stdout_bytes: 1024,
        stderr_bytes: 1024,
      },
    }
    const materialModule = new URL("../../src/runtime/native-material.ts", import.meta.url).href
    const code = `const {createLocalNativeExecutor}=await import(${JSON.stringify(module)});const {inspectNativeExecutable}=await import(${JSON.stringify(materialModule)});const request=${JSON.stringify(request)};request.executable.content_digest=(await inspectNativeExecutable(request.executable.path)).contentDigest;const executor=createLocalNativeExecutor({projectRoot:${JSON.stringify(root)},snapshotValidator:async()=>({sourcePath:${JSON.stringify(root)}})});await executor.execute(request);`
    const controller = spawn(
      process.execPath,
      ["--import", import.meta.resolve("tsx"), "--input-type=module", "-e", code],
      { cwd: root, stdio: "ignore" },
    )
    try {
      await vi.waitFor(
        async () => expect((await readFile(marker, "utf8")).trim().split("\n")).toHaveLength(2),
        { timeout: 12000 },
      )
      const store = await createNativeAttemptStore(root)
      const runDirectory = join(
        await locateNativeRunRoot(store.root),
        store.runDirectoryName("witness"),
      )
      expect((await lstat(runDirectory)).isDirectory()).toBe(true)
      // When
      controller.kill("SIGKILL")
      const executor = createLocalNativeExecutor({
        projectRoot: root,
        snapshotValidator: async () => {
          throw new Error("must never rerun")
        },
      })
      // Then
      await vi.waitFor(
        async () => {
          const result = await executor.recover("witness")
          expect(result).toMatchObject({
            kind: "recorded",
            cleanup: "complete",
            output_available: false,
            receipt: { termination_reason: "outcome_unknown_after_start" },
          })
        },
        { timeout: 7000 },
      )
      // The supervisor removed the run directory outside the project before it recorded cleanup.
      await expect(lstat(runDirectory)).rejects.toMatchObject({ code: "ENOENT" })
      expect((await readFile(marker, "utf8")).trim().split("\n")).toHaveLength(2)
    } finally {
      controller.kill("SIGKILL")
      await rm(root, { recursive: true, force: true })
    }
  })
})
