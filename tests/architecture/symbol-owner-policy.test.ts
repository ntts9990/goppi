import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { createPilotBoundaryFixture, removeFixture } from "./module-boundaries-helpers.js"
import { buildModuleGraph } from "./semantic-graph.js"
import type { ArchitectureFinding } from "./semantic-types.js"
import {
  checkCompareVerifierGeneratorCallers,
  checkLocalAliasOwner,
  checkRawTransportWaitOwner,
} from "./symbol-owner-policy.js"

const temporaryRoots: string[] = []
const adapter = "experiments/study/native-study-transport-wait.ts"
const writer = "application/live-execution/transport-wait-store.js"
const owners = {
  "src/contracts/local-alias.ts": "export const LocalAliasSchema = 1",
  "src/cli/run.ts":
    'import { LocalAliasSchema } from "../contracts/local-alias.js"; export const run = LocalAliasSchema',
  "src/application/live-execution/transport-wait-store.ts":
    "export async function persistLocalTransportWait() {}",
  [adapter]: `import { persistLocalTransportWait } from "../../src/${writer}"; export const persist = persistLocalTransportWait`,
}
// The generator graphs take their fixture root as the source root, so no test string names a real
// src file by its repository path.
const generator = "verifier/compare-verifier-scripts.ts"
const generatorOwner = {
  [generator]: "export const x = 1\n",
  "application/live-execution/isolated-scorer-program.ts":
    'import { x } from "../../verifier/compare-verifier-scripts.js"\nexport const program = x\n',
}

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map(removeFixture))
})

async function graphs(files: Readonly<Record<string, string>>) {
  const fixture = await createPilotBoundaryFixture(files)
  temporaryRoots.push(fixture.directory)
  return {
    source: await buildModuleGraph(join(fixture.directory, "src")),
    experiments: await buildModuleGraph(join(fixture.directory, "experiments")),
  }
}

/** A fixture source root's graph and the text of every file in it. */
async function sourceTree(files: Readonly<Record<string, string>>) {
  const fixture = await createPilotBoundaryFixture(files)
  temporaryRoots.push(fixture.directory)
  return [await buildModuleGraph(fixture.directory), new Map(Object.entries(files))] as const
}

function paths(findings: readonly ArchitectureFinding[]) {
  return findings.map(({ rule, path }) => `${rule} ${path.join(" -> ")}`)
}

