import { readFile } from "node:fs/promises"

import { describe, expect, it } from "vitest"

// npm serves @ntts9990/goppi 0.0.2 (2026-12-10). Documents shipped in the package must say how to
// install it rather than describe the release as an unpublished source candidate.
const packageJson = JSON.parse(await readFile("package.json", "utf8")) as { files: string[] }
const packagedDocuments = ["README.md", ...packageJson.files.filter((file) => file.endsWith(".md"))]
const unpublishedClaims = [
  /\bunpublished\b[^\n]*\bcandidate\b/iu,
  /\bhas not been published\b/iu,
  /\bnot (?:yet )?published to npm\b/iu,
  /npm에 공개하지 않은|공개하지 않은 `0\.|공개되지 않았습니다|미출시/u,
]

describe("published package documents", () => {
  it.each(packagedDocuments)("%s does not call the release unpublished", async (path) => {
    const text = await readFile(path, "utf8")
    for (const claim of unpublishedClaims) expect(text).not.toMatch(claim)
  })

  it.each(["README.md", "README.ko.md", "docs/QUICKSTART.md", "docs/QUICKSTART.en.md"])(
    "%s installs the scoped npm package",
    async (path) => {
      expect(await readFile(path, "utf8")).toMatch(/npm install [^\n]*@ntts9990\/goppi\b/u)
    },
  )

  it("lets a bug report name the published npm version", async () => {
    const template = await readFile(".github/ISSUE_TEMPLATE/bug_report.yml", "utf8")
    expect(template).toMatch(/- npm 게시본 @ntts9990\/goppi@\d+\.\d+\.\d+/u)
  })
})
