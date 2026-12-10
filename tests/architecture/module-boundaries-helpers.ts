import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

export async function createPilotBoundaryFixture(files: Readonly<Record<string, string>>): Promise<{
  readonly directory: string
  readonly sourceFiles: readonly string[]
}> {
  const directory = await mkdtemp(join(tmpdir(), "goppi-pilot-module-boundary-"))
  const sourceFiles = await Promise.all(
    Object.entries(files).map(async ([relativePath, contents]) => {
      const filePath = join(directory, relativePath)
      await mkdir(dirname(filePath), { recursive: true })
      await writeFile(filePath, contents, "utf8")
      return filePath
    }),
  )
  return { directory, sourceFiles }
}

export async function removeFixture(directory: string): Promise<void> {
  await rm(directory, { force: true, recursive: true })
}

/** A ratchet ledger's text with each entry on its own line, the layout the formatter keeps. */
export function ratchetLedgerText(
  ledger: string,
  entries: readonly unknown[],
  reasons?: Readonly<Record<string, unknown>>,
): string {
  return [
    "{",
    '  "schema": "goppi.ratchet_ledger.v1",',
    `  "ledger": ${JSON.stringify(ledger)},`,
    ...(reasons === undefined ? [] : [`  "reasons": ${JSON.stringify(reasons)},`]),
    '  "entries": [',
    entries.map((entry) => `    ${JSON.stringify(entry)}`).join(",\n"),
    "  ]",
    "}",
  ].join("\n")
}
