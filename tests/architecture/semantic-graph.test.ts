import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"

import * as ts from "typescript"
import { afterEach, describe, expect, test } from "vitest"

import { buildModuleGraph } from "./semantic-graph.js"

const fixtureDirectories: string[] = []

afterEach(async () => {
  await Promise.all(
    fixtureDirectories.splice(0).map((directory) => rm(directory, { recursive: true })),
  )
})

describe("semantic module graph", () => {
  test("classifies mixed imports and exports from syntax", async () => {
    const root = await createFixture({
      "consumer.ts": `
        import { type Shape, value as renamed } from "./origin.js"
        import type DefaultThing from "./origin.js"
        import "./side-effect.js"
        export { type Shape as PublicShape, value as publicValue } from "./origin.js"
        type Loaded = import("./origin.js").Shape
        export const result: Loaded = { size: renamed }
        void (null as unknown as DefaultThing)
      `,
      "origin.ts": `
        export interface Shape { size: number }
        export const value = 1
        export default class DefaultThing {}
      `,
      "side-effect.ts": "globalThis.String\n",
    })

    const graph = await buildModuleGraph(root)

    expect(graph.modules).toEqual(["consumer.ts", "origin.ts", "side-effect.ts"])
    expect(graph.edges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          source: "consumer.ts",
          target: "origin.ts",
          kind: "import",
          typeOnly: false,
        }),
        expect.objectContaining({
          source: "consumer.ts",
          target: "origin.ts",
          kind: "import",
          typeOnly: true,
        }),
        expect.objectContaining({
          source: "consumer.ts",
          target: "origin.ts",
          kind: "export",
          typeOnly: false,
        }),
        expect.objectContaining({
          source: "consumer.ts",
          target: "origin.ts",
          kind: "import_type",
          typeOnly: true,
        }),
        expect.objectContaining({
          source: "consumer.ts",
          target: "side-effect.ts",
          kind: "import",
          typeOnly: false,
        }),
      ]),
    )
    expect(graph.bindings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ imported: "Shape", local: "Shape", typeOnly: true }),
        expect.objectContaining({ imported: "value", local: "renamed", typeOnly: false }),
        expect.objectContaining({
          imported: "default",
          local: "DefaultThing",
          typeOnly: true,
        }),
        expect.objectContaining({ kind: "side_effect", specifier: "./side-effect.js" }),
      ]),
    )
    expect(graph.bindings.find((binding) => binding.local === "DefaultThing")?.origins).toEqual([
      { module: "origin.ts", name: "default" },
    ])
    expect(graph.exports).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "PublicShape", typeOnly: true }),
        expect.objectContaining({ name: "publicValue", typeOnly: false }),
      ]),
    )
  })

  test("counts inline-only type specifiers as emitted empty runtime imports and exports", async () => {
    const source = `
      import { type Shape } from "./origin.js"
      export { type Shape as PublicShape } from "./origin.js"
      export const value = 1
    `
    const root = await createFixture({
      "consumer.ts": source,
      "origin.ts": "export type Shape = string",
    })
    const emitted = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.ESNext, verbatimModuleSyntax: true },
    }).outputText
    expect(emitted).toContain('import {} from "./origin.js"')
    expect(emitted).toContain('export {} from "./origin.js"')

    const graph = await buildModuleGraph(root)
    expect(graph.edges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "import", target: "origin.ts", typeOnly: false }),
        expect.objectContaining({ kind: "export", target: "origin.ts", typeOnly: false }),
      ]),
    )
    expect(graph.bindings).toEqual(
      expect.arrayContaining([expect.objectContaining({ imported: "Shape", typeOnly: true })]),
    )
    expect(graph.exports).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "PublicShape", typeOnly: true })]),
    )
  })

  test("resolves aliases and expands namespace and dynamic module origins", async () => {
    const root = await createFixture({
      "consumer.ts": `
        import { exposed as acquired } from "./middle.js"
        import * as namespace from "./middle.js"
        const loaded = import("./middle.js")
        const templated = import(\`./origin.js\`)
        export { acquired as publicCapability }
        export { namespace as publicNamespace }
        void namespace
        void loaded
        void templated
      `,
      "middle.ts": `
        import { privileged as localCapability } from "./origin.js"
        export { localCapability as exposed }
        export * as originNamespace from "./origin.js"
      `,
      "origin.ts": `
        export const privileged = () => "authority"
        export const ordinary = 1
      `,
    })

    const graph = await buildModuleGraph(root)
    const acquired = graph.bindings.find((binding) => binding.local === "acquired")
    const namespace = graph.bindings.find((binding) => binding.local === "namespace")
    const loaded = graph.bindings.find((binding) => binding.local === "loaded")
    const namespaceExport = graph.exports.find((binding) => binding.name === "originNamespace")

    expect(acquired?.origins).toEqual([{ module: "origin.ts", name: "privileged" }])
    expect(namespace?.origins).toEqual(
      expect.arrayContaining([
        { module: "middle.ts", name: "*" },
        { module: "origin.ts", name: "privileged" },
      ]),
    )
    expect(loaded?.origins).toEqual(expect.arrayContaining([{ module: "middle.ts", name: "*" }]))
    expect(loaded?.origins).toEqual(
      expect.arrayContaining([{ module: "origin.ts", name: "privileged" }]),
    )
    expect(namespaceExport?.origins).toEqual(
      expect.arrayContaining([
        { module: "origin.ts", name: "*" },
        { module: "origin.ts", name: "privileged" },
        { module: "origin.ts", name: "ordinary" },
      ]),
    )
    expect(graph.exports.find((binding) => binding.name === "publicCapability")?.origins).toEqual([
      { module: "origin.ts", name: "privileged" },
    ])
    expect(graph.exports.find((binding) => binding.name === "publicNamespace")?.origins).toEqual(
      expect.arrayContaining([
        { module: "middle.ts", name: "*" },
        { module: "origin.ts", name: "privileged" },
      ]),
    )
    expect(graph.edges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "dynamic", specifier: "./middle.js" }),
        expect.objectContaining({ kind: "dynamic", specifier: "./origin.js" }),
      ]),
    )
  })

  test("canonicalizes builtins and distinguishes unresolved relative dependencies", async () => {
    const root = await createFixture({
      "consumer.ts": `
        import { spawn as launch } from "child_process"
        import { spawnSync as launchSync } from "node:child_process"
        import { readFile } from "node:fs/promises"
        import unknownSubpath from "fs/not-a-builtin"
        import external from "missing-package"
        import relative from "./missing.js"
        void launch
        void launchSync
        void readFile
        void unknownSubpath
        void external
        void relative
      `,
    })

    const graph = await buildModuleGraph(root)

    expect(graph.edges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ specifier: "child_process", target: null }),
        expect.objectContaining({
          specifier: "node:child_process",
          target: null,
        }),
        expect.objectContaining({ specifier: "node:fs/promises", target: null }),
        expect.objectContaining({ specifier: "fs/not-a-builtin", target: null }),
        expect.objectContaining({ specifier: "missing-package", target: null }),
        expect.objectContaining({ specifier: "./missing.js", target: null }),
      ]),
    )
    expect(graph.bindings.find((binding) => binding.local === "launch")?.origins).toEqual([
      { module: "node:child_process", name: "spawn" },
    ])
    expect(graph.bindings.find((binding) => binding.local === "readFile")?.origins).toEqual([
      { module: "node:fs/promises", name: "readFile" },
    ])
    expect(graph.bindings.find((binding) => binding.local === "unknownSubpath")?.origins).toEqual([
      { module: "fs/not-a-builtin", name: "default" },
    ])
  })

  test("preserves builtin origins through direct, default, and chained re-exports", async () => {
    const root = await createFixture({
      "consumer.ts": `
        import { launchAgain, writeAgain, promisesAgain } from "./middle.js"
        export { launchAgain as publicLaunch }
        export { writeAgain as publicWrite }
        export { promisesAgain as publicPromises }
      `,
      "facade.ts": `
        export { spawn as launch } from "node:child_process"
        export { writeFile as write } from "fs/promises"
        export { default as promises } from "node:fs/promises"
      `,
      "middle.ts": `
        export {
          launch as launchAgain,
          write as writeAgain,
          promises as promisesAgain,
        } from "./facade.js"
      `,
    })

    const graph = await buildModuleGraph(root)

    expect(graph.bindings.find((binding) => binding.local === "launchAgain")?.origins).toEqual([
      { module: "node:child_process", name: "spawn" },
    ])
    expect(graph.exports.find((binding) => binding.name === "publicLaunch")?.origins).toEqual([
      { module: "node:child_process", name: "spawn" },
    ])
    expect(graph.exports.find((binding) => binding.name === "publicWrite")?.origins).toEqual([
      { module: "node:fs/promises", name: "writeFile" },
    ])
    expect(graph.exports.find((binding) => binding.name === "publicPromises")?.origins).toEqual([
      { module: "node:fs/promises", name: "default" },
    ])
  })

  test("does not promote type-only value re-exports into runtime namespace origins", async () => {
    const root = await createFixture({
      "consumer.ts": `
        import * as runtimeNamespace from "./facade.js"
        import type * as typeNamespace from "./facade.js"
        import * as directProcess from "node:child_process"
        export { runtimeNamespace as publicNamespace }
        void directProcess
      `,
      "facade.ts": `
        export type { SpawnOptions, spawn } from "node:child_process"
        export interface LocalType { readonly value: string }
        export const safe = 1
      `,
    })

    const graph = await buildModuleGraph(root)
    const runtimeNamespace = graph.bindings.find((binding) => binding.local === "runtimeNamespace")
    const typeNamespace = graph.bindings.find((binding) => binding.local === "typeNamespace")
    const directProcess = graph.bindings.find((binding) => binding.local === "directProcess")
    const publicNamespace = graph.exports.find((binding) => binding.name === "publicNamespace")

    expect(runtimeNamespace?.origins).toEqual([
      { module: "facade.ts", name: "*" },
      { module: "facade.ts", name: "safe" },
    ])
    expect(publicNamespace?.origins).toEqual(runtimeNamespace?.origins)
    expect(typeNamespace?.origins).toEqual(
      expect.arrayContaining([
        { module: "node:child_process", name: "spawn" },
        { module: "node:child_process", name: "SpawnOptions" },
      ]),
    )
    expect(directProcess?.origins).toEqual(
      expect.arrayContaining([{ module: "node:child_process", name: "*" }]),
    )
  })

  test("matches emitted exports when a runtime wildcard overlaps a type-only export", async () => {
    const root = await createFixture({
      "consumer.ts": `
        import * as facade from "./facade.js"
        void facade
      `,
      "facade.ts": `
        export * from "./runtime.js"
        export type { capability } from "./types.js"
      `,
      "runtime.ts": 'export const capability = "runtime"',
      "types.ts": "export interface capability { readonly value: string }",
      "package.json": '{ "type": "module" }',
    })

    const graph = await buildModuleGraph(root)
    const runtimeExports = await emittedModuleExports(root, "facade.ts")
    const namespaceOrigins = graph.bindings
      .find((binding) => binding.local === "facade")
      ?.origins.filter((origin) => origin.name === "capability")

    expect(runtimeExports).toEqual(["capability"])
    expect(namespaceOrigins).toEqual([{ module: "runtime.ts", name: "capability" }])
  })

  test("matches emitted exports for merged types and values in either declaration order", async () => {
    const root = await createFixture({
      "consumer.ts": `
        import * as origin from "./origin.js"
        void origin
      `,
      "origin.ts": `
        export interface TypeFirst { readonly label: string }
        export class TypeFirst { static readonly runtime = true }

        export class ValueFirst { static readonly runtime = true }
        export interface ValueFirst { readonly label: string }
      `,
      "package.json": '{ "type": "module" }',
    })

    const graph = await buildModuleGraph(root)
    const runtimeExports = await emittedModuleExports(root, "origin.ts")
    const namespaceOrigins = graph.bindings
      .find((binding) => binding.local === "origin")
      ?.origins.filter((origin) => origin.module === "origin.ts" && origin.name !== "*")
      .map((origin) => origin.name)

    expect(runtimeExports).toEqual(["TypeFirst", "ValueFirst"])
    expect(namespaceOrigins).toEqual(runtimeExports)
  })

  test("recursively expands nested namespace re-export origins", async () => {
    const root = await createFixture({
      "consumer.ts": `
        import * as exposed from "./relay.js"
        export { exposed as publicNamespace }
      `,
      "owner.ts": `
        export { spawnSync } from "node:child_process"
      `,
      "audit.ts": `
        export * as child from "./owner.js"
      `,
      "relay.ts": `
        export * as nested from "./audit.js"
      `,
    })

    const graph = await buildModuleGraph(root)
    const expectedOrigin = { module: "node:child_process", name: "spawnSync" }

    expect(graph.bindings.find((binding) => binding.local === "exposed")?.origins).toEqual(
      expect.arrayContaining([
        { module: "relay.ts", name: "*" },
        { module: "audit.ts", name: "*" },
        { module: "owner.ts", name: "*" },
        expectedOrigin,
      ]),
    )
    expect(graph.exports.find((binding) => binding.name === "publicNamespace")?.origins).toEqual(
      expect.arrayContaining([expectedOrigin]),
    )
  })

  test("terminates recursive namespace expansion when modules form a cycle", async () => {
    const root = await createFixture({
      "a.ts": `
        export const fromA = true
        export * as b from "./b.js"
      `,
      "b.ts": `
        export const fromB = true
        export * as a from "./a.js"
      `,
      "consumer.ts": `
        import * as cycle from "./a.js"
        void cycle
      `,
    })

    const first = await buildModuleGraph(root)
    const second = await buildModuleGraph(root)
    const origins = first.bindings.find((binding) => binding.local === "cycle")?.origins

    expect(second).toEqual(first)
    expect(origins).toEqual(
      expect.arrayContaining([
        { module: "a.ts", name: "*" },
        { module: "a.ts", name: "fromA" },
        { module: "b.ts", name: "*" },
        { module: "b.ts", name: "fromB" },
      ]),
    )
    expect(origins?.length).toBe(4)
  })

  test("records unsupported calls without interpreting inert names, strings, or function bodies", async () => {
    const root = await createFixture({
      "consumer.ts": `
        import { adapter } from "./origin.js"
        export function spawn() { return adapter() }
        export const evaluateAcceptance = "require('fake') and import('./fake.js')"
        const target = "./computed.js"
        void import(target)
        require("./legacy.js")
        eval("writeFile")
      `,
      "origin.ts": "export const adapter = () => 1\n",
    })

    const first = await buildModuleGraph(root)
    const second = await buildModuleGraph(root)

    expect(second).toEqual(first)
    expect(first.unsupported).toEqual([
      { source: "consumer.ts", kind: "computed_import", line: 5 },
      { source: "consumer.ts", kind: "eval", line: 7 },
      { source: "consumer.ts", kind: "require", line: 6 },
    ])
    expect(first.exports.find((binding) => binding.name === "spawn")?.origins).toEqual([
      { module: "consumer.ts", name: "spawn" },
    ])
    expect(first.exports.find((binding) => binding.name === "spawn")?.origins).not.toContainEqual({
      module: "origin.ts",
      name: "adapter",
    })
    expect(first.edges).toHaveLength(1)
  })

  test("knows a computed import only as the launcher's import of the declared Pi SDK", async () => {
    const load = (type: string) =>
      `const sdk${type} = await import(process.argv[3] ?? "")\nexport const version = sdk\n`
    const pi = ': typeof import("@earendil-works/pi-coding-agent")'
    const launcher = "runtime/native-pi-launcher-v3.ts"

    const known = await buildModuleGraph(await createFixture({ [launcher]: load(pi) }))
    expect(known.unsupported).toEqual([])
    expect(known.edges).toContainEqual(
      expect.objectContaining({
        source: launcher,
        specifier: "@earendil-works/pi-coding-agent",
        kind: "dynamic",
        typeOnly: false,
      }),
    )

    for (const [source, type] of [
      ["runtime/other.ts", pi],
      [launcher, ""],
      [launcher, ': typeof import("node:fs")'],
    ] as const) {
      const graph = await buildModuleGraph(await createFixture({ [source]: load(type) }))
      expect(graph.unsupported).toEqual([{ source, kind: "computed_import", line: 1 }])
    }
  })

  test("records dynamic access to a Node builtin module", async () => {
    const root = await createFixture({
      "consumer.ts": 'const files = process.getBuiltinModule("node:fs")\n',
    })
    const graph = await buildModuleGraph(root)
    expect(graph.unsupported).toContainEqual({
      source: "consumer.ts",
      kind: "builtin_module_access",
      line: 1,
    })
  })

  test("records bare export stars separately from named namespace exports", async () => {
    const root = await createFixture({
      "barrel.ts": `
        export * from "./origin.js"
        export type * from "./types.js"
        export * as namespace from "./origin.js"
      `,
      "origin.ts": "export const value = 1\n",
      "types.ts": "export interface Shape { size: number }\n",
    })

    const graph = await buildModuleGraph(root)

    expect(graph.wildcards).toEqual([
      { source: "barrel.ts", specifier: "./origin.js" },
      { source: "barrel.ts", specifier: "./types.js" },
    ])
    expect(graph.exports.find((binding) => binding.name === "namespace")?.origins).toEqual(
      expect.arrayContaining([
        { module: "origin.ts", name: "*" },
        { module: "origin.ts", name: "value" },
      ]),
    )
  })
})

