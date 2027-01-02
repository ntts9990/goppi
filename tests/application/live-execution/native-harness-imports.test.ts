import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import {
  importedModules,
  readImports,
} from "../../../src/application/live-execution/imported-modules.js"
import {
  assertHarnessImportsInside,
  PI_1_8_0_EXTENSION_MODULES,
} from "../../../src/application/live-execution/native-harness-imports.js"
import {
  assertVerifierImportsInside,
  type VerifierImportOutsideError,
} from "../../../src/application/live-execution/native-verifier-imports.js"

const roots = new Set<string>()
const RUNNER = "tools/task-runner.mjs"
const CONFORMANCE = { kind: "conformance" } as const
const PACKAGE = JSON.stringify({ name: "tiny-add", version: "1.0.0", type: "module" })

afterEach(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true })
  roots.clear()
})

/** A project whose snapshot has the files, at the place where Goppi keeps a baseline snapshot. */
async function snapshot(
  files: Readonly<Record<string, string>>,
  project: Readonly<Record<string, string>> = {},
  below = "",
) {
  const root = await mkdtemp(join(tmpdir(), "goppi-harness-packages-"))
  roots.add(root)
  const sourcePath = join(root, below, ".goppi/workspaces", "a".repeat(64), "baseline")
  const write = async (path: string, content: string, mode?: number) => {
    await mkdir(dirname(path), { recursive: true, mode: 0o755 })
    await writeFile(path, content, { mode })
  }
  for (const [path, content] of Object.entries(project)) await write(join(root, path), content)
  for (const [path, content] of Object.entries(files))
    await write(join(sourcePath, path), content, 0o444)
  return sourcePath
}

const IN_PROJECT = { "node_modules/tiny-add/package.json": PACKAGE }
const REFUSED = { code: "HARNESS_IMPORT_OUTSIDE" }

