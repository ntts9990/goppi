import { type ChildProcess, execFile, fork } from "node:child_process"
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"

import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../src/content-addressing/length-prefixed-sha256.js"
import * as immutableArtifacts from "../../src/project/immutable-artifacts.js"
import {
  DOCKER_CREATE_UNRESOLVED_DETAIL,
  type DockerProcessRequestV1,
  type DockerRecoveryResult,
} from "../../src/runtime/docker-contracts.js"
import { createLocalDockerExecutor } from "../../src/runtime/docker-executor.js"
import { PROCESS_HOST, PROCESS_PID_NAMESPACE_IDENTITY } from "../../src/runtime/docker-store.js"
import { outputBytes } from "../runtime/captured-output.js"
import {
  rebindDockerCreateRecordsFixture,
  rebindDockerOwnerScopeFixture,
} from "../runtime/docker-owner-scope-fixture.js"
import { recordStartHolds } from "./docker-start-holds.js"
import { REAL_DOCKER_LIMITS } from "./real-docker-limits.js"

const execFileAsync = promisify(execFile)
const dockerExecutable = environment("GOPPI_DOCKER_EXECUTABLE") ?? "docker"
const imageRepoDigest =
  environment("GOPPI_DOCKER_IMAGE") ??
  "node:24-bookworm-slim@sha256:ba849c60be29959425b8734d57b8b4b7d56f98edd9504c9af091d5281095a71e"
const dockerTestsRequested = environment("GOPPI_DOCKER_TESTS") === "1"
const describeDocker = dockerTestsRequested ? describe : describe.skip
const roots = new Set<string>()
const attempts = new Set<string>()
let expectedImage: Readonly<{ Id: string; Os: string; Architecture: string }>

