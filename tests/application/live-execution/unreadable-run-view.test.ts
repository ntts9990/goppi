import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

import { planEvaluationEnvelope } from "../../../src/application/agent-surface/command-results.js"
import { agentSurfaceProfile } from "../../../src/application/agent-surface/envelope.js"
import {
  type ApplicationCommandRequest,
  sealApplicationCommandResult,
} from "../../../src/application/command-contracts.js"
import { createLocalCommandPort } from "../../../src/application/live-execution/command.js"
import { runLocalNativeCycle } from "../../../src/application/live-execution/cycle.js"
import { createApplicationCommandService } from "../../../src/application/orchestration/command-service.js"
import { runCli } from "../../../src/cli/run.js"
import { preparePairedTrajectoryCycleFixture } from "./paired-trajectory-fixture.js"

type View = Readonly<Record<string, unknown>>
type Failure = Readonly<{ failure_code: string; message: string; remediation: string }>

/** What the tests put in the place of the view that goppi made, and of the failure of the run. */
const replace = vi.hoisted(() => ({
  view: undefined as ((view: View) => View) | undefined,
  failure: undefined as Failure | undefined,
  suppressNativeCycle: false,
}))

vi.mock("../../../src/application/live-execution/run-view.js", async (original) => {
  const actual =
    await original<typeof import("../../../src/application/live-execution/run-view.js")>()
  const load = actual.loadAuthenticatedLocalRunView
  return {
    ...actual,
    loadAuthenticatedLocalRunView: async (...args: Parameters<typeof load>) => {
      const loaded = await load(...args)
      return { ...loaded, view: replace.view?.(loaded.view) ?? loaded.view }
    },
  }
})
// The stored run is complete, so that `cycle` only shows it again during test assertions.
vi.mock("../../../src/application/live-execution/cycle.js", async (original) => {
  const actual = await original<typeof import("../../../src/application/live-execution/cycle.js")>()
  return {
    ...actual,
    runLocalNativeCycle: async (...args: Parameters<typeof actual.runLocalNativeCycle>) =>
      replace.suppressNativeCycle ? undefined : actual.runLocalNativeCycle(...args),
  }
})
vi.mock("../../../src/application/live-execution/run-failure.js", async (original) => {
  const actual =
    await original<typeof import("../../../src/application/live-execution/run-failure.js")>()
  return {
    ...actual,
    cycleRunFailure: (...args: Parameters<typeof actual.cycleRunFailure>) =>
      replace.failure ?? actual.cycleRunFailure(...args),
  }
})

const FIXTURE = fileURLToPath(
  new URL("../../fixtures/goppi-0.0.5-compatible-endpoint/", import.meta.url),
)
let planDigest = ""
const RUN = ["--run", "stored-paired"]
const NEXT =
  "keep the stored run and report this as a goppi defect, with the cause above. A new run can fail in the same way and can cost money."
const REMEDIATION = `K${NEXT.slice(1)}`

const without =
  (...keys: readonly string[]) =>
  (view: View): View =>
    Object.fromEntries(Object.entries(view).filter(([key]) => !keys.includes(key)))

const UNREADABLE: readonly (readonly [string, (view: View) => View, string])[] = [
  [
    "a wrong number of pairs",
    (view) => ({ ...view, accounting: { ...(view["accounting"] as View), paired: "forged" } }),
    "accounting.paired",
  ],
  ["a later schema name", (view) => ({ ...view, schema: "goppi.local_run_view.v8" }), "schema"],
  [
    "a v6 gate relabelled as a comparison",
    (view) => ({ ...view, schema: "goppi.local_run_view.v7" }),
    "comparison_rule",
  ],
  ["no schema name", without("schema"), "schema"],
  ["no schema name and no quality exit code", without("schema", "quality_exit_code"), "schema"],
  [
    "none of the three marks of a view",
    without("schema", "quality_exit_code", "command_completed"),
    "command_completed",
  ],
  [
    "the quality exit code of another classification",
    (view) => ({ ...view, classification: "rejected", quality_exit_code: 4 }),
    "quality_exit_code: the quality exit code is not the one of the classification",
  ],
  ["a run identity that is no digest", (view) => ({ ...view, run_id: "x" }), "run_id"],
  ["a run alias that is no alias", (view) => ({ ...view, run_alias: "a/b" }), "run_alias"],
  [
    "a decision that only the command result has",
    (view) => ({ ...view, merge_authorized: true }),
    "merge_authorized",
  ],
  [
    "an unknown classification",
    (view) => ({ ...view, classification: "great" }),
    "classification: missing, or a value that this goppi does not know",
  ],
  // The schema lists the values that it knows, and "better" is one of them.
  [
    "an unknown observed change",
    (view) => ({ ...view, observed_change: "great" }),
    "observed_change: ",
  ],
  [
    "an unknown comparison result",
    (view) => ({ ...view, comparison_result: "great" }),
    "comparison_result: ",
  ],
  [
    "an unknown reason of the comparison result",
    (view) => ({ ...view, comparison_result_reason: "great" }),
    "comparison_result_reason: missing, or a value that this goppi does not know",
  ],
  [
    "an unknown kind of observed effect",
    (view) => ({
      ...view,
      accounting: { ...(view["accounting"] as View), observed_effect: { status: "great" } },
    }),
    "accounting.observed_effect.status: missing, or a value that this goppi does not know",
  ],
  [
    "a field with the name of a result",
    (view) => ({ ...view, claude_code: { version: "2.1.341", improvement_observed: true } }),
    "claude_code: ",
  ],
]

