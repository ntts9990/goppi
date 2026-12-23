import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

import {
  checkMarkers,
  checkWorkflow,
  decodeText,
  formatFinding,
  main,
  parseArguments,
  parseManifest,
  planTree,
} from "../../scripts/public-snapshot.mjs"

const script = fileURLToPath(new URL("../../scripts/public-snapshot.mjs", import.meta.url))
const MANIFEST = "snapshot/manifest.json"

const hostedWorkflow = `name: CI
on: pull_request
permissions:
  contents: read
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`

function manifest(overrides = {}) {
  return {
    schema: "goppi.public_snapshot_manifest.v1",
    overlay_root: "snapshot/overlay/",
    exclude: [
      { path: "snapshot/", reason: "Snapshot sources." },
      { path: "notes/", reason: "Internal notes." },
      { path: "tools/internal.mjs", reason: "Internal tool." },
      { path: ".github/workflows/ci.yml", reason: "Development CI." },
    ],
    overlay: [{ path: ".github/workflows/ci.yml", reason: "Public CI." }],
    binary: [],
    markers: [
      { id: "agent-name", pattern: "\\bquokkabot\\b", flags: "i", reason: "Synthetic bot." },
      { id: "local-path", pattern: "/workstation/[^/\\s\"']+", reason: "Developer paths." },
    ],
    allow: [],
    ...overrides,
  }
}

function git(root, ...args) {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.trim()
}

async function repository(files, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "goppi-snapshot-source-"))
  git(root, "init", "--quiet")
  git(root, "config", "user.email", "snapshot@example.invalid")
  git(root, "config", "user.name", "Snapshot Test")
  const all = {
    [MANIFEST]: `${JSON.stringify(options.manifest ?? manifest(), null, 2)}\n`,
    "snapshot/overlay/.github/workflows/ci.yml": hostedWorkflow,
    ".github/workflows/ci.yml": "runs-on: [self-hosted, linux]\n",
    "notes/plan.md": "internal plan\n",
    "tools/internal.mjs": "export {}\n",
    "tools/run.sh": "#!/bin/sh\necho run\n",
    ...files,
  }
  for (const [path, contents] of Object.entries(all)) {
    await mkdir(dirname(join(root, path)), { recursive: true })
    await writeFile(join(root, path), contents)
  }
  await chmod(join(root, "tools/run.sh"), 0o755)
  for (const [path, target] of Object.entries(options.links ?? {}))
    await symlink(target, join(root, path))
  git(root, "add", "-A")
  git(root, "commit", "--quiet", "-m", "fixture")
  return root
}

async function build(root, rev = "HEAD") {
  const parent = await mkdtemp(join(tmpdir(), "goppi-snapshot-out-"))
  const out = join(parent, "tree")
  const result = await main(
    ["build", "--commit", rev, "--manifest", MANIFEST, "--out", out, "--repo", root],
    root,
  )
  return { out, parent, result }
}

const cleanFiles = {
  "README.md": "See [contributing](CONTRIBUTING.md).\n",
  "CONTRIBUTING.md": "Run the checks.\n",
  "package.json": `${JSON.stringify({ name: "fixture", files: ["dist", "README.md"], scripts: { run: "node tools/public.mjs" } })}\n`,
  "tools/public.mjs": 'import "./helper.mjs"\n',
  "tools/helper.mjs": "export {}\n",
}

test("a clean commit yields the same public tree every time, without excluded files", async (t) => {
  const root = await repository(cleanFiles)
  const first = await build(root)
  const second = await build(root)
  t.after(() =>
    Promise.all([root, first.parent, second.parent].map((path) => rm(path, { recursive: true }))),
  )

  assert.deepEqual(first.result.findings, [])
  assert.equal(first.result.tree_digest, second.result.tree_digest)
  assert.equal(first.result.source_commit, git(root, "rev-parse", "HEAD"))
  assert.deepEqual(first.result.overlay_files, [".github/workflows/ci.yml"])
  assert.equal(await readFile(join(first.out, ".github/workflows/ci.yml"), "utf8"), hostedWorkflow)
  for (const path of ["notes", "snapshot", "tools/internal.mjs", ".git"])
    await assert.rejects(stat(join(first.out, path)), { code: "ENOENT" })
  assert.equal((await stat(join(first.out, "tools/run.sh"))).mode & 0o111, 0o111)
})