describeDocker("local Docker backend (real daemon)", () => {
  recordStartHolds()
  beforeAll(async () => {
    await docker(["info", "--format", "{{.ServerVersion}}"])
    expectedImage = JSON.parse(
      await docker(["image", "inspect", imageRepoDigest, "--format", "{{json .}}"]),
    ) as typeof expectedImage
  })

  // Listing and removing an owned container can each use the 15-second Docker CLI limit.
  afterEach(async () => {
    for (const attemptId of attempts) {
      const ids = await docker([
        "ps",
        "-aq",
        "--filter",
        `label=dev.goppi.attempt=${attemptId}`,
      ]).catch(() => "")
      for (const id of ids.split("\n").filter(Boolean)) {
        await docker(["rm", "-f", id]).catch(() => undefined)
      }
    }
    attempts.clear()
    for (const root of roots) await rm(root, { recursive: true, force: true })
    roots.clear()
  }, 45_000)

  it("runs a constrained non-root Linux process and keeps private values out of durable evidence", async () => {
    const root = await projectRoot()
    const attemptId = attempt("conformance")
    const stdinCanary = `stdin-canary-${attemptId}`
    const environmentCanary = `env-canary-${attemptId}`
    const outputCanary = `output-canary-${attemptId}`
    const request = processRequest(attemptId, {
      argv: [
        "-e",
        [
          "const fs=require('node:fs')",
          "const input=fs.readFileSync(0,'utf8')",
          "fs.writeFileSync('/tmp/probe','scratch-ok')",
          "setTimeout(()=>{",
          `process.stdout.write(JSON.stringify({platform:process.platform,uid:process.getuid(),input,env:process.env.TEST_SECRET,scratch:fs.readFileSync('/tmp/probe','utf8'),canary:${JSON.stringify(outputCanary)}}))`,
          "process.stderr.write('separate-stderr')",
          "},1200)",
        ].join(";"),
        `marker-${attemptId}`,
      ],
      stdin: { content: stdinCanary, max_bytes: 4_096 },
      environment: { TEST_SECRET: environmentCanary },
    })
    const executor = createLocalDockerExecutor({ projectRoot: root, dockerExecutable })

    const execution = executor.execute(request)
    const containerId = await waitForOwnedContainer(attemptId)
    const inspected = await inspectContainer(containerId)

    expect(inspected.Config.User).not.toMatch(/^(?:0|root)?$/)
    expect(inspected.Config.OpenStdin).toBe(true)
    expect(inspected.HostConfig.ReadonlyRootfs).toBe(true)
    expect(inspected.HostConfig.Privileged).toBe(false)
    expect(inspected.HostConfig.NetworkMode).toBe("none")
    expect(inspected.HostConfig.CapDrop).toContain("ALL")
    expect(inspected.HostConfig.SecurityOpt).toContain("no-new-privileges")
    expect(inspected.HostConfig.Binds ?? []).toEqual([])
    expect(inspected.HostConfig.Devices ?? []).toEqual([])
    expect(inspected.Mounts ?? []).toEqual([])
    expect(inspected.HostConfig.PortBindings ?? {}).toEqual({})
    expect(inspected.HostConfig.PidsLimit).toBe(64)
    expect(inspected.HostConfig.Memory).toBe(128 * 1_024 * 1_024)
    expect(cpuCount(inspected.HostConfig)).toBe(1)
    expect(inspected.HostConfig.Tmpfs["/tmp"]).toContain("size=16777216")

    const observation = await execution
    expect(observation.kind).toBe("observed")
    if (observation.kind !== "observed") return
    expect(observation.process).toMatchObject({ kind: "completed", exitCode: 0 })
    if (observation.process.kind !== "completed") return
    expect(observation.output.stderr.exactText()).toBe("separate-stderr")
    const output = observation.output.stdout.json() as Readonly<{
      platform: string
      uid: number
      input: string
      env: string
      scratch: string
      canary: string
    }>
    expect(output.uid).toBeTypeOf("number")
    expect(output.uid).not.toBe(0)
    expect(output).toEqual({
      platform: "linux",
      uid: output.uid,
      input: stdinCanary,
      env: environmentCanary,
      scratch: "scratch-ok",
      canary: outputCanary,
    })
    expect(observation.receipt).toMatchObject({
      termination_reason: "completed",
      exit_code: 0,
      output_available: true,
      image_repo_digest: imageRepoDigest,
      image_id: expectedImage.Id,
      platform: expectedImage.Os,
      architecture: expectedImage.Architecture,
    })
    expect(observation.receipt.stdout_digest).toMatch(/^sha256:[a-f0-9]{64}$/)
    expect(observation.receipt.stderr_digest).toMatch(/^sha256:[a-f0-9]{64}$/)
    expect(observation.cleanup).toBe("removed")

    const durable = await readTree(root)
    expect(durable).not.toContain(stdinCanary)
    expect(durable).not.toContain(environmentCanary)
    expect(durable).not.toContain(outputCanary)
  }, 30_000)

  it("records a nonzero workload exit as an observed completion", async () => {
    const root = await projectRoot()
    const request = processRequest(attempt("nonzero"), {
      argv: ["-e", "process.stderr.write('task-failed');process.exit(23)"],
    })

    const result = await createLocalDockerExecutor({ projectRoot: root, dockerExecutable }).execute(
      request,
    )

    expect(result.kind).toBe("observed")
    if (result.kind !== "observed") return
    expect(result.process).toEqual({ kind: "completed", exitCode: 23 })
    expect(outputBytes(result.output)).toEqual({
      stdout: Buffer.alloc(0),
      stderr: Buffer.from("task-failed"),
    })
    expect(result.receipt.termination_reason).toBe("completed")
    expect(result.receipt.exit_code).toBe(23)
  }, 30_000)

  it("never records a real cgroup memory kill as a task exit", async () => {
    const root = await projectRoot()
    const attemptId = attempt("oom")
    const result = await createLocalDockerExecutor({
      projectRoot: root,
      dockerExecutable,
    }).execute(
      processRequest(attemptId, {
        argv: [
          "-e",
          "const held=[];for(;;){const chunk=Buffer.allocUnsafe(8*1024*1024);chunk.fill(1);held.push(chunk)}",
        ],
        limits: { ...defaultLimits(), workload_timeout_ms: 8_000 },
      }),
    )

    expect(result.kind).toBe("observed")
    if (result.kind !== "observed") return
    expect(result.process).toMatchObject({ kind: "completed", exitCode: 137 })
    // Docker reports the kill only from containerd's separate OOM event, which can come after the
    // exit or not at all (moby daemon/monitor.go), and drops a report for a removed container. So
    // an oom event in Docker's log came before the removal, which waits for it: the receipt names
    // the kill `oom` exactly when Docker reported it, and its cause unknown otherwise.
    const reported =
      (await docker([
        "events",
        "--since",
        result.receipt.observed_started_at ?? "",
        "--until",
        new Date(Date.now() + 1_000).toISOString(),
        "--filter",
        `container=${result.receipt.container_id ?? ""}`,
        "--filter",
        "event=oom",
        "--format",
        "{{json .}}",
      ])) !== ""
    // CI logs show which way the runner's Docker went.
    console.error(
      `cgroup memory kill: Docker oom event ${reported ? "logged" : "absent"}, recorded as ${result.receipt.termination_reason}`,
    )
    expect(result.receipt.termination_reason).toBe(reported ? "oom" : "killed_cause_unknown")
    expect(result.receipt.oom_killed).toBe(reported)
    expect(result.cleanup).toBe("removed")
    await expectNoOwnedContainer(attemptId)
  }, 30_000)

  it("classifies a missing in-container executable as a start failure", async () => {
    const root = await projectRoot()
    const attemptId = attempt("start-failure")
    const result = await createLocalDockerExecutor({
      projectRoot: root,
      dockerExecutable,
    }).execute(
      processRequest(attemptId, {
        executable: "/definitely/missing/goppi-command",
        argv: [],
      }),
    )

    expect(result.kind).toBe("observed")
    if (result.kind !== "observed") return
    expect(result.process).toEqual({ kind: "spawn_error", code: "CONTAINER_START_FAILED" })
    expect(outputBytes(result.output)).toEqual({ stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) })
    expect(result.receipt.termination_reason).toBe("start_failed")
    expect(result.receipt.exit_code).not.toBe(0)
    expect(result.receipt.oom_killed).toBe(false)
    expect(result.receipt.output_available).toBe(false)
    expect(result.receipt.stdout_digest).toBeNull()
    expect(result.receipt.stderr_digest).toBeNull()
    expect(result.cleanup).toBe("removed")
    await expectNoOwnedContainer(attemptId)
  }, 30_000)

  it("adopts the owned container when the Docker create client reports failure", async () => {
    const root = await projectRoot()
    const workerFiles = await projectRoot()
    const attemptId = attempt("create-client-failure")
    const failingDocker = join(workerFiles, "fail-after-create.mjs")
    await writeFile(failingDocker, failAfterCreateScript(dockerExecutable), { mode: 0o700 })
    await chmod(failingDocker, 0o700)

    const result = await createLocalDockerExecutor({
      projectRoot: root,
      dockerExecutable: failingDocker,
    }).execute(processRequest(attemptId))

    // The create did reach the daemon: the exact reserved, unstarted container is adopted and
    // started once instead of being sealed as a transport failure.
    expect(result.kind).toBe("observed")
    if (result.kind !== "observed") return
    expect(result.process).toMatchObject({ kind: "completed", exitCode: 0 })
    expect(result.receipt.termination_reason).toBe("completed")
    expect(result.receipt.output_available).toBe(true)
    expect(result.cleanup).toBe("removed")
    await expectNoOwnedContainer(attemptId)
  }, 30_000)

  it("keeps a create that fails before a container exists unresolved, without a receipt", async () => {
    const root = await projectRoot()
    const workerFiles = await projectRoot()
    const attemptId = attempt("create-no-container")
    const failingDocker = join(workerFiles, "fail-create-without-container.mjs")
    await writeFile(failingDocker, failCreateWithoutContainerScript(dockerExecutable), {
      mode: 0o700,
    })
    await chmod(failingDocker, 0o700)
    const executor = createLocalDockerExecutor({
      projectRoot: root,
      dockerExecutable: failingDocker,
    })
    const request = processRequest(attemptId)

    // The daemon may still accept a create the CLI reported as failed, so no absent-container
    // receipt is sealed and the same attempt is never created again.
    expect(await executor.execute(request)).toEqual({
      kind: "unavailable",
      code: "DOCKER_UNAVAILABLE",
      retryable: true,
      detail: DOCKER_CREATE_UNRESOLVED_DETAIL,
    })
    await expectNoOwnedContainer(attemptId)
    await expect(
      readFile(join(root, ".goppi", "docker-attempts", attemptId, "receipt.json")),
    ).rejects.toMatchObject({ code: "ENOENT" })
    expect(await executor.execute(request)).toEqual({
      kind: "unavailable",
      code: "ATTEMPT_IN_PROGRESS",
      retryable: true,
    })
    expect(await executor.recover(attemptId)).toEqual({
      kind: "unavailable",
      code: "OWNER_ALIVE",
      retryable: true,
    })
  }, 30_000)

  it("accepts multiline argv and treats the output byte limit as inclusive", async () => {
    const root = await projectRoot()
    const exactAttempt = attempt("exact-output")
    const multilineScript = [
      "const chunks = ['x'.repeat(512), 'y'.repeat(512)]",
      "for (const chunk of chunks) process.stdout.write(chunk)",
    ].join("\n")
    const exact = await createLocalDockerExecutor({
      projectRoot: root,
      dockerExecutable,
    }).execute(
      processRequest(exactAttempt, {
        argv: ["-e", multilineScript],
        limits: { ...defaultLimits(), output_bytes: 1_024 },
      }),
    )

    expect(exact.kind).toBe("observed")
    if (exact.kind !== "observed") return
    expect(exact.process).toMatchObject({ kind: "completed", exitCode: 0 })
    expect(exact.output.stdout.byteLength + exact.output.stderr.byteLength).toBe(1_024)

    const overflowAttempt = attempt("overflow-output")
    const overflow = await createLocalDockerExecutor({
      projectRoot: root,
      dockerExecutable,
    }).execute(
      processRequest(overflowAttempt, {
        argv: ["-e", "process.stdout.write('z'.repeat(1025))"],
        limits: { ...defaultLimits(), output_bytes: 1_024 },
      }),
    )
    expect(overflow.kind).toBe("observed")
    if (overflow.kind !== "observed") return
    expect(overflow.process.kind).toBe("output_limit")
    expect(overflow.receipt.termination_reason).toBe("output_limit")
    expect(overflow.cleanup).toBe("removed")
    await expectNoOwnedContainer(overflowAttempt)
  }, 30_000)

  it("preserves terminal output and replays one receipt with a large accepted argv", async () => {
    const root = await projectRoot()
    const workerFiles = await projectRoot()
    const attemptId = attempt("large-argv")
    const startCountPath = join(workerFiles, "start-count")
    const countingDocker = join(workerFiles, "count-start.mjs")
    await writeFile(countingDocker, countStartScript(dockerExecutable, startCountPath), {
      mode: 0o700,
    })
    await chmod(countingDocker, 0o700)
    const marker = `large-argv-marker-${attemptId}`
    const request = processRequest(attemptId, {
      operation: "verifier",
      argv: [
        "-e",
        `process.stdout.write(${JSON.stringify(marker)})`,
        ...Array.from({ length: 8 }, () => "\u0001".repeat(24_000)),
      ],
      limits: { ...defaultLimits(), docker_cli_timeout_ms: REAL_DOCKER_LIMITS.unboundCliTimeoutMs },
    })
    const executor = createLocalDockerExecutor({
      projectRoot: root,
      dockerExecutable: countingDocker,
    })

    const original = await executor.execute(request)
    expect(
      original.kind,
      JSON.stringify(original.kind === "observed" ? original.receipt : original),
    ).toBe("observed")
    if (original.kind !== "observed") return
    expect(original.process).toEqual({ kind: "completed", exitCode: 0 })
    expect(outputBytes(original.output)).toEqual({
      stdout: Buffer.from(marker),
      stderr: Buffer.alloc(0),
    })
    expect(original.receipt).toMatchObject({
      termination_reason: "completed",
      output_available: true,
    })
    expect(original.cleanup).toBe("removed")

    const replay = await executor.execute(request)
    expect(replay.kind).toBe("recorded")
    if (replay.kind !== "recorded") return
    expect(replay.receipt.content_digest).toBe(original.receipt.content_digest)
    const recovery = await executor.recover(attemptId)
    expect(recovery.kind).toBe("recorded")
    if (recovery.kind !== "recorded") return
    expect(recovery.receipt.content_digest).toBe(original.receipt.content_digest)
    expect(await readFile(startCountPath, "utf8")).toBe("start\n")
    await expectNoOwnedContainer(attemptId)
  }, 45_000)

  it.each([
    { label: "malformed", projected: "not-json" },
    { label: "missing identity", projected: JSON.stringify({ running: false }) },
  ])(
    "does not accept a $label terminal inspection as success",
    async ({ projected }) => {
      const root = await projectRoot()
      const workerFiles = await projectRoot()
      const attemptId = attempt("invalid-terminal-inspect")
      const marker = `invalid-inspect-marker-${attemptId}`
      const wrapper = join(workerFiles, "invalid-inspect.mjs")
      const attached = join(workerFiles, "attached")
      await writeFile(wrapper, invalidInspectScript(dockerExecutable, projected, attached), {
        mode: 0o700,
      })
      await chmod(wrapper, 0o700)

      const result = await createLocalDockerExecutor({
        projectRoot: root,
        dockerExecutable: wrapper,
      }).execute(
        processRequest(attemptId, {
          argv: ["-e", `process.stdout.write(${JSON.stringify(marker)})`],
        }),
      )

      expect(result).toEqual({
        kind: "unavailable",
        code: "DOCKER_UNAVAILABLE",
        retryable: true,
        detail: "WORKLOAD_END_UNCONFIRMED",
      })
      // `docker rm` removed the resource, but the wrapper withholds the required post-rm missing
      // inspection. The executor therefore leaves the journal unconcluded rather than inventing
      // terminal or cleanup evidence.
      const entries = await readdir(join(root, ".goppi", "docker-attempts", attemptId))
      for (const artifact of [
        "30-terminal-observed.json",
        "40-receipt-persisted.json",
        "50-container-cleaned.json",
        "receipt.json",
      ])
        expect(entries).not.toContain(artifact)
      await expectNoOwnedContainer(attemptId)
    },
    30_000,
  )

  it("isolates the same attempt identity in independent project roots", async () => {
    const [rootA, rootB] = await Promise.all([projectRoot(), projectRoot()])
    const attemptId = attempt("project-scope")
    const request = processRequest(attemptId, {
      argv: ["-e", "setTimeout(()=>process.stdout.write('independent'),300)"],
      // This checks project scoping while two containers compete for one daemon.
      limits: {
        ...defaultLimits(),
        workload_timeout_ms: 20_000,
        docker_cli_timeout_ms: REAL_DOCKER_LIMITS.unboundCliTimeoutMs,
      },
    })

    const [resultA, resultB] = await Promise.all([
      createLocalDockerExecutor({ projectRoot: rootA, dockerExecutable }).execute(request),
      createLocalDockerExecutor({ projectRoot: rootB, dockerExecutable }).execute(request),
    ])

    expect(resultA.kind).toBe("observed")
    expect(resultB.kind).toBe("observed")
    if (resultA.kind !== "observed" || resultB.kind !== "observed") return
    expect(resultA.process).toMatchObject({ kind: "completed", exitCode: 0 })
    expect(resultB.process).toMatchObject({ kind: "completed", exitCode: 0 })
    expect(resultA.receipt.container_id).not.toBe(resultB.receipt.container_id)
  }, 60_000)

  it.each([
    {
      label: "wall timeout",
      expectedProcess: "timeout",
      expectedReason: "timeout",
      alter: (request: DockerProcessRequestV1) => request,
      script: "setInterval(()=>{},1000)",
    },
    {
      label: "output limit",
      expectedProcess: "output_limit",
      expectedReason: "output_limit",
      alter: (request: DockerProcessRequestV1) => request,
      script: "for(;;)process.stdout.write('x'.repeat(4096))",
    },
  ])(
    "terminates and removes its container after $label",
    async (scenario) => {
      const root = await projectRoot()
      const attemptId = attempt(`stop-${scenario.expectedProcess}`)
      const request = scenario.alter(
        processRequest(attemptId, {
          argv: ["-e", scenario.script],
          limits: {
            ...defaultLimits(),
            workload_timeout_ms: scenario.expectedProcess === "timeout" ? 500 : 5_000,
            output_bytes: 1_024,
          },
        }),
      )

      const result = await createLocalDockerExecutor({
        projectRoot: root,
        dockerExecutable,
      }).execute(request)

      expect(result.kind).toBe("observed")
      if (result.kind !== "observed") return
      expect(result.process.kind).toBe(scenario.expectedProcess)
      expect(result.output.stdout.byteLength + result.output.stderr.byteLength).toBeLessThanOrEqual(
        request.limits.output_bytes,
      )
      expect(result.receipt.termination_reason).toBe(scenario.expectedReason)
      expect(result.cleanup).toBe("removed")
      await expectNoOwnedContainer(attemptId)
    },
    30_000,
  )

  it("aborts a running workload and removes only the owned container", async () => {
    const root = await projectRoot()
    const attemptId = attempt("abort")
    const unrelatedName = `goppi-unrelated-${uniqueSuffix()}`
    await docker([
      "run",
      "-d",
      "--name",
      unrelatedName,
      imageRepoDigest,
      "/usr/local/bin/node",
      "-e",
      "setInterval(()=>{},1000)",
    ])
    const controller = new AbortController()
    try {
      const execution = createLocalDockerExecutor({
        projectRoot: root,
        dockerExecutable,
      }).execute(processRequest(attemptId, { argv: ["-e", "setInterval(()=>{},1000)"] }), {
        signal: controller.signal,
      })
      await waitForOwnedContainer(attemptId)
      controller.abort()
      const result = await execution

      expect(result.kind).toBe("observed")
      if (result.kind !== "observed") return
      expect(result.process.kind).toBe("aborted")
      expect(result.receipt.termination_reason).toBe("aborted")
      expect(result.cleanup).toBe("removed")
      await expectNoOwnedContainer(attemptId)
      expect(await docker(["inspect", unrelatedName, "--format", "{{.State.Running}}"])).toBe(
        "true",
      )
    } finally {
      await docker(["rm", "-f", unrelatedName]).catch(() => undefined)
    }
  }, 30_000)

  it("treats a Docker attach that returns while the container runs as transport failure", async () => {
    const root = await projectRoot()
    const workerFiles = await projectRoot()
    const attemptId = attempt("early-attach")
    const earlyDocker = join(workerFiles, "early-attach-docker.mjs")
    await writeFile(earlyDocker, earlyAttachDockerScript(dockerExecutable), { mode: 0o700 })
    await chmod(earlyDocker, 0o700)

    const result = await createLocalDockerExecutor({
      projectRoot: root,
      dockerExecutable: earlyDocker,
    }).execute(
      processRequest(attemptId, {
        argv: ["-e", "setInterval(()=>{},1000)"],
        limits: { ...defaultLimits(), workload_timeout_ms: 8_000 },
      }),
    )

    expect(result.kind).toBe("observed")
    if (result.kind !== "observed") return
    expect(result.process).toMatchObject({
      kind: "spawn_error",
      code: "DOCKER_TRANSPORT_FAILED",
    })
    expect(result.receipt.termination_reason).toBe("transport_failed")
    expect(result.receipt.output_available).toBe(false)
    expect(result.receipt.stdout_digest).toBeNull()
    expect(result.receipt.stderr_digest).toBeNull()
    expect(result.cleanup).toBe("removed")
    await expectNoOwnedContainer(attemptId)
  }, 30_000)

  it("counts the workload from the start Docker reports after a delayed attach", async () => {
    const root = await projectRoot()
    const workerFiles = await projectRoot()
    const attemptId = attempt("delayed-attach")
    const delayedDocker = join(workerFiles, "delayed-attach-docker.mjs")
    await writeFile(delayedDocker, delayedAttachDockerScript(dockerExecutable, 3_000), {
      mode: 0o700,
    })
    await chmod(delayedDocker, 0o700)

    const result = await createLocalDockerExecutor({
      projectRoot: root,
      dockerExecutable: delayedDocker,
    }).execute(
      processRequest(attemptId, {
        limits: {
          ...defaultLimits(),
          workload_timeout_ms: 1_000,
          docker_cli_timeout_ms: REAL_DOCKER_LIMITS.unboundCliTimeoutMs,
        },
      }),
    )

    expect(result.kind).toBe("observed")
    if (result.kind !== "observed") return
    expect(result.process).toEqual({ kind: "completed", exitCode: 0 })
    expect(result.output.stdout.exactText()).toBe("ok")
    expect(result.receipt.termination_reason).toBe("completed")
    expect(result.receipt.observed_started_at).not.toBeNull()
    expect(result.cleanup).toBe("removed")
    await expectNoOwnedContainer(attemptId)
  }, 30_000)

  it("arms the workload limit after a late watcher subscription replays the creation", async () => {
    const root = await projectRoot()
    const workerFiles = await projectRoot()
    const attemptId = attempt("late-watcher")
    const lateDocker = join(workerFiles, "late-events-docker.mjs")
    await writeFile(lateDocker, delayedEventsDockerScript(dockerExecutable, 2_000), {
      mode: 0o700,
    })
    await chmod(lateDocker, 0o700)

    // The watcher subscribes 2 s late and still receives the create event by `--since` before the
    // start is sent. This v1 container has no bind mount, whose start Docker Desktop never held past
    // 0.09 s when measured, so the unbound CLI limit covers the handshake and the start wait.
    const result = await createLocalDockerExecutor({
      projectRoot: root,
      dockerExecutable: lateDocker,
    }).execute(
      processRequest(attemptId, {
        argv: ["-e", "setInterval(()=>{},1000)"],
        limits: {
          ...defaultLimits(),
          workload_timeout_ms: 1_000,
          docker_cli_timeout_ms: REAL_DOCKER_LIMITS.unboundCliTimeoutMs,
        },
      }),
    )

    expect(result.kind).toBe("observed")
    if (result.kind !== "observed") return
    expect(result.receipt).toMatchObject({ termination_reason: "timeout", exit_code: 137 })
    expect(result.receipt.duration_ms).toBeGreaterThanOrEqual(1_000)
    expect(result.cleanup).toBe("removed")
    await expectNoOwnedContainer(attemptId)
  }, 30_000)

  it("sends no start when its event watcher fails, and leaves no container", async () => {
    const root = await projectRoot()
    const workerFiles = await projectRoot()
    const attemptId = attempt("failed-watcher")
    const startLog = join(workerFiles, "starts")
    const failingDocker = join(workerFiles, "failed-events-docker.mjs")
    await writeFile(failingDocker, failedEventsDockerScript(dockerExecutable, startLog), {
      mode: 0o700,
    })
    await chmod(failingDocker, 0o700)

    const result = await createLocalDockerExecutor({
      projectRoot: root,
      dockerExecutable: failingDocker,
    }).execute(
      processRequest(attemptId, {
        argv: ["-e", "setInterval(()=>{},1000)"],
        limits: {
          ...defaultLimits(),
          workload_timeout_ms: 60_000,
          docker_cli_timeout_ms: REAL_DOCKER_LIMITS.unboundCliTimeoutMs,
        },
      }),
    )

    expect(result.kind).toBe("observed")
    if (result.kind !== "observed") return
    expect(result.receipt).toMatchObject({
      termination_reason: "start_failed",
      exit_code: null,
      observed_started_at: null,
      output_available: false,
    })
    expect(result.cleanup).toBe("removed")
    await expect(readFile(startLog, "utf8")).rejects.toMatchObject({ code: "ENOENT" })
    expect(await unstartedCause(root, attemptId)).toEqual({
      schema: "goppi.docker_unstarted_cause.v1",
      step: "event_watch",
      reason: "watcher_ended_before_create",
      event: null,
      cli_end: "completed",
      exit_code: 1,
      code: null,
    })
    await expectNoOwnedContainer(attemptId)
  }, 30_000)

  // The look after the create gives the watcher its creation time; a look that fails or finds no
  // container gives none, and an attached start Docker never runs is not a start either. Each such
  // container ends without a start time, and its journal names the step that left it unstarted by
  // its codes alone: the path and token in Docker's stderr here appear in none of its files.
  const uncodedText = ["/srv/fixture-owner/.docker/run.sock", "ghp_FAKE0123456789TOKEN"]
  const none = { event: null, cli_end: null, exit_code: null, code: null } as const
  it.each([
    [
      "the look after the create fails",
      "inspect",
      `error during connect: ${uncodedText.join(" token=")}`,
      { ...none, step: "look", reason: "inspect_unavailable", code: "DOCKER_UNAVAILABLE" },
      false,
    ],
    [
      "the look after the create finds no container",
      "inspect",
      `Error response from daemon: No such container: ${uncodedText.join(" ")}`,
      { ...none, step: "look", reason: "container_missing" },
      false,
    ],
    [
      "the attached start fails before Docker starts the container",
      "start",
      `Error response from daemon: attach failed: ${uncodedText.join(" token=")}`,
      {
        ...none,
        step: "attached_start",
        reason: "start_not_reported",
        cli_end: "completed",
        exit_code: 1,
      },
      true,
    ],
  ] as const)(
    "names the step when %s",
    async (_case, call, stderr, cause, startSent) => {
      const root = await projectRoot()
      const workerFiles = await projectRoot()
      const attemptId = attempt("unstarted-step")
      const wrapper = join(workerFiles, "fail-once-after-create.mjs")
      await writeFile(
        wrapper,
        failOnceAfterCreateScript(dockerExecutable, join(workerFiles, "state"), call, stderr),
        { mode: 0o700 },
      )
      await chmod(wrapper, 0o700)

      const result = await createLocalDockerExecutor({
        projectRoot: root,
        dockerExecutable: wrapper,
      }).execute(processRequest(attemptId))

      expect(result.kind).toBe("observed")
      if (result.kind !== "observed") return
      expect(result.receipt).toMatchObject({
        termination_reason: "start_failed",
        observed_started_at: null,
        duration_ms: null,
        output_available: false,
      })
      expect(result.cleanup).toBe("removed")
      expect(await unstartedCause(root, attemptId)).toEqual({
        schema: "goppi.docker_unstarted_cause.v1",
        ...cause,
      })
      const journal = join(root, ".goppi/docker-attempts", attemptId)
      for (const entry of await readdir(journal, { withFileTypes: true }))
        if (entry.isFile()) {
          const text = await readFile(join(journal, entry.name), "utf8")
          for (const secret of uncodedText) expect(text).not.toContain(secret)
        }
      expect(
        (await readdir(join(root, ".goppi/docker-attempts", attemptId))).includes(
          "20-start-intended.json",
        ),
      ).toBe(startSent)
      await expectNoOwnedContainer(attemptId)
    },
    30_000,
  )

  it("records a start Docker never reports within its start deadline as a start failure", async () => {
    const root = await projectRoot()
    const workerFiles = await projectRoot()
    const attemptId = attempt("unstarted-attach")
    const delayedDocker = join(workerFiles, "unstarted-attach-docker.mjs")
    await writeFile(delayedDocker, delayedAttachDockerScript(dockerExecutable, 20_000), {
      mode: 0o700,
    })
    await chmod(delayedDocker, 0o700)

    const result = await createLocalDockerExecutor({
      projectRoot: root,
      dockerExecutable: delayedDocker,
    }).execute(
      processRequest(attemptId, {
        limits: {
          ...defaultLimits(),
          docker_cli_timeout_ms: REAL_DOCKER_LIMITS.expiryCliTimeoutMs,
        },
      }),
    )

    expect(result.kind).toBe("observed")
    if (result.kind !== "observed") return
    expect(result.process).toEqual({ kind: "spawn_error", code: "CONTAINER_START_FAILED" })
    expect(outputBytes(result.output)).toEqual({ stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) })
    expect(result.receipt).toMatchObject({
      termination_reason: "start_failed",
      exit_code: null,
      observed_started_at: null,
      duration_ms: null,
      output_available: false,
      stdout_digest: null,
      stderr_digest: null,
    })
    expect(result.cleanup).toBe("removed")
    await expectNoOwnedContainer(attemptId)
  }, 30_000)

  it("elects at most one owner and never reruns a terminal attempt", async () => {
    const root = await projectRoot()
    const attemptId = attempt("concurrent")
    const request = processRequest(attemptId, {
      argv: ["-e", "setTimeout(()=>process.stdout.write('once'),2000)"],
    })
    const executorA = createLocalDockerExecutor({ projectRoot: root, dockerExecutable })
    const executorB = createLocalDockerExecutor({ projectRoot: root, dockerExecutable })

    const concurrent = await Promise.all([executorA.execute(request), executorB.execute(request)])
    expect(concurrent.filter((result) => result.kind === "observed")).toHaveLength(1)
    expect(
      concurrent.some(
        (result) => result.kind === "unavailable" && result.code === "ATTEMPT_IN_PROGRESS",
      ),
    ).toBe(true)

    const replay = await executorB.execute(request)
    expect(replay.kind).toBe("recorded")
    if (replay.kind !== "recorded") return
    expect(replay.output_available).toBe(false)
    expect(replay.receipt.termination_reason).toBe("completed")

    const conflict = await executorB.execute({ ...request, argv: ["-e", "process.exit(99)"] })
    expect(conflict).toMatchObject({
      kind: "unavailable",
      code: "ATTEMPT_CONFLICT",
      retryable: false,
    })
  }, 30_000)

  it("replays a terminal attempt without requiring Docker or the image", async () => {
    const root = await projectRoot()
    const request = processRequest(attempt("offline-replay"))
    const original = await createLocalDockerExecutor({
      projectRoot: root,
      dockerExecutable,
    }).execute(request)
    expect(original.kind).toBe("observed")
    if (original.kind !== "observed") return

    const replay = await createLocalDockerExecutor({
      projectRoot: root,
      dockerExecutable: "/definitely/missing/docker",
    }).execute(request)
    expect(replay.kind).toBe("recorded")
    if (replay.kind !== "recorded") return
    expect(replay.receipt.content_digest).toBe(original.receipt.content_digest)
    expect(replay.output_available).toBe(false)
    expect(replay.cleanup).toBe("removed")
  }, 30_000)

  it("rejects a tampered durable receipt instead of replaying it", async () => {
    const root = await projectRoot()
    const attemptId = attempt("tampered-receipt")
    const request = processRequest(attemptId)
    const executor = createLocalDockerExecutor({ projectRoot: root, dockerExecutable })
    const original = await executor.execute(request)
    expect(original.kind).toBe("observed")
    if (original.kind !== "observed") return
    const receiptPath = join(root, ".goppi", "docker-attempts", attemptId, "receipt.json")
    const receipt = JSON.parse(await readFile(receiptPath, "utf8")) as Record<string, unknown> & {
      request_digest: string
    }
    receipt.request_digest = "0".repeat(64)
    await writeFile(receiptPath, `${JSON.stringify(receipt)}\n`, { mode: 0o600 })

    const replay = await createLocalDockerExecutor({ projectRoot: root, dockerExecutable }).execute(
      request,
    )
    expect(replay.kind).toBe("unavailable")
    if (replay.kind === "unavailable") expect(replay.code).toBe("STORAGE_FAILED")
  }, 30_000)

  it("refuses execution when its opened attempt namespace is replaced", async () => {
    const root = await projectRoot()
    const attemptId = attempt("namespace-replaced")
    const request = processRequest(attemptId)
    const executor = createLocalDockerExecutor({ projectRoot: root, dockerExecutable })
    expect(await executor.recover(attemptId)).toMatchObject({
      kind: "unavailable",
      code: "INVALID_REQUEST",
    })

    const namespace = join(root, ".goppi", "docker-attempts")
    await rename(namespace, join(root, ".goppi", "docker-attempts-original"))
    await mkdir(namespace, { mode: 0o700 })

    expect(await executor.execute(request)).toEqual({
      kind: "unavailable",
      code: "STORAGE_FAILED",
      retryable: true,
    })
    expect(await readdir(namespace)).toEqual([])
    await expectNoOwnedContainer(attemptId)
  }, 30_000)

  it("rejects canonical but schema-invalid lifecycle markers", async () => {
    const [startRoot, cleanupRoot] = await Promise.all([projectRoot(), projectRoot()])
    const startRequest = processRequest(attempt("invalid-start-marker"))
    const cleanupRequest = processRequest(attempt("invalid-cleanup-marker"))
    const startExecutor = createLocalDockerExecutor({
      projectRoot: startRoot,
      dockerExecutable,
    })
    const cleanupExecutor = createLocalDockerExecutor({
      projectRoot: cleanupRoot,
      dockerExecutable,
    })
    const [startOriginal, cleanupOriginal] = await Promise.all([
      startExecutor.execute(startRequest),
      cleanupExecutor.execute(cleanupRequest),
    ])
    expect(startOriginal.kind).toBe("observed")
    expect(cleanupOriginal.kind).toBe("observed")
    await writeFile(
      join(
        startRoot,
        ".goppi",
        "docker-attempts",
        startRequest.attempt_id,
        "20-start-intended.json",
      ),
      "{}\n",
      { mode: 0o600 },
    )
    await writeFile(
      join(
        cleanupRoot,
        ".goppi",
        "docker-attempts",
        cleanupRequest.attempt_id,
        "50-container-cleaned.json",
      ),
      "{}\n",
      { mode: 0o600 },
    )

    expect(await startExecutor.execute(startRequest)).toEqual({
      kind: "unavailable",
      code: "STORAGE_FAILED",
      retryable: true,
    })
    expect(await cleanupExecutor.execute(cleanupRequest)).toEqual({
      kind: "unavailable",
      code: "STORAGE_FAILED",
      retryable: true,
    })
  }, 30_000)

  it("recovers the observed terminal receipt after a crash before receipt publication", async () => {
    const root = await projectRoot()
    const attemptId = attempt("terminal-publication-crash")
    const request = processRequest(attemptId)
    const executor = createLocalDockerExecutor({ projectRoot: root, dockerExecutable })
    const original = await executor.execute(request)
    expect(original.kind).toBe("observed")
    if (original.kind !== "observed") return
    const attemptRoot = join(root, ".goppi", "docker-attempts", attemptId)
    await Promise.all([
      unlink(join(attemptRoot, "receipt.json")),
      unlink(join(attemptRoot, "40-receipt-persisted.json")),
      unlink(join(attemptRoot, "50-container-cleaned.json")),
    ])
    await rewriteReservationOwner(root, attemptId, { pid: 99_999_999 })

    const recovered = await createLocalDockerExecutor({
      projectRoot: root,
      dockerExecutable,
    }).recover(attemptId)
    expect(recovered.kind).not.toBe("unavailable")
    if (recovered.kind === "unavailable") return
    expect(recovered.receipt.content_digest).toBe(original.receipt.content_digest)
    expect(recovered.receipt.termination_reason).toBe("completed")
    expect(recovered.output_available).toBe(false)
    expect(recovered.cleanup).toBe("removed")
  }, 30_000)

  it("refuses live-owner recovery, then terminalizes a dead owner without restarting", async () => {
    const root = await projectRoot()
    const attemptId = attempt("recovery")
    const request = processRequest(attemptId, {
      argv: ["-e", "setInterval(()=>{},1000)", `marker-${attemptId}`],
      limits: { ...defaultLimits(), workload_timeout_ms: 20_000 },
    })
    const requestPath = join(await projectRoot(), "worker-request.json")
    await writeFile(requestPath, JSON.stringify(request), { mode: 0o600 })
    const worker = spawnWorker(root, requestPath)
    await waitForWorker(worker, "ready")
    worker.send({ type: "start" })
    const containerId = await waitForOwnedContainer(attemptId)
    await waitForStartIntent(root, attemptId)
    const executor = createLocalDockerExecutor({ projectRoot: root, dockerExecutable })

    expect(await executor.recover(attemptId)).toMatchObject({
      kind: "unavailable",
      code: "OWNER_ALIVE",
      retryable: true,
    })

    worker.kill("SIGKILL")
    await waitForExit(worker)
    const recovered = await executor.recover(attemptId)
    expect(recovered.kind).toBe("recovered")
    if (recovered.kind !== "recovered") return
    expect(recovered.receipt.termination_reason).toBe("outcome_unknown_after_start")
    expect(recovered.receipt.output_available).toBe(false)
    expect(recovered.output_available).toBe(false)
    expect(recovered.cleanup).toBe("removed")
    await expectNoOwnedContainer(attemptId)
    await expect(docker(["inspect", containerId])).rejects.toThrow()

    const replay = await executor.execute(request)
    expect(replay.kind).toBe("recorded")
    if (replay.kind === "recorded") expect(replay.output_available).toBe(false)
  }, 40_000)

  it("refuses recovery when the durable owner belongs to a foreign host", async () => {
    const root = await projectRoot()
    const workerFiles = await projectRoot()
    const attemptId = attempt("foreign-owner")
    const request = processRequest(attemptId, {
      argv: ["-e", "setInterval(()=>{},1000)"],
      limits: { ...defaultLimits(), workload_timeout_ms: 20_000 },
    })
    const requestPath = join(workerFiles, "worker-request.json")
    await writeFile(requestPath, JSON.stringify(request), { mode: 0o600 })
    const worker = spawnWorker(root, requestPath)
    await waitForWorker(worker, "ready")
    worker.send({ type: "start" })
    await waitForStartIntent(root, attemptId)
    const containerId = await waitForOwnedContainer(attemptId)
    worker.kill("SIGKILL")
    await waitForExit(worker)

    await rewriteReservationOwner(root, attemptId, { hostname: `foreign-${uniqueSuffix()}` })

    const recovered = await createLocalDockerExecutor({
      projectRoot: root,
      dockerExecutable,
    }).recover(attemptId)
    expect(recovered).toEqual({ kind: "unavailable", code: "FOREIGN_OWNER", retryable: false })
    expect(await docker(["inspect", containerId, "--format", "{{.Id}}"])).toMatch(
      new RegExp(`^${containerId}`),
    )
  }, 40_000)

  it("recovers and removes an owned container when the owner dies after Docker create returns", async () => {
    const root = await projectRoot()
    const workerFiles = await projectRoot()
    const attemptId = attempt("recovery-after-create")
    const request = processRequest(attemptId, {
      argv: ["-e", "setInterval(()=>{},1000)"],
      limits: { ...defaultLimits(), workload_timeout_ms: 20_000 },
    })
    const requestPath = join(workerFiles, "worker-request.json")
    const wrapperPath = join(workerFiles, "pause-after-create.mjs")
    const markerPath = join(workerFiles, "created-container.json")
    await writeFile(requestPath, JSON.stringify(request), { mode: 0o600 })
    await writeFile(wrapperPath, pauseAfterCreateScript(dockerExecutable, markerPath), {
      mode: 0o700,
    })
    await chmod(wrapperPath, 0o700)
    const worker = spawnWorker(root, requestPath, wrapperPath)
    await waitForWorker(worker, "ready")
    worker.send({ type: "start" })
    const marker = await waitForCreateMarker(markerPath)

    worker.kill("SIGKILL")
    await waitForExit(worker)
    process.kill(marker.wrapperPid, "SIGKILL")
    expect(await docker(["inspect", marker.containerId, "--format", "{{.State.Status}}"])).toBe(
      "created",
    )

    const recovered = await createLocalDockerExecutor({
      projectRoot: root,
      dockerExecutable,
    }).recover(attemptId)
    expect(recovered.kind).toBe("recovered")
    if (recovered.kind !== "recovered") return
    expect(recovered.receipt.termination_reason).toBe("interrupted_before_start")
    expect(recovered.cleanup).toBe("removed")
    await expectNoOwnedContainer(attemptId)
  }, 40_000)

  it("rejects a container identity mismatch without removing the unrelated container", async () => {
    const root = await projectRoot()
    const workerFiles = await projectRoot()
    const attemptId = attempt("identity-mismatch")
    const request = processRequest(attemptId, {
      argv: ["-e", "setInterval(()=>{},1000)"],
      limits: { ...defaultLimits(), workload_timeout_ms: 20_000 },
    })
    const requestPath = join(workerFiles, "worker-request.json")
    const wrapperPath = join(workerFiles, "pause-after-create.mjs")
    const markerPath = join(workerFiles, "created-container.json")
    await writeFile(requestPath, JSON.stringify(request), { mode: 0o600 })
    await writeFile(wrapperPath, pauseAfterCreateScript(dockerExecutable, markerPath), {
      mode: 0o700,
    })
    await chmod(wrapperPath, 0o700)
    const worker = spawnWorker(root, requestPath, wrapperPath)
    await waitForWorker(worker, "ready")
    worker.send({ type: "start" })
    const marker = await waitForCreateMarker(markerPath)
    worker.kill("SIGKILL")
    await waitForExit(worker)
    process.kill(marker.wrapperPid, "SIGKILL")

    const reservedName = (
      await docker(["inspect", marker.containerId, "--format", "{{.Name}}"])
    ).replace(/^\//, "")
    await docker(["rm", "-f", marker.containerId])
    const unrelatedId = await docker([
      "create",
      "--name",
      reservedName,
      imageRepoDigest,
      "/usr/local/bin/node",
      "-e",
      "setInterval(()=>{},1000)",
    ])
    try {
      const recovered = await createLocalDockerExecutor({
        projectRoot: root,
        dockerExecutable,
      }).recover(attemptId)

      expect(recovered).toEqual({
        kind: "unavailable",
        code: "CONTAINER_IDENTITY_MISMATCH",
        retryable: false,
      })
      expect(await docker(["inspect", unrelatedId, "--format", "{{.State.Status}}"])).toBe(
        "created",
      )
    } finally {
      await docker(["rm", "-f", unrelatedId]).catch(() => undefined)
    }
  }, 40_000)

  it("preserves the terminal receipt and completes cleanup when the owner dies before Docker rm", async () => {
    const root = await projectRoot()
    const workerFiles = await projectRoot()
    const attemptId = attempt("recovery-before-cleanup")
    const request = processRequest(attemptId, {
      argv: ["-e", "process.stdout.write('terminal-before-crash')"],
    })
    const requestPath = join(workerFiles, "worker-request.json")
    const wrapperPath = join(workerFiles, "pause-before-cleanup.mjs")
    const markerPath = join(workerFiles, "cleanup-container.json")
    await writeFile(requestPath, JSON.stringify(request), { mode: 0o600 })
    await writeFile(wrapperPath, pauseBeforeCleanupScript(dockerExecutable, markerPath), {
      mode: 0o700,
    })
    await chmod(wrapperPath, 0o700)
    const worker = spawnWorker(root, requestPath, wrapperPath)
    await waitForWorker(worker, "ready")
    worker.send({ type: "start" })
    const marker = await waitForCreateMarker(markerPath)

    worker.kill("SIGKILL")
    await waitForExit(worker)
    process.kill(marker.wrapperPid, "SIGKILL")
    const recovered = await createLocalDockerExecutor({
      projectRoot: root,
      dockerExecutable,
    }).recover(attemptId)

    expect(recovered.kind).toBe("recorded")
    if (recovered.kind !== "recorded") return
    expect(recovered.receipt.termination_reason).toBe("completed")
    expect(recovered.output_available).toBe(false)
    expect(recovered.cleanup).toBe("removed")
    await expectNoOwnedContainer(attemptId)
  }, 40_000)

  it("converges cleanup after Docker rm succeeds but its cleanup marker is lost", async () => {
    const root = await projectRoot()
    const attemptId = attempt("cleanup-marker-crash")
    const request = processRequest(attemptId)
    const executor = createLocalDockerExecutor({ projectRoot: root, dockerExecutable })
    const original = await executor.execute(request)
    expect(original.kind).toBe("observed")
    if (original.kind !== "observed") return
    await unlink(join(root, ".goppi", "docker-attempts", attemptId, "50-container-cleaned.json"))

    const recovered = await createLocalDockerExecutor({
      projectRoot: root,
      dockerExecutable,
    }).recover(attemptId)
    expect(recovered.kind).toBe("recorded")
    if (recovered.kind !== "recorded") return
    expect(recovered.receipt.content_digest).toBe(original.receipt.content_digest)
    expect(recovered.cleanup).toBe("removed")
    await expectNoOwnedContainer(attemptId)
  }, 30_000)

  it("allows an explicit recovery retry after a transient Docker inspection failure", async () => {
    const root = await projectRoot()
    const attemptId = attempt("recovery-retry")
    const request = processRequest(attemptId, {
      argv: ["-e", "setInterval(()=>{},1000)"],
      limits: { ...defaultLimits(), workload_timeout_ms: 20_000 },
    })
    const workerFiles = await projectRoot()
    const requestPath = join(workerFiles, "worker-request.json")
    await writeFile(requestPath, JSON.stringify(request), { mode: 0o600 })
    const worker = spawnWorker(root, requestPath)
    await waitForWorker(worker, "ready")
    worker.send({ type: "start" })
    await waitForStartIntent(root, attemptId)
    worker.kill("SIGKILL")
    await waitForExit(worker)

    const flakyDocker = join(workerFiles, "flaky-docker.mjs")
    const failureMarker = join(workerFiles, "inspect-failed")
    await writeFile(flakyDocker, flakyDockerScript(dockerExecutable, failureMarker), {
      mode: 0o700,
    })
    await chmod(flakyDocker, 0o700)
    const executor = createLocalDockerExecutor({ projectRoot: root, dockerExecutable: flakyDocker })

    expect(await executor.recover(attemptId)).toMatchObject({
      kind: "unavailable",
      retryable: true,
    })
    const retry = await executor.recover(attemptId)
    expect(retry).toMatchObject({ kind: "recovered" })
    if (retry.kind === "recovered") expect(retry.cleanup).toBe("removed")
  }, 40_000)

  it("retries recovery after release-marker persistence temporarily fails", async () => {
    const root = await projectRoot()
    const workerFiles = await projectRoot()
    const attemptId = attempt("recovery-release-retry")
    const request = processRequest(attemptId, {
      argv: ["-e", "setInterval(()=>{},1000)"],
      limits: { ...defaultLimits(), workload_timeout_ms: 20_000 },
    })
    const requestPath = join(workerFiles, "worker-request.json")
    await writeFile(requestPath, JSON.stringify(request), { mode: 0o600 })
    const worker = spawnWorker(root, requestPath)
    await waitForWorker(worker, "ready")
    worker.send({ type: "start" })
    // Isolate release persistence failure after the earlier journal publication has completed.
    await waitForStartIntent(root, attemptId)
    worker.kill("SIGKILL")
    await waitForExit(worker)

    const attemptRoot = join(root, ".goppi", "docker-attempts", attemptId)
    const flakyDocker = join(workerFiles, "fail-inspect-and-release.mjs")
    const failureMarker = join(workerFiles, "inspect-release-failed")
    await writeFile(
      flakyDocker,
      failInspectAndBlockReleaseScript(dockerExecutable, failureMarker, attemptRoot),
      { mode: 0o700 },
    )
    await chmod(flakyDocker, 0o700)
    const executor = createLocalDockerExecutor({ projectRoot: root, dockerExecutable: flakyDocker })

    expect(await executor.recover(attemptId)).toMatchObject({
      kind: "unavailable",
      retryable: true,
    })
    await chmod(attemptRoot, 0o700)
    const retry = await executor.recover(attemptId)
    expect(retry, JSON.stringify(retry)).toMatchObject({ kind: "recovered" })
    if (retry.kind === "recovered") expect(retry.cleanup).toBe("removed")
    await expectNoOwnedContainer(attemptId)
  }, 40_000)

  it("does not reactivate a released generation after post-publication failure", async () => {
    const root = await projectRoot()
    const workerFiles = await projectRoot()
    const attemptId = attempt("post-publication-release")
    const request = processRequest(attemptId, {
      argv: ["-e", "setInterval(()=>{},1000)"],
      limits: { ...defaultLimits(), workload_timeout_ms: 20_000 },
    })
    const requestPath = join(workerFiles, "worker-request.json")
    await writeFile(requestPath, JSON.stringify(request), { mode: 0o600 })
    const owner = spawnWorker(root, requestPath)
    await waitForWorker(owner, "ready")
    owner.send({ type: "start" })
    await waitForStartIntent(root, attemptId)
    owner.kill("SIGKILL")
    await waitForExit(owner)

    const flakyDocker = join(workerFiles, "post-publication-flaky-docker.mjs")
    const inspectFailure = join(workerFiles, "post-publication-inspect-failed")
    await writeFile(flakyDocker, flakyDockerScript(dockerExecutable, inspectFailure), {
      mode: 0o700,
    })
    await chmod(flakyDocker, 0o700)
    const executor = createLocalDockerExecutor({ projectRoot: root, dockerExecutable: flakyDocker })
    const originalWrite = immutableArtifacts.writeImmutableProjectJson
    let injectedAfterPublication = false
    const writeSpy = vi
      .spyOn(immutableArtifacts, "writeImmutableProjectJson")
      .mockImplementation(async (writeRoot, relative, value) => {
        const publication = await originalWrite(writeRoot, relative, value)
        if (
          !injectedAfterPublication &&
          typeof relative === "string" &&
          relative.endsWith("recovery-00000000-released.json")
        ) {
          injectedAfterPublication = true
          throw new Error("injected after immutable release publication")
        }
        return publication
      })

    let competingRecovery: ChildProcess | undefined
    let competingWrapperPid: number | undefined
    try {
      expect(await executor.recover(attemptId)).toMatchObject({
        kind: "unavailable",
        retryable: true,
      })
      expect(injectedAfterPublication).toBe(true)
      const generationZeroRelease = join(
        root,
        ".goppi",
        "docker-attempts",
        attemptId,
        "recovery-00000000-released.json",
      )
      const releasedBytes = await readFile(generationZeroRelease, "utf8")

      const pauseDocker = join(workerFiles, "pause-competing-recovery.mjs")
      const pauseMarker = join(workerFiles, "competing-recovery-paused.json")
      await writeFile(pauseDocker, pauseOnInspectScript(dockerExecutable, pauseMarker), {
        mode: 0o700,
      })
      await chmod(pauseDocker, 0o700)
      competingRecovery = spawnWorker(root, requestPath, pauseDocker, "recover")
      await waitForWorker(competingRecovery, "ready")
      competingRecovery.send({ type: "start" })
      const paused = await waitForCreateMarker(pauseMarker)
      competingWrapperPid = paused.wrapperPid

      expect(await executor.recover(attemptId)).toEqual({
        kind: "unavailable",
        code: "RECOVERY_IN_PROGRESS",
        retryable: true,
      })
      expect(await readFile(generationZeroRelease, "utf8")).toBe(releasedBytes)
      await expectGenerationReservation(root, attemptId, 1)

      competingRecovery.kill("SIGKILL")
      await waitForExit(competingRecovery)
      process.kill(competingWrapperPid, "SIGKILL")
      competingRecovery = undefined
      competingWrapperPid = undefined

      const recovered = await executor.recover(attemptId)
      expect(recovered.kind).toBe("recovered")
      await expectGenerationReservation(root, attemptId, 2)
      await expectNoOwnedContainer(attemptId)
    } finally {
      writeSpy.mockRestore()
      competingRecovery?.kill("SIGKILL")
      if (competingWrapperPid !== undefined) {
        try {
          process.kill(competingWrapperPid, "SIGKILL")
        } catch {
          // The wrapper already exited with its recovery worker.
        }
      }
    }
  }, 40_000)

  it("takes over a recovery reservation whose owner process is dead", async () => {
    const root = await projectRoot()
    const workerFiles = await projectRoot()
    const attemptId = attempt("dead-recoverer")
    const request = processRequest(attemptId, {
      argv: ["-e", "setInterval(()=>{},1000)"],
      limits: { ...defaultLimits(), workload_timeout_ms: 20_000 },
    })
    const requestPath = join(workerFiles, "worker-request.json")
    await writeFile(requestPath, JSON.stringify(request), { mode: 0o600 })
    const worker = spawnWorker(root, requestPath)
    await waitForWorker(worker, "ready")
    worker.send({ type: "start" })
    await waitForStartIntent(root, attemptId)
    worker.kill("SIGKILL")
    await waitForExit(worker)

    const deadReservation = await writeDeadRecoveryReservation(root, attemptId)

    const recovered = await createLocalDockerExecutor({
      projectRoot: root,
      dockerExecutable,
    }).recover(attemptId)
    expect(recovered.kind).toBe("recovered")
    if (recovered.kind === "recovered") expect(recovered.cleanup).toBe("removed")
    await expectRecoveryGenerationAdvanced(root, attemptId, deadReservation)
    await expectNoOwnedContainer(attemptId)
  }, 40_000)

  it("elects one reconciler when two processes reclaim the same dead recovery owner", async () => {
    const root = await projectRoot()
    const workerFiles = await projectRoot()
    const attemptId = attempt("concurrent-dead-recoverer")
    const request = processRequest(attemptId, {
      argv: ["-e", "setInterval(()=>{},1000)"],
      limits: { ...defaultLimits(), workload_timeout_ms: 20_000 },
    })
    const requestPath = join(workerFiles, "worker-request.json")
    await writeFile(requestPath, JSON.stringify(request), { mode: 0o600 })
    const owner = spawnWorker(root, requestPath)
    await waitForWorker(owner, "ready")
    owner.send({ type: "start" })
    await waitForStartIntent(root, attemptId)
    owner.kill("SIGKILL")
    await waitForExit(owner)
    const deadReservation = await writeDeadRecoveryReservation(root, attemptId)

    const recoveryA = spawnWorker(root, requestPath, dockerExecutable, "recover")
    const recoveryB = spawnWorker(root, requestPath, dockerExecutable, "recover")
    await Promise.all([waitForWorker(recoveryA, "ready"), waitForWorker(recoveryB, "ready")])
    const resultA = waitForWorkerResult(recoveryA)
    const resultB = waitForWorkerResult(recoveryB)
    recoveryA.send({ type: "start" })
    recoveryB.send({ type: "start" })
    const results = await Promise.all([resultA, resultB])

    expect(results.filter((result) => result.kind === "recovered")).toHaveLength(1)
    expect(
      results.every(
        (result) =>
          result.kind === "recovered" ||
          result.kind === "recorded" ||
          (result.kind === "unavailable" && result.code === "RECOVERY_IN_PROGRESS"),
      ),
      JSON.stringify(results),
    ).toBe(true)
    const final = await createLocalDockerExecutor({ projectRoot: root, dockerExecutable }).recover(
      attemptId,
    )
    expect(final.kind).toBe("recorded")
    await expectRecoveryGenerationAdvanced(root, attemptId, deadReservation)
    await expectNoOwnedContainer(attemptId)
  }, 40_000)

  it("rejects pre-start input and image failures without creating a container", async () => {
    const root = await projectRoot()
    const executor = createLocalDockerExecutor({ projectRoot: root, dockerExecutable })
    const abortedAttempt = attempt("pre-abort")
    const controller = new AbortController()
    controller.abort()

    expect(
      await executor.execute(processRequest(abortedAttempt), { signal: controller.signal }),
    ).toMatchObject({ kind: "unavailable", code: "ABORTED" })
    await expectNoOwnedContainer(abortedAttempt)

    const inputAttempt = attempt("input-limit")
    expect(
      await executor.execute(
        processRequest(inputAttempt, { stdin: { content: "oversized", max_bytes: 2 } }),
      ),
    ).toMatchObject({ kind: "unavailable", code: "INPUT_LIMIT" })
    await expectNoOwnedContainer(inputAttempt)

    const imageAttempt = attempt("image-missing")
    expect(
      await executor.execute(
        processRequest(imageAttempt, {
          image_repo_digest: `example.invalid/goppi/missing@sha256:${"0".repeat(64)}`,
        }),
      ),
    ).toMatchObject({ kind: "unavailable", code: "IMAGE_UNAVAILABLE" })
    await expectNoOwnedContainer(imageAttempt)
  }, 30_000)

  it.each([0, -1])(
    "rejects corrupt recovery owner pid %i",
    async (invalidPid) => {
      const root = await projectRoot()
      const attemptId = attempt(`invalid-owner-${Math.abs(invalidPid)}`)
      const request = processRequest(attemptId)
      const executor = createLocalDockerExecutor({ projectRoot: root, dockerExecutable })
      const original = await executor.execute(request)
      expect(original.kind).toBe("observed")
      await rewriteReservationOwner(root, attemptId, { pid: invalidPid })

      expect(await executor.recover(attemptId)).toEqual({
        kind: "unavailable",
        code: "STORAGE_FAILED",
        retryable: true,
      })
    },
    30_000,
  )
})

