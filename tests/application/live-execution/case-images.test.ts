import { execFileSync, spawnSync } from "node:child_process"
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { afterAll, describe, expect, it } from "vitest"

/**
 * The case images install one dependency tree per lockfile group and link each case at the
 * group its own staged bytes determine. These run by default, without Docker, and exercise
 * behaviour rather than source text: the rules in `group-key.cjs` that decide what shares an
 * install, the linking and the in-image assertion against a staged tree, and the real build
 * script staging a real repository as far as it goes before the first `docker build`.
 *
 * What is left for the Docker lane is what only a daemon can answer: that the install
 * succeeds per group and that the built images resolve those links.
 */
const IMAGES = join(process.cwd(), "docker/goppi-cases")
const PROGRAM = join(IMAGES, "group-key.cjs")
const roots: string[] = []

const LOCKFILE = 'lockfileVersion: "9.0"\nimporters:\n  .:\n    dependencies:\n      zod: 3.23.8\n'
const BASE_MANIFEST = {
  name: "goppi",
  version: "0.0.1",
  type: "module",
  scripts: { test: "vitest" },
  engines: { node: ">=20" },
  packageManager: "pnpm@9.15.9",
  dependencies: { zod: "^3.0.0" },
  devDependencies: { vitest: "^4.0.0" },
}
const CASE_IDS = ["git-aaaaaaaaaaaa", "git-bbbbbbbbbbbb", "git-cccccccccccc"] as const

type Install = Readonly<{ case_id: string; group: string; lockfile_sha256: string }>

afterAll(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true })
})

/**
 * The three cases that stage a real repository each build one through the git binary --
 * an init and six commits -- and then run the real build script over it. The timeout allows
 * room for process startup and builds on a busy runner. The 45 s
 * is deliberately not the publication scan's own 30 s stop, so a stalled scan surfaces as
 * its own named error rather than racing this timeout.
 */
