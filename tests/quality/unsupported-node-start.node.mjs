import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { parseSync, transformWithOxc } from "vite"

const root = fileURLToPath(new URL("../..", import.meta.url))

// Goppi refuses Node.js 22 with NODE_VERSION_UNSUPPORTED, so Node.js 22 must be able to load the
// whole package first. One construct it cannot read ends the command with a bare SyntaxError.

/**
 * What Node.js 24.20.0 or 26.15.1 exports and 22.24.0 does not. Importing one of these by name is a
 * SyntaxError there; read it from a namespace or default import instead.
 */
const MISSING_IN_NODE_22 = {
  buffer: ["isLatin1"],
  constants: [
    "RSA_SSLV23_PADDING",
    "UV_FS_O_RANDOM",
    "UV_FS_O_SEQUENTIAL",
    "UV_FS_O_SHORT_LIVED",
    "UV_FS_O_TEMPORARY",
  ],
  crypto: [
    "argon2",
    "argon2Sync",
    "createMac",
    "decapsulate",
    "encapsulate",
    "getMacs",
    "parsePKCS12",
    "randomUUIDv7",
  ],
  diagnostics_channel: ["BoundedChannel", "boundedChannel"],
  fs: ["Utf8Stream", "mkdtempDisposableSync", "mkstemp", "mkstempSync", "openAsBlobSync"],
  "fs/promises": ["mkdtempDisposable", "mkstemp"],
  http: [
    "isValidHeaderName",
    "isValidHeaderValue",
    "setGlobalProxyFromEnv",
    "websocketMask",
    "websocketUnmask",
  ],
  inspector: ["DOMStorage"],
  "inspector/promises": ["DOMStorage"],
  net: ["BoundSocket", "_TransferredBoundSocket"],
  perf_hooks: [
    "createSlidingWindowHistogram",
    "eventLoopUtilization",
    "importHistogram",
    "timerify",
  ],
  process: ["addUncaughtExceptionCaptureCallback"],
  sqlite: ["Database", "Session", "Statement"],
  "stream/consumers": ["bytes"],
  "stream/web": ["ReadableStreamTee"],
  test: ["expectFailure", "getTestContext"],
  tls: ["getCertificateCompressionAlgorithms"],
  url: ["URLPattern"],
  util: [
    "convertProcessSignalToExitCode",
    "debounce",
    "isPartialDeepStrictEqual",
    "markPromiseAsHandled",
    "throttle",
  ],
  v8: ["setHeapProfileNearHeapLimit", "startCpuProfile", "startHeapProfile"],
  worker_threads: ["locks"],
  zlib: [
    "ZipBuffer",
    "ZipEntry",
    "ZipFile",
    "crc32c",
    "createZipArchive",
    "createZipArchiveSync",
    "getMaxZipContentSize",
    "setMaxZipContentSize",
    "zipFiles",
  ],
}
const MODULES_MISSING_IN_NODE_22 = ["ffi"]

