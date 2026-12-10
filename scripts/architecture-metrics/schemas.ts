import * as ts from "typescript"

import { compareText, lineOf, referencedSymbol, resolveAlias } from "./common.js"

export type SchemaStatus =
  | "current_written"
  | "older_still_written"
  | "read_only"
  | "type_only"
  | "mention_only"
  | "other"

export type SchemaVersion = Readonly<{
  family: string
  version: number
  status: SchemaStatus
  /** `path:line` of each site that writes this version, directly or through a constant. */
  written_at: readonly string[]
}>

export type SchemaFamilies = Readonly<{
  families: number
  /** Families with two or more versions; every version but the last is an older version. */
  multi_version: readonly Readonly<{
    family: string
    versions: readonly Readonly<{ version: number; status: SchemaStatus }>[]
  }>[]
  older_written: readonly Readonly<{ schema: string; written_at: readonly string[] }>[]
}>

const schemaPattern = /goppi\.((?:[A-Za-z0-9_-]+\.)*?[A-Za-z0-9_-]+)\.v(\d+)(?![A-Za-z0-9_])/gu
const comparisonMethods = new Set(["includes", "has", "startsWith", "endsWith", "indexOf"])
const equalityOperators = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
])
// Constants assigned from another constant are followed up to this many hops.
const aliasRounds = 6

type Use = "construct" | "read" | "type" | "other"
type Site = Readonly<{ key: string; use: Use; location: string }>

/**
 * Finds `goppi.<family>.v<N>` string literals in the given source files and classifies how each
 * version is used. A literal inside a function that becomes a property value, return value,
 * assignment or conditional branch writes that version; comparisons, `z.literal`, arrays and
 * table lookups read it. Constants that hold a version are followed through the type checker.
 */
