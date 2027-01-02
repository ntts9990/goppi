import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createBaselineExecuteOutput } from "../../src/application/baseline-discovery/command-output.js"
import { renderBaselineDiscovery } from "../../src/application/baseline-discovery/presentation.js"
import { executeBaselineDiscovery } from "../../src/application/baseline-discovery/service.js"
import { checkPreparedBaselineVerifierControls } from "../../src/application/baseline-discovery/verifier-control-service.js"
import type { ApplicationCommandRequest } from "../../src/application/command-contracts.js"
import { initializeProject } from "../../src/application/init.js"
import { createLocalDockerCommandPort } from "../../src/application/live-execution/command.js"
import { fillLocalExampleApproval } from "../../src/application/live-execution/example.js"
import { loadLocalRunReservation } from "../../src/application/live-execution/run-store.js"
import { runLocalAaPair } from "../../src/application/local-aa/index.js"
import { assignSplit } from "../../src/evalset/split.js"
import {
  createPiBaseline,
  prepareDeterministicBaseline,
  withVerifierCode,
} from "./baseline-discovery-fixture.js"
import { createNativeAaFixture } from "./local-aa/native-fixtures.js"

const RUNNER = "harness/tools/task-runner.mjs"
const REFUSED = { code: "HARNESS_IMPORT_OUTSIDE" }
const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

/** Installs a package in the project, as npm does. */
async function installInProject(root: string): Promise<void> {
  const directory = join(root, "node_modules/tiny-add")
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, "package.json"), '{"name":"tiny-add","type":"module"}')
  await writeFile(join(directory, "index.js"), "export const add = (a, b) => a + b")
}

async function importInRunner(root: string): Promise<void> {
  await installInProject(root)
  const path = join(root, RUNNER)
  await writeFile(path, `import "tiny-add"\n${await readFile(path, "utf8")}`)
}

function request(
  root: string,
  command: ApplicationCommandRequest["command"],
  args: readonly string[],
): ApplicationCommandRequest {
  return {
    schema: "goppi.command_request.v1",
    command,
    args,
    format: "json",
    host: { kind: "pi_extension", trusted: true, has_ui: true },
    system: { cwd: root, env: {}, node_version: process.versions.node, platform: process.platform },
  }
}

/**
 * Leaves one case for the first stage of a cycle, and one held-out case. A cycle starts a runner
 * and a verifier process for each answer, one after another. The 12 cases of the example need 48,
 * which took 60 s on two CPUs and up to 119 s on busy ones.
 */
async function keepTwoCases(directory: string): Promise<void> {
  const read = async (name: string) => JSON.parse(await readFile(join(directory, name), "utf8"))
  const write = (name: string, value: unknown) =>
    writeFile(join(directory, name), JSON.stringify(value))
  const evalset = await read("evalset-authoring.json")
  const cases = ["explore", "confirm"].map((split) =>
    evalset.cases.find(
      (item: { case_id: string }) => assignSplit(item.case_id, evalset.split_policy) === split,
    ),
  )
  await write("evalset-authoring.json", { ...evalset, cases })
  const approval = await read("evalset-approval.json")
  const case_ids = cases.map((item) => item.case_id)
  await write("evalset-approval.json", { ...approval, case_ids })
  const plan = await read("native-plan-authoring.json")
  const policy = plan.measurement_policy
  const fixed_horizon = { ...policy.fixed_horizon, minimum_pairs: 1, alpha: 0.49 }
  await write("native-plan-authoring.json", {
    ...plan,
    measurement_policy: { ...policy, fixed_horizon },
  })
}

