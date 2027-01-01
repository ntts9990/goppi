import { mkdtemp, realpath, rm } from "node:fs/promises"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { sealApplicationCommandResult } from "../../src/application/command-contracts.js"
import { renderApplicationCommand } from "../../src/application/command-presentation.js"
import { runLocalDockerCycle } from "../../src/application/live-execution/cycle.js"
import { loadAuthenticatedLocalRunView } from "../../src/application/live-execution/run-view.js"
import { runLocalAaPair } from "../../src/application/local-aa/service.js"
import {
  type PrivateDataAccess,
  privateDataAccessLine,
  runnerPrivateDataAccess,
  runPrivateDataAccess,
  worstPrivateDataAccess,
} from "../../src/contracts/private-data-access.js"
import { createFakeDockerPi } from "../runtime/fake-docker-pi.js"
import { HOST_TEMPORARY_ROOT } from "../support/host-temporary-root.mjs"
import {
  DOCKER_CYCLE_CREDENTIAL,
  DOCKER_PLAN_IMAGE,
  prepareDockerPiCycle,
} from "./live-execution/docker-cycle-fixture.js"
import { AA_NODE_IMAGE, createAaServiceFixture } from "./local-aa/service-fixtures.js"

const roots = new Set<string>()
// The fake Docker CLI is a Node script.
const describeFake = process.platform === "win32" ? describe.skip : describe

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

const observation = (schema: string, operation = "runner") => ({ operation, receipt: { schema } })
const DOCKER = "goppi.docker_process_receipt.v1"
const NATIVE = "goppi.native_process_receipt.v2"

describe("the private data access of a run", () => {
  it.each<[string, Parameters<typeof runPrivateDataAccess>[0], PrivateDataAccess]>([
    ["a native run", { backend: "native", observations: [observation(NATIVE)] }, "possible"],
    ["a native run without a receipt", { backend: "native", observations: [] }, "possible"],
    ["a Docker run", { backend: "docker", observations: [observation(DOCKER)] }, "blocked"],
    ["a Docker run of an old record", { observations: [observation(DOCKER)] }, "blocked"],
    ["a Docker run without a receipt", { backend: "docker", observations: [] }, "unknown"],
    [
      "a Docker run with only a verifier receipt",
      { backend: "docker", observations: [observation(DOCKER, "verifier")] },
      "unknown",
    ],
    [
      "a receipt that this version does not know",
      {
        backend: "docker",
        observations: [observation(DOCKER), observation("goppi.docker_process_receipt.v2")],
      },
      "unknown",
    ],
    [
      "native and Docker receipts in one comparison",
      { backend: "docker", observations: [observation(DOCKER), observation(NATIVE)] },
      "possible",
    ],
  ])("reads %s", (_name, run, expected) => {
    expect(runPrivateDataAccess(run)).toBe(expected)
  })

  it("shows the worst value of a comparison, and unknown for nothing", () => {
    expect(worstPrivateDataAccess(["blocked", "unknown", "possible"])).toBe("possible")
    expect(worstPrivateDataAccess(["blocked", "unknown"])).toBe("unknown")
    expect(worstPrivateDataAccess(["blocked", "blocked"])).toBe("blocked")
    expect(worstPrivateDataAccess([])).toBe("unknown")
    expect(runnerPrivateDataAccess("goppi.native_process_receipt.v1")).toBe("possible")
    expect(runnerPrivateDataAccess("")).toBe("unknown")
  })

  it("names Docker only where Goppi has a Docker route", () => {
    const line = (command: "cycle" | "aa" | "baseline", profile?: string) =>
      privateDataAccessLine("possible", { command, profile })
    expect(line("cycle", "pi_1_8_0")).toContain("goppi cycle --docker-plan")
    expect(line("aa")).toContain("Docker A/A plan")
    expect(line("baseline", "pi_1_8_0")).not.toMatch(/docker/i)
    for (const command of ["cycle", "baseline"] as const) {
      expect(line(command, "claude_code_2_1_341_native")).not.toMatch(/docker/i)
      expect(line(command, "claude_code_2_1_341_native")).toContain("turned off the tools")
    }
    expect(privateDataAccessLine(undefined, { command: "cycle" })).toContain("unknown")
    for (const access of ["possible", "unknown", "blocked"] as const)
      expect(privateDataAccessLine(access, { command: "cycle" })).not.toMatch(/isolat/i)
  })
})

