import { createHash } from "node:crypto"
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { expect, it } from "vitest"
import { sealBaselineGrantConsumption } from "../../src/application/baseline-discovery/contracts.js"
import { createBaselineDiscoveryStore } from "../../src/application/baseline-discovery/store.js"

const key = new Uint8Array(32).fill(7)
const digest = (character: string) => `sha256:${character.repeat(64)}`

function consumption(alias: string, authorizationId = "approved-grant") {
  return sealBaselineGrantConsumption(
    {
      schema: "goppi.baseline_execution_grant_consumption.v1",
      alias,
      authorization_id: authorizationId,
      authorization_digest: digest("a"),
      input_binding_digest: digest("b"),
      consumed_at: "2026-10-25T00:00:00.000Z",
      status: "consumed_before_dispatch",
    },
    key,
  )
}

it("claims one immutable baseline grant and preserves its exact private bytes on retry", async () => {
  const root = await mkdtemp(join(tmpdir(), "goppi-baseline-claim-"))
  try {
    const store = createBaselineDiscoveryStore({
      projectRoot: root,
      alias: "study-source",
      key,
      budget: { remainingBytes: 1024 * 1024 },
    })
    const value = consumption("study-source")
    expect(await store.claimConsumption(value)).toBe("claimed")
    const path = join(root, ".goppi/baseline-discoveries/study-source/grant-consumption.json")
    const before = await readFile(path)
    expect(before.at(-1)).toBe(10)
    expect((await stat(path)).mode & 0o777).toBe(0o600)
    expect(await store.claimConsumption(value)).toBe("existing")
    expect(await store.claimConsumption(consumption("study-source", "other-grant"))).toBe(
      "existing",
    )
    expect(await readFile(path)).toEqual(before)
    expect(await store.readConsumption()).toEqual(value)
    expect(createHash("sha256").update(before).digest("hex")).toBe(
      "0826bcb017995b6389feee6b09c14bc72e5f8b9e3acea97c718b6506576643f9",
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it("refuses an invalid proposed tag and an occupied malformed claim", async () => {
  const root = await mkdtemp(join(tmpdir(), "goppi-baseline-claim-invalid-"))
  try {
    const store = createBaselineDiscoveryStore({
      projectRoot: root,
      alias: "invalid",
      key,
      budget: { remainingBytes: 1024 * 1024 },
    })
    const value = consumption("invalid")
    await expect(
      store.claimConsumption({ ...value, authentication_tag: digest("0") }),
    ).rejects.toMatchObject({ code: "LOCAL_AA_ARTIFACT_INVALID" })
    const path = join(root, ".goppi/baseline-discoveries/invalid/grant-consumption.json")
    await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" })
    expect(await store.claimConsumption(value)).toBe("claimed")
    await writeFile(path, "{malformed\n")
    await expect(store.claimConsumption(value)).rejects.toMatchObject({
      code: "BASELINE_DISCOVERY_ARTIFACT_INVALID",
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it("elects one concurrent claimant and retains the winner's authenticated record", async () => {
  const root = await mkdtemp(join(tmpdir(), "goppi-baseline-claim-race-"))
  try {
    const stores = [0, 1].map(() =>
      createBaselineDiscoveryStore({
        projectRoot: root,
        alias: "race",
        key,
        budget: { remainingBytes: 1024 * 1024 },
      }),
    )
    const [leftStore, rightStore] = stores
    if (leftStore === undefined || rightStore === undefined) throw new Error("missing stores")
    const left = consumption("race", "grant-left")
    const right = consumption("race", "grant-right")
    const [first, second] = await Promise.all([
      leftStore.claimConsumption(left),
      rightStore.claimConsumption(right),
    ])
    expect([first, second].sort()).toEqual(["claimed", "existing"])
    const stored = await leftStore.readConsumption()
    expect([left, right]).toContainEqual(stored)
    await expect(leftStore.claimConsumption(consumption("other"))).rejects.toThrow(
      "BASELINE_DISCOVERY_IDENTITY_CONFLICT",
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
