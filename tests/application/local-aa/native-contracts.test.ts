import { createHash } from "node:crypto"
import { readFile, rm } from "node:fs/promises"
import { afterEach, describe, expect, it } from "vitest"
import { deriveLocalAaAttemptId } from "../../../src/application/local-aa/contracts.js"
import { createNativeAaRequestCommitment } from "../../../src/application/local-aa/native-evidence.js"
import {
  createNativeAaPairPlan,
  LocalAaPairPlanAuthoringV2Schema,
  verifyNativeAaPairPlan,
} from "../../../src/application/local-aa/native-plan.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import { NativeProcessRequestSchema } from "../../../src/runtime/native-contracts.js"
import { createNativeAaFixture } from "./native-fixtures.js"

const roots: string[] = []
const key = new Uint8Array(32).fill(4)
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})
describe("native A/A contracts", () => {
  it.each([
    ["stable host executable", false],
    ["owned executable copy", true],
  ])("binds the exact bytes of the %s", async (_label, ownedExecutable) => {
    const value = await createNativeAaFixture({ ownedExecutable })
    roots.push(value.root)
    const expected = `sha256:${createHash("sha256")
      .update(await readFile(value.executablePath))
      .digest("hex")}`
    expect(value.plan.runner.executable.content_digest).toBe(expected)
    expect(value.plan.verifier.executable.content_digest).toBe(expected)
  })
  it("seals native identities and rejects authentication from another operator", async () => {
    // Given native authoring with real executable bytes.
    const value = await createNativeAaFixture()
    roots.push(value.root)
    // When the plan is sealed for one operator.
    const input = {
      authoring: value.plan,
      approvedDraftDigest: value.plan.approved_draft,
      integrityKey: key,
    }
    expect(() => createNativeAaPairPlan(input)).toThrow(
      expect.objectContaining({ code: "VERSION_ONLY_FOR_THE_GATE" }),
    )
    const plan = createNativeAaPairPlan({ ...input, forSelfImprovementGate: true })
    // Then only the same key authenticates it; native and Docker attempts have distinct domains.
    expect(verifyNativeAaPairPlan(plan, key)).toEqual(plan)
    expect(() => verifyNativeAaPairPlan(plan, new Uint8Array(32).fill(5))).toThrow(
      "LOCAL_AA_ARTIFACT_INVALID",
    )
    expect(
      deriveLocalAaAttemptId(plan.content_digest, 0, "baseline", "case", "runner", "native"),
    ).not.toBe(deriveLocalAaAttemptId(plan.content_digest, 0, "baseline", "case", "runner"))
  })
  it("rejects container guarantees at native authoring", async () => {
    // Given a native authoring plan.
    const value = await createNativeAaFixture()
    roots.push(value.root)
    // When the author requests an unsupported memory guarantee.
    const parsed = LocalAaPairPlanAuthoringV2Schema.safeParse({
      ...value.plan,
      resources: { ...value.plan.resources, memory_bytes: 1024 },
    })
    // Then the boundary refuses that plan.
    expect(parsed.success).toBe(false)
  })
  it("commits private input without persisting it and binds argv", () => {
    // Given native request material containing private stdin.
    const request = NativeProcessRequestSchema.parse({
      schema: "goppi.native_process_request.v1",
      attempt_id: "native-request",
      operation: "runner",
      profile_identity_digest: `sha256:${"a".repeat(64)}`,
      executable: { path: process.execPath, content_digest: `sha256:${"b".repeat(64)}` },
      argv: ["-e", "process.stdout.write('one')"],
      harness_snapshot: {
        source_leaf_relative: `.goppi/workspaces/${"c".repeat(64)}/baseline`,
        source_digest: `sha256:${"d".repeat(64)}`,
      },
      working_directory_relative: "work",
      stdin: { content: "PRIVATE_REQUEST_CANARY", max_bytes: 1024 },
      environment: { CI: "1" },
      private_environment_names: [],
      limits: {
        workload_timeout_ms: 1000,
        termination_grace_ms: 100,
        stdout_bytes: 1024,
        stderr_bytes: 1024,
      },
    })
    // When the public request commitment is constructed.
    const commitment = createNativeAaRequestCommitment(request, key)
    // Then the private text is absent and changing argv changes request identity.
    expect(canonicalJson(commitment)).not.toContain("PRIVATE_REQUEST_CANARY")
    expect(
      createNativeAaRequestCommitment(
        { ...request, argv: ["-e", "process.stdout.write('two')"] },
        key,
      ).request_digest,
    ).not.toBe(commitment.request_digest)
  })
})
