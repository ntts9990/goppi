import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, posix } from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"
import { packReleaseTarball } from "./release-tarball.mjs"

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url))
const automaticPackageFiles = new Set(["LICENSE", "README.md", "package.json"])
const explicitPackageFiles = new Set([
  "SECURITY.md",
  "README.ko.md",
  "assets/brand/goppi-mark.svg",
  "assets/brand/goppi-lockup-light.svg",
  "assets/brand/goppi-lockup-dark.svg",
  "docs/QUICKSTART.md",
  "docs/QUICKSTART.en.md",
  "docs/TASK_QUICKSTART.md",
  "docs/FIRST_OWN_EVALUATION.md",
  "docs/OPERATOR_ANSWER_ASSESSMENT.md",
  "docs/OPERATOR_ANSWER_EXCHANGE_PROFILE.md",
  "docs/PREVIEW_EXAMPLE.md",
  "docs/EVALSET_INVENTORY.md",
  "docs/LOCAL_NATIVE_EVALUATION.md",
  "docs/LOCAL_DOCKER_EVALUATION.md",
  "docs/LOCAL_AA_PAIR.md",
  "docs/MCP.md",
  "docs/MEASUREMENT_PROFILES.md",
  "docs/OPERATIONS_RUNBOOK.md",
  "docs/BASELINE_DISCOVERY.md",
  "docs/PAIRED_EXPORT.md",
  "docs/STATISTICS_COMMON_POLICY_V1.md",
  "docs/OBSERVATION_STORAGE.md",
  "docs/PRODUCT_CONTRACT.md",
  "docs/REPORT_SCHEMA.md",
  "docs/SUPPORT_MATRIX.md",
  "resources/codex/goppi-assessment/SKILL.md",
  "resources/operator-answer-exchange/evidence_result.v1.schema.json",
  "resources/cli-error/cli_error.v2.schema.json",
  "THIRD_PARTY_NOTICES.md",
  "docker/pi-1.8.0/.dockerignore",
  "docker/pi-1.8.0/Dockerfile",
  "docker/pi-1.8.0/THIRD_PARTY_NOTICES.txt",
  "docker/pi-1.8.0/build-and-inspect.sh",
  "docker/pi-1.8.0/package.json",
  "docker/pi-1.8.0/package-lock.json",
  "docker/pi-1.8.0/verify-closure.mjs",
  "docker/pi-1.8.0/verify-model-catalog.mjs",
])
/**
 * The build entries and their declarations: what package.json declares (exports, types, bin,
 * pi.extensions) and the runtime executables spawned by path. The bundler names every other dist
 * file, so those are allowed only as the import closure of these entries.
 */
const buildEntryFiles = new Set([
  "dist/index.mjs",
  "dist/index.d.mts",
  "dist/cli.mjs",
  "dist/cli.d.mts",
  "dist/extension.mjs",
  "dist/extension.d.mts",
  "dist/runtime/native-pi-launcher-v3.mjs",
  "dist/runtime/native-pi-launcher-v3.d.mts",
  "dist/runtime/native-supervisor.mjs",
  "dist/runtime/native-supervisor.d.mts",
])
const mcpSdk = "@modelcontextprotocol/"
const shortCircuitOperators = new Set([
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.QuestionQuestionToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
])

const temporaryRoot = await mkdtemp(join(tmpdir(), "goppi-package-content-"))

