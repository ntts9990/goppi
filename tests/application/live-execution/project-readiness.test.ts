import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"
import { initializeProject } from "../../../src/application/init.js"
import {
  readCycleProjectConfig,
  runLocalDockerCycle,
} from "../../../src/application/live-execution/cycle.js"
import {
  createLocalDockerCyclePlan,
  storeLocalDockerCyclePlan,
} from "../../../src/application/live-execution/plan.js"
import { activateWorkspaceAuthority } from "../../../src/project/workspace-authority-store.js"
import { createFixture } from "../cycle-fixtures.js"
import { storageInventory } from "./holdout-exposure-fixtures.js"
import { defaultFixtureStageCases, fixtureAuthoring } from "./stored-run-fixtures.js"

const roots = new Set<string>()
const config = ".goppi/config.json"

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "goppi-project-readiness-"))
  roots.add(root)
  await mkdir(join(root, "harness"))
  await initializeProject(root, "./harness")
  const cycle = createFixture(root)
  const plan = createLocalDockerCyclePlan(fixtureAuthoring("v5", 1), {
    forSelfImprovementGate: true,
    approvedDraftDigest: cycle.input.approved_draft_digest,
    proposalDigest: cycle.input.patch.content_digest,
    stageCases: defaultFixtureStageCases(),
  })
  await storeLocalDockerCyclePlan(root, plan, { forSelfImprovementGate: true })
  const resolveCredential = vi.fn(async () => ({}))
  const run = () =>
    runLocalDockerCycle({
      forSelfImprovementGate: true,
      projectRoot: root,
      plan,
      runAlias: "config-recovery",
      resolveCredential,
    })
  return { root, run, resolveCredential }
}

describe("cycle project configuration preflight", () => {
  it("refuses unintegrated Docker authority before preparing or contacting a runtime", async () => {
    const { root, run, resolveCredential } = await fixture()
    await activateWorkspaceAuthority(root)
    const before = await storageInventory(root)
    await expect(run()).rejects.toMatchObject({ code: "WORKSPACE_AUTHORITY_BACKEND_UNSUPPORTED" })
    expect(await storageInventory(root)).toEqual(before)
    expect(resolveCredential).not.toHaveBeenCalled()
  })

  it("refuses a missing config before creating run artifacts or resolving credentials", async () => {
    const { root, run, resolveCredential } = await fixture()
    await rm(join(root, config))
    const before = await storageInventory(root)
    await expect(run()).rejects.toMatchObject({ code: "PROJECT_CONFIG_MISSING" })
    expect(await storageInventory(root)).toEqual(before)
    expect(resolveCredential).not.toHaveBeenCalled()
  })

  it("refuses the missing gate record before reading config when .goppi is gone", async () => {
    const { root, run, resolveCredential } = await fixture()
    await rm(join(root, ".goppi"), { recursive: true })
    const before = await storageInventory(root)
    await expect(run()).rejects.toMatchObject({ code: "VERSION_ONLY_FOR_THE_GATE" })
    await expect(readCycleProjectConfig(root)).rejects.toMatchObject({
      code: "PROJECT_CONFIG_MISSING",
    })
    expect(await storageInventory(root)).toEqual(before)
    expect(resolveCredential).not.toHaveBeenCalled()
  })

  it.each(["malformed JSON", "invalid schema", "invalid digest"])(
    "classifies %s without changing project storage",
    async (invalid) => {
      const { root, run, resolveCredential } = await fixture()
      const path = join(root, config)
      const original = JSON.parse(await readFile(path, "utf8"))
      const content =
        invalid === "malformed JSON"
          ? "{"
          : JSON.stringify(
              invalid === "invalid schema"
                ? { ...original, schema: "goppi.project_config.unrecognized" }
                : { ...original, content_digest: `sha256:${"0".repeat(64)}` },
            )
      await writeFile(path, content)
      const before = await storageInventory(root)
      await expect(run()).rejects.toMatchObject({ code: "PROJECT_CONFIG_INVALID" })
      expect(await storageInventory(root)).toEqual(before)
      expect(resolveCredential).not.toHaveBeenCalled()
    },
  )

  it("refuses a valid but oversized config before run artifacts or credentials", async () => {
    const { root, run, resolveCredential } = await fixture()
    const path = join(root, config)
    const original = await readFile(path, "utf8")
    await writeFile(path, `${original}${" ".repeat(64 * 1024 + 1 - Buffer.byteLength(original))}`)
    const before = await storageInventory(root)

    await expect(run()).rejects.toMatchObject({ code: "PROJECT_CONFIG_TOO_LARGE" })
    expect(await storageInventory(root)).toEqual(before)
    expect(resolveCredential).not.toHaveBeenCalled()
  })

  it("keeps an unsafe symlink classified as a path failure", async () => {
    const { root, run, resolveCredential } = await fixture()
    const path = join(root, config)
    const contents = await readFile(path)
    await rm(path)
    await writeFile(join(root, "outside-config.json"), contents)
    await chmod(join(root, "outside-config.json"), 0o600)
    await symlink(join(root, "outside-config.json"), path)
    const before = await storageInventory(root)
    await expect(run()).rejects.toMatchObject({ code: "PATH_SYMLINK_REJECTED" })
    expect(await storageInventory(root)).toEqual(before)
    expect(resolveCredential).not.toHaveBeenCalled()
  })

  it("keeps a public config file classified as PATH_INVALID", async () => {
    const { root, run, resolveCredential } = await fixture()
    await chmod(join(root, config), 0o644)
    const before = await storageInventory(root)
    await expect(run()).rejects.toMatchObject({ code: "PATH_INVALID" })
    expect(await storageInventory(root)).toEqual(before)
    expect(resolveCredential).not.toHaveBeenCalled()
  })
})
