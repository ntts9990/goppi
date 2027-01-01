import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import * as ts from "typescript"
import { afterEach, describe, expect, test } from "vitest"

import {
  architectureMetricDefinitionDrift,
  definitions,
} from "../../scripts/architecture-metrics/definitions.js"
import {
  classifyExports,
  createRepositoryProgram,
  listRepositoryFiles,
} from "../../scripts/architecture-metrics/exports.js"
import {
  measureFriction,
  measureHistory,
  readGitHead,
} from "../../scripts/architecture-metrics/history.js"
import { parseMetricsOptions } from "../../scripts/architecture-metrics/options.js"
import { classifySchemaVersions } from "../../scripts/architecture-metrics/schemas.js"
import {
  hasGoppiPathLiteral,
  measureFunctions,
  processKillLines,
} from "../../scripts/architecture-metrics/source.js"
import {
  buildEntries,
  moduleExposure,
  typeInclusiveTargetSccs,
  unreachableFiles,
} from "../../scripts/architecture-metrics/structure.js"
import { buildModuleGraph } from "./semantic-graph.js"
import { reportSourcePlacement } from "./source-placement.js"
import { reportTargetModuleGraph } from "./target-module-graph.js"
import { parseTargetModulePolicy } from "./target-module-kind-policy.js"

const temporaryRoots: string[] = []

afterEach(async () => {
  await Promise.all(
    temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  )
})

describe("architecture metrics: function complexity", () => {
  test.each([
    ["if (a) return 1", 2],
    ["if (a) return 1; else if (b) return 2", 3],
    ["return a ? 1 : 2", 2],
    ["return a && b", 2],
    ["return a || b", 2],
    ["return a ?? b", 2],
    ["let x = a; x &&= b", 2],
    ["let x = a; x ||= b", 2],
    ["let x = a; x ??= b", 2],
    ["switch (a) { case 1: break; case 2: break; default: break }", 3],
    ["try { a() } catch { b() }", 2],
    ["for (let i = 0; i < a; i++) b()", 2],
    ["for (const key in a) b(key)", 2],
    ["for (const item of a) b(item)", 2],
    ["while (a) b()", 2],
    ["do b(); while (a)", 2],
    // Optional chaining, default values and type-level conditionals are not decision points.
    ["return a?.b?.c", 1],
    ["const { c = 1 } = a; return c", 1],
    ["type T<U> = U extends string ? 1 : 2; return a as T<string>", 1],
  ])("`%s` has complexity %i", (body, complexity) => {
    const rows = measureFunctions(parse(`function f(a, b) {\n${body}\n}\n`), "fixture.ts")

    expect(rows).toEqual([{ path: "fixture.ts", line: 1, name: "f", lines: 3, complexity }])
  })

  test("measures every body on its own and spans from its first token to its closing token", () => {
    const source = [
      "/** Leading documentation is trivia, not part of the span. */",
      "export function outer(a = 1) {",
      "  const inner = (b) => (b ? 1 : 2)",
      "  class Box {",
      "    constructor() { if (a) this.x = 1 }",
      "    get value() { return a && 2 }",
      "    static { void 0 }",
      "  }",
      "  return [inner, new Box(), { method() { return a || 3 } }, function () {}]",
      "}",
    ].join("\n")

    const rows = measureFunctions(parse(source), "fixture.ts")

    expect(
      rows.map(({ name, line, lines, complexity }) => [name, line, lines, complexity]),
    ).toEqual([
      ["outer", 2, 9, 1],
      ["inner", 3, 1, 2],
      ["constructor", 5, 1, 2],
      ["value", 6, 1, 2],
      ["static", 7, 1, 1],
      ["method", 9, 1, 2],
      ["<anonymous>", 9, 1, 1],
    ])
  })
})