try {
  // The files of the tarball the release publishes.
  const packed = packReleaseTarball(repositoryRoot, temporaryRoot)
  const packagePaths = execFileSync("tar", ["-tzf", join(temporaryRoot, packed.name)], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  })
    .split("\n")
    .filter((entry) => entry !== "" && !entry.endsWith("/"))
    .map((entry) => {
      assert.ok(entry.startsWith("package/"), `tarball entry outside package/: ${entry}`)
      return entry.slice("package/".length)
    })
  const manifest = JSON.parse(await readFile(join(repositoryRoot, "package.json"), "utf8"))
  assertPackage(manifest, packagePaths, (path) => readFileSync(join(repositoryRoot, path), "utf8"))

  // The self-tests run the same check on fixture packages: the listed files, the build entries and
  // any extra paths, read from the given sources (any other file reads as empty).
  const listed = [...automaticPackageFiles, ...explicitPackageFiles, ...buildEntryFiles]
  const fixture = (sources) => (path) => sources[path] ?? ""
  const check = (extra, sources = {}, declared = manifest) =>
    assertPackage(declared, [...listed, ...extra], fixture(sources))
  for (const forbidden of [
    "tests/e2e/packed-consumer.mjs",
    "docs/refactoring-course/dist/index.html",
    ".env",
    ".goppi/config.json",
    ".omx/state/ralph-state.json",
    ".omc/state.json",
    ".omo/evidence/run.json",
    "dist/debug.txt",
    "dist/extension.mjs.map",
    "dist/runtime/native-pi-launcher.mjs",
    "dist/runtime/native-pi-launcher-v2.mjs",
    "dist/task-debug-leftover.mjs",
    "src/cli.ts",
    "tests/fixtures/private.json",
    "docker/pi-0.84.4/Dockerfile",
    "docker/pi-1.3.0/Dockerfile",
    "docs/AUTOMATION_SETUP.ko.md",
    "docs/DIRECTIONAL_DESIGN_DIAGNOSTICS.md",
    "docs/TANGO_DESIGN_DIAGNOSTICS.md",
  ]) {
    assert.throws(() => check([forbidden]), /not allowed in the published package/)
  }
  assert.throws(
    () =>
      assertPackage(
        manifest,
        listed.filter((path) => path !== "dist/runtime/native-supervisor.mjs"),
        fixture({}),
      ),
    /dist\/runtime\/native-supervisor\.mjs is a build entry missing from the package/,
  )
  assert.throws(
    () => check([], { "dist/index.mjs": 'import "./gone-AbCd1234.mjs"' }),
    /dist\/index\.mjs imports dist\/gone-AbCd1234\.mjs, which is not in the package/,
  )
  for (const declared of [
    { exports: { ".": { import: "./dist/goppi.mjs" } } },
    { types: "./dist/goppi.mjs" },
    { bin: { goppi: "./dist/goppi.mjs" } },
    { pi: { extensions: ["./dist/goppi.mjs"] } },
  ]) {
    assert.throws(
      () => check([], {}, declared),
      /package\.json declares dist\/goppi\.mjs, which is not in the package/,
    )
    assert.throws(
      () => check(["dist/goppi.mjs"], {}, declared),
      /package\.json declares dist\/goppi\.mjs, which is not a build entry/,
    )
  }
  assert.throws(
    () =>
      assertPackage(
        manifest,
        listed.filter((path) => path !== "SECURITY.md"),
        fixture({}),
      ),
    /SECURITY\.md must be included in the package/,
  )
  assert.throws(
    () => check([], { "docs/MCP.md": "[gone](GONE.md)" }),
    /docs\/MCP\.md links outside the package: GONE\.md/,
  )
  assert.throws(
    () => check([], { "docs/LOCAL_DOCKER_EVALUATION.md": "[CI](LOCAL_CI.md#github-cost-policy)" }),
    /docs\/LOCAL_DOCKER_EVALUATION\.md links outside the package: LOCAL_CI\.md#github-cost-policy/,
  )
  // A new shared chunk under any name passes, also through a runtime entry's parent path. A
  // declaration names a chunk by its JavaScript specifier, as tsdown writes it, and TypeScript
  // reads the .d.mts file first and the .mjs file last.
  assert.doesNotThrow(() =>
    check(
      [
        "dist/executor-environment-AbCd1234.mjs",
        "dist/common-AbCd1234.mjs",
        "dist/contracts-AbCd1234.d.mts",
        "dist/types-AbCd1234.d.mts",
        "dist/plain-AbCd1234.mjs",
      ],
      {
        "dist/index.mjs": 'export { a } from "./executor-environment-AbCd1234.mjs"',
        "dist/index.d.mts": 'import { t as A } from "./contracts-AbCd1234.mjs"',
        "dist/extension.d.mts": 'export type B = import("./types-AbCd1234.mjs").B',
        "dist/cli.d.mts": 'export { c } from "./plain-AbCd1234.mjs"',
        "dist/runtime/native-supervisor.mjs": 'import { b } from "../common-AbCd1234.mjs"',
      },
    ),
  )
  // An import() of a template literal without substitutions names its chunk; one with them is
  // computed, so its chunk fails as unimported.
  assert.doesNotThrow(() =>
    check(["dist/lazy-AbCd1234.mjs"], {
      "dist/cli.mjs": "export const run = () => import(`./lazy-AbCd1234.mjs`)",
    }),
  )
  assert.throws(
    () =>
      check(["dist/lazy-AbCd1234.mjs"], {
        "dist/cli.mjs": `export const run = (hash) => import(\`./lazy-\${hash}.mjs\`)`,
      }),
    /dist\/lazy-AbCd1234\.mjs is not allowed in the published package/,
  )
  const mcpServer = `import { McpServer } from "${mcpSdk}server"`
  // A build entry loads the SDK at startup when it imports the MCP chunk statically or through an
  // import() outside every function and branch, or reads a chunk that loads any SDK path so.
  for (const [entry, source] of [
    ["dist/index.mjs", 'import "./mcp-AbCd1234.mjs"'],
    ["dist/cli.mjs", 'import { runMcpServer } from "./mcp-AbCd1234.mjs"'],
    ["dist/index.mjs", 'await import("./mcp-AbCd1234.mjs")'],
  ]) {
    assert.throws(
      () =>
        check(["dist/mcp-AbCd1234.mjs"], { [entry]: source, "dist/mcp-AbCd1234.mjs": mcpServer }),
      /eagerly loads the MCP SDK/,
    )
  }
  for (const chunk of [
    `import { serveStdio } from "${mcpSdk}server/stdio"`,
    `await import("${mcpSdk}server")`,
    `if (await import("${mcpSdk}server")) start()`,
    `do await import("${mcpSdk}server"); while (retry)`,
  ]) {
    assert.throws(
      () =>
        check(["dist/mcp-AbCd1234.mjs"], {
          "dist/index.mjs": 'import "./mcp-AbCd1234.mjs"',
          "dist/mcp-AbCd1234.mjs": chunk,
        }),
      /eagerly loads the MCP SDK/,
    )
  }
  // A second lazy unit loads the SDK, through the MCP chunk or by the SDK's own name.
  for (const task of [
    'import "./mcp-AbCd1234.mjs"',
    `await import("${mcpSdk}sdk/client/index.js")`,
    `export const client = () => import("${mcpSdk}sdk/client/index.js")`,
  ]) {
    assert.throws(
      () =>
        check(["dist/mcp-AbCd1234.mjs", "dist/task-AbCd1234.mjs"], {
          "dist/cli.mjs":
            'if (command === "mcp") await import("./mcp-AbCd1234.mjs")\nelse await import("./task-AbCd1234.mjs")',
          "dist/mcp-AbCd1234.mjs": mcpServer,
          "dist/task-AbCd1234.mjs": task,
        }),
      /MCP SDK loads behind more than one dynamic import/,
    )
  }
  // One lazy unit loads the SDK behind the CLI's branch, as dist/cli.mjs does, and may load more of
  // it by name; a declaration that names SDK types loads nothing.
  assert.doesNotThrow(() =>
    check(["dist/mcp-AbCd1234.mjs"], {
      "dist/cli.mjs": 'if (process.argv[2] === "mcp") await import("./mcp-AbCd1234.mjs")',
      "dist/mcp-AbCd1234.mjs": `${mcpServer}\nexport const stdio = () => import("${mcpSdk}server/stdio")`,
      "dist/index.d.mts": `import type { McpServer } from "${mcpSdk}server"\nexport type S = import("${mcpSdk}server").McpServer`,
    }),
  )
  // An import() of the SDK by name that the module may skip is one lazy unit, not an eager load.
  for (const cli of [
    `export const serve = () => import("${mcpSdk}server")`,
    `if (process.argv[2] === "mcp") await import("${mcpSdk}server")`,
    `switch (process.argv[2]) { case "mcp": await import("${mcpSdk}server") }`,
    `process.argv[2] === "mcp" && (await import("${mcpSdk}server"))`,
    `const server = process.argv[2] === "mcp" ? await import("${mcpSdk}server") : undefined`,
    `for (const name of process.argv.slice(2)) await import("${mcpSdk}server")`,
    `try { start() } catch { await import("${mcpSdk}server") }`,
  ]) {
    assert.doesNotThrow(() => check([], { "dist/cli.mjs": cli }))
  }

  const fixturePaths = new Set(["docs/GUIDE.md", "docs/SHIPPED.md", "docs/IMAGE.png", "SHIPPED.md"])
  assert.throws(
    () => assertPackagedDocumentLinks("docs/GUIDE.md", "[missing](MISSING.md)", fixturePaths),
    /docs\/GUIDE\.md links outside the package: MISSING\.md/,
  )
  assert.throws(
    () => assertPackagedDocumentLinks("docs/GUIDE.md", "[root](/SHIPPED.md)", fixturePaths),
    /docs\/GUIDE\.md links outside the package: \/SHIPPED\.md/,
  )
  for (const source of [
    '<a href="MISSING.md">missing</a>',
    "<img src='MISSING.png'>",
    '<source srcset="MISSING.png">',
  ]) {
    assert.throws(
      () => assertPackagedDocumentLinks("docs/GUIDE.md", source, fixturePaths),
      /docs\/GUIDE\.md links outside the package: MISSING/,
    )
  }
  assert.throws(
    () =>
      assertPackagedDocumentLinks(
        "docs/GUIDE.md",
        '<source srcset="IMAGE.png 1x, MISSING.png 2x">',
        fixturePaths,
      ),
    /unsupported srcset/,
  )
  assert.doesNotThrow(() =>
    assertPackagedDocumentLinks(
      "docs/GUIDE.md",
      '[shipped](./nested/../SHIPPED.md#part) [web](https://example.com/page) [here](#part) <a href="SHIPPED.md#part">local</a> <img src="IMAGE.png"> <source srcset="IMAGE.png 1x"> <a href="mailto:help@example.com">email</a>',
      fixturePaths,
    ),
  )
  console.log(
    JSON.stringify({
      negative_rejections: [
        ".env",
        ".goppi",
        ".omx",
        ".omc",
        ".omo",
        "course",
        "source_map",
        "tests",
        "source_only_docs",
        "legacy_docker_bootstrap",
        "legacy_native_launcher",
        "unimported_dist_file",
        "missing_build_entry",
        "missing_import_target",
        "undeclared_entry",
        "eager_mcp_sdk",
        "second_mcp_unit",
      ],
      package_paths: [...packagePaths].sort(),
      status: "allowed",
    }),
  )
} finally {
  await rm(temporaryRoot, { force: true, recursive: true })
}