describe("goppi case images", { timeout: 45_000 }, () => {
  it("keeps cases that differ only outside the install in one group", () => {
    const shared = caseDirectory(BASE_MANIFEST)
    // Cases in one lockfile group can pin a Node for
    // lifecycle scripts and a tighter engines range. Neither can change what
    // `--frozen-lockfile --ignore-scripts` installs, so neither may split the group.
    const incidental = caseDirectory({
      ...BASE_MANIFEST,
      version: "0.0.2",
      scripts: { test: "vitest --run" },
      engines: { node: "24.x" },
      pnpm: { executionEnv: { nodeVersion: "24.20.0" } },
    })

    expect(groupKey(incidental)).toBe(groupKey(shared))
  })

  it("opens a new group for anything that can change the installed tree", () => {
    const keys = [
      caseDirectory(BASE_MANIFEST),
      caseDirectory({ ...BASE_MANIFEST, pnpm: { overrides: { zod: "3.23.8" } } }),
      caseDirectory({ ...BASE_MANIFEST, dependencies: { zod: "^3.0.0", yaml: "^2.0.0" } }),
      caseDirectory({ ...BASE_MANIFEST, packageManager: "pnpm@9.12.0" }),
      caseDirectory(BASE_MANIFEST, `${LOCKFILE}# drift\n`),
    ].map(groupKey)

    expect(new Set(keys).size).toBe(keys.length)
  })

  it("refuses a case whose parent tree carries an install input it cannot stage", () => {
    // A group directory holds a manifest and a lockfile, so any of these would be dropped
    // on the way into the image and the group tree would not be the tree that commit
    // produces. `.npmrc` is the sharpest of the three: one line moves the whole layout.
    for (const name of [".npmrc", "pnpm-workspace.yaml", ".pnpmfile.cjs"]) {
      const directory = caseDirectory(BASE_MANIFEST)
      writeFileSync(join(directory, name), "node-linker=hoisted\n")

      expect(() => groupKey(directory)).toThrow(/cannot be reproduced/u)
    }
  })

  it("refuses symlinked or nonregular install inputs before reading outside bytes", () => {
    for (const name of ["pnpm-lock.yaml", "package.json"]) {
      const directory = caseDirectory(BASE_MANIFEST)
      const canary = join(temporaryRoot(), "outside-canary")
      writeFileSync(canary, name === "package.json" ? '{"name":"outside"}\n' : LOCKFILE)
      unlinkSync(join(directory, name))
      symlinkSync(canary, join(directory, name))
      expect(() => groupKey(directory)).toThrow(/regular file|symlink/u)
    }
    const directory = caseDirectory(BASE_MANIFEST)
    unlinkSync(join(directory, "pnpm-lock.yaml"))
    mkdirSync(join(directory, "pnpm-lock.yaml"))
    expect(() => groupKey(directory)).toThrow(/regular file/u)
  })

  it("keeps a __proto__ dependency key in the group identity", () => {
    const ordinary = caseDirectory({ ...BASE_MANIFEST, dependencies: {} })
    const unusual = caseDirectory({
      ...BASE_MANIFEST,
      dependencies: JSON.parse('{"__proto__":{"zod":"3.23.8"}}'),
    })
    expect(groupKey(unusual)).not.toBe(groupKey(ordinary))
    const groups = temporaryRoot()
    const key = stage(CASE_IDS[0], unusual, groups)
    const staged = JSON.parse(readFileSync(join(groups, key, "package.json"), "utf8")) as {
      dependencies: Record<string, unknown>
    }
    expect(Object.hasOwn(staged.dependencies, "__proto__")).toBe(true)
    const pnpmOrdinary = caseDirectory({ ...BASE_MANIFEST, pnpm: {} })
    const pnpmUnusual = caseDirectory({
      ...BASE_MANIFEST,
      pnpm: JSON.parse('{"__proto__":{"nodeLinker":"hoisted"}}'),
    })
    expect(groupKey(pnpmUnusual)).not.toBe(groupKey(pnpmOrdinary))
  })

  it("keys the manifest fields that can change the install", () => {
    const base = groupKey(caseDirectory(BASE_MANIFEST))
    const keys = [
      { dependenciesMeta: { zod: { injected: true } } },
      { overrides: { zod: "3.23.8" } },
      { peerDependenciesMeta: { zod: { optional: true } } },
      { resolutions: { zod: "3.23.8" } },
      { optionalDependencies: { yaml: "^2.0.0" } },
      { peerDependencies: { zod: "^3.0.0" } },
    ].map((extra) => groupKey(caseDirectory({ ...BASE_MANIFEST, ...extra })))

    expect(new Set([base, ...keys]).size).toBe(keys.length + 1)
  })

  it("stages a group manifest that belongs to no member and hashes back to the group", async () => {
    const groups = temporaryRoot()
    const first = caseDirectory(BASE_MANIFEST)
    const second = caseDirectory({ ...BASE_MANIFEST, version: "9.9.9", engines: { node: "24.x" } })

    const key = stage(CASE_IDS[0], first, groups)
    expect(stage(CASE_IDS[1], second, groups)).toBe(key)

    const manifest = JSON.parse(await readFile(join(groups, key, "package.json"), "utf8"))
    // Neither member's identity nor its engines governs the install.
    expect(manifest).toEqual({
      name: "goppi-cases-lockfile-group",
      private: true,
      version: "0.0.0",
      dependencies: BASE_MANIFEST.dependencies,
      devDependencies: BASE_MANIFEST.devDependencies,
      packageManager: BASE_MANIFEST.packageManager,
    })
    expect(await readFile(join(groups, key, "pnpm-lock.yaml"), "utf8")).toBe(LOCKFILE)
    expect(groupKey(join(groups, key))).toBe(key)
  })

  it("links each case at its own group and refuses a group the image never installed", () => {
    const image = stagedImage()
    const [firstGroup, secondGroup] = readdirSync(image.groups).sort()
    if (firstGroup === undefined || secondGroup === undefined) throw new Error("two groups staged")

    mkdirSync(join(image.groups, firstGroup, "node_modules"))
    expect(() => run(["link", image.cases, image.groups])).toThrow(/did not install/u)
    mkdirSync(join(image.groups, secondGroup, "node_modules"))
    run(["link", image.cases, image.groups])

    const installs = verify(image.cases)
    expect(installs.map((install) => install.case_id)).toEqual([...CASE_IDS])
    // The two cases that differ only in engines share an install; the third does not.
    expect(installs[1]?.group).toBe(installs[0]?.group)
    expect(installs[2]?.group).not.toBe(installs[0]?.group)
  })

  it("refuses a case that resolves an install its own bytes did not determine", () => {
    const image = stagedImage()
    for (const key of readdirSync(image.groups)) mkdirSync(join(image.groups, key, "node_modules"))
    run(["link", image.cases, image.groups])
    const installs = verify(image.cases)
    const foreign = installs[2]?.group
    if (foreign === undefined) throw new Error("three cases installed")

    const link = join(image.cases, CASE_IDS[0], "node_modules")
    unlinkSync(link)
    symlinkSync(join(image.groups, foreign, "node_modules"), link)

    expect(() => verify(image.cases)).toThrow(/determines lockfile group/u)
  })

  it("verifies installs through the piped invocation the build runs inside the image", () => {
    const image = stagedImage()
    for (const key of readdirSync(image.groups)) mkdirSync(join(image.groups, key, "node_modules"))
    run(["link", image.cases, image.groups])

    // Byte for byte what assert_case_installs sends: the file, then the call, on stdin.
    const accepted = pipeToNode(`verifyCaseInstalls(${JSON.stringify(image.cases)})`)

    expect(accepted).toEqual({ status: 0, stdout: "", stderr: "" })

    const installs = JSON.parse(
      pipeToNode(
        `process.stdout.write(JSON.stringify(verifyCaseInstalls(${JSON.stringify(image.cases)})))`,
      ).stdout,
    ) as readonly Install[]
    expect(installs.map((install) => install.case_id)).toEqual([...CASE_IDS])

    // The refusal has to come from the appended call rather than from the dispatch block:
    // a stdin script passes no mode, so reaching the dispatch at all would report an
    // unknown mode and the last separation check would silently stop checking anything.
    const link = join(image.cases, CASE_IDS[0], "node_modules")
    const foreign = installs[2]?.group
    if (foreign === undefined) throw new Error("three cases installed")
    unlinkSync(link)
    symlinkSync(join(image.groups, foreign, "node_modules"), link)

    const refused = pipeToNode(`verifyCaseInstalls(${JSON.stringify(image.cases)})`)

    expect(refused.status).not.toBe(0)
    expect(refused.stderr).toContain("determines lockfile group")
    expect(refused.stderr).not.toContain("unknown mode")
  })

  it("stages one install per lockfile group from a real source repository", async () => {
    const repository = sourceRepository()
    const staged = join(temporaryRoot(), "context")

    const printed = stageContext(repository.manifest, repository.root, staged)

    // Nothing is built, so nothing may be printed that a caller could mistake for a result.
    expect(printed).toBe("")
    const map = readGroupMap(staged)
    expect(map.get("git-aaaaaaaaaaaa")).toBe(map.get("git-bbbbbbbbbbbb"))
    expect(map.get("git-cccccccccccc")).not.toBe(map.get("git-aaaaaaaaaaaa"))
    expect(readdirSync(join(staged, "groups")).sort()).toEqual([...new Set(map.values())].sort())
    // The material each image is built from: the parent tree and the head test bytes.
    expect(
      await readFile(join(staged, "cases/git-aaaaaaaaaaaa/parent/src/a.ts"), "utf8"),
    ).toContain("export const a = 1")
    expect(
      await readFile(join(staged, "cases/git-aaaaaaaaaaaa/verifier-tests/tests/a.test.ts"), "utf8"),
    ).toContain("head")
  })

  it("refuses traversing case IDs before creating a staging directory", () => {
    const repository = sourceRepository()
    const manifest = JSON.parse(readFileSync(repository.manifest, "utf8"))
    manifest.cases[0].case_id = "../../escaped"
    writeFileSync(repository.manifest, JSON.stringify(manifest))
    const outer = temporaryRoot()
    const staged = join(outer, "context")
    const attempt = spawnSync(
      join(IMAGES, "build-and-inspect.sh"),
      [repository.manifest, repository.root],
      {
        encoding: "utf8",
        env: { ...process.env, GOPPI_CASES_STAGE_ONLY: staged },
      },
    )
    expect(attempt.status).not.toBe(0)
    expect(attempt.stdout).toBe("")
    expect(readdirSync(outer)).toEqual([])
  })

  it("refuses an unrelated parent tree before staging any case", () => {
    const repository = sourceRepository()
    const manifest = JSON.parse(readFileSync(repository.manifest, "utf8"))
    const foreignTree = execFileSync("git", ["-C", repository.root, "rev-parse", "HEAD^{tree}"], {
      encoding: "utf8",
    }).trim()
    manifest.cases[2].parent_tree = foreignTree
    writeFileSync(repository.manifest, JSON.stringify(manifest))
    const outer = temporaryRoot()
    const staged = join(outer, "context")
    const attempt = spawnSync(
      join(IMAGES, "build-and-inspect.sh"),
      [repository.manifest, repository.root],
      {
        encoding: "utf8",
        env: { ...process.env, GOPPI_CASES_STAGE_ONLY: staged },
      },
    )
    expect(attempt.status).not.toBe(0)
    expect(attempt.stdout).toBe("")
    expect(readdirSync(outer)).toEqual([])
  })

  it("refuses an archived symlink lockfile without copying outside canary bytes", () => {
    const outer = temporaryRoot()
    const source = join(outer, "source")
    mkdirSync(source)
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", source, ...args], { encoding: "utf8" }).trim()
    git("init", "-q")
    git("config", "user.name", "fixture")
    git("config", "user.email", "fixture@example.invalid")
    mkdirSync(join(source, "tests"))
    const canary = join(outer, "outside-canary")
    writeFileSync(canary, LOCKFILE)
    writeFileSync(join(source, "package.json"), `${JSON.stringify(BASE_MANIFEST)}\n`)
    symlinkSync(canary, join(source, "pnpm-lock.yaml"))
    writeFileSync(join(source, "tests/a.test.ts"), "// parent\n")
    git("add", "--all")
    git("commit", "-qm", "parent")
    const parentTree = git("rev-parse", "HEAD^{tree}")
    writeFileSync(join(source, "tests/a.test.ts"), "// head\n")
    git("add", "--all")
    git("commit", "-qm", "head")
    const commit = git("rev-parse", "HEAD")
    const manifest = join(outer, "manifest.json")
    writeFileSync(
      manifest,
      JSON.stringify({
        cases: [
          {
            case_id: `git-${commit.slice(0, 12)}`,
            commit,
            parent_tree: parentTree,
            pinned_tests: ["tests/a.test.ts"],
          },
        ],
      }),
    )
    const staged = join(outer, "context")
    const attempt = spawnSync(join(IMAGES, "build-and-inspect.sh"), [manifest, source], {
      encoding: "utf8",
      env: { ...process.env, GOPPI_CASES_STAGE_ONLY: staged },
    })
    expect(attempt.status).not.toBe(0)
    expect(attempt.stdout).toBe("")
    expect(attempt.stderr).toMatch(/regular file|symlink/u)
    expect(readFileSync(canary, "utf8")).toBe(LOCKFILE)
    expect(readdirSync(join(staged, "groups"))).toEqual([])
  })

  it("retains safe legacy string paths and unrelated manifest metadata", () => {
    const repository = sourceRepository()
    const manifest = JSON.parse(readFileSync(repository.manifest, "utf8"))
    manifest.schema = "legacy-pilot"
    manifest.cases[0].pinned_tests = ["tests/a.test.ts"]
    manifest.cases[0].metadata = { reviewer: "fixture" }
    writeFileSync(repository.manifest, JSON.stringify(manifest))
    const staged = join(temporaryRoot(), "context")
    expect(stageContext(repository.manifest, repository.root, staged)).toBe("")
    expect(
      readFileSync(join(staged, "cases", CASE_IDS[0], "verifier-tests/tests/a.test.ts"), "utf8"),
    ).toContain("head")
  })

  it("records the manifest that governed each staged group", async () => {
    const repository = sourceRepository()
    const staged = join(temporaryRoot(), "context")

    stageContext(repository.manifest, repository.root, staged)

    const record = JSON.parse(await readFile(join(staged, "groups.json"), "utf8")) as readonly {
      group: string
      lockfile_sha256: string
      manifest: Record<string, unknown>
      cases: readonly string[]
    }[]
    const shared = record.find((entry) => entry.cases.length === 2)
    if (shared === undefined) throw new Error("two cases share a group")
    // The record names the synthesised manifest, and it holds no member's engines or
    // execution environment.
    expect(shared.cases).toEqual(["git-aaaaaaaaaaaa", "git-bbbbbbbbbbbb"])
    expect(shared.manifest).toEqual({
      dependencies: BASE_MANIFEST.dependencies,
      devDependencies: BASE_MANIFEST.devDependencies,
      packageManager: BASE_MANIFEST.packageManager,
    })
    expect(
      JSON.parse(await readFile(join(staged, "groups", shared.group, "package.json"), "utf8")),
    ).toMatchObject({ name: "goppi-cases-lockfile-group", ...shared.manifest })
  })

  it("refuses a case whose parent tree stages no lockfile", () => {
    const repository = sourceRepository({ lockfile: false })
    const staged = join(temporaryRoot(), "context")

    let failure: Readonly<{ status: number | null; stderr: string }> | null = null
    try {
      stageContext(repository.manifest, repository.root, staged)
    } catch (cause) {
      failure = cause as Readonly<{ status: number | null; stderr: string }>
    }

    if (failure === null) throw new Error("staging must refuse a case with no lockfile")
    expect(failure.status).not.toBe(0)
    expect(failure.stderr).toContain("cannot be grouped")
  })

  it("keeps the group installs in both derived images and the build tool out of them", async () => {
    // Only a Docker build can show this, so the Dockerfiles are read instead: the installs
    // sit beside /cases and must travel with it, and the program that created the links is
    // a build tool that must not.
    for (const name of ["runner.Dockerfile", "verifier.Dockerfile"]) {
      const derived = await readFile(join(IMAGES, name), "utf8")
      expect(derived).toContain("COPY --from=cases /groups /groups")
      expect(derived).not.toContain("group-key.cjs")
    }
  })
})

