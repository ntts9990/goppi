import { lstat, mkdir, rename, rm, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { prepareBaselineDiscovery } from "../../src/application/baseline-discovery/service.js"
import { sealApplicationCommandResult } from "../../src/application/command-contracts.js"
import { renderApplicationCommand } from "../../src/application/command-presentation.js"
import { createLocalCommandPort } from "../../src/application/live-execution/command.js"
import * as inventory from "../../src/application/live-execution/harness-snapshot.js"
import { readNativePiBaseIdentityForProfile } from "../../src/application/live-execution/native-pi-identity.js"
import { PI_1_8_0_PROFILE_DESCRIPTOR } from "../../src/application/live-execution/pi-profile-descriptor.js"
import { createNativeAaFixture } from "./local-aa/native-fixtures.js"

const hook = vi.hoisted(() => ({
  path: "",
  before: undefined as (() => Promise<void>) | undefined,
}))
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  return {
    ...actual,
    lstat: async (...args: Parameters<typeof actual.lstat>) => {
      if (String(args[0]) === hook.path && hook.before !== undefined) {
        const before = hook.before
        hook.before = undefined
        await before()
      }
      return actual.lstat(...args)
    },
  }
})

const roots: string[] = []
afterEach(async () => {
  hook.before = undefined
  hook.path = ""
  vi.restoreAllMocks()
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function fixture(version: "v1" | "v2" = "v1") {
  const value = await createNativeAaFixture()
  roots.push(value.root)
  const runner =
    version === "v2"
      ? {
          ...value.plan.runner,
          profile: "pi_1_8_0" as const,
          profile_identity_digest: (
            await readNativePiBaseIdentityForProfile(PI_1_8_0_PROFILE_DESCRIPTOR)
          ).base_profile_identity_digest,
          provider: "example-provider" as const,
          model: "example-model-1" as const,
          credential_environment_names: ["EXAMPLE_PROVIDER_API_KEY"],
          pi_resources: { extension_entrypoints: [] },
        }
      : value.plan.runner
  return {
    root: value.root,
    plan: {
      schema: `goppi.baseline_discovery_plan_authoring.${version}`,
      plan_id: "harness-prerequisite",
      approved_draft: value.authored.draft.content_digest,
      backend: "native",
      runner,
      verifier: value.plan.verifier,
      resources: value.plan.resources,
      rollout_budget: {
        max_fresh_runner_attempts: value.approved.partition.explore_case_ids.length,
        max_reported_cost_usd: 0,
        reported_cost_is_not_provider_billing_cap: true,
      },
      retention_profile: "verdict_only",
    },
  }
}

describe("baseline harness prerequisite", () => {
  it.each(["v1", "v2"] as const)(
    "guides missing %s input and accepts a same-alias retry",
    async (version) => {
      const { root, plan } = await fixture(version)
      const harness = join(root, "harness")
      const saved = join(root, "saved-harness")
      await rename(harness, saved)
      const createExecutor = vi.fn(() => {
        throw new Error("missing input cannot construct an executor")
      })
      const input = { projectRoot: root, alias: "harness-prerequisite", plan }
      await expect(prepareBaselineDiscovery({ ...input, createExecutor })).rejects.toMatchObject({
        code: "BASELINE_DISCOVERY_HARNESS_MISSING",
      })
      expect(createExecutor).not.toHaveBeenCalled()
      await expect(lstat(harness)).rejects.toMatchObject({ code: "ENOENT" })
      for (const file of ["preparation.json", "grant-consumption.json"]) {
        await expect(
          lstat(join(root, ".goppi/baseline-discoveries/harness-prerequisite", file)),
        ).rejects.toMatchObject({ code: "ENOENT" })
      }
      await rename(saved, harness)
      const prepared = await prepareBaselineDiscovery(input)
      await rm(harness, { recursive: true })
      expect(await prepareBaselineDiscovery(input)).toEqual(prepared)
    },
  )

  it("uses one private-path-free remediation in command and human output", async () => {
    const { root, plan } = await fixture()
    await rm(join(root, "harness"), { recursive: true })
    await mkdir(join(root, ".goppi/authoring"), { recursive: true, mode: 0o700 })
    await writeFile(join(root, ".goppi/authoring/plan.json"), JSON.stringify(plan), { mode: 0o600 })
    const outcome = await createLocalCommandPort({})({
      schema: "goppi.command_request.v1",
      command: "baseline",
      args: ["prepare", "--spec", ".goppi/authoring/plan.json", "--run", "harness-prerequisite"],
      format: "json",
      host: { kind: "cli", trusted: true, has_ui: false },
      system: { cwd: root, env: {}, node_version: process.version, platform: process.platform },
    })
    expect(outcome).toMatchObject({
      status: "refused",
      code: "COMMAND_FAILED",
      exit_code: 3,
      data: { failure_code: "BASELINE_DISCOVERY_HARNESS_MISSING" },
    })
    const data = outcome.data as { remediation: string }
    expect(data.remediation).toContain("harness/system-prompt.md")
    expect(data.remediation).toContain("same --spec and --run")
    expect(data.remediation).toContain("outside harness/")
    expect(JSON.stringify(outcome)).not.toContain(root)
    expect(
      renderApplicationCommand(
        sealApplicationCommandResult({
          schema: "goppi.command_result.v1",
          command: "baseline",
          ...outcome,
          human_review: "required",
          merge_authorized: false,
          revert_authorized: false,
        }),
      ),
    ).toContain(data.remediation)
  })

  it.each(["file", "dangling-link", "directory-link"])(
    "retains unsafe %s root refusal",
    async (kind) => {
      const { root, plan } = await fixture()
      const harness = join(root, "harness")
      await rename(harness, join(root, "saved-harness"))
      if (kind === "file") await writeFile(harness, "not a directory")
      else await symlink(join(root, kind === "dangling-link" ? "absent" : "saved-harness"), harness)
      const expected = await inventory
        .inventoryHarness(root, "harness")
        .catch((error: unknown) => error)
      const result = await prepareBaselineDiscovery({
        projectRoot: root,
        alias: "unsafe-root",
        plan,
      }).catch((error: unknown) => error)
      expect(result).toBeInstanceOf(Error)
      expect(result).toMatchObject({
        name: (expected as Error).name,
        message: (expected as Error).message,
      })
      expect(result).not.toMatchObject({ code: "BASELINE_DISCOVERY_HARNESS_MISSING" })
    },
  )

  it("preserves missing executable priority", async () => {
    const { root, plan } = await fixture()
    await rm(join(root, "harness"), { recursive: true })
    plan.runner = {
      ...plan.runner,
      executable: { ...plan.runner.executable, path: join(root, "absent-executable") },
    }
    await expect(
      prepareBaselineDiscovery({ projectRoot: root, alias: "missing-executable", plan }),
    ).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("does not relabel an inventory ENOENT below an existing root", async () => {
    const { root, plan } = await fixture()
    const error = Object.assign(new Error("nested input disappeared"), { code: "ENOENT" })
    vi.spyOn(inventory, "inventoryHarness").mockRejectedValueOnce(error)
    await expect(
      prepareBaselineDiscovery({ projectRoot: root, alias: "nested-missing", plan }),
    ).rejects.toBe(error)
  })

  it.each(["missing", "symlink"])("preserves project %s errors at the root check", async (kind) => {
    const { root, plan } = await fixture()
    hook.path = join(root, "harness")
    hook.before = async () => {
      await rm(root, { recursive: true })
      if (kind === "symlink") await symlink(`${root}-absent-project`, root)
    }
    await expect(
      prepareBaselineDiscovery({ projectRoot: root, alias: "project-missing", plan }),
    ).rejects.toMatchObject({
      code: kind === "missing" ? "PATH_INVALID" : "PATH_SYMLINK_REJECTED",
    })
  })
})