/** The whole package check, run on the packed package and on every self-test fixture. */
function assertPackage(manifest, packagePaths, readSource) {
  const shippedPaths = new Set(packagePaths)
  assertDeclaredEntries(manifest, shippedPaths)
  assertPackageContent(packagePaths, readSource)
  assertRequiredPackageFiles(packagePaths)
  for (const document of packagePaths.filter((path) => /\.(?:md|html)$/iu.test(path))) {
    assertPackagedDocumentLinks(document, readSource(document), shippedPaths)
  }
}

/** Every path package.json declares for consumers or hosts ships, and in dist is a build entry. */
function assertDeclaredEntries(manifest, shippedPaths) {
  const leaves = (value) =>
    typeof value === "string" ? [value] : Object.values(value ?? {}).flatMap(leaves)
  for (const path of [
    ...leaves(manifest.exports),
    ...leaves(manifest.types),
    ...leaves(manifest.bin),
    ...leaves(manifest.pi?.extensions),
  ]) {
    const file = posix.normalize(path)
    assert.ok(shippedPaths.has(file), `package.json declares ${file}, which is not in the package`)
    assert.ok(
      !file.startsWith("dist/") || buildEntryFiles.has(file),
      `package.json declares ${file}, which is not a build entry`,
    )
  }
}

