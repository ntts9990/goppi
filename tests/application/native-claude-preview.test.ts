import { createHash } from "node:crypto"
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import {
  createClaudePreviewProviderPolicy,
  createClaudePreviewRunner,
  resolveProjectClaudeCredential,
} from "../../src/application/live-execution/native-claude-preview.js"
import { EXAMPLE_MODEL } from "../support/provider-selection.js"

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

function digest(value: string) {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`
}

function runner(baseUrl = "http://127.0.0.1:43123") {
  const policy = createClaudePreviewProviderPolicy({
    selectedBaseUrl: baseUrl,
    allowedBaseUrls: [baseUrl],
    endpointClass: "loopback_conformance",
  })
  return createClaudePreviewRunner({
    model: EXAMPLE_MODEL,
    executable: { path: "/opt/homebrew/bin/claude", content_digest: digest("claude") },
    providerPolicy: policy,
  })
}

describe("native Claude preview profile", () => {
  it("binds the endpoint allowlist and rejects non-loopback entries in conformance mode", () => {
    const value = runner()
    expect(value).toMatchObject({
      profile: "claude_code_2_1_283_preview",
      support_scope: "offline_protocol_only",
      credential_binding: { resolver_id: "project_private_env_v1" },
      retries: { api: 0, structured_output: 0 },
      environment_tools: [],
      provider_policy: {
        selected_base_url: "http://127.0.0.1:43123",
        allowed_base_urls: ["http://127.0.0.1:43123"],
        endpoint_class: "loopback_conformance",
      },
    })
    expect(() =>
      createClaudePreviewProviderPolicy({
        selectedBaseUrl: "https://api.anthropic.com",
        allowedBaseUrls: ["https://api.anthropic.com"],
        endpointClass: "loopback_conformance",
      }),
    ).toThrow()
  })

  it("reads only the protected project env and refuses provider or endpoint conflicts", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-claude-credential-"))
    roots.push(root)
    const path = join(root, ".env")
    await writeFile(
      path,
      "ANTHROPIC_API_KEY=goppi-offline-canary-not-a-real-key\nANTHROPIC_BASE_URL=http://127.0.0.1:43123\n",
      { mode: 0o600 },
    )
    await chmod(path, 0o600)
    await expect(
      resolveProjectClaudeCredential({ projectRoot: root, runner: runner() }),
    ).resolves.toEqual({ ANTHROPIC_API_KEY: "goppi-offline-canary-not-a-real-key" })

    await writeFile(
      path,
      "ANTHROPIC_API_KEY=goppi-offline-canary-not-a-real-key\nANTHROPIC_BASE_URL=http://127.0.0.1:43124\n",
      { mode: 0o600 },
    )
    await expect(
      resolveProjectClaudeCredential({ projectRoot: root, runner: runner() }),
    ).rejects.toMatchObject({ code: "CLAUDE_ENDPOINT_CONFLICT" })

    await writeFile(
      path,
      "ANTHROPIC_API_KEY=goppi-offline-canary-not-a-real-key\nCLAUDE_CODE_USE_BEDROCK=1\n",
      { mode: 0o600 },
    )
    await expect(
      resolveProjectClaudeCredential({ projectRoot: root, runner: runner() }),
    ).rejects.toMatchObject({ code: "CLAUDE_PROVIDER_CONFLICT" })
  })

  it("refuses a key too short for the leak scan to find", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-claude-credential-short-"))
    roots.push(root)
    const short = "goppi-key-15chr"
    await writeFile(join(root, ".env"), `ANTHROPIC_API_KEY=${short}\n`, { mode: 0o600 })
    const error = await resolveProjectClaudeCredential({
      projectRoot: root,
      runner: runner(),
    }).catch((cause: unknown) => cause)
    expect(error).toMatchObject({ code: "CLAUDE_CREDENTIAL_TOO_SHORT" })
    expect(JSON.stringify(error)).not.toContain(short)
    await writeFile(join(root, ".env"), `ANTHROPIC_API_KEY=${short}x\n`, { mode: 0o600 })
    await expect(
      resolveProjectClaudeCredential({ projectRoot: root, runner: runner() }),
    ).resolves.toEqual({ ANTHROPIC_API_KEY: `${short}x` })
  })

  it("rejects a group-readable credential file", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-claude-credential-mode-"))
    roots.push(root)
    const path = join(root, ".env")
    await writeFile(path, "ANTHROPIC_API_KEY=not-real\n", { mode: 0o640 })
    await chmod(path, 0o640)
    await expect(
      resolveProjectClaudeCredential({ projectRoot: root, runner: runner() }),
    ).rejects.toMatchObject({ code: "CLAUDE_ENV_INVALID" })
  })
})
