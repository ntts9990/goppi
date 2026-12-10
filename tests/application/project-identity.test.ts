import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"
import {
  sealBaselineGrantConsumption,
  verifyBaselineGrantConsumption,
} from "../../src/application/baseline-discovery/contracts.js"
import { initializeProject } from "../../src/application/init.js"
import { loadLocalIntegrityKey } from "../../src/application/live-execution/integrity-key.js"
import {
  ensurePrivateProjectDirectory,
  ensurePrivateProjectJsonTemplate,
} from "../../src/project/artifacts.js"
import {
  enrollProjectDataIdentity,
  PROJECT_DATA_IDENTITY_PATH,
  ProjectDataIdentityError,
  readProjectDataIdentity,
} from "../../src/project/project-identity-store.js"

const DIGEST = (character: string) => `sha256:${character.repeat(64)}`
const roots = new Set<string>()

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("portable project data identity", () => {
  it("reads an unenrolled project without creating private state", async () => {
    const root = await temporaryRoot("identity-read")

    await expect(readProjectDataIdentity(root)).resolves.toBeUndefined()
    await expect(stat(join(root, ".goppi"))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("converges concurrent explicit enrollment on one immutable UUID", async () => {
    const root = await temporaryRoot("identity-concurrent")

    const enrolled = await Promise.all(
      Array.from({ length: 16 }, () => enrollProjectDataIdentity(root)),
    )

    expect(new Set(enrolled.map(({ identity }) => identity.data_id))).toHaveLength(1)
    expect(new Set(enrolled.map(({ identity }) => identity.content_digest))).toHaveLength(1)
    expect(enrolled.filter(({ disposition }) => disposition === "created")).toHaveLength(1)
    expect(enrolled.filter(({ disposition }) => disposition === "existing")).toHaveLength(15)
    await expect(readProjectDataIdentity(root)).resolves.toEqual(enrolled[0]?.identity)
  })

  it("fails closed on corrupted identity bytes without replacing them", async () => {
    const root = await temporaryRoot("identity-corrupt")
    await ensurePrivateProjectJsonTemplate(root, PROJECT_DATA_IDENTITY_PATH, {
      schema: "goppi.project_data_identity.v1",
      data_id: "not-a-uuid",
      content_digest: DIGEST("a"),
    })
    const before = await readFile(join(root, PROJECT_DATA_IDENTITY_PATH))

    await expect(readProjectDataIdentity(root)).rejects.toBeInstanceOf(ProjectDataIdentityError)
    await expect(enrollProjectDataIdentity(root)).rejects.toBeInstanceOf(ProjectDataIdentityError)
    expect(await readFile(join(root, PROJECT_DATA_IDENTITY_PATH))).toEqual(before)
  })

  it("adds data identity without changing config, policy, integrity key, or signed grant state", async () => {
    const root = await legacyProject("identity-legacy-preserve")
    const key = await loadLocalIntegrityKey(root, { create: true })
    const consumption = sealBaselineGrantConsumption(
      {
        schema: "goppi.baseline_execution_grant_consumption.v1",
        alias: "legacy-run",
        authorization_id: "legacy-grant",
        authorization_digest: DIGEST("a"),
        input_binding_digest: DIGEST("b"),
        consumed_at: "2026-10-11T00:00:00.000Z",
        status: "consumed_before_dispatch",
      },
      key,
    )
    const protectedPaths = [
      ".goppi/config.json",
      ".goppi/policy.json",
      ".goppi/local-integrity/key.json",
      ".goppi/local-integrity/identity.json",
    ]
    const before = await Promise.all(protectedPaths.map((path) => readFile(join(root, path))))

    await enrollProjectDataIdentity(root)

    const after = await Promise.all(protectedPaths.map((path) => readFile(join(root, path))))
    expect(after).toEqual(before)
    const reloadedKey = await loadLocalIntegrityKey(root, { create: false })
    expect(reloadedKey).toEqual(key)
    expect(verifyBaselineGrantConsumption(consumption, reloadedKey)).toEqual(consumption)
  })

  it("creates identity for a genuinely fresh init and preserves it on retry", async () => {
    const root = await temporaryRoot("identity-fresh-init")
    await mkdir(join(root, "harness"))

    const first = await initializeProject(root, "harness")
    const identity = await readProjectDataIdentity(root)
    const identityBytes = await readFile(join(root, PROJECT_DATA_IDENTITY_PATH))
    const second = await initializeProject(root, "harness")

    expect(identity).toBeDefined()
    expect(first.created).toContain(PROJECT_DATA_IDENTITY_PATH)
    expect(second.existing).toContain(PROJECT_DATA_IDENTITY_PATH)
    expect(await readProjectDataIdentity(root)).toEqual(identity)
    expect(await readFile(join(root, PROJECT_DATA_IDENTITY_PATH))).toEqual(identityBytes)
  })

  it("does not enroll or activate identity when init opens a legacy private namespace", async () => {
    const root = await temporaryRoot("identity-legacy-init")
    await mkdir(join(root, "harness"))
    await ensurePrivateProjectDirectory(root, ".goppi")

    const result = await initializeProject(root, "harness")

    expect(result.created).not.toContain(PROJECT_DATA_IDENTITY_PATH)
    expect(result.existing).not.toContain(PROJECT_DATA_IDENTITY_PATH)
    await expect(readProjectDataIdentity(root)).resolves.toBeUndefined()
    await expect(stat(join(root, ".goppi/identity"))).rejects.toMatchObject({ code: "ENOENT" })
  })
})

async function legacyProject(label: string): Promise<string> {
  const root = await temporaryRoot(label)
  await mkdir(join(root, "harness"))
  await ensurePrivateProjectDirectory(root, ".goppi")
  await initializeProject(root, "harness")
  return root
}

async function temporaryRoot(label: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), `goppi-${label}-`))
  roots.add(root)
  return root
}