/**
 * Listed files outside dist, and in dist the import closure of the build entries (moduleRequests).
 * The bundler's chunk names are not part of the contract. A dist file reached only through a URL
 * or a computed import() is not in the closure, so it fails as unimported. The MCP SDK stays behind
 * the CLI's one lazy server import: no build entry loads it at startup, and at most one lazy unit
 * loads it, either an import() target whose static closure imports it or a file that imports it by
 * name in a deferred import(). Only literal specifiers count: the SDK loaded through
 * createRequire(...) or a computed import() passes unseen, and so does an import() in a function
 * or branch that the module runs at startup.
 */
function assertPackageContent(packagePaths, readSource) {
  const shipped = new Set(packagePaths)
  for (const entry of buildEntryFiles) {
    assert.ok(shipped.has(entry), `${entry} is a build entry missing from the package`)
  }
  const modules = new Map()
  const pending = [...buildEntryFiles]
  while (pending.length > 0) {
    const file = pending.pop()
    if (modules.has(file)) continue
    const module = moduleRequests(file, readSource(file), shipped)
    modules.set(file, module)
    for (const target of [...module.static, ...module.dynamic]) {
      assert.ok(shipped.has(target), `${file} imports ${target}, which is not in the package`)
      pending.push(target)
    }
  }
  const unlisted = packagePaths.find((path) =>
    path.startsWith("dist/")
      ? !modules.has(path)
      : !automaticPackageFiles.has(path) && !explicitPackageFiles.has(path),
  )
  assert.equal(unlisted, undefined, `${unlisted} is not allowed in the published package`)
  const loadsMcp = (root) => {
    const seen = new Set()
    const stack = [root]
    while (stack.length > 0) {
      const file = stack.pop()
      if (seen.has(file)) continue
      seen.add(file)
      if (modules.get(file).mcp) return true
      stack.push(...modules.get(file).static)
    }
    return false
  }
  for (const entry of buildEntryFiles) {
    assert.ok(!loadsMcp(entry), `${entry} eagerly loads the MCP SDK`)
  }
  const lazyTargets = new Set([...modules.values()].flatMap((module) => module.dynamic))
  const mcpUnits = [
    ...new Set([
      ...[...lazyTargets].filter(loadsMcp),
      ...[...modules].filter(([, module]) => module.lazyMcp).map(([file]) => file),
    ]),
  ]
  assert.ok(
    mcpUnits.length <= 1,
    `the MCP SDK loads behind more than one dynamic import: ${mcpUnits.join(", ")}`,
  )
}

