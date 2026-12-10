import { describe, expect, it } from "vitest"

import {
  checkRealDockerLimitOwner,
  checkRealTreeRootInTests,
  checkTemporaryRootCreation,
  temporaryRootFindings,
  unreadFiles,
  walkProblems,
} from "./test-tree-policy.js"

// architecture:check reads every file under tests/, this one too, so each probe joins its tokens
// at run time and this file spells none of the forms its rules find.
const macosRoot = ["", "private", "tmp"].join("/")
const gate = ["check", "target", "module", "boundary"].join("-")
const rootName = ["source", "Directory"].join("")
const sourceRoot = ["..", "..", "src"].join("/")

function files(entries: Readonly<Record<string, string>>): ReadonlyMap<string, string> {
  return new Map(Object.entries(entries))
}

describe("rules over the text of the test tree", () => {
  it("counts each spelling of the macOS temporary root, and no escaped pattern", () => {
    expect(
      temporaryRootFindings(
        files({
          "a.test.ts": `const a = "${macosRoot}/goppi-a"\nconst b = "${macosRoot}"`,
          "fixtures/b.json": `{"cwd": "${macosRoot}/run"}`,
          "c.ts": `const tmp = "/tmp"; const pattern = /${macosRoot.replaceAll("/", "\\/")}/u`,
        }),
      ),
    ).toEqual([
      { subject: "a.test.ts", rule: "macos_temporary_root_literal", count: 2 },
      { subject: "fixtures/b.json", rule: "macos_temporary_root_literal", count: 1 },
    ])
  })

  it("refuses each way a test creates a directory under the macOS root, and no path data", () => {
    const probe = [
      `mkdtemp("${macosRoot}/goppi-")`,
      `mkdtempSync(join("${macosRoot}", "goppi-"))`,
      `await mkdtemp(path.resolve('${macosRoot}/goppi-'))`,
      `rootPrefix: "${macosRoot}/",`,
      `mkdtemp(\`${macosRoot}/goppi-\`)`,
      `mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-"))`,
      `const recorded = "${macosRoot}/goppi-run"`,
      "rootPrefix: HOST_TEMPORARY_ROOT,",
    ].join("\n")
    expect(checkTemporaryRootCreation(files({ "a.test.ts": probe }))).toEqual([
      "a.test.ts:1",
      "a.test.ts:2",
      "a.test.ts:3",
      "a.test.ts:4",
      "a.test.ts:5",
    ])
  })

  it("keeps the Docker CLI limit of real Docker tests with its owner and registry", () => {
    // The probe's own registry and limits, so a reviewed change to the owner's leaves it alone.
    const expiryTests = [
      { file: "backend.test.ts", test: "lets the start wait expire" },
      { file: "stage.test.ts", test: "reports a start that never comes" },
    ]
    const limits = { expiryCliTimeoutMs: 5_000, unboundCliTimeoutMs: 30_000 }
    const registered = files({
      "integration/backend.test.ts": `it("lets the start wait expire", () => REAL_DOCKER_LIMITS.expiryCliTimeoutMs)`,
      "integration/stage.test.ts": `it("reports a start that never comes", () => REAL_DOCKER_LIMITS.expiryCliTimeoutMs)`,
    })
    expect(checkRealDockerLimitOwner(registered, { expiryTests, limits })).toEqual([])
    expect(
      checkRealDockerLimitOwner(
        files({
          "integration/backend.test.ts":
            "docker_cli_timeout_ms: REAL_DOCKER_LIMITS.boundCliTimeoutMs",
          "integration/stage.test.ts": `it("reports a start that never comes", () => REAL_DOCKER_LIMITS.expiryCliTimeoutMs)`,
          "integration/limits.test.ts": `const a = { docker_cli_timeout_ms: 5_000 }\nconst b = { "docker_cli_timeout_ms": 30 }`,
          "integration/expiry.test.ts": "const c = REAL_DOCKER_LIMITS.expiryCliTimeoutMs",
          "integration/real-docker-limits.ts":
            "expiryCliTimeoutMs: 5_000, docker_cli_timeout_ms: 1",
          "architecture/elsewhere.test.ts": "docker_cli_timeout_ms: 5",
        }),
        { expiryTests, limits },
      ),
    ).toEqual([
      "integration/limits.test.ts:1: a literal Docker CLI limit",
      "integration/limits.test.ts:2: a literal Docker CLI limit",
      "integration/expiry.test.ts: uses expiryCliTimeoutMs without a registered test",
      "integration/backend.test.ts: is registered but does not use expiryCliTimeoutMs",
      'integration/backend.test.ts: has no registered test "lets the start wait expire"',
    ])
    // The expiry C must stay shorter than the C of a start that was never held.
    expect(
      checkRealDockerLimitOwner(registered, {
        expiryTests,
        limits: { expiryCliTimeoutMs: 30_000, unboundCliTimeoutMs: 5_000 },
      }),
    ).toEqual(["expiryCliTimeoutMs is not shorter than unboundCliTimeoutMs"])
  })

  it("refuses each usual way a real-tree test comes back, and no fixture root", () => {
    expect(
      checkRealTreeRootInTests(
        files({
          "architecture/imports.test.ts": `import { createPilotBoundaryFixture, ${rootName} } from "./module-boundaries-helpers.js"`,
          "quality/walk.node.mjs": `const ${rootName} = fileURLToPath(new URL("${sourceRoot}", import.meta.url))`,
          "architecture/helpers.ts": `export const repositorySource = new URL("${sourceRoot}/", import.meta.url).pathname`,
          "architecture/types.test.ts": `import type { ${rootName} } from "./roots.js"`,
          "architecture/static.test.ts": `import "../../scripts/${gate}.js"`,
          "architecture/lazy.test.ts": `await import("../../scripts/${gate}" + ".js")`,
          "architecture/template.test.ts": `await import(\`../../scripts/${gate}.js\`)`,
          "architecture/required.spec.cjs": `require("../../scripts/${gate}.ts")`,
        }),
      ),
    ).toEqual([
      "architecture/imports.test.ts: takes the real source root as sourceDirectory",
      "quality/walk.node.mjs: takes the real source root as sourceDirectory",
      "architecture/helpers.ts: exports the real source root",
      "architecture/types.test.ts: takes the real source root as sourceDirectory",
      "architecture/static.test.ts: imports the gate",
      "architecture/lazy.test.ts: imports the gate",
      "architecture/template.test.ts: imports the gate",
      "architecture/required.spec.cjs: imports the gate",
    ])
    expect(
      checkRealTreeRootInTests(
        files({
          // A fixture root may take the name; a comment may name the gate.
          "architecture/fixture.test.ts": `const ${rootName} = fixture.directory`,
          "architecture/comment.test.ts": `// architecture:check (scripts/${gate}.ts) keeps it`,
          // A module that is not a test may bind the name, and a test may name a file under src.
          "architecture/policy.ts": `const ${rootName} = join(root, "${sourceRoot}")`,
          "application/oracle.test.ts": `const SOURCE_ROOT = fileURLToPath(new URL("${sourceRoot}/", import.meta.url))`,
          "application/launcher.test.ts": `const ${rootName} = new URL("${sourceRoot}/runtime/launcher.ts", import.meta.url)`,
          "support/launcher.ts": `export const launcher = new URL("${sourceRoot}/runtime/launcher.ts", import.meta.url)`,
          // A file that is not code may quote such an export.
          "fixtures/notes.md": `export const root = new URL("${sourceRoot}", import.meta.url)`,
          // Left to review: a root built by hand under another name.
          "architecture/hand.test.ts": `buildModuleGraph(join(import.meta.dirname, "${sourceRoot}"))`,
        }),
      ),
    ).toEqual([])
  })

  it("reports each regular file Git lists that the walk did not read", () => {
    const regular = new Set(["src/a.ts", "tests/b.test.ts", "tests/c.json"])
    expect(
      unreadFiles(
        ["src/a.ts", "tests/b.test.ts", "tests/c.json", "tests/deleted.ts"],
        new Set(["src/a.ts", "tests/extra-ignored.json"]),
        (path) => regular.has(path),
      ),
    ).toEqual([
      "tests/b.test.ts: Git lists it and the walk did not read it",
      "tests/c.json: Git lists it and the walk did not read it",
    ])
    expect(unreadFiles([], new Set(), () => true)).toEqual([])
  })

  it("withholds the walk check on a Git or file error, and counts a removed path as gone", () => {
    const failure = (fields: Readonly<Record<string, unknown>>) =>
      Object.assign(new Error("probe"), fields)
    const walked = new Set(["tests/a.test.ts"])
    const listed = () => ["tests/a.test.ts", "tests/docs/b.test.ts"]
    expect(
      walkProblems(
        walked,
        () => {
          throw failure({ status: 128 })
        },
        () => true,
      ),
    ).toEqual([
      "withheld: the walk cannot be compared with Git's file list (git ls-files exited with status 128)",
    ])
    // A listed path whose parent is now a file was removed, as was one that is gone.
    for (const code of ["ENOTDIR", "ENOENT"])
      expect(
        walkProblems(walked, listed, () => {
          throw failure({ code })
        }),
      ).toEqual([])
    expect(
      walkProblems(walked, listed, () => {
        throw failure({ code: "EACCES", path: "/repo/tests/docs/b.test.ts" })
      }),
    ).toEqual([
      "withheld: the walk cannot be compared with Git's file list (EACCES /repo/tests/docs/b.test.ts)",
    ])
    expect(walkProblems(walked, listed, () => true)).toEqual([
      "tests/docs/b.test.ts: Git lists it and the walk did not read it",
    ])
  })
})