async function createFixture(files: Readonly<Record<string, string>>): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "goppi-semantic-graph-"))
  fixtureDirectories.push(directory)
  await Promise.all(
    Object.entries(files).map(async ([relativePath, contents]) => {
      const path = join(directory, relativePath)
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, `${contents.trim()}\n`, "utf8")
    }),
  )
  return directory
}

async function emittedModuleExports(root: string, entry: string): Promise<readonly string[]> {
  const outputDirectory = join(root, "dist")
  const rootNames = ts.sys.readDirectory(root, [".ts"], [outputDirectory])
  const program = ts.createProgram({
    rootNames,
    options: {
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      outDir: outputDirectory,
      target: ts.ScriptTarget.ESNext,
      verbatimModuleSyntax: true,
    },
  })
  const result = program.emit()
  const diagnostics = [...ts.getPreEmitDiagnostics(program), ...result.diagnostics]
  if (result.emitSkipped || diagnostics.length > 0) {
    throw new Error(ts.formatDiagnostics(diagnostics, compilerDiagnosticHost))
  }
  const emittedEntry = join(outputDirectory, entry.replace(/\.ts$/, ".js"))
  const loaded = (await import(
    `${pathToFileURL(emittedEntry).href}?fixture=${Date.now()}`
  )) as object
  return Object.keys(loaded).sort()
}

const compilerDiagnosticHost: ts.FormatDiagnosticsHost = {
  getCanonicalFileName: (fileName) => fileName,
  getCurrentDirectory: () => process.cwd(),
  getNewLine: () => "\n",
}