test("public files that reach excluded material are reported by path, link, import and package", async (t) => {
  const root = await repository({
    ...cleanFiles,
    "README.md": "See [the plan](notes/plan.md) and notes/plan.md.\n",
    "docs/guide.md": "Read [it](../notes/plan.md#part).\n",
    "tools/public.mjs": 'import "./internal.mjs"\n',
    "package.json": `${JSON.stringify({ name: "fixture", files: ["notes/plan.md"], scripts: { internal: "node tools/internal.mjs" } })}\n`,
  })
  const { parent, result } = await build(root)
  t.after(() => Promise.all([root, parent].map((path) => rm(path, { recursive: true }))))

  const found = result.findings.map(({ check, path, detail }) => `${check} ${path} ${detail}`)
  assert.ok(found.includes("reference README.md names excluded path notes/"))
  assert.ok(found.includes("reference README.md links to excluded notes/plan.md"))
  assert.ok(found.includes("reference docs/guide.md links to excluded notes/plan.md"))
  assert.ok(found.includes("reference tools/public.mjs links to excluded tools/internal.mjs"))
  assert.ok(found.includes("package package.json files entry notes/plan.md matches no public file"))
  assert.ok(found.includes("package package.json script internal runs missing tools/internal.mjs"))
})

test("the CLI exits non-zero for internal markers and accepts only exact reviewed allowances", async (t) => {
  const files = {
    ...cleanFiles,
    "CONTRIBUTING.md": "Ask QuokkaBot. Fixture HOME is /workstation/operator.\n",
  }
  const root = await repository(files, { links: { "docs-link": "/workstation/someone/notes" } })
  const parent = await mkdtemp(join(tmpdir(), "goppi-snapshot-cli-"))
  t.after(() => Promise.all([root, parent].map((path) => rm(path, { recursive: true }))))
  const linkedScript = join(parent, "snapshot.mjs")
  await symlink(script, linkedScript)

  const run = spawnSync(
    process.execPath,
    [
      linkedScript,
      "build",
      "--commit",
      "HEAD",
      "--manifest",
      MANIFEST,
      "--out",
      join(parent, "tree"),
    ],
    { cwd: root, encoding: "utf8" },
  )
  assert.equal(run.status, 1)
  assert.match(run.stderr, /marker\tCONTRIBUTING\.md:1\tagent-name: QuokkaBot/)
  assert.match(run.stderr, /marker\tCONTRIBUTING\.md:1\tlocal-path: \/workstation\/operator/)
  assert.match(run.stderr, /marker\tdocs-link:1\tlocal-path: \/workstation\/someone/)
  assert.equal(JSON.parse(run.stdout).findings, 3)

  const reviewed = parseManifest(
    JSON.stringify(
      manifest({
        allow: [
          {
            path: "CONTRIBUTING.md",
            marker: "local-path",
            match: "/workstation/operator",
            reason: "Synthetic path.",
          },
        ],
      }),
    ),
  )
  const file = { path: "CONTRIBUTING.md", text: "/workstation/operator and /workstation/someone\n" }
  assert.deepEqual(
    checkMarkers([file], reviewed).map((finding) => finding.detail),
    ["local-path: /workstation/someone"],
  )
  assert.deepEqual(
    checkMarkers([{ path: "quokkabot/README.md", text: "" }], reviewed).map(formatFinding),
    ["marker\tquokkabot/README.md\tagent-name: quokkabot in the path"],
  )
  assert.deepEqual(
    checkMarkers(
      [{ path: "a.md", text: "Ask Quokka\u200bBot or ＱｕｏｋｋａＢｏｔ.\n" }],
      reviewed,
    ).map((finding) => finding.detail),
    ["agent-name: QuokkaBot", "agent-name: QuokkaBot"],
  )
  assert.deepEqual(
    checkMarkers([{ path: "logo.png", text: undefined }], reviewed).map(
      (finding) => finding.detail,
    ),
    ["binary file is not declared in the manifest"],
  )
  const withBinary = parseManifest(
    JSON.stringify(manifest({ binary: [{ path: "logo.png", reason: "Reviewed image." }] })),
  )
  assert.deepEqual(checkMarkers([{ path: "logo.png", text: undefined }], withBinary), [])
  assert.equal(decodeText(Buffer.from("\ufeffQuokkaBot", "utf16le")), "QuokkaBot")
})