/** The example project with a package, ready for one `goppi cycle`. */
async function prepareCycle(
  change: Readonly<{
    proposal?: (proposal: { target: { replacement: string } }) => void
    verifierCode?: (code: string) => string
    twoCases?: boolean
  }>,
) {
  const root = await mkdtemp(join(tmpdir(), "goppi-harness-imports-"))
  roots.push(root)
  const port = createLocalDockerCommandPort({
    resolveCredential: vi.fn(async () => ({})),
    dockerExecutable: "/never-access-docker",
  })
  const run = (command: ApplicationCommandRequest["command"], args: readonly string[]) =>
    port(request(root, command, args))
  const base = ".goppi/examples/local/better"
  await run("init", ["example", "--scenario", "better"])
  await initializeProject(root, "./harness")
  await installInProject(root)
  await fillLocalExampleApproval(root, {
    scenario: "better",
    approval: { reviewer_id: "imports-test", decided_at: "2026-10-08T00:00:00.000Z" },
  })
  if (change.twoCases) await keepTwoCases(join(root, base))
  const proposalPath = join(root, base, "proposal-import.json")
  const proposal = JSON.parse(await readFile(proposalPath, "utf8"))
  change.proposal?.(proposal)
  await writeFile(proposalPath, JSON.stringify(proposal))
  const planPath = join(root, base, "native-plan-authoring.json")
  const plan = JSON.parse(await readFile(planPath, "utf8"))
  await writeFile(planPath, JSON.stringify(withVerifierCode(plan, change.verifierCode)))
  const draft = "synthetic-local-better-v1"
  for (const [command, args] of [
    ["evalset", ["draft", "--spec", `${base}/evalset-authoring.json`]],
    ["evalset", ["approve", "--draft", draft, "--spec", `${base}/evalset-approval.json`]],
    ["propose", ["import", "--spec", `${base}/proposal-import.json`]],
    [
      "config",
      [
        "plan",
        "seal",
        "--for-self-improvement-gate",
        "--spec",
        `${base}/native-plan-authoring.json`,
      ],
    ],
  ] as const)
    expect(await run(command, args)).toMatchObject({ status: "success" })
  const plan_id = "synthetic-local-better-proposal-v1-native-plan"
  return {
    root,
    cycle: (...options: readonly string[]) =>
      run("cycle", [
        "--plan",
        plan_id,
        "--for-self-improvement-gate",
        "--run",
        "imports",
        ...options,
      ]),
  }
}

async function expectNoAttempt(root: string): Promise<void> {
  await expect(access(join(root, ".goppi/native-attempts"))).rejects.toMatchObject({
    code: "ENOENT",
  })
}

// The copy of a harness is outside the project, so an import from the project fails there. That
// failure must not become a result about the harness.
describe("a harness that imports a package of the project", () => {
  it("is refused by goppi cycle before the run alias is reserved, when only the candidate imports", async () => {
    const { root, cycle } = await prepareCycle({
      proposal: (proposal) => {
        proposal.target.replacement =
          '  const { add } = await import("tiny-add")\n  const answer = add(task.left, task.right)'
      },
    })
    expect(await cycle()).toMatchObject({
      status: "refused",
      exit_code: 3,
      data: {
        failure_code: "HARNESS_IMPORT_OUTSIDE",
        remediation: expect.stringContaining(`"tiny-add" in ${RUNNER}`),
      },
    })
    await expect(loadLocalRunReservation(root, "imports")).rejects.toThrow()
    await expectNoAttempt(root)
  }, 60_000)

  it("is refused by an A/A run", async () => {
    const { root, plan } = await createNativeAaFixture()
    roots.push(root)
    await importInRunner(root)
    await expect(
      runLocalAaPair({
        forSelfImprovementGate: true,
        projectRoot: root,
        plan,
        alias: "imports",
        dockerExecutable: "/none",
      }),
    ).rejects.toMatchObject(REFUSED)
    await expectNoAttempt(root)
  }, 60_000)

  it("is refused by a baseline before it uses the one-use grant", async () => {
    const { fixture, execution } = await prepareDeterministicBaseline("imports", {
      prepareHarness: importInRunner,
    })
    roots.push(fixture.root)
    await expect(executeBaselineDiscovery(execution)).rejects.toMatchObject({
      ...REFUSED,
      context: { remediation: expect.stringContaining("For a baseline, make a new plan") },
    })
    await expect(
      access(join(fixture.root, ".goppi/baseline-discoveries/imports/grant-consumption.json")),
    ).rejects.toMatchObject({ code: "ENOENT" })
  }, 60_000)

  it("is refused by a baseline with a Pi extension, also when the extension catches the failure", async () => {
    const extension = "harness/tools/add.ts"
    let project = ""
    await expect(
      createPiBaseline("imports", [{}], undefined, {
        extensions: [extension],
        prepareHarness: async (root) => {
          roots.push(root)
          project = root
          await installInProject(root)
          await writeFile(
            join(root, extension),
            'export default async () => { try { await import("tiny-add") } catch {} }\n',
          )
        },
      }),
    ).rejects.toMatchObject(REFUSED)
    await expect(
      access(join(project, ".goppi/baseline-discoveries/imports/grant-consumption.json")),
    ).rejects.toMatchObject({ code: "ENOENT" })
  }, 60_000)
})

const VERIFIER_REFUSED = { code: "VERIFIER_IMPORT_OUTSIDE" }
const importInVerifier = (code: string) => `require("tiny-add")\n${code}`
const NO_VERDICT =
  /The verifier gave no usable verdict for (\d+) answers:[\s\S]*baseline prepare with a new run alias/u

