import { execFileSync } from "node:child_process"

import * as ts from "typescript"

// Rename detection examines at most this many candidates; pinned so user config and Git versions
// whose default differs cannot change the counts.
const renameLimit = 1000

/** Code-unit order, so sorted output does not depend on the host locale. */
export function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

/** The 1-based line of a position. */
export function lineOf(sourceFile: ts.SourceFile, position: number): number {
  return sourceFile.getLineAndCharacterOfPosition(position).line + 1
}

/** The symbol an identifier reads; in `{ name }` shorthand that is the value, not the property. */
export function referencedSymbol(
  node: ts.Identifier,
  checker: ts.TypeChecker,
): ts.Symbol | undefined {
  const parent = node.parent
  return ts.isShorthandPropertyAssignment(parent) && parent.name === node
    ? checker.getShorthandAssignmentValueSymbol(parent)
    : checker.getSymbolAtLocation(node)
}

/** Follows import and re-export aliases to the declared symbol. */
export function resolveAlias(symbol: ts.Symbol, checker: ts.TypeChecker): ts.Symbol {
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

/** Runs Git in `root`; callers ask for `-z` output wherever paths appear. */
export function git(root: string, args: readonly string[]): string {
  return execFileSync(
    "git",
    ["-C", root, "-c", "core.quotePath=false", "-c", `diff.renameLimit=${renameLimit}`, ...args],
    { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
  )
}
