/**
 * Drives one shipped synthetic scenario from an empty directory to a sealed run. The driving
 * itself — through the product's own CLI entry point (`runCli`), with a command service that
 * refuses every credential, an environment cut down to what Docker needs, and the approval
 * filled only for the generated example — is the product's (`src/cli/synthetic-example.ts`),
 * shared with `goppi try`. What stays here is what only this export needs:
 *
 * - **Every invocation is recorded in order**, with its exit code, so the page can print
 *   that the plan was sealed before the cycle ran instead of claiming it.
 * - **The declared criteria can be replaced before the plan is sealed**, and where they came
 *   from is carried to the page.
 * - **Every refusal is a `SameConditionError`** whose sentence ends in "nothing is written",
 *   because the alternative to refusing is a page that looks like evidence.
 *
 * This export explicitly selects the optional Docker backend, preserving its image-bound
 * plans and Docker authoring workflow.
 */

import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

import type { LocalExampleScenario } from "../../src/application/live-execution/example.js"
import {
  type CommandRecord,
  createSyntheticExampleCommandService,
  driveSyntheticExample,
  SyntheticExampleError,
  syntheticExampleEnvironment,
} from "../../src/cli/synthetic-example.js"
import { SameConditionError } from "./errors.js"

export type { CommandRecord } from "../../src/cli/synthetic-example.js"

/**
 * The approval fields the shipped example leaves as `TODO`. They are this export's, not a
 * human reviewer's, and the page says so where it prints them. The timestamp is fixed
 * rather than taken from the clock so that re-running the example does not change the
 * approval receipt digest, and with it the plan digest the page prints.
 */
export const EXPORT_APPROVAL = {
  reviewerId: "same-condition-example-export",
  decidedAt: "2026-09-10T02:00:00Z",
} as const

/**
 * Where the measurement policy this scenario sealed came from. The page prints it: a run
 * whose declared criteria were moved in from another scenario must say so beside those
 * criteria, or "the criteria were sealed before the run" reads as "the scenario ships them".
 *
 * Both paths are relative to their own project root, so the page never carries an operator's
 * absolute path.
 */
export type PolicySource =
  /** The scenario's own generated authoring file declared it. */
  | Readonly<{ kind: "own"; scenario: string; path: string }>
  /** It was read from another scenario's generated authoring file and written into this one. */
  | Readonly<{
      kind: "copied"
      fromScenario: string
      fromPath: string
      intoScenario: string
      intoPath: string
    }>

export type ScenarioRun = Readonly<{
  scenario: LocalExampleScenario
  projectRoot: string
  alias: string
  planAlias: string
  planDigest: string
  /** The seal command's own report of whether sealing contacted a model. */
  modelContacted: boolean
  /** The measurement policy the sealed plan declares, read back from the authoring file. */
  declaredPolicy: unknown
  /** Where that policy came from, which the page discloses. */
  policySource: PolicySource
  commands: readonly CommandRecord[]
}>

export type ScenarioRequest = Readonly<{
  scenario: LocalExampleScenario
  projectRoot: string
  alias: string
  /**
   * Replaces the example's own measurement policy before the plan is sealed, and seals the
   * plan at authoring v3. The shipped examples declare policy v2 only for `policy-better`,
   * so this is how a second scenario is put under the same declared criteria. The value is
   * always another scenario's own generated policy, never one written here, and it carries
   * where it came from because the page has to print that.
   */
  declaredPolicy?: Readonly<{
    value: unknown
    fromScenario: LocalExampleScenario
    fromPath: string
  }>
  /**
   * The Docker CLI the run should use. Passed through to the command port, so an operator
   * who points it at a missing binary gets a refused export rather than a silent fallback
   * to whatever `docker` is on `PATH`.
   */
  dockerExecutable?: string
}>

export async function driveScenario(request: ScenarioRequest): Promise<ScenarioRun> {
  // Handed to the command port, so an operator who points it at a missing binary gets a refused
  // export rather than a silent fallback to whatever `docker` is on `PATH`.
  const dockerExecutable = request.dockerExecutable ?? process.env["GOPPI_DOCKER_EXECUTABLE"]
  let declaredPolicy: unknown
  let run: Awaited<ReturnType<typeof driveSyntheticExample>>
  try {
    run = await driveSyntheticExample({
      scenario: request.scenario,
      backend: "docker",
      projectRoot: request.projectRoot,
      alias: request.alias,
      approval: {
        reviewer_id: EXPORT_APPROVAL.reviewerId,
        decided_at: EXPORT_APPROVAL.decidedAt,
      },
      service: createSyntheticExampleCommandService(
        dockerExecutable === undefined ? {} : { dockerExecutable },
      ),
      environment: syntheticExampleEnvironment(process.env),
      // The substitution happens here, before the plan is sealed and therefore before the run.
      // `policySource` is what makes that order readable on the page instead of only true here.
      beforeDraft: async (paths) => {
        declaredPolicy = await preparePlan(
          join(request.projectRoot, paths.docker_plan_authoring),
          request.declaredPolicy?.value,
        )
      },
    })
  } catch (cause) {
    if (cause instanceof SameConditionError) throw cause
    if (cause instanceof SyntheticExampleError && cause.invocation !== undefined) {
      throw new SameConditionError(
        `${cause.message}. The example is written only from a run that completed, so nothing is written.`,
      )
    }
    throw new SameConditionError(
      `${cause instanceof Error ? cause.message : String(cause)}; nothing is written.`,
    )
  }
  const policySource: PolicySource =
    request.declaredPolicy === undefined
      ? { kind: "own", scenario: request.scenario, path: run.paths.docker_plan_authoring }
      : {
          kind: "copied",
          fromScenario: request.declaredPolicy.fromScenario,
          fromPath: request.declaredPolicy.fromPath,
          intoScenario: request.scenario,
          intoPath: run.paths.docker_plan_authoring,
        }

  return {
    scenario: request.scenario,
    projectRoot: request.projectRoot,
    alias: request.alias,
    planAlias: run.planAlias,
    planDigest: run.planDigest,
    modelContacted: run.modelContacted,
    declaredPolicy,
    policySource,
    commands: run.commands,
  }
}

/** Returns the measurement policy the plan will be sealed with, after any replacement. */
async function preparePlan(path: string, declaredPolicy: unknown): Promise<unknown> {
  const authoring = await readJson(path)
  if (declaredPolicy === undefined) {
    const own = authoring["measurement_policy"]
    if (own === undefined) {
      throw new SameConditionError(`${path} declares no measurement_policy; nothing is written.`)
    }
    return own
  }
  await writeJson(path, {
    ...authoring,
    schema: "goppi.local_docker_cycle_plan_authoring.v3",
    measurement_policy: declaredPolicy,
  })
  return declaredPolicy
}

async function readJson(path: string): Promise<Record<string, unknown>> {
  let text: string
  try {
    text = await readFile(path, "utf8")
  } catch (cause) {
    throw new SameConditionError(
      `cannot read ${path}: ${cause instanceof Error ? cause.message : String(cause)}. ` +
        "Nothing is written.",
    )
  }
  const parsed: unknown = JSON.parse(text)
  if (typeof parsed !== "object" || parsed === null) {
    throw new SameConditionError(`${path} is not a JSON object; nothing is written.`)
  }
  return parsed as Record<string, unknown>
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, JSON.stringify(value), { mode: 0o600 })
}
