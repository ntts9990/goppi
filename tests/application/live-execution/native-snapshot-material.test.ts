import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  type GeneratedHarnessControl,
  inventoryHarness,
} from "../../../src/application/live-execution/harness-snapshot.js"
import { exportNativeBaselineSnapshot } from "../../../src/application/live-execution/native-snapshot.js"
import { buildNativeSnapshotMaterial } from "../../../src/application/live-execution/native-snapshot-material.js"
import { validateNativeSnapshotTree } from "../../../src/application/live-execution/native-snapshot-tree.js"
import { ensurePrivateProjectDirectory } from "../../../src/project/artifacts.js"

describe("native snapshot material", () => {
  it("preserves exact v1 snapshot bytes and adds raw blob identities", async () => {
    const root = await mkdtemp(join(tmpdir(), "native-snapshot-material-"))
    try {
      const content = "\ufeffKeep whitespace  \n"
      await mkdir(join(root, "harness", "system-prompt"), { recursive: true })
      await writeFile(join(root, "harness", "system-prompt", "main.md"), content)
      const inventory = await inventoryHarness(root, "harness")
      const controls: readonly GeneratedHarnessControl[] = [
        {
          path: `.goppi-runtime/${"a".repeat(16)}/settings.json`,
          content: '{"theme":"exact"}\n',
        },
      ]
      const material = buildNativeSnapshotMaterial({
        sourceFiles: inventory.files,
        manifest: inventory.manifest,
        generatedControls: controls,
      })
      const runRoot = await ensurePrivateProjectDirectory(
        root,
        `.goppi/workspaces/${"b".repeat(64)}`,
      )
      const published = await exportNativeBaselineSnapshot(runRoot, inventory, controls)

      expect(material).toMatchObject({
        source_digest: "sha256:34ff0aa160009ba2985fcf77621a71baa55e22ecfa91c3bec12fb55a29249ab6",
        harness_version: "sha256:7547bf9f4508d1d297db3d785a6da2d14c54df3e5315c0d31205ea61a02e295d",
      })
      expect(material.source_digest).toBe(published.reference.source_digest)
      expect(material.harness_version).toBe(published.harness_version)
      expect(material.files.map(({ path, role }) => ({ path, role }))).toEqual([
        { path: ".goppi-runtime/aaaaaaaaaaaaaaaa/settings.json", role: "generated_control" },
        { path: ".goppi-snapshot.json", role: "snapshot_manifest" },
        { path: "system-prompt/main.md", role: "source" },
      ])
      expect(
        material.files.map(({ path, raw_blob_sha256, snapshot_file_digest, bytes }) => ({
          path,
          raw_blob_sha256,
          snapshot_file_digest,
          bytes,
        })),
      ).toEqual([
        {
          path: ".goppi-runtime/aaaaaaaaaaaaaaaa/settings.json",
          raw_blob_sha256:
            "sha256:c113ba8ddd9e5a7046bb23cb0754af14bcaa480e6ff101dca2bab00f7d8f9818",
          snapshot_file_digest:
            "sha256:6f9032fff6dafbfa6f5e33ee6b705687247e55c24ae3af68ac8652926cb8aacd",
          bytes: 18,
        },
        {
          path: ".goppi-snapshot.json",
          raw_blob_sha256:
            "sha256:84db1be08e1e284f1b94b903d0c007b8b77d1513bef68c5a34ebc60b45ebcee7",
          snapshot_file_digest:
            "sha256:13e51a1b9489cec3bac2c759656c1b725f123fe676f298bf61250b68e99346ee",
          bytes: 1098,
        },
        {
          path: "system-prompt/main.md",
          raw_blob_sha256:
            "sha256:f1ee0043f9103c1f9b57ded2b3153a4fc3cb99f9f24e3cef1dd6d3dbb6cd9df7",
          snapshot_file_digest:
            "sha256:18cf2fd92d07837016bed63841a81dbb397fe81b9895e916b64a024363a28287",
          bytes: 21,
        },
      ])
      for (const file of material.files) {
        const bytes = await readFile(join(runRoot, "baseline", file.path))
        expect(bytes.equals(Buffer.from(file.content, "utf8"))).toBe(true)
        expect(file.raw_blob_sha256).toMatch(/^sha256:[a-f0-9]{64}$/)
      }
      expect(await readFile(join(runRoot, "baseline", "system-prompt/main.md"), "utf8")).toBe(
        content,
      )
      expect(material.snapshot_manifest_content).toBe(
        await readFile(join(runRoot, "baseline", ".goppi-snapshot.json"), "utf8"),
      )
      await expect(
        validateNativeSnapshotTree(join(runRoot, "baseline"), material.source_digest),
      ).resolves.toMatchObject({ manifest: material.snapshot_manifest })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("computes raw SHA-256 independently from the native snapshot-file digest", async () => {
    const root = await mkdtemp(join(tmpdir(), "native-snapshot-digests-"))
    try {
      await mkdir(join(root, "harness", "memory"), { recursive: true })
      await writeFile(join(root, "harness", "memory", "state.md"), "same bytes\n")
      const inventory = await inventoryHarness(root, "harness")
      const material = buildNativeSnapshotMaterial({
        sourceFiles: inventory.files,
        manifest: inventory.manifest,
        generatedControls: [],
      })
      const source = material.files.find((file) => file.role === "source")
      expect(source?.raw_blob_sha256).toBe(
        "sha256:abb7f0ae43ba52cc56233a5ecb4dfa11765f26b1282a18346d811b6a85af19c1",
      )
      expect(source?.snapshot_file_digest).not.toBe(source?.raw_blob_sha256)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
