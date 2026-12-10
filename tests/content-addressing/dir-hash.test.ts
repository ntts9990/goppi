import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"

import { describe, expect, it } from "vitest"

import {
  calculateDirHash,
  type DirHashFile,
  isDirHashName,
} from "../../src/content-addressing/dir-hash.js"

type Vector = Readonly<{
  files: readonly Readonly<{ name: string; content: string; sha256: string }>[]
  dir_hash: string
  h1: string
  archive_target_dir_hash: string
  rejection_file_sha256: string
  rejections: readonly Readonly<{ case: string; names: readonly string[]; code: string }>[]
}>

const vector = JSON.parse(
  await readFile(
    new URL("../../fixtures/conformance/build-dir-hash/vector.json", import.meta.url),
    "utf8",
  ),
) as Vector
const vectorFiles: readonly DirHashFile[] = vector.files.map(({ name, sha256 }) => ({
  name,
  sha256,
}))

describe("dirHash of a file tree (in-toto DigestSet, Go dirhash Hash1 in hex)", () => {
  it("gives the value coreutils gave for the conformance vector", () => {
    for (const file of vector.files) expect(sha256(file.content)).toBe(file.sha256)
    expect(calculateDirHash(vectorFiles)).toBe(vector.dir_hash)
  })

  it("is Go's h1 value in hex: the vector and the in-toto example convert both ways", () => {
    expect(`h1:${Buffer.from(vector.dir_hash, "hex").toString("base64")}`).toBe(vector.h1)
    expect(Buffer.from(vector.h1.slice(3), "base64").toString("hex")).toBe(vector.dir_hash)
    // digest_set.md: h1:Khu2En+0gcYPZ2kuIihfswbzxv/mIHXgzPZ018Oty48= as hex.
    expect(
      Buffer.from("Khu2En+0gcYPZ2kuIihfswbzxv/mIHXgzPZ018Oty48=", "base64").toString("hex"),
    ).toBe("2a1bb6127fb481c60f67692e22285fb306f3c6ffe62075e0ccf674d7c3adcb8f")
  })

  it("hashes one summary line per file: lowercase hex, two spaces, the name and a line feed", () => {
    const file = { name: "docs/a.md", sha256: sha256("x") }
    expect(calculateDirHash([file])).toBe(sha256(`${file.sha256}  docs/a.md\n`))
    expect(calculateDirHash([])).toBe(sha256(""))
  })

  it("orders lines by the bytes of the names, whatever order the files come in", () => {
    const digest = sha256("same")
    const names = ["a/b", "B", "a.b", "a-b"]
    const expected = sha256(
      ["B", "a-b", "a.b", "a/b"].map((name) => `${digest}  ${name}\n`).join(""),
    )
    expect(calculateDirHash(names.map((name) => ({ name, sha256: digest })))).toBe(expected)
    expect(calculateDirHash([...vectorFiles].reverse())).toBe(vector.dir_hash)
  })

  it("changes with a name alone and with a prefix kept on every name", () => {
    const renamed = vectorFiles.map((file) =>
      file.name === "README.md" ? { ...file, name: "README.txt" } : file,
    )
    expect(calculateDirHash(renamed)).not.toBe(vector.dir_hash)
    // The value of the archive a tarball unpacks to, `package/` included: another target.
    const archive = calculateDirHash(
      vectorFiles.map((file) => ({ ...file, name: `package/${file.name}` })),
    )
    expect(archive).toBe(vector.archive_target_dir_hash)
    expect(archive).not.toBe(vector.dir_hash)
  })

  it.each(vector.rejections.map((rejection) => [rejection.case, rejection] as const))(
    "has no value for %s",
    (_case, rejection) => {
      const files = rejection.names.map((name) => ({ name, sha256: vector.rejection_file_sha256 }))
      expect(() => calculateDirHash(files)).toThrow(rejection.code)
    },
  )

  it("keeps names that only look unusual: a later hyphen, a dot file and a nested node_modules", () => {
    for (const name of ["docs/-a.md", "docs/.keep", "dist/node_modules/zod/index.js", "a..b"])
      expect(isDirHashName(name)).toBe(true)
    const files = ["docs/-a.md", "dist/node_modules/zod/index.js"].map((name) => ({
      name,
      sha256: vector.rejection_file_sha256,
    }))
    expect(calculateDirHash(files)).toMatch(/^[0-9a-f]{64}$/u)
  })

  it("refuses a file digest that is not 64 lowercase hex digits", () => {
    for (const digest of [sha256("x").toUpperCase(), `sha256:${sha256("x")}`, "0".repeat(63)])
      expect(() => calculateDirHash([{ name: "a", sha256: digest }])).toThrow(
        "DIR_HASH_FILE_DIGEST_INVALID",
      )
  })
})

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}
