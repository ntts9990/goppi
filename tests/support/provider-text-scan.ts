import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"

import { renderApplicationCommand } from "../../src/application/command-presentation.js"
import { executeApplicationCommand } from "../../src/application/orchestration/command-service.js"

/** A fake key. Its parts hold letters no hexadecimal digest can hold, so a match is never chance. */
export const FAKE_PROVIDER_KEY = "fake-key-QzVxRtKwJyHmPnXqZk"

/** The two forms in which a provider quotes a key it refuses, with the key's own parts readable. */
export const QUOTED_KEY = {
  masked: `${FAKE_PROVIDER_KEY.slice(0, 8)}*************${FAKE_PROVIDER_KEY.slice(-4)}`,
  prefix: FAKE_PROVIDER_KEY.slice(0, 15),
} as const

export function quotedKeyMessage(quoted: string): string {
  return `Incorrect API key provided: ${quoted}. PROVIDER_TEXT_CANARY`
}

/** What a record, a screen or an exported file must not hold: a part of the key, or the text. */
const PROVIDER_TEXT_MARKERS = [
  FAKE_PROVIDER_KEY.slice(0, 8),
  FAKE_PROVIDER_KEY.slice(9, 15),
  FAKE_PROVIDER_KEY.slice(-4),
  "Incorrect API key",
  "PROVIDER_TEXT_CANARY",
] as const

export function providerTextIn(text: string): readonly string[] {
  return PROVIDER_TEXT_MARKERS.filter((marker) => text.includes(marker))
}

/** A run of base64 that is long enough to hold a marker. */
const BASE64_RUN = /[A-Za-z0-9+/]{12,}={0,2}/gu

/** The text and every text that is base64 inside it, at any depth. */
export function decodedLayers(text: string, depth = 6): readonly string[] {
  if (depth === 0) return [text]
  const decoded = [...text.matchAll(BASE64_RUN)].map(([run]) =>
    Buffer.from(run, "base64").toString("latin1"),
  )
  return [text, ...decoded.flatMap((inner) => decodedLayers(inner, depth - 1))]
}

/** Every file below `root` whose bytes hold a part of the key or of the provider's text. */
export async function filesWithProviderText(root: string): Promise<{
  scanned: number
  found: readonly string[]
}> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true })
  const files = entries.filter((entry) => entry.isFile())
  const found: string[] = []
  for (const file of files) {
    const path = join(file.parentPath, file.name)
    const markers = providerTextIn(await readFile(path, "latin1"))
    if (markers.length > 0) found.push(`${path.slice(root.length + 1)}: ${markers.join(", ")}`)
  }
  return { scanned: files.length, found: found.sort() }
}

/**
 * What Claude Code 2.1.354 reported when a loopback provider answered 429: its own words around the
 * text of the provider. For the fake Claude CLI.
 */
export const QUOTED_KEY_ERROR = {
  kind: "rate_limit",
  status: 429,
  text: `API Error: Request rejected (429) · ${quotedKeyMessage(QUOTED_KEY.masked)}`,
} as const

/** The JSON and human forms of a command's result, as the CLI prints them. */
export async function commandOutput(
  root: string,
  command: "run" | "report",
  args: readonly string[],
) {
  const result = await executeApplicationCommand({
    schema: "goppi.command_request.v1",
    command,
    args,
    format: "json",
    host: { kind: "cli", trusted: true, has_ui: false },
    system: { cwd: root, env: {}, node_version: process.version, platform: process.platform },
  })
  return {
    status: result.status,
    data: result.data,
    text: JSON.stringify(result) + renderApplicationCommand(result),
  }
}
