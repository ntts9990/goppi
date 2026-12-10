#!/usr/bin/env node
// Build one pair per case with the existing audited builder. Publish the map only
// after every image has passed an inspection by its returned immutable RepoDigest.
const { spawnSync } = require("node:child_process")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const { preflightManifest } = require("./manifest-preflight.cjs")

const builder = path.join(__dirname, "build-and-inspect.sh")
const objectId = /^[a-f0-9]{40}$/u
const caseIdPattern = /^git-[a-f0-9]{12}$/u
const repoDigest = /^[^\s@]+@sha256:[a-f0-9]{64}$/u
const safePath = /^[a-zA-Z0-9_./-]+$/u

function record(value, keys, label) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`)
  }
  if (Object.keys(value).some((key) => !keys.includes(key))) {
    throw new Error(`${label} has an unexpected field`)
  }
  return value
}

function paths(value, label, required) {
  if (!Array.isArray(value) || (required && value.length === 0) || value.length > 64) {
    throw new Error(`${label} must contain ${required ? "1..64" : "0..64"} paths`)
  }
  return value.map((entry) => {
    record(entry, ["path"], label)
    const name = entry.path
    if (
      typeof name !== "string" ||
      name.length === 0 ||
      name.length > 512 ||
      !safePath.test(name) ||
      name.startsWith("-") ||
      name.startsWith("/") ||
      name
        .split("/")
        .some(
          (segment) =>
            segment === "" || segment === "." || segment === ".." || segment.startsWith("-"),
        )
    ) {
      throw new Error(`${label} contains an unsafe path`)
    }
    return name
  })
}

function validateManifest(value) {
  record(value, ["cases"], "manifest")
  if (!Array.isArray(value.cases) || value.cases.length === 0 || value.cases.length > 200) {
    throw new Error("manifest.cases must contain 1..200 cases")
  }
  const seen = new Set()
  for (const item of value.cases) {
    record(item, ["case_id", "commit", "parent_tree", "pinned_tests", "support_files"], "case")
    if (typeof item.case_id !== "string" || !caseIdPattern.test(item.case_id)) {
      throw new Error("case_id must be git- plus twelve lowercase hex characters")
    }
    if (seen.has(item.case_id)) throw new Error(`duplicate case_id: ${item.case_id}`)
    seen.add(item.case_id)
    if (
      typeof item.commit !== "string" ||
      !objectId.test(item.commit) ||
      item.case_id !== `git-${item.commit.slice(0, 12)}` ||
      typeof item.parent_tree !== "string" ||
      !objectId.test(item.parent_tree)
    ) {
      throw new Error(`case ${item.case_id} has invalid Git identities`)
    }
    const pinned = paths(item.pinned_tests, "pinned_tests", true)
    const support =
      item.support_files === undefined ? [] : paths(item.support_files, "support_files", false)
    if (
      support.some(
        (name) => !name.startsWith("tests/") || /\.(test|spec)\.[cm]?[jt]sx?$/u.test(name),
      )
    ) {
      throw new Error(`case ${item.case_id} has an invalid support path`)
    }
    const all = [...pinned, ...support]
    if (new Set(all).size !== all.length)
      throw new Error(`case ${item.case_id} has duplicate paths`)
  }
  return value.cases
}

const inspection = `
const fs = require('node:fs');
const own = process.argv[1];
const siblings = JSON.parse(process.argv[2]);
const names = fs.readdirSync('/cases').sort();
if (names.length !== 1 || names[0] !== own) throw new Error('incorrect /cases membership: ' + names.join(','));
fs.readFileSync('/cases/' + own + '/parent/package.json');
for (const sibling of siblings) {
  try { fs.readFileSync('/cases/' + sibling + '/parent/package.json'); }
  catch (error) { if (error.code === 'ENOENT' || error.code === 'EACCES') continue; throw error; }
  throw new Error('sibling case is readable: ' + sibling);
}
`

function child(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    maxBuffer: 1024 * 1024,
    timeout: options.timeout ?? 30 * 60 * 1000,
    env: options.env ?? process.env,
  })
  if (result.stderr) process.stderr.write(result.stderr)
  if (result.error || result.status !== 0) {
    throw new Error(`${command} failed: ${result.error?.message ?? `exit ${result.status}`}`)
  }
  return result.stdout
}

function inspect(image, own, siblings) {
  child(
    "docker",
    [
      "run",
      "--rm",
      "--network",
      "none",
      "--read-only",
      "--user",
      "65532:65532",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--entrypoint",
      "/usr/local/bin/node",
      image,
      "-e",
      inspection,
      own,
      JSON.stringify(siblings),
    ],
    { timeout: 60_000 },
  )
}

function main(argv) {
  if (argv.length < 2 || argv.length > 3) {
    throw new Error("usage: build-isolated.cjs <manifest.json> <source-repo> [tag-prefix]")
  }
  const [manifestFile, sourceRepo, tagPrefix = "goppi-isolated"] = argv
  if (!/^[a-z0-9][a-z0-9._/-]*$/u.test(tagPrefix) || tagPrefix.length > 80) {
    throw new Error("tag-prefix must be a short Docker-safe repository prefix")
  }
  const stat = fs.statSync(manifestFile)
  if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw new Error("manifest file is too large")
  const cases = validateManifest(JSON.parse(fs.readFileSync(manifestFile, "utf8")))
  preflightManifest({ cases }, sourceRepo)
  const stageRoot = process.env.GOPPI_CASES_STAGE_ONLY
  if (stageRoot !== undefined && (stageRoot.length === 0 || fs.existsSync(stageRoot))) {
    throw new Error("GOPPI_CASES_STAGE_ONLY must name a directory that does not exist")
  }
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "goppi-isolated-manifests-"))
  const caseImages = []
  try {
    if (stageRoot !== undefined) fs.mkdirSync(stageRoot)
    for (const item of cases) {
      const oneManifest = path.join(temporary, `${item.case_id}.json`)
      fs.writeFileSync(oneManifest, JSON.stringify({ cases: [item] }))
      const env =
        stageRoot === undefined
          ? process.env
          : { ...process.env, GOPPI_CASES_STAGE_ONLY: path.join(stageRoot, item.case_id) }
      const output = child(builder, [oneManifest, sourceRepo, `${tagPrefix}-${item.case_id}`], {
        env,
      })
      if (stageRoot !== undefined) {
        if (output !== "") throw new Error("stage-only builder unexpectedly printed image output")
        continue
      }
      const built = record(
        JSON.parse(output),
        ["runner_image_repo_digest", "verifier_image_repo_digest", "groups"],
        "builder output",
      )
      if (
        !repoDigest.test(built.runner_image_repo_digest) ||
        !repoDigest.test(built.verifier_image_repo_digest)
      ) {
        throw new Error("builder returned invalid image RepoDigests")
      }
      const siblings = cases.map(({ case_id }) => case_id).filter((id) => id !== item.case_id)
      inspect(built.runner_image_repo_digest, item.case_id, siblings)
      inspect(built.verifier_image_repo_digest, item.case_id, siblings)
      caseImages.push({
        case_id: item.case_id,
        runner_image_repo_digest: built.runner_image_repo_digest,
        verifier_image_repo_digest: built.verifier_image_repo_digest,
      })
    }
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true })
  }
  if (stageRoot !== undefined) return
  const first = caseImages[0]
  process.stdout.write(
    `${JSON.stringify({
      runner_image_repo_digest: first.runner_image_repo_digest,
      verifier_image_repo_digest: first.verifier_image_repo_digest,
      case_images: caseImages,
    })}\n`,
  )
}

if (require.main === module) {
  try {
    main(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`${error.message}\n`)
    process.exitCode = 1
  }
}

module.exports = { validateManifest, main }