function processRequest(
  attemptId: string,
  overrides: Partial<DockerProcessRequestV1> = {},
): DockerProcessRequestV1 {
  return {
    schema: "goppi.docker_process_request.v1",
    attempt_id: attemptId,
    operation: "conformance",
    image_repo_digest: imageRepoDigest,
    executable: "/usr/local/bin/node",
    argv: ["-e", "process.stdout.write('ok')"],
    working_directory: "/tmp",
    stdin: { content: "", max_bytes: 4_096 },
    environment: {},
    network: "none",
    limits: defaultLimits(),
    ...overrides,
  }
}

function defaultLimits(): DockerProcessRequestV1["limits"] {
  return {
    workload_timeout_ms: 5_000,
    docker_cli_timeout_ms: REAL_DOCKER_LIMITS.unboundCliTimeoutMs,
    output_bytes: 64 * 1_024,
    memory_bytes: 128 * 1_024 * 1_024,
    cpu_count: 1,
    pids: 64,
    tmpfs_bytes: 16 * 1_024 * 1_024,
  }
}

async function projectRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "goppi-docker-integration-"))
  roots.add(root)
  return root
}

function attempt(prefix: string): string {
  const attemptId = `${prefix}-${uniqueSuffix()}`
  attempts.add(attemptId)
  return attemptId
}