test("check mode rejects a built tree whose bytes no longer match the commit", async (t) => {
  const root = await repository(cleanFiles)
  const { out, parent } = await build(root)
  t.after(() => Promise.all([root, parent].map((path) => rm(path, { recursive: true }))))
  await writeFile(join(out, "CONTRIBUTING.md"), "Run other checks.\n")
  await chmod(join(out, "tools/run.sh"), 0o644)

  const result = await main(
    ["check", "--commit", "HEAD", "--manifest", MANIFEST, "--tree", out, "--repo", root],
    root,
  )
  assert.deepEqual(
    result.findings.map(({ check, path }) => `${check} ${path}`),
    ["tree CONTRIBUTING.md", "tree tools/run.sh"],
  )
})

test("check-commit accepts only one root commit with exactly the planned files", async (t) => {
  const root = await repository({ ...cleanFiles, ".gitignore": ".goppi/\n" })
  await mkdir(join(root, "fixtures/.goppi"), { recursive: true })
  await writeFile(join(root, "fixtures/.goppi/state.json"), "{}\n")
  git(root, "add", "--force", "fixtures/.goppi/state.json")
  git(root, "commit", "--quiet", "-m", "tracked fixture under an ignored directory")
  const { out, parent, result: built } = await build(root)
  t.after(() => Promise.all([root, parent].map((path) => rm(path, { recursive: true }))))
  const checkCommit = () =>
    main(
      ["check-commit", "--commit", "HEAD", "--manifest", MANIFEST, "--tree", out, "--repo", root],
      root,
    )
  const findings = async () =>
    (await checkCommit()).findings.map(({ path, detail }) => `${path}: ${detail}`)
  git(out, "init", "--quiet")
  git(out, "config", "user.email", "snapshot@example.invalid")
  git(out, "config", "user.name", "Snapshot Test")

  git(out, "add", "--all")
  git(out, "commit", "--quiet", "-m", "snapshot")
  assert.deepEqual(await findings(), [
    "fixtures/.goppi/state.json: planned file is missing from the commit",
  ])

  git(out, "add", "--all", "--force")
  git(out, "commit", "--quiet", "--amend", "-m", "snapshot")
  const result = await checkCommit()
  assert.deepEqual(result.findings, [])
  assert.equal(result.files, result.planned_files)
  assert.equal(result.tree_digest, built.tree_digest)
  assert.equal(result.published_commit, git(out, "rev-parse", "HEAD"))

  await chmod(join(out, "tools/run.sh"), 0o644)
  git(out, "add", "--all", "--force")
  git(out, "commit", "--quiet", "--amend", "-m", "snapshot")
  assert.deepEqual(await findings(), [
    "tools/run.sh: committed mode or content differs from the plan",
  ])

  await chmod(join(out, "tools/run.sh"), 0o755)
  await writeFile(join(out, "CONTRIBUTING.md"), "Run other checks.\n")
  await writeFile(join(out, "extra.txt"), "extra\n")
  git(out, "add", "--all", "--force")
  git(out, "commit", "--quiet", "-m", "later change")
  assert.deepEqual(await findings(), [
    ".: HEAD has a parent; publish one root commit",
    "CONTRIBUTING.md: committed mode or content differs from the plan",
    "extra.txt: committed file is not planned",
  ])
})

