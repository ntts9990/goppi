import { readdir } from "node:fs/promises"
import { isBuiltin } from "node:module"
import { dirname, isAbsolute, relative, resolve, sep } from "node:path"

import * as ts from "typescript"

import type {
  DependencyEdge,
  ExportedBinding,
  ImportedBinding,
  ModuleGraph,
  SymbolOrigin,
  UnsupportedForm,
} from "./semantic-types.js"

const compilerOptions: ts.CompilerOptions = {
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  target: ts.ScriptTarget.ESNext,
  types: ["node"],
  verbatimModuleSyntax: true,
}

const defaultLibraryDirectory = dirname(ts.getDefaultLibFilePath(compilerOptions))
const sharedDeclarations = new Map<
  string,
  { sourceFile: ts.SourceFile; jsDocMode: ts.JSDocParsingMode | undefined }
>()
const declarationCacheLimit = 512

function createGraphCompilerHost(): ts.CompilerHost {
  const host = ts.createCompilerHost(compilerOptions)
  const { getSourceFile } = host
  host.getSourceFile = (fileName, options, onError, shouldCreateNewSourceFile) => {
    // Share unchanged dependency syntax across Programs. Module resolution and the checker
    // remain scoped to each graph, and all user source files are parsed afresh.
    if (
      shouldCreateNewSourceFile ||
      !/\.d\.[cm]?ts$/u.test(fileName) ||
      (dirname(fileName) !== defaultLibraryDirectory &&
        !fileName.split(/[\\/]/u).includes("node_modules"))
    ) {
      return getSourceFile(fileName, options, onError, shouldCreateNewSourceFile)
    }
    const parseOptions = typeof options === "number" ? { languageVersion: options } : options
    const { languageVersion, impliedNodeFormat, jsDocParsingMode } = parseOptions
    const cached = sharedDeclarations.get(fileName)
    if (
      cached !== undefined &&
      cached.sourceFile.languageVersion === languageVersion &&
      cached.sourceFile.impliedNodeFormat === impliedNodeFormat &&
      cached.jsDocMode === jsDocParsingMode &&
      cached.sourceFile.text === host.readFile(fileName)
    ) {
      return cached.sourceFile
    }
    const sourceFile = getSourceFile(fileName, options, onError)
    sharedDeclarations.delete(fileName)
    if (sourceFile !== undefined) {
      sharedDeclarations.set(fileName, { sourceFile, jsDocMode: jsDocParsingMode })
      const oldest = sharedDeclarations.keys().next().value
      if (sharedDeclarations.size > declarationCacheLimit && oldest !== undefined)
        sharedDeclarations.delete(oldest)
    }
    return sourceFile
  }
  return host
}

export async function buildModuleGraph(root: string): Promise<ModuleGraph> {
  const absoluteRoot = resolve(root)
  const rootNames = await collectSourceFiles(absoluteRoot)
  const host = createGraphCompilerHost()
  const program = ts.createProgram({ options: compilerOptions, rootNames, host })
  const checker = program.getTypeChecker()
  const resolutionCache = ts.createModuleResolutionCache(
    host.getCurrentDirectory(),
    host.getCanonicalFileName,
    compilerOptions,
  )
  const context: GraphContext = { absoluteRoot, checker, resolutionCache }
  const modules = rootNames.map((file) => modulePath(file, absoluteRoot)).sort(compareText)
  const edges: DependencyEdge[] = []
  const bindings: ImportedBinding[] = []
  const exports: ExportedBinding[] = []
  const wildcards: { source: string; specifier: string }[] = []
  const unsupported: UnsupportedForm[] = []

  for (const sourcePath of rootNames) {
    const sourceFile = program.getSourceFile(sourcePath)
    if (sourceFile === undefined) continue
    const source = modulePath(sourceFile.fileName, absoluteRoot)
    collectStatements(sourceFile, source, context, edges, bindings, exports, wildcards)
    collectNestedForms(sourceFile, source, context, edges, bindings, unsupported)
  }

  return {
    root: absoluteRoot,
    modules,
    edges: sortRecords(edges),
    bindings: sortRecords(bindings),
    exports: sortRecords(exports),
    wildcards: sortRecords(wildcards),
    unsupported: sortRecords(unsupported),
  }
}