function uniqueSuffix(): string {
  return `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
}

async function docker(argv: readonly string[]): Promise<string> {
  const result = await execFileAsync(dockerExecutable, [...argv], {
    encoding: "utf8",
    timeout: 15_000,
    maxBuffer: 2 * 1_024 * 1_024,
  })
  return result.stdout.trim()
}

async function waitForOwnedContainer(attemptId: string): Promise<string> {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const ids = await docker(["ps", "-aq", "--filter", `label=dev.goppi.attempt=${attemptId}`])
    const id = ids.split("\n").find(Boolean)
    if (id !== undefined) return id
    await delay(50)
  }
  throw new Error(`owned container did not appear for ${attemptId}`)
}

async function waitForStartIntent(root: string, attemptId: string): Promise<void> {
  const path = join(root, ".goppi", "docker-attempts", attemptId, "20-start-intended.json")
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    try {
      const bytes = await readFile(path, "utf8")
      const value = JSON.parse(bytes) as Readonly<{ schema: string; owner_instance_id: string }>
      const stats = await lstat(path)
      if (
        value.schema === "goppi.docker_start_intended.v1" &&
        typeof value.owner_instance_id === "string" &&
        value.owner_instance_id.length > 0 &&
        bytes === `${canonicalJson(value)}\n` &&
        stats.isFile() &&
        stats.nlink === 1
      )
        return
    } catch {
      // The immutable start-intent publication is still in flight.
    }
    await delay(50)
  }
  throw new Error(`start intent did not become durable for ${attemptId}`)
}

async function expectNoOwnedContainer(attemptId: string): Promise<void> {
  await expect
    .poll(() => docker(["ps", "-aq", "--filter", `label=dev.goppi.attempt=${attemptId}`]), {
      timeout: 10_000,
    })
    .toBe("")
}

type ContainerInspection = Readonly<{
  Config: Readonly<{ User: string; OpenStdin: boolean }>
  HostConfig: Readonly<{
    ReadonlyRootfs: boolean
    Privileged: boolean
    NetworkMode: string
    CapDrop: readonly string[] | null
    SecurityOpt: readonly string[] | null
    Binds: readonly string[] | null
    Devices: readonly unknown[] | null
    PortBindings: Readonly<Record<string, unknown>> | null
    PidsLimit: number
    Memory: number
    NanoCpus: number
    CpuQuota: number
    CpuPeriod: number
    Tmpfs: Readonly<Record<string, string>>
  }>
  Mounts: readonly unknown[]
}>

async function inspectContainer(containerId: string): Promise<ContainerInspection> {
  const text = await docker(["inspect", containerId])
  const values = JSON.parse(text) as readonly ContainerInspection[]
  const inspected = values[0]
  if (inspected === undefined) throw new Error("Docker inspect returned no container")
  return inspected
}

function cpuCount(config: ContainerInspection["HostConfig"]): number {
  if (config.NanoCpus > 0) return config.NanoCpus / 1_000_000_000
  if (config.CpuPeriod > 0) return config.CpuQuota / config.CpuPeriod
  return 0
}

async function readTree(root: string): Promise<string> {
  const chunks: string[] = []
  await walk(root, chunks)
  return chunks.join("\n")
}

async function walk(path: string, chunks: string[]): Promise<void> {
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = join(path, entry.name)
    chunks.push(entry.name)
    if (entry.isDirectory()) await walk(child, chunks)
    else if (entry.isFile()) chunks.push(await readFile(child, "utf8"))
  }
}

function spawnWorker(
  projectRoot: string,
  requestPath: string,
  workerDockerExecutable = dockerExecutable,
  mode: "execute" | "recover" = "execute",
): ChildProcess {
  return fork(
    new URL("./docker-backend-worker.ts", import.meta.url),
    [projectRoot, workerDockerExecutable, requestPath, mode],
    {
      execArgv: ["--import", "tsx"],
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    },
  )
}

async function waitForWorker(worker: ChildProcess, type: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`worker did not report ${type}`)), 10_000)
    worker.on("message", (message: unknown) => {
      if (
        typeof message === "object" &&
        message !== null &&
        "type" in message &&
        message.type === type
      ) {
        clearTimeout(timeout)
        resolve()
      }
    })
    worker.once("exit", (code, signal) => {
      clearTimeout(timeout)
      reject(new Error(`worker exited before ${type}: code=${String(code)} signal=${signal}`))
    })
  })
}

async function waitForWorkerResult(worker: ChildProcess): Promise<DockerRecoveryResult> {
  return new Promise<DockerRecoveryResult>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("worker did not report a result")), 20_000)
    worker.on("message", (message: unknown) => {
      if (typeof message !== "object" || message === null || !("type" in message)) return
      if (message.type === "error") {
        clearTimeout(timeout)
        reject(new Error("recovery worker failed"))
      }
      if (message.type === "result" && "result" in message) {
        clearTimeout(timeout)
        resolve(message.result as DockerRecoveryResult)
      }
    })
    worker.once("exit", (code, signal) => {
      clearTimeout(timeout)
      reject(new Error(`worker exited before result: code=${String(code)} signal=${signal}`))
    })
  })
}

async function waitForExit(worker: ChildProcess): Promise<void> {
  if (worker.exitCode !== null || worker.signalCode !== null) return
  await new Promise<void>((resolve) => worker.once("exit", () => resolve()))
}

async function delay(milliseconds: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, milliseconds))
}

type SeededRecoveryReservation = Readonly<{ path: string; bytes: string }>

async function writeDeadRecoveryReservation(
  root: string,
  attemptId: string,
): Promise<SeededRecoveryReservation> {
  const path = join(root, ".goppi", "docker-attempts", attemptId, "recovery-00000000-reserved.json")
  const bytes = `${canonicalJson({
    schema: "goppi.docker_recovery_reservation.v2",
    generation: 0,
    owner: {
      pid: 99_999_999,
      hostname: PROCESS_HOST,
      instance_id: `dead-${uniqueSuffix()}`,
    },
    // The v2 scope the product writes carries this host's PID namespace identity, so a Linux
    // host can classify the dead PID (ESRCH) instead of falling back to "unconfirmed" and
    // refusing the takeover with read_only.
    pid_namespace_identity: PROCESS_PID_NAMESPACE_IDENTITY,
  })}\n`
  await writeFile(path, bytes, { mode: 0o600 })
  return { path, bytes }
}

async function expectRecoveryGenerationAdvanced(
  root: string,
  attemptId: string,
  deadReservation: SeededRecoveryReservation,
): Promise<void> {
  expect(await readFile(deadReservation.path, "utf8")).toBe(deadReservation.bytes)
  const next = JSON.parse(
    await readFile(
      join(root, ".goppi", "docker-attempts", attemptId, "recovery-00000001-reserved.json"),
      "utf8",
    ),
  ) as Readonly<{ schema: string; generation: number }>
  expect(next).toMatchObject({
    schema: "goppi.docker_recovery_reservation.v2",
    generation: 1,
  })
}

async function expectGenerationReservation(
  root: string,
  attemptId: string,
  generation: number,
): Promise<void> {
  const name = String(generation).padStart(8, "0")
  const value = JSON.parse(
    await readFile(
      join(root, ".goppi", "docker-attempts", attemptId, `recovery-${name}-reserved.json`),
      "utf8",
    ),
  ) as Readonly<{ schema: string; generation: number }>
  expect(value).toMatchObject({
    schema: "goppi.docker_recovery_reservation.v2",
    generation,
  })
}

async function rewriteReservationOwner(
  root: string,
  attemptId: string,
  change: Readonly<{ pid?: number; hostname?: string }>,
): Promise<void> {
  const journalPath = join(root, ".goppi", "docker-attempts", attemptId)
  const path = join(journalPath, "00-reserved.json")
  const previousText = await readFile(path, "utf8")
  const stored = JSON.parse(previousText) as Record<string, unknown>
  if (stored["schema"] !== "goppi.docker_attempt_reservation_bound.v1")
    throw new Error("expected bound Docker reservation")
  const reservation = stored["reservation"] as Record<string, unknown>
  const payload = {
    schema: stored["schema"],
    reservation: {
      ...reservation,
      owner: { ...(reservation["owner"] as object), ...change },
    },
    daemon_binding: stored["daemon_binding"],
  }
  const envelopeDigest = calculateLengthPrefixedSha256([
    "goppi:docker-attempt-reservation-bound:v1",
    canonicalJson(payload),
  ])
  await writeFile(path, `${canonicalJson({ ...payload, content_digest: envelopeDigest })}\n`, {
    mode: 0o600,
  })
  // The owner scope and the create records bind the reservation; a synthetic owner keeps them bound.
  await rebindDockerOwnerScopeFixture(journalPath, previousText)
  await rebindDockerCreateRecordsFixture(journalPath, envelopeDigest)
}

function environment(name: string): string | undefined {
  return process.env[name]
}

function flakyDockerScript(realDocker: string, failureMarker: string): string {
  return [
    `#!${process.execPath}`,
    `import { existsSync, writeFileSync } from ${JSON.stringify("node:fs")}`,
    `import { spawnSync } from ${JSON.stringify("node:child_process")}`,
    "const argv = process.argv.slice(2)",
    `const marker = ${JSON.stringify(failureMarker)}`,
    "if (argv[0] === 'container' && argv[1] === 'inspect' && !existsSync(marker)) {",
    "  writeFileSync(marker, 'failed-once')",
    "  process.exit(88)",
    "}",
    `const result = spawnSync(${JSON.stringify(realDocker)}, argv, { stdio: 'inherit', env: process.env })`,
    "if (result.error) throw result.error",
    "process.exit(result.status ?? 1)",
    "",
  ].join("\n")
}