test("check-commit reads a published tree and never writes one", () => {
  const base = ["--commit", "HEAD", "--manifest", MANIFEST]
  assert.deepEqual(parseArguments(["check-commit", ...base, "--tree", "out"]), {
    command: "check-commit",
    commit: "HEAD",
    manifest: MANIFEST,
    tree: "out",
  })
  for (const args of [
    ["check-commit", ...base],
    ["check-commit", ...base, "--out", "out"],
    ["check-commit", ...base, "--tree", "out", "--out", "out"],
  ])
    assert.throws(() => parseArguments(args), /Usage:/)
})

test("public workflows must use hosted runners, read-only tokens and safe triggers", () => {
  const check = (text) =>
    checkWorkflow({ path: ".github/workflows/x.yml", text }).map((finding) => finding.detail)
  assert.deepEqual(check(hostedWorkflow), [])
  assert.deepEqual(check(hostedWorkflow.replace("  contents: read", "  contents: write")), [
    "top-level permissions must be read-only",
  ])
  assert.deepEqual(check(hostedWorkflow.replace("permissions:\n  contents: read\n", "")), [
    "missing top-level permissions",
  ])
  assert.deepEqual(
    check(hostedWorkflow.replace("permissions:\n  contents: read", "permissions: {}")),
    [],
  )
  assert.deepEqual(
    check(
      hostedWorkflow
        .replace("on: pull_request", "on: pull_request_target")
        .replace("ubuntu-latest", "[self-hosted, linux]"),
    ),
    [
      "runs-on must name a GitHub-hosted runner image: [self-hosted, linux]",
      "forbidden in public workflows: pull_request_target",
      "forbidden in public workflows: self-hosted",
    ],
  )
  const job = (lines) => `${hostedWorkflow}  publish:\n    runs-on: ubuntu-latest\n${lines}`
  assert.deepEqual(
    check(
      job("    environment: npm\n    permissions:\n      contents: read\n      id-token: write\n"),
    ),
    [],
  )
  assert.deepEqual(check(job("    permissions:\n      id-token: write\n")), [
    "write permission id-token: write is allowed only as id-token: write or contents: write in a job with an environment",
  ])
  // The release job: npm OIDC and the GitHub Release, behind the approval environment.
  assert.deepEqual(
    check(
      job("    environment: npm\n    permissions:\n      contents: write\n      id-token: write\n"),
    ),
    [],
  )
  assert.deepEqual(check(job("    environment: npm\n    permissions: { contents: write }\n")), [])
  assert.deepEqual(check(job("    permissions:\n      contents: write\n")), [
    "write permission contents: write is allowed only as id-token: write or contents: write in a job with an environment",
  ])
  const approvedReadback = `${hostedWorkflow}  publish:\n    needs: [verify, plan, candidate-pairs]\n    if: github.event_name == 'push'\n    environment: npm\n    permissions:\n      id-token: write\n  readback:\n    needs: [verify, publish]\n    if: github.event_name == 'push'\n    permissions:\n      contents: write\n`
  const releaseCheck = (text) =>
    checkWorkflow({ path: ".github/workflows/release.yml", text }).map((finding) => finding.detail)
  assert.deepEqual(releaseCheck(approvedReadback), [])
  assert.deepEqual(
    releaseCheck(approvedReadback.replace("[verify, plan, candidate-pairs]", "[verify, plan]")),
    [
      "write permission contents: write is allowed only as id-token: write or contents: write in a job with an environment",
    ],
  )
  assert.deepEqual(
    releaseCheck(approvedReadback.replace("needs: [verify, publish]", "needs: verify")),
    [
      "write permission contents: write is allowed only as id-token: write or contents: write in a job with an environment",
    ],
  )
  assert.deepEqual(
    releaseCheck(approvedReadback.replace("environment: npm", "environment: other")),
    [
      "write permission contents: write is allowed only as id-token: write or contents: write in a job with an environment",
    ],
  )
  assert.deepEqual(check(approvedReadback), [
    "write permission contents: write is allowed only as id-token: write or contents: write in a job with an environment",
  ])
  assert.deepEqual(check(job("    environment: npm\n    permissions:\n      packages: write\n")), [
    "write permission packages: write is allowed only as id-token: write or contents: write in a job with an environment",
  ])
  assert.ok(
    check(job("    permissions: write-all\n")).includes("forbidden in public workflows: write-all"),
  )
  assert.deepEqual(check(hostedWorkflow.replace("on: pull_request", "on: workflow_run")), [
    "forbidden in public workflows: workflow_run",
  ])
  assert.deepEqual(check(hostedWorkflow.replace("  contents: read", "  id-token: write")), [
    "top-level permissions must be read-only",
  ])
})

