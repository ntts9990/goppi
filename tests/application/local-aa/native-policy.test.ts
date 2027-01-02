import { readdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { runLocalAaPair } from "../../../src/application/local-aa/service.js"
import * as nativeExecutor from "../../../src/runtime/native-executor.js"
import { createNativeAaFixture } from "./native-fixtures.js"

const roots: string[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function projectBytes(root: string) {
  const directory = join(root, ".goppi")
  const entries = await readdir(directory, { recursive: true, withFileTypes: true })
  return Promise.all(
    entries
      .filter((entry) => entry.isFile())
      .map(async (entry) => {
        const path = join(entry.parentPath, entry.name)
        return [path, (await readFile(path)).toString("base64")]
      }),
  )
}

describe("native A/A project automation policy", () => {
  it.each(["container-required", "malformed", "invalid-schema", "missing"])(
    "refuses fresh native execution with %s policy before durable allocation",
    async (policy) => {
      // Given native authoring and a project that cannot authorize native automation.
      const value = await createNativeAaFixture()
      roots.push(value.root)
      await disallowNative(value.root, policy)
      const before = await projectBytes(value.root)
      const executor = vi
        .spyOn(nativeExecutor, "createLocalNativeExecutor")
        .mockImplementation(() => {
          throw new Error("execution constructor must not be reached")
        })
      // When a fresh pair is requested, policy refuses without creating state.
      await expect(
        runLocalAaPair({
          forSelfImprovementGate: true,
          projectRoot: value.root,
          plan: value.plan,
          alias: "denied",
        }),
      ).rejects.toMatchObject(policyRefusal(policy))
      expect(executor).not.toHaveBeenCalled()
      expect(await projectBytes(value.root)).toEqual(before)
    },
  )

  it.each(["container-required", "malformed", "invalid-schema", "missing"])(
    "refuses pending native resume with %s policy without changing frozen state",
    async (policy) => {
      // Given a prepared pair stopped before executor construction.
      const value = await createNativeAaFixture()
      roots.push(value.root)
      const executor = vi
        .spyOn(nativeExecutor, "createLocalNativeExecutor")
        .mockImplementation(() => {
          throw new Error("execution constructor must not be reached")
        })
      const input = { projectRoot: value.root, plan: value.plan, alias: "pending" }
      await expect(runLocalAaPair({ ...input, forSelfImprovementGate: true })).rejects.toThrow(
        "execution constructor must not be reached",
      )
      executor.mockClear()
      await disallowNative(value.root, policy)
      const before = await projectBytes(value.root)
      // When current policy no longer authorizes native execution, resume is read-only.
      await expect(
        runLocalAaPair({ ...input, forSelfImprovementGate: true }),
      ).rejects.toMatchObject(policyRefusal(policy))
      expect(executor).not.toHaveBeenCalled()
      expect(await projectBytes(value.root)).toEqual(before)
    },
  )
})

async function disallowNative(root: string, policy: string) {
  const path = join(root, ".goppi/policy.json")
  if (policy === "missing") await rm(path)
  else
    await writeFile(
      path,
      policy === "malformed"
        ? "{"
        : policy === "invalid-schema"
          ? "{}"
          : JSON.stringify({
              schema: "goppi.policy.v1",
              scheduler: { enabled: false },
              sandbox: { container_required_for_automation: true },
            }),
    )
}

function policyRefusal(policy: string) {
  switch (policy) {
    case "container-required":
      return { code: "NATIVE_POLICY_REQUIRES_CONTAINER" }
    case "malformed":
      return { code: "NATIVE_POLICY_INVALID" }
    case "invalid-schema":
      return { code: "NATIVE_POLICY_INVALID" }
    case "missing":
      return { code: "NATIVE_POLICY_MISSING" }
    default:
      throw new Error("unrecognized test policy")
  }
}
