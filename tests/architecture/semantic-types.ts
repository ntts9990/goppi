/** Repository-relative module paths; external origins use canonical package/builtin specifiers. */
export type SymbolOrigin = Readonly<{ module: string; name: string }>

export type DependencyEdge = Readonly<{
  source: string
  target: string | null
  specifier: string
  kind: "import" | "export" | "dynamic" | "import_type"
  typeOnly: boolean
  /** The module is loaded from a path chosen at run time; `specifier` is its declared package. */
  userInstalled?: true
}>

export type ImportedBinding = Readonly<{
  source: string
  specifier: string
  imported: string
  local: string
  kind: "named" | "default" | "namespace" | "side_effect" | "dynamic" | "reexport"
  typeOnly: boolean
  origins: readonly SymbolOrigin[]
}>

export type ExportedBinding = Readonly<{
  source: string
  name: string
  typeOnly: boolean
  origins: readonly SymbolOrigin[]
}>

export type UnsupportedForm = Readonly<{
  source: string
  kind:
    | "computed_import"
    | "require"
    | "eval"
    | "dynamic_function"
    | "import_equals"
    | "builtin_module_access"
  line: number
}>

export type ModuleGraph = Readonly<{
  root: string
  modules: readonly string[]
  edges: readonly DependencyEdge[]
  bindings: readonly ImportedBinding[]
  exports: readonly ExportedBinding[]
  /** Bare export-star declarations; named namespace exports have their own bindings. */
  wildcards: readonly Readonly<{ source: string; specifier: string }>[]
  unsupported: readonly UnsupportedForm[]
}>

export type ArchitectureFinding = Readonly<{
  rule: string
  path: readonly string[]
  message: string
}>