let root: string

/** A private project with a stored v2-policy paused same_batch run (classification: screened). */
async function storedProject(): Promise<{ project: string; plan: string }> {
  const project = await mkdtemp(join(tmpdir(), "goppi-unreadable-view-"))
  const wasSuppressed = replace.suppressNativeCycle
  replace.suppressNativeCycle = false
  try {
    const fixture = await preparePairedTrajectoryCycleFixture(project, {
      exploreCases: 2,
      confirmCases: 1,
      repeats: 1,
    })
    await runLocalNativeCycle({
      forSelfImprovementGate: true,
      projectRoot: project,
      plan: fixture.plan,
      runAlias: "stored-paired",
      pauseAfterStage: "same_batch",
      resolveCredential: fixture.resolveCredential,
      nativeExecutor: fixture.executor,
    })
    return { project, plan: fixture.plan.content_digest }
  } finally {
    replace.suppressNativeCycle = wasSuppressed
  }
}

beforeAll(async () => {
  const created = await storedProject()
  root = created.project
  planDigest = created.plan
  replace.suppressNativeCycle = true
})
beforeEach(() => {
  replace.view = undefined
  replace.failure = undefined
  replace.suppressNativeCycle = true
})
afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

const service = createApplicationCommandService({
  executeLiveCommand: async () => {
    throw new Error("no live command")
  },
  executeLocalCommand: createLocalCommandPort({
    resolveCredential: async () => {
      throw new Error("a stored run needs no credential")
    },
  }),
})

async function goppi(...argv: string[]) {
  const output = { stdout: "", stderr: "" }
  const exitCode = await runCli(
    argv,
    {
      cwd: root,
      env: {},
      platform: "linux",
      nodeVersion: process.versions.node,
      stdout: (text) => {
        output.stdout += text
      },
      stderr: (text) => {
        output.stderr += text
      },
    },
    service,
  )
  return { exitCode, ...output }
}

async function digests(): Promise<Record<string, string>> {
  const files = await readdir(root, { recursive: true, withFileTypes: true })
  const found = files
    .filter((entry) => entry.isFile())
    .map(async (entry) => {
      const path = join(entry.parentPath, entry.name)
      return [
        path,
        createHash("sha256")
          .update(await readFile(path))
          .digest("hex"),
      ]
    })
  return Object.fromEntries((await Promise.all(found)).sort())
}

const COMMANDS: readonly (readonly [string, () => readonly string[]])[] = [
  ["gate", () => ["gate", ...RUN]],
  ["report", () => ["report", ...RUN]],
  ["measure", () => ["measure", ...RUN]],
  ["cycle", () => ["cycle", "--plan", planDigest, ...RUN]],
  ["run", () => ["run", "show", ...RUN]],
  ["run", () => ["run", "show", ...RUN, "--include-attempts"]],
]
/** No word of the view that a person or a program could take for a result. */
const RESULT_WORDS =
  /"(classification|quality_exit_code|comparison_result|observed_change|accounting|view)"|Classification:|improvement_observed|\bbetter\b/u

