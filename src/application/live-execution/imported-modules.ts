/*
 * Finds the modules that JavaScript or TypeScript source names in its imports, without running it
 * and without a parser package. The source is split into words, strings and single characters; so a
 * name in a comment, a string or a regular expression is not an import.
 */

import { bundledRequires } from "./bundled-requires.js"

const TOKEN =
  /(?<comment>\/\/[^\n]*|\/\*[\s\S]*?\*\/)|(?<quoted>"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*')|(?<word>[\p{ID_Start}$_][\p{ID_Continue}$]*)|\S/guy
const REGULAR_EXPRESSION = /\/(?![*/])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/[a-z]*/uy
/** What ends a part of the text in a template, or hides the next character from that. */
const TEMPLATE_MARK = /\\[\s\S]|`|\$\{/gu
/**
 * After the parentheses of these a solidus starts a regular expression: `if (x) /y/.test(z)`. The
 * methods `a.if(x)` and `this.#if(x)` have the same names.
 */
const BEFORE_CONDITION = /^(?:if|while|for|with)$/u
/** After these a solidus starts a regular expression. After a value it divides. */
const BEFORE_EXPRESSION =
  /^(?:[(,=:[!&|?{};+\-*%~^<>]|return|typeof|case|in|of|do|else|void|delete|throw|new|instanceof|extends|default)$/u
/** Each of these can also be the name of a variable, which a solidus divides. */
const NAME_OR_WORD = /^(?:of|await|yield)$/u

/**
 * An import in the source. `searched` is false when the code computes the place where Node looks for
 * the name, for example `createRequire(process.cwd() + "/")`: the name is known, the place is not.
 */
export type ImportedModule = Readonly<{ name: string; searched: boolean }>

/** Like `readImports`, only the names. */
export function importedModules(source: string): readonly string[] {
  return readImports(source).map(({ name }) => name)
}

/**
 * The names in `import`, `export … from`, `import()`, `require()` and their `resolve()`, and in the
 * calls of what `createRequire()` gives. A function from `createRequire()` with an absolute path as
 * text finds the same files wherever the code runs, so its names are left out. So are the names that a
 * bundle has itself.
 */
export function readImports(source: string): readonly ImportedModule[] {
  const { tokens, certain } = tokenize(source)
  const imports = new Map<string, boolean>()
  const { calls: made, computed, requireIsFixed } = madeRequires(tokens)
  // Only here a doubt counts: without a bundle, the names that were found are the answer.
  const isBundled = certain ? bundledRequires(tokens) : () => false
  let statement = 0
  for (const [at, token] of tokens.entries()) {
    if (token === "import" || token === "export") statement = at
    const name = moduleName(token)
    if (name === undefined) continue
    const before = tokens[at - 1]
    const called =
      before === "(" && !inType(tokens, at)
        ? tokens.slice(Math.max(0, at - 6), at - 1).join("")
        : ""
    const required = /(?:^|[^.])require(?:\.resolve)?$/u.test(called)
    if (
      before === "import" ||
      (before === "from" && !onlyTypes(tokens.slice(statement + 1, at - 1))) ||
      /(?:^|[^.])(?:import|import\.meta\.resolve)$/u.test(called) ||
      (!requireIsFixed && required) ||
      (before === "(" && made.has(at - 1))
    ) {
      if (required && isBundled(at, name)) continue
      // `require.resolve("a", { paths: [directory] })`
      const hasPaths = tokens[at - 2] === "resolve" && tokens[at + 1] === ","
      const searched = !(computed.has(at - 1) || hasPaths)
      imports.set(name, searched || imports.get(name) === true)
    }
  }
  return [...imports].map(([name, searched]) => ({ name, searched }))
}

/**
 * The opening parentheses of the calls of `module.require` and of what `createRequire()` gives, those
 * of them where the code computes the path for `createRequire()`, and whether `require` itself is
 * only such a function with an absolute path.
 */
function madeRequires(tokens: readonly string[]): Readonly<{
  calls: ReadonlySet<number>
  computed: ReadonlySet<number>
  requireIsFixed: boolean
}> {
  const makers = new Set(["createRequire"])
  // `import { createRequire as make }`, `const { createRequire: make } =`
  for (const [at, token] of tokens.entries())
    if (token === "createRequire" && /^(?:as|:)$/u.test(tokens[at + 1] ?? ""))
      makers.add(tokens[at + 2] ?? "")
  const made = new Set<string>()
  const fixed = new Set<string>()
  const madeFromComputed = new Set<string>()
  const calls = new Set<number>()
  const computed = new Set<number>()
  const addCall = (after: number, isComputed = false) => {
    const at = tokens[after] === "." && tokens[after + 1] === "resolve" ? after + 2 : after
    if (tokens[at] !== "(") return
    calls.add(at)
    if (isComputed) computed.add(at)
  }
  for (const [at, token] of tokens.entries()) {
    if (!makers.has(token) || tokens[at + 1] !== "(") continue
    const end = closing(tokens, at + 1)
    const argument = tokens.slice(at + 2, end)
    const absolute = isAbsoluteText(argument)
    const isComputed = !absolute && !isOwnPlace(argument)
    if (!absolute) addCall(end + 1, isComputed)
    const name = assignedName(tokens, at)
    if (name === undefined) continue
    ;(absolute ? fixed : made).add(name)
    if (isComputed) madeFromComputed.add(name)
  }
  for (const [at, token] of tokens.entries()) {
    if (tokens[at - 1] === ".") continue
    if (made.has(token)) addCall(at + 1, madeFromComputed.has(token))
    if (token === "module" && tokens[at + 1] === "." && tokens[at + 2] === "require")
      addCall(at + 3)
  }
  return { calls, computed, requireIsFixed: fixed.has("require") && !made.has("require") }
}

/** `"/project/package.json"`, `"file:///project/"`, `new URL("file:///project/")` */
function isAbsoluteText(argument: readonly string[]): boolean {
  const url = argument.slice(0, 3).join(" ") === "new URL (" && argument.at(-1) === ")"
  const [text, ...rest] = url ? argument.slice(3, -1) : argument
  return rest.length === 0 && /^(?:\/|file:)/u.test(moduleName(text ?? "") ?? "")
}

/** `import.meta.url`, `__filename` or a text: the place is that of the code, or it can be read. */
function isOwnPlace(argument: readonly string[]): boolean {
  const written = argument
    .filter((token, at) => token !== "," || at !== argument.length - 1)
    .join("")
  return (
    written === "import.meta.url" || written === "__filename" || /^(["'`])[^"'`]*\1$/u.test(written)
  )
}

function closing(tokens: readonly string[], opening: number): number {
  let depth = 0
  for (let at = opening; at < tokens.length; at += 1) {
    if (tokens[at] === "(") depth += 1
    if (tokens[at] === ")") depth -= 1
    if (depth === 0) return at
  }
  return tokens.length
}

/** `load` in `const load = createRequire(`, `load = module.createRequire(`, `let load: Type = …`. */
function assignedName(tokens: readonly string[], maker: number): string | undefined {
  let at = maker - 1
  while (tokens[at] === "." && at > 0) {
    at -= 1
    // `(await import("node:module")).createRequire(`
    for (let depth = 0; at > 0; at -= 1) {
      if (tokens[at] === ")") depth += 1
      if (tokens[at] === "(") depth -= 1
      if (depth === 0) break
    }
    at -= 1
  }
  if (tokens[at] !== "=") return undefined
  const declared = tokens.slice(Math.max(0, at - 8), at)
  const keyword = declared.findLastIndex((token) => /^(?:const|let|var)$/u.test(token))
  if (keyword !== -1 && declared[keyword + 2] === ":") return declared[keyword + 1]
  return tokens[at - 2] === "." ? undefined : tokens[at - 1]
}

/**
 * A template without an expression is one string. For another one the tokens are a backtick and the
 * code of each expression in parentheses; its text is dropped. Templates in expressions are followed
 * with a stack and not with recursion, so the source cannot nest them too deeply.
 *
 * `certain` is false when a solidus that divides can have been read as the start of a regular
 * expression, or the other way round, so that a `require` can be missing in the tokens.
 */
function tokenize(source: string): Readonly<{ tokens: readonly string[]; certain: boolean }> {
  const tokens: string[] = []
  /** For each template whose expression is being read: the braces that are open in it. */
  const open: number[] = []
  /** For each parenthesis that is open: whether it has the condition of a statement. */
  const conditions: boolean[] = []
  let afterCondition = false
  /** Whether the last `+` or `-` is the second one of `++` or `--` after a value. */
  let afterUpdate = false
  /** Whether the first `+` or `-` of them came after a value, as in `i++` and not in `++i`. */
  let updatesValue = false
  let certain = true
  let unclosed = false
  /** Reads the text of a template from `from`, and returns where code starts again. */
  const readTemplateText = (from: number, start?: number): number => {
    const mark = unclosed ? undefined : templateMark(source, from)
    // The rest of the source has no end of a template. It is read as code, and not searched again.
    if (mark === undefined) {
      unclosed = true
      if (start !== undefined) tokens.push("`")
      return from
    }
    const end = mark.at + mark.text.length
    if (mark.text === "`") {
      if (start !== undefined) tokens.push(source.slice(start, end))
      return end
    }
    if (start !== undefined) tokens.push("`")
    tokens.push("(")
    open.push(0)
    return end
  }
  for (let at = 0; at < source.length; ) {
    const space = /\s*/uy
    space.lastIndex = at
    space.exec(source)
    at = space.lastIndex
    const previous = tokens.at(-1)
    REGULAR_EXPRESSION.lastIndex = at
    if (source[at] === "/" && !isMember(tokens)) {
      const updated = afterUpdate && /^[+-]$/u.test(previous ?? "")
      const starts =
        previous === undefined ||
        (BEFORE_EXPRESSION.test(previous) && !updated) ||
        tokens.slice(-3).join("") === "..."
      const isName = NAME_OR_WORD.test(previous ?? "")
      // A division is not searched for an end, which can be far away.
      if ((afterCondition || starts || isName) && REGULAR_EXPRESSION.test(source)) {
        const end = REGULAR_EXPRESSION.lastIndex
        if (isName || source.slice(at, end).includes("require")) certain = false
        if (afterCondition || starts) {
          tokens.push("/")
          afterCondition = false
          at = end
          continue
        }
      }
    }
    if (source[at] === "`") {
      afterCondition = false
      at = readTemplateText(at + 1, at)
      continue
    }
    const braces = open.at(-1)
    if (source[at] === "}" && braces === 0) {
      open.pop()
      tokens.push(")")
      at = readTemplateText(at + 1)
      continue
    }
    if (braces !== undefined && source[at] === "{") open[open.length - 1] = braces + 1
    if (braces !== undefined && source[at] === "}") open[open.length - 1] = braces - 1
    TOKEN.lastIndex = at
    const match = TOKEN.exec(source)
    if (match === null) break
    // `a+++b` is `a++ + b`, and `a + +b` has no `++`.
    if (/^[+-]$/u.test(match[0])) {
      const isSecond: boolean = !afterUpdate && previous === match[0] && source[at - 1] === match[0]
      afterUpdate = isSecond && updatesValue
      if (!isSecond) updatesValue = !afterCondition && endsValue(tokens)
    }
    at = TOKEN.lastIndex
    if (match.groups?.["comment"] !== undefined) continue
    if (match[0] === "(")
      conditions.push(BEFORE_CONDITION.test(previous ?? "") && !/^[.#]$/u.test(tokens.at(-2) ?? ""))
    afterCondition = match[0] === ")" && conditions.pop() === true
    tokens.push(match[0])
  }
  return { tokens, certain }
}

/** Whether a value can end here. A variable can have the name `of`. */
function endsValue(tokens: readonly string[]): boolean {
  const last = tokens.at(-1)
  if (last === undefined) return false
  return !BEFORE_EXPRESSION.test(last) || NAME_OR_WORD.test(last) || isMember(tokens)
}

/** `s.in`, `s?.of`, `this.#in`: the last word is the name of a member. In `...typeof x` it is not. */
function isMember(tokens: readonly string[]): boolean {
  if (!/^\w/u.test(tokens.at(-1) ?? "")) return false
  return /^[.#]$/u.test(tokens.at(-2) ?? "") && tokens.slice(-4, -1).join("") !== "..."
}

/** The next backtick or `${` of a template that no backslash hides. */
function templateMark(
  source: string,
  from: number,
): Readonly<{ at: number; text: string }> | undefined {
  TEMPLATE_MARK.lastIndex = from
  for (let match = TEMPLATE_MARK.exec(source); match; match = TEMPLATE_MARK.exec(source))
    if (!match[0].startsWith("\\")) return { at: match.index, text: match[0] }
  return undefined
}

/** A string that needs no evaluation. An escape sequence in a module name is not read. */
function moduleName(token: string): string | undefined {
  return /^(["'`])([^\\$]+)\1$/u.exec(token)?.[2]
}

/** `import type A from`, `import { type A } from`: TypeScript removes these before the code runs. */
function onlyTypes(clause: readonly string[]): boolean {
  if (clause[0] === "type" && clause.length > 1 && clause[1] !== ",") return true
  if (clause[0] !== "{" || clause.at(-1) !== "}") return false
  const entries = clause.slice(1, -1).join(" ").split(",")
  return entries.every((entry) => /^\s*(?:type \S.*)?$/u.test(entry)) && clause.length > 2
}

/** `typeof import("a")`, `import("a").A`: a type. The promise of a call has only its methods. */
function inType(tokens: readonly string[], at: number): boolean {
  if (tokens[at - 2] !== "import") return false
  if (tokens[at - 3] === "typeof") return true
  const member = tokens[at + 1] === ")" && tokens[at + 2] === "." ? tokens[at + 3] : undefined
  return member !== undefined && !["then", "catch", "finally"].includes(member)
}
