import { realpathSync } from "node:fs"
import { fileURLToPath } from "node:url"

/**
 * Whether Node started the module of `meta`, its `import.meta`, and no other module imported it.
 *
 * Node resolves the links in a module's own path and leaves them in `process.argv[1]`, so comparing
 * the two as text says no on a path with a link, and the script then does nothing and exits 0.
 */
export function isDirectRun(meta) {
  if (typeof meta.main === "boolean") return meta.main
  // Node.js before 24.2, and tools that load modules themselves, have no import.meta.main.
  let started
  try {
    started = realpathSync(process.argv[1] ?? "")
  } catch {
    // The argument of `node -e` or `node -` need not be a file.
    return false
  }
  return started === realpathSync(fileURLToPath(meta.url))
}
