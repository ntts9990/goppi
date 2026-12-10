import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"
import { manifestForFiles } from "../../../src/application/live-execution/harness-snapshot.js"
import { buildNativeSnapshotMaterial } from "../../../src/application/live-execution/native-snapshot-material.js"
import {
  captureNativeWorkspaceGraphV2,
  readNativeWorkspaceGraphV2,
} from "../../../src/application/live-execution/native-workspace-graph.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import { sealProjectDataIdentity } from "../../../src/project/project-identity-contracts.js"
import { calculateHarnessFileDigest } from "../../../src/proposals/digests.js"

const fault = vi.hoisted(() => ({ count: 0, failAfter: 0 }))

vi.mock("../../../src/project/immutable-artifacts.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../../src/project/immutable-artifacts.js")>()
  const after = async <T>(operation: () => Promise<T>) => {
    const result = await operation()
    fault.count += 1
    if (fault.failAfter === fault.count) throw new Error("INJECTED_GRAPH_PUBLICATION_FAILURE")
    return result
  }
  return {
    ...actual,
    writeImmutableProjectText: (...args: Parameters<typeof actual.writeImmutableProjectText>) =>
      after(() => actual.writeImmutableProjectText(...args)),
    writeImmutableProjectJson: (...args: Parameters<typeof actual.writeImmutableProjectJson>) =>
      after(() => actual.writeImmutableProjectJson(...args)),
  }
})

const roots = new Set<string>()

afterEach(async () => {
  fault.count = 0
  fault.failAfter = 0
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("native workspace graph publication recovery", () => {
  it("fails closed for every canonical prefix and exact-retries without changing identity", async () => {
    const identity = sealProjectDataIdentity({
      schema: "goppi.project_data_identity.v1",
      data_id: "00000000-0000-4000-8000-000000000123",
    })
    const material = fixtureMaterial()
    const referenceRoot = await projectRoot("native-graph-reference", identity)
    const reference = await captureNativeWorkspaceGraphV2({
      projectRoot: referenceRoot,
      dataIdentity: identity,
      material,
    })
    expect(fault.count).toBe(6)

    for (let failAfter = 1; failAfter <= 6; failAfter += 1) {
      const root = await projectRoot(`native-graph-prefix-${failAfter}`, identity)
      fault.count = 0
      fault.failAfter = failAfter
      await expect(
        captureNativeWorkspaceGraphV2({ projectRoot: root, dataIdentity: identity, material }),
      ).rejects.toThrow("INJECTED_GRAPH_PUBLICATION_FAILURE")

      const read = readNativeWorkspaceGraphV2({
        projectRoot: root,
        graphDigest: reference.graph.graph_digest,
        bindingDigest: reference.binding.content_digest,
        expectedDataIdentityDigest: identity.content_digest,
      })
      if (failAfter < 6) await expect(read).rejects.toThrow()
      else await expect(read).resolves.toMatchObject(reference)

      fault.count = 0
      fault.failAfter = 0
      await expect(
        captureNativeWorkspaceGraphV2({ projectRoot: root, dataIdentity: identity, material }),
      ).resolves.toEqual(reference)
    }
  })
})

function fixtureMaterial() {
  const sourceFiles = [
    source("harness/system-prompt.md", "system_prompt", "prompt\n"),
    source("harness/memory/context.md", "memory", "memory\n"),
  ] as const
  return buildNativeSnapshotMaterial({
    sourceFiles,
    manifest: manifestForFiles(sourceFiles),
    generatedControls: [
      { path: `.goppi-runtime/${"b".repeat(16)}/settings.json`, content: "{}\n" },
    ],
  })
}

function source(path: string, component: "system_prompt" | "memory", content: string) {
  return {
    path,
    component,
    content,
    digest: calculateHarnessFileDigest(content),
    bytes: Buffer.byteLength(content, "utf8"),
  } as const
}

async function projectRoot(prefix: string, identity: ReturnType<typeof sealProjectDataIdentity>) {
  const root = await mkdtemp(join(tmpdir(), `${prefix}-`))
  roots.add(root)
  await mkdir(join(root, ".goppi/identity"), { recursive: true, mode: 0o700 })
  await writeFile(join(root, ".goppi/identity/data.json"), `${canonicalJson(identity)}\n`, {
    mode: 0o600,
  })
  return root
}
