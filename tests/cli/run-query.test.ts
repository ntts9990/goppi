import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { AgentResultSchema } from "../../src/application/agent-result.js"
import { ApplicationCommandResultSchema } from "../../src/application/command-contracts.js"
import { initializeProject } from "../../src/application/init.js"
import { FIXED_PROGRAM_VERSION } from "../../src/application/live-execution/fixed-program-version.js"
import { loadLocalIntegrityKey } from "../../src/application/live-execution/integrity-key.js"
import {
  createLocalRunReservation,
  reserveLocalRun,
} from "../../src/application/live-execution/run-store.js"
import { runCli } from "../../src/cli/run.js"
import { writeImmutableProjectJson } from "../../src/project/immutable-artifacts.js"
import { recordFixtureGate } from "../application/live-execution/plan-version-fixtures.js"

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("stored run CLI", () => {
  it("does not suggest resuming a pre-cutover v3 reservation in human or JSON output", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-cli-runs-"))
    roots.push(root)
    const digest = `sha256:${"a".repeat(64)}`
    const reserved = createLocalRunReservation({
      schema: "goppi.local_run_reservation.v3",
      backend: "docker",
      alias: "future-run",
      plan_digest: digest,
      execution_identity_digest: digest,
      run_id: digest,
      workspace_namespace: "b".repeat(64),
      baseline_snapshot_digest: digest,
      candidate_snapshot_digest: digest,
      result_contract: { schema: "goppi.local_run_result.v4", holdout_exposure: "prohibited" },
    })
    await writeImmutableProjectJson(root, ".goppi/runs/by-alias/future-run.json", reserved)

    const human = { stdout: "", stderr: "" }
    expect(
      await runCli(["run", "show", "--run", "future-run", "--human"], context(root, human)),
    ).toBe(0)
    expect(human.stdout).toContain("cannot safely be resumed")
    expect(human.stdout).toContain("Evidence locations to inspect (project-relative):")
    expect(human.stdout).toContain(".goppi/runs/by-alias/future-run.json")
    expect(human.stdout).toContain(
      "These paths are inspection pointers, not proof of valid content or execution provenance.",
    )
    expect(human.stdout).toContain(
      "Command authority: human review required; merge and revert not authorized.",
    )
    expect(human.stdout).not.toContain("goppi run evaluate")

    const json = { stdout: "", stderr: "" }
    expect(
      await runCli(["run", "show", "--run", "future-run", "--json-envelope"], context(root, json)),
    ).toBe(0)
    expect(ApplicationCommandResultSchema.parse(subjectOf(json.stdout)).data).toMatchObject({
      assessment_status: "indeterminate",
      reason_codes: ["activity_unknown", "inventory_coverage_unavailable", "run_unfinished"],
      next_actions: [],
    })
  })

  it("human-gates a v3 resume when its marker and private inventories authenticate", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-cli-runs-"))
    roots.push(root)
    const digest = `sha256:${"a".repeat(64)}`
    const reserved = createLocalRunReservation({
      schema: "goppi.local_run_reservation.v3",
      for_self_improvement_gate: true,
      backend: "docker",
      alias: "resumable-v3",
      plan_digest: digest,
      execution_identity_digest: digest,
      run_id: digest,
      workspace_namespace: "b".repeat(64),
      baseline_snapshot_digest: digest,
      candidate_snapshot_digest: digest,
      result_contract: { schema: "goppi.local_run_result.v4", holdout_exposure: "prohibited" },
    })
    const key = await loadLocalIntegrityKey(root, { create: true })
    await recordFixtureGate(root, "docker", digest)
    await reserveLocalRun(root, reserved, key, null)

    const human = { stdout: "", stderr: "" }
    expect(
      await runCli(["run", "show", "--run", reserved.alias, "--human"], context(root, human)),
    ).toBe(0)
    expect(human.stdout).toContain("assessment unfinished")
    expect(human.stdout).toContain("Evidence locations to inspect (project-relative):")
    expect(human.stdout).toContain(".goppi/runs/by-alias/resumable-v3.json")
    expect(human.stdout).toContain(
      "Command authority: human review required; merge and revert not authorized.",
    )
    expect(human.stdout).toContain(
      `Next: goppi cycle --docker-plan ${reserved.plan_digest} --run ${reserved.alias} --for-self-improvement-gate --human`,
    )
    expect(human.stdout).toContain("confirm it is not still executing")

    const json = { stdout: "", stderr: "" }
    expect(
      await runCli(
        ["run", "show", "--run", reserved.alias, "--json-envelope"],
        context(root, json),
      ),
    ).toBe(0)
    expect(ApplicationCommandResultSchema.parse(subjectOf(json.stdout)).data).toMatchObject({
      assessment_status: "unfinished",
      reason_codes: ["activity_unknown", "run_unfinished"],
      next_actions: [
        {
          action: "evaluate",
          arguments: { plan: reserved.plan_digest, run_alias: reserved.alias },
        },
      ],
      requires_user_decision: true,
    })
  })

  it("steers a run that other fixed programs began to a new alias, in human and JSON output", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-cli-runs-"))
    roots.push(root)
    const digest = `sha256:${"a".repeat(64)}`
    const reserved = createLocalRunReservation({
      schema: "goppi.local_run_reservation.v3",
      for_self_improvement_gate: true,
      backend: "docker",
      alias: "retired-program",
      plan_digest: digest,
      execution_identity_digest: digest,
      run_id: digest,
      workspace_namespace: "b".repeat(64),
      baseline_snapshot_digest: digest,
      candidate_snapshot_digest: digest,
      result_contract: { schema: "goppi.local_run_result.v4", holdout_exposure: "prohibited" },
    })
    const key = await loadLocalIntegrityKey(root, { create: true })
    await recordFixtureGate(root, "docker", digest)
    await reserveLocalRun(root, reserved, key, FIXED_PROGRAM_VERSION + 1)

    const human = { stdout: "", stderr: "" }
    expect(
      await runCli(["run", "show", "--run", reserved.alias, "--human"], context(root, human)),
    ).toBe(0)
    expect(human.stdout).toContain("assessment unfinished")
    expect(human.stdout).toContain(
      "Finish it with the goppi that started it, or evaluate the same plan under a new run alias",
    )
    expect(human.stdout).not.toContain("Next: goppi cycle")
    expect(human.stdout).toContain("goppi run state --run retired-program --human")

    const json = { stdout: "", stderr: "" }
    expect(
      await runCli(
        ["run", "show", "--run", reserved.alias, "--json-envelope"],
        context(root, json),
      ),
    ).toBe(0)
    expect(ApplicationCommandResultSchema.parse(subjectOf(json.stdout)).data).toMatchObject({
      assessment_status: "unfinished",
      reason_codes: ["activity_unknown", "run_fixed_program_changed", "run_unfinished"],
      next_actions: [{ action: "edit_input", arguments: { field: "run_alias" } }],
      requires_user_decision: false,
    })

    const state = { stdout: "", stderr: "" }
    expect(
      await runCli(["run", "state", "--run", reserved.alias, "--human"], context(root, state)),
    ).toBe(0)
    expect(state.stdout).toContain(
      "Resume: no; other fixed programs began this run. Finish it with the goppi that started it",
    )
  })

  it("does not describe an incomplete inventory as an empty one", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-cli-runs-"))
    roots.push(root)
    const directory = join(root, ".goppi/runs/by-alias")
    await mkdir(directory, { recursive: true, mode: 0o700 })
    await writeFile(join(directory, "invalid alias.json"), "{}", { mode: 0o600 })
    const output = { stdout: "", stderr: "" }
    await runCli(["run", "list", "--human"], context(root, output))
    expect(output.stdout).toContain("Run inventory is incomplete")
    expect(output.stdout).not.toContain("No stored runs found.")
    expect(output.stdout).not.toContain("Answer assessment IDs: goppi evalset")
  })
  it.each(["--json", "--json-envelope", "--human"])(
    "lists an empty project without writes in %s",
    async (format) => {
      const root = await mkdtemp(join(tmpdir(), "goppi-cli-runs-"))
      roots.push(root)
      const output = { stdout: "", stderr: "" }
      expect(await runCli(["run", "list", format], context(root, output))).toBe(0)
      if (format === "--human") {
        expect(output.stdout).toContain("No stored runs found.")
        expect(output.stdout).toContain("Answer assessment IDs: goppi assessment show")
      } else {
        // --json prints the command result; --json-envelope the agent result whose subject it is.
        const result = ApplicationCommandResultSchema.parse(
          format === "--json" ? JSON.parse(output.stdout) : subjectOf(output.stdout),
        )
        expect(result.data).toMatchObject({ schema: "goppi.run_list_result.v1", items: [] })
      }
      expect(output.stderr).toBe("")
      expect(await readdir(root)).toEqual([])
    },
  )

  it("shows the explicit synthetic first-use command for an initialized empty project", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-cli-runs-"))
    roots.push(root)
    await mkdir(join(root, "harness"))
    await initializeProject(root, "harness")
    const output = { stdout: "", stderr: "" }

    expect(await runCli(["run", "list", "--human"], context(root, output))).toBe(0)
    expect(output.stdout).toContain("No stored runs found.")
    expect(output.stdout).toContain("Next: goppi try --human")
    expect(output.stdout).toContain("(synthetic local example, not a real evaluation).")
  })

  it.each([
    ["list", "--limit", "0"],
    ["list", "--limit", "501"],
    ["list", "--limit", "1e2"],
    ["list", "--limit", "1", "--limit", "2"],
    ["list", "--cwd", "/other"],
    ["show"],
    ["show", "--run", "../other"],
    ["show", "--run", "absent", "--include-attempts", "true"],
    ["show", "--run", "absent", "--include-attempts", "--include-attempts"],
    ["list", "--include-attempts"],
    ["diagnose", "--run", "absent", "--include-attempts"],
    ["state", "--run", "absent", "--include-attempts"],
  ])("refuses invalid arguments %j", async (...args) => {
    const root = await mkdtemp(join(tmpdir(), "goppi-cli-runs-"))
    roots.push(root)
    const output = { stdout: "", stderr: "" }
    expect(await runCli(["run", ...args, "--json-envelope"], context(root, output))).toBe(3)
    expect(await readdir(root)).toEqual([])
  })

  it("keeps run show v1 by default and renders opted-in unavailable diagnostics", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-cli-runs-"))
    roots.push(root)

    const standard = { stdout: "", stderr: "" }
    expect(
      await runCli(["run", "show", "--run", "absent", "--json-envelope"], context(root, standard)),
    ).toBe(0)
    const standardResult = ApplicationCommandResultSchema.parse(subjectOf(standard.stdout))
    expect(standardResult.data).toMatchObject({ schema: "goppi.run_get_result.v1" })
    expect(standardResult.data).not.toHaveProperty("attempt_diagnostics")

    const optedIn = { stdout: "", stderr: "" }
    expect(
      await runCli(
        ["run", "show", "--include-attempts", "--run", "absent", "--json-envelope"],
        context(root, optedIn),
      ),
    ).toBe(0)
    expect(ApplicationCommandResultSchema.parse(subjectOf(optedIn.stdout)).data).toMatchObject({
      schema: "goppi.run_get_result.v2",
      attempt_diagnostics: { status: "unavailable" },
    })

    const human = { stdout: "", stderr: "" }
    expect(
      await runCli(
        ["run", "show", "--run", "absent", "--include-attempts", "--human"],
        context(root, human),
      ),
    ).toBe(0)
    expect(human.stdout).toContain(
      "Attempt diagnostics: unavailable; no trustworthy completed result was loaded.",
    )
    expect(human.stdout).not.toContain("Evidence locations to inspect (project-relative):")
    expect(await readdir(root)).toEqual([])
  })
})

/** The command result `run list|show|state --json-envelope` prints as its agent result's subject. */
function subjectOf(stdout: string): unknown {
  return AgentResultSchema.parse(JSON.parse(stdout)).subject
}

function context(root: string, output: { stdout: string; stderr: string }) {
  return {
    cwd: root,
    env: {},
    platform: process.platform,
    nodeVersion: process.versions.node,
    stdout: (text: string) => {
      output.stdout += text
    },
    stderr: (text: string) => {
      output.stderr += text
    },
  }
}