describe("symbol owner policy", () => {
  it("accepts each symbol at its owner alone", async () => {
    const { source, experiments } = await graphs(owners)

    expect(checkLocalAliasOwner(source)).toEqual([])
    expect(checkRawTransportWaitOwner(source, experiments)).toEqual([])
    expect(checkCompareVerifierGeneratorCallers(...(await sourceTree(generatorOwner)))).toEqual([])
  })

  it("reports another definition, each re-export form and each import outside the owner", async () => {
    const { source, experiments } = await graphs({
      ...owners,
      "src/contracts/common.ts": "export const LocalAliasSchema = 1",
      "src/cli/forward.ts":
        'export { LocalAliasSchema as Grammar } from "../contracts/local-alias.js"',
      "src/cli/namespace.ts": 'export * as aliases from "../contracts/local-alias.js"',
      "src/application/live-execution/run-inventories.ts":
        'import { persistLocalTransportWait } from "./transport-wait-store.js"; export const write = persistLocalTransportWait',
      "src/index.ts": `export { persistLocalTransportWait } from "./${writer}"`,
      "experiments/study/other.ts": `import { persistLocalTransportWait as write } from "../../src/${writer}"; export const other = write`,
    })

    expect(paths(checkLocalAliasOwner(source))).toEqual([
      "LOCAL_ALIAS_OWNER cli/forward.ts -> Grammar",
      "LOCAL_ALIAS_OWNER cli/namespace.ts -> aliases",
      "LOCAL_ALIAS_OWNER contracts/common.ts -> LocalAliasSchema",
      "LOCAL_ALIAS_OWNER cli/forward.ts -> contracts/local-alias.ts",
      "LOCAL_ALIAS_OWNER cli/namespace.ts -> contracts/local-alias.ts",
    ])
    expect(paths(checkRawTransportWaitOwner(source, experiments))).toEqual([
      `RAW_TRANSPORT_WAIT_OWNER ${adapter} -> ../../src/${writer}`,
      `RAW_TRANSPORT_WAIT_OWNER experiments/study/other.ts -> ../../src/${writer}`,
      "RAW_TRANSPORT_WAIT_OWNER application/live-execution/run-inventories.ts -> ./transport-wait-store.js",
      `RAW_TRANSPORT_WAIT_OWNER index.ts -> ./${writer}`,
      "RAW_TRANSPORT_WAIT_OWNER index.ts -> persistLocalTransportWait",
    ])
    const callers = await sourceTree({
      ...generatorOwner,
      // A barrel production already imports, re-exporting the generator.
      "verifier/protocol.ts":
        'export const run = 1\nexport * from "./compare-verifier-scripts.js"\n',
      "verifier/docker-protocol.ts": 'import { x } from "./compare-verifier-scripts.js"\n',
      "application/evalset.ts":
        'export const y = 1\nimport { x } from "../verifier/compare-verifier-scripts.js"\n',
      "application/reexport.ts": 'export * from "../verifier/compare-verifier-scripts.js"\n',
      "application/lazy.ts":
        'export const load = () => import("../verifier/compare-verifier-scripts.js")\n',
      "cli/side-effect.ts": 'import "../verifier/compare-verifier-scripts.js"\n',
      "cli/type-only.ts":
        'export type Generator = typeof import("../verifier/compare-verifier-scripts.js")\n',
      "cli/unrelated.ts": 'import { y } from "../application/evalset.js"\n',
      "cli/through-barrel.ts": 'import { run } from "../verifier/protocol.js"\n',
      "runtime/path-string.ts":
        'export const url = new URL("../verifier/compare-verifier-scripts.js", import.meta.url)\n',
      "runtime/template.ts":
        "export const u = new URL(`../verifier/compare-verifier-scripts.js`, import.meta.url)\n",
      "runtime/template-tail.ts": `const d = "../verifier"\nexport const u = \`\${d}/compare-verifier-scripts.js\`\n`,
      "cli/loader.mjs": 'export { x } from "../verifier/compare-verifier-scripts.js"\n',
      "cli/comment.ts": "// compare-verifier-scripts builds the scorer\nexport const note = 1\n",
      "cli/backtick-doc.ts":
        "/** Built from `verifier/compare-verifier-scripts.ts` by its owner. */\nexport const doc = 1\n",
      "cli/apostrophe.ts":
        "// The owner's generator, compare-verifier-scripts, builds it.\nexport const owned = 1\n",
      "cli/trailing.ts": 'export const label = "scorer" // not compare-verifier-scripts\n',
      "cli/message.ts":
        'export const refuse = () => {\n  throw new Error("use the owner, not compare-verifier-scripts")\n}\n',
    })
    // The barrel is reported, so its importer (cli/through-barrel.ts) cannot load the generator
    // unnoticed. A path string, a template, an error message and a file outside the TypeScript graph
    // name it in a string literal; comments, quoted or not, and modules that never name it do not.
    expect(paths(checkCompareVerifierGeneratorCallers(...callers))).toEqual(
      [
        "application/evalset.ts",
        "application/lazy.ts",
        "application/reexport.ts",
        "cli/loader.mjs",
        "cli/message.ts",
        "cli/side-effect.ts",
        "cli/type-only.ts",
        "runtime/path-string.ts",
        "runtime/template-tail.ts",
        "runtime/template.ts",
        "verifier/docker-protocol.ts",
        "verifier/protocol.ts",
      ].map((caller) => `COMPARE_VERIFIER_GENERATOR_CALLERS ${caller} -> ${generator}`),
    )
  })

  it("fails when an owner is missing or repeated, so a match that finds nothing never passes", async () => {
    const missing = await graphs({
      "src/cli/run.ts": "export const run = 1",
      "experiments/study/notes.ts": "export const notes = 1",
    })
    expect(paths(checkLocalAliasOwner(missing.source))).toEqual([
      "LOCAL_ALIAS_OWNER contracts/local-alias.ts -> LocalAliasSchema",
    ])
    expect(paths(checkRawTransportWaitOwner(missing.source, missing.experiments))).toEqual([
      "RAW_TRANSPORT_WAIT_OWNER application/live-execution/transport-wait-store.ts -> persistLocalTransportWait",
    ])
    const ownerless = await sourceTree({ [generator]: "export const x = 1\n" })
    expect(paths(checkCompareVerifierGeneratorCallers(...ownerless))).toEqual([
      `COMPARE_VERIFIER_GENERATOR_CALLERS application/live-execution/isolated-scorer-program.ts -> ${generator}`,
    ])

    const repeated = await graphs({
      ...owners,
      [adapter]: `${owners[adapter]}; export { persistLocalTransportWait as again } from "../../src/${writer}"`,
    })
    expect(paths(checkRawTransportWaitOwner(repeated.source, repeated.experiments))).toEqual([
      `RAW_TRANSPORT_WAIT_OWNER ${adapter} -> ../../src/${writer}`,
      `RAW_TRANSPORT_WAIT_OWNER ${adapter} -> ../../src/${writer}`,
    ])
  })

  it("accepts a tree without the study and refuses an importer that is not the study adapter", async () => {
    const { [adapter]: _adapter, ...withoutStudy } = owners
    const publicTree = await graphs({
      ...withoutStudy,
      "experiments/product/run.ts": "export const run = 1",
    })
    expect(checkRawTransportWaitOwner(publicTree.source, publicTree.experiments)).toEqual([])
    const renamed = await graphs({
      ...withoutStudy,
      "experiments/study/other.ts": owners[adapter],
    })
    expect(paths(checkRawTransportWaitOwner(renamed.source, renamed.experiments))).toEqual([
      `RAW_TRANSPORT_WAIT_OWNER experiments/study/other.ts -> ../../src/${writer}`,
    ])
  })
})