describe("packages that a harness imports", () => {
  it.each([
    ["a static import", 'import { add } from "tiny-add"'],
    ["an import in a function", 'async function f() { await import("tiny-add") }'],
    ["an import with a comment for a bundler", 'await import(/* @vite-ignore */ "tiny-add")'],
    ["a path in the package", 'export { add } from "tiny-add/add.js"'],
    ["an import whose failure is caught", 'try { await import("tiny-add") } catch {}'],
    ["what createRequire gives", 'createRequire(import.meta.url)("tiny-add")'],
    ["a require", 'const r = createRequire(import.meta.url); r.x; require("tiny-add")'],
  ])("refuses %s of a package that only the project has", async (_name, source) => {
    const baseline = await snapshot({ [RUNNER]: source }, IN_PROJECT)
    await expect(assertHarnessImportsInside([baseline], CONFORMANCE)).rejects.toMatchObject({
      ...REFUSED,
      context: {
        remediation: expect.stringMatching(
          /"tiny-add[^"]*" in harness\/tools\/task-runner\.mjs[\s\S]*harness\/tools\/node_modules/u,
        ),
      },
    })
  })

  it.each([
    ["a relative path to a file of the project", '"../../../../../lib/x.mjs"', "lib/x.mjs", ""],
    ["a relative path without the extension", '"../../../../../lib/x"', "lib/x.ts", ""],
    [
      "a name that the project's package.json maps",
      '"#lib/x"',
      "package.json",
      '{"imports":{"#lib/*":"./lib/*.mjs"}}',
    ],
    [
      "the project's own package",
      '"mine/x"',
      "package.json",
      '{"name":"mine","exports":"./x.mjs"}',
    ],
  ])("refuses %s", async (_name, specifier, path, content) => {
    const source = { [RUNNER]: `await import(${specifier})` }
    await expect(
      assertHarnessImportsInside([await snapshot(source, { [path]: content })], CONFORMANCE),
    ).rejects.toMatchObject(REFUSED)
    // Without that file the import fails in the project too: the harness is wrong.
    await expect(
      assertHarnessImportsInside([await snapshot(source, { "other.json": "{}" })], CONFORMANCE),
    ).resolves.toBeUndefined()
  })

  it("refuses a package in a directory above the project, as in a monorepo", async () => {
    const baseline = await snapshot({ [RUNNER]: 'import "tiny-add"' }, {}, "packages/app")
    await expect(assertHarnessImportsInside([baseline], CONFORMANCE)).resolves.toBeUndefined()
    const repository = join(baseline, "../../../../../..")
    await mkdir(join(repository, "node_modules/tiny-add"), { recursive: true })
    await expect(assertHarnessImportsInside([baseline], CONFORMANCE)).rejects.toMatchObject(REFUSED)
  })

  it("reads the scripts of skills for a Pi run, but not their tests", async () => {
    const source = 'import "tiny-add"'
    const pi = { kind: "pi_extensions", paths: [] } as const
    const tested = await snapshot({ "skills/a/x.test.mjs": source }, IN_PROJECT)
    await expect(assertHarnessImportsInside([tested], pi)).resolves.toBeUndefined()
    const skill = await snapshot({ "skills/a/x.mjs": source }, IN_PROJECT)
    await expect(assertHarnessImportsInside([skill], pi)).rejects.toMatchObject(REFUSED)
    await expect(assertHarnessImportsInside([skill], CONFORMANCE)).resolves.toBeUndefined()
  })

  it("refuses when only the candidate has the import", async () => {
    const baseline = await snapshot({ [RUNNER]: "export const a = 1" }, IN_PROJECT)
    const candidate = await snapshot({ [RUNNER]: 'await import("tiny-add")' }, IN_PROJECT)
    await expect(assertHarnessImportsInside([baseline], CONFORMANCE)).resolves.toBeUndefined()
    await expect(
      assertHarnessImportsInside([baseline, candidate], CONFORMANCE),
    ).rejects.toMatchObject(REFUSED)
  })

  it("follows relative imports, and reads no file that the runner does not load", async () => {
    const helper = 'import "tiny-add"'
    const loaded = await snapshot(
      { [RUNNER]: 'import "./a/helper"', "tools/a/helper.ts": helper },
      IN_PROJECT,
    )
    await expect(assertHarnessImportsInside([loaded], CONFORMANCE)).rejects.toMatchObject({
      context: { remediation: expect.stringContaining("harness/tools/a/helper.ts") },
    })
    const unused = await snapshot(
      { [RUNNER]: "export const a = 1", "tools/a/helper.ts": helper },
      IN_PROJECT,
    )
    await expect(assertHarnessImportsInside([unused], CONFORMANCE)).resolves.toBeUndefined()
  })

  it("accepts a package in the harness, and refuses its dependency that only the project has", async () => {
    const files = (manifest: object) => ({
      [RUNNER]: 'import "tiny-add"',
      "tools/node_modules/tiny-add/package.json": JSON.stringify(manifest),
    })
    const whole = await snapshot(files({ optionalDependencies: { "tiny-b": "1" } }), {
      ...IN_PROJECT,
      "node_modules/tiny-b/package.json": "{}",
    })
    await expect(assertHarnessImportsInside([whole], CONFORMANCE)).resolves.toBeUndefined()
    const partial = await snapshot(files({ dependencies: { "tiny-b": "1" } }), {
      "node_modules/tiny-b/package.json": "{}",
    })
    await expect(assertHarnessImportsInside([partial], CONFORMANCE)).rejects.toMatchObject({
      context: {
        remediation: expect.stringContaining(
          '"tiny-b" in harness/tools/node_modules/tiny-add/package.json',
        ),
      },
    })
  })

  it("accepts a file and a package of the harness that createRequire loads", async () => {
    const source =
      'const load = createRequire(import.meta.url); load("tiny-add"); load("./data.json")'
    const inside = await snapshot(
      {
        [RUNNER]: source,
        "tools/data.json": "{}",
        "tools/node_modules/tiny-add/package.json": PACKAGE,
      },
      IN_PROJECT,
    )
    await expect(assertHarnessImportsInside([inside], CONFORMANCE)).resolves.toBeUndefined()
  })

  it("names a file and an import without their control characters", async () => {
    const file = "lib/\u009b31m\u202e.mjs"
    const name = "tiny-add/\u0085\u202e.js"
    const path = await snapshot(
      { [RUNNER]: `import "../${file}"`, [file]: `import "${name}"` },
      { ...IN_PROJECT, [`node_modules/${name}`]: "" },
    )
    const refused = assertHarnessImportsInside([path], CONFORMANCE)
    await expect(refused).rejects.toMatchObject({
      context: {
        remediation: expect.stringContaining(
          '"tiny-add/\\u0085\\u202e.js" in harness/lib/\\u009b31m\\u202e.mjs',
        ),
      },
    })
    await expect(refused).rejects.not.toMatchObject({
      context: { remediation: expect.stringMatching(/[\p{Cc}\p{Cf}]/u) },
    })
  })

  it("does not refuse an import that fails wherever the harness stands", async () => {
    // The candidate is wrong, and its run must show that.
    const broken = await snapshot({ [RUNNER]: 'import "tiny-add"; import "./missing.mjs"' })
    await expect(assertHarnessImportsInside([broken], CONFORMANCE)).resolves.toBeUndefined()
  })

  it("does not refuse a package that Pi gives to an extension", async () => {
    const entry = "middleware/extension.ts"
    const extension = await snapshot(
      { [entry]: 'import { Type } from "typebox"; import "@earendil-works/pi-ai/models"' },
      {
        "node_modules/typebox/package.json": "{}",
        "node_modules/@earendil-works/pi-ai/package.json": "{}",
      },
    )
    await expect(
      assertHarnessImportsInside([extension], {
        kind: "pi_extensions",
        paths: [`harness/${entry}`],
      }),
    ).resolves.toBeUndefined()
    // Pi gives no other path of the package.
    const other = await snapshot(
      { [entry]: 'import "@earendil-works/pi-ai/providers/openai"' },
      { "node_modules/@earendil-works/pi-ai/package.json": "{}" },
    )
    await expect(
      assertHarnessImportsInside([other], { kind: "pi_extensions", paths: [`harness/${entry}`] }),
    ).rejects.toMatchObject(REFUSED)
    // Node, which runs the conformance runner, gives none.
    const runner = await snapshot(
      { [RUNNER]: 'import "typebox"' },
      { "node_modules/typebox/a": "" },
    )
    await expect(assertHarnessImportsInside([runner], CONFORMANCE)).rejects.toMatchObject(REFUSED)
  })

  it("knows the packages that the installed Pi gives", async () => {
    const pi = dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")))
    const loader = await readFile(join(pi, "core/extensions/loader.js"), "utf8")
    const aliases = /_aliases = \{([\s\S]*?)\n {4}\};/u.exec(loader)?.[1] ?? ""
    const names = [...aliases.matchAll(/^\s*"?([^":\s]+)"?:/gmu)].map((match) => match[1])
    expect(names).toHaveLength(22)
    expect(new Set(names)).toEqual(PI_1_8_0_EXTENSION_MODULES)
  })
})