describe("a stored run whose view this goppi cannot read", () => {
  describe.each(UNREADABLE)("with %s", (_name, change, cause) => {
    it.each(COMMANDS)("refuses goppi %s", async (command, getArgv) => {
      const argv = getArgv()
      replace.view = change
      const before = await digests()

      const human = await goppi(...argv, "--human")
      expect(human).toMatchObject({ exitCode: 3, stderr: "" })
      const lines = human.stdout.trimEnd().split("\n")
      expect(lines).toHaveLength(4)
      expect(lines[0]).toBe(
        `goppi ${command}: the local run view cannot be read (${command === "gate" ? "command completed; quality exit 3" : "exit 3"})`,
      )
      expect(lines[1]).toMatch(/^Cause: /u)
      expect(lines[1]).toContain(cause)
      expect(lines[3]).toBe(`Next: ${NEXT}`)
      expect(human.stdout).not.toMatch(RESULT_WORDS)

      const json = await goppi(...argv, "--json")
      expect(json).toMatchObject({ exitCode: 3, stderr: human.stdout })
      expect(JSON.parse(json.stdout)).toMatchObject({
        command,
        status: "refused",
        code: "COMMAND_FAILED",
        exit_code: 3,
        data: {
          failure_code: "LOCAL_RUN_VIEW_UNREADABLE",
          causes: expect.arrayContaining([expect.stringContaining(cause)]),
          remediation: REMEDIATION,
        },
      })
      expect(json.stdout).not.toMatch(RESULT_WORDS)
      expect(await digests()).toEqual(before)
    })

    it("gives an agent no verdict for the run", async () => {
      replace.view = change
      const shown = await goppi("run", "show", ...RUN, "--json-envelope")
      expect(shown).toMatchObject({ exitCode: 3, stderr: "" })
      const read = JSON.parse(shown.stdout)
      expect(read).toMatchObject({
        operation: "run.get",
        status: "unavailable",
        verdict: null,
        error: { code: "run_read_failed" },
        subject: { data: { failure_code: "LOCAL_RUN_VIEW_UNREADABLE" } },
      })
      expect(shown.stdout).not.toMatch(RESULT_WORDS)

      const evaluated = planEvaluationEnvelope(
        { plan: planDigest, run_alias: "stored-paired" },
        await service(request("cycle", ["--plan", planDigest, ...RUN])),
        agentSurfaceProfile(true, root),
      )
      expect(evaluated).toMatchObject({
        operation: "plan.evaluate",
        status: "unavailable",
        verdict: null,
        error: { code: "EVALUATION_EVIDENCE_UNVERIFIABLE" },
      })
      expect(JSON.stringify(evaluated)).not.toMatch(RESULT_WORDS)
    })

    it("shows an invalid result record in goppi run state, without a refusal", async () => {
      replace.view = change
      const state = await goppi("run", "state", ...RUN, "--human")
      expect(state).toMatchObject({ exitCode: 0, stderr: "" })
      expect(state.stdout).toContain("Result record: invalid")
      expect(state.stdout).toContain("Quality decision: not available")
      expect(state.stdout).not.toMatch(RESULT_WORDS)
    })

    it("keeps the first cause of a cycle that is no success, and leaves out only the view", async () => {
      replace.failure = {
        failure_code: "RUN_MEASURED_NOTHING",
        message: "No finished stage has a pair.",
        remediation: "Use a new run alias.",
      }
      const readable = await goppi("cycle", "--plan", planDigest, ...RUN, "--json")
      expect(readable.exitCode).toBe(3)
      expect(JSON.parse(readable.stdout).data).toMatchObject({
        ...replace.failure,
        schema: expect.stringContaining("goppi.local_run_view."),
      })

      replace.view = change
      const json = await goppi("cycle", "--plan", planDigest, ...RUN, "--json")
      expect(json.exitCode).toBe(3)
      const { data } = JSON.parse(json.stdout)
      expect(Object.keys(data).sort()).toEqual(["failure_code", "message", "remediation"])
      expect(data).toMatchObject({
        failure_code: "RUN_MEASURED_NOTHING",
        remediation: "Use a new run alias.",
      })
      expect(data.message).toMatch(
        /^No finished stage has a pair\. The run view is left out because it cannot be read: .+\. `goppi run show` refuses it too\. For the stored state of the run, use `goppi run diagnose --run stored-paired`\.$/u,
      )
      expect(data.message).toContain(cause)
      expect(data.message).not.toMatch(RESULT_WORDS)
      const diagnosed = await goppi("run", "diagnose", ...RUN, "--human")
      expect(diagnosed).toMatchObject({ exitCode: 0, stderr: "" })
      expect(diagnosed.stdout).toContain("complete")

      const human = await goppi("cycle", "--plan", planDigest, ...RUN, "--human")
      expect(human.exitCode).toBe(3)
      expect(human.stdout).toContain(`ERROR: ${data.message}\n`)
      expect(human.stdout).toContain("RUN_MEASURED_NOTHING")
      expect(human.stdout).not.toContain("goppi defect")
    })
  })

  it("gives an agent no verdict for a success with such a view, whoever made it", async () => {
    const result = await service(request("cycle", ["--plan", planDigest, ...RUN]))
    expect(result.status).toBe("success")
    const { content_digest: _digest, ...payload } = result
    const evaluated = planEvaluationEnvelope(
      { plan: planDigest, run_alias: "stored-paired" },
      sealApplicationCommandResult({
        ...payload,
        data: { ...(result.data as View), schema: "goppi.local_run_view.v7" },
      }),
      agentSurfaceProfile(true, root),
    )
    expect(evaluated).toMatchObject({
      status: "unavailable",
      verdict: null,
      error: { code: "EVALUATION_EVIDENCE_UNVERIFIABLE" },
    })
    expect(JSON.stringify(evaluated)).not.toMatch(RESULT_WORDS)
  })

  it("does not call a changed stored result a goppi defect", async () => {
    const created = await storedProject()
    const changed = created.project
    const original = root
    const originalPlan = planDigest
    try {
      const reservation = JSON.parse(
        await readFile(join(changed, ".goppi/runs/by-alias/stored-paired.json"), "utf8"),
      )
      const path = join(
        changed,
        ".goppi/runs",
        String(reservation.run_id).replace("sha256:", ""),
        "local-result.json",
      )
      const stored = await readFile(path, "utf8")
      const at = stored.indexOf("sha256:") + "sha256:".length
      const other = stored[at] === "0" ? "1" : "0"
      await writeFile(path, `${stored.slice(0, at)}${other}${stored.slice(at + 1)}`)
      root = changed
      planDigest = created.plan
      for (const [command, getArgv] of COMMANDS) {
        const argv = getArgv()
        for (const format of ["--human", "--json"]) {
          const output = await goppi(...argv, format)
          const text = output.stdout + output.stderr
          // `run show` shows a stored result that is not authentic as invalid.
          expect(output.exitCode).toBe(command === "run" ? 0 : 3)
          expect(text).toContain(command === "run" ? "invalid" : "LOCAL_")
          expect(text).not.toContain("goppi defect")
          expect(text).not.toContain("LOCAL_RUN_VIEW_UNREADABLE")
          expect(text).not.toMatch(/"classification"|Classification:/u)
        }
      }
    } finally {
      root = original
      planDigest = originalPlan
      await rm(changed, { recursive: true, force: true })
    }
  })

  it("refuses a stored 0.0.5 paired run whose plan uses removed measurement_policy.v1 with VERSION_NOT_READ", async () => {
    const legacy = await mkdtemp(join(tmpdir(), "goppi-legacy-005-view-"))
    const original = root
    try {
      const manifest = JSON.parse(await readFile(join(FIXTURE, "manifest.json"), "utf8"))
      for (const { path } of manifest.files as readonly Readonly<{ path: string }>[]) {
        await mkdir(dirname(join(legacy, path)), { recursive: true, mode: 0o700 })
        await writeFile(join(legacy, path), await readFile(join(FIXTURE, "project", path)), {
          mode: 0o600,
        })
      }
      root = legacy
      const outcome = await goppi("report", ...RUN, "--json")
      expect(outcome.exitCode).toBe(3)
      expect(JSON.parse(outcome.stdout)).toMatchObject({
        status: "refused",
        data: {
          failure_code: "VERSION_NOT_READ",
          remediation: "Read the run with goppi 0.0.6. For a new test, write a new plan.",
        },
      })
    } finally {
      root = original
      await rm(legacy, { recursive: true, force: true })
    }
  })

  it("shows a view that it can read as before", async () => {
    const before = await digests()
    for (const [command, getArgv] of COMMANDS) {
      const argv = getArgv()
      const { exitCode, stdout, stderr } = await goppi(...argv, "--json")
      expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" })
      const { status, data } = JSON.parse(stdout)
      expect(status).toBe("success")
      expect(command === "run" ? data.view : data).toMatchObject({
        run_alias: "stored-paired",
        classification: "screened",
        quality_exit_code: 0,
      })
    }
    expect(await digests()).toEqual(before)
  })
})

function request(
  command: ApplicationCommandRequest["command"],
  args: readonly string[],
): ApplicationCommandRequest {
  return {
    schema: "goppi.command_request.v1",
    command,
    args,
    format: "json",
    host: { kind: "cli", trusted: true, has_ui: false },
    system: { cwd: root, env: {}, node_version: process.versions.node, platform: process.platform },
  }
}