/**
 * One file's relative module requests (ECMAScript module requests and import calls; Node.js
 * relative specifiers, resolved against the importing file). Static requests run while the module
 * evaluates: import and export declarations, a declaration's import types, and an import() outside
 * every function and branch. Any other import() is deferred (dynamic). A declaration resolves a
 * ".mjs" specifier as TypeScript does, to ".mts", then ".d.mts", then ".mjs" (TypeScript Modules
 * Reference, "File extension substitution", TypeScript-Website e5652f43, checked 2026-11-15).
 * `mcp` marks a file that loads the MCP SDK while it evaluates, `lazyMcp` one that imports it by
 * name in a deferred import().
 */
function moduleRequests(file, source, shippedPaths) {
  const declaration = file.endsWith(".d.mts")
  const parsed = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    false,
    declaration ? ts.ScriptKind.TS : ts.ScriptKind.JS,
  )
  const module = { static: [], dynamic: [], mcp: false, lazyMcp: false }
  const local = (specifier) => {
    if (!specifier.startsWith("./") && !specifier.startsWith("../")) return undefined
    const path = posix.normalize(posix.join(posix.dirname(file), specifier))
    if (!declaration || !path.endsWith(".mjs")) return path
    const stem = path.slice(0, -".mjs".length)
    return [`${stem}.mts`, `${stem}.d.mts`].find((typed) => shippedPaths.has(typed)) ?? path
  }
  const visit = (node, deferred) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const specifier = node.moduleSpecifier.text
      if (specifier.startsWith(mcpSdk) && !declaration) module.mcp = true
      const target = local(specifier)
      if (target !== undefined) module.static.push(target)
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      const target = local(node.argument.literal.text)
      if (target !== undefined) module.static.push(target)
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length > 0 &&
      ts.isStringLiteralLike(node.arguments[0])
    ) {
      const specifier = node.arguments[0].text
      if (specifier.startsWith(mcpSdk)) module[deferred ? "lazyMcp" : "mcp"] = true
      const target = local(specifier)
      const requests = deferred ? module.dynamic : module.static
      if (target !== undefined) requests.push(target)
    }
    ts.forEachChild(node, (child) => visit(child, deferred || deferredChild(node, child)))
  }
  visit(parsed, false)
  return module
}

