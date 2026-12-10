import { execFileSync, spawnSync } from "node:child_process"
import { copyFileSync, existsSync, writeFileSync } from "node:fs"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import { afterAll, describe, expect, it } from "vitest"

const wrapper = resolve("docker/goppi-cases/build-isolated.cjs")
const require = createRequire(import.meta.url)
const { validateManifest } = require(wrapper) as {
  validateManifest: (value: unknown) => unknown
}
const roots: string[] = []
const digest = `repo.example/cases@sha256:${"a".repeat(64)}`
const first = {
  case_id: `git-${"a".repeat(12)}`,
  commit: "a".repeat(40),
  parent_tree: "b".repeat(40),
  pinned_tests: [{ path: "tests/one.test.js" }],
  support_files: [{ path: "tests/helper.js" }],
}
const second = {
  case_id: `git-${"c".repeat(12)}`,
  commit: "c".repeat(40),
  parent_tree: "d".repeat(40),
  pinned_tests: [{ path: "tests/two.test.js" }],
}

afterAll(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true })
})

describe("isolated case image builder", () => {
  it("refuses the whole manifest before any build for unsafe, repeated or excessive inputs", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-isolated-preflight-"))
    roots.push(root)
    const marker = join(root, "called")
    const fake = await fakeBuilder(root, `#!/bin/sh\ntouch '${marker}'\nexit 0\n`)
    const badCases = [
      [first, first],
      [{ ...first, case_id: "__proto__" }],
      [{ ...first, pinned_tests: [{ path: "../secret" }] }],
      [{ ...first, pinned_tests: [{ path: "tests/$(touch-secret).js" }] }],
      [{ ...first, pinned_tests: [{ path: "-evil" }] }],
      [{ ...first, support_files: [{ path: "tests/one.test.js" }] }],
      [{ ...first, parent_tree: "b".repeat(39) }],
      Array.from({ length: 201 }, (_, index) => ({
        ...first,
        case_id: `git-${index.toString(16).padStart(12, "0")}`,
        commit: `${index.toString(16).padStart(12, "0")}${"a".repeat(28)}`,
      })),
    ]
    for (const cases of badCases) {
      const manifest = join(root, "manifest.json")
      await writeFile(manifest, JSON.stringify({ cases }))
      const result = spawnSync(process.execPath, [fake, manifest, root], { encoding: "utf8" })
      expect(result.status).not.toBe(0)
      expect(result.stdout).toBe("")
      expect(existsSync(marker)).toBe(false)
    }
    expect(() => validateManifest(JSON.parse('{"cases":[{"__proto__":{}}]}'))).toThrow()
  })

  it("stages each case in its own directory and prints no digest", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-isolated-stage-"))
    roots.push(root)
    const fake = await fakeBuilder(root, '#!/bin/sh\nmkdir "$GOPPI_CASES_STAGE_ONLY"\n')
    const [stageFirst, stageSecond] = syntheticCases(root)
    const manifest = join(root, "manifest.json")
    await writeFile(manifest, JSON.stringify({ cases: [stageFirst, stageSecond] }))
    const stage = join(root, "staged")
    const result = spawnSync(process.execPath, [fake, manifest, root], {
      encoding: "utf8",
      env: { ...process.env, GOPPI_CASES_STAGE_ONLY: stage },
    })
    expect(result.status).toBe(0)
    expect(result.stdout).toBe("")
    expect(existsSync(join(stage, stageFirst.case_id))).toBe(true)
    expect(existsSync(join(stage, stageSecond.case_id))).toBe(true)
  })

  it("emits no partial mapping when a later build or physical inspection fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-isolated-atomic-"))
    roots.push(root)
    const [buildFirst, buildSecond] = syntheticCases(root)
    const manifest = join(root, "manifest.json")
    await writeFile(manifest, JSON.stringify({ cases: [buildFirst, buildSecond] }))
    const image = JSON.stringify({
      runner_image_repo_digest: digest,
      verifier_image_repo_digest: digest,
      groups: [],
    })
    const fake = await fakeBuilder(
      root,
      `#!/bin/sh\ncase "$3" in *${buildSecond.case_id}) exit 42;; esac\nprintf '%s\\n' '${image}'\n`,
    )
    const docker = join(root, "docker")
    writeFileSync(docker, "#!/bin/sh\nexit 0\n", { mode: 0o755 })
    const env = { ...process.env, PATH: `${root}:${Reflect.get(process.env, "PATH") ?? ""}` }
    const failedBuild = spawnSync(process.execPath, [fake, manifest, root], {
      encoding: "utf8",
      env,
    })
    expect(failedBuild.status).not.toBe(0)
    expect(failedBuild.stdout).toBe("")
    writeFileSync(
      join(root, "wrapper", "build-and-inspect.sh"),
      `#!/bin/sh\nprintf '%s\\n' '${image}'\n`,
      {
        mode: 0o755,
      },
    )
    writeFileSync(docker, "#!/bin/sh\nexit 41\n", { mode: 0o755 })
    const failedInspect = spawnSync(process.execPath, [fake, manifest, root], {
      encoding: "utf8",
      env,
    })
    expect(failedInspect.status).not.toBe(0)
    expect(failedInspect.stdout).toBe("")
  })
})

async function fakeBuilder(root: string, contents: string) {
  const directory = join(root, "wrapper")
  await mkdir(directory)
  const target = join(directory, "build-isolated.cjs")
  copyFileSync(wrapper, target)
  copyFileSync(
    resolve("docker/goppi-cases/manifest-preflight.cjs"),
    join(directory, "manifest-preflight.cjs"),
  )
  writeFileSync(join(directory, "build-and-inspect.sh"), contents, { mode: 0o755 })
  return target
}

function syntheticCases(root: string) {
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim()
  git("init", "-q")
  git("config", "user.name", "fixture")
  git("config", "user.email", "fixture@example.invalid")
  writeFileSync(join(root, "package.json"), '{"name":"fixture"}\n')
  writeFileSync(join(root, "pnpm-lock.yaml"), 'lockfileVersion: "9.0"\n')
  writeFileSync(join(root, "test.js"), "// base\n")
  git("add", "package.json", "pnpm-lock.yaml", "test.js")
  git("commit", "-qm", "base")
  const baseTree = git("rev-parse", "HEAD^{tree}")
  writeFileSync(join(root, "test.js"), "// first\n")
  git("add", "test.js")
  git("commit", "-qm", "first")
  const firstCommit = git("rev-parse", "HEAD")
  const firstTree = git("rev-parse", "HEAD^{tree}")
  writeFileSync(join(root, "test.js"), "// second\n")
  git("add", "test.js")
  git("commit", "-qm", "second")
  const secondCommit = git("rev-parse", "HEAD")
  return [
    {
      ...first,
      case_id: `git-${firstCommit.slice(0, 12)}`,
      commit: firstCommit,
      parent_tree: baseTree,
    },
    {
      ...second,
      case_id: `git-${secondCommit.slice(0, 12)}`,
      commit: secondCommit,
      parent_tree: firstTree,
    },
  ] as const
}
