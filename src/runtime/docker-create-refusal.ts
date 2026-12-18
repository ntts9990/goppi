import type { DockerCliResult } from "./docker-cli.js"

/**
 * Why a `docker create` gave no container ID, as a closed class (#365). The daemon's message names
 * host paths, image references and container names, and the CLI's environment may hold a
 * credential, so no part of it is kept: only which known refusal it matched. A message that matches
 * none of them is `REFUSED`.
 */
export const DOCKER_CREATE_REFUSALS = [
  "BIND_SOURCE_MISSING",
  "IMAGE_MISSING",
  "NAME_CONFLICT",
  "NETWORK_MISSING",
  "VOLUME_MISSING",
  "DAEMON_UNREACHABLE",
  "DAEMON_CHANGED",
  "PERMISSION_DENIED",
  "RESOURCES_EXHAUSTED",
  "REQUEST_INVALID",
  "REFUSED",
  "OUTPUT_INVALID",
  "TIMEOUT",
  "ABORTED",
  "OUTPUT_LIMIT",
  "CLI_UNAVAILABLE",
] as const

export type DockerCreateRefusal = (typeof DOCKER_CREATE_REFUSALS)[number]

/**
 * Ordered: the first match wins. A bind refusal reads "invalid mount config", so it precedes the
 * invalid request; a socket permission refusal precedes any other permission refusal.
 */
const MESSAGE_CLASSES: readonly (readonly [DockerCreateRefusal, RegExp])[] = [
  ["BIND_SOURCE_MISSING", /bind (?:mount )?source path does not exist/iu],
  ["IMAGE_MISSING", /no such image|pull access denied|manifest unknown/iu],
  ["NAME_CONFLICT", /container name .* is already in use/iu],
  ["NETWORK_MISSING", /no such network|network \S+ not found/iu],
  ["VOLUME_MISSING", /no such volume/iu],
  [
    "DAEMON_UNREACHABLE",
    /cannot connect to the docker daemon|failed to connect to the docker api|permission denied while trying to connect|error during connect/iu,
  ],
  ["PERMISSION_DENIED", /permission denied|operation not permitted/iu],
  ["RESOURCES_EXHAUSTED", /no space left on device|cannot allocate memory/iu],
  [
    "REQUEST_INVALID",
    /invalid (?:argument|reference format|mount config|value)|unknown (?:shorthand )?flag/iu,
  ],
]

/** The class of a create that returned no usable container ID. */
export function classifyDockerCreateRefusal(result: DockerCliResult): DockerCreateRefusal {
  switch (result.kind) {
    case "timeout":
      return "TIMEOUT"
    case "aborted":
      return "ABORTED"
    case "output_limit":
      return "OUTPUT_LIMIT"
    case "spawn_error":
      // The bound daemon session refused the call: another Engine answers, or the CLI differs.
      return result.code.startsWith("DOCKER_DAEMON_") ? "DAEMON_CHANGED" : "CLI_UNAVAILABLE"
    case "stdin_error":
      return "CLI_UNAVAILABLE"
    case "completed":
      break
  }
  if (result.exitCode === 0) return "OUTPUT_INVALID"
  const message = result.stderr.exactText() ?? ""
  return MESSAGE_CLASSES.find(([, pattern]) => pattern.test(message))?.[0] ?? "REFUSED"
}