type GraphContext = Readonly<{
  absoluteRoot: string
  checker: ts.TypeChecker
  resolutionCache: ts.ModuleResolutionCache
}>

function collectStatements(
  sourceFile: ts.SourceFile,
  source: string,
  context: GraphContext,
  edges: DependencyEdge[],
  bindings: ImportedBinding[],
  exportedBindings: ExportedBinding[],
  wildcards: { source: string; specifier: string }[],
): void {
  for (const statement of sourceFile.statements) {
    if (ts.isImportDeclaration(statement)) {
      collectImport(statement, sourceFile, source, context, edges, bindings)
      continue
    }
    if (ts.isExportDeclaration(statement)) {
      collectExportDeclaration(
        statement,
        sourceFile,
        source,
        context,
        edges,
        bindings,
        exportedBindings,
        wildcards,
      )
      continue
    }
    collectLocalExports(statement, source, context, exportedBindings)
  }
}

function collectImport(
  declaration: ts.ImportDeclaration,
  sourceFile: ts.SourceFile,
  source: string,
  context: GraphContext,
  edges: DependencyEdge[],
  bindings: ImportedBinding[],
): void {
  const specifier = staticModuleText(declaration.moduleSpecifier)
  if (specifier === undefined) return
  const clause = declaration.importClause
  // Inline `type` specifiers still emit `import {}` with verbatimModuleSyntax.
  const typeOnly = clause?.isTypeOnly === true
  edges.push(makeEdge(source, specifier, "import", typeOnly, sourceFile, context))

  if (clause === undefined) {
    bindings.push({
      source,
      specifier,
      imported: "*",
      local: "",
      kind: "side_effect",
      typeOnly: false,
      origins: [],
    })
    return
  }
  if (clause.name !== undefined) {
    bindings.push({
      source,
      specifier,
      imported: "default",
      local: clause.name.text,
      kind: "default",
      typeOnly: clause.isTypeOnly,
      origins: originsForNode(clause.name, specifier, "default", context),
    })
  }
  const named = clause.namedBindings
  if (named === undefined) return
  if (ts.isNamespaceImport(named)) {
    bindings.push({
      source,
      specifier,
      imported: "*",
      local: named.name.text,
      kind: "namespace",
      typeOnly: clause.isTypeOnly,
      origins: namespaceOrigins(
        declaration.moduleSpecifier,
        specifier,
        sourceFile,
        context,
        clause.isTypeOnly,
      ),
    })
    return
  }
  for (const element of named.elements) {
    const imported = (element.propertyName ?? element.name).text
    bindings.push({
      source,
      specifier,
      imported,
      local: element.name.text,
      kind: "named",
      typeOnly: clause.isTypeOnly || element.isTypeOnly,
      origins: originsForNode(element.name, specifier, imported, context),
    })
  }
}

