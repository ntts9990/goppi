import {
  commandUsageNames,
  nativeHostRequirement,
  storedEvidenceRoutingGuide,
} from "../application/command-usage.js"

/**
 * `try` is a CLI composite, not an application command: it drives the shipped synthetic example
 * through the commands above, so it has no request schema, Pi slash command or MCP tool of its own.
 */
const TRY_USAGE =
  "goppi try [--dir <path>] [--scenario <better|worse|unchanged|incomplete|policy-better>] [--run <safe-alias>] [--backend <native|docker>] [--json|--human]\nRuns the shipped synthetic example end to end in a directory goppi try owns (default goppi-try, scenario better, run try-1). Uses native host processes by default; --backend docker selects optional container isolation. No model call and no credential. Its evalset approval is filled mechanically for the generated synthetic fixture only; it is not a human leakage review."

export function aaUsage(): string {
  return "goppi aa --plan <project-relative-private.json> --run <safe-alias> --for-self-improvement-gate [--json|--human|--json-envelope]\ngoppi aa --run <safe-alias> --finalize-existing-result [--json|--human|--json-envelope]\nRuns same-harness A/A conformance with native processes by default. This checks execution conformance and does not measure model improvement.\n"
}

export function tryUsage(): string {
  return `${TRY_USAGE}\n`
}

export function rootUsage(): string {
  return `goppi <command> [options]\ngoppi --version\n\nCommands:\n${[
    ...commandUsageNames(),
    "try",
    "aa",
    "world",
    "task",
    "mcp",
  ]
    .map((command) => `  ${command}`)
    .join(
      "\n",
    )}\n\nFirst run: goppi try --human (synthetic example in ./goppi-try; native, no model key)\n${storedEvidenceRoutingGuide()}\nAI clients: goppi mcp --project <directory> (read-only by default)\nApplication commands: use --json-envelope for sealed command results; run list, show and state print the agent result of their MCP tool instead. A/A uses its own result schema; try uses --json.\n${nativeHostRequirement()} Native Windows is unsupported; WSL2 compatibility is unverified. Docker isolation is optional via --backend docker.\nLocal evaluation works without a model key via goppi assessment (single final answer) and goppi task submit + evaluate (locally prepared coding patch). Optional direct model runs use Pi 1.8.0 or Claude Code only with an explicitly chosen provider, model, and declared credential environment variable; never place credentials in argv or specs. Optional Docker Pi isolation uses docker/pi-1.8.0/build-and-inspect.sh.\n`
}
