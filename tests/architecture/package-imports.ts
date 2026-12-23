import { isBuiltin } from "node:module"

import type { ArchitectureFinding, ModuleGraph } from "./semantic-types.js"

/**
 * Every package that src imports for its values is one of package.json's `dependencies`. The build
 * leaves those packages out of dist and copies any other package into it, so an import of a
 * development dependency would ship that package, such as an AI provider SDK, inside Goppi. A
 * type-only import ships nothing. A package that the user installed is loaded from its own path at
 * run time and stays out of dist too.
 */
export function checkPackageImports(
  graph: ModuleGraph,
  dependencies: Readonly<Record<string, string>>,
): readonly ArchitectureFinding[] {
  return graph.edges.flatMap(({ source, target, specifier, typeOnly, userInstalled }) => {
    if (typeOnly || userInstalled === true || isBuiltin(specifier)) return []
    if (specifier.startsWith("."))
      return target?.startsWith("../") === true && target !== "../package.json"
        ? [finding(source, target, `${source} imports ${target}, a file outside src`)]
        : []
    const name = packageName(specifier)
    return Object.hasOwn(dependencies, name)
      ? []
      : [
          finding(
            source,
            specifier,
            `${source} imports a value from ${specifier}, but package.json's dependencies do not have ${name}, so the build would copy it into dist`,
          ),
        ]
  })
}

function finding(source: string, target: string, message: string): ArchitectureFinding {
  return { rule: "undeclared_package_import", path: [source, target], message }
}

/** The package of a specifier such as `zod/v4` or `@scope/name/entry`. */
function packageName(specifier: string): string {
  return specifier.split("/", specifier.startsWith("@") ? 2 : 1).join("/")
}