function collectExportDeclaration(
  declaration: ts.ExportDeclaration,
  sourceFile: ts.SourceFile,
  source: string,
  context: GraphContext,
  edges: DependencyEdge[],
  bindings: ImportedBinding[],
  exportedBindings: ExportedBinding[],
  wildcards: { source: string; specifier: string }[],
): void {
  const specifier = staticModuleText(declaration.moduleSpecifier)
  if (specifier !== undefined) {
    // Inline `type` specifiers still emit `export {}` with verbatimModuleSyntax.
    const typeOnly = declaration.isTypeOnly
    edges.push(makeEdge(source, specifier, "export", typeOnly, sourceFile, context))
  }

  const clause = declaration.exportClause
  if (clause === undefined) {
    if (specifier !== undefined) wildcards.push({ source, specifier })
    return
  }
  if (ts.isNamespaceExport(clause)) {
    if (specifier === undefined) return
    const origins = namespaceOrigins(
      declaration.moduleSpecifier,
      specifier,
      sourceFile,
      context,
      declaration.isTypeOnly,
    )
    bindings.push({
      source,
      specifier,
      imported: "*",
      local: clause.name.text,
      kind: "reexport",
      typeOnly: declaration.isTypeOnly,
      origins,
    })
    exportedBindings.push({
      source,
      name: clause.name.text,
      typeOnly: declaration.isTypeOnly,
      origins,
    })
    return
  }
  for (const element of clause.elements) {
    const imported = (element.propertyName ?? element.name).text
    const origins =
      specifier === undefined
        ? originsForLocalExport(element, sourceFile, source, imported, context)
        : originsForNode(element.name, specifier, imported, context)
    const typeOnly = declaration.isTypeOnly || element.isTypeOnly
    if (specifier !== undefined) {
      bindings.push({
        source,
        specifier,
        imported,
        local: element.name.text,
        kind: "reexport",
        typeOnly,
        origins,
      })
    }
    exportedBindings.push({ source, name: element.name.text, typeOnly, origins })
  }
}

function originsForLocalExport(
  element: ts.ExportSpecifier,
  sourceFile: ts.SourceFile,
  source: string,
  imported: string,
  context: GraphContext,
): readonly SymbolOrigin[] {
  const localNode = element.propertyName ?? element.name
  const symbol = context.checker.getSymbolAtLocation(localNode)
  const namespaceDeclaration = symbol
    ?.getDeclarations()
    ?.find((declaration): declaration is ts.NamespaceImport => ts.isNamespaceImport(declaration))
  const importDeclaration = findAncestor(
    namespaceDeclaration,
    (node): node is ts.ImportDeclaration => ts.isImportDeclaration(node),
  )
  if (importDeclaration !== undefined) {
    const specifier = staticModuleText(importDeclaration.moduleSpecifier)
    if (specifier !== undefined) {
      const importClause = importDeclaration.importClause
      const exportDeclaration = element.parent.parent
      const includeTypeOnly =
        importClause?.isTypeOnly === true ||
        element.isTypeOnly ||
        (ts.isExportDeclaration(exportDeclaration) && exportDeclaration.isTypeOnly)
      return namespaceOrigins(
        importDeclaration.moduleSpecifier,
        specifier,
        sourceFile,
        context,
        includeTypeOnly,
      )
    }
  }
  return originsForNode(element.name, source, imported, context)
}

function findAncestor<T extends ts.Node>(
  node: ts.Node | undefined,
  matches: (candidate: ts.Node) => candidate is T,
): T | undefined {
  let candidate = node?.parent
  while (candidate !== undefined) {
    if (matches(candidate)) return candidate
    candidate = candidate.parent
  }
  return undefined
}

function collectLocalExports(
  statement: ts.Statement,
  source: string,
  context: GraphContext,
  exportedBindings: ExportedBinding[],
): void {
  if (ts.isExportAssignment(statement)) {
    const origins = ts.isIdentifier(statement.expression)
      ? originsForNode(statement.expression, source, "default", context)
      : [{ module: source, name: "default" }]
    exportedBindings.push({ source, name: "default", typeOnly: false, origins })
    return
  }
  if (!hasModifier(statement, ts.SyntaxKind.ExportKeyword)) return
  if (ts.isVariableStatement(statement)) {
    for (const declaration of statement.declarationList.declarations) {
      for (const name of bindingNames(declaration.name)) {
        exportedBindings.push({
          source,
          name,
          typeOnly: false,
          origins: [{ module: source, name }],
        })
      }
    }
    return
  }
  if (!isNamedDeclarationStatement(statement)) return
  const isDefault = hasModifier(statement, ts.SyntaxKind.DefaultKeyword)
  const name = isDefault ? "default" : statement.name?.text
  if (name === undefined) return
  exportedBindings.push({
    source,
    name,
    typeOnly: ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement),
    origins: [{ module: source, name: statement.name?.text ?? name }],
  })
}

