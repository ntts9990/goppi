import { randomUUID } from "node:crypto"
import { open, rename, rm } from "node:fs/promises"

/** Single writer per output alias. Per-file publication; handled failures remove staged outputs. */
export async function writeSummaryPair(
  ...files: readonly (readonly [string, string])[]
): Promise<void> {
  const staged: (readonly [string, string])[] = []
  const published: string[] = []
  try {
    for (const [path, content] of files) {
      const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
      const handle = await open(temporary, "wx", 0o600)
      staged.push([temporary, path])
      try {
        await handle.writeFile(content, "utf8")
      } finally {
        await handle.close()
      }
    }
    for (const [temporary, path] of staged) {
      await rename(temporary, path)
      published.push(path)
    }
  } catch (cause) {
    await Promise.all([
      ...staged.map(([temporary]) => rm(temporary, { force: true })),
      ...published.map((path) => rm(path, { force: true })),
    ])
    throw cause
  }
}