describeFake("the containers behind `blocked` (fake Docker CLI)", () => {
  it("gives a runner container of goppi cycle only the harness copy", async () => {
    const root = await realpath(await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-data-access-")))
    roots.add(root)
    const project = await mkdtemp(join(root, "project-"))
    const { plan } = await prepareDockerPiCycle(project)
    const fake = await fakeDocker(root, DOCKER_PLAN_IMAGE)

    await runLocalDockerCycle({
      forSelfImprovementGate: true,
      projectRoot: project,
      plan,
      runAlias: "blocked-run",
      dockerExecutable: fake.executable,
      resolveCredential: async () => ({ EXAMPLE_PROVIDER_API_KEY: DOCKER_CYCLE_CREDENTIAL }),
    })

    expectOnlyHarnessCopies(await createCalls(fake), project)
    const { view } = await loadAuthenticatedLocalRunView(project, "blocked-run", "cycle")
    expect(view.private_data_access).toBe("blocked")
    const text = renderApplicationCommand(
      sealApplicationCommandResult({
        schema: "goppi.command_result.v1",
        command: "cycle",
        status: "success",
        code: "COMMAND_COMPLETED",
        exit_code: 0,
        data: view,
        human_review: "required",
        merge_authorized: false,
        revert_authorized: false,
      }),
    )
    expect(text.match(/^Private data access: blocked\./gm)).toHaveLength(1)
    const report = await loadAuthenticatedLocalRunView(project, "blocked-run", "report")
    expect(report.view.markdown?.match(/^- Private data access: blocked\./gm)).toHaveLength(1)
  }, 120_000)

  it("gives a runner container of goppi aa only the harness copy", async () => {
    const fixture = await createAaServiceFixture()
    roots.add(fixture.root)
    const root = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-data-access-"))
    roots.add(root)
    const fake = await fakeDocker(root, AA_NODE_IMAGE)

    const summary = await runLocalAaPair({
      forSelfImprovementGate: true,
      projectRoot: fixture.root,
      plan: fixture.plan,
      alias: "blocked-aa",
      dockerExecutable: fake.executable,
    })

    expectOnlyHarnessCopies(await createCalls(fake), await realpath(fixture.root))
    expect(summary.private_data_access).toBe("blocked")
  }, 120_000)

  it("says unknown for goppi aa when no container started", async () => {
    const fixture = await createAaServiceFixture()
    roots.add(fixture.root)

    const summary = await runLocalAaPair({
      forSelfImprovementGate: true,
      projectRoot: fixture.root,
      plan: fixture.plan,
      alias: "nothing-started",
      dockerExecutable: join(fixture.root, "no-docker-here"),
    })

    expect(summary).toMatchObject({
      complete_pairs: 0,
      execution_assurance: { started_runner_attempts: 0 },
      private_data_access: "unknown",
    })
  }, 120_000)
})

const fakeDocker = (root: string, image: string) =>
  createFakeDockerPi(
    root,
    { [image]: { id: `sha256:${"1".repeat(64)}`, env: ["PATH=/usr/local/bin:/usr/bin:/bin"] } },
    { journal: join(root, "no-journal") },
  )

async function createCalls(
  fake: Awaited<ReturnType<typeof fakeDocker>>,
): Promise<readonly (readonly string[])[]> {
  return (await fake.calls()).flatMap(({ argv }) => (argv[0] === "create" ? [argv] : []))
}

/**
 * The options that Goppi gives to `docker create`. None but `--mount` puts a host file there. A new
 * option of `docker create` must be added to the list that a person reviewed.
 */
const REVIEWED_OPTIONS = new Set([
  "--cap-drop",
  "--cpus",
  "--entrypoint",
  "--env",
  "--interactive",
  "--label",
  "--log-driver",
  "--log-opt",
  "--memory",
  "--mount",
  "--name",
  "--network",
  "--pids-limit",
  "--pull",
  "--read-only",
  "--security-opt",
  "--tmpfs",
  "--user",
  "--workdir",
])

/**
 * The names that a runner container gets from Goppi: `CI`, and the provider key that the plan of the
 * test names. A value in the argument, such as `NAME=value`, is not in the list either.
 */
const REVIEWED_ENVIRONMENT = new Set(["CI", "EXAMPLE_PROVIDER_API_KEY"])

function expectOnlyHarnessCopies(calls: readonly (readonly string[])[], project: string): void {
  const mounts = calls.map((argv) => {
    // The options end at the image; what follows are the arguments of the program.
    const options = argv.slice(
      1,
      argv.indexOf(argv.find((item) => item.includes("@sha256:")) ?? ""),
    )
    expect(options.filter((item) => item.startsWith("-") && !REVIEWED_OPTIONS.has(item))).toEqual(
      [],
    )
    const environment = options.filter((_, index) => options[index - 1] === "--env")
    expect(environment.filter((name) => !REVIEWED_ENVIRONMENT.has(name))).toEqual([])
    expect(["none", "bridge"]).toContain(options[options.indexOf("--network") + 1])
    const mount = options.filter((_, index) => options[index - 1] === "--mount")
    // No other argument names the project.
    expect(argv.filter((item) => item.includes(project) && !mount.includes(item))).toEqual([])
    return mount
  })
  const harness = mounts.flat()
  expect(harness.length).toBeGreaterThan(0)
  for (const mount of mounts) expect(mount.length).toBeLessThanOrEqual(1)
  for (const mount of harness) {
    const [, source, rest] = /^type=bind,"src=([^"]+)",(.+)$/.exec(mount) ?? []
    expect(rest).toBe("dst=/goppi/harness,readonly")
    expect(source?.startsWith(`${project}/`)).toBe(true)
    expect(source?.slice(project.length)).toMatch(
      /^\/\.goppi\/workspaces\/[A-Za-z0-9._-]+\/(?:baseline|candidate)$/,
    )
  }
}
