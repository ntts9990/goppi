import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import {
  createPilotBoundaryFixture,
  ratchetLedgerText,
  removeFixture,
} from "./module-boundaries-helpers.js"
import type { RatchetCount, RatchetVerdicts } from "./ratchet-ledger.js"
import { buildModuleGraph } from "./semantic-graph.js"
import type { ModuleGraph } from "./semantic-types.js"
import { checkSourceReachability } from "./source-reachability.js"

type Entry = readonly [path: string, rule: string, count: number, until: string, reason: string]

// From index.ts only used.ts is reachable; every other src file has one verdict of each form, and
// two files share one verified reason. The tool script reaches shape.ts through type-only imports
// alone, from scripts and from src.
const files = {
  "src/index.ts": 'import { used } from "./used.js"\nexport const main = used',
  "src/used.ts": "export const used = 1",
  "src/link.ts": "export const link = 1",
  "src/program.ts":
    "export const PROGRAM_SOURCE = 'process.exit(0)'\nexport type ProgramOptions = { code: string }",
  "src/shape.ts": "export type Shape = number",
  "src/tool.ts": [
    'import { helper } from "./tool-helper.js"',
    'import type { Shape } from "./shape.js"',
    "export const tool: Shape = helper",
  ].join("\n"),
  "src/tool-helper.ts": "export const helper = 1",
  "src/wip.ts": "export const wip = 1",
  "scripts/run-tool.ts": 'import { shared } from "./shared.js"\nconsole.log(shared)',
  "scripts/shared.ts": [
    'import type { Shape } from "../src/shape.js"',
    'import { tool } from "../src/tool.js"',
    "export const shared: Shape = tool",
  ].join("\n"),
}
const rule = "unreachable_from_build"
const entries: readonly Entry[] = [
  ["link.ts", rule, 1, "CN-9", "missing_link"],
  ["program.ts", rule, 1, "design", "out_of_graph_program:docker/program.Dockerfile"],
  ["shape.ts", rule, 1, "E9", "in_progress"],
  ["tool-helper.ts", rule, 1, "design", "package_script:tool"],
  ["tool.ts", rule, 1, "design", "package_script:tool"],
  ["wip.ts", rule, 1, "E9", "in_progress"],
]
const packageScripts = {
  build: "tsdown src/index.ts --format esm",
  tool: "tsx scripts/run-tool.ts",
  lint: "node scripts/lint.mjs",
}
const programs: Readonly<Record<string, string>> = {
  "docker/program.Dockerfile": "RUN node -e PROGRAM_SOURCE",
}
const holds: RatchetVerdicts = { new: [], stale: [], hard: [], invalid: [] }

let directory = ""
let graph: ModuleGraph
let scripts: ModuleGraph

beforeAll(async () => {
  directory = (await createPilotBoundaryFixture(files)).directory
  graph = await buildModuleGraph(join(directory, "src"))
  scripts = await buildModuleGraph(join(directory, "scripts"))
})

afterAll(async () => {
  await removeFixture(directory)
})

type Change = Partial<
  Readonly<{
    graph: ModuleGraph
    entries: readonly unknown[]
    text: string
    packageScripts: Readonly<Record<string, string>>
    programs: Readonly<Record<string, string>>
  }>
>

function check(change: Change = {}): RatchetVerdicts {
  const texts = change.programs ?? programs
  const ledger = ratchetLedgerText("source_reachability", change.entries ?? entries)
  return checkSourceReachability(change.text ?? ledger, {
    graph: change.graph ?? graph,
    entries: ["index.ts"],
    scripts,
    packageScripts: new Map(Object.entries(change.packageScripts ?? packageScripts)),
    readRepositoryFile: (path) => texts[path],
  })
}

function withEntry(entry: Entry): readonly Entry[] {
  return entries.map((current) => (current[0] === entry[0] ? entry : current))
}

function withFile(path: string): ModuleGraph {
  return { ...graph, modules: [...graph.modules, path].sort() }
}

function withoutFile(path: string): ModuleGraph {
  return { ...graph, modules: graph.modules.filter((module) => module !== path) }
}

function invalid(...problems: readonly string[]): RatchetVerdicts {
  return {
    ...holds,
    invalid: problems.map((problem) => ({ ledger: "source_reachability", problem })),
  }
}

function count(subject: string, listed: number, found: number): RatchetCount {
  return { ledger: "source_reachability", subject, rule, listed, found }
}

