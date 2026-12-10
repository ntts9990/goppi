import { cp, mkdtemp, readFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import {
  executeBaselineDiscovery,
  inspectBaselineDiscovery,
  prepareBaselineDiscovery,
} from "../../src/application/baseline-discovery/service.js"
import { loadLocalIntegrityKey } from "../../src/application/live-execution/integrity-key.js"
import { calculateLengthPrefixedSha256 } from "../../src/content-addressing/length-prefixed-sha256.js"
import {
  ensurePrivateProjectDirectory,
  ensurePrivateProjectJsonTemplate,
} from "../../src/project/artifacts.js"
import { canonicalProjectRoot } from "../../src/project/private-filesystem.js"
import { enrollProjectDataIdentity } from "../../src/project/project-identity-store.js"
import {
  activateWorkspaceAuthority,
  readWorkspaceAuthority,
  WORKSPACE_AUTHORITY_PATHS,
  WorkspaceAuthorityError,
} from "../../src/project/workspace-authority-store.js"
import { createNativeAaFixture } from "./local-aa/native-fixtures.js"

const roots = new Set<string>()

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("workspace authority core", () => {
  it("reads missing authority without creating project state", async () => {
    const root = await temporaryRoot("authority-read")

    await expect(readWorkspaceAuthority(root)).resolves.toBeUndefined()
    await expect(stat(join(root, ".goppi"))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("requires explicit data enrollment and converges concurrent activation", async () => {
    const root = await temporaryRoot("authority-concurrent")
    await expect(activateWorkspaceAuthority(root)).rejects.toMatchObject({
      code: "WORKSPACE_AUTHORITY_DATA_IDENTITY_REQUIRED",
    })
    await enrollProjectDataIdentity(root)

    const activations = await Promise.all(
      Array.from({ length: 12 }, () => activateWorkspaceAuthority(root)),
    )

    expect(new Set(activations.map(({ authority }) => authority.record.authority_id))).toHaveLength(
      1,
    )
    expect(new Set(activations.map(({ authority }) => authority.binding_digest))).toHaveLength(1)
    expect(activations.filter(({ disposition }) => disposition === "created")).toHaveLength(1)
    expect(activations.filter(({ disposition }) => disposition === "existing")).toHaveLength(11)
    expect(JSON.stringify(activations)).not.toContain("key_hex")
  })

  it("fails closed after key loss and never mints a replacement", async () => {
    const root = await temporaryRoot("authority-key-loss")
    await enrollProjectDataIdentity(root)
    await activateWorkspaceAuthority(root)
    await rm(join(root, WORKSPACE_AUTHORITY_PATHS.key))

    await expect(readWorkspaceAuthority(root)).rejects.toMatchObject({
      code: "WORKSPACE_AUTHORITY_INCOMPLETE",
    })
    await expect(activateWorkspaceAuthority(root)).rejects.toMatchObject({
      code: "WORKSPACE_AUTHORITY_INCOMPLETE",
    })
    await expect(stat(join(root, WORKSPACE_AUTHORITY_PATHS.key))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it("exposes a missing record as incomplete and explicit activation reconstructs the same authority", async () => {
    const root = await temporaryRoot("authority-prefix")
    await enrollProjectDataIdentity(root)
    const original = await activateWorkspaceAuthority(root)
    await rm(join(root, WORKSPACE_AUTHORITY_PATHS.record))

    await expect(readWorkspaceAuthority(root)).rejects.toMatchObject({
      code: "WORKSPACE_AUTHORITY_INCOMPLETE",
    })
    const activated = await activateWorkspaceAuthority(root)
    expect(activated.disposition).toBe("created")
    expect(activated.authority.record.authority_id).toBe(original.authority.record.authority_id)
    expect(activated.authority.binding_digest).toBe(original.authority.binding_digest)
    await expect(readWorkspaceAuthority(root)).resolves.toEqual(activated.authority)
  })

  it("recovers the exact key-only crash prefix without changing authority identity", async () => {
    const root = await temporaryRoot("authority-key-prefix")
    await enrollProjectDataIdentity(root)
    await expect(
      activateWorkspaceAuthority(root, {
        afterKeyIntent: () => {
          throw new Error("fixture crash after key intent")
        },
      }),
    ).rejects.toThrow("fixture crash after key intent")
    const keyPrefix = JSON.parse(
      await readFile(join(root, WORKSPACE_AUTHORITY_PATHS.key), "utf8"),
    ) as { authority_id: string }
    await expect(readWorkspaceAuthority(root)).rejects.toMatchObject({
      code: "WORKSPACE_AUTHORITY_INCOMPLETE",
    })

    const activated = await activateWorkspaceAuthority(root)
    expect(activated.authority.record.authority_id).toBe(keyPrefix.authority_id)
    expect(activated.disposition).toBe("created")
  })

  it("recovers the exact key plus marker crash prefix", async () => {
    const root = await temporaryRoot("authority-marker-prefix")
    await enrollProjectDataIdentity(root)
    await expect(
      activateWorkspaceAuthority(root, {
        afterRequiredMarker: () => {
          throw new Error("fixture crash after required marker")
        },
      }),
    ).rejects.toThrow("fixture crash after required marker")
    const markerPrefix = JSON.parse(
      await readFile(join(root, WORKSPACE_AUTHORITY_PATHS.required), "utf8"),
    ) as { authority_id: string }
    await expect(readWorkspaceAuthority(root)).rejects.toMatchObject({
      code: "WORKSPACE_AUTHORITY_INCOMPLETE",
    })

    const activated = await activateWorkspaceAuthority(root)
    expect(activated.authority.record.authority_id).toBe(markerPrefix.authority_id)
    expect(activated.disposition).toBe("created")
  })

  it.each([
    ".goppi/native-attempts/attempt-one",
    ".goppi/native-study-collections/study-one/grant-consumption.json",
    ".goppi/runs/orphan-run-id",
    ".goppi/workspaces/orphan-workspace",
    ".goppi/control/unknown-control",
    ".goppi/staging/unknown-stage",
  ])("refuses activation when bounded audit finds state under %s", async (path) => {
    const root = await temporaryRoot("authority-active")
    await enrollProjectDataIdentity(root)
    await ensurePrivateProjectDirectory(root, path)

    await expect(activateWorkspaceAuthority(root)).rejects.toMatchObject({
      code: "WORKSPACE_AUTHORITY_DESTINATION_NOT_CLEAN",
    })
    await expect(stat(join(root, WORKSPACE_AUTHORITY_PATHS.required))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it("publishes the required marker before its final audit and refuses a racing writer", async () => {
    const root = await temporaryRoot("authority-race")
    await enrollProjectDataIdentity(root)

    await expect(
      activateWorkspaceAuthority(root, {
        afterRequiredMarker: async () => {
          await ensurePrivateProjectDirectory(root, ".goppi/runs/racing-orphan-run")
        },
      }),
    ).rejects.toMatchObject({ code: "WORKSPACE_AUTHORITY_DESTINATION_NOT_CLEAN" })
    await expect(stat(join(root, WORKSPACE_AUTHORITY_PATHS.required))).resolves.toBeDefined()
    await expect(stat(join(root, WORKSPACE_AUTHORITY_PATHS.key))).resolves.toBeDefined()
    await expect(stat(join(root, WORKSPACE_AUTHORITY_PATHS.record))).rejects.toMatchObject({
      code: "ENOENT",
    })
    await expect(readWorkspaceAuthority(root)).rejects.toMatchObject({
      code: "WORKSPACE_AUTHORITY_INCOMPLETE",
    })
  })

  it("binds authority to its canonical root and keeps local integrity bytes separate", async () => {
    const root = await temporaryRoot("authority-root")
    await enrollProjectDataIdentity(root)
    await loadLocalIntegrityKey(root, { create: true })
    const localIntegrity = await Promise.all(
      ["key.json", "identity.json"].map((file) =>
        readFile(join(root, ".goppi/local-integrity", file)),
      ),
    )
    await activateWorkspaceAuthority(root)
    expect(
      await Promise.all(
        ["key.json", "identity.json"].map((file) =>
          readFile(join(root, ".goppi/local-integrity", file)),
        ),
      ),
    ).toEqual(localIntegrity)

    const clone = await temporaryRoot("authority-clone")
    await cp(join(root, ".goppi"), join(clone, ".goppi"), { recursive: true })
    await expect(readWorkspaceAuthority(clone)).rejects.toMatchObject({
      code: "WORKSPACE_AUTHORITY_ROOT_MISMATCH",
    })
  })

  it("rejects corrupted required state without exposing parser details", async () => {
    const root = await temporaryRoot("authority-corrupt")
    await enrollProjectDataIdentity(root)
    await ensurePrivateProjectJsonTemplate(root, WORKSPACE_AUTHORITY_PATHS.required, {
      schema: "goppi.workspace_authority_required.v1",
      data_identity_digest: `sha256:${"a".repeat(64)}`,
      authority_required: true,
      content_digest: `sha256:${"b".repeat(64)}`,
    })

    const error = await readWorkspaceAuthority(root).catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(WorkspaceAuthorityError)
    expect(error).toMatchObject({ code: "WORKSPACE_AUTHORITY_INVALID" })
    expect(JSON.stringify(error)).not.toContain("data_identity_digest")
  })
})

describe("baseline authority selection", () => {
  it("preserves the exact legacy root plus local-integrity binding when authority is absent", async () => {
    const value = await baselineFixture("legacy-authority")
    const preparation = await prepareBaselineDiscovery({
      projectRoot: value.root,
      alias: value.alias,
      plan: value.plan,
    })
    const key = await loadLocalIntegrityKey(value.root, { create: false })
    const expected = calculateLengthPrefixedSha256([
      "goppi:baseline-discovery-workspace-authority:v1",
      await canonicalProjectRoot(value.root),
      Buffer.from(key).toString("hex"),
    ])

    expect(preparation.workspace_authority_digest).toBe(expected)
  })

  it("binds new preparation to explicit authority and refuses a relocated clone before dispatch", async () => {
    const value = await baselineFixture("bound-authority")
    await enrollProjectDataIdentity(value.root)
    const activated = await activateWorkspaceAuthority(value.root)
    const preparation = await prepareBaselineDiscovery({
      projectRoot: value.root,
      alias: value.alias,
      plan: value.plan,
    })
    expect(preparation.workspace_authority_digest).toBe(activated.authority.binding_digest)
    const grant = baselineGrant(value.alias, preparation.input_binding_digest)

    const clone = await temporaryRoot("bound-authority-clone")
    await cp(value.root, clone, { recursive: true })
    await expect(
      inspectBaselineDiscovery({ projectRoot: clone, alias: value.alias }),
    ).resolves.toMatchObject({ state: "prepared" })
    await expect(
      executeBaselineDiscovery({
        projectRoot: clone,
        alias: value.alias,
        authorization: grant,
        now: new Date("2026-10-11T01:00:00.000Z"),
      }),
    ).rejects.toMatchObject({ code: "BASELINE_DISCOVERY_AUTHORITY_INVALID" })
    await expect(
      stat(join(clone, `.goppi/baseline-discoveries/${value.alias}/grant-consumption.json`)),
    ).rejects.toMatchObject({ code: "ENOENT" })
  })
})

async function baselineFixture(alias: string) {
  const fixture = await createNativeAaFixture()
  roots.add(fixture.root)
  return {
    ...fixture,
    alias,
    plan: {
      schema: "goppi.baseline_discovery_plan_authoring.v1" as const,
      plan_id: `${alias}-plan`,
      approved_draft: fixture.authored.draft.content_digest,
      backend: "native" as const,
      runner: fixture.plan.runner,
      verifier: fixture.plan.verifier,
      resources: fixture.plan.resources,
      rollout_budget: {
        max_fresh_runner_attempts: fixture.approved.partition.explore_case_ids.length,
        max_reported_cost_usd: 0,
        reported_cost_is_not_provider_billing_cap: true as const,
      },
      retention_profile: "verdict_only" as const,
    },
  }
}

function baselineGrant(alias: string, inputBindingDigest: string) {
  return {
    schema: "goppi.baseline_execution_grant.v1" as const,
    authorization_id: `${alias}-grant`,
    run_alias: alias,
    input_binding_digest: inputBindingDigest,
    authorized_by: "authority-test",
    authorized_at: "2026-10-11T00:00:00.000Z",
    expires_at: "2026-10-12T00:00:00.000Z",
    max_fresh_runner_attempts: 2,
    max_reported_cost_usd: 0,
    reported_cost_is_not_provider_billing_cap: true as const,
  }
}

async function temporaryRoot(label: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), `goppi-${label}-`))
  roots.add(root)
  return root
}
