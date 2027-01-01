import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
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
import type { FakeReasoning } from "./fake-openai-responses.js"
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
    reasoning?: (request: FakeProviderRequest, requestNumber: number) => FakeReasoning
    /**
     * Pi starts with the level itself, through a copy of the launcher that accepts each level, and
     * not with the level that Goppi maps to it.
     */
    startWithLevel?: boolean
  }>,
): Promise<readonly FakeProviderRequest[]> {
  const root = await mkdtemp(join(tmpdir(), "goppi-provider-request-"))
  const provider = await startFakeOpenAiProvider({
    usage: () => input.usage ?? { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    ...(input.finish === undefined ? {} : { finish: input.finish }),
    ...(input.reasoning === undefined ? {} : { reasoning: input.reasoning }),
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
    const argv =
      input.startWithLevel === true && input.thinkingLevel !== undefined
        ? await argvForLevel(root, profile.argv, input.thinkingLevel)
        : [...profile.argv]
    const child = spawn(profile.executable.path, argv, {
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

/** The arguments that start Pi with `level`, and a model control that maps the level to itself. */
async function argvForLevel(
  root: string,
  argv: readonly string[],
  level: PiThinkingLevel,
): Promise<string[]> {
  const launchLevel = level === "none" ? "off" : level
  const source = await readFile(launcherPath, "utf8")
  const accepted = 'z.enum(["off", "low", "high", "max"])'
  if (!source.includes(accepted)) throw new Error("the launcher accepts other levels")
  const launcher = join(root, "launcher.ts")
  await writeFile(
    launcher,
    source
      .replace(accepted, 'z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"])')
      .replace(
        '"../contracts/pi-provider.ts"',
        JSON.stringify(new URL("../../src/contracts/pi-provider.ts", import.meta.url).href),
      )
      .replace('from "zod"', `from ${JSON.stringify(import.meta.resolve("zod"))}`),
  )
  const material = JSON.parse(argv[1] ?? "")
  const models = JSON.parse(material.modelsContent)
  const [model] =
    Object.values<{ models: { thinkingLevelMap: object }[] }>(models.providers)[0]?.models ?? []
  if (model === undefined) throw new Error("the control declares no model")
  const nothing = Object.keys(model.thinkingLevelMap).map((name) => [name, null])
  model.thinkingLevelMap = { ...Object.fromEntries(nothing), [launchLevel]: level }
  const modelsContent = JSON.stringify(models)
  return [
    launcher,
    JSON.stringify({
      ...material,
      thinkingLevel: launchLevel,
      modelsContent,
      modelsDigest: `sha256:${createHash("sha256").update(modelsContent).digest("hex")}`,
    }),
    ...argv.slice(2),
  ]
}
