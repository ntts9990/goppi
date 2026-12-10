import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import {
  COMPANION_TEST_VITEST_ARGS,
  serializeCompanionTestVerifierBody,
} from "../../src/evalset/companion-test-verifier-body.js"

type CaseFile = Readonly<{ path: string; content: string }>
type ManifestCase = Readonly<{
  case_id: string
  commit: string
  parent_tree: string
  pinned_tests: readonly Readonly<{ path: string }>[]
  support_files: readonly Readonly<{ path: string }>[]
}>
export type SyntheticCase = Readonly<{
  manifest: ManifestCase
  verifierBody: string
  passingFiles: readonly CaseFile[]
  failingFiles: readonly CaseFile[]
  noCollectFiles: readonly CaseFile[]
}>

export type SyntheticSource = Readonly<{
  source: string
  manifestPath: string
  cases: readonly [SyntheticCase, SyntheticCase]
}>

/** Only public, synthetic commits and the repo's already pinned Vitest version. */
export function prepareSyntheticCompanionSource(root: string): SyntheticSource {
  const source = join(root, "source")
  mkdirSync(join(source, "src"), { recursive: true })
  mkdirSync(join(source, "tests"), { recursive: true })
  const packageJson = {
    name: "goppi-isolation-fixture",
    version: "1.0.0",
    type: "module",
    packageManager: "pnpm@9.15.9",
    devDependencies: { vitest: "4.1.11" },
  }
  writeFileSync(join(source, "package.json"), JSON.stringify(packageJson))
  writeFileSync(
    join(source, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { module: "ESNext", target: "ES2022" } }),
  )
  run(source, "pnpm", ["install", "--lockfile-only", "--ignore-scripts"], 120_000)
  git(source, ["init", "-q"])
  git(source, ["config", "user.name", "fixture"])
  git(source, ["config", "user.email", "fixture@example.invalid"])
  writeVersion(source, 0)
  commit(source, "parent zero")
  const parentZero = git(source, ["rev-parse", "HEAD"]).trim()
  const treeZero = git(source, ["rev-parse", "HEAD^{tree}"]).trim()
  writeVersion(source, 1)
  commit(source, "fix one")
  const headOne = git(source, ["rev-parse", "HEAD"]).trim()

  // A preparation commit changes only an existing pinned dependency setting. Its lockfile
  // is regenerated, so the second parent truly belongs to another install group while
  // still carrying the first fix for the shared-image negative control.
  writeFileSync(
    join(source, "package.json"),
    JSON.stringify({ ...packageJson, pnpm: { overrides: { vitest: "4.1.11" } } }),
  )
  run(source, "pnpm", ["install", "--lockfile-only", "--ignore-scripts"], 120_000)
  commit(source, "prepare second lockfile group")
  const parentTwo = git(source, ["rev-parse", "HEAD"]).trim()
  const treeTwo = git(source, ["rev-parse", "HEAD^{tree}"]).trim()
  writeVersion(source, 2)
  commit(source, "fix two")
  const headTwo = git(source, ["rev-parse", "HEAD"]).trim()

  const cases: readonly [SyntheticCase, SyntheticCase] = [
    makeCase(source, headOne, parentZero, treeZero),
    makeCase(source, headTwo, parentTwo, treeTwo),
  ]
  const manifestPath = join(root, "manifest.json")
  writeFileSync(manifestPath, JSON.stringify({ cases: cases.map((item) => item.manifest) }))
  return { source, manifestPath, cases }
}

function makeCase(
  source: string,
  commitId: string,
  parentCommit: string,
  parentTree: string,
): SyntheticCase {
  const caseId = `git-${commitId.slice(0, 12)}`
  const head = git(source, ["show", `${commitId}:src/calc.js`])
  const parent = git(source, ["show", `${parentCommit}:src/calc.js`])
  const lockfileBlob = git(source, ["rev-parse", `${parentCommit}:pnpm-lock.yaml`]).trim()
  const verifierBody = serializeCompanionTestVerifierBody({
    schema: "goppi.companion_test_verifier_body.v1",
    case_id: caseId,
    parent_commit: parentCommit,
    parent_tree: parentTree,
    lockfile_blob: lockfileBlob,
    pinned_tests: [
      {
        path: "tests/calc.test.js",
        sha256: sha(git(source, ["show", `${commitId}:tests/calc.test.js`])),
        test_count: 1,
      },
    ],
    support_files: [
      {
        path: "tests/helper.js",
        sha256: sha(git(source, ["show", `${commitId}:tests/helper.js`])),
      },
    ],
    allowed_write_paths: ["src/calc.js"],
    vitest_args: COMPANION_TEST_VITEST_ARGS,
  })
  return {
    manifest: {
      case_id: caseId,
      commit: commitId,
      parent_tree: parentTree,
      pinned_tests: [{ path: "tests/calc.test.js" }],
      support_files: [{ path: "tests/helper.js" }],
    },
    verifierBody,
    passingFiles: [{ path: "src/calc.js", content: head }],
    failingFiles: [{ path: "src/calc.js", content: parent }],
    noCollectFiles: [
      { path: "src/calc.js", content: head.replace("collect = true", "collect = false") },
    ],
  }
}

function writeVersion(source: string, version: number) {
  const nested = version === 2
  const value = nested ? `{ nested: { value: ${version} } }` : String(version)
  const matcher = nested ? "toEqual" : "toBe"
  writeFileSync(
    join(source, "src/calc.js"),
    `export const collect = true\nexport function calc() { return ${value} }\n`,
  )
  writeFileSync(join(source, "tests/helper.js"), `export const expected = ${value}\n`)
  writeFileSync(
    join(source, "tests/calc.test.js"),
    `import { test, expect } from "vitest"\nimport { calc, collect } from "../src/calc.js"\nimport { expected } from "./helper.js"\nif (collect) test("calc", () => { expect(calc()).${matcher}(expected) })\n`,
  )
}

function commit(source: string, title: string) {
  git(source, ["add", "package.json", "pnpm-lock.yaml", "tsconfig.json", "src", "tests"])
  git(source, ["commit", "-q", "-m", title])
}

function git(source: string, args: string[]) {
  return run(source, "git", args)
}

function run(cwd: string, command: string, args: string[], timeout = 30_000) {
  return execFileSync(command, args, {
    cwd,
    encoding: "utf8",
    timeout,
    maxBuffer: 1024 * 1024,
  })
}

function sha(bytes: string) {
  return createHash("sha256").update(bytes).digest("hex")
}
