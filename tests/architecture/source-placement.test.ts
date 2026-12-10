import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { promisify } from "node:util"

import { afterEach, describe, expect, test } from "vitest"

import { buildModuleGraph } from "./semantic-graph.js"
import { reportSourcePlacement } from "./source-placement.js"

const execFileAsync = promisify(execFile)
const basisCommit = "0123456789abcdef0123456789abcdef01234567"
const fixtureDirectories: string[] = []

afterEach(async () => {
  await Promise.all(
    fixtureDirectories.splice(0).map((directory) => rm(directory, { recursive: true })),
  )
})

describe("source placement report", () => {
  test("reports an isolated source file from the semantic inventory as unmapped", async () => {
    const root = await createFixture({ "unowned.ts": "export const isolated = true" })
    const graph = await buildModuleGraph(root)

    expect(graph.modules).toEqual(["unowned.ts"])
    expect(reportSourcePlacement(graph.modules, placementTable([]))).toMatchObject({
      inventory: "semantic_graph.modules",
      source_files: 1,
      mapped_files: 0,
      assignments: [],
      unmapped_files: ["unowned.ts"],
      missing_registered_files: [],
    })
  })

  test("assigns an exact registered file to its declared owner", () => {
    const report = reportSourcePlacement(
      ["application/live-execution/run-view.ts"],
      placementTable([
        exactRule("query-view", "query", "query", ["application/live-execution/run-view.ts"]),
      ]),
    )

    expect(report).toEqual({
      schema: "goppi.source_placement_report.v1",
      mode: "report_only",
      basis_commit: basisCommit,
      inventory: "semantic_graph.modules",
      source_root: "src",
      source_files: 1,
      mapped_files: 1,
      assignments: [
        {
          path: "application/live-execution/run-view.ts",
          rule: "query-view",
          module: "query",
          role: "query",
        },
      ],
      unmapped_files: [],
      missing_registered_files: [],
    })
  })

  test("does not default an unknown file beside files owned by different modules", () => {
    const report = reportSourcePlacement(
      ["shared/a.ts", "shared/new-file.ts", "shared/z.ts"],
      placementTable([
        exactRule("owner-a", "alpha", "execution", ["shared/a.ts"]),
        exactRule("owner-z", "omega", "storage", ["shared/z.ts"]),
      ]),
    )

    expect(report.assignments.map((assignment) => assignment.path)).toEqual([
      "shared/a.ts",
      "shared/z.ts",
    ])
    expect(report.unmapped_files).toEqual(["shared/new-file.ts"])
  })

  test("a directory rule covers only files whose immediate parent is registered", () => {
    const report = reportSourcePlacement(
      ["application/feature/direct.ts", "application/feature/new/nested.ts"],
      placementTable([directoryRule("feature", "feature", "execution", ["application/feature"])]),
    )

    expect(report.assignments).toEqual([
      {
        path: "application/feature/direct.ts",
        rule: "feature",
        module: "feature",
        role: "execution",
      },
    ])
    expect(report.unmapped_files).toEqual(["application/feature/new/nested.ts"])
  })

  test("an exact file rule overrides a matching directory rule", () => {
    const report = reportSourcePlacement(
      ["application/live-execution/run-view.ts"],
      placementTable([
        directoryRule("live-execution", "execution", "execution", ["application/live-execution"]),
        exactRule("run-view", "query", "query", ["application/live-execution/run-view.ts"]),
      ]),
    )

    expect(report.assignments).toEqual([
      {
        path: "application/live-execution/run-view.ts",
        rule: "run-view",
        module: "query",
        role: "query",
      },
    ])
  })

  test.each([
    {
      name: "rule id",
      rules: [
        exactRule("duplicate", "alpha", "execution", ["alpha.ts"]),
        exactRule("duplicate", "beta", "storage", ["beta.ts"]),
      ],
    },
    {
      name: "exact path",
      rules: [
        exactRule("alpha", "alpha", "execution", ["shared.ts"]),
        exactRule("beta", "beta", "storage", ["shared.ts"]),
      ],
    },
    {
      name: "directory",
      rules: [
        directoryRule("alpha", "alpha", "execution", ["application/shared"]),
        directoryRule("beta", "beta", "storage", ["application/shared"]),
      ],
    },
  ])("rejects a table with a duplicate $name", ({ rules }) => {
    expect(() => reportSourcePlacement([], placementTable(rules))).toThrow()
  })

  test.each([
    ["parent traversal", exactRule("unsafe", "query", "query", ["../outside.ts"])],
    ["absolute file", exactRule("unsafe", "query", "query", ["/tmp/outside.ts"])],
    ["parent directory traversal", directoryRule("unsafe", "query", "query", ["../src"])],
    ["absolute directory", directoryRule("unsafe", "query", "query", ["/tmp/src"])],
  ])("rejects an unsafe %s entry", (_name, rule) => {
    expect(() => reportSourcePlacement([], placementTable([rule]))).toThrow()
  })

  test.each([
    "invalid.mtsx",
    "invalid.ctsx",
    "declaration.d.ts",
    "declaration.d.mts",
    "declaration.d.cts",
  ])("rejects a registered file outside the semantic graph inventory: %s", (path) => {
    expect(() =>
      reportSourcePlacement(
        [],
        placementTable([exactRule("invalid-source", "query", "query", [path])]),
      ),
    ).toThrow()
  })

  test("accepts every non-declaration TypeScript suffix in the semantic graph inventory", () => {
    const modules = ["module.cts", "module.mts", "view.tsx"]

    const report = reportSourcePlacement(
      modules,
      placementTable([exactRule("supported-sources", "query", "query", modules)]),
    )

    expect(report.assignments.map((assignment) => assignment.path)).toEqual(modules)
    expect(report.unmapped_files).toEqual([])
  })

  test("sorts every path-bearing report field independently of input and rule order", () => {
    const table = placementTable([
      exactRule("z-rule", "zeta", "storage", ["z.ts", "deleted-z.ts"]),
      exactRule("a-rule", "alpha", "query", ["a.ts", "deleted-a.ts"]),
    ])

    const first = reportSourcePlacement(["unmapped-z.ts", "z.ts", "unmapped-a.ts", "a.ts"], table)
    const second = reportSourcePlacement(
      ["a.ts", "unmapped-a.ts", "z.ts", "unmapped-z.ts"],
      placementTable([...table.rules].reverse()),
    )

    expect(first).toEqual(second)
    expect(first.assignments.map((assignment) => assignment.path)).toEqual(["a.ts", "z.ts"])
    expect(first.unmapped_files).toEqual(["unmapped-a.ts", "unmapped-z.ts"])
    expect(first.missing_registered_files).toEqual(["deleted-a.ts", "deleted-z.ts"])
  })

  test("reports a deleted exact registration without treating a directory as missing", () => {
    const report = reportSourcePlacement(
      ["application/feature/present.ts"],
      placementTable([
        directoryRule("feature", "feature", "execution", ["application/feature"]),
        exactRule("removed-query", "query", "query", ["application/query/removed.ts"]),
      ]),
    )

    expect(report.missing_registered_files).toEqual(["application/query/removed.ts"])
  })

  test("the repository table reports mixed-owner files without enforcing live completeness", async () => {
    const table = JSON.parse(
      await readFile(new URL("./source-placement.json", import.meta.url), "utf8"),
    ) as unknown
    const queryFiles = [
      "application/live-execution/run-view.ts",
      "application/live-execution/local-evidence-source.ts",
      "application/live-execution/local-evidence-scope-presentation.ts",
    ]
    const newFiles = [
      "application/local-aa/new-unknown.ts",
      "application/observations/new-unknown.ts",
    ]

    const report = reportSourcePlacement([...queryFiles, ...newFiles], table)

    expect(report.unmapped_files).toEqual(newFiles)
    expect(report.assignments).toEqual(
      expect.arrayContaining(
        queryFiles.map((path) => ({
          path,
          rule: "file-live-query",
          module: "application/run-views",
          role: "query",
        })),
      ),
    )
  })
})

