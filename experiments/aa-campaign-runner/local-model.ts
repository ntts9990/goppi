import { execFile } from "node:child_process"
import { readFile } from "node:fs/promises"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"
import { z } from "zod"

import type { Lease, Machine, MachineLog } from "./provider.js"

export type LocalModelInput = Readonly<{
  /** The port of the Ollama server on 127.0.0.1. */
  port: number
  model: string
  /** The digest that the server lists for the model. */
  digest: string
  /** The name and version of the server, for example `ollama 0.40.21`. */
  server: string
  /** The context length that the server must report for the loaded model. */
  contextLength: number
  /** The model does not load with less available memory than this. */
  minimumFreeBytes: number
  /** Why another job needs the machine now, or undefined. */
  busy: () => Promise<string | undefined>
  retryMs?: number
}>

/** The server unloads the model by itself after this time without a request. */
const KEEP_ALIVE = "10m"
/** The longest time to unload the model. The runner keeps it free in the time of each goppi run. */
export const UNLOAD_LIMIT_MS = 20_000

/**
 * Lends the model server for one goppi run, from before the model loads until the model is gone
 * again. The caller holds the lock of the heavy jobs already.
 */
export function createLocalModelMachine(input: LocalModelInput): Machine {
  const server = ollama(input.port)
  return {
    async acquire(log, signal) {
      for (;;) {
        signal.throwIfAborted()
        const reason = await whyNot(input, server)
        if (reason === undefined) return lend(input, server, log)
        log.waiting(reason)
        await delay(input.retryMs ?? 60_000, undefined, { signal })
      }
    },
  }
}

function lend(input: LocalModelInput, server: Ollama, log: MachineLog): Lease {
  let used = false
  return {
    load: (limit) => {
      used = true
      return load(input, server, log, limit)
    },
    release: async () => {
      if (used) await unload(input.model, server)
    },
  }
}

/**
 * Why the model cannot load now, or undefined. A server that gives no answer can be busy or start
 * again, so the runner looks another time. A changed server or model ends the wait with an error.
 */
async function whyNot(input: LocalModelInput, server: Ollama): Promise<string | undefined> {
  let running: string
  let installed: Models = []
  let loaded: Models = []
  try {
    running = `ollama ${await server.version()}`
    // Another version can have other formats, and then only the version counts.
    if (running === input.server) {
      installed = await server.models("/api/tags")
      loaded = await server.models("/api/ps")
    }
  } catch (cause) {
    return `the model server does not answer: ${String(cause).slice(0, 200)}`
  }
  if (running !== input.server)
    throw new Error(`LOCAL_SERVER_CHANGED: ${running} runs, and the study has ${input.server}`)
  const listed = installed.find(({ name }) => name === input.model)
  if (listed?.digest !== input.digest)
    throw new Error(`LOCAL_MODEL_CHANGED: ${input.model} is ${listed?.digest ?? "not installed"}`)
  if (loaded[0] !== undefined) return `the model server has ${loaded[0].name} loaded`
  const free = await availableMemory()
  if (free < input.minimumFreeBytes)
    return `${gigabytes(free)} GB of memory are available, and ${gigabytes(input.minimumFreeBytes)} GB are needed`
  return input.busy()
}

function gigabytes(bytes: number): string {
  return (bytes / 1024 ** 3).toFixed(1)
}

async function availableMemory(): Promise<number> {
  const match = /^MemAvailable:\s+(\d+) kB$/m.exec(await readFile("/proc/meminfo", "utf8"))
  if (match === null) throw new Error("MEMORY_UNKNOWN")
  return Number(match[1]) * 1024
}