function countStartScript(realDocker: string, startCountPath: string): string {
  return [
    `#!${process.execPath}`,
    `import { appendFileSync } from ${JSON.stringify("node:fs")}`,
    `import { spawnSync } from ${JSON.stringify("node:child_process")}`,
    "const argv = process.argv.slice(2)",
    `if (argv[0] === 'start') appendFileSync(${JSON.stringify(startCountPath)}, 'start\\n')`,
    `const result = spawnSync(${JSON.stringify(realDocker)}, argv, { stdio: 'inherit', env: process.env })`,
    "if (result.error) throw result.error",
    "process.exit(result.status ?? 1)",
    "",
  ].join("\n")
}

/** Replaces every formatted inspection after the attached start: the end's, not the created look. */
function invalidInspectScript(realDocker: string, projected: string, attached: string): string {
  return [
    `#!${process.execPath}`,
    `import { existsSync, writeFileSync } from ${JSON.stringify("node:fs")}`,
    `import { spawnSync } from ${JSON.stringify("node:child_process")}`,
    "const argv = process.argv.slice(2)",
    `if (argv[0] === 'start' && argv.includes('--attach')) writeFileSync(${JSON.stringify(attached)}, '')`,
    `if (argv[0] === 'container' && argv[1] === 'inspect' && argv[2] === '--format' && existsSync(${JSON.stringify(attached)})) {`,
    `  process.stdout.write(${JSON.stringify(projected)})`,
    "  process.exit(0)",
    "}",
    `const result = spawnSync(${JSON.stringify(realDocker)}, argv, { stdio: 'inherit', env: process.env })`,
    "if (result.error) throw result.error",
    "process.exit(result.status ?? 1)",
    "",
  ].join("\n")
}