describe("source reachability ledger", () => {
  it("holds when every unreachable file has a verified verdict", () => {
    expect(check()).toEqual(holds)
  })

  it("requires a verdict for a new unreachable file", () => {
    expect(check({ graph: withFile("orphan.ts") })).toEqual({
      ...holds,
      new: [count("orphan.ts", 0, 1)],
    })
  })

  it("fails an entry whose file is deleted or that a build entry now reaches", () => {
    expect(check({ graph: withoutFile("link.ts") })).toEqual({
      ...holds,
      stale: [count("link.ts", 1, 0)],
    })
    const connected = {
      ...graph,
      edges: [
        ...graph.edges,
        {
          source: "index.ts",
          target: "wip.ts",
          specifier: "./wip.js",
          kind: "import" as const,
          typeOnly: false,
        },
      ],
    }
    expect(check({ graph: connected })).toEqual({
      ...holds,
      stale: [count("wip.ts", 1, 0)],
    })
  })

  it("refuses the delete verdict, which ended with C0.4", () => {
    const added = [...entries, ["zombie.ts", rule, 1, "C0.4-b2", "dead_subsystem"]]
    expect(check({ graph: withFile("zombie.ts"), entries: added })).toEqual(
      invalid(
        "zombie.ts: an entry until a slice takes in_progress or missing_link, not dead_subsystem",
      ),
    )
  })

  it.each<[string, Change, string]>([
    [
      "a package script that does not exist",
      { entries: withEntry(["tool.ts", rule, 1, "design", "package_script:tools"]) },
      "tool.ts: package.json has no script tools",
    ],
    [
      "a package script that runs no scripts/*.ts file",
      { entries: withEntry(["wip.ts", rule, 1, "design", "package_script:lint"]) },
      "wip.ts: package script lint runs no scripts/*.ts file",
    ],
    [
      "a package script whose imports do not reach the file",
      { entries: withEntry(["wip.ts", rule, 1, "design", "package_script:tool"]) },
      "wip.ts: package script tool runs scripts/run-tool.ts, whose runtime imports do not reach it",
    ],
    [
      "a package script that reaches the file through type-only imports alone",
      { entries: withEntry(["shape.ts", rule, 1, "design", "package_script:tool"]) },
      "shape.ts: package script tool runs scripts/run-tool.ts, whose runtime imports do not reach it",
    ],
    [
      "an out-of-graph program that does not exist",
      { programs: {} },
      "program.ts: out_of_graph_program docker/program.Dockerfile does not exist",
    ],
    [
      "an out-of-graph program that names no export of the file",
      { programs: { "docker/program.Dockerfile": "RUN node -e SOURCE" } },
      "program.ts: docker/program.Dockerfile names no runtime export of it",
    ],
    [
      "an out-of-graph program that names a type-only export alone",
      { programs: { "docker/program.Dockerfile": "RUN node -e ProgramOptions" } },
      "program.ts: docker/program.Dockerfile names no runtime export of it",
    ],
    [
      "a program that names the file by its stem alone",
      {
        entries: withEntry(["program.ts", rule, 1, "design", "out_of_graph_program:README.md"]),
        programs: { "README.md": "Run the program from a shell." },
      },
      "program.ts: README.md names no runtime export of it",
    ],
    [
      "the ledger as the out-of-graph program",
      {
        entries: withEntry([
          "program.ts",
          rule,
          1,
          "design",
          "out_of_graph_program:tests/architecture/source-reachability.json",
        ]),
      },
      "program.ts: out_of_graph_program tests/architecture/source-reachability.json is not a repository file outside src and tests",
    ],
    [
      "the file as its own out-of-graph program",
      {
        entries: withEntry([
          "program.ts",
          rule,
          1,
          "design",
          "out_of_graph_program:src/program.ts",
        ]),
      },
      "program.ts: out_of_graph_program src/program.ts is not a repository file outside src and tests",
    ],
    [
      "an out-of-graph program in src spelled in another case",
      {
        entries: withEntry([
          "program.ts",
          rule,
          1,
          "design",
          "out_of_graph_program:SRC/program.ts",
        ]),
      },
      "program.ts: out_of_graph_program SRC/program.ts is not a repository file outside src and tests",
    ],
    [
      "an out-of-graph program outside the repository",
      {
        entries: withEntry([
          "program.ts",
          rule,
          1,
          "design",
          "out_of_graph_program:docker/../../etc/hosts",
        ]),
      },
      "program.ts: out_of_graph_program docker/../../etc/hosts is not a repository file outside src and tests",
    ],
    [
      "work in progress kept by design",
      { entries: withEntry(["wip.ts", rule, 1, "design", "in_progress"]) },
      "wip.ts: an entry until design takes package_script:<name> or out_of_graph_program:<path>, not in_progress",
    ],
    [
      "a package script that expires with a slice",
      { entries: withEntry(["tool.ts", rule, 1, "E9", "package_script:tool"]) },
      "tool.ts: an entry until a slice takes in_progress or missing_link, not package_script:tool",
    ],
    [
      "an entry that is not a tuple of five",
      { entries: [...entries.slice(0, -1), ["wip.ts", rule, 1, "E9"]] },
      'entry 5 is not a [subject, rule, count, until, reason] tuple: ["wip.ts","unreachable_from_build",1,"E9"]',
    ],
    [
      "another rule",
      { entries: withEntry(["wip.ts", "unreachable", 1, "E9", "in_progress"]) },
      "entry 5 (wip.ts unreachable): source_reachability has no rule unreachable",
    ],
    [
      "another ledger",
      { text: ratchetLedgerText("target_module_frozen_edges", entries) },
      'the ledger is {"schema": "goppi.ratchet_ledger.v1", "ledger": "source_reachability", "reasons"?: {...}, "entries": [...]} and nothing else',
    ],
  ])("refuses %s", (_name, change, problem) => {
    const verdicts = check(change)

    expect(verdicts.invalid).toEqual([{ ledger: "source_reachability", problem }])
  })

  it("reports a ledger that is not JSON as the one finding instead of throwing", () => {
    expect(check({ text: "{" })).toEqual(invalid(expect.stringMatching(/^invalid JSON: /u)))
  })
})
