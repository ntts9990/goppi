/**
 * The one owner of the Docker CLI limit (`docker_cli_timeout_ms`, C) that tests against a real
 * Docker daemon request, and of the waits that depend on it.
 *
 * Docker Desktop holds the start of a container with bind mounts in its host backend before its VM
 * starts the container. The workload limit (W) never covers that hold, because v1-v4 count it from
 * Docker's own start event; the start wait, the larger of C and W, does. So a test whose container
 * has bind mounts takes C from the hold's observed tail, and keeps the W its scenario needs: a test
 * of a workload limit, such as a 1 s limit after a 3 s delayed attach, still tests that limit. This
 * is no way to hide a slow host: the hold sits outside W by construction, and a start that outlasts
 * C is still `start_failed` or `transport_failed`, with its hold printed (`recordStartHolds` in
 * docker-start-holds.ts).
 *
 * Observed attach-to-start holds on the development host (macOS arm64, Docker Desktop 4.96.3,
 * Engine 29.9.2):
 * - 2026-11-13: 154 passing runs, at most 7.9 s
 * - 2026-11-14: a read-only bind without Goppi, 15-20 starts per case, at most 6.85 s
 * - 2026-11-14: an installed end-to-end run, 861 starts, at most 30.10 s
 * - 2026-11-14: 120 measured starts, 75 with bind mounts, at most 4.2 s (E4a-0d measurement)
 * - 2026-11-15: 17.1 s for a start queued behind another the backend held for 50.8 s and let go
 *   only after that container was removed (E4a-0d Docker run, Docker Desktop backend log)
 * Every container without bind mounts started within 0.09 s.
 *
 * Tests that run through a product path take C from the product, not from here: v3/v4 acceptance
 * and calibration containers use 30 s (`src/application/task-world/acceptance-service.ts`), so a
 * hold past 30 s still fails such a test, as the 50.8 s hold did on 2026-11-15; `recordStartHolds`
 * prints it.
 *
 * This module imports no test framework, so architecture:check reads the registry without loading
 * Vitest.
 */
export const REAL_DOCKER_LIMITS = Object.freeze({
  /** C for a container with bind mounts: the 30.10 s tail of released holds plus half of it. */
  boundCliTimeoutMs: 45_000,
  /** C for a container without bind mounts, whose start was never held: a loaded host's Docker call. */
  unboundCliTimeoutMs: 30_000,
  /** A C made short on purpose, only for the tests in `START_WAIT_EXPIRY_TESTS`. */
  expiryCliTimeoutMs: 5_000,
})

/** Tests that make the start wait itself expire, the only users of `expiryCliTimeoutMs`. */
export const START_WAIT_EXPIRY_TESTS = Object.freeze([
  Object.freeze({
    file: "docker-backend.test.ts",
    test: "records a start Docker never reports within its start deadline as a start failure",
  }),
])
