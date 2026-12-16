import { randomBytes } from "node:crypto"
import { chmod, mkdtemp, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { afterAll, afterEach, describe, expect, it, vi } from "vitest"
import { runTaskCli } from "../../src/cli/task.js"

import { openTaskWorldExecutionStore } from "../../src/runtime/task-world-execution-store.js"
import { openTaskWorldHostAuthorizationStore } from "../../src/runtime/task-world-host-authorization-store.js"
import type {
  TaskWorldLiveHostProbe,
  TaskWorldLiveHostProbeResult,
} from "../../src/runtime/task-world-live-host-probe.js"
import { HOST_TEMPORARY_ROOT } from "../support/host-temporary-root.mjs"
import { EXAMPLE_ENDPOINT, EXAMPLE_MODEL } from "../support/provider-selection.js"
import {
  cleanupExecutionFixtures,
  disposeExecutionSnapshot,
  PI_IMAGE,
  PI_IMAGE_ID,
  registerExecutionRoot,
  snapshotTask,
} from "./execution-run-fixture.js"

// `goppi task policy` refuses, before sealing, a pinned image reference the exact image owner of
// `task run` would never accept, and names the references Docker lists so the operator can fix
// the file. The probe is faked; its real-daemon behavior is in the host probe Docker test.

const EUID = process.geteuid?.() ?? 0
const DAEMON = { context_name: "default", engine_id: "fake-engine" }
const LISTED = `node@sha256:${"d".repeat(64)}`
const TAGGED = `node:24-bookworm-slim@sha256:${"d".repeat(64)}`
const describePosix = process.platform === "win32" ? describe.skip : describe

afterEach(cleanupExecutionFixtures)
afterAll(disposeExecutionSnapshot)

async function newDirectory(prefix: string): Promise<string> {
  const path = await mkdtemp(join(HOST_TEMPORARY_ROOT, prefix))
  registerExecutionRoot(path)
  return path
}

function fakeProbe(result: TaskWorldLiveHostProbeResult) {
  return vi.fn<TaskWorldLiveHostProbe>(async () => result)
}

async function cli(argv: readonly string[], live: Parameters<typeof runTaskCli>[1]["live"]) {
  const stdout: string[] = []
  const stderr: string[] = []
  const code = await runTaskCli(argv, {
    cwd: "/",
    stdout: (text) => stdout.push(text),
    stderr: (text) => stderr.push(text),
    ...(live === undefined ? {} : { live }),
  })
  return { code, stdout: stdout.join(""), stderr: stderr.join("") }
}

describePosix("goppi task policy pinned images", { timeout: 180_000 }, () => {
  it("refuses a reference Docker does not list, names the listed one, and seals nothing", async () => {
    const { fixture } = await snapshotTask()
    const home = await newDirectory("goppi-live-policy-images-home-")
    const inputs = await newDirectory("goppi-live-policy-images-inputs-")
    const store = openTaskWorldHostAuthorizationStore({
      platform: "linux",
      account: () => ({ uid: EUID, homedir: home }),
      hostIdentity: "host-a",
    })
    const base = ["--project", fixture.projectRoot, "--task", fixture.taskId]
    const policyFile = async (gateway: string) => {
      const path = join(inputs, `${randomBytes(4).toString("hex")}.json`)
      await writeFile(
        path,
        JSON.stringify({
          schema: "goppi.task_world_execution_policy_input.v2",
          test_id: fixture.testId,
          pi_image_repo_digest: PI_IMAGE,
          gateway_image_repo_digest: gateway,
          provider: "openai_compatible",
          endpoint: EXAMPLE_ENDPOINT,
          model: EXAMPLE_MODEL,
          credential_env: "EXAMPLE_PROVIDER_API_KEY",
          allowed_new_paths: ["src/new.js"],
          max_gateway_requests: 4,
          max_gateway_request_bytes: 64 * 1024,
          max_output_tokens: 256,
          workload_timeout_ms: 60_000,
          max_reported_cost_usd: 0.25,
        }),
        { mode: 0o600 },
      )
      await chmod(path, 0o600)
      return path
    }
    const refusedProbe = fakeProbe({
      kind: "image_refused",
      daemon: DAEMON,
      role: "gateway",
      code: "IMAGE_IDENTITY_MISMATCH",
      // A reference outside the policy file's grammar is never offered.
      reported_repo_digests: [LISTED, `Node@sha256:${"d".repeat(64)}`],
      duration_ms: 12,
      cleanup: "not_needed",
    })
    const tagged = await policyFile(TAGGED)
    const refused = await cli(["policy", ...base, "--policy-file", tagged], {
      hostStore: store,
      probe: refusedProbe,
    })
    expect(refused.code).toBe(3)
    expect(refusedProbe).toHaveBeenCalledWith(
      expect.objectContaining({ image: TAGGED, piImage: PI_IMAGE }),
    )
    expect(JSON.parse(refused.stderr).error).toMatchObject({
      code: "gateway_image_mismatch",
      reported_repo_digests: [LISTED],
      next_action: "fix_policy_file",
      // The images are inspected first, so the volume check never ran.
      host_capability: { state: "not_checked", cleanup: "not_needed" },
    })
    const human = await cli(["policy", ...base, "--policy-file", tagged, "--human"], {
      hostStore: store,
      probe: refusedProbe,
    })
    expect(human.stderr).toContain(`Docker lists this image as ${LISTED}`)
    expect(human.stderr).toContain("gateway_image_repo_digest")
    const stored = await openTaskWorldExecutionStore(fixture.projectRoot, fixture.taskId)
    expect(await stored.inspectV2()).toMatchObject({ policy: null })

    // A missing image is its own refusal; the probe never pulls it.
    const missing = await cli(["policy", ...base, "--policy-file", tagged], {
      hostStore: store,
      probe: fakeProbe({
        kind: "image_refused",
        daemon: DAEMON,
        role: "pi",
        code: "IMAGE_UNAVAILABLE",
        reported_repo_digests: [],
        duration_ms: 12,
        cleanup: "not_needed",
      }),
    })
    expect(JSON.parse(missing.stderr).error).toMatchObject({
      code: "pi_image_unavailable",
      next_action: "fix_host_prerequisite",
    })
    expect(JSON.parse(missing.stderr).error).not.toHaveProperty("reported_repo_digests")

    // Nothing was sealed, so the same task takes the listed reference.
    const fixed = await cli(["policy", ...base, "--policy-file", await policyFile(LISTED)], {
      hostStore: store,
      probe: fakeProbe({
        kind: "supported",
        daemon: DAEMON,
        pi_image_id: PI_IMAGE_ID,
        duration_ms: 12,
        cleanup: "removed",
      }),
    })
    expect(fixed.code, fixed.stderr).toBe(0)
    expect(JSON.parse(fixed.stdout).policy.gateway_image_repo_digest).toBe(LISTED)
  })
})