describe("architecture metrics: source effects", () => {
  test.each([
    ['const runs = ".goppi/runs"', true],
    [`const runs = \`\${root}/.goppi/runs\``, true],
    // Only a literal that spells the `.goppi/` directory counts.
    ['const name = ".goppi"', false],
    ['const runs = "goppi/runs"', false],
    ["// state lives in .goppi/runs\nconst runs = join(root, name)", false],
    ["const pattern = /\\.goppi\\//u", false],
  ])("`%s` spells a .goppi/ path: %s", (source, expected) => {
    expect(hasGoppiPathLiteral(parse(source))).toBe(expected)
  })

  test("counts process.kill calls and no other kill", () => {
    const source = [
      "process.kill(pid, 'SIGTERM')",
      "child.kill('SIGKILL')",
      "kill(pid)",
      "worker.process.kill()",
      "process.exit(1)",
      "process.kill(-group)",
    ].join("\n")

    expect(processKillLines(parse(source))).toEqual([1, 6])
  })
})

describe("architecture metrics: build-entry reachability", () => {
  test("follows every import form from the entries, dynamic and type-only included", async () => {
    const root = await fixtureTree({
      "index.ts": [
        'import { a } from "./static.js"',
        'export * from "./reexport.js"',
        'import type { T } from "./type-only.js"',
        'type Imported = import("./import-type.js").U',
        'export const load = () => import("./dynamic.js")',
        "export const value: T | Imported | typeof a = a",
      ].join("\n"),
      "static.ts": "export const a = 1",
      "reexport.ts": "export const b = 2",
      "type-only.ts": "export type T = number",
      "import-type.ts": "export type U = string",
      "dynamic.ts": 'export { deep } from "./behind-dynamic.js"',
      "behind-dynamic.ts": "export const deep = 3",
      "orphan.ts": 'import { a } from "./static.js"\nexport const orphan = a',
      "cycle-left.ts": 'import { right } from "./cycle-right.js"\nexport const left = () => right',
      "cycle-right.ts": 'import { left } from "./cycle-left.js"\nexport const right = () => left',
    })

    const graph = await buildModuleGraph(root)

    expect(unreachableFiles(graph, ["index.ts"])).toEqual([
      "cycle-left.ts",
      "cycle-right.ts",
      "orphan.ts",
    ])
  })

  test("takes the entry points from the package build script", () => {
    expect(
      buildEntries("tsdown src/index.ts src/cli.mts --format esm && node scripts/x.mjs", "src"),
    ).toEqual(["cli.mts", "index.ts"])
  })
})

describe("architecture metrics: type-inclusive target-module SCCs", () => {
  test("type-only imports and import types close cycles that runtime imports leave open", async () => {
    const root = await fixtureTree({
      "alpha/a.ts": 'import { b } from "../beta/b.js"\nexport const a = b',
      "alpha/types.ts": "export type A = number",
      "beta/b.ts": 'import type { A } from "../alpha/types.js"\nexport const b: A = 1',
      "gamma/c.ts": 'export const c = 1\nexport type C = import("../delta/d.js").D',
      "delta/d.ts": 'import { c } from "../gamma/c.js"\nexport type D = number\nexport const d = c',
    })
    const graph = await buildModuleGraph(root)
    const placement = reportSourcePlacement(
      graph.modules,
      placementTable(["alpha", "beta", "gamma", "delta"].map((module) => [module, module])),
    )
    const modules = {
      moduleOf: new Map(placement.assignments.map(({ path, module }) => [path, module])),
      kindOf: new Map(placement.assignments.map(({ module }) => [module, "core"])),
    }

    expect(reportTargetModuleGraph(graph, placement).runtime_module_sccs).toEqual([])
    expect(typeInclusiveTargetSccs(graph, modules)).toEqual([
      ["alpha", "beta"],
      ["delta", "gamma"],
    ])
    // A file imported only for its types is still exposed to the importing module.
    expect(moduleExposure(graph, modules)).toEqual([
      { module: "alpha", kind: "core", files: 2, exposed_files: 1 },
      { module: "beta", kind: "core", files: 1, exposed_files: 1 },
      { module: "delta", kind: "core", files: 1, exposed_files: 1 },
      { module: "gamma", kind: "core", files: 1, exposed_files: 1 },
    ])
  })
})