function collectNestedForms(
  sourceFile: ts.SourceFile,
  source: string,
  context: GraphContext,
  edges: DependencyEdge[],
  bindings: ImportedBinding[],
  unsupported: UnsupportedForm[],
): void {
  const visit = (node: ts.Node): void => {
    if (ts.isImportEqualsDeclaration(node)) {
      unsupported.push(unsupportedForm(source, "import_equals", node, sourceFile))
    } else if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "Function"
    ) {
      unsupported.push(unsupportedForm(source, "dynamic_function", node, sourceFile))
    } else if (ts.isImportTypeNode(node)) {
      const specifier = ts.isLiteralTypeNode(node.argument)
        ? staticModuleText(node.argument.literal)
        : undefined
      if (specifier !== undefined) {
        edges.push(makeEdge(source, specifier, "import_type", true, sourceFile, context))
      }
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const named = staticModuleText(node.arguments[0])
      const specifier = named ?? installedModuleSpecifier(source, node)
      if (specifier === undefined) {
        unsupported.push(unsupportedForm(source, "computed_import", node, sourceFile))
      } else {
        edges.push({
          ...makeEdge(source, specifier, "dynamic", false, sourceFile, context),
          ...(named === undefined ? { userInstalled: true as const } : {}),
        })
        bindings.push({
          source,
          specifier,
          imported: "*",
          local: dynamicLocalName(node),
          kind: "dynamic",
          typeOnly: false,
          origins: namespaceOrigins(node.arguments[0], specifier, sourceFile, context, false),
        })
      }
    } else if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "getBuiltinModule"
    ) {
      unsupported.push(unsupportedForm(source, "builtin_module_access", node, sourceFile))
    } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      if (node.expression.text === "require") {
        unsupported.push(unsupportedForm(source, "require", node, sourceFile))
      } else if (node.expression.text === "eval") {
        unsupported.push(unsupportedForm(source, "eval", node, sourceFile))
      } else if (node.expression.text === "Function") {
        unsupported.push(unsupportedForm(source, "dynamic_function", node, sourceFile))
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
}

function makeEdge(
  source: string,
  specifier: string,
  kind: DependencyEdge["kind"],
  typeOnly: boolean,
  sourceFile: ts.SourceFile,
  context: GraphContext,
): DependencyEdge {
  return {
    source,
    target: resolveTarget(specifier, sourceFile.fileName, context),
    specifier,
    kind,
    typeOnly,
  }
}

function resolveTarget(
  specifier: string,
  containingFile: string,
  context: GraphContext,
): string | null {
  if (!specifier.startsWith(".")) return null
  const resolved = ts.resolveModuleName(
    specifier,
    containingFile,
    compilerOptions,
    ts.sys,
    context.resolutionCache,
  ).resolvedModule?.resolvedFileName
  if (resolved === undefined) return null
  return modulePath(resolved, context.absoluteRoot)
}

function originsForNode(
  node: ts.Node,
  fallbackModule: string,
  fallbackName: string,
  context: GraphContext,
): readonly SymbolOrigin[] {
  const symbol = context.checker.getSymbolAtLocation(node)
  if (symbol === undefined)
    return [{ module: canonicalExternal(fallbackModule), name: fallbackName }]
  return symbolOrigins(symbol, fallbackModule, fallbackName, context)
}

function symbolOrigins(
  input: ts.Symbol,
  fallbackModule: string,
  fallbackName: string,
  context: GraphContext,
): readonly SymbolOrigin[] {
  const symbol = resolveAlias(input, context.checker)
  const builtinModuleSymbol = builtinModuleFromSymbolName(symbol.getName())
  if (builtinModuleSymbol !== undefined) {
    return [{ module: builtinModuleSymbol, name: "default" }]
  }
  const declarations = symbol.getDeclarations() ?? []
  const origins = declarations.map((declaration) => {
    const fileName = declaration.getSourceFile().fileName
    const ambientModule = enclosingAmbientModule(declaration)
    return {
      module: isInsideRoot(fileName, context.absoluteRoot)
        ? modulePath(fileName, context.absoluteRoot)
        : canonicalExternal(ambientModule ?? fallbackModule),
      name: symbol.getName(),
    }
  })
  return uniqueOrigins(
    origins.length > 0
      ? origins
      : [{ module: canonicalExternal(fallbackModule), name: fallbackName }],
  )
}

