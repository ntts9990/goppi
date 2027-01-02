/*
 * Tells the `require` of a browserify bundle from the one of Node. browserify puts each module in a
 * table as `function (require, module, exports)`, and gives it a function that reads this table. This
 * works on the tokens of `imported-modules.ts`, not on a syntax tree. So only the shape that
 * browserify writes counts, also after a minifier. In each other case, `require` is taken for the one
 * of Node: a verifier that Goppi wrongly accepts fails after the model calls, or gives a wrong grade.
 */

/** For each bracket the position of the other one, and for each token the opening bracket around it. */
type Brackets = Readonly<{
  pairs: ReadonlyMap<number, number>
  around: readonly (number | undefined)[]
}>
/** The names that a module asks for with the key of each, and the keys that have a module. */
type BundledModule = Readonly<{
  names: ReadonlyMap<string, string>
  table: ReadonlySet<string>
}>

type BundledModules = Readonly<{
  modules: ReadonlyMap<number, BundledModule>
  parameters: ReadonlySet<number>
}>
const NO_MODULES: BundledModules = { modules: new Map(), parameters: new Set() }

const OPENING = /^[([{]$/u
const OPENING_OF: ReadonlyMap<string, string> = new Map([
  [")", "("],
  ["]", "["],
  ["}", "{"],
])
/** `(function(){…})()` has three groups in brackets, and `!function(e,n,t){…}` has two. */
const LOADER_GROUPS = 3
/** A minifier can leave out the last ones. After it renamed them, nothing tells them from others. */
const PARAMETERS = /^\(require(?:,module(?:,exports)?)?\)$/u
/**
 * For a file with the same text as another one, browserify runs the code of the other one with the
 * names of this one: `arguments[4][3][0].apply(exports,arguments)`, or `module.exports=require(3)`.
 */
const SAME_TEXT = /^(?:arguments\[\d|module\.exports=require\(\d)/u
/** These can give `require` a new value without its name. The last one is `r\u0065quire`. */
const HIDDEN = /^(?:eval|with|\\)$/u

/**
 * Says whether a call of `require` with a name, at the position of the name, gets a module that the
 * bundle has itself.
 */
export function bundledRequires(tokens: readonly string[]): (at: number, name: string) => boolean {
  const brackets = readBrackets(tokens)
  const { modules, parameters } = bundledModules(tokens, brackets)
  if (modules.size === 0) return () => false
  // For each opening bracket: itself when it starts a module, or the module around it.
  const inner = new Map<number, number>()
  const moduleAround = (at: number) => inner.get(brackets.around[at] ?? -1)
  const redeclared = new Set<number>()
  for (const [at, token] of tokens.entries()) {
    const module = modules.has(at) ? at : moduleAround(at)
    if (module === undefined) continue
    if (OPENING.test(token)) inner.set(at, module)
    // The parameters of a module in a second bundle are not a new `require` for this module.
    const isNew = token === "require" && !parameters.has(at) && !isPlainUse(tokens, at)
    if (isNew || HIDDEN.test(token)) redeclared.add(module)
  }
  return (at, name) => {
    const body = moduleAround(at)
    // The `require` of a bundle has no `resolve`.
    if (body === undefined || redeclared.has(body) || tokens[at - 2] !== "require") return false
    const module = modules.get(body)
    return module?.table.has(module.names.get(name) ?? name) === true
  }
}

/** `require(…)`, `typeof require`, `… && require`. Another use can give the name a new value. */
function isPlainUse(tokens: readonly string[], at: number): boolean {
  const before = tokens[at - 1]
  if (before === "function" || before === "*") return false
  if (before === ".") return tokens[at - 2] !== "."
  return tokens[at + 1] === "(" || before === "typeof" || before === "&"
}

function readBrackets(tokens: readonly string[]): Brackets {
  const pairs = new Map<number, number>()
  const around: (number | undefined)[] = []
  const open: number[] = []
  for (const [at, token] of tokens.entries()) {
    const opening = OPENING_OF.get(token)
    if (opening !== undefined) {
      const from = open.pop()
      // The rest cannot be read safely, for example after a regular expression with a bracket.
      if (from === undefined || tokens[from] !== opening) return { pairs, around }
      pairs.set(from, at)
      pairs.set(at, from)
    }
    around.push(open.at(-1))
    if (OPENING.test(token)) open.push(at)
  }
  return { pairs, around }
}

/** The modules of each table by the position of their body, and where their `require` is declared. */
function bundledModules(tokens: readonly string[], { pairs }: Brackets): BundledModules {
  const modules = new Map<number, BundledModule>()
  const parameters = new Set<number>()
  let loader = -1
  for (const [at, token] of tokens.entries()) {
    if (token === "call" && isLoaderCall(tokens, at)) loader = at
    if (token !== "{" || !isTableOfLoader(tokens, pairs, at, loader)) continue
    const table = new Set<string>()
    for (const [key, value] of entries(tokens, pairs, at) ?? []) {
      // `[function(require,module,exports){…},{"./lib":2,"dep":undefined}]`
      if (tokens[value] !== "[" || tokens[value + 1] !== "function") continue
      const body = (pairs.get(value + 2) ?? -2) + 1
      const second = (pairs.get(body) ?? -3) + 2
      if (tokens[body] !== "{" || tokens[second - 1] !== "," || tokens[second] !== "{") continue
      if ((pairs.get(second) ?? -2) + 1 !== pairs.get(value)) continue
      if (SAME_TEXT.test(tokens.slice(body + 1, body + 8).join(""))) return NO_MODULES
      const names = keys(tokens, pairs, second)
      if (names === undefined || !PARAMETERS.test(tokens.slice(value + 2, body).join(""))) continue
      // `browserify --ignore` puts an empty module in the place of a package. Another tool can add
      // text to it, such as "use strict". A module that is there gives something to its caller.
      let used = value + 4 < body - 1 ? body : second
      while (used < second && !/^(?:module|exports)$/u.test(tokens[used] ?? "")) used += 1
      if (used < second) table.add(key)
      modules.set(body, { names, table })
      parameters.add(value + 3)
    }
  }
  return { modules, parameters }
}

/**
 * `e[i][0].call(p.exports,function(r){…`: the loader gives a module this function as `require`, and
 * not the one of Node.
 */
function isLoaderCall(tokens: readonly string[], at: number): boolean {
  const written = tokens.slice(at - 5, at + 8).join(" ")
  return /^\] \[ 0 \] \. call \( [\w$]+ \. exports , (?:function \(|\( function)$/u.test(written)
}

/** `(function(){…loader…})()({…},{},[1])` */
function isTableOfLoader(
  tokens: readonly string[],
  pairs: ReadonlyMap<number, number>,
  table: number,
  loader: number,
): boolean {
  if (tokens[table - 1] !== "(") return false
  const end = pairs.get(table) ?? tokens.length
  if (tokens.slice(end + 1, end + 6).join("") !== ",{},[") return false
  let from = table - 1
  for (let group = 0; group < LOADER_GROUPS && /^[)}]$/u.test(tokens[from - 1] ?? ""); group += 1)
    from = pairs.get(from - 1) ?? 0
  return from < loader && loader < table
}

/** For each name the key of its module. A name that the bundle leaves out has no key. */
function keys(
  tokens: readonly string[],
  pairs: ReadonlyMap<number, number>,
  opening: number,
): ReadonlyMap<string, string> | undefined {
  const values = entries(tokens, pairs, opening)
  if (values === undefined) return undefined
  const found = new Map<string, string>()
  for (const [name, from] of values) {
    let end = from
    while (/^\d+$/u.test(tokens[end] ?? "")) end += 1
    const text = end === from ? quoted(tokens[end++]) : tokens.slice(from, end).join("")
    // `{"dep":undefined}` is `{dep:void 0}` after a minifier.
    if (text !== undefined && text !== "0" && /^[,}]$/u.test(tokens[end] ?? ""))
      found.set(name, text)
    else found.set(name, "")
  }
  return found
}

/** The keys of an object with the position of each value, or undefined for another kind of object. */
function entries(
  tokens: readonly string[],
  pairs: ReadonlyMap<number, number>,
  opening: number,
): ReadonlyMap<string, number> | undefined {
  const found = new Map<string, number>()
  const end = pairs.get(opening)
  if (end === undefined) return undefined
  for (let at = opening + 1; at < end; at += 1) {
    const from = at
    while (/^\d+$/u.test(tokens[at] ?? "")) at += 1
    const token = tokens[at] ?? ""
    const key =
      at > from
        ? tokens.slice(from, at).join("")
        : (quoted(token) ?? /^[\p{ID_Start}$_].*$/u.exec(token)?.[0])
    if (at === from) at += 1
    if (key === undefined || tokens[at] !== ":") return undefined
    found.set(key, at + 1)
    for (at += 1; at < end && tokens[at] !== ","; at += 1) at = Math.max(at, pairs.get(at) ?? at)
  }
  return found
}

/** The text of a string that is not empty and has no escape sequence. */
function quoted(token: string | undefined): string | undefined {
  return /^(["'])([^\\]+)\1$/u.exec(token ?? "")?.[2]
}
