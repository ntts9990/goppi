import { spawn, spawnSync } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import {
  exportBaselineSnapshot,
  inventoryHarness,
} from "../../src/application/live-execution/harness-snapshot.js"
import { materializePiProfileForDescriptor } from "../../src/application/live-execution/pi-profile.js"
import { PI_1_8_0_PROFILE_DESCRIPTOR } from "../../src/application/live-execution/pi-profile-descriptor.js"
import { PI_SELECTION, syntheticPiModel } from "../support/provider-selection.js"

const describeDocker =
  Reflect.get(process.env, "GOPPI_DOCKER_TESTS") === "1" ? describe : describe.skip

describeDocker("sealed Docker Pi retry controls against loopback faults", () => {
  it.each([
    ["success", 2, ["toolUse", "stop"]],
    ["rate_limit", 1, ["error"]],
    ["server_error", 1, ["error"]],
    ["drop_before_headers", 1, ["error"]],
    ["drop_after_partial", 1, ["error"]],
  ] as const)(
    "accounts for %s without a hidden retry",
    async (mode, requests, reasons) => {
      const result = await runScenario(mode)
      expect(result).toMatchObject({
        requests,
        terminal: "agent_settled",
        assistant_stop_reasons: reasons,
        exit_code: 0,
      })
      if (mode === "success") expect(result.tool_errors).toBe(0)
      if (mode === "drop_after_partial") expect(result.assistant_message_text).toContain("partial")
      expect(result.assistant_reported_usage).toHaveLength(reasons.length)
      for (const usage of result.assistant_reported_usage) {
        expect(usage).toMatchObject({ totalTokens: 0, cost: { total: 0 } })
      }
    },
    90_000,
  )
})

