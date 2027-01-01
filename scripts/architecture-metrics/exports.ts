import { dirname, join, relative, resolve, sep } from "node:path"

import * as ts from "typescript"

import { compareText, git, lineOf, referencedSymbol, resolveAlias } from "./common.js"

export type FileGroup = "src" | "tests" | "scripts" | "experiments"
export const fileGroups: readonly FileGroup[] = ["src", "tests", "scripts", "experiments"]

/** Repository files by group, root-relative POSIX paths. */
export type RepositoryFiles = ReadonlyMap<string, FileGroup>

export type ExportCategory =
  | "imported_by_src"
  | "imported_by_tests_and_scripts_only"
  | "imported_by_tests_only"
  | "imported_by_scripts_only"
  | "unimported_public_sdk"
  | "unimported_entry_file"
  | "unimported_experiments_only"
  | "unimported_path_loaded_module"
  | "unused_export_local_use"
  | "unused_dead"

export type ExportRow = Readonly<{
  path: string
  line: number
  name: string
  type_only: boolean
  /** Exported from the public entry too, whatever the category. */
  public_sdk: boolean
  category: ExportCategory
}>

const compilerOptions: ts.CompilerOptions = {
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  target: ts.ScriptTarget.ESNext,
  types: ["node", "vitest/globals"],
  noEmit: true,
  skipLibCheck: true,
  allowJs: true,
  checkJs: false,
  resolveJsonModule: true,
  allowImportingTsExtensions: true,
}

/**
 * src TypeScript sources plus the TypeScript and JavaScript files of tests, scripts, experiments,
 * as Git lists them: tracked and untracked files that no ignore rule excludes, the same files
 * `git status` compares for `worktree_clean`.
 */
export function listRepositoryFiles(root: string): RepositoryFiles {
  const paths = git(root, ["ls-files", "-z", "-co", "--exclude-standard", "--", ...fileGroups])
    .split("\0")
    .filter((path) => path.length > 0)
    .sort(compareText)
  const files = new Map<string, FileGroup>()
  for (const path of paths) {
    const group = fileGroups.find((name) => path.startsWith(`${name}/`))
    const pattern = group === "src" ? /\.(?:[cm]?ts|tsx)$/u : /\.(?:[cm]?ts|tsx|[cm]?js)$/u
    if (group !== undefined && pattern.test(path) && !/\.d\.[cm]?ts$/u.test(path))
      files.set(path, group)
  }
  return files
}

export function createRepositoryProgram(root: string, files: RepositoryFiles): ts.Program {
  const host = ts.createCompilerHost(compilerOptions)
  // Keep TypeScript diagnostics and JavaScript annotations without parsing documentation-only tags.
  host.jsDocParsingMode = ts.JSDocParsingMode.ParseForTypeErrors
  return ts.createProgram({
    host,
    rootNames: [...files.keys()].map((path) => join(root, path)),
    options: compilerOptions,
  })
}

/**
 * Classifies every original export of a src file by who imports it. Re-exports count at their
 * origin and are not uses themselves; a namespace used whole uses every export of its module.
 */
