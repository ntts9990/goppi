import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../..", import.meta.url))
const read = (path) => readFileSync(join(root, path), "utf8")
const remedy =
  'The interactive zsh of macOS does not read "#" as a comment in a pasted command. Move the comment into the text, or split the block. If the block is output, mark it as "text".'

/** README files, packaged Markdown and the documents that a README links to. */
function userDocuments() {
  const listed = JSON.parse(read("package.json")).files.filter((path) => path !== "dist")
  const packed = execFileSync("git", ["ls-files", "-z", "--", "README*.md", ...listed], {
    cwd: root,
    encoding: "utf8",
  })
    .split("\0")
    .filter((path) => path.endsWith(".md"))
  const linked = packed
    .filter((path) => /^README[^/]*$/u.test(path))
    .flatMap((path) => [
      ...read(path).matchAll(
        /\]\((?:https:\/\/github\.com\/ntts9990\/goppi\/blob\/main\/|\.\/)?([\w./-]+\.md)(?:#[^)]*)?\)/gu,
      ),
    ])
    .map((match) => match[1])
  return [...new Set([...packed, ...linked])]
}

/** `document:line: text` for each shell comment in a fenced shell block or a block without a language. */
function shellComments(document, source) {
  const problems = []
  let fence
  let shell
  for (const [index, line] of source.split("\n").entries()) {
    const mark = /^[\s>]*(`{3,}|~{3,})\s*([^\s`]*)/u.exec(line)
    if (fence) {
      if (mark?.[1].startsWith(fence) && !mark[2]) fence = undefined
      else if (shell?.(line)) problems.push(`${document}:${index + 1}: ${line.trim()}`)
    } else if (mark) {
      fence = mark[1]
      shell = /^(?:sh|bash|zsh|shell|console|)$/iu.test(mark[2]) ? commentReader() : undefined
    }
  }
  return problems
}

/** Reads one block line by line. Quoted text and here-documents are not comments. */
function commentReader() {
  let quote = ""
  let hereDocument
  return (line) => {
    if (hereDocument) {
      if (line.trim() === hereDocument) hereDocument = undefined
      return false
    }
    for (let at = 0; at < line.length; at += 1) {
      const character = line[at]
      if (character === "\\" && quote !== "'") at += 1
      else if (quote) quote = character === quote ? "" : quote
      else if (character === "'" || character === '"') quote = character
      else if (character === "#" && /^$|[\s;&|(]/u.test(line[at - 1] ?? "")) return true
    }
    if (!quote) hereDocument = /(?<!<)<<-?\s*(["']?)([A-Za-z_]\w*)\1/u.exec(line)?.[2]
    return false
  }
}

test("a shell block in a user document has no comment that breaks when it is pasted into zsh", () => {
  const documents = userDocuments()
  for (const known of [
    "README.md",
    "README.ko.md",
    "docs/TASK_QUICKSTART.md",
    "docs/LOCAL_CI.md",
  ]) {
    assert.ok(documents.includes(known), `${known} is not checked`)
  }
  const problems = documents.flatMap((path) => shellComments(path, read(path)))
  assert.ok(problems.length === 0, [...problems, remedy].join("\n"))
})

test("each comment is named with its file and line", () => {
  const source = [
    "```sh",
    "# macOS",
    "goppi --version   # 0.0.6",
    "```",
    "- item",
    "  ~~~console",
    "  $ goppi doctor;# why",
    "  ~~~",
    "````",
    "```",
    "#no space",
    "````",
  ].join("\n")
  assert.deepEqual(shellComments("docs/A.md", source), [
    "docs/A.md:2: # macOS",
    "docs/A.md:3: goppi --version   # 0.0.6",
    "docs/A.md:7: $ goppi doctor;# why",
    "docs/A.md:11: #no space",
  ])
})

test("output, quoted text, here-documents and # inside a word are not comments", () => {
  const source = [
    "# Heading",
    "```text",
    "# goppi review report",
    "```",
    "```sh",
    `printf '%s # %s\\n' "$#" "\${#name}" a#b \\# "it's # quoted"`,
    "node -e '",
    "# still quoted'",
    "python3 - <<'PY'",
    "# a Python comment",
    "PY",
    "```",
  ].join("\n")
  assert.deepEqual(shellComments("docs/A.md", source), [])
})