describe("architecture metrics source placement integration", () => {
  test("exits successfully while reporting an unmapped file in report-only mode", async () => {
    const sourceRoot = await createFixture({ "new-unowned.ts": "export const value = 1" })

    const result = await execFileAsync(
      "pnpm",
      ["exec", "tsx", "scripts/architecture-metrics.ts", "--source-root", sourceRoot],
      { cwd: process.cwd(), encoding: "utf8" },
    )
    const output = JSON.parse(result.stdout) as {
      source_placement: {
        mode: string
        unmapped_files: string[]
      }
      target_module_graph: {
        analysis_status: string
        runtime_module_sccs: string[][] | null
      }
    }

    expect(result.stderr).toBe("")
    expect(output.source_placement).toMatchObject({
      mode: "report_only",
      unmapped_files: ["new-unowned.ts"],
    })
    expect(output.target_module_graph).toMatchObject({
      analysis_status: "incomplete_mapping",
      runtime_module_sccs: null,
    })
  })
})

type Rule = ReturnType<typeof exactRule> | ReturnType<typeof directoryRule>

function placementTable(rules: readonly Rule[]) {
  return {
    schema: "goppi.source_placement.v1",
    basis_commit: basisCommit,
    source_root: "src",
    rules,
  } as const
}

function exactRule(id: string, module: string, role: string, files: readonly string[]) {
  return { id, module, role, files } as const
}

function directoryRule(id: string, module: string, role: string, directories: readonly string[]) {
  return { id, module, role, directories } as const
}

async function createFixture(files: Readonly<Record<string, string>>): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "goppi-source-placement-"))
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