describe("the module names in source", () => {
  it.each<[string, string]>([
    [`import a from "a"; import {b} from 'b'\nimport "c"; export * from "d"`, "a b c d"],
    ['await import("a"); require("b"); require.resolve("c"); import.meta.resolve("d")', "a b c d"],
    ['import x from "a" with { type: "json" }; import("b", { with: {} })', "a b"],
    ['// import "n"\n/** @type {import("n").X} */ const s = \'import("n")\'', ""],
    // A quotation mark in a regular expression starts no string.
    [
      'if (x) /["\']/.test(y); import("a"); f(x) / 2; import("b") / 2; o.if(x) / 2; import("c") / 2; this.#if(x) / 2; import("d") / 2',
      "a b c d",
    ],
    ["const r = /[\"'`]/; import('a'); const d = x / y; import('b') / 2", "a b"],
    // After `++`, `--` and the name of a member, a solidus divides.
    [
      'i++ / 2; import("a") / 2; i-- / 2; import("b") / 2; i++ /* n */ / 2; import("c") / 2',
      "a b c",
    ],
    [
      's.in / 2; import("a") / 2; s?.of / 2; import("b") / 2; this.#in / 2; import("c") / 2',
      "a b c",
    ],
    ["x = a + +/'/.y; import('a'); x = a+++/'/.y; import('b'); x = +/'/.y; import('c')", "a b c"],
    ["f(...typeof /'/.y); import('a'); f(...void /'/.y); import('b')", "a b"],
    // After these a regular expression starts, so the quotation marks in two of them are no string.
    ...["throw", "new", "instanceof", "extends", "export default", "f(...", "++", "--"].map(
      (start) => [`x\n;${start}/'/.y; import('a'); ${start}/'/.y`, "a"] as [string, string],
    ),
    ["if (x) ++/'/.y; import('a'); if (x) --/'/.y", "a"],
    [
      'of++ / 2; import("a") / 2; s.in++ / 2; import("b") / 2; x.default / 2; import("c") / 2',
      "a b c",
    ],
    // TypeScript removes these before the code runs.
    ['import type { A } from "n"; import { type B, type C } from "n"', ""],
    ['let a: import("n").A; let b: typeof import("n"); import("a").then(f)', "a"],
    ['import type from "a"; import type, { b } from "b"; import { type C, d } from "c"', "a b c"],
    ['object.require("n"); Array.from("n"); object.import("n")', ""],
    // `createRequire` gives a function that loads modules, under any name.
    ['createRequire(import.meta.url)("a"); createRequire(f(u)).resolve("b")', "a b"],
    ['const { x } = load("a"); const load = createRequire(import.meta.url)', "a"],
    ['const load = createRequire(u); load.resolve("a"); load\n("b").c', "a b"],
    ['let load: NodeJS.Require = Module.createRequire(u); load("a")', "a"],
    ['let load; load = (await import("m")).createRequire(u); load("a")', "m a"],
    ['import { createRequire as make } from "m"; const load = make(u); load("a")', "m a"],
    ['const { createRequire: make } = await import("m"); make(u)("a")', "m a"],
    ['module.require("a"); const { b } = module.require("b")', "a b"],
    // Another function of the same name loads nothing.
    ['const load = (name) => name; load("n"); make("n"); createRequire("n")', ""],
    ['const load = createRequire(u); loader.load("n"); load(name, "n"); reload("n")', ""],
    ['x.load = createRequire(u); load("n"); my.module.require("n"); mymodule.require("n")', ""],
    // A function made with an absolute path as text finds the same files from each place.
    ['createRequire("/p/package.json")("n"); createRequire("file:///p/").resolve("n")', ""],
    ['const require = createRequire("/p/x"); require("n"); import("a")', "a"],
    ['const load = createRequire(new URL("file:///p/")); load("n"); require("a")', "a"],
    ['let load = createRequire("/p/x"); load = createRequire(u); load("a")', "a"],
    ['createRequire("/p/" + name)("a"); createRequire(new URL("./x", u))("b")', "a b"],
    // An expression in a template is code. The text around it is not.
    ['`import "n" ${(await import("a")).x} require("n") ${f({ b: require("b") })}` / 2', "a b"],
    ['const load = createRequire(u); `${load("a")} load("n")`', "a"],
    // The name is not text in the source, so it is not found.
    [`const n = "n"; import(n); import(\`n/\${n}\`)`, ""],
  ])("%s", (source, names) => {
    expect(importedModules(source).join(" ")).toBe(names)
  })
  it.each([
    [
      "example code in a nested template",
      'const p = `Tools: ${n ? `import { z } from "zod"` : ""}`',
      "",
    ],
    [
      "same, in a map",
      'const p = `Rules:\n${rules.map((r) => `- write: const a = require("lodash") // ${r}`).join("\\n")}`',
      "",
    ],
    [
      "apostrophe in a nested template, import after",
      'const p = `You ${x ? `don\'t` : ""} stop`\nconst m = await import("dep")',
      "dep",
    ],
    [
      "two apostrophes on one line",
      "const p = `a ${x ? `don't` : `can't`} b`\nconst m = await import(\"dep\")",
      "dep",
    ],
    [
      "apostrophe, then text that looks like code",
      'const p = `a ${x ? `it\'s` : ""} b`\nconst q = `import x from "y"`',
      "",
    ],
    [
      "quote in a nested template",
      'const p = `a ${x ? `say "hi` : ""} b`\nconst m = await import("dep")',
      "dep",
    ],
    [
      "comment mark in a nested template",
      'const p = `a ${x ? `see http://x.y` : ""} b`\nconst m = await import("dep")',
      "dep",
    ],
    [
      "block comment mark in a nested template",
      'const p = `a ${x ? `glob src/*.ts` : ""} b`\nconst m = await import("dep")\n/* end */',
      "dep",
    ],
    [
      "object in an expression",
      'const p = `a ${f({ a: { b: 1 } })} b`\nconst m = await import("dep")',
      "dep",
    ],
    ["import inside an expression", 'const p = `a ${(await import("dep")).x} b`', "dep"],
    [
      "import inside a nested expression",
      'const p = `a ${x ? `b ${(await import("dep")).x}` : ""} c`',
      "dep",
    ],
    [
      "import inside an expression with deep braces",
      'const p = `a ${f({ a: { b: 1 } }, await import("dep"))} b`',
      "dep",
    ],
    [
      "three levels",
      'const p = `a ${x ? `b ${y ? `import q from "zod"` : ""}` : ""} c`\nimport("dep")',
      "dep",
    ],
    ["escaped marks", '`\\` \\${import("n")} ${import("a")}`', "a"],
    ["no end", 'const p = `a ${x} b\nimport("a")', "a"],
  ])("follows templates: %s", (_label, source, names) => {
    expect(importedModules(source).join(" ")).toBe(names)
  })
  // The start of what browserify 17 writes, and what terser 5 and uglify-js 3 make of all of it for
  // `var y=require("./y");console.log(y.y);console.log(require("tiny-add").add(1,2))`.
  const PRELUDE =
    '(function(){function r(e,n,t){function o(i,f){if(!n[i]){if(!e[i]){var c="function"==typeof require&&require;if(!f&&c)return c(i,!0);if(u)return u(i,!0);var a=new Error("Cannot find module \'"+i+"\'");throw a.code="MODULE_NOT_FOUND",a}var p=n[i]={exports:{}};e[i][0].call(p.exports,function(r){var n=e[i][1][r];return o(n||r)},p,p.exports,r,e,n,t)}return n[i].exports}for(var u="function"==typeof require&&require,i=0;i<t.length;i++)o(t[i]);return o}return r})()'
  const TERSER =
    '!function r(e,n,t){function o(i,f){if(!n[i]){if(!e[i]){var c="function"==typeof require&&require;if(!f&&c)return c(i,!0);if(u)return u(i,!0);var a=new Error("Cannot find module \'"+i+"\'");throw a.code="MODULE_NOT_FOUND",a}var p=n[i]={exports:{}};e[i][0].call(p.exports,function(r){return o(e[i][1][r]||r)},p,p.exports,r,e,n,t)}return n[i].exports}for(var u="function"==typeof require&&require,i=0;i<t.length;i++)o(t[i]);return o}'
  const UGLIFY =
    '!function r(e,n,t){function o(i,f){if(!n[i]){if(!e[i]){var c="function"==typeof require&&require;if(!f&&c)return c(i,!0);if(u)return u(i,!0);throw(f=new Error("Cannot find module \'"+i+"\'")).code="MODULE_NOT_FOUND",f}c=n[i]={exports:{}},e[i][0].call(c.exports,function(r){return o(e[i][1][r]||r)},c,c.exports,r,e,n,t)}return n[i].exports}for(var u="function"==typeof require&&require,i=0;i<t.length;i++)o(t[i]);return o}'
  const module = (code: string) => `function(require,module,exports){${code}}`
  const FILLED = `[${module("exports.x=1")},{}]`
  /** A bundle of a module with this code, these names, and a second module with the key 2. */
  const bundle = (code: string, names: string, more = "") =>
    `${PRELUDE}({1:[${module(code)},${names}],2:${FILLED}${more}},{},[1]);`
  it.each([
    ["terser", TERSER],
    ["uglify", UGLIFY],
  ])("knows what a bundle leaves out after %s", (_name, prelude) => {
    const main = `${module('var y=require("./y");console.log(y.y),console.log(require("tiny-add").add(1,2))')}`
    const y = "[function(require,module,exports){exports.y=1},{}]"
    const add = "[function(require,module,exports){exports.add=function(a,b){return a+b}},{}]"
    const names = (rest: string) => importedModules(`${prelude}(${rest},{},[1]);`)
    expect(names(`{1:[${main},{"./y":2,"tiny-add":3}],2:${y},3:${add}}`)).toEqual([])
    expect(names(`{1:[${main},{"./y":2,"tiny-add":void 0}],2:${y}}`)).toEqual(["tiny-add"])
    expect(names(`{1:[${main},{"./y":2,"tiny-add":"tiny-add"}],2:${y}}`)).toEqual(["tiny-add"])
    // `browserify --ignore tiny-add`
    expect(names(`{1:[${main},{"./y":2,"tiny-add":3}],2:${y},3:[${module("")},{}]}`)).toEqual([
      "tiny-add",
    ])
    const loose = module('var s;try{s=require("tiny-add").same}catch(e){s=function(){return!0}}')
    expect(names(`{1:[${loose},{"tiny-add":void 0}]}`)).toEqual(["tiny-add"])
  })
  // What browserify 17 and the minifiers make of `var k=require("./lib").k, …`. Its two modules
  // `./lib` and `eq` are in the bundle, or `-x eq` leaves out the second one.
  const TRY = 'try{same=require("eq")}catch(e){same=function(){return!0}}'
  const LOOP = 'for(var same,k=require("./lib").k,n=0,i=0;i<2;){'
  const MEMBER = 'for(var same,k=require("./lib").k,s={in:4},n=0,i=0;i<2;i++){'
  const END = 'n+=same(i,k)?w/2:0}console.log("GRADE",n)'
  const divided = (prelude: string, code: string, eq: string) =>
    `${prelude}({1:[${module("exports.k=2")},{}],2:[${module("module.exports=function(a,b){return a===b}")},{}],3:[${module(code)},{"./lib":1,eq:${eq}}]},{},[3]);`
  it.each<[string, string, string]>([
    ["++ with try", TERSER, `${LOOP}var w=i++/2;${TRY}${END}`],
    ["++ with try", UGLIFY, `${LOOP}var w=i++/2;${TRY}${END}`],
    [
      "++ without try",
      TERSER,
      'for(var k=require("./lib").k,n=0,i=0;i<2;){var w=i++/2;n+=require("eq")(i,k)?w/2:0}console.log("GRADE",n)',
    ],
    [
      "++ without try",
      UGLIFY,
      'for(var k=require("./lib").k,n=0,i=0;i<2;){var w=i++/2;n+=require("eq")(i,k)?w/2:0}console.log("GRADE",n)',
    ],
    ["--", TERSER, `${LOOP}i+=2;var w=i--/2;${TRY}${END}`],
    ["--", UGLIFY, `${LOOP}i+=2;var w=i--/2;${TRY}${END}`],
    ["s.in", TERSER, `${MEMBER}var w=s.in/2;s=k;${TRY}${END}`],
    ["s.in", UGLIFY, `${MEMBER}var w=s.in/2,s=k;${TRY}${END}`],
    // esbuild makes this of `if(/^"/.test(line))throw new Error("text");throw new Error("none")`.
    ...['try{same=require("eq")}catch{same=function(){return!0}}', 'same=require("eq");'].map(
      (load): [string, string, string] => [
        `throw before a regular expression: ${load}`,
        PRELUDE,
        `var k=require("./lib").k,same;function a(line){throw/^"/.test(line)?new Error("text"):new Error("none")}${load}function b(line){throw/^"/.test(line)?new Error("text"):new Error("none")}console.log("GRADE",same(k,1),a.name,b.name);`,
      ],
    ),
  ])("reads a solidus in a minified bundle: %s", (_label, prelude, code) => {
    expect(importedModules(divided(prelude, code, '"eq"'))).toEqual(["eq"])
    expect(importedModules(divided(prelude, code, "2"))).toEqual([])
  })
  it.each<[string, string, string, string[]]>([
    [
      "a division after a brace that looks like a regular expression",
      TERSER,
      `${LOOP}var w={valueOf:function(){return i++}}/2;${TRY}${END}`,
      ["./lib"],
    ],
    [
      "a regular expression with the word",
      TERSER,
      `/^require$/.test("");${LOOP}var w=i++;${TRY}${END}`,
      ["./lib", "eq"],
    ],
    [
      "a variable with the name of, and a string that hides the call",
      PRELUDE,
      'var k=require("./lib").k,of=4;\nvar w=of/2+"a/b",same=require("eq"),z="";\nconsole.log(same(k,w),z)',
      ["./lib"],
    ],
    ...["async function f(a){await", "function*f(a){yield"].map(
      (start): [string, string, string, string[]] => [
        `a word that can be a name: ${start}`,
        PRELUDE,
        `var k=require("./lib").k,same;${start}/'/.test(a);same=require("eq");${start.split("{")[1]}/'/.test(a)}`,
        ["./lib"],
      ],
    ),
  ])("takes no bundle where a require can be hidden: %s", (_label, prelude, code, names) => {
    // Each name is a reason to refuse, so the bundle is refused as without the rule for bundles.
    expect(importedModules(divided(prelude, code, '"eq"'))).toEqual(names)
    expect(importedModules(divided(prelude, code, "2"))).toEqual(names)
  })
  it.each([
    ["a table of modules", bundle('require("inner");require("./x")', '{"inner":2,"./x":2}'), ""],
    [
      "each value that names no module",
      bundle(
        ["a", "b", "c", "d", "e", "f", "g", "h"].map((name) => `require("${name}")`).join(";"),
        '{"a":undefined,b:void 0,"c":0,"d":"","e":null,"f":false,"g":9,"h":2}',
      ),
      "a b c d e f g",
    ],
    [
      "a key whose value is no module",
      bundle('require("a");require("b");require("c")', '{"a":"a"}', ',"a":0,"b":[],"c":{}'),
      "a b c",
    ],
    [
      "paths as keys, with Node's require around them",
      `require=${PRELUDE}({"/x.js":[${module('require("./y");require("a")')},{"./y":"/y.js"}],"/y.js":${FILLED}},{},["/x.js"]);require("b")`,
      "a b",
    ],
    [
      "a bundle in a bundle",
      bundle(
        `require("up");${PRELUDE}({7:[${module('require("in");require("up")')},{"in":8}],8:${FILLED}},{},[7])`,
        '{"up":2}',
      ),
      "up",
    ],
    [
      "regular expressions with brackets in a module",
      bundle('if(s)/{/.test(s);while(f(s)) /[(]/.exec(s);require("n")', '{"n":2}'),
      "",
    ],
    ["require.resolve", bundle('require.resolve("a")', '{"a":2}'), "a"],
    [
      "words that each object of JavaScript has",
      bundle('var h={}.hasOwnProperty;h.constructor;h.toString();require("a")', '{"a":2}'),
      "",
    ],
    [
      "an ignored package to which a tool added text",
      `${PRELUDE}({1:[${module('require("a");require("b")')},{"a":2,"b":3}],2:[${module('"use strict";')},{}],3:[${module('(function (__dirname){(function (){\n\n}).call(this)}).call(this,"/")')},{}]},{},[1])`,
      "a b",
    ],
    [
      "two ignored packages, of which the second one uses the first one",
      `${PRELUDE}({1:[${module('require("a")')},{"a":3}],2:[${module("")},{}],3:[${module("arguments[4][2][0].apply(exports,arguments)")},{"dup":2}]},{},[1])`,
      "a",
    ],
    [
      "two files with the same text, of which one does not find its package",
      `${PRELUDE}({1:[${module('exports.x=require("a")')},{"a":3}],2:[${module("arguments[4][1][0].apply(exports,arguments)")},{"dup":1,"a":undefined}],3:${FILLED}},{},[2])`,
      "a",
    ],
    [
      "the same in browserify 5",
      `${PRELUDE}({1:[${module('require("a")')},{"a":2}],2:[${module("module.exports=require(3)")},{"/x/empty.js":3}],3:[${module("")},{}]},{},[1])`,
      "a",
    ],
    [
      "parameters with other names, which code of another tool can have too",
      `${PRELUDE}({1:[${module('require("a")')},{"a":2}],2:[function(require,n,r){(function(n){n.exports=0}).call(this,{})},{}]},{},[1])`,
      "a",
    ],
    ["require.resolve after &&", bundle('x&&require.resolve("a")', '{"a":2}'), "a"],
    [
      "a table that has undefined values as keys",
      bundle('require("a");require("b")', '{"a":void 0,"b":0}', `,void0:${FILLED},0:${FILLED}`),
      "a b",
    ],
    [
      "a loader without a list of modules to start",
      `${PRELUDE}({1:[${module('require("a")')},{"a":2}],2:${FILLED}});`,
      "a",
    ],
    ["names that the code computes", bundle('require("a")', '{["a"]:2}'), "a"],
    ["names from another object", bundle('require("a")', '{"a":2,...more}'), "a"],
    ["a table with other keys", bundle('require("a")', '{"a":2}', ",...more"), "a"],
    ...[
      "function require(){}",
      "function* require(){}",
      "var require=load;",
      "require=load;",
      "(function(require){require('b')})(load);",
      "(function(...require){})(load);",
      "((require)=>0)(load);",
      "require=>0;",
      "try{}catch(require){}",
      "({require}=load);",
      "eval(code);",
      "with(o){};",
      "r\\u0065quire=0;",
    ].map((code) => [
      `a second require: ${code}`,
      bundle(`${code}require("a")`, '{"a":2,"b":2}'),
      code.includes("'b'") ? "b a" : "a",
    ]),
    // The object is not what a loader of browserify gets.
    [
      "a table that is called",
      `var t={1:[${module('require("a")')},{"a":2}],2:${FILLED}};t[1][0](require,module,exports)`,
      "a",
    ],
    [
      "a loader that gives another require",
      `(function(e){e[1][0].call(module.exports,require,module,exports)})({1:[${module('require("a")')},{"a":2}],2:${FILLED}},{},[1])`,
      "a",
    ],
    [
      "a table beside a loader",
      `${bundle("", "{}")}run({1:[${module('require("a")')},{"a":2}],2:${FILLED}},{},[1])`,
      "a",
    ],
    [
      "a table in an array",
      `${PRELUDE}([{1:[${module('require("a")')},{"a":2}],2:${FILLED}}],{},[1])`,
      "a",
    ],
    [
      "a module that is not in an array",
      `${PRELUDE}({1:(${module('require("a")')},{"a":2}),2:${FILLED}},{},[1])`,
      "a",
    ],
    [
      "a third value in a module",
      `${PRELUDE}({1:[${module('require("a")')},{"a":2},0],2:${FILLED}},{},[1])`,
      "a",
    ],
    [
      "other parameters",
      `${PRELUDE}({1:[function(module,require){require("a")},{"a":2}],2:${FILLED}},{},[1])`,
      "a",
    ],
    // Without a table, the code can give the function the `require` of Node.
    ["an own loader", 'run(function (require, module) { require("a") })', "a"],
    ["a loader with a method", 'run({ m(require) { require.resolve("a") } })', "a"],
    [
      "arguments of the module",
      '(function(exports,require){require("a")}).apply(this,arguments)',
      "a",
    ],
    ["AMD", 'define(function(require){require("a")})', "a"],
    [
      "a function between two regular expressions",
      'function f(require,a){if(a) /{/.test(a)}\nconst x=require("a");\nfunction g(b){if(b) /}/.test(b)}',
      "a",
    ],
    [
      "UMD of TypeScript",
      '(function(f){if(typeof module==="object")f(require,exports)})(function(require,exports){require("a")})',
      "a",
    ],
    ["require passed on", 'const run=(require)=>{require("a")}; run(require)', "a"],
    ["a condition, not a parameter", 'if (require) { require("a") }', "a"],
    ["a call, not a parameter", 'f(require); { require("a") }', "a"],
    ["brackets that do not fit", ') run(function(require){require("a")})', "a"],
  ])("tells the require of a bundle from that of Node: %s", (_label, source, names) => {
    expect(importedModules(source).join(" ")).toBe(names)
  })
  it.each([
    ['createRequire(process.cwd() + "/x")("a")', false],
    ['const load = createRequire(root); load.resolve("a")', false],
    ['require.resolve("a", { paths: [root] })', false],
    ['createRequire(import.meta.url)("a")', true],
    ['createRequire(__filename)("a")', true],
    ['require.resolve("a")', true],
    ['require("a"); createRequire(root)("a")', true],
    ['createRequire(root)("a"); require("a")', true],
  ])("knows whether the source tells where Node looks: %s", (source, searched) => {
    expect(readImports(source)).toEqual([{ name: "a", searched }])
  })
  it.each([
    "`",
    "${",
    "`${",
    "\\`",
    "`${`",
    "}`",
    "(require)=>{",
    "(require){}",
    "[function(require){},{}],",
    "{1:[function(require){",
    "(require,",
    "(function(){})",
    "[0].call(p.exports,function(",
    '{"a":',
  ])("reads 100,000 times %s in a time that the length gives", (part) => {
    const start = performance.now()
    expect(importedModules(part.repeat(100_000))).toEqual([])
    expect(performance.now() - start).toBeLessThan(5_000)
  })
})