describe("architecture metrics: export use", () => {
  test("classifies each original export by who imports it", async () => {
    const root = await fixtureTree({
      ".gitignore": "tests/generated/",
      "src/index.ts": [
        'export { sdk, sdkTestOnly } from "./sdk.js"',
        'export { app } from "./app.js"',
      ].join("\n"),
      "src/sdk.ts": "export const sdk = 1\nexport const sdkTestOnly = 2",
      "src/app.ts": [
        'import { viaBarrel } from "./barrel.js"',
        'import * as members from "./members.js"',
        'import * as passed from "./passed.js"',
        "export async function app() {",
        '  const { loaded } = await import("./lazy.js")',
        "  return [viaBarrel, members.used, loaded, { passed }]",
        "}",
      ].join("\n"),
      "src/barrel.ts": 'export { viaBarrel } from "./origin.js"',
      "src/origin.ts": [
        "export const viaBarrel = 1",
        "export const testOnly = 2",
        "export const localOnly = 3",
        "export const dead = 4",
        "export type DeadType = string",
        "export const localByShorthand = 5",
        "console.log(localOnly, { localByShorthand })",
      ].join("\n"),
      "src/members.ts": "export const used = 1\nexport const unaccessed = 2",
      "src/passed.ts": "export const passedWhole = 1",
      "src/lazy.ts": "export const loaded = 1\nexport const notLoaded = 2",
      "src/whole.ts": "export const first = 1\nexport const second = 2",
      "src/for-experiment.ts": "export const forExperiment = 1",
      "src/path-loaded.ts": "export const viaPath = 1",
      "tests/origin.test.ts": [
        'import { testOnly } from "../src/origin.js"',
        'import { sdkTestOnly } from "../src/sdk.js"',
        'import * as whole from "../src/whole.js"',
        'const entry = new URL("../src/path-loaded.ts", import.meta.url)',
        "console.log(testOnly, sdkTestOnly, whole, entry)",
      ].join("\n"),
      // Git ignores this file, so its import of `dead` is not a use.
      "tests/generated/uses-dead.test.ts": 'import { dead } from "../../src/origin.js"\nvoid dead',
      "experiments/run.mjs":
        'import { forExperiment } from "../src/for-experiment.js"\nconsole.log(forExperiment)',
    })
    git(root, "init", "-q")
    const files = listRepositoryFiles(root)

    const rows = classifyExports(createRepositoryProgram(root, files), {
      root,
      files,
      publicEntry: "src/index.ts",
      entries: ["src/index.ts"],
    })

    expect(files.has("tests/generated/uses-dead.test.ts")).toBe(false)
    expect(
      rows.map(({ path, line, name, category }) => `${path}:${line} ${name} ${category}`),
    ).toEqual([
      "src/app.ts:4 app unimported_public_sdk",
      "src/for-experiment.ts:1 forExperiment unimported_experiments_only",
      "src/lazy.ts:1 loaded imported_by_src",
      "src/lazy.ts:2 notLoaded unused_dead",
      "src/members.ts:1 used imported_by_src",
      "src/members.ts:2 unaccessed unused_dead",
      "src/origin.ts:1 viaBarrel imported_by_src",
      "src/origin.ts:2 testOnly imported_by_tests_only",
      "src/origin.ts:3 localOnly unused_export_local_use",
      "src/origin.ts:4 dead unused_dead",
      "src/origin.ts:5 DeadType unused_dead",
      "src/origin.ts:6 localByShorthand unused_export_local_use",
      "src/passed.ts:1 passedWhole imported_by_src",
      "src/path-loaded.ts:1 viaPath unimported_path_loaded_module",
      "src/sdk.ts:1 sdk unimported_public_sdk",
      "src/sdk.ts:2 sdkTestOnly imported_by_tests_only",
      "src/whole.ts:1 first imported_by_tests_only",
      "src/whole.ts:2 second imported_by_tests_only",
    ])
    expect(rows.filter(({ type_only }) => type_only).map(({ name }) => name)).toEqual(["DeadType"])
    // A public export that only tests import is still counted apart from the other test-only ones.
    expect(rows.filter(({ public_sdk }) => public_sdk).map(({ name }) => name)).toEqual([
      "app",
      "sdk",
      "sdkTestOnly",
    ])
  })

  test("keeps declaration files and separates external re-exports from local symbols", async () => {
    const root = await fixtureTree({
      "package.json": JSON.stringify({
        name: "sample-pkg",
        exports: { "./origin": "./src/origin.ts" },
        imports: {
          "#local": "./src/subpath.ts",
          "#external": "fake-dep",
        },
      }),
      "node_modules/fake-dep/package.json": JSON.stringify({
        name: "fake-dep",
        types: "./index.d.ts",
      }),
      "node_modules/fake-dep/index.d.ts": "export declare const dead: number\n",
      "src/origin.ts": "export const used = 1\nexport const dead = 2\n",
      "src/subpath.ts": "export const viaSubpath = 1\nexport const schemaConst = 'goppi.sub.v1'\n",
      "src/consumer.ts": [
        '/// <reference types="node" />',
        'import { readFileSync } from "node:fs"',
        'import { dead } from "fake-dep"',
        'import { dead as extSubpath } from "#external"',
        'import { viaSubpath, schemaConst } from "#local"',
        'import { used } from "sample-pkg/origin"',
        'import { missing } from "./does-not-exist.js"',
        'export { readFileSync } from "node:fs"',
        'export { dead as reexportedDead } from "fake-dep"',
        "export function result() { return { schema: schemaConst, refs: [readFileSync, dead, extSubpath, viaSubpath, used, missing] } }",
      ].join("\n"),
    })
    const files = new Map<string, "src">([
      ["src/origin.ts", "src"],
      ["src/subpath.ts", "src"],
      ["src/consumer.ts", "src"],
    ])
    const program = createRepositoryProgram(root, files)
    expect(program.getSourceFile(join(root, "node_modules/fake-dep/index.d.ts"))).toBeDefined()
    expect(program.getGlobalDiagnostics()).toEqual([])

    const rows = classifyExports(program, {
      root,
      files,
      publicEntry: "src/consumer.ts",
      entries: ["src/consumer.ts"],
    })
    expect(rows.map(({ path, name, category }) => `${path} ${name} ${category}`)).toEqual([
      "src/consumer.ts result unimported_public_sdk",
      "src/origin.ts used imported_by_src",
      "src/origin.ts dead unused_dead",
      "src/subpath.ts viaSubpath imported_by_src",
      "src/subpath.ts schemaConst imported_by_src",
    ])

    // Also works when root is a subdirectory (`--source-root`) whose package.json lives in parent.
    const subProgram = createRepositoryProgram(
      join(root, "src"),
      new Map([
        ["origin.ts", "src"],
        ["subpath.ts", "src"],
        ["consumer.ts", "src"],
      ]),
    )
    const schemas = classifySchemaVersions(
      subProgram,
      new Map([
        [join(root, "src/subpath.ts"), "subpath.ts"],
        [join(root, "src/consumer.ts"), "consumer.ts"],
      ]),
    )
    expect(schemas).toEqual([
      {
        family: "sub",
        version: 1,
        status: "current_written",
        written_at: ["consumer.ts:10"],
      },
    ])
  })

  test("keeps JavaScript JSDoc types and missing-module diagnostics", async () => {
    const root = await fixtureTree({
      "scripts/input.js": "/** @type {string} */\nexport const input = JSON.parse('1')",
      "src/consumer.ts": [
        'import { input } from "../scripts/input.js"',
        'import { absent } from "./missing.js"',
        "export const value: number = input",
      ].join("\n"),
    })
    const program = createRepositoryProgram(
      root,
      new Map([
        ["scripts/input.js", "scripts"],
        ["src/consumer.ts", "src"],
      ]),
    )
    const consumer = program.getSourceFile(join(root, "src/consumer.ts"))
    expect(consumer).toBeDefined()
    expect(program.getSemanticDiagnostics(consumer).map(({ code }) => code)).toEqual([2307, 2322])
  })
})