/** Loads the model with a call that asks for no answer. */
async function load(
  input: LocalModelInput,
  server: Ollama,
  log: MachineLog,
  signal: AbortSignal,
): Promise<void> {
  const { model, contextLength } = input
  const startedAt = new Date().toISOString()
  let observed: Record<string, number> | undefined
  let failure: unknown
  try {
    await server.keep(model, KEEP_ALIVE, signal)
    const entry = (await server.models("/api/ps")).find(({ name }) => name === model)
    if (entry === undefined) throw new Error("LOCAL_MODEL_NOT_LOADED")
    const { context_length, size, size_vram } = entry
    observed = { context_length, size, size_vram }
    if (context_length !== contextLength)
      throw new Error(
        `LOCAL_CONTEXT_CHANGED: ${context_length}, and the study has ${contextLength}`,
      )
  } catch (cause) {
    failure = cause
  }
  await log.modelLoad({
    model,
    started_at: startedAt,
    ended_at: new Date().toISOString(),
    result: failure === undefined ? "loaded" : "failed",
    ...(observed === undefined ? {} : { observed }),
  })
  if (failure !== undefined) throw failure
}

async function unload(model: string, server: Ollama): Promise<void> {
  const limit = AbortSignal.timeout(UNLOAD_LIMIT_MS)
  await server.keep(model, 0, limit)
  while ((await server.models("/api/ps")).some(({ name }) => name === model)) {
    if (limit.aborted) throw new Error("LOCAL_MODEL_STILL_LOADED")
    await delay(500)
  }
}

const VersionSchema = z.object({ version: z.string() })
const ModelsSchema = z.object({
  models: z.array(
    z.object({
      name: z.string(),
      digest: z.string(),
      context_length: z.number().default(0),
      size: z.number().default(0),
      size_vram: z.number().default(0),
    }),
  ),
})
type Models = z.infer<typeof ModelsSchema>["models"]
type Ollama = ReturnType<typeof ollama>

/** The limit of a question that the server answers from its memory. */
const soon = () => AbortSignal.timeout(10_000)

function ollama(port: number) {
  const call = async (path: string, signal: AbortSignal, body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      signal,
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
    })
    const text = await response.text()
    if (!response.ok) throw new Error(`OLLAMA_REFUSED: ${path}: ${text.slice(0, 200)}`)
    return JSON.parse(text) as unknown
  }
  return {
    version: async () => VersionSchema.parse(await call("/api/version", soon())).version,
    models: async (path: "/api/tags" | "/api/ps") =>
      ModelsSchema.parse(await call(path, soon())).models,
    /** Without a prompt, the server only loads the model, or unloads it for a time of 0. */
    keep: (model: string, time: string | 0, signal: AbortSignal) =>
      call("/api/generate", signal, { model, keep_alive: time, stream: false }),
  }
}

const RunsSchema = z.object({
  workflow_runs: z.array(z.object({ id: z.number(), status: z.string().nullable() })),
})

/**
 * Says which manually started CI run needs the machine, because the CI runner is on this machine.
 * When the state of CI is not known, the machine counts as busy.
 */
export function busyWithCi(
  repository: string,
  workflows: readonly string[],
  read: (path: string) => Promise<string> = readWithGh,
): () => Promise<string | undefined> {
  return async () => {
    for (const workflow of workflows) {
      const query = "event=workflow_dispatch&per_page=100"
      const path = `repos/${repository}/actions/workflows/${workflow}/runs?${query}`
      let runs: z.infer<typeof RunsSchema>["workflow_runs"]
      try {
        runs = RunsSchema.parse(JSON.parse(await read(path))).workflow_runs
      } catch (cause) {
        return `the state of ${workflow} is not known: ${String(cause).slice(0, 200)}`
      }
      const active = runs.find(({ status }) => status !== "completed")
      if (active !== undefined) return `run ${active.id} of ${workflow} is ${active.status}`
    }
    return undefined
  }
}

async function readWithGh(path: string): Promise<string> {
  const options = { maxBuffer: 64 * 1024 * 1024, timeout: 60_000 }
  return (await promisify(execFile)("gh", ["api", path], options)).stdout
}