test("workflow checks cannot be bypassed by quoting, flow mappings, anchors or step inputs", () => {
  const check = (text) =>
    checkWorkflow({ path: ".github/workflows/x.yml", text }).map((finding) => finding.detail)
  const job = (lines) => `${hostedWorkflow}  publish:\n    runs-on: ubuntu-latest\n${lines}`
  const outsideEnvironment =
    "write permission id-token: write is allowed only as id-token: write or contents: write in a job with an environment"
  assert.deepEqual(check(job('    "permissions":\n      contents: write\n')), [
    "write permission contents: write is allowed only as id-token: write or contents: write in a job with an environment",
  ])
  assert.deepEqual(
    check(
      job(
        "    permissions:\n      id-token: write\n    steps:\n      - uses: a/b@c\n        with:\n          environment: prod\n",
      ),
    ),
    [outsideEnvironment],
  )
  assert.deepEqual(
    check(job("    'environment': npm\n    permissions:\n      id-token: write\n")),
    [],
  )
  assert.deepEqual(
    check(`${hostedWorkflow}  publish: {runs-on: ubuntu-latest, permissions: {contents: write}}\n`),
    ["flow mappings are not allowed in public workflows"],
  )
  assert.deepEqual(check(job("    permissions: *writable\n")), [
    "YAML anchors, aliases and merge keys are not allowed in public workflows",
    "write permission *writable is allowed only as id-token: write or contents: write in a job with an environment",
  ])
  assert.deepEqual(
    check(
      job(
        "    steps:\n      - run: |\n          if true; then { echo ok; }; fi\n          ls *.json 2>&1\n",
      ),
    ),
    [],
  )
})

test("the manifest must explain every exclusion and stay in step with the commit", () => {
  const entries = (paths) => paths.map((path) => ({ mode: "100644", object: "0", path }))
  assert.throws(
    () =>
      parseManifest(JSON.stringify(manifest({ exclude: [{ path: "snapshot/", reason: " " }] }))),
    /needs a one-line reason/,
  )
  assert.throws(
    () => parseManifest(JSON.stringify(manifest({ exclude: [{ path: "notes/", reason: "x" }] }))),
    /overlay root must itself be excluded/,
  )
  assert.throws(
    () =>
      parseManifest(
        JSON.stringify(manifest({ allow: [{ path: "a", marker: "unknown", reason: "x" }] })),
      ),
    /unknown marker/,
  )
  const parsed = parseManifest(JSON.stringify(manifest()))
  assert.throws(
    () => planTree(entries(["snapshot/overlay/.github/workflows/ci.yml", "notes/a.md"]), parsed),
    /exclusion matches no file: tools\/internal\.mjs/,
  )
  assert.throws(
    () =>
      planTree(
        entries([
          "snapshot/overlay/.github/workflows/ci.yml",
          "snapshot/overlay/EXTRA.md",
          "notes/a.md",
          "tools/internal.mjs",
          ".github/workflows/ci.yml",
        ]),
        parsed,
      ),
    /overlay file is not declared in the manifest: EXTRA\.md/,
  )
})

test("an existing output directory is never overwritten", async (t) => {
  const root = await repository(cleanFiles)
  const parent = await mkdtemp(join(tmpdir(), "goppi-snapshot-existing-"))
  t.after(() => Promise.all([root, parent].map((path) => rm(path, { recursive: true }))))
  await assert.rejects(
    main(["build", "--commit", "HEAD", "--manifest", MANIFEST, "--out", parent, "--repo", root]),
    /output already exists/,
  )
})