describe("architecture metrics: schema versions", () => {
  test("a returned version is written, a compared one is only read, shorthand included", async () => {
    const root = await fixtureTree({
      "src/sample.ts": [
        "const schema = 'goppi.sample.v2'",
        "export function writeOld() { return 'goppi.sample.v1' }",
        "export function writeCurrent() { return { schema } }",
        "export function isOld(value: string) { return value === 'goppi.compared.v1' }",
        "export function writeCompared() { return 'goppi.compared.v2' }",
      ].join("\n"),
    })
    const program = createRepositoryProgram(root, new Map([["src/sample.ts", "src"]]))

    const versions = classifySchemaVersions(
      program,
      new Map([[join(root, "src/sample.ts"), "sample.ts"]]),
    )

    expect(versions).toEqual([
      { family: "compared", version: 1, status: "read_only", written_at: [] },
      { family: "compared", version: 2, status: "current_written", written_at: ["sample.ts:5"] },
      { family: "sample", version: 1, status: "older_still_written", written_at: ["sample.ts:2"] },
      { family: "sample", version: 2, status: "current_written", written_at: ["sample.ts:3"] },
    ])
  })
})

describe("architecture metrics: definitions", () => {
  test("hold on a tree they name, and name each definition a renamed copy breaks", async () => {
    const tree = await definedTree()
    type Inputs = Parameters<typeof architectureMetricDefinitionDrift>
    const drift = (
      copy: Partial<
        Readonly<{ graph: Inputs[0]; placement: Inputs[1]; policy: Inputs[2]; inputs: Inputs[3] }>
      > = {},
    ) =>
      architectureMetricDefinitionDrift(
        copy.graph ?? tree.graph,
        copy.placement ?? tree.placement,
        copy.policy ?? tree.policy,
        copy.inputs ?? tree.inputs,
      )
    const moved = (from: string, to: string) => ({
      ...tree.graph,
      modules: tree.graph.modules.map((path) => (path === from ? to : path)),
    })
    const definitionsOf = (graph: Inputs[0]) => drift({ graph }).map(({ definition }) => definition)

    expect(drift()).toEqual([])
    // A function of the same name in another file is not the designated one.
    expect(tree.inputs.functions.filter(({ name }) => name === "runTaskCli")).toHaveLength(2)

    expect(drift(moduleRenamed(tree, "application/assembly"))).toEqual([
      {
        definition: "orchestration_module",
        expected: "application/orchestration of kind assembly in the target-module policy",
        actual: "no such module",
      },
    ])
    const asFeature = parseTargetModulePolicy({
      schema: "goppi.target_module_policy.v2",
      modules: { "application/orchestration": { kind: "feature" } },
    })
    expect(drift({ policy: asFeature })[0]?.actual).toBe("kind feature")
    expect(
      drift({ placement: reportSourcePlacement(tree.graph.modules, placementTable([])) }),
    ).toEqual([
      {
        definition: "orchestration_module",
        expected: "files placed in application/orchestration",
        actual: "no placed file",
      },
    ])

    const renamedFunction = tree.inputs.functions.map((row) =>
      row.path === "cli/task.ts" ? { ...row, name: "runTaskCommand" } : row,
    )
    const repeatedFunction = [
      ...tree.inputs.functions,
      { path: "cli/task.ts", line: 9, name: "runTaskCli", lines: 1, complexity: 1 },
    ]
    for (const [functions, count] of [
      [renamedFunction, 0],
      [repeatedFunction, 2],
    ] as const)
      expect(drift({ inputs: { ...tree.inputs, functions } })).toEqual([
        {
          definition: "designated_functions",
          expected: "one function cli/task.ts#runTaskCli",
          actual: `${count} functions`,
        },
      ])

    expect(definitionsOf(moved("commands/help.ts", "commands/help-text.ts"))).toEqual(["hub_files"])
    expect(
      definitionsOf(moved("runtime/docker-executor.ts", "runtimes/docker-executor.ts")),
    ).toEqual(["line_share_folders"])
    const entries = (list: readonly string[]) => ({
      inputs: { ...tree.inputs, repository: { entries: list } },
    })
    expect(drift(entries([]))).toEqual([
      {
        definition: "build_entries",
        expected: "src entries in package.json scripts.build",
        actual: "no entry",
      },
      {
        definition: "public_entry",
        expected: "index.ts among the build entries",
        actual: "no entry",
      },
    ])
    expect(drift(entries(["cli/task.ts", "main.ts"]))).toEqual([
      { definition: "build_entries", expected: "source file main.ts", actual: "no such file" },
      {
        definition: "public_entry",
        expected: "index.ts among the build entries",
        actual: "cli/task.ts, main.ts",
      },
    ])
    // A tree measured without its repository has no history or build to name.
    expect(
      drift({
        graph: moved("commands/help.ts", "commands/help-text.ts"),
        inputs: { ...tree.inputs, repository: null },
      }),
    ).toEqual([])
  })

  test("keep a moved hub file in its series", async () => {
    const tree = await definedTree()
    expect(definitions.hub_renames).toContainEqual({
      from: "application/command-service.ts",
      to: "application/orchestration/command-service.ts",
      since: "f450656be29f4732d4e47fa8a176f5c8a8ad3cd8",
    })
    const withRename = (from: string, to: string) =>
      architectureMetricDefinitionDrift(tree.graph, tree.placement, tree.policy, tree.inputs, {
        ...definitions,
        hub_renames: [{ from, to, since: "0".repeat(40) }],
      })

    expect(withRename("commands/old-help.ts", "commands/help.ts")).toEqual([])
    expect(withRename("commands/old-help.ts", "commands/gone.ts")).toEqual([
      {
        definition: "hub_renames",
        expected: "commands/gone.ts, where commands/old-help.ts moved, in hub_files",
        actual: "not a hub file",
      },
    ])
    expect(withRename("cli/task.ts", "commands/help.ts")).toEqual([
      {
        definition: "hub_renames",
        expected: "cli/task.ts gone from the tree",
        actual: "a source file again",
      },
    ])
  })

  test("points each hub rename at the commit that moved the named source path", (context) => {
    // The renames name commits of the development history, which starts at its import commit. A
    // repository that starts from a history-free snapshot, as the public one does, has neither,
    // and neither has a copy outside any Git repository.
    if (!hasCommit(process.cwd(), DEVELOPMENT_IMPORT_COMMIT))
      return context.skip("this repository does not hold the development history")
    if (git(process.cwd(), "rev-parse", "--is-shallow-repository").trim() === "true")
      return context.skip("a shallow clone cannot read the rename commits")
    for (const rename of definitions.hub_renames) {
      const rows = git(
        process.cwd(),
        "diff-tree",
        "-r",
        "--format=",
        "--name-status",
        "--find-renames",
        rename.since,
        "--",
        `src/${rename.from}`,
        `src/${rename.to}`,
      )
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((row) => row.split("\t"))

      expect(rows).toEqual([
        [expect.stringMatching(/^R\d+$/u), `src/${rename.from}`, `src/${rename.to}`],
      ])
    }
  })
})