export function classifyExports(
  program: ts.Program,
  input: Readonly<{
    root: string
    files: RepositoryFiles
    publicEntry: string
    entries: readonly string[]
  }>,
): readonly ExportRow[] {
  const checker = program.getTypeChecker()
  const groupOf = (path: string) => input.files.get(path)
  const sourceFileOf = (path: string) => program.getSourceFile(join(input.root, path))
  const records = new Map<ts.Symbol, ExportRecord>()
  const moduleExports = new Map<string, ReadonlySet<ts.Symbol>>()
  for (const [path, group] of input.files) {
    if (group !== "src") continue
    const sourceFile = sourceFileOf(path)
    const moduleSymbol = sourceFile && checker.getSymbolAtLocation(sourceFile)
    if (sourceFile === undefined || moduleSymbol === undefined) continue
    const resolved = new Set<ts.Symbol>()
    for (const exported of checker.getExportsOfModule(moduleSymbol)) {
      const symbol = resolveAlias(exported, checker)
      resolved.add(symbol)
      const declaration = symbol.declarations?.find((node) => node.getSourceFile() === sourceFile)
      if (declaration === undefined || records.has(symbol)) continue
      records.set(symbol, {
        path,
        name: exported.getName(),
        line: lineOf(sourceFile, declaration.getStart(sourceFile)),
        typeOnly: (symbol.flags & ts.SymbolFlags.Value) === 0,
        symbol,
        users: new Set(),
        localUse: false,
      })
    }
    moduleExports.set(path, resolved)
  }

  const use = (symbol: ts.Symbol | undefined, user: string) => {
    if (symbol === undefined) return
    const record = records.get(resolveAlias(symbol, checker))
    const group = groupOf(user)
    if (record !== undefined && record.path !== user && group !== undefined) record.users.add(group)
  }
  const useModule = (
    moduleSymbol: ts.Symbol | undefined,
    user: string,
    names?: readonly string[],
  ) => {
    if (moduleSymbol === undefined) return
    for (const exported of checker.getExportsOfModule(resolveAlias(moduleSymbol, checker)))
      if (names === undefined || names.includes(exported.getName())) use(exported, user)
  }
  const pathLoaded = new Set<string>()
  for (const user of input.files.keys()) {
    const sourceFile = sourceFileOf(user)
    if (sourceFile === undefined) continue
    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) && node.importClause !== undefined) {
        const { name, namedBindings } = node.importClause
        if (name !== undefined) use(checker.getSymbolAtLocation(name), user)
        if (namedBindings !== undefined && ts.isNamedImports(namedBindings))
          for (const element of namedBindings.elements)
            use(checker.getSymbolAtLocation(element.name), user)
        if (namedBindings !== undefined && ts.isNamespaceImport(namedBindings)) {
          const members = namespaceMembers(sourceFile, namedBindings.name, checker)
          if (members === undefined)
            useModule(checker.getSymbolAtLocation(node.moduleSpecifier), user)
          else for (const member of members) use(member, user)
        }
      } else if (isDynamicImport(node)) {
        const names = dynamicImportNames(node, sourceFile)
        useModule(checker.getSymbolAtLocation(node.arguments[0]), user, names)
      } else if (ts.isImportTypeNode(node)) {
        if (node.qualifier !== undefined)
          use(
            checker.getSymbolAtLocation(
              ts.isQualifiedName(node.qualifier) ? node.qualifier.right : node.qualifier,
            ),
            user,
          )
        else if (ts.isLiteralTypeNode(node.argument))
          useModule(checker.getSymbolAtLocation(node.argument.literal), user)
      } else if (isVitestModuleImport(node)) {
        const resolved = ts.resolveModuleName(
          node.arguments[0].text,
          sourceFile.fileName,
          compilerOptions,
          ts.sys,
        ).resolvedModule?.resolvedFileName
        const target = resolved === undefined ? undefined : program.getSourceFile(resolved)
        if (target !== undefined) useModule(checker.getSymbolAtLocation(target), user)
      } else if (
        ts.isStringLiteralLike(node) &&
        groupOf(user) !== "src" &&
        /(?:^|\/)src\/[^"'`]+\.(?:ts|mts|js)$/u.test(node.text) &&
        !isModuleSpecifierLike(node)
      ) {
        // A path handed to a child process or `new URL(...)`: its exports may be used unimported.
        const loaded = [
          resolve(dirname(join(input.root, user)), node.text),
          join(input.root, node.text),
        ]
          .map((path) => posixRelative(input.root, path).replace(/\.js$/u, ".ts"))
          .find((path) => groupOf(path) === "src")
        if (loaded !== undefined) pathLoaded.add(loaded)
      }
      ts.forEachChild(node, visit)
    }
    visit(sourceFile)
  }

  const publicSymbols = moduleExports.get(input.publicEntry) ?? new Set<ts.Symbol>()
  const unimported = [...records.values()].filter((record) => !importedByRepository(record))
  for (const [path, group] of groupBy(unimported, (record) => record.path)) {
    const sourceFile = sourceFileOf(path)
    if (sourceFile !== undefined) markLocalUse(sourceFile, group, checker)
  }
  return [...records.values()]
    .map((record) => ({
      path: record.path,
      line: record.line,
      name: record.name,
      type_only: record.typeOnly,
      public_sdk: publicSymbols.has(record.symbol),
      category: category(record, publicSymbols, input.entries, pathLoaded),
    }))
    .sort(
      (left, right) =>
        compareText(left.path, right.path) ||
        left.line - right.line ||
        compareText(left.name, right.name),
    )
}

type ExportRecord = {
  readonly path: string
  readonly name: string
  readonly line: number
  readonly typeOnly: boolean
  readonly symbol: ts.Symbol
  readonly users: Set<FileGroup>
  localUse: boolean
}

/** Members read as `ns.member` or `ns.Type`; undefined when the namespace is used whole. */
function namespaceMembers(
  sourceFile: ts.SourceFile,
  name: ts.Identifier,
  checker: ts.TypeChecker,
): readonly (ts.Symbol | undefined)[] | undefined {
  const namespace = checker.getSymbolAtLocation(name)
  const members: (ts.Symbol | undefined)[] = []
  let whole = false
  const scan = (node: ts.Node): void => {
    if (
      ts.isIdentifier(node) &&
      node !== name &&
      node.text === name.text &&
      referencedSymbol(node, checker) === namespace
    ) {
      const parent = node.parent
      if (ts.isPropertyAccessExpression(parent) && parent.expression === node)
        members.push(checker.getSymbolAtLocation(parent.name))
      else if (ts.isQualifiedName(parent) && parent.left === node)
        members.push(checker.getSymbolAtLocation(parent.right))
      else whole = true
    }
    ts.forEachChild(node, scan)
  }
  scan(sourceFile)
  return whole ? undefined : members
}

