import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { createPilotBoundaryFixture, removeFixture } from "./module-boundaries-helpers.js"
import { checkSemanticArchitecture } from "./semantic-boundary-policy.js"
import { buildModuleGraph } from "./semantic-graph.js"

const dockerCli =
  "export function resolveDockerExecutable(){return 'docker'}; export async function runDockerCli(){return 1}"
const dockerCliMessage =
  "Task-world may import only resolveDockerExecutable from runtime/docker-cli.ts; process execution stays with the reviewed Docker owners."

async function inspect(files: Readonly<Record<string, string>>) {
  const fixture = await createPilotBoundaryFixture(files)
  try {
    const graph = await buildModuleGraph(fixture.directory)
    return { graph, findings: checkSemanticArchitecture(graph) }
  } finally {
    await removeFixture(fixture.directory)
  }
}

async function inspectPackageMetadataImport(
  source: string,
  contents: string,
): Promise<ReturnType<typeof checkSemanticArchitecture>> {
  const fixture = await mkdtemp(join(tmpdir(), "goppi-package-boundary-"))
  try {
    const sourceRoot = join(fixture, "src")
    await mkdir(sourceRoot)
    await writeFile(join(fixture, "package.json"), '{"name":"fixture","version":"1.0.0"}')
    await writeFile(join(fixture, "other.json"), "{}")
    await writeFile(join(fixture, "outside.ts"), "export default 1")
    await writeFile(join(sourceRoot, source), contents)
    return checkSemanticArchitecture(await buildModuleGraph(sourceRoot))
  } finally {
    await rm(fixture, { recursive: true, force: true })
  }
}

