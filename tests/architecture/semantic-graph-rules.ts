import type { ArchitectureFinding, ModuleGraph } from "./semantic-types.js"

export function runtimeAdjacency(graph: ModuleGraph): ReadonlyMap<string, readonly string[]> {
  return new Map(
    graph.modules.map((source) => [
      source,
      [
        ...new Set(
          graph.edges.flatMap((edge) =>
            edge.source === source && !edge.typeOnly && edge.target !== null ? [edge.target] : [],
          ),
        ),
      ].sort(),
    ]),
  )
}

export function shortestPath(
  adjacency: ReadonlyMap<string, readonly string[]>,
  source: string,
  matches: (module: string) => boolean,
): readonly string[] | undefined {
  const queue: string[][] = [[source]]
  const visited = new Set([source])
  for (const path of queue) {
    const last = path.at(-1)
    if (last === undefined) continue
    for (const target of adjacency.get(last) ?? []) {
      const next = [...path, target]
      if (matches(target)) return next
      if (visited.has(target)) continue
      visited.add(target)
      queue.push(next)
    }
  }
  return undefined
}

export function findRuntimeCycles(graph: ModuleGraph): ArchitectureFinding[] {
  const adjacency = runtimeAdjacency(graph)
  return stronglyConnectedComponents(adjacency).map((component) => {
    const candidates = component
      .flatMap((source) => {
        const path = shortestPath(adjacency, source, (target) => target === source)
        return path === undefined ? [] : [path]
      })
      .sort(
        (left, right) =>
          left.length - right.length || compareText(left.join("\0"), right.join("\0")),
      )
    return {
      rule: "RUNTIME_CYCLE",
      path: candidates[0] ?? component,
      message:
        "Remove a value dependency from this cycle; type-only references are evaluated separately.",
    }
  })
}

/** The same SCC calculation drives file-cycle enforcement and module diagnostics. */
export function stronglyConnectedComponents(
  adjacency: ReadonlyMap<string, readonly string[]>,
): readonly (readonly string[])[] {
  let nextIndex = 0
  const indices = new Map<string, number>()
  const low = new Map<string, number>()
  const stack: string[] = []
  const active = new Set<string>()
  const components: string[][] = []

  function visit(source: string): void {
    indices.set(source, nextIndex)
    low.set(source, nextIndex++)
    stack.push(source)
    active.add(source)
    for (const target of adjacency.get(source) ?? []) {
      if (!indices.has(target)) {
        visit(target)
        low.set(source, Math.min(requiredIndex(low, source), requiredIndex(low, target)))
      } else if (active.has(target)) {
        low.set(source, Math.min(requiredIndex(low, source), requiredIndex(indices, target)))
      }
    }
    if (low.get(source) !== indices.get(source)) return
    const component: string[] = []
    let member: string | undefined
    do {
      member = stack.pop()
      if (member === undefined) throw new Error("Invalid architecture graph stack")
      active.delete(member)
      component.push(member)
    } while (member !== source)
    if (component.length > 1 || adjacency.get(source)?.includes(source)) {
      components.push(component.sort())
    }
  }

  for (const source of adjacency.keys()) if (!indices.has(source)) visit(source)
  return components
}

function requiredIndex(indices: ReadonlyMap<string, number>, node: string): number {
  const index = indices.get(node)
  if (index === undefined) throw new Error(`Missing architecture traversal index: ${node}`)
  return index
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}
