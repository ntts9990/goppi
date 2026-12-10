import { createHash } from "node:crypto"

/** One file of a tree: its name relative to the tree root and the lowercase hex SHA-256 of its bytes. */
export type DirHashFile = Readonly<{ name: string; sha256: string }>

export class DirHashInputError extends Error {
  readonly name = "DirHashInputError"
  constructor(
    readonly code:
      | "DIR_HASH_NAME_INVALID"
      | "DIR_HASH_NAME_DUPLICATE"
      | "DIR_HASH_PATH_COLLISION"
      | "DIR_HASH_FILE_DIGEST_INVALID",
  ) {
    super(code)
  }
}

const NAME_SEGMENT = /^[A-Za-z0-9._-]+$/u
const SHA256_HEX = /^[0-9a-f]{64}$/u

/**
 * Whether goppi defines a dirHash for a tree holding this name: `/`-separated segments of ASCII
 * letters, digits, `.`, `_` and `-`, none of them `.` or `..`, and a first segment that neither
 * starts with `-` nor is `node_modules`. Within this grammar the in-toto shell command reproduces
 * the value: `xargs` splits no name, `sha256sum` escapes none and reads none as an option.
 */
export function isDirHashName(name: string): boolean {
  const segments = name.split("/")
  const first = segments[0] ?? ""
  return (
    !first.startsWith("-") &&
    first !== "node_modules" &&
    segments.every((segment) => NAME_SEGMENT.test(segment) && segment !== "." && segment !== "..")
  )
}

/**
 * The in-toto DigestSet `dirHash` of a file tree (attestation spec v1, digest_set.md, "Supported
 * algorithms"): Go `golang.org/x/mod/sumdb/dirhash` Hash1 without its `h1:` prefix, in lowercase
 * hex instead of base64. It is the SHA-256 of a summary with one line per file in byte order of the
 * names, each the lowercase hex SHA-256 of the file's bytes, two spaces, the name and a line feed.
 * The names carry no prefix.
 *
 * A tree outside `isDirHashName`, with a name twice, or whose paths would merge on a file system
 * that ignores ASCII case has no value: two names, or a file and a directory on the way to another
 * file, that differ only in case or are the same path. The file and byte limits of a measurement
 * belong to whoever measures; they are not part of the value.
 */
export function calculateDirHash(files: readonly DirHashFile[]): string {
  const paths = new Map<string, Readonly<{ name: string; file: boolean }>>()
  const claim = (name: string, file: boolean) => {
    const folded = name.toLowerCase()
    const prior = paths.get(folded)
    if (prior === undefined) paths.set(folded, { name, file })
    else if (prior.name !== name || prior.file || file)
      throw new DirHashInputError(
        prior.name === name && prior.file && file
          ? "DIR_HASH_NAME_DUPLICATE"
          : "DIR_HASH_PATH_COLLISION",
      )
  }
  for (const { name, sha256 } of files) {
    if (!isDirHashName(name)) throw new DirHashInputError("DIR_HASH_NAME_INVALID")
    if (!SHA256_HEX.test(sha256)) throw new DirHashInputError("DIR_HASH_FILE_DIGEST_INVALID")
    const segments = name.split("/")
    for (let end = 1; end < segments.length; end += 1)
      claim(segments.slice(0, end).join("/"), false)
    claim(name, true)
  }
  // Every name is ASCII, so ordering by UTF-16 code units is the byte order `LC_ALL=C sort` uses.
  const summary = files
    .map(({ name, sha256 }) => ({ name, line: `${sha256}  ${name}\n` }))
    .sort((left, right) => (left.name < right.name ? -1 : 1))
    .map(({ line }) => line)
    .join("")
  return createHash("sha256").update(summary).digest("hex")
}
