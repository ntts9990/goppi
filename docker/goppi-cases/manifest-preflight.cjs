"use strict"

// Shared, read-only preflight for the historical shared-image builder and the
// isolated builder. Nothing reaches a staging directory before all entries pass.
const { execFileSync } = require("node:child_process")
const fs = require("node:fs")

const objectId = /^[a-f0-9]{40}$/u
const caseId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,1023}$/u
const safePath = /^[A-Za-z0-9_./@+-]+$/u

function paths(value, label, required) {
  if (!Array.isArray(value) || (required && value.length === 0) || value.length > 64) {
    throw new Error(`${label} must contain ${required ? "1..64" : "0..64"} paths`)
  }
  return value.map((entry) => {
    const name = typeof entry === "string" ? entry : entry?.path
    if (
      typeof name !== "string" ||
      name.length === 0 ||
      name.length > 512 ||
      !safePath.test(name) ||
      name.startsWith("/") ||
      name
        .split("/")
        .some((part) => part === "" || part === "." || part === ".." || part.startsWith("-"))
    ) {
      throw new Error(`${label} contains an unsafe path`)
    }
    return name
  })
}

function preflightManifest(manifest, sourceRepo) {
  if (
    manifest === null ||
    typeof manifest !== "object" ||
    !Array.isArray(manifest.cases) ||
    manifest.cases.length === 0 ||
    manifest.cases.length > 200
  ) {
    throw new Error("manifest.cases must contain 1..200 cases")
  }
  const seen = new Set()
  const rows = []
  for (const item of manifest.cases) {
    if (
      item === null ||
      typeof item !== "object" ||
      Array.isArray(item) ||
      typeof item.case_id !== "string" ||
      !caseId.test(item.case_id) ||
      item.case_id === "." ||
      item.case_id === ".."
    ) {
      throw new Error("case_id must be a safe single path segment")
    }
    if (seen.has(item.case_id)) throw new Error(`duplicate case_id: ${item.case_id}`)
    seen.add(item.case_id)
    if (
      typeof item.commit !== "string" ||
      !objectId.test(item.commit) ||
      typeof item.parent_tree !== "string" ||
      !objectId.test(item.parent_tree)
    ) {
      throw new Error(`case ${item.case_id} has invalid Git object identities`)
    }
    const pinned = paths(item.pinned_tests, "pinned_tests", true)
    const support =
      item.support_files === undefined ? [] : paths(item.support_files, "support_files", false)
    if (new Set([...pinned, ...support]).size !== pinned.length + support.length) {
      throw new Error(`case ${item.case_id} has repeated measurement paths`)
    }
    let parentTree
    try {
      parentTree = execFileSync(
        "git",
        ["-C", sourceRepo, "rev-parse", "--verify", `${item.commit}^1^{tree}`],
        {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 10_000,
          maxBuffer: 4096,
        },
      ).trim()
    } catch (cause) {
      throw new Error(`case ${item.case_id} has no readable first-parent tree`, { cause })
    }
    if (parentTree !== item.parent_tree) {
      throw new Error(`case ${item.case_id} parent_tree does not match commit first parent`)
    }
    rows.push(
      [item.case_id, item.commit, item.parent_tree, pinned.join(" "), support.join(" ")].join("\t"),
    )
  }
  return rows
}

if (require.main === module) {
  try {
    if (process.argv.length !== 4)
      throw new Error("usage: manifest-preflight.cjs <manifest.json> <source-repo>")
    const file = process.argv[2]
    const stat = fs.statSync(file)
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024)
      throw new Error("manifest is not a bounded regular file")
    const rows = preflightManifest(JSON.parse(fs.readFileSync(file, "utf8")), process.argv[3])
    process.stdout.write(`${rows.join("\n")}\n`)
  } catch (cause) {
    process.stderr.write(`${cause.message}\n`)
    process.exitCode = 1
  }
}

module.exports = { preflightManifest }
