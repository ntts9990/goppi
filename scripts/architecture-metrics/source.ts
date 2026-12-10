import * as ts from "typescript"

import { lineOf } from "./common.js"

/** A function body measured on its own; nested functions are separate rows. */
export type FunctionMetric = Readonly<{
  path: string
  line: number
  name: string
  /** Physical lines from the first token to the closing token, nested functions included. */
  lines: number
  /** McCabe cyclomatic complexity: one plus the decision points of this body. */
  complexity: number
}>

// Decision points of ESLint v8's classic `complexity` rule. The optional chaining and default
// values that v9 added are left out, so the values stay comparable with the r13 baseline.
const decisionKinds = new Set([
  ts.SyntaxKind.IfStatement,
  ts.SyntaxKind.ConditionalExpression,
  ts.SyntaxKind.CaseClause,
  ts.SyntaxKind.CatchClause,
  ts.SyntaxKind.ForStatement,
  ts.SyntaxKind.ForInStatement,
  ts.SyntaxKind.ForOfStatement,
  ts.SyntaxKind.WhileStatement,
  ts.SyntaxKind.DoStatement,
])
const shortCircuitOperators = new Set([
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.QuestionQuestionToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
])

/** Newline characters, as `wc -l` counts them; blank and comment lines are included. */
export function countLines(text: string): number {
  let lines = 0
  for (const character of text) if (character === "\n") lines += 1
  return lines
}

/** `path` is the file as rows show it; the parse needs parent links (a bound program file has them). */
export function measureFunctions(
  sourceFile: ts.SourceFile,
  path: string,
): readonly FunctionMetric[] {
  const rows: FunctionMetric[] = []
  const visit = (node: ts.Node): void => {
    if (isFunction(node) && hasBody(node)) {
      const line = lineOf(sourceFile, node.getStart(sourceFile))
      rows.push({
        path,
        line,
        name: functionName(node, sourceFile),
        lines: lineOf(sourceFile, node.getEnd()) - line + 1,
        complexity: 1 + decisionPoints(node),
      })
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return rows
}

/** Lines of `process.kill(...)` calls. */
export function processKillLines(sourceFile: ts.SourceFile): readonly number[] {
  const lines: number[] = []
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === "process" &&
      node.expression.name.text === "kill"
    )
      lines.push(lineOf(sourceFile, node.getStart(sourceFile)))
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return lines
}

/** A string or template literal that spells a `.goppi/` path; comments do not count. */
export function hasGoppiPathLiteral(sourceFile: ts.SourceFile): boolean {
  const visit = (node: ts.Node): boolean => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node))
      return node.text.includes(".goppi/")
    return ts.forEachChild(node, visit) ?? false
  }
  return visit(sourceFile)
}

function decisionPoints(root: ts.Node): number {
  let points = 0
  const visit = (node: ts.Node): void => {
    if (node !== root && isFunction(node)) return
    if (
      decisionKinds.has(node.kind) ||
      (ts.isBinaryExpression(node) && shortCircuitOperators.has(node.operatorToken.kind))
    )
      points += 1
    ts.forEachChild(node, visit)
  }
  visit(root)
  return points
}

type MeasuredFunction = ts.FunctionLikeDeclaration | ts.ClassStaticBlockDeclaration

function isFunction(node: ts.Node): node is MeasuredFunction {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node) ||
    ts.isClassStaticBlockDeclaration(node)
  )
}

function hasBody(node: MeasuredFunction): boolean {
  return ts.isClassStaticBlockDeclaration(node) || node.body !== undefined
}

function functionName(node: MeasuredFunction, sourceFile: ts.SourceFile): string {
  if (ts.isConstructorDeclaration(node)) return "constructor"
  if (ts.isClassStaticBlockDeclaration(node)) return "static"
  if (node.name !== undefined) return nameText(node.name, sourceFile)
  const parent = node.parent
  if (
    (ts.isVariableDeclaration(parent) ||
      ts.isPropertyAssignment(parent) ||
      ts.isPropertyDeclaration(parent)) &&
    !ts.isObjectBindingPattern(parent.name) &&
    !ts.isArrayBindingPattern(parent.name)
  )
    return nameText(parent.name, sourceFile)
  return "<anonymous>"
}

function nameText(name: ts.PropertyName, sourceFile: ts.SourceFile): string {
  return ts.isComputedPropertyName(name) ? name.getText(sourceFile) : name.text
}