/** Every construct in a module that Node.js 22 cannot load, as text for the failure message. */
async function unreadableByNode22(code) {
  const found = new Set()
  // The compiler rewrites the syntax it knows to be newer than its target.
  const [asWritten, forNode22] = await Promise.all(
    ["esnext", "node22"].map((target) =>
      transformWithOxc(code, "module.mjs", { target, sourcemap: false }),
    ),
  )
  if (asWritten.code !== forNode22.code) {
    const kept = new Set(forNode22.code.split("\n").map((line) => line.trim()))
    const rewritten = asWritten.code.split("\n").find((line) => !kept.has(line.trim()))
    found.add(`syntax: ${rewritten?.trim().slice(0, 120)}`)
  }
  // It leaves regular expressions, import phases and built-in modules alone.
  const { program, errors } = parseSync("module.mjs", code)
  assert.deepEqual(errors, [])
  visit(program, (node) => {
    if (node.regex) {
      const pattern = node.regex.pattern.replace(/\\k<|\\.|\[(?:\\.|[^\]\\])*\]/gsu, "")
      const names = pattern.match(/\(\?<[^=!>][^>]*>/gu) ?? []
      if (/\(\?(?:[ims]+|[ims]*-[ims]+):/u.test(pattern) || new Set(names).size < names.length)
        found.add(`regular expression: ${node.raw}`)
    }
    if (node.phase) found.add(`import phase: ${node.phase}`)
    const source = node.type?.endsWith("Declaration") ? node.source?.value : undefined
    if (source === undefined) return
    const module = source.replace(/^node:/u, "")
    if (MODULES_MISSING_IN_NODE_22.includes(module)) found.add(`module: ${source}`)
    for (const { imported, local } of node.specifiers ?? []) {
      const name = (node.type === "ImportDeclaration" ? imported : local)?.name
      if (Object.hasOwn(MISSING_IN_NODE_22, module) && MISSING_IN_NODE_22[module].includes(name))
        found.add(`import: ${name} from ${source}`)
    }
  })
  return [...found]
}

function visit(node, see) {
  if (node === null || typeof node !== "object") return
  if (!Array.isArray(node)) see(node)
  for (const child of Object.values(node)) visit(child, see)
}

test("Node.js 22 can load every built module, so goppi can name the Node.js it needs", async () => {
  const output = await mkdtemp(join(tmpdir(), "goppi-unsupported-node-"))
  try {
    const { scripts } = JSON.parse(await readFile(join(root, "package.json"), "utf8"))
    const [, build] = /&& tsdown (.+?) &&/u.exec(scripts.build)
    // Declarations take most of the build's time and do not change the modules.
    const options = build.split(" ").filter((option) => option !== "--dts")
    execFileSync(
      process.execPath,
      ["node_modules/tsdown/dist/run.mjs", ...options, "--logLevel", "error", "--out-dir", output],
      { cwd: root, stdio: ["ignore", "ignore", "inherit"], timeout: 120_000 },
    )
    const modules = (await readdir(output, { recursive: true })).filter((name) =>
      name.endsWith(".mjs"),
    )
    for (const entry of ["cli.mjs", "index.mjs", "extension.mjs"])
      assert.ok(modules.includes(entry), `the build wrote no ${entry}`)
    const problems = await Promise.all(
      modules.map(async (name) =>
        (await unreadableByNode22(await readFile(join(output, name), "utf8"))).map(
          (problem) => `dist/${name}: ${problem}`,
        ),
      ),
    )
    assert.deepEqual(problems.flat(), [])
  } finally {
    await rm(output, { recursive: true, force: true })
  }
})

test("the check finds what Node.js 22 refuses, and only that", async () => {
  // Node.js 22.24.0 cannot load any of these.
  for (const code of [
    "function f(a) { using b = a }",
    "async function f(a) { await using b = a }",
    "const r = /(?i:a)b/",
    "const r = /(?-i:a)b/i",
    "const r = /(?<y>a)|(?<y>b)/",
    'import defer * as fs from "node:fs"',
    'import { mkdtempDisposableSync } from "node:fs"',
    'import { URLPattern as Pattern } from "url"',
    'export { URLPattern as Pattern } from "node:url"',
    'import * as ffi from "node:ffi"',
  ])
    assert.equal((await unreadableByNode22(code)).length, 1, code)
  // It loads each of these.
  for (const code of [
    "class A { static { this.x = 1 } #p; m() { return #p in this } }",
    "const r = /(?:i:a)(?<y>b)(?=c)(?<!d)(?<=e)\\k<y>/v",
    "const r = /\\(?i:a[(?i:]/",
    'import data from "./data.json" with { type: "json" }',
    'import fs, { mkdtempSync } from "node:fs"\nfs.mkdtempDisposableSync?.(mkdtempSync("x"))',
    'import { URLPattern } from "./url.mjs"',
    "const using = 1, defer = using",
  ])
    assert.deepEqual(await unreadableByNode22(code), [], code)
})