describe("architecture metrics: git history", () => {
  test("drops root commits, follows renames and counts both sides of a move", async () => {
    const repository = await fixtureRepository({
      "src/a.ts": "export const a = 1",
      "src/b/x.ts": "export const x = 'first'",
    })
    await repository.change({ "src/b/x.ts": "export const x = 'second'" }, "change b")
    await mkdir(join(repository.root, "src/c"))
    git(repository.root, "mv", "src/b/x.ts", "src/c/x.ts")
    await repository.change({}, "move x from b to c")
    await repository.change(
      {
        "src/a.ts": "export const a = 2",
        "src/c/x.ts": "export const x = 'third'",
        "src/d/y.ts": "export const y = 1",
      },
      "change a and c, add d",
    )

    const history = measureHistory(repository.root, { files: ["c/x.ts"], windowSize: 2 })

    expect(history?.root_commits).toHaveLength(1)
    expect(history?.file_commits).toEqual(new Map([["c/x.ts", 3]]))
    // The move touches b and c, the last change root:a, c and d: [2, 3] at the lower quantiles.
    expect(history?.change_window).toMatchObject({
      changes: 2,
      modules_per_change_median: 2,
      modules_per_change_p90: 2,
      changes_with_3_or_more_modules: 1,
    })
  })

  test("W0 counts src files only, as integer sums beside the rounded means", async () => {
    const repository = await fixtureRepository({
      "src/a.ts": "export const a = 1",
      "src/commands/help.ts": "export const help = 1",
      "tests/a.test.ts": "test.todo('a')",
      "docs/a.md": "# a",
    })
    await repository.change(
      {
        "src/commands/help.ts": "export const help = 2",
        "src/a.ts": "export const a = 2",
        "tests/a.test.ts": "test.todo('b')",
        "docs/a.md": "# b",
      },
      "change the hub with a test and a document",
    )
    await repository.change({ "tests/a.test.ts": "test.todo('c')" }, "change a test only")
    await repository.change({ "src/a.ts": "export const a = 3" }, "change a")
    await repository.change(
      { "src/a.ts": "export const a = 4", "src/b/x.ts": "export const x = 1" },
      "change a, add b",
    )

    expect(measureHistory(repository.root, { files: [], windowSize: 25 })?.hub_changes).toEqual({
      source_commits: 3,
      hub_commits: 1,
      hub_commit_source_files: 2,
      other_commits: 2,
      other_commit_source_files: 3,
      hub_commit_source_files_mean: 2,
      other_commit_source_files_mean: 1.5,
    })
  })

  test("a shallow clone reports no history instead of a short one", async () => {
    // One fast-import stream writes 31 commits, one more than a depth-30 clone holds.
    const root = await temporaryDirectory()
    git(root, "init", "-q")
    const stream = Array.from({ length: 31 }, (_, index) => {
      const contents = `export const a = ${index}\n`
      return [
        "commit refs/heads/fixture",
        `committer Architecture Metrics Test <test@example.invalid> ${1_700_000_000 + index} +0000`,
        `data ${`change ${index}`.length}`,
        `change ${index}`,
        "M 100644 inline src/a.ts",
        `data ${contents.length}`,
        contents,
      ].join("\n")
    })
    execFileSync("git", ["-C", root, "fast-import", "--quiet"], { input: stream.join("\n") })
    git(root, "reset", "-q", "--hard", "fixture")
    const clone = async (depth: number) => {
      const target = await temporaryDirectory()
      git(target, "clone", "-q", `--depth=${depth}`, `file://${root}`, "clone")
      return join(target, "clone")
    }

    expect(readGitHead(root, ["src"])).toMatchObject({ worktree_clean: true, shallow: false })
    expect(measureHistory(root, { files: ["a.ts"], windowSize: 25 })?.file_commits).toEqual(
      new Map([["a.ts", 30]]),
    )
    for (const depth of [1, 30]) {
      const shallow = await clone(depth)
      expect(readGitHead(shallow, ["src"])).toMatchObject({ worktree_clean: true, shallow: true })
      expect(measureHistory(shallow, { files: ["a.ts"], windowSize: 25 })).toBeNull()
    }
  })
})