/**
 * Runs the real build script as far as it goes without a Docker daemon: it stages the whole
 * context, applies every pre-build refusal, and stops before the first `docker build`.
 * Returns whatever reached stdout, which must stay empty because nothing was built.
 */
function stageContext(manifest: string, repository: string, staged: string): string {
  return execFileSync(join(IMAGES, "build-and-inspect.sh"), [manifest, repository], {
    encoding: "utf8",
    stdio: "pipe",
    env: {
      ...process.env,
      GOPPI_CASES_STAGE_ONLY: staged,
      PATH: `${dirname(process.execPath)}:${process.env["PATH"] ?? ""}`,
    },
  })
}

function readGroupMap(staged: string): ReadonlyMap<string, string> {
  const rows = readFileSync(join(staged, "group-map.tsv"), "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => line.split("\t"))
  return new Map(rows.map(([group, caseId]) => [caseId ?? "", group ?? ""]))
}

/**
 * A source repository with three cases in two lockfile groups: the first two differ only in
 * fields that cannot change the install, the third changes a dependency. Each case is a
 * commit whose parent is the material the image stages.
 */
function sourceRepository(options: Readonly<{ lockfile?: boolean }> = {}): Readonly<{
  root: string
  manifest: string
}> {
  const root = temporaryRoot()
  const git = (...args: readonly string[]) =>
    execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: "pipe" })
  git("init", "--quiet", ".")
  git("config", "user.email", "cases@localhost")
  git("config", "user.name", "cases")
  mkdirSync(join(root, "src"))
  mkdirSync(join(root, "tests"))
  const manifests = [
    BASE_MANIFEST,
    { ...BASE_MANIFEST, engines: { node: "24.x" }, pnpm: { executionEnv: { nodeVersion: "24" } } },
    { ...BASE_MANIFEST, dependencies: { zod: "^3.0.0", yaml: "^2.0.0" } },
  ]
  const cases: { case_id: string; commit: string; parent_tree: string; pinned_tests: unknown }[] =
    []
  for (const [index, caseId] of CASE_IDS.entries()) {
    const manifest = manifests[index]
    if (manifest === undefined) throw new Error("one manifest per case")
    writeFileSync(join(root, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`)
    if (options.lockfile !== false) writeFileSync(join(root, "pnpm-lock.yaml"), LOCKFILE)
    writeFileSync(join(root, "src/a.ts"), `export const a = ${index + 1}\n`)
    writeFileSync(join(root, "tests/a.test.ts"), "// parent\n")
    git("add", "--all")
    git("commit", "--quiet", "--message", `parent ${caseId}`)
    const parentTree = git("rev-parse", "HEAD^{tree}").trim()
    writeFileSync(join(root, "src/a.ts"), `export const a = ${index + 1}0\n`)
    writeFileSync(join(root, "tests/a.test.ts"), "// head\n")
    git("add", "--all")
    git("commit", "--quiet", "--message", `head ${caseId}`)
    cases.push({
      case_id: caseId,
      commit: git("rev-parse", "HEAD").trim(),
      parent_tree: parentTree,
      pinned_tests: [{ path: "tests/a.test.ts" }],
    })
  }
  const manifestPath = join(temporaryRoot(), "manifest.json")
  writeFileSync(manifestPath, JSON.stringify({ cases }))
  return { root, manifest: manifestPath }
}

/**
 * Feeds the program and one appended call to `node -`, the way assert_case_installs does it
 * inside the image. Nothing is interpolated by a shell on the way, and no mode is passed.
 */
function pipeToNode(
  call: string,
): Readonly<{ status: number | null; stdout: string; stderr: string }> {
  const result = spawnSync(process.execPath, ["-"], {
    input: `${readFileSync(PROGRAM, "utf8")}\n${call}\n`,
    encoding: "utf8",
  })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

function run(args: readonly string[]): string {
  return execFileSync(process.execPath, [PROGRAM, ...args], { encoding: "utf8", stdio: "pipe" })
}

function groupKey(directory: string): string {
  const [key] = run(["key", directory]).split("\n")
  if (key === undefined) throw new Error("group-key.cjs printed no key")
  return key
}

function stage(caseId: string, directory: string, groups: string): string {
  return run(["stage", caseId, directory, groups])
}

function verify(cases: string): readonly Install[] {
  return JSON.parse(run(["verify", cases])) as readonly Install[]
}

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "goppi-case-images-"))
  roots.push(root)
  return root
}

function caseDirectory(manifest: Readonly<Record<string, unknown>>, lockfile = LOCKFILE): string {
  const root = temporaryRoot()
  writeFileSync(join(root, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`)
  writeFileSync(join(root, "pnpm-lock.yaml"), lockfile)
  return root
}

/**
 * A staged build context: three cases in two groups, where the first two differ only in
 * fields that cannot change the install.
 */
function stagedImage(): Readonly<{ cases: string; groups: string }> {
  const root = temporaryRoot()
  const cases = join(root, "cases")
  const groups = join(root, "groups")
  mkdirSync(groups)
  const manifests = [
    BASE_MANIFEST,
    { ...BASE_MANIFEST, engines: { node: "24.x" }, pnpm: { executionEnv: { nodeVersion: "24" } } },
    { ...BASE_MANIFEST, dependencies: { zod: "^3.0.0", yaml: "^2.0.0" } },
  ]
  for (const [index, caseId] of CASE_IDS.entries()) {
    const parent = join(cases, caseId, "parent")
    mkdirSync(parent, { recursive: true })
    const manifest = manifests[index]
    if (manifest === undefined) throw new Error("one manifest per case")
    writeFileSync(join(parent, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`)
    writeFileSync(join(parent, "pnpm-lock.yaml"), LOCKFILE)
    stage(caseId, parent, groups)
  }
  return { cases, groups }
}