function builtinModuleFromSymbolName(name: string): string | undefined {
  if (!name.startsWith('"') || !name.endsWith('"')) return undefined
  const canonical = canonicalExternal(name.slice(1, -1))
  return canonical.startsWith("node:") ? canonical : undefined
}

function enclosingAmbientModule(node: ts.Node): string | undefined {
  let candidate = node.parent
  while (candidate !== undefined) {
    if (ts.isModuleDeclaration(candidate) && ts.isStringLiteral(candidate.name)) {
      return candidate.name.text
    }
    candidate = candidate.parent
  }
  return undefined
}

function namespaceOrigins(
  moduleNode: ts.Node | undefined,
  specifier: string,
  sourceFile: ts.SourceFile,
  context: GraphContext,
  includeTypeOnly: boolean,
): readonly SymbolOrigin[] {
  const target = resolveTarget(specifier, sourceFile.fileName, context)
  const moduleName = target ?? canonicalExternal(specifier)
  const origins: SymbolOrigin[] = [{ module: moduleName, name: "*" }]
  const moduleSymbol =
    moduleNode === undefined ? undefined : context.checker.getSymbolAtLocation(moduleNode)
  if (moduleSymbol !== undefined) {
    origins.push(
      ...moduleMemberOrigins(moduleSymbol, moduleName, context, includeTypeOnly, new Set()),
    )
  }
  return uniqueOrigins(origins)
}

function moduleMemberOrigins(
  input: ts.Symbol,
  moduleName: string,
  context: GraphContext,
  includeTypeOnly: boolean,
  visited: Set<ts.Symbol>,
): readonly SymbolOrigin[] {
  const moduleSymbol = resolveAlias(input, context.checker)
  if (visited.has(moduleSymbol)) return []
  visited.add(moduleSymbol)
  const moduleSource = moduleSourceFile(moduleSymbol)
  const exports = context.checker.getExportsOfModule(moduleSymbol)
  const origins: SymbolOrigin[] = []
  for (const exported of exports) {
    const runtimeSymbols = includeTypeOnly
      ? []
      : runtimeExportSymbols(exported, context.checker, moduleSource)
    if (runtimeSymbols === undefined) continue
    for (const originSymbol of runtimeSymbols.length > 0 ? runtimeSymbols : [exported]) {
      const resolved = resolveAlias(originSymbol, context.checker)
      if (isModuleSymbol(resolved)) {
        const nestedModule = moduleNameForSymbol(resolved, moduleName, context)
        origins.push({ module: nestedModule, name: "*" })
        origins.push(
          ...moduleMemberOrigins(resolved, nestedModule, context, includeTypeOnly, visited),
        )
        continue
      }
      origins.push(...symbolOrigins(originSymbol, moduleName, originSymbol.getName(), context))
    }
  }
  if (
    !includeTypeOnly &&
    moduleSource !== undefined &&
    exports.some((exported) => exported.getName() === "export=") &&
    exposesWildcardCreateRequire(moduleSymbol, context)
  ) {
    origins.push(nodeModuleCreateRequire)
  }
  return origins
}

const nodeModuleCreateRequire = { module: "node:module", name: "createRequire" } as const

