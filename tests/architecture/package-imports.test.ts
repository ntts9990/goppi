import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { checkPackageImports } from "./package-imports.js"
import { buildModuleGraph } from "./semantic-graph.js"

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

const DEPENDENCIES = { "@modelcontextprotocol/server": "2.3.1", zod: "4.6.6" }
const PI = "@earendil-works/pi-coding-agent"

/** The specifiers that the check refuses in a src folder with these files. */
async function refused(files: Readonly<Record<string, string>>): Promise<readonly string[]> {
  const root = await mkdtemp(join(tmpdir(), "goppi-package-imports-"))
  roots.push(root)
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, "src", path)), { recursive: true })
    await writeFile(join(root, "src", path), text)
  }
  const findings = checkPackageImports(await buildModuleGraph(join(root, "src")), DEPENDENCIES)
  expect(findings.every(({ rule }) => rule === "undeclared_package_import")).toBe(true)
  return findings.map(({ path }) => path[1] ?? "")
}

describe("the packages that src imports", () => {
  it("accepts declared packages, Node.js modules, src files and types", async () => {
    expect(
      await refused({
        "cli.ts": `
          import { readFile } from "node:fs/promises"
          import path from "path"
          import { StdioServerTransport } from "@modelcontextprotocol/server/stdio"
          import { z } from "zod"
          import type { ExtensionAPI } from "${PI}"
          import type OpenAI from "openai"
          import { local } from "./local.js"
          export type { Message } from "@anthropic-ai/sdk"
          export type Client = import("@google/genai").GoogleGenAI
          export { ExtensionAPI, OpenAI, StdioServerTransport, local, path, readFile, z }
        `,
        "local.ts": "export const local = 1",
      }),
    ).toEqual([])
  })

  it.each([
    ["a default import", 'import OpenAI from "openai"\nnew OpenAI()', "openai"],
    ["a named import", `import { main } from "${PI}"\nmain()`, PI],
    ["a namespace import", 'import * as sdk from "@anthropic-ai/sdk"\nsdk', "@anthropic-ai/sdk"],
    ["a side effect import", 'import "openai/shims/node"', "openai/shims/node"],
    ["an inline type import, which keeps the module", 'import { type A } from "openai"', "openai"],
    ["a named export", 'export { OpenAI } from "openai"', "openai"],
    ["a wildcard export", 'export * from "@google/genai"', "@google/genai"],
    ["a dynamic import", 'export const sdk = import("openai")', "openai"],
    ["a package import map entry", 'import "#sdk"', "#sdk"],
    ["a name that every object has", 'import "constructor"', "constructor"],
  ])("refuses %s of an undeclared package", async (_name, text, specifier) => {
    expect(await refused({ "cli.ts": text })).toEqual([specifier])
  })

  it("refuses a file outside src", async () => {
    expect(
      await refused({
        "cli.ts": 'import "../node_modules/openai/index.js"',
        "../node_modules/openai/index.js": "export {}",
      }),
    ).toEqual(["../node_modules/openai/index.js"])
  })

  it("accepts the user's Pi by its run-time path only, not by its name", async () => {
    const launcher = "runtime/native-pi-launcher-v3.ts"
    const byPath = `const pi: typeof import("${PI}") = await import(process.argv[2] ?? "")\nexport { pi }`
    expect(await refused({ [launcher]: byPath })).toEqual([])
    const byName = `const pi: typeof import("${PI}") = await import("${PI}")\nexport { pi }`
    expect(await refused({ [launcher]: byName })).toEqual([PI])
  })
})