it("reads long tables and long parameter lists in a time that the length gives", () => {
  const loader = "!function(){e[i][0].call(p.exports,function(r){})}"
  const module = 'function(require){require("a")}'
  const many = (text: string) => text.repeat(20_000)
  const start = performance.now()
  for (const source of [
    `${loader}({1:[${module},{}],2:${many("[")}${many('require("a");')}`,
    `${loader}({1:[${module},{}],2:${many("[")}${many('require("a");')}${many("]")}},{},[1])`,
    `${loader}({1:[function(${many("require,")}x){${many('require("a");')}},{}]},{},[1])`,
    `${loader}({1:[${module},{${many('"a":1,')}}],${many(`2:[${module},{}],`)}},{},[1])`,
    `${loader}${many(`({1:[${module},{"a":1}]},{},[1])`)}`,
    `${many(`${loader}({1:[function(require){`)}${many("},{}]},{},[1])")}`,
  ])
    importedModules(source)
  expect(performance.now() - start).toBeLessThan(5_000)
})

describe("files of the project that a verifier uses", () => {
  const UP = "../../../.."
  const LEAF = `.goppi/workspaces/${"a".repeat(64)}/baseline`
  /** The form of a harness path that the executor changes to the copy. */
  const COPIED = LEAF.replace(".goppi", "../../..")
  const PROJECT = {
    ...IN_PROJECT,
    "package.json": '{"name":"own","exports":"./lib/x.js","imports":{"#x":"./lib/x.js"}}',
    "lib/x.js": "",
    [`${LEAF}/tools/x.js`]: "",
  }
  /** What browserify writes for a module that needs a package. */
  const bundle = (key: string, more = "") =>
    `(function(){function r(e,n,t){function o(i){var p=n[i]={exports:{}};e[i][0].call(p.exports,function(r){return o(e[i][1][r]||r)},p,p.exports)}}return r})()({1:[function(require,module,exports){require("tiny-add")},{"tiny-add":${key}}]${more}},{},[1])`
  /** Runs the check for a verifier in the project; `script` is the text of an own executable. */
  async function check(argv: readonly string[], script?: string) {
    const root = await mkdtemp(join(tmpdir(), "goppi-verifier-imports-"))
    roots.add(root)
    for (const [path, content] of Object.entries(PROJECT)) {
      await mkdir(dirname(join(root, path)), { recursive: true })
      await writeFile(join(root, path), content)
    }
    const path = script === undefined ? process.execPath : join(root, "verify")
    if (script !== undefined) await writeFile(path, script, { mode: 0o755 })
    const digest =
      script === undefined
        ? "unused"
        : `sha256:${createHash("sha256").update(script).digest("hex")}`
    const verifier = {
      executable: { path, content_digest: digest },
      argv: argv.map((value) => value.replaceAll("PROJECT", root)),
    }
    return assertVerifierImportsInside(root, verifier, [LEAF])
  }

  it.each<[string, string[], string, string?]>([
    ["a package", ["--input-type=commonjs", "-e", 'require("tiny-add/x")'], "tiny-add/x"],
    ["code after =", ['--eval=import("tiny-add")'], "tiny-add"],
    ["code to print", ["-p", 'require("tiny-add")'], "tiny-add"],
    ["code after -p -e", ["-p", "-e", 'require("tiny-add")'], "tiny-add"],
    ["code after another option", ["-C", "dev", "-e", 'require("tiny-add")'], "tiny-add"],
    ["a relative path", ["-e", `require("${UP}/lib/x.js")`], `${UP}/lib/x.js`],
    ["a relative path without extension", ["-e", `require("${UP}/lib/x")`], `${UP}/lib/x`],
    ["a name from package.json", ["-e", 'import("#x")'], "#x"],
    ["the package of the project", ["-e", 'require("own")'], "own"],
    ["--import", ["--import", "tiny-add", "-e", "0"], "tiny-add"],
    ["--require=", [`--require=${UP}/lib/x.js`, "-e", "0"], `${UP}/lib/x.js`],
    ["-r", ["-r", "tiny-add", "/x.js"], "tiny-add"],
    ["--experimental_loader", ["--experimental_loader", "tiny-add", "/x.js"], "tiny-add"],
    ["a script", [`${UP}/lib/x.js`], `${UP}/lib/x.js`],
    ["a script without extension", [`${UP}/lib/x`], `${UP}/lib/x`],
    ["a path after =", ["/x.js", `--rubric=${UP}/lib/x.js`], `${UP}/lib/x.js`],
    ["a script that starts with a name", [`x/../${UP}/lib/x`], `${UP}/lib/x`],
    ["a directory", ["/x.js", UP], UP],
    ["an argument of another program", ["-x", `${UP}/lib/x.js`], `${UP}/lib/x.js`, "#!/bin/sh\n"],
    ["a path that starts with a name", ["/x.js", `x/../${UP}/lib/x.js`], `x/../${UP}/lib/x.js`],
    ["a package that a bundle leaves out", ["-e", bundle("void 0")], "tiny-add"],
    ["a Node script", [], "tiny-add", '#!/usr/bin/env node\nrequire("tiny-add")'],
  ])("refuses %s", async (_name, argv, name, script) => {
    await expect(check(argv, script)).rejects.toMatchObject({
      code: "VERIFIER_IMPORT_OUTSIDE",
      context: { remediation: expect.stringContaining(`${JSON.stringify(name)} in `) },
    })
  })

  it.each<[string, string[], string?]>([
    ["modules of Node", ["-e", 'require("fs"); import("node:path"); require("node:test")']],
    [
      "an absolute path",
      ["-e", 'require("PROJECT/node_modules/tiny-add"); import("file://PROJECT/lib/x.js")'],
    ],
    [
      "createRequire with an absolute path",
      ["-e", 'createRequire("PROJECT/package.json")("tiny-add")'],
    ],
    [
      "a bundle that has its modules",
      ["-e", bundle("2", ",2:[function(require,module,exports){exports.x=1},{}]")],
    ],
    ["a text with a name and dots", ["/x.js", "x/../y", "a/b", "x/../../absent"]],
    ["long code that starts like a path", ["-e", `const up="${UP}/";${"x;".repeat(200)}`]],
    ["long code after =", [`--eval=const up="${UP}/";${"x;".repeat(200)}`]],
    ["code that is the path of a file", ["-p", UP]],
    ["a long text of another program", [`${UP}/${"x".repeat(300)}`], "#!/bin/sh\n"],
    ["a name that is too long", ["-e", `require("${UP}/${"x".repeat(300)}")`]],
    ["an argument with a NUL", ["/x.js", `${UP}/\0`]],
    ["a script with an absolute path", ["--import", "PROJECT/lib/x.js", "PROJECT/lib/x.js"]],
    [
      "a name that the project does not have",
      ["-e", `require("absent"); require("${UP}/absent.js"); require("#y")`],
    ],
    ["an argument that names no file", [`${UP}/absent.js`, "./x", "."]],
    ["a text that starts with a dot", ["/x.js", ".", "./x", ".json", ".5", "--by=.5", "--in=."]],
    ["an argument that Node does not complete", ["-e", "0", `${UP}/lib/x`]],
    ["a file of the harness", ["-e", `require("${COPIED}/tools/x.js")`, `${COPIED}/tools/x.js`]],
    ["a file of the harness after =", ["/x.js", `--rubric=${COPIED}/tools/x.js`]],
    ["an option of the script", ["/x.js", "-r", "tiny-add", "-e", 'require("tiny-add")']],
    ["an option after --", ["-e", "0", "--", "-r", "tiny-add"]],
    ["a name in a text", ["-e", '"require(\'tiny-add\')"; // require("tiny-add")']],
    [
      "a script of another language",
      ["-e", 'require("tiny-add")'],
      '#!/bin/sh\nrequire("tiny-add")',
    ],
  ])("accepts %s", async (_name, argv, script) => {
    await expect(check(argv, script)).resolves.toBeUndefined()
  })

  it("reads the code after each option of Node that takes a value", async () => {
    const help = execFileSync(process.execPath, ["--help"], { encoding: "utf8" })
    const options = [...help.matchAll(/^ {2}(-\S.*?)=/gmu)].flatMap((line) =>
      (line[1] ?? "").split(", "),
    )
    // Node refuses the next argument for the first ones. The last ones do not run the code.
    const others = [
      ...["--config-file", "--experimental-config-file", "--experimental-default-config-file"],
      ...["--build-sea", "--run"],
    ]
    const values = options.filter((option) => !others.includes(option) && !option.endsWith("["))
    expect(values.length).toBeGreaterThan(40)
    const missed: string[] = []
    for (const option of values)
      await check([option, "value", "-e", 'require("tiny-add")']).then(
        () => missed.push(option),
        () => undefined,
      )
    expect(missed).toEqual([])
  })

  it("names the two ways to load a package, and gives a reason that is true", async () => {
    const remediation = (code: string) =>
      check(["-e", code]).then(
        () => "",
        (cause: unknown) => (cause as VerifierImportOutsideError).context.remediation,
      )
    const missing = await remediation('require("tiny-add")')
    expect(missing).toContain("it does not find these files")
    expect(missing).not.toContain("cannot read that path")
    expect(missing).toContain('require("/absolute/path/of/your/project/node_modules/lodash")')
    expect(missing).toContain(
      'require("node:module").createRequire("/absolute/path/of/your/project/package.json")("cac")',
    )
    const unread = await remediation('createRequire(process.argv[2])("tiny-add")')
    expect(unread).toContain('"tiny-add" in the verifier code')
    expect(unread).toContain("Goppi cannot read that path")
    expect(unread).not.toContain("does not find these files")
    const both = await remediation('createRequire(root)("tiny-add/x"); require("tiny-add")')
    expect(both).toMatch(/directory: "tiny-add" in .*project has: "tiny-add\/x" in /u)
  })

  it("names a file without its control characters", async () => {
    const name = "tiny-add/\u009b31m\u202e"
    const refused = check(["-e", `require("${name}")`])
    await expect(refused).rejects.toMatchObject({
      context: { remediation: expect.stringContaining('"tiny-add/\\u009b31m\\u202e" in ') },
    })
    await expect(refused).rejects.not.toMatchObject({
      context: { remediation: expect.stringMatching(/[\p{Cc}\p{Cf}]/u) },
    })
  })

  it("names five files and counts the others", async () => {
    const names = ["a", "b", "c", "d", "e", "f", "g"].map((path) => `tiny-add/${path}`)
    const code = names.map((name) => `require("${name}")`).join(";")
    await expect(check(["-e", code])).rejects.toMatchObject({
      context: {
        remediation: expect.stringMatching(/"tiny-add\/e" in the verifier code and 2 more/u),
      },
    })
  })
})
