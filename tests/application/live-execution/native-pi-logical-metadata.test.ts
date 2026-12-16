import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import {
  projectNativePiLogicalProfiles,
  saveNativePiLogicalProfileMetadata,
} from "../../../src/application/live-execution/native-pi-logical-metadata.js"
import { materializeNativePiProfileForDescriptor } from "../../../src/application/live-execution/native-pi-profile.js"
import type { NativeHarnessSnapshot } from "../../../src/application/live-execution/native-snapshot.js"
import { PI_1_8_0_PROFILE_DESCRIPTOR } from "../../../src/application/live-execution/pi-profile-descriptor.js"
import { enrollProjectDataIdentity } from "../../../src/project/project-identity-store.js"
import { PI_SELECTION } from "../../support/provider-selection.js"

const digest = (c: string) => `sha256:${c.repeat(64)}`
const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function fixture(root: string, helperDigest = digest("b")) {
  const profile = await materializeNativePiProfileForDescriptor(PI_1_8_0_PROFILE_DESCRIPTOR, {
    ...PI_SELECTION,
    harnessRoot: root,
    model: "example-model-1",
    maxTokens: 100,
    systemPromptPaths: [join(root, "system.md")],
    extensionPaths: [],
    skillPaths: [],
  })
  const snapshot: NativeHarnessSnapshot = {
    reference: {
      source_leaf_relative: `.goppi/workspaces/${"a".repeat(64)}/baseline`,
      source_digest: digest("c"),
    },
    harness_version: digest("d"),
    manifest: {
      system_prompt: digest("d"),
      tool_descriptions: digest("d"),
      tool_implementations: digest("d"),
      middleware: digest("d"),
      skills: digest("d"),
      subagents: digest("d"),
      memory: digest("d"),
    },
    files: [
      { path: "harness/system.md", digest: digest("a"), bytes: 5 },
      { path: "harness/middleware/helper.mjs", digest: helperDigest, bytes: 5 },
    ],
  }
  return {
    harnessRoot: root,
    snapshot,
    profiles: new Map([["case", profile]]),
    cases: [{ case_id: "case", budget: { max_tokens: 100 } }],
  }
}

it("binds snapshot closure while keeping location-specific launch identities separate", async () => {
  const first = projectNativePiLogicalProfiles(await fixture("/first/harness"))[0]
  const moved = projectNativePiLogicalProfiles(await fixture("/moved/harness"))[0]
  expect(first?.logical_profile).toEqual(moved?.logical_profile)
  expect(first?.logical_profile).toMatchObject({
    schema: "goppi.native_pi_logical_profile.v2",
    material: { profile: "native_pi_1_8_0", version: "1.8.0" },
  })
  expect(first?.launch_profile_identity_digest).not.toBe(moved?.launch_profile_identity_digest)
  const changed = projectNativePiLogicalProfiles(await fixture("/first/harness", digest("f")))[0]
  expect(first?.logical_profile.logical_profile_identity_digest).not.toBe(
    changed?.logical_profile.logical_profile_identity_digest,
  )
})

it("refuses unmatched entrypoints, budgets and altered controls", async () => {
  const input = await fixture("/first/harness")
  expect(() =>
    projectNativePiLogicalProfiles({ ...input, snapshot: { ...input.snapshot, files: [] } }),
  ).toThrow("LOGICAL_PROFILE_SOURCE_MISSING")
  expect(() =>
    projectNativePiLogicalProfiles({
      ...input,
      cases: [{ case_id: "case", budget: { max_tokens: 200 } }],
    }),
  ).toThrow("LOGICAL_PROFILE_MODEL_LIMIT_MISMATCH")
  const profile = input.profiles.get("case")
  if (!profile) throw new Error("fixture missing")
  expect(() =>
    projectNativePiLogicalProfiles({
      ...input,
      profiles: new Map([
        [
          "case",
          {
            ...profile,
            controlFiles: {
              ...profile.controlFiles,
              models: { ...profile.controlFiles.models, content: "{}" },
            },
          },
        ],
      ]),
    }),
  ).toThrow("LOGICAL_PROFILE_CONTROL_MISMATCH")
})

it("leaves legacy projects untouched and writes immutable metadata only after enrollment", async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), "goppi-logical-metadata-"))
  roots.push(projectRoot)
  const input = {
    ...(await fixture(join(projectRoot, "snapshot"))),
    projectRoot,
    planDigest: digest("e"),
  }
  expect(await saveNativePiLogicalProfileMetadata(input)).toBeUndefined()
  expect(await readdir(projectRoot)).toEqual([])
  const { identity } = await enrollProjectDataIdentity(projectRoot)
  const result = await saveNativePiLogicalProfileMetadata(input)
  expect(result?.data_identity_digest).toBe(identity.content_digest)
  expect(result?.evidence_class).toBe("content_metadata_not_execution_authority")
  expect(await saveNativePiLogicalProfileMetadata(input)).toEqual(result)
  expect(await readdir(join(projectRoot, ".goppi/identity/logical-profiles"))).toHaveLength(1)
})
