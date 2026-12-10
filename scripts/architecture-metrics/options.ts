import { isAbsolute } from "node:path"
import { parseArgs } from "node:util"

export const usage = [
  "Usage: architecture-metrics.ts [--markdown] [--source-root ABSOLUTE_PATH]",
  "       architecture-metrics.ts --friction BASE..HEAD",
].join("\n")

export type MetricsOptions =
  | Readonly<{ mode: "json" | "markdown"; sourceRoot?: string }>
  | Readonly<{ mode: "friction"; range: string }>

/** The command options, or why they cannot run. */
export function parseMetricsOptions(
  argv: readonly string[],
): MetricsOptions | Readonly<{ usageError: string }> {
  // `pnpm run architecture:metrics -- --markdown` forwards that one `--` to the script.
  const args = argv[0] === "--" ? argv.slice(1) : [...argv]
  let values: { markdown?: boolean; "source-root"?: string; friction?: string }
  try {
    ;({ values } = parseArgs({
      args,
      options: {
        markdown: { type: "boolean" },
        "source-root": { type: "string" },
        friction: { type: "string" },
      },
      strict: true,
      allowPositionals: false,
    }))
  } catch (error) {
    return { usageError: error instanceof Error ? error.message : String(error) }
  }
  const sourceRoot = values["source-root"]
  if (values.friction !== undefined) {
    if (values.markdown === true || sourceRoot !== undefined)
      return { usageError: "--friction takes no other option" }
    if (!/^(?!-)\S+?\.\.\.?(?!\.)\S+$/u.test(values.friction))
      return { usageError: `--friction needs a revision range BASE..HEAD, not ${values.friction}` }
    return { mode: "friction", range: values.friction }
  }
  if (sourceRoot !== undefined && !isAbsolute(sourceRoot))
    return { usageError: `--source-root needs an absolute path, not ${sourceRoot}` }
  return {
    mode: values.markdown === true ? "markdown" : "json",
    ...(sourceRoot === undefined ? {} : { sourceRoot }),
  }
}