describe("semantic architecture policy", () => {
  it("allows only the package metadata module's static manifest import", async () => {
    const findings = await inspectPackageMetadataImport(
      "package-info.ts",
      'import metadata from "../package.json" with { type: "json" }; export const version = metadata.version',
    )
    expect(findings).toEqual([])
  })

  it.each([
    ["other.ts", 'import metadata from "../package.json" with { type: "json" }', "../package.json"],
    [
      "package-info.ts",
      'import metadata from "../other.json" with { type: "json" }',
      "../other.json",
    ],
    ["package-info.ts", 'import metadata from "../outside.ts"', "../outside.ts"],
    ["package-info.ts", 'void import("../package.json")', "../package.json"],
  ])("rejects other source-root escapes through %s: %s", async (source, contents, target) => {
    const findings = await inspectPackageMetadataImport(source, contents)
    expect(findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ rule: "OUTSIDE_SOURCE_ROOT", path: [source, target] }),
      ]),
    )
  })

  it.each([
    ["named alias", 'import { spawn as launch } from "node:child_process"'],
    ["namespace", 'import * as child from "node:child_process"; child.spawn("node")'],
    ["default", 'import child from "node:child_process"; child.spawn("node")'],
    ["legacy builtin spelling", 'import { spawn } from "child_process"'],
    ["side effect", 'import "node:child_process"'],
    ["empty binding", 'import {} from "node:child_process"'],
    ["export alias", 'export { spawn as launch } from "node:child_process"'],
    ["namespace export", 'export * as child from "node:child_process"'],
    ["dynamic string", 'void import("node:child_process")'],
    ["dynamic import options", 'void import("node:child_process", {})'],
    ["dynamic template", "void import(`node:child_process`)"],
  ])("rejects non-owner process acquisition through %s", async (_label, source) => {
    const { findings } = await inspect({ "contracts/consumer.ts": source })
    expect(findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          rule: "PROCESS_OWNER",
          path: ["contracts/consumer.ts", "node:child_process"],
        }),
      ]),
    )
  })

  it("follows process re-exports through an approved owner to a non-owner", async () => {
    const { findings } = await inspect({
      "runtime/docker-cli.ts": 'export { spawn as launch } from "node:child_process"',
      "contracts/consumer.ts": 'import { launch } from "../runtime/docker-cli.js"',
    })
    expect(findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          rule: "PROCESS_OWNER",
          path: ["contracts/consumer.ts", "runtime/docker-cli.ts", "node:child_process"],
        }),
      ]),
    )
  })

  it("follows nested namespace re-exports without losing the original process binding", async () => {
    const { findings } = await inspect({
      "evalset/git-executable.ts": 'export { spawnSync } from "node:child_process"',
      "security/audit.ts": 'export * as child from "../evalset/git-executable.js"',
      "contracts/relay.ts": 'export * as nested from "../security/audit.js"',
      "index.ts": 'export * as exposed from "./contracts/relay.js"',
    })
    expect(
      findings.some(
        ({ rule, path }) => rule === "PROCESS_OWNER" && path[0] === "contracts/relay.ts",
      ),
    ).toBe(true)
    expect(findings.some(({ rule }) => rule === "ROOT_PRIVATE_EXPORT")).toBe(true)
  })

  it("allows only the process owner's original binding, even when aliases change", async () => {
    const valid = await inspect({
      "runtime/docker-cli.ts": 'import { spawn as launch } from "node:child_process"',
    })
    expect(valid.findings).toEqual([])
    for (const source of [
      'import { execFileSync as spawn } from "node:child_process"',
      'import * as child from "node:child_process"',
    ]) {
      const invalid = await inspect({ "runtime/docker-cli.ts": source })
      expect(invalid.findings.some(({ rule }) => rule === "PROCESS_OWNER")).toBe(true)
    }
  })

  it.each([
    [
      "the exact environment",
      'spawnSync("git", [], { cwd, env: readOnlyGitEnvironment() })',
      false,
    ],
    [
      "an allowed author override",
      'spawnSync("git", [], { cwd, env: { ...readOnlyGitEnvironment(), GIT_AUTHOR_NAME: "a" } })',
      false,
    ],
    [
      "an allocation limit",
      'spawnSync("git", [], { cwd, env: { ...readOnlyGitEnvironment(), GIT_ALLOC_LIMIT: "1" } })',
      false,
    ],
    ["no options", 'spawnSync("git", [])', true],
    ["no environment", 'spawnSync("git", [], { cwd })', true],
    ["an empty environment", 'spawnSync("git", [], { cwd, env: {} })', true],
    [
      "a writable optional-lock override",
      'spawnSync("git", [], { cwd, env: { ...readOnlyGitEnvironment(), GIT_OPTIONAL_LOCKS: "1" } })',
      true,
    ],
    [
      "an author value before the safe environment",
      'spawnSync("git", [], { cwd, env: { GIT_AUTHOR_NAME: "a", ...readOnlyGitEnvironment() } })',
      true,
    ],
    [
      "a second environment property",
      'spawnSync("git", [], { cwd, ...{ env: {} }, env: readOnlyGitEnvironment() })',
      true,
    ],
    ["an indirect callback", '[spawnSync].map((run) => run("git", [], { cwd, env: {} }))', true],
  ] as const)("judges a Git owner process call with %s", async (_label, call, invalid) => {
    const owner = (call: string) => ({
      "evalset/git-executable.ts": "export function readOnlyGitEnvironment(){return {}}",
      "runtime/task-world-git-process.ts": `import { spawnSync } from "node:child_process"
import { readOnlyGitEnvironment } from "../evalset/git-executable.js"
export function start(cwd: string) { return ${call} }`,
    })
    const findings = (await inspect(owner(call))).findings
    expect(findings).toEqual(
      invalid
        ? [
            expect.objectContaining({
              rule: "GIT_ENVIRONMENT_OWNER",
              path: ["runtime/task-world-git-process.ts", "3"],
            }),
          ]
        : [],
    )
  })

  it("does not confuse local protected names, strings, or type references with runtime authority", async () => {
    const { findings } = await inspect({
      "contracts/local.ts": `import type { SpawnOptions } from "node:child_process";
function evaluateAcceptance() { return "writeImmutableProjectJson and spawn" }
function spawn() { return evaluateAcceptance() }
export type Local = SpawnOptions;
export const text = spawn();`,
    })
    expect(findings).toEqual([])
  })

  it("keeps safe public wrappers distinct from raw privileged exports", async () => {
    const base = {
      "runtime/docker-cli.ts":
        'import { spawn } from "node:child_process"; export function run(){spawn("node",["--version"])}',
      "adapters/safe.ts":
        'import { run } from "../runtime/docker-cli.js"; export function version(){run();return "requested"}',
      "index.ts": 'export { version } from "./adapters/safe.js"',
    }
    expect((await inspect(base)).findings).toEqual([])
    for (const root of [
      'export { launch as unsafe } from "./runtime/docker-cli.js"',
      'export * as unsafe from "./runtime/docker-cli.js"',
      'import { launch as local } from "./runtime/docker-cli.js"; export { local as unsafe }',
    ]) {
      const { findings } = await inspect({
        "runtime/docker-cli.ts": 'export { spawn as launch } from "node:child_process"',
        "index.ts": root,
      })
      expect(findings.some(({ rule }) => rule === "ROOT_PRIVATE_EXPORT")).toBe(true)
    }
  })

  it("does not turn type-only re-exports into runtime authority through a namespace", async () => {
    const { findings } = await inspect({
      "runtime/docker-cli.ts":
        'export type { SpawnOptions, spawn } from "node:child_process"; export const marker=1',
      "contracts/consumer.ts":
        'import * as metadata from "../runtime/docker-cli.js"; export const value=metadata.marker',
      "index.ts": 'export * as metadata from "./runtime/docker-cli.js"',
    })
    expect(findings).toEqual([])
  })

  it("keeps internal claim/validate authority in its module and leaves the public factory open", async () => {
    const authority =
      "export const claimExecutionAuthorityForInternalUse=()=>1; export const createTrustedFixtureAuthority=()=>2"
    const internal = await inspect({
      "security/execution-authority.ts": authority,
      "contracts/consumer.ts":
        'import { claimExecutionAuthorityForInternalUse as claim } from "../security/execution-authority.js"',
    })
    expect(internal.findings.some(({ rule }) => rule === "EXECUTION_AUTHORITY_OWNER")).toBe(true)
    const factory = await inspect({
      "security/execution-authority.ts": authority,
      "contracts/consumer.ts":
        'import { createTrustedFixtureAuthority as create } from "../security/execution-authority.js"',
    })
    expect(factory.findings).toEqual([])
  })

  it.each([
    'export { claimExecutionAuthorityForInternalUse as claim } from "../security/execution-authority.js"',
    'void import("../security/execution-authority.js")',
    "void import(`../security/execution-authority.js`)",
  ])(
    "rejects re-export or dynamic acquisition of execution authority outside its module: %s",
    async (source) => {
      const { findings } = await inspect({
        "security/execution-authority.ts":
          "export const claimExecutionAuthorityForInternalUse=()=>1",
        "contracts/consumer.ts": source,
      })
      expect(findings.some(({ rule }) => rule === "EXECUTION_AUTHORITY_OWNER")).toBe(true)
    },
  )

  it("ignores unrelated imported names that match a storage writer", async () => {
    const { findings } = await inspect({
      "project/fake.ts": "export function writeImmutableProjectJson(){return 1}",
      "contracts/consumer.ts":
        'import { writeImmutableProjectJson as local } from "../project/fake.js"; export const text=local()',
      "index.ts": 'export { writeImmutableProjectJson } from "./project/fake.js"',
    })
    expect(findings).toEqual([])
  })

  it.each([
    [
      "a direct filesystem writer",
      {
        "application/task-world/materialize.ts": 'import { writeFileSync as put } from "node:fs"',
      },
      "TASK_WORLD_WORKSPACE_WRITER_OWNER",
      true,
    ],
    [
      "an aliased runtime writer",
      {
        "runtime/writer.ts": 'export { mkdirSync as create } from "node:fs"',
        "application/task-world/materialize.ts": 'import { create } from "../../runtime/writer.js"',
      },
      "TASK_WORLD_WORKSPACE_WRITER_OWNER",
      true,
    ],
    [
      "the approved runtime owner",
      {
        "runtime/task-world-workspace-writer.ts":
          'import { writeFileSync } from "node:fs"; export function writeTaskWorldBaseFile(){writeFileSync("x","y")}',
        "application/task-world/materialize.ts":
          'import { writeTaskWorldBaseFile } from "../../runtime/task-world-workspace-writer.js"',
      },
      "TASK_WORLD_WORKSPACE_WRITER_OWNER",
      false,
    ],
    [
      "the node:fs promises binding",
      { "application/task-world/materialize.ts": 'import { promises as files } from "node:fs"' },
      "TASK_WORLD_WORKSPACE_WRITER_OWNER",
      true,
    ],
    [
      "an unlisted synchronous writer",
      {
        "application/task-world/materialize.ts": 'import { mkdtempSync as create } from "node:fs"',
      },
      "TASK_WORLD_WORKSPACE_WRITER_OWNER",
      true,
    ],
    [
      "the node:fs/promises namespace",
      {
        "application/task-world/materialize.ts": 'import * as files from "node:fs/promises"',
      },
      "TASK_WORLD_WORKSPACE_WRITER_OWNER",
      true,
    ],
    [
      "an unapproved runtime port",
      {
        "runtime/other-writer.ts": "export function create(){return 1}",
        "application/task-world/materialize.ts":
          'import { create } from "../../runtime/other-writer.js"',
      },
      "TASK_WORLD_RUNTIME_PORT",
      true,
    ],
    [
      "an unowned runtime filesystem effect",
      { "runtime/task-world-other-writer.ts": 'import { writeFileSync } from "node:fs"' },
      "TASK_WORLD_WORKSPACE_WRITER_OWNER",
      true,
    ],
    [
      "CommonJS require",
      { "application/task-world/materialize.ts": 'const files = require("node:fs")' },
      "TASK_WORLD_UNSUPPORTED_SYNTAX",
      true,
    ],
    [
      "process.getBuiltinModule",
      {
        "application/task-world/materialize.ts":
          'const files = process.getBuiltinModule("node:fs")',
      },
      "TASK_WORLD_UNSUPPORTED_SYNTAX",
      true,
    ],
    [
      "createRequire",
      {
        "application/task-world/materialize.ts":
          'import { createRequire } from "node:module"; const load=createRequire(import.meta.url)',
      },
      "TASK_WORLD_UNSUPPORTED_SYNTAX",
      true,
    ],
  ] as const)(
    "keeps task-world workspace writes on the runtime owner: %s",
    async (_label, files, expectedRule, expected) => {
      const { findings } = await inspect(files)
      expect(findings.some(({ rule }) => rule === expectedRule)).toBe(expected)
    },
  )

  it.each([
    ['export * from "node:module"', "node:module", true],
    [
      'export * from "node:module"; export { createRequire } from "./unrelated.js"',
      "application/task-world/unrelated.ts",
      false,
    ],
    ['export type * from "node:module"', undefined, false],
  ] as const)(
    "checks the createRequire origin through a barrel with %s",
    async (reexport, origin, forbidden) => {
      const source = "application/task-world/materialize.ts"
      const barrel = "application/task-world/barrel.ts"
      const { graph, findings } = await inspect({
        [source]: 'import * as entry from "./barrel.js"; void entry.createRequire',
        [barrel]: reexport,
        "application/task-world/unrelated.ts": "export const createRequire = () => 1",
      })
      const binding = graph.bindings.find(({ local }) => local === "entry")
      if (origin === undefined) {
        expect(binding?.origins).toEqual([{ module: barrel, name: "*" }])
      } else {
        expect(binding?.origins).toContainEqual({ module: origin, name: "createRequire" })
      }
      expect(findings.filter(({ rule }) => rule === "TASK_WORLD_UNSUPPORTED_SYNTAX")).toEqual(
        forbidden
          ? [
              {
                rule: "TASK_WORLD_UNSUPPORTED_SYNTAX",
                path: [source, barrel, "node:module"],
                message: "Do not acquire a dynamic CommonJS loader in task-world code.",
              },
            ]
          : [],
      )
    },
  )

  it.each([
    ["another named binding", 'import { runDockerCli } from "../../runtime/docker-cli.js"'],
    ["namespace", 'import * as docker from "../../runtime/docker-cli.js"'],
    ["default", 'import docker from "../../runtime/docker-cli.js"'],
    ["side effect", 'import "../../runtime/docker-cli.js"'],
    ["empty binding", 'import {} from "../../runtime/docker-cli.js"'],
    ["dynamic import", 'void import("../../runtime/docker-cli.js")'],
    ["re-export", 'export { resolveDockerExecutable } from "../../runtime/docker-cli.js"'],
    ["wildcard re-export", 'export * from "../../runtime/docker-cli.js"'],
  ])(
    "keeps task-world Docker CLI acquisition to executable resolution: %s",
    async (_label, source) => {
      const { findings } = await inspect({
        "runtime/docker-cli.ts": dockerCli,
        "application/task-world/execution-run.ts": source,
      })
      expect(findings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            rule: "TASK_WORLD_RUNTIME_PORT",
            path: ["application/task-world/execution-run.ts", "runtime/docker-cli.ts"],
            message: dockerCliMessage,
          }),
        ]),
      )
    },
  )

  it.each([
    [
      "a named re-export from an approved port",
      "runtime/docker-executor.ts",
      'export { runDockerCli } from "./docker-cli.js"',
      'import { runDockerCli } from "../../runtime/docker-executor.js"; export const run = runDockerCli',
    ],
    [
      "a namespace re-export from an approved port",
      "runtime/docker-executor.ts",
      'export * as cli from "./docker-cli.js"',
      'import { cli } from "../../runtime/docker-executor.js"; export const run = cli.runDockerCli',
    ],
    [
      "a capability re-export",
      "application/live-execution/docker.ts",
      'export { runDockerCli as run } from "../../runtime/docker-cli.js"',
      'import { run } from "../live-execution/docker.js"; export const docker = run',
    ],
  ])(
    "follows task-world Docker CLI acquisition through %s",
    async (_label, relay, relaySource, source) => {
      const { findings } = await inspect({
        "runtime/docker-cli.ts": dockerCli,
        [relay]: relaySource,
        "application/task-world/execution-run.ts": source,
      })
      expect(findings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            rule: "TASK_WORLD_RUNTIME_PORT",
            path: ["application/task-world/execution-run.ts", relay, "runtime/docker-cli.ts"],
            message: dockerCliMessage,
          }),
        ]),
      )
    },
  )

  it("allows task-world to resolve the Docker executable directly or through an approved port", async () => {
    for (const files of [
      {
        "application/task-world/execution-run.ts":
          'import { resolveDockerExecutable } from "../../runtime/docker-cli.js"; export const docker = resolveDockerExecutable()',
      },
      {
        "runtime/docker-executor.ts": 'export { resolveDockerExecutable } from "./docker-cli.js"',
        "application/task-world/execution-run.ts":
          'import { resolveDockerExecutable } from "../../runtime/docker-executor.js"; export const docker = resolveDockerExecutable()',
      },
    ]) {
      const { findings } = await inspect({ "runtime/docker-cli.ts": dockerCli, ...files })
      expect(findings).toEqual([])
    }
  })

  it("treats a default filesystem module object as a writer capability", async () => {
    const { findings } = await inspect({
      "index.ts": 'export { default as files } from "node:fs/promises"',
    })
    expect(findings.some(({ rule }) => rule === "ROOT_PRIVATE_EXPORT")).toBe(true)
  })

  it("tracks a storage API's declaration after implementation extraction without matching unrelated names", async () => {
    const { findings } = await inspect({
      "project/implementation.ts": "export function publish(){return 1}",
      "project/immutable-artifacts.ts":
        'export { publish as writeImmutableProjectJson } from "./implementation.js"',
      "index.ts":
        'export { writeImmutableProjectJson as put } from "./project/immutable-artifacts.js"',
    })
    expect(findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          rule: "ROOT_PRIVATE_EXPORT",
          path: ["index.ts", "project/implementation.ts"],
        }),
      ]),
    )
  })

  it("keeps authenticated storage writers private through a root alias", async () => {
    const { findings } = await inspect({
      "project/authenticated-artifacts.ts": "export const writeAuthenticatedArtifact=()=>1",
      "index.ts":
        'export { writeAuthenticatedArtifact as put } from "./project/authenticated-artifacts.js"',
    })
    expect(findings.map(({ rule }) => rule)).toEqual(
      expect.arrayContaining(["ROOT_PRIVATE_EXPORT"]),
    )
  })

  it("keeps the default refusal seam independent of process adapters through pure helpers", async () => {
    const { findings } = await inspect({
      "application/live-command.ts": 'import { run } from "./helper.js"',
      "application/helper.ts": 'export { run } from "../runtime/docker-cli.js"',
      "runtime/docker-cli.ts":
        'import { spawn } from "node:child_process"; export function run(){spawn("node")}',
    })
    expect(findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          rule: "DEFAULT_SEAM_AUTHORITY",
          path: ["application/live-command.ts", "application/helper.ts", "runtime/docker-cli.ts"],
        }),
      ]),
    )
  })

  it.each([
    [
      "reverse core",
      {
        "gates/core.ts": 'import { app } from "../application/app.js"',
        "application/app.ts": "export const app=1",
      },
      "CORE_REVERSE_DEPENDENCY",
    ],
    [
      "pilot direction",
      {
        "runner/a.ts": 'import { app } from "../application/app.js"',
        "application/app.ts": "export const app=1",
      },
      "PILOT_DIRECTION",
    ],
    [
      "wildcard",
      { "contracts/a.ts": 'export * from "./b.js"', "contracts/b.ts": "export const b=1" },
      "WILDCARD_EXPORT",
    ],
    [
      "barrel",
      { "contracts/a.ts": 'import { b } from "./index"', "contracts/index.ts": "export const b=1" },
      "INDEX_BARREL_IMPORT",
    ],
    [
      "unresolved relative",
      { "contracts/a.ts": 'import { b } from "./missing.js"' },
      "UNRESOLVED_RELATIVE",
    ],
    [
      "runtime host SDK outside the approved Pi adapter",
      { "runtime/unapproved.ts": 'import type { Host } from "@earendil-works/pi-coding-agent"' },
      "HOST_DEPENDENCY",
    ],
    [
      "host SDK",
      { "evidence/a.ts": 'import type { Host } from "@earendil-works/pi-coding-agent"' },
      "HOST_DEPENDENCY",
    ],
  ] as const)("detects %s with an actionable rule", async (_label, files, rule) => {
    const { findings } = await inspect(files)
    const finding = findings.find((item) => item.rule === rule)
    expect(finding?.path.length).toBeGreaterThanOrEqual(2)
    expect(finding?.message.length).toBeGreaterThan(10)
  })

  it.each([
    ["case-inventory", "application"],
    ["case-inventory", "artifacts"],
    ["case-inventory", "mcp"],
    ["calibration", "report"],
    ["project", "commands"],
    ["proposals", "runner"],
    ["security", "cli"],
    ["verifier", "measurement"],
    ["verifier", "runner"],
  ] as const)("keeps %s independent of %s composition", async (owner, outer) => {
    const source = `${owner}/owner.ts`
    const target = `${outer}/entry.ts`
    const { findings } = await inspect({
      [source]: `import { entry } from "../${outer}/entry.js"; export const value=entry`,
      [target]: "export const entry=1",
    })
    expect(findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ rule: "CORE_REVERSE_DEPENDENCY", path: [source, target] }),
      ]),
    )
  })

  it.each([
    [
      "type import",
      'import type { Entry } from "../application/entry.js"; export type Value=Entry',
    ],
    ["re-export", 'export { entry } from "../application/entry.js"'],
    ["dynamic import", 'void import("../application/entry.js")'],
  ] as const)("rejects reviewed case %s through the same boundary", async (_form, source) => {
    const { findings } = await inspect({
      "case-inventory/owner.ts": source,
      "application/entry.ts": "export const entry=1; export type Entry=string",
    })
    expect(findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          rule: "CORE_REVERSE_DEPENDENCY",
          path: ["case-inventory/owner.ts", "application/entry.ts"],
        }),
      ]),
    )
  })

  it("allows a reviewed case storage adapter to use authenticated project storage", async () => {
    const { findings } = await inspect({
      "case-inventory/storage.ts":
        'import { read } from "../project/authenticated-artifacts.js"; export const load=read',
      "project/authenticated-artifacts.ts": "export const read=()=>1",
    })
    expect(findings).toEqual([])
  })
})

