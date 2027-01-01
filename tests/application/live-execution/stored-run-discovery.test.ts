import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  type ApplicationCommandRequest,
  ApplicationCommandResultSchema,
  sealApplicationCommandResult,
} from "../../../src/application/command-contracts.js"
import { renderApplicationCommand } from "../../../src/application/command-presentation.js"
import { initializeProject } from "../../../src/application/init.js"
import { createLocalDockerCommandPort } from "../../../src/application/live-execution/command.js"
import { loadLocalIntegrityKey } from "../../../src/application/live-execution/integrity-key.js"
import {
  createLocalRunReservation,
  reserveLocalRun,
} from "../../../src/application/live-execution/run-store.js"
import { GetRunResultDataSchema } from "../../../src/application/usability-contracts.js"
import { runCli } from "../../../src/cli/run.js"
import {
  createHistoricalLocalRunReservation,
  publishHistoricalLocalRunReservation,
} from "./historical-run-artifacts.js"
import { recordFixtureGate } from "./plan-version-fixtures.js"

const roots = new Set<string>()
const discovery =
  "Use goppi run list --human to inspect saved aliases, then goppi run show --run <alias> --human to inspect stored evidence. If integrity verification fails, restore the original project artifacts and integrity key; do not reinitialize the project or create a replacement key."
