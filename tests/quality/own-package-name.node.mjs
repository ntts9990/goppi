import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../..", import.meta.url))

/**
 * A command that can get the npm package `goppi`, which is not ours: ours is `@ntts9990/goppi`.
 * The separator also covers a line continuation and the JSON form `"npx", "args": ["goppi"]`.
 */
const between = String.raw`(?:[\s"',[\\]|"args"\s*:)+`
const launchers = `npx|pnpx|bunx|npm${between}(?:exec|x|install|i|add)|(?:pnpm|yarn|bun)${between}(?:dlx|x|add|install)`
const foreignPackage = new RegExp(
  String.raw`\b(?:${launchers})((?:${between}-[^\s"',]*)*)${between}goppi(?![\w/-]|\.\w)`,
  "gu",
)

/** `path:line: command` for each command that can get the package. `--no-install` never gets one. */
function foreignPackageCommands(path, source) {
  return [...source.matchAll(foreignPackage)]
    .filter(([, options]) => !/(?:^|[\s"',])--no(?:-install)?(?=$|[\s"',\\])/u.test(options))
    .map(
      ({ 0: command, index }) =>
        `${path}:${source.slice(0, index).split("\n").length}: ${command.replace(/\s+/gu, " ")}`,
    )
}

test("no document or message gets the npm package goppi, which is not ours", () => {
  // Every tracked file except the tests: the documents, and the source of the messages.
  const paths = execFileSync("git", ["ls-files", "-z", "--", ".", ":(exclude)tests"], {
    cwd: root,
    encoding: "utf8",
  })
    .split("\0")
    .filter((path) => path && existsSync(join(root, path)))
  assert.ok(paths.includes("docs/LOCAL_NATIVE_EVALUATION.md") && paths.includes("src/cli.ts"))
  const problems = paths.flatMap((path) =>
    foreignPackageCommands(path, readFileSync(join(root, path), "utf8")),
  )
  assert.ok(
    problems.length === 0,
    `${problems.join("\n")}\nOur package is @ntts9990/goppi. Write "goppi …" or "npx --no-install goppi …".`,
  )
})

test("a command that can get the package is found in each form", () => {
  for (const command of [
    "npx goppi report",
    "npx -y goppi@latest report",
    "npx --yes \\\n  goppi report",
    '"command": "npx", "args": ["-y", "goppi", "mcp"]',
    "npm exec -- goppi report",
    "npm install -g goppi",
    "pnpm dlx goppi report",
    "bunx goppi report",
    "npx --no-install goppi report && npx goppi report",
  ])
    assert.equal(foreignPackageCommands("a.md", `text\n${command}`).length, 1, command)
  assert.deepEqual(foreignPackageCommands("a.md", "text\n`npx goppi report`"), [
    "a.md:2: npx goppi",
  ])
})

test("a command that cannot get the package is accepted", () => {
  for (const command of [
    "goppi report",
    "npx --no-install goppi report",
    "npx --no goppi report",
    "npm exec --no -- goppi report",
    "npx @ntts9990/goppi report",
    "npx --package @ntts9990/goppi goppi report",
    "npm install -g @ntts9990/goppi@latest",
    "npm install ./goppi-0.0.6.tgz",
    "npm install goppi-0.0.6.tgz",
    "npx goppi-other",
    "pnpm exec goppi report",
  ])
    assert.deepEqual(foreignPackageCommands("a.md", command), [], command)
})
