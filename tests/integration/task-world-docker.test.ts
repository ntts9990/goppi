import { execFile, execFileSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { lstatSync, writeFileSync } from "node:fs"
import {
  chmod,
  chown,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises"
import { dirname, join } from "node:path"
import { PassThrough } from "node:stream"
import { promisify } from "node:util"

import { StdioServerTransport, serveStdio } from "@modelcontextprotocol/server/stdio"
import { afterEach, describe, expect, it } from "vitest"
import { inspectTaskWorldAttemptObservation } from "../../src/application/task-world/attempt-observation-query.js"
import { inspectTaskWorldDelta } from "../../src/application/task-world/delta.js"
import { runTaskWorldDockerFixture } from "../../src/application/task-world/docker-fixture.js"
import {
  inspectTaskWorldExposure,
  materializeTaskWorld,
} from "../../src/application/task-world/materialize.js"
import { runWorldProbeCli } from "../../src/cli/world-probe.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../src/content-addressing/length-prefixed-sha256.js"
import { sealTaskWorldAttemptObservation } from "../../src/contracts/task-world-attempt-observation.js"
import { MCP_PROTOCOL_VERSION } from "../../src/mcp/protocol.js"
import { createGoppiMcpServer } from "../../src/mcp/tools.js"
import { resolveDockerExecutable } from "../../src/runtime/docker-cli.js"
import {
  type TaskWorldDockerRequestV3,
  type TaskWorldDockerRequestV4,
  taskWorldBaseInventoryDigest,
} from "../../src/runtime/docker-contracts.js"
import { createLocalDockerExecutor } from "../../src/runtime/docker-executor.js"
import {
  createDockerAttemptStore,
  hasDockerAttemptState,
  openDockerAttemptReader,
} from "../../src/runtime/docker-store.js"
import {
  dockerContainerUserText,
  dockerUserNamespaceField,
  requestDockerUserNamespace,
} from "../../src/runtime/docker-user-namespace.js"
import { taskWorldCalibrationLoaderSource } from "../../src/runtime/task-world-calibration-loader.js"
import { scanTaskWorldWorkspace } from "../../src/runtime/task-world-workspace-reader.js"
import { HOST_TEMPORARY_ROOT } from "../support/host-temporary-root.mjs"
import { recordStartHolds } from "./docker-start-holds.js"
import { testDockerUserNamespace } from "./docker-user-namespace.js"
import { REAL_DOCKER_LIMITS } from "./real-docker-limits.js"

const execFileAsync = promisify(execFile)
const dockerExecutable = process.env["GOPPI_DOCKER_EXECUTABLE"] ?? "docker"
const imageRepoDigest =
  process.env["GOPPI_DOCKER_IMAGE"] ??
  "node:24-bookworm-slim@sha256:ba849c60be29959425b8734d57b8b4b7d56f98edd9504c9af091d5281095a71e"
const describeDocker = process.env["GOPPI_DOCKER_TESTS"] === "1" ? describe : describe.skip
const roots = new Set<string>()

afterEach(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true })
  roots.clear()
})

