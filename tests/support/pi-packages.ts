import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"

export const PI_1_3_0_COMPANIONS = [
  "pi-agent-core",
  "pi-ai",
  "pi-codemode",
  "pi-mcp",
  "pi-telemetry",
  "pi-tui",
] as const
export const PI_1_8_0_COMPANIONS = [...PI_1_3_0_COMPANIONS, "pi-schema"] as const

/** Writes a synthetic first-party Pi package that exports `marker`. */
export async function writePiPackage(
  root: string,
  name: string,
  marker: string,
  version = "0.84.4",
): Promise<void> {
  await mkdir(join(root, "dist"), { recursive: true })
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({
      name: `@earendil-works/${name}`,
      version,
      type: "module",
      exports: { ".": { import: "./dist/index.js" } },
    }),
  )
  await writeFile(join(root, "dist/index.js"), `export const marker = ${JSON.stringify(marker)};`)
}

/** Writes a synthetic Pi 1.8.0 installation and returns the folder of its main package. */
export async function writePi180(root: string): Promise<string> {
  const scope = join(root, "node_modules/@earendil-works")
  for (const name of ["pi-coding-agent", ...PI_1_8_0_COMPANIONS])
    await writePiPackage(join(scope, name), name, name, "1.8.0")
  return join(scope, "pi-coding-agent")
}
