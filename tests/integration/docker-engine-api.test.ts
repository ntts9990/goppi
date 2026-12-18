import { execFile, spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { readFileSync } from "node:fs"
import { readdir, readFile, realpath } from "node:fs/promises"
import { promisify } from "node:util"

import { expect, it, vi } from "vitest"

import {
  captureDockerDaemonSession,
  resolveDockerExecutable,
  resumeDockerDaemonSession,
} from "../../src/runtime/docker-cli.js"
import {
  LABEL_ATTEMPT,
  LABEL_MANAGED,
  LABEL_OWNER,
  LABEL_PROJECT,
  LABEL_REQUEST,
  LABEL_ROLE,
  ownedLabelArgs,
} from "../../src/runtime/docker-container-ops.js"
import {
  createDockerEngineContainer,
  openDockerEngineConnection,
  startDockerEngineContainer,
} from "../../src/runtime/docker-engine-api.js"
import type { DockerReservationV5 } from "../../src/runtime/docker-store.js"
import {
  checkTaskWorldPiGatewayInspection,
  taskWorldPiGatewayContainerSpec,
  taskWorldPiGatewayCreateArgv,
} from "../../src/runtime/task-world-pi-attempt.js"

const execFileAsync = promisify(execFile)
const enabled = process.env["GOPPI_DOCKER_TESTS"] === "1"
const testDocker = enabled ? it : it.skip
const limits = { timeoutMs: 30_000 }
const SYNTHETIC = `goppi-synthetic-key-${randomBytes(12).toString("hex")}`
const fixtureReservation = (
  JSON.parse(
    readFileSync(
      new URL("../runtime/task-world-pi-inspection.fixture.json", import.meta.url),
      "utf8",
    ),
  ) as Readonly<{ reservation: DockerReservationV5 }>
).reservation

/**
 * The argv and environment of host processes, by PID. On Linux, where procps `ps` has no BSD
 * `-E`, every `/proc/<pid>/cmdline` is world-readable while `environ` needs the owner or ptrace
 * access (proc(5)), so `environment` is null where it is not readable; a process that exits
 * during the walk is skipped. Elsewhere `ps -axEww` lists every argv with the environment of this
 * user's processes appended, in `argv`.
 */
async function hostProcesses(): Promise<
  ReadonlyMap<number, Readonly<{ argv: string; environment: string | null }>>
> {
  const processes = new Map<number, Readonly<{ argv: string; environment: string | null }>>()
  if (process.platform !== "linux") {
    const listed = await execFileAsync("ps", ["-axEww", "-o", "pid=,command="], {
      maxBuffer: 64 * 1024 * 1024,
    })
    for (const line of listed.stdout.split("\n")) {
      const match = /^\s*(\d+) (.*)$/u.exec(line)
      if (match !== null)
        processes.set(Number(match[1]), { argv: match[2] ?? "", environment: null })
    }
    return processes
  }
  const gone = (cause: unknown) => {
    const code = (cause as NodeJS.ErrnoException).code
    return code === "ENOENT" || code === "ESRCH"
  }
  for (const name of await readdir("/proc")) {
    if (!/^\d+$/u.test(name)) continue
    let argv: string
    try {
      argv = await readFile(`/proc/${name}/cmdline`, "latin1")
    } catch (cause) {
      if (gone(cause)) continue
      throw cause
    }
    let environment: string | null = null
    try {
      environment = await readFile(`/proc/${name}/environ`, "latin1")
    } catch (cause) {
      if (!gone(cause) && (cause as NodeJS.ErrnoException).code !== "EACCES") throw cause
    }
    processes.set(Number(name), { argv, environment })
  }
  return processes
}

/** Docker's own identity and clock fields, and `[]` against `null`, which mean the same. */
function comparable(inspection: Record<string, unknown>): unknown {
  const value = structuredClone(inspection) as Record<string, Record<string, unknown>>
  for (const key of ["Id", "Created", "Name"]) delete value[key]
  delete value["Config"]?.["Hostname"]
  return JSON.parse(JSON.stringify(value), (_key, field: unknown) =>
    Array.isArray(field) && field.length === 0 ? null : field,
  )
}

testDocker(
  "creates the gateway over the Engine API as the CLI does, with the key only in its environment",
  async () => {
    const executable = resolveDockerExecutable(process.env["GOPPI_DOCKER_EXECUTABLE"] ?? "docker")
    if (executable === null) throw new Error("DOCKER_EXECUTABLE_MISSING")
    const docker = async (argv: readonly string[]) =>
      (await execFileAsync(executable, [...argv], { maxBuffer: 16 * 1024 * 1024 })).stdout
    const inspect = async (id: string) =>
      (JSON.parse(await docker(["container", "inspect", id])) as Record<string, unknown>[])[0] ?? {}
    const prefix = `goppi-tr3e-${randomBytes(4).toString("hex")}`
    const volume = `${prefix}-vol`
    const remoteContext = `${prefix}-remote`
    const containers = [`${prefix}-cli`, `${prefix}-api`, `${prefix}-key`]
    const captured = await captureDockerDaemonSession({ executable, ...limits })
    if (captured.kind !== "ready") throw new Error(captured.code)
    const session = captured.session
    try {
      await docker(["volume", "create", volume])
      const reservation = (name: string): DockerReservationV5 => ({
        ...fixtureReservation,
        volume_name: volume,
        gateway: { ...fixtureReservation.gateway, container_name: name },
      })
      const labelArgs = ownedLabelArgs(
        fixtureReservation.attempt_id,
        fixtureReservation.request_digest,
        fixtureReservation.owner.instance_id,
        fixtureReservation.project_scope_id,
        "gateway",
      )
      const labels = {
        [LABEL_MANAGED]: "true",
        [LABEL_ATTEMPT]: fixtureReservation.attempt_id,
        [LABEL_REQUEST]: fixtureReservation.request_digest,
        [LABEL_OWNER]: fixtureReservation.owner.instance_id,
        [LABEL_PROJECT]: fixtureReservation.project_scope_id,
        [LABEL_ROLE]: "gateway",
      }

      // The v5 CLI create and the Engine create of one gateway, neither holding a secret.
      const cliId = (
        await docker(taskWorldPiGatewayCreateArgv(reservation(`${prefix}-cli`), labelArgs, []))
      ).trim()
      const opened = await openDockerEngineConnection({ session, ...limits })
      if (opened.kind !== "ready") throw new Error(opened.code)
      const apiReservation = reservation(`${prefix}-api`)
      const api = await createDockerEngineContainer(
        opened.connection,
        taskWorldPiGatewayContainerSpec(apiReservation, labels, {}),
        limits,
      )
      if (api.kind !== "created") throw new Error(JSON.stringify(api))
      const apiInspection = await inspect(api.id)
      expect(comparable(apiInspection)).toEqual(comparable(await inspect(cliId)))
      // The v5 gateway isolation gate accepts the Engine-created container unchanged.
      expect(
        checkTaskWorldPiGatewayInspection([apiInspection], apiReservation, api.id, {}),
      ).not.toBeNull()

      // A synthetic key reaches the started container's environment and nothing else.
      const keyed = await createDockerEngineContainer(
        opened.connection,
        {
          ...taskWorldPiGatewayContainerSpec(reservation(`${prefix}-key`), labels, {
            EXAMPLE_PROVIDER_API_KEY: SYNTHETIC,
          }),
          cmd: [
            "-e",
            "console.log(process.env.EXAMPLE_PROVIDER_API_KEY.length); setTimeout(() => {}, 20000)",
          ],
          mounts: [],
        },
        limits,
      )
      if (keyed.kind !== "created") throw new Error(JSON.stringify(keyed))
      const started = await startDockerEngineContainer(opened.connection, keyed.id, limits)
      expect(started).toEqual({ kind: "started" })
      // No host process argv or environment holds it, except the keyed container's own
      // environment. A Docker CLI follows the keyed container during the walk, so the walk must
      // read it and this process, not merely find nothing; on Linux it must also read the argv of
      // the container's process, which another user (the daemon's) owns.
      const follower = spawn(executable, ["logs", "--follow", keyed.id], { stdio: "ignore" })
      const followerExit = new Promise((resolve) => {
        follower.once("error", resolve)
        follower.once("exit", resolve)
      })
      try {
        const keyedPid =
          process.platform === "linux"
            ? ((await inspect(keyed.id))["State"] as { Pid: number }).Pid
            : null
        const processes = await hostProcesses()
        expect(processes.has(process.pid)).toBe(true)
        expect(processes.has(follower.pid ?? -1)).toBe(true)
        const own = processes.get(process.pid)
        expect(`${own?.argv}${own?.environment}`).toContain("PATH=")
        if (keyedPid !== null)
          expect(
            processes.get(keyedPid)?.argv ?? "",
            `container process ${keyedPid} argv`,
          ).toContain("process.env.EXAMPLE_PROVIDER_API_KEY.length")
        for (const [pid, { argv, environment }] of processes) {
          expect(argv.includes(SYNTHETIC), `process ${pid} argv`).toBe(false)
          if (pid !== keyedPid)
            expect(environment?.includes(SYNTHETIC) ?? false, `process ${pid} environment`).toBe(
              false,
            )
        }
      } finally {
        follower.kill()
        await followerExit
      }
      const environment = ((await inspect(keyed.id))["Config"] as { Env: string[] }).Env
      expect(environment).toContain(`EXAMPLE_PROVIDER_API_KEY=${SYNTHETIC}`)
      const logs = await execFileAsync(executable, ["logs", keyed.id])
      expect(`${logs.stdout}${logs.stderr}`).not.toContain(SYNTHETIC)
      expect(JSON.stringify([opened, api, keyed, started])).not.toContain(SYNTHETIC)

      // The `default` context names `/var/run/docker.sock`: on Docker Desktop a root-owned link to
      // this user's socket, on a native Linux daemon that socket itself. Where it is the bound
      // context's socket, the trusted walk resolves `default` to it. A runner whose bound context
      // is another daemon (setup-docker-action) reports the check as not applicable.
      const defaultSocket = await realpath("/var/run/docker.sock").catch(() => null)
      if (defaultSocket === opened.connection.socketPath) {
        const viaDefault = await openDockerEngineConnection({
          session: resumeDockerDaemonSession(executable, {
            context_name: "default",
            engine_id: session.binding.engine_id,
          }),
          ...limits,
        })
        expect(viaDefault.kind === "ready" && viaDefault.connection.socketPath).toBe(
          opened.connection.socketPath,
        )
      } else
        console.info(
          `default context check not applicable: /var/run/docker.sock is ${defaultSocket ?? "absent"}, the bound socket is ${opened.connection.socketPath}`,
        )

      // Select the remote context explicitly, so the runner's DOCKER_HOST cannot override it.
      // The remote endpoint must be refused before any Engine contact.
      await docker(["context", "create", remoteContext, "--docker", "host=tcp://127.0.0.1:1"])
      vi.stubEnv("DOCKER_CONTEXT", remoteContext)
      try {
        const remote = await openDockerEngineConnection({
          session: resumeDockerDaemonSession(executable, {
            context_name: remoteContext,
            engine_id: session.binding.engine_id,
          }),
          ...limits,
        })
        expect(remote).toEqual({ kind: "refused", code: "DOCKER_ENGINE_ENDPOINT_UNSUPPORTED" })
      } finally {
        vi.unstubAllEnvs()
      }
      // Asked the way Goppi asks, not through this process's environment: a runner that sets
      // DOCKER_HOST makes a plain `docker context show` print `default` whatever is current.
      const after = await captureDockerDaemonSession({ executable, ...limits })
      if (after.kind !== "ready") throw new Error(after.code)
      expect(after.session.binding.context_name).toBe(session.binding.context_name)
    } finally {
      await docker(["container", "rm", "--force", ...containers]).catch(() => undefined)
      await docker(["volume", "rm", "--force", volume]).catch(() => undefined)
      await docker(["context", "rm", "--force", remoteContext]).catch(() => undefined)
    }
    const leftover = await docker(["ps", "--all", "--quiet", "--filter", `name=${prefix}`])
    expect(leftover.trim()).toBe("")
    const contexts = await docker(["context", "ls", "--format", "{{.Name}}"])
    expect(contexts.split("\n")).not.toContain(remoteContext)
  },
  120_000,
)
