import { spawn } from "node:child_process"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { materializeNativePiProfileForDescriptor } from "../../src/application/live-execution/native-pi-profile.js"
import type { PiThinkingLevel } from "../../src/application/live-execution/pi-declared-model.js"
import { PI_1_8_0_PROFILE_DESCRIPTOR } from "../../src/application/live-execution/pi-profile-descriptor.js"
import type { PiDeclaredModel } from "../../src/contracts/pi-declared-model.js"
import {
  type FakeProviderFinish,
  type FakeProviderRequest,
  type FakeProviderUsage,
  installProviderRedirect,
  PROVIDER_REDIRECT_EXTENSION,
  startFakeOpenAiProvider,
} from "./fake-openai-provider.js"
import { COMPAT_SELECTION, exampleDeclaredModel } from "./provider-selection.js"

const launcherPath = fileURLToPath(
  new URL("../../src/runtime/native-pi-launcher-v3.ts", import.meta.url),
)

/**
 * Runs a real Pi once with the control files that Goppi writes, and returns every request that a
 * fake provider received.
 */
export async function realPiRequests(
  input: Readonly<{
    endpoint?: string
    prompt?: string
    maxTokens?: number
    thinkingLevel?: PiThinkingLevel
    declaredModel?: PiDeclaredModel
    usage?: FakeProviderUsage
    finish?: (request: FakeProviderRequest) => FakeProviderFinish
  }>,
): Promise<readonly FakeProviderRequest[]> {
  const root = await mkdtemp(join(tmpdir(), "goppi-provider-request-"))
  const provider = await startFakeOpenAiProvider({
    usage: () => input.usage ?? { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    ...(input.finish === undefined ? {} : { finish: input.finish }),
  })
  try {
    const endpoint = input.endpoint ?? COMPAT_SELECTION.endpoint
    await installProviderRedirect(root, { endpoint, baseUrl: provider.baseUrl })
    const work = join(root, "work")
    await mkdir(work)
    const profile = await materializeNativePiProfileForDescriptor(PI_1_8_0_PROFILE_DESCRIPTOR, {
      ...COMPAT_SELECTION,
      endpoint,
      ...(input.thinkingLevel === undefined ? {} : { thinkingLevel: input.thinkingLevel }),
      declaredModel: input.declaredModel ?? exampleDeclaredModel(),
      harnessRoot: join(root, "harness"),
      maxTokens: input.maxTokens ?? 64,
      systemPromptPaths: [],
      extensionPaths: [join(root, PROVIDER_REDIRECT_EXTENSION)],
      skillPaths: [],
      launcherPath,
    })
    const child = spawn(profile.executable.path, [...profile.argv], {
      cwd: work,
      env: {
        PATH: process.env["PATH"] ?? "",
        TMPDIR: root,
        [COMPAT_SELECTION.credentialEnvName]: "fake-provider-key-000000",
      },
      stdio: ["pipe", "ignore", "pipe"],
    })
    let stderr = ""
    child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk))
    child.stdin.end(input.prompt ?? "Say hello.\n")
    const code = await new Promise<number | null>((resolve, reject) => {
      child.on("error", reject)
      child.on("close", resolve)
    })
    if (code !== 0) throw new Error(`Pi ended with ${code}: ${stderr.slice(0, 500)}`)
    return provider.requests
  } finally {
    await provider.close()
    await rm(root, { recursive: true, force: true })
  }
}