// @types/node models node:module with export =. The checker doesn't expose createRequire
// through an ESM export star, but Node does. Check only that runtime binding for the loader rule.
function exposesWildcardCreateRequire(input: ts.Symbol, context: GraphContext): boolean {
  const { name, module } = nodeModuleCreateRequire
  const { checker } = context
  const pending = [input]
  const visited = new Set<ts.Symbol>()
  let found = false
  for (const symbol of pending) {
    if (visited.has(symbol)) continue
    visited.add(symbol)
    const source = moduleSourceFile(symbol)
    if (source !== undefined && directRuntimeExportStatus(source, name) !== true) {
      for (const specifier of runtimeWildcardModules(source)) {
        const target = checker.getSymbolAtLocation(specifier)
        if (target === undefined) return false
        pending.push(resolveAlias(target, checker))
      }
      continue
    }
    const exported = checker.getExportsOfModule(symbol).find((member) => member.getName() === name)
    if (exported === undefined || runtimeExportSymbols(exported, checker, source) === undefined)
      continue
    // A distinct runtime export of the same name shadows the star or makes it ambiguous.
    const resolved = resolveAlias(exported, checker)
    if (
      resolved.getName() !== name ||
      !resolved.getDeclarations()?.some((declaration) => {
        const ambientModule = enclosingAmbientModule(declaration)
        return ambientModule !== undefined && canonicalExternal(ambientModule) === module
      })
    ) {
      return false
    }
    found = true
  }
  return found
}

function moduleSourceFile(symbol: ts.Symbol): ts.SourceFile | undefined {
  return symbol
    .getDeclarations()
    ?.find((declaration): declaration is ts.SourceFile => ts.isSourceFile(declaration))
}

function resolveAlias(symbol: ts.Symbol, checker: ts.TypeChecker): ts.Symbol {
  let resolved = symbol
  const visited = new Set<ts.Symbol>()
  while ((resolved.flags & ts.SymbolFlags.Alias) !== 0 && !visited.has(resolved)) {
    visited.add(resolved)
    const next = checker.getAliasedSymbol(resolved)
    if (next === resolved) break
    resolved = next
  }
  return resolved
}

function isModuleSymbol(symbol: ts.Symbol): boolean {
  return (symbol.flags & (ts.SymbolFlags.ValueModule | ts.SymbolFlags.NamespaceModule)) !== 0
}

function moduleNameForSymbol(
  symbol: ts.Symbol,
  fallbackModule: string,
  context: GraphContext,
): string {
  const builtinModule = builtinModuleFromSymbolName(symbol.getName())
  if (builtinModule !== undefined) return builtinModule
  for (const declaration of symbol.getDeclarations() ?? []) {
    const ambientModule = enclosingAmbientModule(declaration)
    if (ambientModule !== undefined) return canonicalExternal(ambientModule)
    const fileName = declaration.getSourceFile().fileName
    if (isInsideRoot(fileName, context.absoluteRoot)) {
      return modulePath(fileName, context.absoluteRoot)
    }
  }
  return canonicalExternal(fallbackModule)
}

// Undefined means type-only or cut by a cycle. An empty array keeps the checker's
// export symbol. A nonempty array supplies the runtime symbols from wildcard edges.
function runtimeExportSymbols(
  symbol: ts.Symbol,
  checker: ts.TypeChecker,
  moduleSource: ts.SourceFile | undefined,
  visited?: ReadonlySet<ts.Symbol>,
): readonly ts.Symbol[] | undefined {
  if (visited?.has(symbol)) return undefined
  if (moduleSource !== undefined) {
    const name = symbol.getName()
    const directStatus = directRuntimeExportStatus(moduleSource, name)
    if (directStatus === true) return []
    const wildcard = runtimeWildcardExports(
      moduleSource,
      name,
      checker,
      new Set(visited).add(symbol),
    )
    if (wildcard.symbols.length > 0) return wildcard.symbols
    if (!wildcard.unknown && (directStatus === false || wildcard.present)) return undefined
  }
  return hasRuntimeValue(symbol, checker) ? [] : undefined
}

function hasRuntimeValue(symbol: ts.Symbol, checker: ts.TypeChecker): boolean {
  const declarations = symbol.getDeclarations() ?? []
  const exportSpecifiers = declarations.filter((declaration) => ts.isExportSpecifier(declaration))
  if (exportSpecifiers.length > 0) {
    return exportSpecifiers.some((specifier) => {
      const exportDeclaration = specifier.parent.parent
      return !specifier.isTypeOnly && !exportDeclaration.isTypeOnly
    })
  }
  if (
    declarations.some(
      (declaration) =>
        ts.isInterfaceDeclaration(declaration) || ts.isTypeAliasDeclaration(declaration),
    )
  ) {
    return false
  }
  const resolved =
    (symbol.flags & ts.SymbolFlags.Alias) !== 0 ? checker.getAliasedSymbol(symbol) : symbol
  return (resolved.flags & ts.SymbolFlags.Value) !== 0
}