function pauseOnInspectScript(realDocker: string, markerPath: string): string {
  return [
    `#!${process.execPath}`,
    `import { writeFileSync } from ${JSON.stringify("node:fs")}`,
    `import { spawnSync } from ${JSON.stringify("node:child_process")}`,
    "const argv = process.argv.slice(2)",
    "if (argv[0] === 'container' && argv[1] === 'inspect') {",
    `  writeFileSync(${JSON.stringify(markerPath)}, JSON.stringify({ wrapperPid: process.pid, containerId: argv.at(-1) }))`,
    "  setInterval(() => {}, 1000)",
    "} else {",
    `  const result = spawnSync(${JSON.stringify(realDocker)}, argv, { stdio: 'inherit', env: process.env })`,
    "  if (result.error) throw result.error",
    "  process.exit(result.status ?? 1)",
    "}",
    "",
  ].join("\n")
}

function failInspectAndBlockReleaseScript(
  realDocker: string,
  failureMarker: string,
  attemptRoot: string,
): string {
  return [
    `#!${process.execPath}`,
    `import { chmodSync, existsSync, writeFileSync } from ${JSON.stringify("node:fs")}`,
    `import { spawnSync } from ${JSON.stringify("node:child_process")}`,
    "const argv = process.argv.slice(2)",
    `const marker = ${JSON.stringify(failureMarker)}`,
    "if (argv[0] === 'container' && argv[1] === 'inspect' && !existsSync(marker)) {",
    "  writeFileSync(marker, 'failed-once')",
    `  chmodSync(${JSON.stringify(attemptRoot)}, 0o500)`,
    "  process.exit(88)",
    "}",
    `const result = spawnSync(${JSON.stringify(realDocker)}, argv, { stdio: 'inherit', env: process.env })`,
    "if (result.error) throw result.error",
    "process.exit(result.status ?? 1)",
    "",
  ].join("\n")
}

