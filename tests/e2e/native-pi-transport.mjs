import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

import { respondToPiLoopbackRequest } from "./pi-loopback-response.mjs"

export async function exerciseNativePiTransport(
  packageRoot,
  piPackageRoot = join(packageRoot, "node_modules/@earendil-works/pi-coding-agent"),
  options = {},
) {
  const scratch = await mkdtemp(join(tmpdir(), "goppi-native-pi-transport-"))
  const requests = []
  const mode = options.mode ?? process.env.GOPPI_NATIVE_PI_TRANSPORT_MODE ?? "success"
  const launcher =
    options.launcherPath ??
    process.env.GOPPI_NATIVE_PI_LAUNCHER ??
    join(packageRoot, "dist/runtime/native-pi-launcher-v3.mjs")
  const version =
    process.env.GOPPI_NATIVE_PI_VERSION ??
    (launcher.endsWith("native-pi-launcher.mjs") || launcher.endsWith("native-pi-launcher.ts")
      ? "0.84.4"
      : "1.8.0")
  assert.ok(version === "0.84.4" || version === "1.8.0", "unsupported Pi fixture version")
  let child
  let deadline
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")))
    respondToPiLoopbackRequest({
      mode,
      request,
      response,
      requestNumber: requests.length,
      cancel: () => child.kill("SIGTERM"),
    })
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  try {
    const address = server.address()
    assert.ok(address && typeof address === "object")
    const baseUrl = `http://127.0.0.1:${address.port}/v1`
    const cwd = join(scratch, "work")
    const explicit = join(scratch, "explicit")
    await mkdir(join(cwd, ".pi/extensions"), { recursive: true })
    await mkdir(join(cwd, ".pi/skills/discovered"), { recursive: true })
    await mkdir(join(explicit, "skill"), { recursive: true })
    await Promise.all([
      writeFile(join(explicit, "system.md"), "EXPLICIT_SYSTEM_PROMPT_MARKER"),
      writeFile(
        join(explicit, "extension.mjs"),
        `import {appendFileSync} from "node:fs"; export default function(pi){pi.on("before_agent_start",async(event)=>({systemPrompt:event.systemPrompt+"\\nEXPLICIT_EXTENSION_MARKER"}));pi.on("session_shutdown",()=>appendFileSync(${JSON.stringify(join(scratch, "disposed"))},"shutdown\\n"))}`,
      ),
      writeFile(join(cwd, "PRIVATE_TOOL_ARGUMENT_CANARY.txt"), "PRIVATE_TOOL_RESULT_CANARY"),
      writeFile(
        join(explicit, "skill/SKILL.md"),
        "---\nname: native-fixture-skill\ndescription: EXPLICIT_SKILL_DESCRIPTION\n---\nFixture skill.",
      ),
      writeFile(join(cwd, "AGENTS.md"), "FORBIDDEN_DISCOVERED_CONTEXT"),
      writeFile(join(cwd, ".pi/SYSTEM.md"), "FORBIDDEN_DISCOVERED_SYSTEM"),
      writeFile(join(cwd, ".pi/APPEND_SYSTEM.md"), "FORBIDDEN_DISCOVERED_APPEND"),
      writeFile(
        join(cwd, ".pi/extensions/discovered.mjs"),
        'throw new Error("FORBIDDEN_DISCOVERED_EXTENSION")',
      ),
      writeFile(
        join(cwd, ".pi/skills/discovered/SKILL.md"),
        "---\nname: forbidden-skill\ndescription: FORBIDDEN_DISCOVERED_SKILL\n---\nMust not load.",
      ),
    ])
    const settingsContent =
      options.settingsContent ??
      JSON.stringify({
        retry: { enabled: false, maxRetries: 0, provider: { timeoutMs: 1000, maxRetries: 0 } },
        compaction: { enabled: false },
      })
    const material = {
      version,
      provider: "example-provider",
      model: "example-model-1",
      // The model below accepts no reasoning level, and Goppi asks for none in that case.
      thinkingLevel: options.thinkingLevel ?? "off",
      modelsContent: JSON.stringify({
        providers: {
          "example-provider": {
            baseUrl,
            api: "openai-completions",
            apiKey: "fixture-local-key",
            models: [
              {
                id: "example-model-1",
                name: "Synthetic loopback model",
                reasoning: false,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 128_000,
                maxTokens: 64,
                compat: { supportsStore: false, maxTokensField: "max_tokens" },
              },
            ],
          },
        },
      }),
      settingsContent,
      systemPromptPaths: [join(explicit, "system.md")],
      extensionPaths: [join(explicit, "extension.mjs")],
      skillPaths: [join(explicit, "skill")],
    }
    material.modelsDigest = `sha256:${createHash("sha256").update(material.modelsContent).digest("hex")}`
    material.settingsDigest = `sha256:${createHash("sha256").update(material.settingsContent).digest("hex")}`
    const home = join(scratch, "home")
    await mkdir(home)
    const instruction = "Unicode 한글 task\n\n"
    const guard = fileURLToPath(new URL("./pi-loopback-network-guard.mjs", import.meta.url))
    const sdkEntry = join(piPackageRoot, "dist/index.js")
    const argv = ["--import", guard, launcher, JSON.stringify(material), sdkEntry]
    child = spawn(process.execPath, argv, {
      cwd,
      env: {
        HOME: home,
        TMPDIR: scratch,
        PATH: process.env.PATH ?? "",
        EXAMPLE_PROVIDER_API_KEY: "fixture-local-key",
      },
      stdio: ["pipe", "pipe", "pipe"],
    })
    const eventCaptures = []
    let stdoutBuffer = ""
    const stderr = []
    child.stdout.on("data", (chunk) => {
      stdoutBuffer += chunk.toString("utf8")
      for (;;) {
        const newline = stdoutBuffer.indexOf("\n")
        if (newline < 0) break
        const line = stdoutBuffer.slice(0, newline)
        stdoutBuffer = stdoutBuffer.slice(newline + 1)
        if (line.length === 0) continue
        eventCaptures.push({
          observed_at_unix_nano: process.hrtime.bigint().toString(),
          event: JSON.parse(line),
        })
      }
    })
    child.stderr.on("data", (chunk) => stderr.push(chunk))
    deadline = setTimeout(() => child.kill("SIGKILL"), 20000)
    child.stdin.end(instruction)
    const code = await new Promise((resolve, reject) => {
      child.on("error", reject)
      child.on("exit", resolve)
    })
    clearTimeout(deadline)
    assert.equal(code, mode === "cancel" ? 143 : 0, Buffer.concat(stderr).toString("utf8"))
    assert.equal(
      await readFile(join(scratch, "disposed"), "utf8"),
      "shutdown\n",
      "public runtime disposes exactly once",
    )
    assert.equal(stdoutBuffer.trim(), "", "launcher stdout must end on a complete JSON line")
    const events = eventCaptures.map(({ event }) => event)
    assert.deepEqual(
      events.find((event) => event.type === "message_end" && event.message?.role === "user")
        ?.message.content,
      [{ type: "text", text: instruction }],
    )
    assert.equal(events.at(-1).type, mode === "cancel" ? "message_end" : "agent_settled")
    assert.equal(requests.length, mode === "success" ? 2 : 1, "bounded loopback model requests")
    if (mode === "success") {
      assert.ok(
        requests[1].messages.some(
          (message) => message.role === "tool" && message.tool_call_id === "trajectory-call-1",
        ),
        "second model request must include the completed tool result",
      )
    }
    assert.deepEqual(requests[0].messages.findLast((message) => message.role === "user").content, [
      { type: "text", text: instruction },
    ])
    const system = requests[0].messages.find((message) => message.role === "system").content
    for (const marker of [
      "EXPLICIT_SYSTEM_PROMPT_MARKER",
      "EXPLICIT_EXTENSION_MARKER",
      "EXPLICIT_SKILL_DESCRIPTION",
    ])
      assert.ok(system.includes(marker), `${marker} must reach the actual provider request`)
    assert.ok(
      !system.includes("FORBIDDEN_DISCOVERED"),
      "context/resource discovery must stay suppressed",
    )
    if (mode === "success") {
      assert.ok(
        events.some(
          (event) =>
            event.type === "message_end" &&
            event.message?.role === "assistant" &&
            event.message.content.some(
              (item) => item.type === "text" && item.text === "offline answer",
            ),
        ),
      )
      assert.ok(
        events.some((event) => event.type === "tool_execution_start"),
        "installed launcher must emit a tool start",
      )
      assert.ok(
        events.some((event) => event.type === "tool_execution_end" && event.isError !== true),
        "installed launcher must emit a successful tool end",
      )
    } else if (mode !== "cancel") {
      assert.ok(
        events.some(
          (event) =>
            event.type === "message_end" &&
            event.message?.role === "assistant" &&
            event.message.stopReason === "error",
        ),
      )
    } else {
      assert.ok(
        !events.some((event) => event.type === "agent_settled"),
        "cancelled print mode must not claim a settled assistant response",
      )
      assert.ok(
        !events.some(
          (event) =>
            event.type === "message_end" &&
            event.message?.role === "assistant" &&
            event.message.stopReason === "stop",
        ),
      )
    }
    assert.equal(
      JSON.parse(await readFile(join(piPackageRoot, "package.json"), "utf8")).version === version,
      true,
    )
    const installedTraceBinding =
      mode === "success" && options.bindInstalledEvents !== false
        ? await bindInstalledLauncherEvents(packageRoot, eventCaptures)
        : null
    return {
      pi_version: version,
      loopback_requests: requests.length,
      unicode_and_trailing_newlines: true,
      explicit_resources_loaded: true,
      discovery_suppressed: true,
      mode,
      exit_code: code,
      disposed_once: true,
      control_settings_digest: material.settingsDigest,
      terminal_event: events.at(-1)?.type,
      assistant_stop_reasons: events
        .filter((event) => event.type === "message_end" && event.message?.role === "assistant")
        .map((event) => event.message.stopReason),
      assistant_message_text: events
        .filter((event) => event.type === "message_end" && event.message?.role === "assistant")
        .flatMap((event) => event.message.content ?? [])
        .filter((item) => item.type === "text")
        .map((item) => item.text),
      assistant_reported_usage: events
        .filter((event) => event.type === "message_end" && event.message?.role === "assistant")
        .map((event) => event.message.usage ?? null),
      installed_trace_binding: installedTraceBinding,
    }
  } finally {
    clearTimeout(deadline)
    if (child?.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    await rm(scratch, { recursive: true, force: true })
  }
}

async function bindInstalledLauncherEvents(packageRoot, eventCaptures) {
  const goppi = await import(pathToFileURL(join(packageRoot, "dist/index.mjs")).href)
  const projectedCaptures = projectPi13SystemPair(eventCaptures)
  const splitPolicy = {
    schema: "goppi.split_policy.v1",
    algorithm: "sha256_threshold_v1",
    salt: "installed-trajectory-loopback-v1",
    confirm_fraction: 0.5,
  }
  const exploreCaseId = selectCaseId(goppi, splitPolicy, "explore")
  const confirmCaseId = selectCaseId(goppi, splitPolicy, "confirm")
  const digest = `sha256:${"a".repeat(64)}`
  const harnessManifest = {
    system_prompt: digest,
    tool_descriptions: digest,
    tool_implementations: digest,
    middleware: digest,
    skills: digest,
    subagents: digest,
    memory: digest,
  }
  const makeCase = (caseId) => ({
    case_id: caseId,
    family: "installed-loopback",
    instruction: "PRIVATE_PROMPT_CANARY",
    verifier: {
      verifier_id: "installed-loopback-v1",
      verifier_digest: digest,
      outcome: "binary",
      deterministic: true,
    },
    budget: { max_steps: 4, max_tokens: 64, max_cost_usd: 0, timeout_ms: 20_000 },
    source: { kind: "synthetic", reference: `installed:${caseId}`, content_digest: digest },
    content_digest: digest,
  })
  const evalsetPayload = {
    schema: "goppi.evalset.v1",
    evalset_id: "installed-loopback-v1",
    created_at: "2026-10-18T00:00:00Z",
    purpose: "development",
    classification: "synthetic_fixture",
    reporting: { benchmark_claims: "prohibited" },
    split_policy: splitPolicy,
    cases: [makeCase(exploreCaseId), makeCase(confirmCaseId)],
  }
  const evalset = goppi.EvalsetSchema.parse({
    ...evalsetPayload,
    content_digest: goppi.calculateEvalsetDigest(evalsetPayload),
  })
  const receipt = goppi.partitionEvalset(evalset).receipt
  const context = {
    case_id: exploreCaseId,
    variant_id: "candidate",
    split: "held_in",
    run_id: "installed-loopback-run",
    config_digest: digest,
    agent_digest: digest,
    harness_manifest: harnessManifest,
  }
  const trace = goppi.adaptPiJson(context, projectedCaptures)
  const traceDigest = goppi.calculateTraceDigest(trace)
  const bundle = goppi.bindVerifierOutcomes({
    trace,
    evalset,
    receipt,
    outcomes: [
      {
        schema: "goppi.verifier_outcome.v1",
        case_id: exploreCaseId,
        run_id: context.run_id,
        variant_id: context.variant_id,
        split: context.split,
        agent: { version: context.agent_digest, manifest: harnessManifest },
        config_hash: context.config_digest,
        verifier: {
          verifier_id: evalset.cases[0].verifier.verifier_id,
          verifier_digest: evalset.cases[0].verifier.verifier_digest,
        },
        trace_digest: traceDigest,
        evalset_digest: receipt.evalset_digest,
        split_policy_digest: receipt.split_policy_digest,
        assignment_digest: receipt.assignment_digest,
        outcome: { kind: "binary", value: true },
      },
    ],
  })
  const spans = trace.resourceSpans[0].scopeSpans.flatMap((scope) => scope.spans)
  const kinds = spans.map(
    (span) =>
      span.attributes.find((attribute) => attribute.key === "openinference.span.kind")?.value
        .stringValue,
  )
  const serialized = JSON.stringify({ trace, bundle })
  const sourceCwd = eventCaptures.find(({ event }) => event.type === "session")?.event.cwd
  for (const forbidden of [
    "Unicode 한글 task",
    "offline answer",
    "PRIVATE_PROMPT_CANARY",
    "PRIVATE_TOOL_ARGUMENT_CANARY",
    "PRIVATE_TOOL_RESULT_CANARY",
    "fixture-local-key",
    sourceCwd,
  ])
    if (forbidden !== undefined)
      assert.ok(!serialized.includes(forbidden), `${forbidden} leaked into installed trace binding`)
  assert.ok(kinds.includes("LLM"), "installed adapter must retain an LLM span")
  assert.ok(kinds.includes("TOOL"), "installed adapter must retain a tool span")
  return {
    adapter: "installed_public_adaptPiJson",
    binder: "installed_public_bindVerifierOutcomes",
    system_pair_projection: "fixture_validated_pi_1_8_pair",
    source_events: eventCaptures.length,
    projected_events: projectedCaptures.length,
    llm_spans: kinds.filter((kind) => kind === "LLM").length,
    tool_spans: kinds.filter((kind) => kind === "TOOL").length,
    tool_status: spans
      .flatMap((span) => span.attributes)
      .find((attribute) => attribute.key === "goppi.tool.status")?.value.stringValue,
    trace_digest: traceDigest,
    bundle_digest: bundle.content_digest,
    full_installed_cycle_proven: false,
  }
}

function projectPi13SystemPair(captures) {
  const system = captures.filter(
    ({ event }) =>
      (event.type === "message_start" || event.type === "message_end") &&
      event.message?.role === "system",
  )
  assert.equal(system.length, 2, "Pi 1.3 launcher must emit one system start/end pair")
  assert.equal(system[0].event.type, "message_start")
  assert.equal(system[1].event.type, "message_end")
  assert.deepEqual(
    system[0].event.message,
    system[1].event.message,
    "Pi 1.3 system pair must match",
  )
  return captures.filter((capture) => !system.includes(capture))
}

function selectCaseId(goppi, splitPolicy, split) {
  for (let index = 0; index < 10_000; index++) {
    const caseId = `installed-${split}-${index}`
    if (goppi.assignSplit(caseId, splitPolicy) === split) return caseId
  }
  throw new Error(`could not select ${split} fixture case`)
}
if (process.argv[1] === fileURLToPath(import.meta.url))
  console.log(
    JSON.stringify(
      await exerciseNativePiTransport(fileURLToPath(new URL("../..", import.meta.url))),
    ),
  )