describe("architecture metrics: friction keys", () => {
  test("measure the range's own change to src files", async () => {
    const repository = await fixtureRepository({
      "src/commands/help.ts": "export const help = 'first'",
      "src/old/b.ts": "export const b = 'removed later'",
      "src/p/c.ts": "export const c = 'moved later, unchanged'",
      "tests/a.test.ts": "test.todo('a')",
      "docs/a.md": "# a",
    })
    await rm(join(repository.root, "src/old/b.ts"))
    await mkdir(join(repository.root, "src/q"))
    git(repository.root, "mv", "src/p/c.ts", "src/q/c.ts")
    await repository.change(
      {
        "src/commands/help.ts": "export const help = 'second'",
        "src/new/a.ts": "export const added = 'new'",
        "tests/a.test.ts": "test.todo('b')",
        "docs/a.md": "# b",
      },
      "add, change, delete and move src files",
    )

    // The move counts once as a file and in both of its folder modules.
    expect(measureFriction(repository.root, "HEAD~1..HEAD")).toEqual({
      source_files_changed: 4,
      product_modules_changed: 5,
      hub_files_changed: 1,
    })
  })
})

describe("architecture metrics: command options", () => {
  test.each([
    [[], { mode: "json" }],
    [["--", "--markdown"], { mode: "markdown" }],
    [["--source-root", "/tmp/src"], { mode: "json", sourceRoot: "/tmp/src" }],
    [["--friction", "a552752..HEAD"], { mode: "friction", range: "a552752..HEAD" }],
  ])("%j", (argv, options) => {
    expect(parseMetricsOptions(argv)).toEqual(options)
  })

  test.each([
    [["--", "--", "--markdown"]],
    [["--bogus"]],
    [["--source-root", "src"]],
    [["--friction", "HEAD"]],
    [["--friction", "a..b", "--markdown"]],
  ])("%j is a usage error", (argv) => {
    expect(parseMetricsOptions(argv)).toEqual({ usageError: expect.any(String) })
  })
})

