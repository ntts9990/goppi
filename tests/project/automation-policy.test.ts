import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"
import { assertNativeAutomationAllowed } from "../../src/project/automation-policy.js"

const roots: string[] = []
const allowedPolicy = {
  schema: "goppi.policy.v1",
  scheduler: { enabled: false },
  sandbox: { container_required_for_automation: false },
} as const

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function project() {
  const root = await mkdtemp(join(tmpdir(), "goppi-native-policy-"))
  roots.push(root)
  await mkdir(join(root, ".goppi"), { mode: 0o700 })
  const policyPath = join(root, ".goppi/policy.json")
  await writeFile(policyPath, JSON.stringify(allowedPolicy), { mode: 0o600 })
  return { root, policyPath }
}

describe("native automation policy owner", () => {
  it("allows the reviewed native policy and names a restrictive policy without a fictitious command", async () => {
    const fixture = await project()
    await expect(assertNativeAutomationAllowed(fixture.root)).resolves.toBeUndefined()
    await writeFile(
      fixture.policyPath,
      JSON.stringify({
        ...allowedPolicy,
        sandbox: { container_required_for_automation: true },
      }),
    )
    await expect(assertNativeAutomationAllowed(fixture.root)).rejects.toMatchObject({
      code: "NATIVE_POLICY_REQUIRES_CONTAINER",
    })
    await expect(assertNativeAutomationAllowed(fixture.root)).rejects.not.toThrow("--docker-plan")
  })

  it.each(["malformed", "invalid-schema", "oversized", "wrong-mode", "symlink"])(
    "returns one finite invalid-policy code for %s without exposing source bytes",
    async (kind) => {
      const fixture = await project()
      const canary = "PRIVATE_POLICY_VALUE_CANARY"
      if (kind === "malformed") await writeFile(fixture.policyPath, `{${canary}`)
      if (kind === "invalid-schema") await writeFile(fixture.policyPath, "{}")
      if (kind === "oversized")
        await writeFile(
          fixture.policyPath,
          `${JSON.stringify(allowedPolicy)}${" ".repeat(64 * 1024)}`,
        )
      if (kind === "wrong-mode") await chmod(fixture.policyPath, 0o644)
      if (kind === "symlink") {
        await rm(fixture.policyPath)
        const target = join(fixture.root, "private-target.json")
        await writeFile(target, JSON.stringify(allowedPolicy), { mode: 0o600 })
        await symlink(target, fixture.policyPath)
      }
      let failure: unknown
      try {
        await assertNativeAutomationAllowed(fixture.root)
      } catch (cause) {
        failure = cause
      }
      expect(failure).toMatchObject({ code: "NATIVE_POLICY_INVALID" })
      expect(JSON.stringify(failure)).not.toContain(canary)
    },
  )

  it("separates missing policy from invalid policy", async () => {
    const fixture = await project()
    await rm(fixture.policyPath)
    await expect(assertNativeAutomationAllowed(fixture.root)).rejects.toMatchObject({
      code: "NATIVE_POLICY_MISSING",
    })
  })
})