type DynamicImport = ts.CallExpression & { readonly arguments: readonly [ts.Expression] }

function isDynamicImport(node: ts.Node): node is DynamicImport {
  return (
    ts.isCallExpression(node) &&
    node.expression.kind === ts.SyntaxKind.ImportKeyword &&
    node.arguments[0] !== undefined
  )
}

/** `const { a } = await import(x)` and `(await import(x)).a` name their exports; else all. */
function dynamicImportNames(
  node: ts.CallExpression,
  sourceFile: ts.SourceFile,
): readonly string[] | undefined {
  let parent = node.parent
  while (ts.isAwaitExpression(parent) || ts.isParenthesizedExpression(parent))
    parent = parent.parent
  if (ts.isVariableDeclaration(parent) && ts.isObjectBindingPattern(parent.name))
    return parent.name.elements.map((element) =>
      (element.propertyName ?? element.name).getText(sourceFile),
    )
  if (ts.isPropertyAccessExpression(parent)) return [parent.name.text]
  return undefined
}

type VitestModuleImport = ts.CallExpression & {
  readonly arguments: readonly [ts.StringLiteral]
}

function isVitestModuleImport(node: ts.Node): node is VitestModuleImport {
  return (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    ts.isIdentifier(node.expression.expression) &&
    node.expression.expression.text === "vi" &&
    (node.expression.name.text === "importActual" || node.expression.name.text === "importMock") &&
    node.arguments[0] !== undefined &&
    ts.isStringLiteral(node.arguments[0])
  )
}

function isModuleSpecifierLike(node: ts.Node): boolean {
  const parent = node.parent
  if (
    (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) &&
    parent.moduleSpecifier === node
  )
    return true
  if (
    ts.isCallExpression(parent) &&
    (parent.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isPropertyAccessExpression(parent.expression) &&
        ts.isIdentifier(parent.expression.expression) &&
        parent.expression.expression.text === "vi"))
  )
    return true
  if (ts.isLiteralTypeNode(parent) && ts.isImportTypeNode(parent.parent)) return true
  return ts.isExternalModuleReference(parent)
}

function markLocalUse(
  sourceFile: ts.SourceFile,
  records: readonly ExportRecord[],
  checker: ts.TypeChecker,
): void {
  const bySymbol = new Map(records.map((record) => [record.symbol, record]))
  const names = new Set(records.map((record) => record.symbol.getName()))
  const scan = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && names.has(node.text)) {
      const symbol = referencedSymbol(node, checker)
      const record = symbol === undefined ? undefined : bySymbol.get(resolveAlias(symbol, checker))
      if (
        record !== undefined &&
        !record.symbol.declarations?.some(
          (declaration) => ts.getNameOfDeclaration(declaration) === node,
        ) &&
        !ts.isExportSpecifier(node.parent) &&
        !ts.isExportAssignment(node.parent)
      )
        record.localUse = true
    }
    ts.forEachChild(node, scan)
  }
  scan(sourceFile)
}

function importedByRepository(record: ExportRecord): boolean {
  return record.users.has("src") || record.users.has("tests") || record.users.has("scripts")
}

function category(
  record: ExportRecord,
  publicSymbols: ReadonlySet<ts.Symbol>,
  entries: readonly string[],
  pathLoaded: ReadonlySet<string>,
): ExportCategory {
  const { users } = record
  if (users.has("src")) return "imported_by_src"
  if (users.has("tests") && users.has("scripts")) return "imported_by_tests_and_scripts_only"
  if (users.has("tests")) return "imported_by_tests_only"
  if (users.has("scripts")) return "imported_by_scripts_only"
  if (publicSymbols.has(record.symbol)) return "unimported_public_sdk"
  if (entries.includes(record.path)) return "unimported_entry_file"
  if (users.has("experiments")) return "unimported_experiments_only"
  if (pathLoaded.has(record.path)) return "unimported_path_loaded_module"
  return record.localUse ? "unused_export_local_use" : "unused_dead"
}

function groupBy<T>(values: readonly T[], key: (value: T) => string): ReadonlyMap<string, T[]> {
  const groups = new Map<string, T[]>()
  for (const value of values) {
    const group = groups.get(key(value)) ?? []
    group.push(value)
    groups.set(key(value), group)
  }
  return groups
}

function posixRelative(root: string, path: string): string {
  return relative(root, path).split(sep).join("/")
}