export function classifySchemaVersions(
  program: ts.Program,
  /** Absolute file name -> path shown in `written_at`. */
  sourcePaths: ReadonlyMap<string, string>,
): readonly SchemaVersion[] {
  const checker = program.getTypeChecker()
  const sourceFiles = [...sourcePaths].flatMap(([fileName, path]) => {
    const sourceFile = program.getSourceFile(fileName)
    return sourceFile === undefined ? [] : [{ path, sourceFile }]
  })
  // A version mentioned only inside longer text still exists; it is then `mention_only`.
  const versions = new Set<string>()
  const literals: Site[] = []
  const holders = new Map<ts.Symbol, string[]>()
  for (const { path, sourceFile } of sourceFiles) {
    const visit = (node: ts.Node): void => {
      if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) {
        for (const match of node.text.matchAll(schemaPattern)) {
          const key = `${match[1]}\0${match[2]}`
          versions.add(key)
          if (match[0] !== node.text || !ts.isStringLiteralLike(node)) continue
          const role = classify(node)
          const holder =
            role.holder === "constant"
              ? constantDeclaration(node)
              : role.holder === "table"
                ? enclosingTable(node)
                : undefined
          if (holder !== undefined) hold(holder.name, key)
          literals.push({
            key,
            use: role.use,
            location: `${path}:${lineOf(sourceFile, node.getStart(sourceFile))}`,
          })
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(sourceFile)
  }

  for (let round = 0; round < aliasRounds; round += 1) {
    const names = new Set([...holders.keys()].map((symbol) => symbol.getName()))
    let changed = false
    for (const { sourceFile } of sourceFiles) {
      const visit = (node: ts.Node): void => {
        if (ts.isIdentifier(node) && names.has(node.text)) {
          const parent = outermost(node).parent
          if (
            ts.isVariableDeclaration(parent) &&
            parent.initializer === outermost(node) &&
            ts.isIdentifier(parent.name)
          ) {
            const keys = heldKeys(node)
            const declared = checker.getSymbolAtLocation(parent.name)
            if (keys !== undefined && declared !== undefined && !holders.has(declared)) {
              holders.set(declared, [...keys])
              changed = true
            }
          }
        }
        ts.forEachChild(node, visit)
      }
      visit(sourceFile)
    }
    if (!changed) break
  }

  const references: Site[] = []
  const holderNames = new Set([...holders.keys()].map((symbol) => symbol.getName()))
  for (const { path, sourceFile } of sourceFiles) {
    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node) && holderNames.has(node.text) && !isDeclarationName(node)) {
        const keys = heldKeys(node)
        if (keys !== undefined) {
          const parent = node.parent
          const carrier =
            ts.isPropertyAccessExpression(parent) && parent.expression === node ? parent : node
          const { use } = classify(carrier)
          for (const key of keys)
            references.push({
              key,
              use,
              location: `${path}:${lineOf(sourceFile, node.getStart(sourceFile))}`,
            })
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(sourceFile)
  }

  const sites = groupSites([...literals, ...references])
  const rows = [...versions].map((key) => {
    const [family = "", version = "0"] = key.split("\0")
    const used = sites.get(key) ?? []
    return { family, version: Number(version), used }
  })
  const latest = new Map<string, number>()
  for (const { family, version } of rows)
    latest.set(family, Math.max(latest.get(family) ?? 0, version))
  return rows
    .map(({ family, version, used }) => {
      const written = used.filter((site) => site.use === "construct")
      return {
        family,
        version,
        status: status(used, written.length > 0, latest.get(family) === version),
        written_at: written.map((site) => site.location),
      }
    })
    .sort((left, right) => compareText(left.family, right.family) || left.version - right.version)

  function hold(name: ts.BindingName, key: string): void {
    const symbol = checker.getSymbolAtLocation(name)
    if (symbol !== undefined) holders.set(symbol, [...(holders.get(symbol) ?? []), key])
  }

  function heldKeys(node: ts.Identifier): readonly string[] | undefined {
    const symbol = referencedSymbol(node, checker)
    return symbol === undefined ? undefined : holders.get(resolveAlias(symbol, checker))
  }
}

/** Groups versions (sorted by family, then version) so the last version of a family is latest. */
export function schemaFamilies(versions: readonly SchemaVersion[]): SchemaFamilies {
  const families = new Map<string, SchemaVersion[]>()
  for (const version of versions)
    families.set(version.family, [...(families.get(version.family) ?? []), version])
  const multiVersion = [...families].filter(([, rows]) => rows.length > 1)
  return {
    families: families.size,
    multi_version: multiVersion.map(([family, rows]) => ({
      family,
      versions: rows.map(({ version, status }) => ({ version, status })),
    })),
    older_written: multiVersion
      .flatMap(([, rows]) => rows.slice(0, -1))
      .filter(({ status }) => status === "older_still_written")
      .map(({ family, version, written_at }) => ({
        schema: `goppi.${family}.v${version}`,
        written_at,
      })),
  }
}

function status(used: readonly Site[], written: boolean, latest: boolean): SchemaStatus {
  if (used.length === 0) return "mention_only"
  if (written) return latest ? "current_written" : "older_still_written"
  if (used.some((site) => site.use === "read")) return "read_only"
  if (used.some((site) => site.use === "type")) return "type_only"
  return "other"
}

/** Syntactic role of a value that carries a schema string; `holder` names what keeps it. */
function classify(node: ts.Node): Readonly<{ use: Use; holder?: "constant" | "table" }> {
  const value = outermost(node)
  const parent = value.parent
  const inFunction = enclosingFunction(value)
  const tableOrWrite = inFunction ? { use: "construct" as const } : tableEntry
  if (ts.isPropertyAssignment(parent)) return parent.name === value ? tableEntry : tableOrWrite
  if (ts.isConditionalExpression(parent) && parent.condition !== value) return tableOrWrite
  if (ts.isLiteralTypeNode(parent) || ts.isTypeQueryNode(parent)) return { use: "type" }
  if (ts.isCallExpression(parent)) {
    if (parent.expression === value) return { use: "other" }
    const callee = ts.isPropertyAccessExpression(parent.expression)
      ? parent.expression.name.text
      : ts.isIdentifier(parent.expression)
        ? parent.expression.text
        : undefined
    return callee === "literal" || (callee !== undefined && comparisonMethods.has(callee))
      ? { use: "read" }
      : { use: "other" }
  }
  if (ts.isBinaryExpression(parent)) {
    if (equalityOperators.has(parent.operatorToken.kind)) return { use: "read" }
    return { use: parent.operatorToken.kind === ts.SyntaxKind.EqualsToken ? "construct" : "other" }
  }
  if (ts.isCaseClause(parent)) return { use: "read" }
  if (ts.isShorthandPropertyAssignment(parent)) return tableOrWrite
  if (ts.isVariableDeclaration(parent) && parent.initializer === value)
    return { use: "other", holder: "constant" }
  if (ts.isArrayLiteralExpression(parent)) return { use: "read", holder: "table" }
  if (
    ts.isReturnStatement(parent) ||
    ts.isArrowFunction(parent) ||
    ts.isPropertyDeclaration(parent) ||
    ts.isParameter(parent)
  )
    return { use: "construct" }
  if (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent))
    return { use: "read" }
  return { use: "other" }
}

const tableEntry = { use: "other", holder: "table" } as const

function constantDeclaration(node: ts.Node): ts.VariableDeclaration | undefined {
  const parent = outermost(node).parent
  return ts.isVariableDeclaration(parent) ? parent : undefined
}

/** The `const` declaration whose object or array initializer holds this literal. */
function enclosingTable(
  node: ts.Node,
): (ts.VariableDeclaration & { name: ts.Identifier }) | undefined {
  let candidate = outermost(node).parent
  while (
    ts.isPropertyAssignment(candidate) ||
    ts.isObjectLiteralExpression(candidate) ||
    ts.isArrayLiteralExpression(candidate) ||
    ts.isAsExpression(candidate) ||
    ts.isSatisfiesExpression(candidate) ||
    ts.isParenthesizedExpression(candidate)
  )
    candidate = candidate.parent
  return ts.isVariableDeclaration(candidate) &&
    ts.isIdentifier(candidate.name) &&
    (candidate.parent.flags & ts.NodeFlags.Const) !== 0
    ? (candidate as ts.VariableDeclaration & { name: ts.Identifier })
    : undefined
}

function outermost(node: ts.Node): ts.Node {
  let value = node
  while (
    ts.isParenthesizedExpression(value.parent) ||
    ts.isAsExpression(value.parent) ||
    ts.isSatisfiesExpression(value.parent) ||
    ts.isTypeAssertionExpression(value.parent) ||
    ts.isNonNullExpression(value.parent)
  )
    value = value.parent
  return value
}

function enclosingFunction(node: ts.Node): boolean {
  for (let candidate = node.parent; !ts.isSourceFile(candidate); candidate = candidate.parent)
    if (
      ts.isFunctionDeclaration(candidate) ||
      ts.isFunctionExpression(candidate) ||
      ts.isArrowFunction(candidate) ||
      ts.isMethodDeclaration(candidate) ||
      ts.isConstructorDeclaration(candidate) ||
      ts.isGetAccessorDeclaration(candidate) ||
      ts.isSetAccessorDeclaration(candidate)
    )
      return true
  return false
}

function isDeclarationName(node: ts.Identifier): boolean {
  const parent = node.parent
  return (
    (ts.isVariableDeclaration(parent) && parent.name === node) ||
    ts.isImportSpecifier(parent) ||
    ts.isExportSpecifier(parent) ||
    ts.isImportClause(parent)
  )
}

function groupSites(sites: readonly Site[]): ReadonlyMap<string, Site[]> {
  const groups = new Map<string, Site[]>()
  for (const site of sites) {
    const group = groups.get(site.key) ?? []
    group.push(site)
    groups.set(site.key, group)
  }
  return groups
}
