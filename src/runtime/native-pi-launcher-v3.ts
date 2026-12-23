/** Pi 1.8.0 launcher is separate because the 0.84.4 launcher bytes bind historical identity. */
import { createHash } from "node:crypto"
import { constants } from "node:fs"
import { mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { z } from "zod"
import { PiModelIdSchema, PiProviderIdSchema } from "../contracts/pi-provider.ts"

const MaterialSchema = z
  .object({
    version: z.literal("1.8.0"),
    provider: PiProviderIdSchema,
    model: PiModelIdSchema,
    /** `off` asks the model for no reasoning level. */
    thinkingLevel: z.enum(["off", "low", "high", "max"]),
    modelsContent: z.string(),
    settingsContent: z.string(),
    modelsDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    settingsDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    systemPromptPaths: z.array(z.string()),
    extensionPaths: z.array(z.string()),
    skillPaths: z.array(z.string()),
  })
  .strict()

async function launch(): Promise<void> {
  const material = MaterialSchema.parse(JSON.parse(process.argv[2] ?? ""))
  const scratch = await mkdtemp(join(process.env["TMPDIR"] ?? tmpdir(), "goppi-pi-"))
  try {
    const agentDir = join(scratch, "agent")
    await mkdir(agentDir, { mode: 0o700 })
    await Promise.all([
      writeFile(join(agentDir, "models.json"), material.modelsContent, { mode: 0o600 }),
      writeFile(join(agentDir, "settings.json"), material.settingsContent, { mode: 0o600 }),
    ])
    for (const [name, expected, content] of [
      ["models", material.modelsDigest, material.modelsContent],
      ["settings", material.settingsDigest, material.settingsContent],
    ] as const) {
      // This launcher also runs directly from source, before the built project helper exists.
      const handle = await open(
        join(agentDir, `${name}.json`),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      )
      try {
        const expectedBytes = Buffer.byteLength(content)
        const stats = await handle.stat()
        if (!stats.isFile() || stats.nlink !== 1 || stats.size !== expectedBytes)
          throw new NativePiLaunchError("NATIVE_PI_CONTROL_DIGEST_MISMATCH")
        const buffer = Buffer.allocUnsafe(expectedBytes + 1)
        let length = 0
        while (length < buffer.length) {
          const read = await handle.read(buffer, length, buffer.length - length, length)
          if (read.bytesRead === 0) break
          length += read.bytesRead
        }
        if (
          length !== expectedBytes ||
          `sha256:${createHash("sha256").update(buffer.subarray(0, length)).digest("hex")}` !==
            expected
        )
          throw new NativePiLaunchError("NATIVE_PI_CONTROL_DIGEST_MISMATCH")
      } finally {
        await handle.close()
      }
    }
    const chunks: Buffer[] = []
    for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk))
    const instruction = Buffer.concat(chunks).toString("utf8")
    // The user's Pi installation: Goppi verified its bytes and passes the path of its SDK module.
    const sdk: typeof import("@earendil-works/pi-coding-agent") = await import(
      pathToFileURL(process.argv[3] ?? "").href
    )
    // The user can update Pi after Goppi verified it.
    if (sdk.VERSION !== material.version)
      throw new NativePiLaunchError("NATIVE_PI_VERSION_UNSUPPORTED")
    const {
      createAgentSessionFromServices,
      createAgentSessionRuntime,
      createAgentSessionServices,
      ModelRuntime,
      runPrintMode,
      SessionManager,
      SettingsManager,
    } = sdk
    const modelRuntime = await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: join(agentDir, "models.json"),
      modelsStorePath: join(agentDir, "models-cache.json"),
      allowModelNetwork: false,
    })
    const model = modelRuntime.getModel(material.provider, material.model)
    if (model === undefined) throw new NativePiLaunchError("NATIVE_PI_MODEL_UNAVAILABLE")
    const runtime = await createAgentSessionRuntime(
      async ({ cwd, sessionManager, sessionStartEvent }) => {
        const services = await createAgentSessionServices({
          cwd,
          agentDir,
          modelRuntime,
          settingsManager: SettingsManager.create(cwd, agentDir, { projectTrusted: false }),
          resourceLoaderOptions: {
            additionalExtensionPaths: material.extensionPaths,
            additionalSkillPaths: material.skillPaths,
            appendSystemPrompt: material.systemPromptPaths,
            noExtensions: true,
            noSkills: true,
            noPromptTemplates: true,
            noThemes: true,
            noContextFiles: true,
          },
        })
        if (
          services.diagnostics.some((item) => item.type === "error") ||
          services.resourceLoader.getExtensions().errors.length > 0
        )
          throw new NativePiLaunchError("NATIVE_PI_RESOURCE_INVALID")
        const created = await createAgentSessionFromServices({
          services,
          sessionManager,
          model,
          thinkingLevel: material.thinkingLevel,
          tools: ["read", "bash", "edit", "write", "grep", "find", "ls"],
          ...(sessionStartEvent === undefined ? {} : { sessionStartEvent }),
        })
        // Pi lowers a level that the model does not accept. A run must not record another level.
        if (created.session.thinkingLevel !== material.thinkingLevel)
          throw new NativePiLaunchError("NATIVE_PI_THINKING_LEVEL_UNAVAILABLE")
        return { ...created, services, diagnostics: services.diagnostics }
      },
      { cwd: process.cwd(), agentDir, sessionManager: SessionManager.inMemory(process.cwd()) },
    )
    process.exitCode = await runPrintMode(runtime, { mode: "json", initialMessage: instruction })
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

type NativePiLaunchCode =
  | "NATIVE_PI_CONTROL_DIGEST_MISMATCH"
  | "NATIVE_PI_MODEL_UNAVAILABLE"
  | "NATIVE_PI_RESOURCE_INVALID"
  | "NATIVE_PI_THINKING_LEVEL_UNAVAILABLE"
  | "NATIVE_PI_VERSION_UNSUPPORTED"

class NativePiLaunchError extends Error {
  readonly code: NativePiLaunchCode
  constructor(code: NativePiLaunchCode) {
    super(code)
    this.name = "NativePiLaunchError"
    this.code = code
  }
}
await launch()
