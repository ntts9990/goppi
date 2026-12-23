import { spawnSync } from "node:child_process"
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, describe, expect, it } from "vitest"

import {
  exportBaselineSnapshot,
  inventoryHarness,
} from "../../src/application/live-execution/harness-snapshot.js"
import { materializePiProfileForDescriptor } from "../../src/application/live-execution/pi-profile.js"
import { PI_1_8_0_PROFILE_DESCRIPTOR } from "../../src/application/live-execution/pi-profile-descriptor.js"
import { pi180AgentRunner } from "../../src/runner/pi-agent-runner.js"
import { piTraceContext } from "../adapters/fixtures.js"
import { COMPAT_SELECTION } from "../support/provider-selection.js"

const enabled = Reflect.get(process.env, "GOPPI_DOCKER_TESTS") === "1"
const describeDocker = enabled ? describe : describe.skip
const roots = new Set<string>()

afterAll(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true })
})

describeDocker("Pi profile Docker bytes", () => {
  it("preserves Unicode and trailing newlines from Docker stdin into Pi's user message", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-pi-profile-"))
    roots.add(root)
    await mkdir(join(root, "harness"))
    await writeFile(join(root, "harness/system-prompt.md"), "offline profile smoke\n")
    const runRoot = join(root, ".goppi/workspaces/pi-profile")
    for (const directory of [join(root, ".goppi"), join(root, ".goppi/workspaces"), runRoot]) {
      await mkdir(directory, { mode: 0o700 })
      await chmod(directory, 0o700)
    }
    const profile = materializePiProfileForDescriptor(PI_1_8_0_PROFILE_DESCRIPTOR, {
      ...COMPAT_SELECTION,
      model: "example-model-1",
      maxTokens: 64,
      systemPromptPaths: [],
      extensionPaths: [],
      skillPaths: [],
    })
    const controls = Object.values(profile.controlFiles).map((file) => ({
      path: file.path.slice("/goppi/harness/".length),
      content: file.content,
    }))
    const snapshot = await exportBaselineSnapshot(
      runRoot,
      await inventoryHarness(root, "harness"),
      controls,
    )
    const instruction = "Unicode 한글 task\n\n"
    const result = spawnSync(
      "docker",
      [
        "run",
        "--rm",
        "--interactive",
        "--network",
        "none",
        "--read-only",
        "--user",
        "65532:65532",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--tmpfs",
        "/tmp:rw,nosuid,nodev,size=33554432,uid=65532,gid=65532,mode=700",
        "--tmpfs",
        "/work:rw,nosuid,nodev,size=33554432,uid=65532,gid=65532,mode=700",
        "--workdir",
        "/work",
        "--mount",
        `type=bind,src=${join(root, snapshot.bind.source_leaf_relative)},dst=/goppi/harness,readonly`,
        "--env",
        "EXAMPLE_PROVIDER_API_KEY=dummy-offline-key",
        "--entrypoint",
        profile.executable,
        "goppi-pi:1.8.0",
        ...profile.argv,
      ],
      { input: instruction, encoding: "utf8", timeout: 60_000 },
    )

    // Pins the real binary's exit-0 on a transport failure (see the parse below). If a Pi
    // upgrade changes it, this fails loudly; the run keeps classifying the failure either way,
    // because a container that exited on its own is parsed whatever its exit code.
    expect(result.status).toBe(0)
    const events = result.stdout
      .split(/\r?\n/u)
      .filter(Boolean)
      .map((line) => JSON.parse(line))
    const userEnd = events.find(
      (event) => event.type === "message_end" && event.message?.role === "user",
    )
    expect(userEnd?.message?.content).toEqual([{ type: "text", text: instruction }])
    expect(events.at(-1)?.type).toBe("agent_settled")
    const abortController = new AbortController()
    const controller = pi180AgentRunner.createCaptureController({
      maxSteps: 2,
      abortController,
    })
    controller.onStdoutChunk(
      new TextEncoder().encode(result.stdout),
      String(process.hrtime.bigint()),
    )
    const captured = controller.finish()
    expect(captured.malformed).toBe(false)
    // The container holds a dummy key and no route to the provider, so this is a real
    // transport-level failure produced by the real Pi binary: the only assistant message ends
    // with `stopReason: "error"`, nothing completed, and the container still exits 0. It needs
    // no live provider to reproduce.
    const parsed = pi180AgentRunner.parse({
      context: piTraceContext,
      instruction,
      capture: captured,
    })
    expect(parsed).toMatchObject({
      disposition: "agent_transport",
      transport: { completedAssistantMessages: 0 },
    })
    if (parsed.disposition !== "agent_transport") throw new Error("expected a transport failure")
    expect(parsed.transport.providerError).toEqual({ kind: "connection_failed", status_code: null })
    expect(parsed).not.toHaveProperty("usage")
  }, 90_000)
})
