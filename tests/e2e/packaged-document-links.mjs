import assert from "node:assert/strict"
import { posix } from "node:path"

const remedy =
  'Add the file to "files" in package.json only if package users need it. Otherwise use plain text or an absolute URL.'

/** Every Markdown and HTML document in the package links only to files in the package. */
export function assertPackageLinks(packagePaths, readSource) {
  const shipped = new Set(packagePaths)
  assertNoProblems(
    packagePaths
      .filter((path) => /\.(?:md|html)$/iu.test(path))
      .flatMap((document) => linkProblems(document, readSource(document), shipped)),
  )
}

/** The same check for one document. */
export function assertPackagedDocumentLinks(document, source, packagePaths) {
  assertNoProblems(linkProblems(document, source, packagePaths))
}

function assertNoProblems(problems) {
  assert.ok(problems.length === 0, [...problems, remedy].join("\n"))
}

/**
 * Inline Markdown links, also around an image, and quoted HTML href/src/single-URL srcset in shipped
 * docs. Reference definitions, an address with a title or a space and unquoted HTML attributes are
 * not read. Other addresses in angle brackets, and package addresses with a parenthesis, always fail.
 */
function linkProblems(document, source, packagePaths) {
  const problems = []
  const line = (index) => source.slice(0, index).split("\n").length
  const check = (target, index) => {
    const problem = addressProblem(document, target, packagePaths)
    if (problem) problems.push(`${document} ${problem}: ${target} (line ${line(index)})`)
  }
  // The lookahead reads every address by itself, so a broken link cannot hide the next one.
  for (const match of source.matchAll(/\](?=\(([^)\s]+)\))/dgu)) {
    check(match[1], match.indices[1][0])
  }
  for (const match of source.matchAll(/\s(?:href|src)\s*=\s*(["'])([\s\S]*?)\1/dgiu)) {
    check(match[2].trim(), match.indices[2][0])
  }
  for (const match of source.matchAll(/\ssrcset\s*=\s*(["'])([\s\S]*?)\1/dgiu)) {
    const candidate = match[2].trim()
    const index = match.indices[2][0]
    if (candidate.includes(",")) {
      problems.push(`${document} has unsupported srcset (line ${line(index)})`)
    } else {
      check(candidate.split(/\s+/u)[0], index)
    }
  }
  return problems
}

function addressProblem(document, target, packagePaths) {
  if (!target || target.startsWith("#") || target.startsWith("//")) return
  if (/^[a-z][a-z0-9+.-]*:/iu.test(target)) return
  const fileTarget = target.split(/[?#]/u)[0]
  if (!fileTarget) return
  const outside = "links outside the package"
  if (fileTarget.startsWith("/")) return outside
  let path
  try {
    path = decodeURI(fileTarget)
  } catch {
    return "has a link with invalid percent-encoding (write a literal % as %25)"
  }
  if (!packagePaths.has(posix.normalize(posix.join(posix.dirname(document), path)))) return outside
}