function parse(source: string): ts.SourceFile {
  return ts.createSourceFile("fixture.ts", source, ts.ScriptTarget.ESNext, true)
}

function placementTable(rules: readonly (readonly [directory: string, module: string])[]) {
  return {
    schema: "goppi.source_placement.v1",
    basis_commit: "0".repeat(40),
    source_root: "src",
    rules: rules.map(([directory, module]) => ({
      id: `dir-${directory.replaceAll("/", "-")}`,
      module,
      role: "domain",
      directories: [directory],
    })),
  }
}

/** A tree that every definition names, with a same-named decoy of a designated function. */
async function definedTree() {
  const files: Record<string, string> = {
    "index.ts": 'export { runTaskCli } from "./cli/task.js"',
    "application/command-presentation.ts": "export function renderApplicationCommand() {}",
    "application/orchestration/command-service.ts": "export const service = 1",
    "application/local-command.ts": "export const local = 1",
    "application/live-execution/command.ts": "export const command = 1",
    "application/live-execution/cycle.ts": "export async function runLocalCycle() {}",
    "application/baseline-discovery/service.ts":
      "export async function executeBaselineDiscovery() {}",
    "application/baseline-discovery/verifier-control-service.ts":
      "export async function reconcileBaselineActivity() {}",
    "application/orchestration/run.ts": "export const orchestrate = 1",
    "cli/task.ts": "export async function runTaskCli() {}",
    "cli/other.ts": "export function other() { function runTaskCli() {} return runTaskCli }",
    "commands/help.ts": "export const help = 1",
    "runtime/docker-executor.ts":
      "async function executeReserved() {}\nexport const run = executeReserved",
  }
  const graph = await buildModuleGraph(await fixtureTree(files))
  return {
    graph,
    placement: orchestrationPlacement(graph, "application/orchestration"),
    policy: parseTargetModulePolicy({
      schema: "goppi.target_module_policy.v2",
      modules: { "application/orchestration": { kind: "assembly" } },
    }),
    inputs: {
      functions: graph.modules.flatMap((path) => measureFunctions(parse(files[path] ?? ""), path)),
      repository: { entries: ["index.ts"] },
    },
  }
}