// 0.0.5 ran the verifier in the project. Outside it, each grading fails after the model was paid.
describe("a verifier that uses a package of the project", () => {
  it("is refused by goppi cycle before the run alias is reserved", async () => {
    const { root, cycle } = await prepareCycle({ verifierCode: importInVerifier })
    expect(await cycle()).toMatchObject({
      status: "refused",
      exit_code: 3,
      data: {
        failure_code: "VERIFIER_IMPORT_OUTSIDE",
        remediation: expect.stringContaining('"tiny-add" in the verifier code'),
      },
    })
    await expect(loadLocalRunReservation(root, "imports")).rejects.toThrow()
    await expectNoAttempt(root)
  }, 60_000)

  it("is refused by an A/A run", async () => {
    const { root, plan } = await createNativeAaFixture()
    roots.push(root)
    await installInProject(root)
    const changed = withVerifierCode(plan, importInVerifier)
    await expect(
      runLocalAaPair({
        forSelfImprovementGate: true,
        projectRoot: root,
        plan: changed,
        alias: "v",
        dockerExecutable: "/none",
      }),
    ).rejects.toMatchObject(VERIFIER_REFUSED)
    await expectNoAttempt(root)
  }, 60_000)

  it("is refused by a baseline before it uses the one-use grant", async () => {
    const { fixture, execution } = await prepareDeterministicBaseline("verifier", {
      prepareHarness: installInProject,
      verifierCode: importInVerifier,
    })
    roots.push(fixture.root)
    await expect(executeBaselineDiscovery(execution)).rejects.toMatchObject(VERIFIER_REFUSED)
    await expect(
      access(join(fixture.root, ".goppi/baseline-discoveries/verifier/grant-consumption.json")),
    ).rejects.toMatchObject({ code: "ENOENT" })
    await expectNoAttempt(fixture.root)
  }, 60_000)

  it("is refused by a verifier check, also when a result of the same suite is stored", async () => {
    // Given: a stored result, as from a version that ran the verifier in the project
    const { fixture, preparation } = await prepareDeterministicBaseline("stored", {
      verifierCode: (code) => `try { require("tiny-add") } catch {}\n${code}`,
    })
    const { root } = fixture
    roots.push(root)
    const check = async (suite: string) => {
      const specPath = `.goppi/authoring/${suite}.json`
      await mkdir(join(root, ".goppi/authoring"), { recursive: true, mode: 0o700 })
      const controls = [true, false].map((value) => ({
        control_id: `known-${value}`,
        case_id: preparation.approved.explore_case_ids[0],
        assistant_output: `${value}-answer`,
        expected_outcome: { kind: "binary", value },
      }))
      const schema = "goppi.baseline_verifier_control_suite.v1"
      await writeFile(join(root, specPath), JSON.stringify({ schema, suite_id: suite, controls }), {
        mode: 0o600,
      })
      return checkPreparedBaselineVerifierControls({ projectRoot: root, alias: "stored", specPath })
    }
    const suites = join(root, ".goppi/baseline-discoveries/stored/verifier-controls")
    const stored = await check("before")
    expect(stored).toMatchObject({ execution_status: "completed" })
    const summary = await readFile(join(suites, "before/summary.json"), "utf8")
    await installInProject(root)
    // When, Then
    await expect(check("before")).rejects.toMatchObject(VERIFIER_REFUSED)
    await expect(check("after")).rejects.toMatchObject(VERIFIER_REFUSED)
    await expect(access(join(suites, "after"))).rejects.toMatchObject({ code: "ENOENT" })
    expect(await readFile(join(suites, "before/summary.json"), "utf8")).toBe(summary)
    await rm(join(root, "node_modules"), { recursive: true })
    expect(await check("before")).toEqual(stored)
  }, 60_000)
})

describe("the screen after a verifier gave no verdict", () => {
  it.each([
    ["stopped with an error", () => "process.exit(1)"],
    ["gave a response that is not valid", () => 'process.stdout.write("{}")'],
  ])(
    "says how many answers have none in a baseline: %s",
    async (_name, verifierCode) => {
      const { fixture, execution } = await prepareDeterministicBaseline("none", { verifierCode })
      roots.push(fixture.root)
      const result = await executeBaselineDiscovery(execution)
      const screen = renderBaselineDiscovery(createBaselineExecuteOutput(result, undefined))
      expect(NO_VERDICT.exec(screen ?? "")?.[1]).toBe(String(result.planned_cases))
    },
    60_000,
  )

  it("says it in goppi cycle", async () => {
    const { cycle } = await prepareCycle({
      verifierCode: () => "process.exit(1)",
      twoCases: true,
    })
    const { data } = await cycle("--pause-after", "same_batch")
    expect(data).toMatchObject({
      classification: "incomplete",
      next_action: expect.stringMatching(NO_VERDICT),
    })
  }, 60_000)
})