const restoreOriginalKey =
  "Restore the original .goppi/local-integrity/key.json for this project. Do not generate or copy a replacement key; it cannot authenticate the existing history."

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("stored-run discovery guidance", () => {
  it.each([false, true])(
    "guides missing report/measure/gate aliases without writes (integrity key present: %s)",
    async (withKey) => {
      const root = await project()
      if (withKey) await loadLocalIntegrityKey(root, { create: true })
      const before = await snapshot(root)
      const resolveCredential = vi.fn(async () => {
        throw new Error("credential resolution must not occur")
      })
      const execute = createLocalDockerCommandPort({
        resolveCredential,
        dockerExecutable: "/missing-docker",
      })

      for (const command of ["report", "measure", "gate"] as const) {
        const result = await execute(request(root, command, ["--run", "absent"]))
        expect(result).toMatchObject({
          status: "refused",
          code: "COMMAND_FAILED",
          exit_code: 3,
          data: { remediation: discovery },
        })
        expect(JSON.stringify(result)).not.toContain("Docker prerequisite, then retry")
      }
      expect(await snapshot(root)).toEqual(before)
      expect(resolveCredential).not.toHaveBeenCalled()
    },
  )

  it.each(["missing", "altered"] as const)(
    "does not call an existing alias '%s' integrity key a missing run or replace it",
    async (damage) => {
      const root = await project()
      await loadLocalIntegrityKey(root, { create: true })
      await publishHistoricalLocalRunReservation(
        root,
        createHistoricalLocalRunReservation({
          schema: "goppi.local_run_reservation.v1",
          alias: "saved",
          plan_digest: digest,
          execution_identity_digest: digest,
          run_id: digest,
          workspace_namespace: "a".repeat(64),
          baseline_snapshot_digest: digest,
          candidate_snapshot_digest: digest,
        }),
      )
      const keyPath = join(root, ".goppi/local-integrity/key.json")
      if (damage === "missing") await rm(keyPath)
      else {
        const material = JSON.parse(await readFile(keyPath, "utf8"))
        const current = String(material.key_hex)
        material.key_hex = `${current[0] === "a" ? "b" : "a"}${current.slice(1)}`
        await writeFile(keyPath, JSON.stringify(material))
      }
      const before = await snapshot(root)
      const execute = createLocalDockerCommandPort({
        resolveCredential: vi.fn(async () => {
          throw new Error("credential resolution must not occur")
        }),
        dockerExecutable: "/missing-docker",
      })

      for (const command of ["report", "measure", "gate"] as const) {
        const result = await execute(request(root, command, ["--run", "saved"]))
        expect(result).toMatchObject({
          status: "refused",
          code: "COMMAND_FAILED",
          exit_code: 3,
          data: {
            failure_code:
              damage === "missing" ? "LOCAL_INTEGRITY_KEY_MISSING" : "LOCAL_INTEGRITY_KEY_MISMATCH",
            remediation: restoreOriginalKey,
          },
        })
        expect(JSON.stringify(result)).not.toContain("run_not_found")
        expect(JSON.stringify(result)).not.toContain("No stored run matches")
      }
      expect(await snapshot(root)).toEqual(before)
      expect((await readdir(join(root, ".goppi/runs/by-alias"))).sort()).toEqual(["saved.json"])
    },
  )

  it("keeps malformed stored-view arguments on the input refusal path", async () => {
    const root = await project()
    const before = await snapshot(root)
    const execute = createLocalDockerCommandPort({
      resolveCredential: vi.fn(async () => {
        throw new Error("credential resolution must not occur")
      }),
    })
    for (const args of [
      ["--run", "../other"],
      ["--run", "absent", "extra"],
    ]) {
      const result = await execute(request(root, "report", args))
      expect(result).toMatchObject({
        status: "refused",
        code: "COMMAND_INPUT_INVALID",
        exit_code: 3,
      })
      expect(JSON.stringify(result)).not.toContain(discovery)
    }
    expect(await snapshot(root)).toEqual(before)
  })

  it.each([
    { backend: undefined, selector: "--docker-plan", cost: "spends Docker and model budget" },
    {
      backend: "native" as const,
      selector: "--plan",
      cost: "spends local execution and model budget",
    },
  ])(
    "prints the $selector command that resumes a reserved run, and what running it costs",
    async ({ backend, selector, cost }) => {
      // The machine result has named the sealed plan and the alias since the lookup learned to
      // answer "how do I finish this". A person reading --human saw only that no report was
      // available, and is the reader least able to rebuild the command from a JSON payload.
      const root = await project()
      const planDigest = `sha256:${"c".repeat(64)}`
      const key = await loadLocalIntegrityKey(root, { create: true })
      await recordFixtureGate(root, backend ?? "docker", planDigest)
      await reserveLocalRun(
        root,
        createLocalRunReservation({
          schema: "goppi.local_run_reservation.v3",
          for_self_improvement_gate: true,
          backend: backend ?? "docker",
          alias: "interrupted",
          plan_digest: planDigest,
          execution_identity_digest: digest,
          run_id: digest,
          workspace_namespace: "a".repeat(64),
          baseline_snapshot_digest: digest,
          candidate_snapshot_digest: digest,
          result_contract: {
            schema: "goppi.local_run_result.v4",
            holdout_exposure: "prohibited",
          },
        }),
        key,
        null,
      )
      const before = await snapshot(root)

      const human = capture()
      expect(
        await runCli(["run", "show", "--run", "interrupted", "--human"], context(root, human)),
      ).toBe(0)

      expect(human.stdout).toContain(
        `Next: goppi cycle ${selector} ${planDigest} --run interrupted --for-self-improvement-gate --human`,
      )
      expect(human.stdout).toContain(cost)
      // Reading a run must not resume it, nor write anything at all.
      expect(human.stdout).toContain("activity unknown")
      expect(await snapshot(root)).toEqual(before)
    },
  )

  it("names the commands for external records also when runs exist or cannot be read", async () => {
    const commands = [
      "goppi assessment paired-show --assessment <assessment-id> --human",
      "goppi external show --import <alias> --human",
      "goppi external staged-show --import <alias> --human",
    ]
    const expectEachOnce = (text: string) => {
      for (const command of commands) expect(text.split(command), command).toHaveLength(2)
    }
    const list = async (root: string) => {
      const output = capture()
      expect(await runCli(["run", "list", "--human"], context(root, output))).toBe(0)
      return output.stdout
    }
    const root = await project()
    const empty = await list(root)
    expect(empty).toContain("Saved evidence uses distinct ID scopes")
    expect(empty).not.toContain("This list shows runs only.")
    expectEachOnce(empty)

    const key = await loadLocalIntegrityKey(root, { create: true })
    await reserveLocalRun(
      root,
      createLocalRunReservation({
        schema: "goppi.local_run_reservation.v3",
        backend: "native",
        alias: "saved",
        plan_digest: digest,
        execution_identity_digest: digest,
        run_id: digest,
        workspace_namespace: "a".repeat(64),
        baseline_snapshot_digest: digest,
        candidate_snapshot_digest: digest,
        result_contract: {
          schema: "goppi.local_run_result.v4",
          holdout_exposure: "prohibited",
        },
      }),
      key,
      null,
    )
    const saved = await list(root)
    expect(saved).toContain("Stored runs: 1")
    expect(saved).toContain(
      "\nInspect: goppi run show --run saved --human\nThis list shows runs only.",
    )
    expectEachOnce(saved)

    // The list does not open external records, so a damaged one changes nothing.
    await mkdir(join(root, ".goppi/external/broken/events"), { recursive: true })
    await writeFile(join(root, ".goppi/external/broken/events/00000000.json"), "not JSON")
    await writeFile(join(root, ".goppi/external/stray"), "")
    expect(await list(root)).toBe(saved)

    // A damaged inventory must not hide the way to the other records.
    const directory = join(root, ".goppi/runs/by-alias")
    await rm(directory, { recursive: true })
    await writeFile(directory, "not a directory")
    const unreadable = await list(root)
    expect(unreadable).toContain("Run inventory is incomplete")
    expectEachOnce(unreadable)
  })

  it("prints no resume command for a run that has nothing to resume", async () => {
    const root = await project()

    const human = capture()
    expect(await runCli(["run", "show", "--run", "absent", "--human"], context(root, human))).toBe(
      0,
    )

    expect(human.stdout).not.toContain("goppi cycle --docker-plan")
  })

  it("renders a fixed list command only for missing run-show results with list_runs action", async () => {
    const root = await project()
    const json = capture()
    expect(await runCli(["run", "show", "--run", "absent", "--json"], context(root, json))).toBe(0)
    const result = ApplicationCommandResultSchema.parse(JSON.parse(json.stdout))
    const data = GetRunResultDataSchema.parse(result.data)
    expect(data).toMatchObject({
      storage_state: "missing",
      reason_codes: ["run_not_found"],
      next_actions: [{ action: "list_runs", arguments: {} }],
    })
    const human = capture()
    expect(await runCli(["run", "show", "--run", "absent", "--human"], context(root, human))).toBe(
      0,
    )
    expect(human.stdout).toContain("No stored run matches this alias.")
    expect(human.stdout).toContain("Next: goppi run list --human")
    expect(human.stdout).toContain("Answer assessment IDs: goppi assessment show")

    for (const alteredData of [
      { ...data, next_actions: [] },
      { ...data, storage_state: "invalid" },
    ]) {
      const altered = sealApplicationCommandResult({
        schema: "goppi.command_result.v1",
        command: "run",
        status: "success",
        code: "COMMAND_COMPLETED",
        exit_code: 0,
        data: alteredData,
        human_review: "required",
        merge_authorized: false,
        revert_authorized: false,
      })
      expect(renderApplicationCommand(altered)).not.toContain("Next: goppi run list --human")
      expect(renderApplicationCommand(altered)).not.toContain(
        "Answer assessment IDs: goppi evalset",
      )
    }
    const invalid = capture()
    expect(
      await runCli(["run", "show", "--run", "../other", "--human"], context(root, invalid)),
    ).toBe(3)
    expect(invalid.stdout).not.toContain("Next: goppi run list --human")
    expect(invalid.stdout).not.toContain("Answer assessment IDs: goppi evalset")
  })
})

const digest = `sha256:${"a".repeat(64)}`

async function project(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "goppi-stored-discovery-"))
  roots.add(root)
  await initializeProject(root, "./harness")
  return root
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
    host: { kind: "cli", trusted: true, has_ui: false },
    system: { cwd: root, env: {}, node_version: "24.20.0", platform: process.platform },
  }
}

function capture() {
  return { stdout: "", stderr: "" }
}

function context(root: string, output: { stdout: string; stderr: string }) {
  return {
    cwd: root,
    env: {},
    platform: process.platform,
    nodeVersion: process.versions.node,
    stdout: (value: string) => {
      output.stdout += value
    },
    stderr: (value: string) => {
      output.stderr += value
    },
  }
}

async function snapshot(root: string): Promise<readonly string[]> {
  const entries: string[] = []
  for (const entry of (await readdir(root, { withFileTypes: true })).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const path = join(root, entry.name)
    entries.push(path)
    if (entry.isDirectory()) entries.push(...(await snapshot(path)))
    else entries.push((await readFile(path)).toString("base64"))
  }
  return entries
}
