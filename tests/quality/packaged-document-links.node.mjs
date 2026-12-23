import assert from "node:assert/strict"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, posix } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { assertPackageLinks } from "../e2e/packaged-document-links.mjs"

const root = fileURLToPath(new URL("../..", import.meta.url))
const readFrom = (directory) => (path) => readFileSync(join(directory, path), "utf8")

/** The root files that npm packs whether or not package.json lists them, as npm-packlist has them. */
const alwaysPacked = /^(?:readme|copying|licen[cs]e)(?:\..*[^~$])?$/iu

/**
 * The files that package.json puts in the package, without a build: `dist` is left out, and no
 * document links into it. tests/e2e/package-content-allowlist.mjs checks the packed files.
 */
function packageFiles(directory) {
  const filesUnder = (path) =>
    statSync(join(directory, path)).isDirectory()
      ? readdirSync(join(directory, path)).flatMap((name) => filesUnder(posix.join(path, name)))
      : [path]
  const listed = JSON.parse(readFrom(directory)("package.json")).files.filter((p) => p !== "dist")
  const missing = listed.filter((path) => !existsSync(join(directory, path)))
  assert.ok(
    missing.length === 0,
    `"files" in package.json has no such file or folder: ${missing.join(", ")}. This check reads exact paths, not patterns.`,
  )
  const unlisted = readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && alwaysPacked.test(entry.name))
    .map((entry) => entry.name)
  return [...new Set(["package.json", ...unlisted, ...listed.flatMap(filesUnder)])]
}

/** A package directory that the test removes at its end. */
function packageDirectory(context, files, sources) {
  const directory = mkdtempSync(join(tmpdir(), "goppi-package-links-"))
  context.after(() => rmSync(directory, { recursive: true, force: true }))
  for (const [path, source] of Object.entries({
    "package.json": JSON.stringify({ files }),
    ...sources,
  })) {
    mkdirSync(join(directory, posix.dirname(path)), { recursive: true })
    writeFileSync(join(directory, path), source)
  }
  return directory
}

test("the packaged documents link only to packaged files", () => {
  assertPackageLinks(packageFiles(root), readFrom(root))
})

test("the root documents that npm always packs are checked too", (context) => {
  const directory = packageDirectory(context, ["dist", "docs", "README.ko.md"], {
    "CHANGELOG.md": "",
    "LICENSE.md": "",
    "README.en.md": "[Changes](CHANGELOG.md)\n",
    "README.ko.md": "",
    "README.md~": "",
    "docs/GUIDE.md": "[License](../LICENSE.md)\n",
  })
  assert.deepEqual(packageFiles(directory).sort(), [
    "LICENSE.md",
    "README.en.md",
    "README.ko.md",
    "docs/GUIDE.md",
    "package.json",
  ])
  assert.throws(
    () => assertPackageLinks(packageFiles(directory), readFrom(directory)),
    /^AssertionError.*: README\.en\.md links outside the package: CHANGELOG\.md \(line 1\)\n/u,
  )
})

test("a pattern or a missing path in files fails with the reason", (context) => {
  const directory = packageDirectory(context, ["docs/*.md", "docs/GUIDE.md", "GONE.md"], {
    "docs/GUIDE.md": "",
  })
  assert.throws(() => packageFiles(directory), {
    message:
      '"files" in package.json has no such file or folder: docs/*.md, GONE.md. This check reads exact paths, not patterns.',
  })
})

test("every broken link is named with its line and the remedy", () => {
  const sources = {
    "THIRD_PARTY_NOTICES.md": "The [exchange contract](docs/EXCHANGE_CONTRACT.md) uses them.\n",
    "docs/MEASUREMENT_PROFILES.md":
      "[Notices](../THIRD_PARTY_NOTICES.md)\n\n[design diagnostics](TANGO_DESIGN_DIAGNOSTICS.md)\n\n[half](50%.md)\n",
    // A badge is a link around an image: both addresses count.
    // The second badge lacks its last parenthesis, which must not hide the link in its address.
    "README.md":
      "[![Node.js](https://example.com/badge.svg)](docs/SUPPORT_MATRIX.md)\n[![npm](https://example.com/npm.svg)](https://example.com/[npm](GONE.md)\n",
  }
  assert.throws(() => assertPackageLinks(Object.keys(sources), (path) => sources[path]), {
    message: [
      "THIRD_PARTY_NOTICES.md links outside the package: docs/EXCHANGE_CONTRACT.md (line 1)",
      "docs/MEASUREMENT_PROFILES.md links outside the package: TANGO_DESIGN_DIAGNOSTICS.md (line 3)",
      "docs/MEASUREMENT_PROFILES.md has a link with invalid percent-encoding (write a literal % as %25): 50%.md (line 5)",
      "README.md links outside the package: docs/SUPPORT_MATRIX.md (line 1)",
      "README.md links outside the package: GONE.md (line 2)",
      'Add the file to "files" in package.json only if package users need it. Otherwise use plain text or an absolute URL.',
    ].join("\n"),
  })
})