describe("runtime-graph refactor tolerance", () => {
  it("allows split/merged and large implementations without a file-family or line-count gate", async () => {
    for (const split of [false, true]) {
      const files: Record<string, string> = {
        "contracts/protocol-contract.ts": 'export { schema } from "./implementation.js"',
        "contracts/implementation.ts": `${Array.from({ length: 300 }, (_, index) => `export const value${index}=${index}`).join("\n")}\nexport const schema=1`,
      }
      if (split) {
        files["contracts/implementation.ts"] = `${Array.from(
          { length: 6 },
          (_, index) => `import { part${index} } from "./group${index}/part.js"`,
        ).join("\n")}\nexport const schema=1`
        for (let index = 0; index < 6; index += 1)
          files[`contracts/group${index}/part.ts`] = `export const part${index}=${index}`
      }
      expect((await inspect(files)).findings).toEqual([])
    }
  })

  it("detects value and side-effect cycles while permitting type-only SCCs", async () => {
    const types = await inspect({
      "contracts/a.ts": 'import type { B } from "./b.js"; export interface A { b:B }',
      "contracts/b.ts": 'import type { A } from "./a.js"; export interface B { a:A }',
    })
    expect(types.findings).toEqual([])
    for (const middle of ['import "./c.js"', 'void import("./c.js")']) {
      const { findings } = await inspect({
        "contracts/a.ts": 'import "./b.js"',
        "contracts/b.ts": middle,
        "contracts/c.ts": 'import "./a.js"',
      })
      expect(findings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            rule: "RUNTIME_CYCLE",
            path: ["contracts/a.ts", "contracts/b.ts", "contracts/c.ts", "contracts/a.ts"],
          }),
        ]),
      )
    }
  })

  it("keeps findings deterministic regardless of input traversal order", async () => {
    const { graph } = await inspect({
      "contracts/a.ts": 'import "node:child_process"; export * from "./b.js"',
      "contracts/b.ts": "export const b=1",
    })
    const reversed = {
      ...graph,
      modules: [...graph.modules].reverse(),
      edges: [...graph.edges].reverse(),
      bindings: [...graph.bindings].reverse(),
      exports: [...graph.exports].reverse(),
    }
    expect(checkSemanticArchitecture(reversed)).toEqual(checkSemanticArchitecture(graph))
  })
})
