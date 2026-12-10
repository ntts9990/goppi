import { execFileSync } from "node:child_process"

import { describe, expect, it } from "vitest"

import { GLM_CODING_PLAN_URL } from "../../src/contracts/pi-provider.js"

/**
 * Separate gate from `GOPPI_DOCKER_TESTS`: the host firewall allowlist is a pilot-machine
 * precondition, so a machine without it keeps the existing Docker lane green. The
 * pre-cycle check that actually gates a run is `docker/goppi-cases/egress-probe.sh`;
 * this file only guards the pass/fail reading of that probe against regression.
 */
const image = Reflect.get(process.env, "GOPPI_CASES_RUNNER_IMAGE")
const enabled =
  Reflect.get(process.env, "GOPPI_EGRESS_ALLOWLIST") === "1" && typeof image === "string"
const describeEgress = enabled ? describe : describe.skip

describeEgress("runner egress allowlist", () => {
  it("cannot reach the public origin remote", () => {
    expect(reachable("https://github.com")).toBe(false)
  })

  it("can still reach the declared model endpoint", () => {
    expect(reachable(GLM_CODING_PLAN_URL)).toBe(true)
  })
})

/**
 * Same sentinel `docker/goppi-cases/egress-probe.sh` uses: 0 reachable, 7 unreachable.
 * Any other exit code is docker's, so a daemon that cannot run the image at all reports
 * a broken probe instead of silently satisfying the "blocked" assertion.
 */
const UNREACHABLE_EXIT_CODE = 7

const PROBE = [
  "const target = process.argv[1]",
  "fetch(target, { signal: AbortSignal.timeout(10000) })",
  "  .then(() => process.exit(0))",
  `  .catch(() => process.exit(${UNREACHABLE_EXIT_CODE}))`,
].join("\n")

function reachable(url: string): boolean {
  if (typeof image !== "string") throw new Error("GOPPI_CASES_RUNNER_IMAGE is required")
  try {
    execFileSync(
      "docker",
      [
        "run",
        "--rm",
        "--network",
        "bridge",
        "--entrypoint",
        "/usr/local/bin/node",
        image,
        "-e",
        PROBE,
        url,
      ],
      { encoding: "utf8", stdio: "pipe" },
    )
    return true
  } catch (cause: unknown) {
    const status = Reflect.get(Object(cause), "status")
    if (status === UNREACHABLE_EXIT_CODE) return false
    throw new Error(
      `egress probe could not run for ${url}: docker exited ${String(status)}. This is not a reading about the network.`,
    )
  }
}