function earlyAttachDockerScript(realDocker: string): string {
  return [
    `#!${process.execPath}`,
    `import { spawnSync } from ${JSON.stringify("node:child_process")}`,
    "const argv = process.argv.slice(2)",
    "const forwarded = argv[0] === 'start' && argv.includes('--attach') ? ['start', argv.at(-1)] : argv",
    `const result = spawnSync(${JSON.stringify(realDocker)}, forwarded, { stdio: 'inherit', env: process.env })`,
    "if (result.error) throw result.error",
    "process.exit(result.status ?? 1)",
    "",
  ].join("\n")
}

/** Holds an attached start before it reaches Docker, as a slow attach-to-start would. */
function delayedAttachDockerScript(realDocker: string, delayMs: number): string {
  return [
    `#!${process.execPath}`,
    `import { spawnSync } from ${JSON.stringify("node:child_process")}`,
    "const argv = process.argv.slice(2)",
    `if (argv[0] === 'start' && argv.includes('--attach')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${delayMs})`,
    `const result = spawnSync(${JSON.stringify(realDocker)}, argv, { stdio: 'inherit', env: process.env })`,
    "if (result.error) throw result.error",
    "process.exit(result.status ?? 1)",
    "",
  ].join("\n")
}

/** Holds `docker events` before it reaches Docker, as a slow watcher subscription would. */
function delayedEventsDockerScript(realDocker: string, delayMs: number): string {
  return [
    `#!${process.execPath}`,
    `import { spawnSync } from ${JSON.stringify("node:child_process")}`,
    "const argv = process.argv.slice(2)",
    `if (argv[0] === 'events') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${delayMs})`,
    `const result = spawnSync(${JSON.stringify(realDocker)}, argv, { stdio: 'inherit', env: process.env })`,
    "if (result.error) throw result.error",
    "process.exit(result.status ?? 1)",
    "",
  ].join("\n")
}

