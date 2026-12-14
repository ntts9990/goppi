import { execFileSync } from "node:child_process"

/**
 * Whether the real-daemon tests run against a rootless Docker daemon. One known gap fails some
 * task-world tests there, so each of those tests calls `skip(ROOTLESS_DOCKER, <gap>)` from its
 * test context until the gap is fixed:
 * - candidate uid: a candidate runs as `--user <host uid>`, which a rootless daemon maps to a
 *   subordinate ID that cannot use the host-owned workspace or match its tmpfs `uid=` option.
 * A rootful daemon, and any run without GOPPI_DOCKER_TESTS=1, runs every test as before.
 */
export const ROOTLESS_DOCKER = process.env["GOPPI_DOCKER_TESTS"] === "1" && daemonIsRootless()

function daemonIsRootless(): boolean {
  try {
    const options = execFileSync("docker", ["info", "--format", "{{json .SecurityOptions}}"], {
      encoding: "utf8",
      timeout: 30_000,
      stdio: ["ignore", "pipe", "ignore"],
    })
    return options.includes("name=rootless")
  } catch {
    // An unreachable daemon fails the tests themselves; it is not a reason to skip them.
    return false
  }
}