function directRuntimeExportStatus(
  sourceFile: ts.SourceFile,
  exportedName: string,
): boolean | undefined {
  let hasTypeOnlyExport = false
  for (const statement of sourceFile.statements) {
    if (ts.isExportDeclaration(statement)) {
      const clause = statement.exportClause
      if (clause === undefined) {
        if (statement.isTypeOnly) hasTypeOnlyExport = true
        continue
      }
      if (ts.isNamespaceExport(clause) && clause.name.text === exportedName) {
        if (!statement.isTypeOnly) return true
        hasTypeOnlyExport = true
        continue
      }
      if (ts.isNamedExports(clause)) {
        const element = clause.elements.find((candidate) => candidate.name.text === exportedName)
        if (element !== undefined) {
          if (!statement.isTypeOnly && !element.isTypeOnly) return true
          hasTypeOnlyExport = true
        }
      }
      continue
    }
    if (ts.isExportAssignment(statement) && exportedName === "default") return true
    if (!hasModifier(statement, ts.SyntaxKind.ExportKeyword)) continue
    if (ts.isVariableStatement(statement)) {
      const names = statement.declarationList.declarations.flatMap((declaration) =>
        bindingNames(declaration.name),
      )
      if (names.includes(exportedName)) return true
      continue
    }
    if (!isNamedDeclarationStatement(statement)) continue
    const name = hasModifier(statement, ts.SyntaxKind.DefaultKeyword)
      ? "default"
      : statement.name?.text
    if (name !== exportedName) continue
    if (!ts.isInterfaceDeclaration(statement) && !ts.isTypeAliasDeclaration(statement)) return true
    hasTypeOnlyExport = true
  }
  return hasTypeOnlyExport ? false : undefined
}

function runtimeWildcardExports(
  sourceFile: ts.SourceFile,
  exportedName: string,
  checker: ts.TypeChecker,
  visited: ReadonlySet<ts.Symbol>,
): Readonly<{ symbols: readonly ts.Symbol[]; unknown: boolean; present: boolean }> {
  if (exportedName === "default") return { symbols: [], unknown: false, present: false }
  const specifiers = runtimeWildcardModules(sourceFile)
  const symbols: ts.Symbol[] = []
  let hasUnknownWildcard = false
  for (const moduleSpecifier of specifiers) {
    const moduleSymbol = checker.getSymbolAtLocation(moduleSpecifier)
    if (moduleSymbol === undefined) {
      hasUnknownWildcard = true
      continue
    }
    const resolvedModule = resolveAlias(moduleSymbol, checker)
    const exported = checker
      .getExportsOfModule(resolvedModule)
      .find((candidate) => candidate.getName() === exportedName)
    if (exported === undefined) continue
    const targetSource = moduleSourceFile(resolvedModule)
    if (runtimeExportSymbols(exported, checker, targetSource, visited) !== undefined)
      symbols.push(exported)
  }
  return {
    symbols,
    unknown: hasUnknownWildcard,
    present: specifiers.length > 0,
  }
}

function runtimeWildcardModules(sourceFile: ts.SourceFile): readonly ts.Expression[] {
  return sourceFile.statements.flatMap((statement) =>
    ts.isExportDeclaration(statement) &&
    statement.exportClause === undefined &&
    !statement.isTypeOnly &&
    statement.moduleSpecifier !== undefined
      ? [statement.moduleSpecifier]
      : [],
  )
}

function unsupportedForm(
  source: string,
  kind: UnsupportedForm["kind"],
  node: ts.Node,
  sourceFile: ts.SourceFile,
): UnsupportedForm {
  return { source, kind, line: sourceFile.getLineAndCharacterOfPosition(node.getStart()).line + 1 }
}