async function runScenario(
  mode: "success" | "rate_limit" | "server_error" | "drop_before_headers" | "drop_after_partial",
) {
  const root = await mkdtemp(join(tmpdir(), "goppi-docker-retry-"))
  const container = `goppi-retry-${randomBytes(8).toString("hex")}`
  let deadline: ReturnType<typeof setTimeout> | undefined
  let requests = 0
  const providerRequests: Array<{ messages: Array<Record<string, unknown>> }> = []
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const _chunk of request) {
      chunks.push(Buffer.from(_chunk))
    }
    providerRequests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")))
    requests += 1
    if (mode === "rate_limit" || mode === "server_error") {
      response.writeHead(mode === "rate_limit" ? 429 : 503).end("fixture provider failure")
    } else if (mode === "drop_before_headers") {
      request.socket.destroy()
    } else {
      response.writeHead(200, { "content-type": "text/event-stream" })
      const event = (delta: unknown, finish_reason: string | null = null) =>
        `data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: "example-model-1", choices: [{ index: 0, delta, finish_reason }] })}\n\n`
      if (mode === "success") {
        response.end(
          requests === 1
            ? event({
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: "docker-retry-tool",
                    type: "function",
                    function: {
                      name: "read",
                      arguments: JSON.stringify({ path: "/goppi/harness/system-prompt.md" }),
                    },
                  },
                ],
              }) +
                event({}, "tool_calls") +
                "data: [DONE]\n\n"
            : event({ role: "assistant", content: "offline answer" }) +
                event({}, "stop") +
                "data: [DONE]\n\n",
        )
      } else {
        response.write(event({ role: "assistant", content: "partial" }), () => response.destroy())
      }
    }
  })
  await new Promise<void>((resolve) => server.listen(0, "0.0.0.0", resolve))
  try {
    const address = server.address()
    if (address === null || typeof address === "string") throw new Error("loopback unavailable")
    const harness = join(root, "harness")
    await mkdir(harness)
    await writeFile(join(harness, "system-prompt.md"), "offline retry fixture\n")
    const runRoot = join(root, ".goppi/workspaces/pi-retry")
    for (const directory of [join(root, ".goppi"), join(root, ".goppi/workspaces"), runRoot]) {
      await mkdir(directory, { mode: 0o700 })
      await chmod(directory, 0o700)
    }
    const profile = materializePiProfileForDescriptor(PI_1_8_0_PROFILE_DESCRIPTOR, {
      ...PI_SELECTION,
      model: "example-model-1",
      maxTokens: 64,
      systemPromptPaths: [],
      extensionPaths: [],
      skillPaths: [],
    })
    expect(JSON.parse(profile.controlFiles.settings.content)).toMatchObject({
      retry: { enabled: false, maxRetries: 0, provider: { maxRetries: 0 } },
    })
    const modelsContent = JSON.stringify({
      providers: {
        "example-provider": {
          baseUrl: `http://host.docker.internal:${address.port}/v1`,
          api: "openai-completions",
          apiKey: "fixture-local-key",
          models: [syntheticPiModel(64)],
        },
      },
    })
    const modelsDigest = `sha256:${createHash("sha256").update(modelsContent).digest("hex")}`
    const controls = [
      {
        path: profile.controlFiles.models.path.slice("/goppi/harness/".length),
        content: modelsContent,
      },
      {
        path: profile.controlFiles.settings.path.slice("/goppi/harness/".length),
        content: profile.controlFiles.settings.content,
      },
    ]
    const snapshot = await exportBaselineSnapshot(
      runRoot,
      await inventoryHarness(root, "harness"),
      controls,
    )
    expect(
      await readFile(
        join(
          root,
          snapshot.bind.source_leaf_relative,
          profile.controlFiles.settings.path.slice("/goppi/harness/".length),
        ),
        "utf8",
      ),
    ).toBe(profile.controlFiles.settings.content)
    const argv = [...profile.argv]
    if (!argv.includes(profile.controlFiles.settings.sha256.slice(7))) {
      throw new Error("settings digest argument missing")
    }
    const modelsDigestPosition = argv.indexOf(profile.controlFiles.models.sha256.slice(7))
    if (modelsDigestPosition < 0) throw new Error("model digest argument missing")
    argv[modelsDigestPosition] = modelsDigest.slice(7)
    const child = spawn(
      "docker",
      [
        "run",
        "--rm",
        "--interactive",
        "--name",
        container,
        "--network",
        "bridge",
        "--add-host",
        "host.docker.internal:host-gateway",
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
        "EXAMPLE_PROVIDER_API_KEY=fixture-local-key",
        "--entrypoint",
        profile.executable,
        "goppi-pi:1.8.0",
        ...argv,
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    )
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk))
    child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk))
    child.stdin.end("offline task\n")
    deadline = setTimeout(() => child.kill("SIGKILL"), 20_000)
    const code = await new Promise<number | null>((resolve, reject) => {
      child.on("error", reject)
      child.on("close", resolve)
    })
    clearTimeout(deadline)
    if (code !== 0) throw new Error(`Docker Pi failed: ${stderr.slice(0, 500)}`)
    if (mode === "success") {
      expect(providerRequests[1]?.messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ role: "tool", tool_call_id: "docker-retry-tool" }),
        ]),
      )
    }
    const events = stdout
      .split(/\r?\n/u)
      .filter(Boolean)
      .map((line) => JSON.parse(line))
    return {
      requests,
      terminal: events.at(-1)?.type,
      assistant_stop_reasons: events
        .filter((event) => event.type === "message_end" && event.message?.role === "assistant")
        .map((event) => event.message.stopReason),
      tool_errors: events.filter(
        (event) => event.type === "tool_execution_end" && event.isError === true,
      ).length,
      exit_code: code,
      assistant_message_text: events
        .filter((event) => event.type === "message_end" && event.message?.role === "assistant")
        .flatMap((event) => event.message.content ?? [])
        .filter((item) => item.type === "text")
        .map((item) => item.text),
      assistant_reported_usage: events
        .filter((event) => event.type === "message_end" && event.message?.role === "assistant")
        .map((event) => event.message.usage ?? null),
    }
  } finally {
    clearTimeout(deadline)
    const removal = spawnSync("docker", ["rm", "--force", container], {
      encoding: "utf8",
      timeout: 10_000,
    })
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) =>
      server.close((cause) => (cause === undefined ? resolve() : reject(cause))),
    )
    await rm(root, { recursive: true, force: true })
    expect(removal.error).toBeUndefined()
    if (removal.status !== 0 && !/No such container/u.test(removal.stderr)) {
      expect.fail(`Docker cleanup failed: ${removal.stderr.slice(0, 500)}`)
    }
  }
}
