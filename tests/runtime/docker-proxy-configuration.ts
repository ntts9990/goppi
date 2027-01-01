import { cpSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

/**
 * Writes a Docker CLI configuration directory that selects the same daemon as `source` and adds
 * proxies. It takes over `currentContext` and the contexts directory only. The rest of config.json
 * can hold registry credentials, so nothing else of it is ever written.
 */
export function writeProxyDockerConfiguration(source: string, target: string, proxy: string): void {
  const file = join(source, "config.json")
  const present: unknown = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {}
  const context = (present as { currentContext?: unknown }).currentContext
  if (existsSync(join(source, "contexts")))
    cpSync(join(source, "contexts"), join(target, "contexts"), { recursive: true })
  writeFileSync(
    join(target, "config.json"),
    JSON.stringify({
      ...(typeof context === "string" ? { currentContext: context } : {}),
      proxies: {
        default: {
          httpProxy: proxy,
          httpsProxy: proxy,
          noProxy: "internal.example",
          ftpProxy: proxy,
          allProxy: proxy,
        },
      },
    }),
    { mode: 0o600 },
  )
}