/** Fails `docker events` as an unreachable event stream would, and logs every start it forwards. */
function failedEventsDockerScript(realDocker: string, startLog: string): string {
  return [
    `#!${process.execPath}`,
    `import { appendFileSync } from ${JSON.stringify("node:fs")}`,
    `import { spawnSync } from ${JSON.stringify("node:child_process")}`,
    "const argv = process.argv.slice(2)",
    "if (argv[0] === 'events') {",
    "  process.stderr.write('Error response from daemon: events unavailable\\n')",
    "  process.exit(1)",
    "}",
    `if (argv[0] === 'start') appendFileSync(${JSON.stringify(startLog)}, 'start\\n')`,
    `const result = spawnSync(${JSON.stringify(realDocker)}, argv, { stdio: 'inherit', env: process.env })`,
    "if (result.error) throw result.error",
    "process.exit(result.status ?? 1)",
    "",
  ].join("\n")
}

/**
 * Fails, once and after the create, the first `container inspect` or `start` the attempt makes,
 * with a nonzero exit and this stderr; every other call reaches Docker.
 */
function failOnceAfterCreateScript(
  realDocker: string,
  state: string,
  call: "inspect" | "start",
  stderr: string,
): string {
  return [
    `#!${process.execPath}`,
    `import { existsSync, writeFileSync } from ${JSON.stringify("node:fs")}`,
    `import { spawnSync } from ${JSON.stringify("node:child_process")}`,
    "const argv = process.argv.slice(2)",
    `const created = ${JSON.stringify(`${state}.created`)}`,
    `const failed = ${JSON.stringify(`${state}.failed`)}`,
    `const target = ${JSON.stringify(call)} === 'inspect' ? argv[0] === 'container' && argv[1] === 'inspect' : argv[0] === 'start'`,
    "if (target && existsSync(created) && !existsSync(failed)) {",
    "  writeFileSync(failed, '')",
    `  process.stderr.write(${JSON.stringify(`${stderr}
`)})`,
    "  process.exit(1)",
    "}",
    `const result = spawnSync(${JSON.stringify(realDocker)}, argv, { stdio: 'inherit', env: process.env })`,
    "if (result.error) throw result.error",
    "if (argv[0] === 'create' && result.status === 0) writeFileSync(created, '')",
    "process.exit(result.status ?? 1)",
    "",
  ].join("\n")
}

async function unstartedCause(root: string, attemptId: string): Promise<unknown> {
  return JSON.parse(
    await readFile(
      join(root, ".goppi/docker-attempts", attemptId, "27-unstarted-cause.json"),
      "utf8",
    ),
  )
}

function failAfterCreateScript(realDocker: string): string {
  return [
    `#!${process.execPath}`,
    `import { spawnSync } from ${JSON.stringify("node:child_process")}`,
    "const argv = process.argv.slice(2)",
    `const result = spawnSync(${JSON.stringify(realDocker)}, argv, { stdio: 'inherit', env: process.env })`,
    "if (result.error) throw result.error",
    "if (result.status !== 0) process.exit(result.status ?? 1)",
    "process.exit(argv[0] === 'create' ? 88 : 0)",
    "",
  ].join("\n")
}

function failCreateWithoutContainerScript(realDocker: string): string {
  return [
    `#!${process.execPath}`,
    `import { spawnSync } from ${JSON.stringify("node:child_process")}`,
    "const argv = process.argv.slice(2)",
    "if (argv[0] === 'create') process.exit(88)",
    `const result = spawnSync(${JSON.stringify(realDocker)}, argv, { stdio: 'inherit', env: process.env })`,
    "if (result.error) throw result.error",
    "process.exit(result.status ?? 1)",
    "",
  ].join("\n")
}

function pauseAfterCreateScript(realDocker: string, markerPath: string): string {
  return [
    `#!${process.execPath}`,
    `import { writeFileSync } from ${JSON.stringify("node:fs")}`,
    `import { spawnSync } from ${JSON.stringify("node:child_process")}`,
    "const argv = process.argv.slice(2)",
    `const result = spawnSync(${JSON.stringify(realDocker)}, argv, { encoding: 'utf8', env: process.env })`,
    "if (result.error) throw result.error",
    "process.stdout.write(result.stdout ?? '')",
    "process.stderr.write(result.stderr ?? '')",
    "if (result.status !== 0) process.exit(result.status ?? 1)",
    "if (argv[0] === 'create') {",
    `  writeFileSync(${JSON.stringify(markerPath)}, JSON.stringify({ wrapperPid: process.pid, containerId: result.stdout.trim() }))`,
    "  setInterval(() => {}, 1000)",
    "} else {",
    "  process.exit(0)",
    "}",
    "",
  ].join("\n")
}

function pauseBeforeCleanupScript(realDocker: string, markerPath: string): string {
  return [
    `#!${process.execPath}`,
    `import { writeFileSync } from ${JSON.stringify("node:fs")}`,
    `import { spawnSync } from ${JSON.stringify("node:child_process")}`,
    "const argv = process.argv.slice(2)",
    "if (argv[0] === 'container' && argv[1] === 'rm') {",
    `  writeFileSync(${JSON.stringify(markerPath)}, JSON.stringify({ wrapperPid: process.pid, containerId: argv.at(-1) }))`,
    "  setInterval(() => {}, 1000)",
    "} else {",
    `  const result = spawnSync(${JSON.stringify(realDocker)}, argv, { stdio: 'inherit', env: process.env })`,
    "  if (result.error) throw result.error",
    "  process.exit(result.status ?? 1)",
    "}",
    "",
  ].join("\n")
}

async function waitForCreateMarker(
  path: string,
): Promise<Readonly<{ wrapperPid: number; containerId: string }>> {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    try {
      const marker = JSON.parse(await readFile(path, "utf8")) as Readonly<{
        wrapperPid: number
        containerId: string
      }>
      if (Number.isSafeInteger(marker.wrapperPid) && /^[a-f0-9]{12,64}$/.test(marker.containerId))
        return marker
    } catch {
      // The real Docker create call has not returned yet.
    }
    await delay(50)
  }
  throw new Error("Docker create wrapper did not report its owned container")
}