/** Whether evaluating `node` may skip `child`: a function body, a branch, a loop body or a catch. */
function deferredChild(node, child) {
  if (ts.isFunctionLike(node) || ts.isCaseBlock(node) || ts.isCatchClause(node)) return true
  if (ts.isIfStatement(node)) return child !== node.expression
  if (ts.isConditionalExpression(node)) return child !== node.condition
  if (ts.isBinaryExpression(node)) {
    return child === node.right && shortCircuitOperators.has(node.operatorToken.kind)
  }
  return ts.isIterationStatement(node, false) && !ts.isDoStatement(node) && child === node.statement
}

function assertRequiredPackageFiles(packagePaths) {
  for (const requiredFile of explicitPackageFiles) {
    assert.ok(
      packagePaths.includes(requiredFile),
      `${requiredFile} must be included in the package`,
    )
  }
}

/** Controlled literal Markdown links and quoted HTML href/src/single-URL srcset in shipped docs. */
function assertPackagedDocumentLinks(document, source, packagePaths) {
  for (const match of source.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/gu)) {
    assertLocalTarget(document, match[1], packagePaths)
  }
  for (const match of source.matchAll(/\s(?:href|src)\s*=\s*(["'])([\s\S]*?)\1/giu)) {
    assertLocalTarget(document, match[2], packagePaths)
  }
  for (const match of source.matchAll(/\ssrcset\s*=\s*(["'])([\s\S]*?)\1/giu)) {
    const candidate = match[2].trim()
    assert.ok(!candidate.includes(","), `${document} has unsupported srcset`)
    const [target] = candidate.split(/\s+/u)
    assertLocalTarget(document, target, packagePaths)
  }
}

function assertLocalTarget(document, rawTarget, packagePaths) {
  const target = rawTarget.trim()
  if (!target || target.startsWith("#") || target.startsWith("//")) return
  if (/^[a-z][a-z0-9+.-]*:/iu.test(target)) return
  const fileTarget = target.split(/[?#]/u)[0]
  if (!fileTarget) return
  assert.ok(!fileTarget.startsWith("/"), `${document} links outside the package: ${target}`)
  const destination = posix.normalize(posix.join(posix.dirname(document), decodeURI(fileTarget)))
  assert.ok(packagePaths.has(destination), `${document} links outside the package: ${target}`)
}