describeDocker("task-world Docker source binding (real daemon)", () => {
  recordStartHolds()
  it("runs an evaluator-only test with two read-only mounts and a durable v4 receipt", async () => {
    const fixture = await createCalibrationFixture("calibration-readonly")
    const executor = createLocalDockerExecutor({
      projectRoot: fixture.projectRoot,
      workspaceRoot: fixture.workspaceRoot,
      dockerExecutable,
    })
    const observed = await executor.executeTaskWorldCalibration(fixture.request)
    expect(observed.kind, JSON.stringify(observed)).toBe("observed")
    if (observed.kind !== "observed") return
    expect(observed.cleanup).toBe("removed")
    expect(observed.input_check).toBe("matches_request")
    expect(observed.process).toMatchObject({ kind: "completed", exitCode: 0 })
    if (observed.process.kind !== "completed") return
    // A v4 observation carries no output: its stored output is read only through the vouched reader.
    const output = await (await openDockerAttemptReader(fixture.projectRoot)).readCalibrationOutput(
      fixture.request.attempt_id,
    )
    const lines = (output?.stdout.exactText() ?? "").trim().split("\n")
    expect(lines).toHaveLength(2)
    expect(JSON.parse(lines[0] ?? "{}")).toEqual({
      schema: "goppi.task_world_calibration_input_check.v1",
      workspace_inventory_digest: fixture.request.workspace.inventory_digest,
      test_sha256: fixture.request.test.sha256,
      status: "matches_request",
    })
    expect(JSON.parse(lines[1] ?? "{}")).toEqual({
      source: "before",
      test_visible: true,
      git_hidden: true,
      workspace_write: "blocked",
      test_write: "blocked",
    })
    expect(await readFile(join(fixture.workspacePath, "README.md"), "utf8")).toBe("before")
    expect(await readFile(fixture.testPath, "utf8")).toBe(fixture.testSource)
    const stored = await (await openDockerAttemptReader(fixture.projectRoot)).inspect(
      fixture.request.attempt_id,
    )
    expect(stored?.reservation.schema).toBe("goppi.docker_attempt_reservation.v4")
    expect(stored?.mountCheck).toMatchObject({
      schema: "goppi.task_world_calibration_mount_checked.v1",
      workspace_rw: false,
      test_rw: false,
      workspace_source: fixture.workspacePath,
      test_source: fixture.testPath,
    })
    expect(stored?.receipt?.content_digest).toBe(observed.receipt.content_digest)
    expect(stored?.calibrationInputCheck).toMatchObject({ status: "matches_request" })
    const { stdout: remaining } = await execFileAsync(dockerExecutable, [
      "ps",
      "-aq",
      "--filter",
      `label=dev.goppi.attempt=${fixture.request.attempt_id}`,
    ])
    expect(remaining.trim()).toBe("")
    await rm(fixture.workspaceRoot, { recursive: true, force: true })
    const replay = await createLocalDockerExecutor({
      projectRoot: fixture.projectRoot,
      workspaceRoot: fixture.workspaceRoot,
      dockerExecutable: "/missing-goppi-docker",
    }).executeTaskWorldCalibration(fixture.request)
    expect(replay).toMatchObject({
      kind: "recorded",
      output_available: false,
      receipt: observed.receipt,
      cleanup: "removed",
    })
    expect(await executor.recoverTaskWorldCalibration(fixture.request.attempt_id)).toMatchObject({
      kind: "recorded",
      output_available: false,
      cleanup: "removed",
    })
    await unlink(
      join(
        fixture.projectRoot,
        ".goppi/docker-attempts",
        fixture.request.attempt_id,
        "60-calibration-input-checked.json",
      ),
    )
    // Its copy is gone too, so the resumed check records it changed and concludes the run, as its
    // first owner would have, rather than leaving it in progress.
    const changed = { kind: "unavailable", code: "WORKSPACE_SOURCE_INVALID", retryable: false }
    expect(await executor.executeTaskWorldCalibration(fixture.request)).toEqual(changed)
    expect(await executor.recoverTaskWorldCalibration(fixture.request.attempt_id)).toEqual(changed)
    const checked = await (await openDockerAttemptReader(fixture.projectRoot)).inspect(
      fixture.request.attempt_id,
    )
    expect(checked?.calibrationInputCheck).toMatchObject({ status: "workspace_changed" })
  }, 45_000)

  it("withholds a v4 observed result when host source bytes change during execution", async () => {
    const fixture = await createCalibrationFixture("calibration-host-write")
    let changed = false
    const result = await createLocalDockerExecutor({
      projectRoot: fixture.projectRoot,
      workspaceRoot: fixture.workspaceRoot,
      dockerExecutable,
    }).executeTaskWorldCalibration(fixture.request, {
      onStdoutChunk() {
        if (!changed) {
          changed = true
          writeFileSync(join(fixture.workspacePath, "README.md"), "host changed")
        }
      },
    })
    expect(changed).toBe(true)
    expect(result).toEqual({
      kind: "unavailable",
      code: "WORKSPACE_SOURCE_INVALID",
      retryable: false,
    })
    const stored = await (await openDockerAttemptReader(fixture.projectRoot)).inspect(
      fixture.request.attempt_id,
    )
    expect(stored?.receipt).not.toBeNull()
    expect(stored?.cleanup).toBe("removed")
    expect(stored?.calibrationInputCheck).toMatchObject({ status: "workspace_changed" })
    expect(
      await createLocalDockerExecutor({
        projectRoot: fixture.projectRoot,
        workspaceRoot: fixture.workspaceRoot,
        dockerExecutable: "/missing-goppi-docker",
      }).executeTaskWorldCalibration(fixture.request),
    ).toEqual({ kind: "unavailable", code: "WORKSPACE_SOURCE_INVALID", retryable: false })
  }, 45_000)

  it("refuses changed calibration bytes and linked hidden tests before reserving an attempt", async () => {
    const changed = await createCalibrationFixture("calibration-changed")
    await writeFile(join(changed.workspacePath, "README.md"), "tampered")
    expect(
      await createLocalDockerExecutor({
        projectRoot: changed.projectRoot,
        workspaceRoot: changed.workspaceRoot,
        dockerExecutable,
      }).executeTaskWorldCalibration(changed.request),
    ).toEqual({ kind: "unavailable", code: "WORKSPACE_SOURCE_INVALID", retryable: false })
    expect(await hasDockerAttemptState(changed.projectRoot, changed.request.attempt_id)).toBe(false)

    const linked = await createCalibrationFixture("calibration-linked")
    await rename(linked.testPath, `${linked.testPath}.original`)
    await symlink(`${linked.testPath}.original`, linked.testPath)
    expect(
      await createLocalDockerExecutor({
        projectRoot: linked.projectRoot,
        workspaceRoot: linked.workspaceRoot,
        dockerExecutable,
      }).executeTaskWorldCalibration(linked.request),
    ).toEqual({ kind: "unavailable", code: "TEST_SOURCE_INVALID", retryable: false })
    expect(await hasDockerAttemptState(linked.projectRoot, linked.request.attempt_id)).toBe(false)

    const exposed = await createCalibrationFixture("calibration-exposed")
    await chmod(join(exposed.workspaceRoot, exposed.request.attempt_id), 0o755)
    expect(
      await createLocalDockerExecutor({
        projectRoot: exposed.projectRoot,
        workspaceRoot: exposed.workspaceRoot,
        dockerExecutable,
      }).executeTaskWorldCalibration(exposed.request),
    ).toEqual({ kind: "unavailable", code: "TEST_SOURCE_INVALID", retryable: false })
    expect(await hasDockerAttemptState(exposed.projectRoot, exposed.request.attempt_id)).toBe(false)
  }, 30_000)

  it("refuses a falsified second mount before starting the verifier", async () => {
    const fixture = await createCalibrationFixture("calibration-mount-false")
    const realDocker = resolveDockerExecutable(dockerExecutable)
    if (realDocker === null) throw new Error("DOCKER_EXECUTABLE_MISSING")
    const wrapper = join(dirname(fixture.projectRoot), "docker-mount-wrapper.mjs")
    await writeFile(
      wrapper,
      [
        "#!/usr/bin/env node",
        "import {spawnSync} from 'node:child_process'",
        `const docker=${JSON.stringify(realDocker)}`,
        "const args=process.argv.slice(2)",
        "const result=spawnSync(docker,args,{encoding:'utf8',env:process.env})",
        "if(args[0]==='container'&&args[1]==='inspect'&&args[2]!=='--format'&&result.status===0){const value=JSON.parse(result.stdout);const test=value[0].Mounts.find((item)=>item.Destination==='/goppi/acceptance/test.mjs');test.RW=true;process.stdout.write(JSON.stringify(value))}else process.stdout.write(result.stdout??'')",
        "process.stderr.write(result.stderr??'')",
        "process.exit(result.status??125)",
      ].join("\n"),
      { mode: 0o700 },
    )
    await chmod(wrapper, 0o700)
    const observed = await createLocalDockerExecutor({
      projectRoot: fixture.projectRoot,
      workspaceRoot: fixture.workspaceRoot,
      dockerExecutable: wrapper,
    }).executeTaskWorldCalibration(fixture.request)
    expect(observed).toEqual({
      kind: "unavailable",
      code: "MOUNT_POLICY_MISMATCH",
      retryable: false,
    })
    const stored = await (await openDockerAttemptReader(fixture.projectRoot)).inspect(
      fixture.request.attempt_id,
    )
    expect(stored?.mountCheck).toBeNull()
    expect(stored?.startIntended).toBe(false)
    expect(stored?.receipt?.termination_reason).toBe("interrupted_before_start")
    expect(stored?.cleanup).toBe("removed")
    const { stdout: remaining } = await execFileAsync(dockerExecutable, [
      "ps",
      "-aq",
      "--filter",
      `label=dev.goppi.attempt=${fixture.request.attempt_id}`,
    ])
    expect(remaining.trim()).toBe("")
  }, 45_000)

  it("keeps an unrelated container when a Docker create response names its ID", async () => {
    const fixture = await createCalibrationFixture("calibration-wrong-id")
    const realDocker = resolveDockerExecutable(dockerExecutable)
    if (realDocker === null) throw new Error("DOCKER_EXECUTABLE_MISSING")
    const decoyName = `goppi-v4-decoy-${randomUUID()}`
    const { stdout: decoyOutput } = await execFileAsync(realDocker, [
      "create",
      "--name",
      decoyName,
      "--entrypoint",
      "/usr/local/bin/node",
      imageRepoDigest,
      "--version",
    ])
    const decoyId = decoyOutput.trim()
    try {
      const wrapper = join(dirname(fixture.projectRoot), "docker-wrong-id-wrapper.mjs")
      await writeFile(
        wrapper,
        [
          "#!/usr/bin/env node",
          "import {spawnSync} from 'node:child_process'",
          `const docker=${JSON.stringify(realDocker)}`,
          `const decoy=${JSON.stringify(decoyId)}`,
          "const args=process.argv.slice(2)",
          "if(args[0]==='create'){process.stdout.write(decoy+'\\n');process.exit(0)}",
          "const result=spawnSync(docker,args,{encoding:'utf8',env:process.env})",
          "process.stdout.write(result.stdout??'')",
          "process.stderr.write(result.stderr??'')",
          "process.exit(result.status??125)",
        ].join("\n"),
        { mode: 0o700 },
      )
      await chmod(wrapper, 0o700)
      // The answered ID is checked against the reserved name before its mounts are read.
      expect(
        await createLocalDockerExecutor({
          projectRoot: fixture.projectRoot,
          workspaceRoot: fixture.workspaceRoot,
          dockerExecutable: wrapper,
        }).executeTaskWorldCalibration(fixture.request),
      ).toEqual({ kind: "unavailable", code: "CONTAINER_IDENTITY_MISMATCH", retryable: false })
      const { stdout: inspected } = await execFileAsync(realDocker, [
        "container",
        "inspect",
        "--format",
        "{{.Id}}",
        decoyId,
      ])
      expect(inspected.trim()).toBe(decoyId)
    } finally {
      await execFileAsync(realDocker, ["container", "rm", "--force", decoyId])
    }
  }, 45_000)

  it("keeps a v4 prestart create failure readable without a mount checkpoint", async () => {
    const fixture = await createCalibrationFixture("calibration-create-fail")
    const realDocker = resolveDockerExecutable(dockerExecutable)
    if (realDocker === null) throw new Error("DOCKER_EXECUTABLE_MISSING")
    const wrapper = join(dirname(fixture.projectRoot), "docker-create-fail-wrapper.mjs")
    await writeFile(
      wrapper,
      [
        "#!/usr/bin/env node",
        "import {spawnSync} from 'node:child_process'",
        `const docker=${JSON.stringify(realDocker)}`,
        "const args=process.argv.slice(2)",
        "if(args[0]==='create'){process.stderr.write('synthetic create failure');process.exit(91)}",
        "const result=spawnSync(docker,args,{encoding:'utf8',env:process.env})",
        "process.stdout.write(result.stdout??'')",
        "process.stderr.write(result.stderr??'')",
        "process.exit(result.status??125)",
      ].join("\n"),
      { mode: 0o700 },
    )
    await chmod(wrapper, 0o700)
    const result = await createLocalDockerExecutor({
      projectRoot: fixture.projectRoot,
      workspaceRoot: fixture.workspaceRoot,
      dockerExecutable: wrapper,
    }).executeTaskWorldCalibration(fixture.request)
    expect(result.kind).toBe("observed")
    const stored = await (await openDockerAttemptReader(fixture.projectRoot)).inspect(
      fixture.request.attempt_id,
    )
    expect(stored).toMatchObject({
      mountCheck: null,
      startIntended: false,
      receipt: { termination_reason: "interrupted_before_start" },
    })
  }, 45_000)

  it("refuses a completed process when the mounted-input marker is missing", async () => {
    const fixture = await createCalibrationFixture("calibration-marker-lost")
    const realDocker = resolveDockerExecutable(dockerExecutable)
    if (realDocker === null) throw new Error("DOCKER_EXECUTABLE_MISSING")
    const wrapper = join(dirname(fixture.projectRoot), "docker-marker-wrapper.mjs")
    await writeFile(
      wrapper,
      [
        "#!/usr/bin/env node",
        "import {spawnSync} from 'node:child_process'",
        `const docker=${JSON.stringify(realDocker)}`,
        "const args=process.argv.slice(2)",
        // The event watcher streams until it is stopped, so it is passed through unbuffered.
        "if(args[0]==='events')process.exit(spawnSync(docker,args,{stdio:'inherit',env:process.env}).status??125)",
        "const result=spawnSync(docker,args,{encoding:'utf8',env:process.env})",
        "if(args[0]==='start'&&result.status===0){const output=result.stdout??'';const end=output.indexOf('\\n');process.stdout.write(end<0?output:output.slice(end+1))}else process.stdout.write(result.stdout??'')",
        "process.stderr.write(result.stderr??'')",
        "process.exit(result.status??125)",
      ].join("\n"),
      { mode: 0o700 },
    )
    await chmod(wrapper, 0o700)
    expect(
      await createLocalDockerExecutor({
        projectRoot: fixture.projectRoot,
        workspaceRoot: fixture.workspaceRoot,
        dockerExecutable: wrapper,
      }).executeTaskWorldCalibration(fixture.request),
    ).toEqual({ kind: "unavailable", code: "INPUT_BINDING_MISMATCH", retryable: false })
    const stored = await (await openDockerAttemptReader(fixture.projectRoot)).inspect(
      fixture.request.attempt_id,
    )
    expect(stored?.mountCheck).not.toBeNull()
    expect(stored?.receipt?.termination_reason).toBe("completed")
    expect(stored?.cleanup).toBe("removed")
    expect(stored?.calibrationInputCheck).toMatchObject({ status: "marker_missing" })
    expect(
      await createLocalDockerExecutor({
        projectRoot: fixture.projectRoot,
        workspaceRoot: fixture.workspaceRoot,
        dockerExecutable: "/missing-goppi-docker",
      }).executeTaskWorldCalibration(fixture.request),
    ).toEqual({ kind: "unavailable", code: "INPUT_BINDING_MISMATCH", retryable: false })
  }, 45_000)

  it("binds Goppi materialization, Docker attempt, and postrun delta in one call", async () => {
    const attemptId = "w".repeat(128)
    const fixture = await createFixture(attemptId)
    const source = join(dirname(fixture.projectRoot), "source")
    await mkdir(source)
    const git = (args: readonly string[]): string =>
      execFileSync("git", ["-C", source, ...args], { encoding: "utf8" }).trim()
    git(["init", "-q"])
    git(["config", "user.name", "Task World Test"])
    git(["config", "user.email", "task-world@example.invalid"])
    await writeFile(join(source, "README.md"), "before\n")
    git(["add", "README.md"])
    git(["commit", "-qm", "base"])
    await writeFile(join(source, "README.md"), "reference fix\n")
    git(["add", "README.md"])
    git(["commit", "-qm", "fix"])
    const draft = {
      schema: "goppi.task_world_draft_request.v1" as const,
      repository_path: source,
      fix_commit: git(["rev-parse", "HEAD"]),
      problem: "README describes the previous behavior",
      action: "edit README to reflect the behavior",
      expected: "README describes the corrected behavior",
    }
    await rm(join(fixture.workspaceRoot, attemptId), { recursive: true })

    const result = await runTaskWorldDockerFixture({
      draft,
      project_root: fixture.projectRoot,
      workspace_root: fixture.workspaceRoot,
      attempt_id: attemptId,
      image_repo_digest: imageRepoDigest,
      docker_executable: dockerExecutable,
      existing_path: "README.md",
      added_path: "new.txt",
      limits: fixture.request.limits,
    })

    expect(result.kind, JSON.stringify(result)).toBe("observed")
    if (result.kind !== "observed") return
    expect(result.result).toMatchObject({
      workspace_source: "goppi_materialized_this_call",
      agent_execution: "not_observed",
      test_execution: "not_observed",
      acceptance: "not_available",
      result_persistence: "not_sealed",
    })
    expect(result.result.delta.changes.map(({ path, operation }) => [path, operation])).toEqual([
      ["README.md", "modify"],
      ["new.txt", "add"],
    ])
    const stored = await (await openDockerAttemptReader(fixture.projectRoot)).inspect(attemptId)
    expect(stored?.reservation.schema).toBe("goppi.docker_attempt_reservation.v3")
    if (stored?.reservation.schema === "goppi.docker_attempt_reservation.v3") {
      expect(stored.reservation.request.workspace.materialize_receipt_digest).toBe(
        result.result.materialize_receipt_digest,
      )
      expect(stored.reservation.request.workspace.exposure_digest).toBe(
        result.result.exposure_digest,
      )
    }
    expect(stored?.receipt?.content_digest).toBe(result.result.process_receipt_digest)
    expect(stored?.mountCheck?.content_digest).toBe(result.result.mount_check_digest)
    expect(git(["status", "--porcelain=v1"])).toBe("")

    const stdout: string[] = []
    const stderr: string[] = []
    const context = {
      cwd: source,
      stdout: (text: string) => stdout.push(text),
      stderr: (text: string) => stderr.push(text),
    }
    const probeArgs = [
      "--fix",
      draft.fix_commit,
      "--problem",
      draft.problem,
      "--action",
      draft.action,
      "--expected",
      draft.expected,
      "--project",
      fixture.projectRoot,
      "--workspace-root",
      fixture.workspaceRoot,
      "--image",
      imageRepoDigest,
      "--existing",
      "README.md",
      "--added",
      "new.txt",
      "--attempt",
      "world-cli",
    ]
    expect(await runWorldProbeCli("check-docker", probeArgs, context)).toBe(0)
    expect(stderr).toEqual([])
    const cli = JSON.parse(stdout.join("")) as { kind: string; result: { agent_execution: string } }
    expect(cli).toMatchObject({ kind: "observed", result: { agent_execution: "not_observed" } })

    stdout.length = 0
    expect(
      await runWorldProbeCli(
        "show-attempt",
        ["--project", fixture.projectRoot, "--attempt", "world-cli"],
        context,
      ),
    ).toBe(0)
    expect(JSON.parse(stdout.join(""))).toMatchObject({
      schema: "goppi.world_attempt_inspection.v1",
      attempt_id: "world-cli",
      cleanup: "removed",
      agent_execution: "not_observed",
      result_persistence: "not_sealed",
    })

    stdout.length = 0
    expect(
      await runWorldProbeCli(
        "check-docker",
        [...probeArgs.slice(0, -1), "world-human", "--human"],
        context,
      ),
    ).toBe(0)
    expect(stdout.join("")).toContain('modify "README.md": sha256:')
    expect(stdout.join("")).toContain('add "new.txt": none → sha256:')
    expect(stdout.join("")).toContain("No agent or acceptance test ran")

    const observation = await inspectTaskWorldAttemptObservation(fixture.projectRoot, attemptId)
    expect(observation).toMatchObject({
      schema: "goppi.task_world_attempt_observation.v1",
      attempt_id: attemptId,
      request_digest: result.result.request_digest,
      fixture_result: { content_digest: result.result.content_digest, delta: result.result.delta },
      source_observation: "materialized_in_this_process_call",
      persistence: "immutable_local_artifact",
      producer_authenticity: "not_established",
    })
    expect(observation?.workspace_identity_after.dev).toBe(
      observation?.workspace_identity_before.dev,
    )
    expect(observation?.workspace_identity_after.ino).toBe(
      observation?.workspace_identity_before.ino,
    )
    if (observation === null) throw new TypeError("WORLD_OBSERVATION_MISSING")
    const observationStore = await createDockerAttemptStore(fixture.projectRoot)
    await expect(
      observationStore.persistTaskWorldObservation(attemptId, observation),
    ).resolves.toBeUndefined()
    const { content_digest: _currentDigest, ...currentPayload } = observation
    const conflicting = sealTaskWorldAttemptObservation({
      ...currentPayload,
      workspace_identity_after: {
        ...observation.workspace_identity_after,
        mode: observation.workspace_identity_after.mode + 1,
      },
    })
    await expect(
      observationStore.persistTaskWorldObservation(attemptId, conflicting),
    ).rejects.toMatchObject({ code: "IMMUTABLE_CONFLICT" })
    stdout.length = 0
    expect(
      await runWorldProbeCli(
        "show-observation",
        ["--project", fixture.projectRoot, "--attempt", attemptId],
        context,
      ),
    ).toBe(0)
    expect(JSON.parse(stdout.join(""))).toEqual(observation)

    await rm(source, { recursive: true })
    await rm(join(fixture.workspaceRoot, attemptId, "workspace"), { recursive: true })
    expect(await inspectTaskWorldAttemptObservation(fixture.projectRoot, attemptId)).toEqual(
      observation,
    )
    const stdin = new PassThrough()
    const stdoutMcp = new PassThrough()
    const frames: Record<string, unknown>[] = []
    stdoutMcp.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString("utf8").split("\n")) {
        if (line.length > 0) frames.push(JSON.parse(line) as Record<string, unknown>)
      }
    })
    const handle = serveStdio(
      () =>
        createGoppiMcpServer({
          projectRoot: fixture.projectRoot,
          allowExecution: false,
          shutdownSignal: new AbortController().signal,
          track: async (operation) => operation,
        }),
      { legacy: "reject", transport: new StdioServerTransport(stdin, stdoutMcp) },
    )
    try {
      stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "goppi_get_world_check",
            arguments: { attempt_id: attemptId },
            _meta: {
              "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          },
        })}\n`,
      )
      await untilFrame(frames, 1)
      const frame = frames.find((candidate) => candidate["id"] === 1)
      const resultMcp = frame?.["result"] as Record<string, unknown> | undefined
      expect(resultMcp?.["structuredContent"]).toMatchObject({
        operation: "world.check",
        status: "complete",
        subject: {
          schema: "goppi.world_check.v1",
          attempt_id: attemptId,
          attempt: { process_status: "succeeded" },
          observation: { state: "recorded", record: observation },
        },
      })
      const structured = resultMcp?.["structuredContent"] as Record<string, unknown> | undefined
      expect(String(structured?.["summary"]).length).toBeLessThanOrEqual(400)
      const limits = structured?.["limits"] as { codes?: string[] } | undefined
      expect(limits?.codes).toEqual(
        [
          "acceptance_not_established",
          "agent_execution_not_observed",
          "not_merge_approval",
          "producer_origin_not_established",
          "result_not_sealed",
          "source_provenance_unverified",
          "test_execution_not_observed",
        ].sort(),
      )
      const refs = structured?.["sealed_refs"] as Array<{ role: string }> | undefined
      expect(refs?.map((ref) => ref.role)).toEqual([
        "docker_request",
        "mount_check",
        "process_receipt",
        "world_observation",
      ])
      stdout.length = 0
      expect(
        await runWorldProbeCli(
          "show-check",
          ["--project", fixture.projectRoot, "--attempt", attemptId, "--json-envelope"],
          context,
        ),
      ).toBe(0)
      const text = (resultMcp?.["content"] as Array<{ text: string }> | undefined)?.[0]?.text
      expect(stdout.join("")).toBe(`${text}\n`)
    } finally {
      await handle.close()
    }
    const artifact = join(
      fixture.projectRoot,
      `.goppi/docker-attempts/${attemptId}/60-task-world-observation.json`,
    )
    const digest = (domain: string, payload: unknown): string =>
      calculateLengthPrefixedSha256([domain, canonicalJson(payload)])
    const { content_digest: _oldDeltaDigest, ...deltaPayload } = observation.fixture_result.delta
    const alteredDeltaPayload = {
      ...deltaPayload,
      changes: deltaPayload.changes.map((change) =>
        change.operation === "modify" && change.before !== undefined
          ? { ...change, before: { ...change.before, sha256: `sha256:${"0".repeat(64)}` } }
          : change,
      ),
    }
    const alteredDelta = {
      ...alteredDeltaPayload,
      content_digest: digest("goppi:task-world-delta:v1", alteredDeltaPayload),
    }
    const { content_digest: _oldResultDigest, ...resultPayload } = observation.fixture_result
    const alteredResultPayload = { ...resultPayload, delta: alteredDelta }
    const alteredResult = {
      ...alteredResultPayload,
      content_digest: digest("goppi:task-world-docker-fixture-result:v1", alteredResultPayload),
    }
    const { content_digest: _oldObservationDigest, ...observationPayload } = observation
    const resealed = sealTaskWorldAttemptObservation({
      ...observationPayload,
      fixture_result: alteredResult,
    })
    await writeFile(artifact, `${canonicalJson(resealed)}\n`)
    await expect(
      inspectTaskWorldAttemptObservation(fixture.projectRoot, attemptId),
    ).rejects.toThrow("TASK_WORLD_DELTA_BASE_BINDING_INVALID")
    stdout.length = 0
    stderr.length = 0
    expect(
      await runWorldProbeCli(
        "show-observation",
        ["--project", fixture.projectRoot, "--attempt", attemptId],
        context,
      ),
    ).toBe(3)
    expect(stdout).toEqual([])
    expect(JSON.parse(stderr.join(""))).toMatchObject({
      error: { code: "world_observation_read_failed", next_action: "preserve_evidence" },
    })
    await writeFile(artifact, Buffer.alloc(256 * 1024 + 1, 0x20))
    await expect(
      inspectTaskWorldAttemptObservation(fixture.projectRoot, attemptId),
    ).rejects.toMatchObject({ code: "ARTIFACT_TOO_LARGE" })
  }, 45_000)

  it("runs against an actual Goppi materialized base while masking its Git history", async () => {
    const fixture = await createFixture("world-materialized")
    const source = join(dirname(fixture.projectRoot), "source")
    await mkdir(source, { mode: 0o700 })
    const git = (args: readonly string[]): string =>
      execFileSync("git", ["-C", source, ...args], { encoding: "utf8" }).trim()
    git(["init", "-q"])
    git(["config", "user.name", "Task World Test"])
    git(["config", "user.email", "task-world@example.invalid"])
    await writeFile(join(source, "README.md"), "before")
    git(["add", "README.md"])
    git(["commit", "-qm", "base"])
    await writeFile(join(source, "README.md"), "reference fix")
    git(["add", "README.md"])
    git(["commit", "-qm", "fix"])
    const draft = {
      schema: "goppi.task_world_draft_request.v1",
      repository_path: source,
      fix_commit: git(["rev-parse", "HEAD"]),
      problem: "README describes the wrong behavior",
      action: "edit README to describe the behavior",
      expected: "README describes the corrected behavior",
    }
    const exposure = inspectTaskWorldExposure(draft)
    const workspace = fixture.request.workspace.canonical_path
    await rm(workspace, { recursive: true })
    const materialized = materializeTaskWorld({
      schema: "goppi.task_world_materialize_request.v1",
      draft,
      output_directory: workspace,
    })
    await chown(workspace, fixture.request.user.uid, fixture.request.user.gid)
    const stat = lstatSync(workspace, { bigint: true })
    const baseFiles = exposure.files.map(({ path, mode, sha256, size_bytes }) => ({
      path,
      mode,
      sha256,
      size_bytes,
    }))
    const request: TaskWorldDockerRequestV3 = {
      ...fixture.request,
      workspace: {
        ...fixture.request.workspace,
        identity: {
          dev: stat.dev.toString(),
          ino: stat.ino.toString(),
          uid: Number(stat.uid),
          gid: Number(stat.gid),
          mode: Number(stat.mode),
        },
        materialize_receipt_digest: materialized.content_digest,
        agent_draft_digest: materialized.agent_draft_digest,
        base_tree_oid: materialized.base_tree_oid,
        exposure_digest: exposure.content_digest,
        base_inventory_digest: taskWorldBaseInventoryDigest(baseFiles),
        base_files: baseFiles,
      },
    }
    const result = await createLocalDockerExecutor({
      projectRoot: fixture.projectRoot,
      workspaceRoot: fixture.workspaceRoot,
      dockerExecutable,
    }).executeTaskWorld(request)
    expect(result).toMatchObject({ kind: "observed", cleanup: "removed" })
    if (result.kind !== "observed") return
    expect(result.process).toMatchObject({ kind: "completed", exitCode: 0 })
    const delta = inspectTaskWorldDelta({
      schema: "goppi.task_world_delta_request.v1",
      draft,
      workspace_path: workspace,
    })
    expect(delta.changes.map(({ path, operation }) => [path, operation])).toEqual([
      ["README.md", "modify"],
      ["new.txt", "add"],
    ])
    expect(delta.exposure_digest).toBe(exposure.content_digest)
    expect(delta.producer_identity).toBe("not_established")
    expect(git(["status", "--porcelain=v1"])).toBe("")
  }, 45_000)

  it("observes a durable two-file edit under one mount-checked attempt", async () => {
    const fixture = await createFixture("world-two-file")
    const request = fixture.request
    const executor = createLocalDockerExecutor({
      projectRoot: fixture.projectRoot,
      workspaceRoot: fixture.workspaceRoot,
      dockerExecutable,
    })

    const observed = await executor.executeTaskWorld(request)
    if (observed.kind === "unavailable") throw new Error(JSON.stringify(observed))
    expect(observed).toMatchObject({ kind: "observed" })
    if (observed.kind !== "observed") return
    expect(observed.process).toMatchObject({ kind: "completed", exitCode: 0 })
    expect(observed.cleanup).toBe("removed")

    const after = scanTaskWorldWorkspace(request.workspace.canonical_path)
    expect(after.files.map((file) => file.path)).toEqual(["README.md", "new.txt"])
    expect(await readFile(join(request.workspace.canonical_path, "README.md"), "utf8")).toBe(
      "before after",
    )
    expect(await readFile(join(request.workspace.canonical_path, "new.txt"), "utf8")).toBe("new")
    expect(Number(lstatSync(request.workspace.canonical_path).mode & 0o777)).toBe(0o750)
    expect(await readFile(join(request.workspace.canonical_path, ".git", "config"), "utf8")).toBe(
      "private-host-only",
    )

    const reader = await openDockerAttemptReader(fixture.projectRoot)
    const stored = await reader.inspect(request.attempt_id)
    expect(stored?.reservation.schema).toBe("goppi.docker_attempt_reservation.v3")
    if (stored?.reservation.schema === "goppi.docker_attempt_reservation.v3") {
      expect(stored.reservation.request.workspace.source_provenance).toBe(
        "caller_supplied_unverified",
      )
    }
    expect(stored?.mountCheck).toMatchObject({
      source: request.workspace.canonical_path,
      target: "/work",
      rw: true,
      git_tmpfs: "ro,nosuid,nodev,size=1048576,mode=0555",
      user: dockerContainerUserText(request.user, requestDockerUserNamespace(request)),
    })
    expect(stored?.receipt?.content_digest).toBe(observed.receipt.content_digest)
    expect(stored?.cleanup).toBe("removed")

    const replay = await executor.executeTaskWorld(request)
    expect(replay).toMatchObject({ kind: "recorded", cleanup: "removed" })
    expect(await executor.recoverTaskWorld(request.attempt_id)).toMatchObject({
      kind: "recorded",
      cleanup: "removed",
    })
    const { stdout } = await execFileAsync(dockerExecutable, [
      "ps",
      "-aq",
      "--filter",
      `label=dev.goppi.attempt=${request.attempt_id}`,
    ])
    expect(stdout.trim()).toBe("")
    await unlink(
      join(
        fixture.projectRoot,
        ".goppi/docker-attempts",
        request.attempt_id,
        "15-mount-checked.json",
      ),
    )
    await expect(reader.inspect(request.attempt_id)).rejects.toThrow("DOCKER_MOUNT_CHECK_REQUIRED")
  }, 45_000)

  it("rejects a replaced workspace inode before reserving a Docker attempt", async () => {
    const fixture = await createFixture("world-replaced")
    const source = fixture.request.workspace.canonical_path
    await rename(source, `${source}-old`)
    await mkdir(source, { mode: 0o700 })
    await mkdir(join(source, ".git"), { mode: 0o700 })
    await writeFile(join(source, "README.md"), "before")

    const executor = createLocalDockerExecutor({
      projectRoot: fixture.projectRoot,
      workspaceRoot: fixture.workspaceRoot,
      dockerExecutable,
    })
    expect(await executor.executeTaskWorld(fixture.request)).toEqual({
      kind: "unavailable",
      code: "WORKSPACE_SOURCE_INVALID",
      retryable: false,
    })
    expect(await hasDockerAttemptState(fixture.projectRoot, fixture.request.attempt_id)).toBe(false)
  })

  it("refuses a linked host Git directory before reserving the attempt", async () => {
    const fixture = await createFixture("world-hidden-git")
    const git = join(fixture.request.workspace.canonical_path, ".git")
    await rm(git, { recursive: true })
    await symlink(fixture.workspaceRoot, git)
    const executor = createLocalDockerExecutor({
      projectRoot: fixture.projectRoot,
      workspaceRoot: fixture.workspaceRoot,
      dockerExecutable,
    })
    expect(await executor.executeTaskWorld(fixture.request)).toEqual({
      kind: "unavailable",
      code: "WORKSPACE_SOURCE_INVALID",
      retryable: false,
    })
    expect(await hasDockerAttemptState(fixture.projectRoot, fixture.request.attempt_id)).toBe(false)
  })

  it("keeps a Docker inspect outage retryable and does not start the candidate", async () => {
    const fixture = await createFixture("world-inspect-outage")
    const realDocker = resolveDockerExecutable(dockerExecutable)
    expect(realDocker).not.toBeNull()
    if (realDocker === null) return
    const marker = join(fixture.workspaceRoot, "inspect-failed")
    const wrapper = join(fixture.workspaceRoot, "docker-wrapper.mjs")
    await writeFile(
      wrapper,
      [
        "#!/usr/bin/env node",
        'import { existsSync, writeFileSync } from "node:fs"',
        'import { spawnSync } from "node:child_process"',
        "const args = process.argv.slice(2)",
        `const marker = ${JSON.stringify(marker)}`,
        'if (args[0] === "container" && args[1] === "inspect" && !existsSync(marker)) {',
        '  writeFileSync(marker, "failed")',
        '  process.stderr.write("temporary daemon inspect failure\\n")',
        "  process.exit(1)",
        "}",
        `const result = spawnSync(${JSON.stringify(realDocker)}, args, { stdio: "inherit" })`,
        "process.exit(result.status ?? 1)",
      ].join("\n"),
    )
    await chmod(wrapper, 0o700)
    const executor = createLocalDockerExecutor({
      projectRoot: fixture.projectRoot,
      workspaceRoot: fixture.workspaceRoot,
      dockerExecutable: wrapper,
    })
    expect(await executor.executeTaskWorld(fixture.request)).toEqual({
      kind: "unavailable",
      code: "DOCKER_UNAVAILABLE",
      retryable: true,
    })
    const stored = await (await openDockerAttemptReader(fixture.projectRoot)).inspect(
      fixture.request.attempt_id,
    )
    expect(stored?.startIntended).toBe(false)
    expect(stored?.mountCheck).toBeNull()
    expect(stored?.receipt?.termination_reason).toBe("interrupted_before_start")
    expect(stored?.cleanup).toBe("removed")
    expect(await executor.executeTaskWorld(fixture.request)).toMatchObject({
      kind: "recorded",
      cleanup: "removed",
      receipt: { termination_reason: "interrupted_before_start" },
    })
    expect(await executor.recoverTaskWorld(fixture.request.attempt_id)).toMatchObject({
      kind: "recorded",
      cleanup: "removed",
    })
    const { stdout } = await execFileAsync(dockerExecutable, [
      "ps",
      "-aq",
      "--filter",
      `label=dev.goppi.attempt=${fixture.request.attempt_id}`,
    ])
    expect(stdout.trim()).toBe("")
  }, 45_000)
})

async function createFixture(attemptId: string): Promise<
  Readonly<{
    projectRoot: string
    workspaceRoot: string
    request: TaskWorldDockerRequestV3
  }>
> {
  const root = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-task-world-docker-"))
  roots.add(root)
  const projectRoot = join(root, "project")
  const workspaceRoot = join(root, "managed-workspaces")
  const workspace = join(workspaceRoot, attemptId, "workspace")
  await mkdir(projectRoot, { mode: 0o700 })
  await mkdir(workspace, { recursive: true, mode: 0o700 })
  if (process.getuid === undefined || process.getgid === undefined) {
    throw new Error("TASK_WORLD_DOCKER_TEST_REQUIRES_POSIX_UID")
  }
  const user = { uid: process.getuid(), gid: process.getgid() }
  await chown(workspace, user.uid, user.gid)
  await mkdir(join(workspace, ".git"), { mode: 0o700 })
  await writeFile(join(workspace, ".git", "config"), "private-host-only")
  await writeFile(join(workspace, "README.md"), "before", { mode: 0o644 })
  const files = scanTaskWorldWorkspace(workspace).files
  const stat = lstatSync(workspace, { bigint: true })
  const digest = (value: string): string =>
    `sha256:${createHash("sha256").update(value).digest("hex")}`
  return {
    projectRoot,
    workspaceRoot,
    request: {
      schema: "goppi.docker_process_request.v3",
      operation: "task_world_fixture",
      attempt_id: attemptId,
      image_repo_digest: imageRepoDigest,
      executable: "/usr/local/bin/node",
      argv: [
        "-e",
        "const fs=require('node:fs');if(fs.existsSync('/work/.git/config'))process.exit(61);try{fs.writeFileSync('/work/.git/hijack','x');process.exit(62)}catch(e){if(e.code!=='EROFS'&&e.code!=='EACCES')throw e}fs.appendFileSync('/work/README.md',' after');fs.writeFileSync('/work/new.txt','new');fs.chmodSync('/work',0o750)",
      ],
      working_directory: "/work",
      stdin: { content: "", max_bytes: 1 },
      environment: {},
      network: "none",
      limits: {
        workload_timeout_ms: 10_000,
        docker_cli_timeout_ms: REAL_DOCKER_LIMITS.boundCliTimeoutMs,
        output_bytes: 64 * 1_024,
        memory_bytes: 128 * 1_024 * 1_024,
        cpu_count: 1,
        pids: 64,
        tmpfs_bytes: 16 * 1_024 * 1_024,
      },
      profile: "deterministic_two_file.v1",
      user,
      ...dockerUserNamespaceField(await testDockerUserNamespace()),
      workspace: {
        source_kind: "candidate_workspace",
        source_provenance: "caller_supplied_unverified",
        source_leaf_relative: `${attemptId}/workspace`,
        canonical_path: workspace,
        identity: {
          dev: stat.dev.toString(),
          ino: stat.ino.toString(),
          uid: Number(stat.uid),
          gid: Number(stat.gid),
          mode: Number(stat.mode),
        },
        materialize_receipt_digest: digest("materialized"),
        agent_draft_digest: digest("draft"),
        base_tree_oid: "a".repeat(40),
        exposure_digest: digest("exposure"),
        base_inventory_digest: taskWorldBaseInventoryDigest(files),
        base_files: files,
        target: "/work",
        mode: "readwrite",
      },
    },
  }
}

async function createCalibrationFixture(attemptId: string): Promise<
  Readonly<{
    projectRoot: string
    workspaceRoot: string
    workspacePath: string
    testPath: string
    testSource: string
    request: TaskWorldDockerRequestV4
  }>
> {
  const root = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-task-world-calibration-"))
  roots.add(root)
  const projectRoot = join(root, "project")
  const workspaceRoot = join(root, "calibration")
  const workspacePath = join(workspaceRoot, attemptId, "workspace")
  const testDirectory = join(workspaceRoot, attemptId, "test")
  const testPath = join(testDirectory, "test.mjs")
  await mkdir(projectRoot, { mode: 0o700 })
  await mkdir(workspacePath, { recursive: true, mode: 0o755 })
  await mkdir(join(workspacePath, ".git"), { mode: 0o700 })
  await writeFile(join(workspacePath, ".git", "config"), "private-host-only")
  await writeFile(join(workspacePath, "README.md"), "before", { mode: 0o644 })
  await mkdir(testDirectory, { mode: 0o700 })
  await chmod(join(workspaceRoot, attemptId), 0o700)
  const testSource = [
    "import {readFileSync,writeFileSync,appendFileSync,existsSync} from 'node:fs'",
    "const source=readFileSync('/work/README.md','utf8')",
    "const test_visible=readFileSync('/goppi/acceptance/test.mjs','utf8').includes('test_visible')",
    "const git_hidden=!existsSync('/work/.git/config')",
    "let workspace_write='unexpected';try{writeFileSync('/work/new.txt','x')}catch(e){if(e.code==='EROFS'||e.code==='EACCES')workspace_write='blocked';else throw e}",
    "let test_write='unexpected';try{appendFileSync('/goppi/acceptance/test.mjs','x')}catch(e){if(e.code==='EROFS'||e.code==='EACCES')test_write='blocked';else throw e}",
    "process.stdout.write(JSON.stringify({source,test_visible,git_hidden,workspace_write,test_write}))",
  ].join("\n")
  await writeFile(testPath, testSource, { mode: 0o444 })
  await chmod(testPath, 0o444)
  const workspaceStats = lstatSync(workspacePath, { bigint: true })
  const testStats = lstatSync(testPath, { bigint: true })
  const identity = (stats: typeof workspaceStats) => ({
    dev: stats.dev.toString(),
    ino: stats.ino.toString(),
    uid: Number(stats.uid),
    gid: Number(stats.gid),
    mode: Number(stats.mode),
  })
  const files = scanTaskWorldWorkspace(workspacePath).files
  const digest = (value: string) => `sha256:${createHash("sha256").update(value).digest("hex")}`
  const inventoryDigest = taskWorldBaseInventoryDigest(files)
  const testSha = digest(testSource)
  return {
    projectRoot,
    workspaceRoot,
    workspacePath,
    testPath,
    testSource,
    request: {
      schema: "goppi.docker_process_request.v4",
      operation: "task_world_acceptance_calibration",
      attempt_id: attemptId,
      image_repo_digest: imageRepoDigest,
      executable: "/usr/local/bin/node",
      argv: [
        "--input-type=module",
        "-e",
        taskWorldCalibrationLoaderSource(inventoryDigest, testSha),
      ],
      working_directory: "/work",
      stdin: { content: "", max_bytes: 1 },
      environment: {},
      network: "none",
      limits: {
        workload_timeout_ms: 10_000,
        docker_cli_timeout_ms: REAL_DOCKER_LIMITS.boundCliTimeoutMs,
        output_bytes: 64 * 1_024,
        memory_bytes: 128 * 1_024 * 1_024,
        cpu_count: 1,
        pids: 64,
        tmpfs_bytes: 16 * 1_024 * 1_024,
      },
      profile: "node_esm_json_verdict.v1",
      user: { uid: 65532, gid: 65532 },
      workspace: {
        source_kind: "evaluator_calibration_workspace",
        source_provenance: "caller_supplied_locally_checked",
        source_leaf_relative: `${attemptId}/workspace`,
        canonical_path: workspacePath,
        identity: identity(workspaceStats),
        task_id: `task-${"a".repeat(32)}`,
        test_id: `test-${"b".repeat(32)}`,
        control_id: "base",
        inventory_digest: inventoryDigest,
        files,
        target: "/work",
        mode: "readonly",
      },
      test: {
        source_kind: "caller_declared_private_test",
        source_leaf_relative: `${attemptId}/test/test.mjs`,
        canonical_path: testPath,
        identity: identity(testStats),
        size_bytes: Buffer.byteLength(testSource),
        sha256: testSha,
        declared_candidate_digest: digest("candidate"),
        declared_seal_digest: digest("seal"),
        binding_provenance: "caller_supplied_unverified",
        target: "/goppi/acceptance/test.mjs",
        mode: "readonly",
      },
    },
  }
}

async function untilFrame(frames: readonly Record<string, unknown>[], id: number): Promise<void> {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    if (frames.some((frame) => frame["id"] === id)) return
    await new Promise<void>((resolveTurn) => setTimeout(resolveTurn, 1))
  }
  throw new Error("MCP_WORLD_OBSERVATION_TIMEOUT")
}