function dynamicLocalName(node: ts.CallExpression): string {
  const parent = node.parent
  if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text
  if (ts.isAwaitExpression(parent)) {
    const awaitedParent = parent.parent
    if (ts.isVariableDeclaration(awaitedParent) && ts.isIdentifier(awaitedParent.name)) {
      return awaitedParent.name.text
    }
  }
  return "*"
}

/**
 * The one module loaded from a path chosen at run time: the launcher imports the Pi that the user
 * installed. Its dependency is known only while the declared type of the result names that package;
 * any other computed import stays unsupported.
 */
const installedModules = new Map([
  ["runtime/native-pi-launcher-v3.ts", "@earendil-works/pi-coding-agent"],
])

function installedModuleSpecifier(source: string, node: ts.CallExpression): string | undefined {
  const declaration = ts.isAwaitExpression(node.parent) ? node.parent.parent : node.parent
  const type = ts.isVariableDeclaration(declaration) ? declaration.type : undefined
  if (type === undefined || !ts.isImportTypeNode(type) || !type.isTypeOf) return undefined
  const declared = ts.isLiteralTypeNode(type.argument)
    ? staticModuleText(type.argument.literal)
    : undefined
  return declared === installedModules.get(source) ? declared : undefined
}

function staticModuleText(node: ts.Node | undefined): string | undefined {
  return node !== undefined &&
    (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
    ? node.text
    : undefined
}

function canonicalExternal(specifier: string): string {
  return isBuiltin(specifier) ? `node:${specifier.replace(/^node:/, "")}` : specifier
}

function bindingNames(name: ts.BindingName): readonly string[] {
  if (ts.isIdentifier(name)) return [name.text]
  return name.elements.flatMap((element) =>
    ts.isOmittedExpression(element) ? [] : bindingNames(element.name),
  )
}

function isNamedDeclarationStatement(
  statement: ts.Statement,
): statement is
  | ts.FunctionDeclaration
  | ts.ClassDeclaration
  | ts.InterfaceDeclaration
  | ts.TypeAliasDeclaration
  | ts.EnumDeclaration
  | ts.ModuleDeclaration {
  return (
    ts.isFunctionDeclaration(statement) ||
    ts.isClassDeclaration(statement) ||
    ts.isInterfaceDeclaration(statement) ||
    ts.isTypeAliasDeclaration(statement) ||
    ts.isEnumDeclaration(statement) ||
    ts.isModuleDeclaration(statement)
  )
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  return (
    ts.canHaveModifiers(node) &&
    (ts.getModifiers(node)?.some((modifier) => modifier.kind === kind) ?? false)
  )
}

function uniqueOrigins(origins: readonly SymbolOrigin[]): readonly SymbolOrigin[] {
  const unique = new Map(origins.map((origin) => [`${origin.module}\0${origin.name}`, origin]))
  return sortRecords([...unique.values()])
}

async function collectSourceFiles(directory: string): Promise<readonly string[]> {
  const entries = await readdir(directory, { withFileTypes: true })
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const path = resolve(directory, entry.name)
      if (entry.isDirectory()) return collectSourceFiles(path)
      return entry.isFile() &&
        /\.(?:[cm]?ts|tsx)$/.test(entry.name) &&
        !/\.d\.[cm]?ts$/.test(entry.name)
        ? [path]
        : []
    }),
  )
  return nested.flat().sort(compareText)
}

function modulePath(fileName: string, root: string): string {
  return relative(root, fileName).split(sep).join("/")
}

function isInsideRoot(fileName: string, root: string): boolean {
  const path = relative(root, fileName)
  return path !== "" && !path.startsWith(`..${sep}`) && path !== ".." && !isAbsolute(path)
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function sortRecords<T extends object>(records: readonly T[]): T[] {
  return records
    .map((record) => ({ key: JSON.stringify(record), record }))
    .sort((left, right) => compareText(left.key, right.key))
    .map(({ record }) => record)
}