function orchestrationPlacement(graph: Readonly<{ modules: readonly string[] }>, module: string) {
  return reportSourcePlacement(
    graph.modules,
    placementTable([["application/orchestration", module]]),
  )
}

function moduleRenamed(tree: Awaited<ReturnType<typeof definedTree>>, module: string) {
  return {
    placement: orchestrationPlacement(tree.graph, module),
    policy: parseTargetModulePolicy({
      schema: "goppi.target_module_policy.v2",
      modules: { [module]: { kind: "assembly" } },
    }),
  }
}

async function fixtureRepository(files: Readonly<Record<string, string>>) {
  const root = await fixtureTree(files)
  git(root, "init", "-q")
  git(root, "config", "user.name", "Architecture Metrics Test")
  git(root, "config", "user.email", "architecture-metrics@example.invalid")
  git(root, "config", "commit.gpgsign", "false")
  git(root, "add", "-A")
  git(root, "commit", "-qm", "import the tree")
  return {
    root,
    async change(changed: Readonly<Record<string, string>>, message: string) {
      await writeFiles(root, changed)
      git(root, "add", "-A")
      git(root, "commit", "-qm", message)
    },
  }
}

async function fixtureTree(files: Readonly<Record<string, string>>): Promise<string> {
  const root = await temporaryDirectory()
  await writeFiles(root, files)
  return root
}

async function writeFiles(root: string, files: Readonly<Record<string, string>>): Promise<void> {
  await Promise.all(
    Object.entries(files).map(async ([path, contents]) => {
      await mkdir(dirname(join(root, path)), { recursive: true })
      await writeFile(join(root, path), `${contents}\n`, "utf8")
    }),
  )
}

async function temporaryDirectory(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "goppi-architecture-metrics-"))
  temporaryRoots.push(root)
  return root
}

function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" })
}

/** The development history's root commit, which imported the tree at once. */
const DEVELOPMENT_IMPORT_COMMIT = "d8c8d430844a2317dc494f7edd6a72e8330875ac"

function hasCommit(root: string, commit: string): boolean {
  try {
    execFileSync("git", ["-C", root, "cat-file", "-e", `${commit}^{commit}`], { stdio: "ignore" })
    return true
  } catch {
    return false
  }
}
