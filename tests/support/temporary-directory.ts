import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { onTestFinished } from "vitest"

import { removeTree } from "./same-path-snapshot.js"

/**
 * A new directory under `os.tmpdir()` for the running test. When that test ends, passed or failed,
 * this removes the one directory it created and nothing else, after the test's assertions and
 * `afterEach` hooks. Vitest refuses it outside a test: a directory that `beforeAll` creates for
 * several tests is removed by the same suite's `afterAll`. Do not use it in `describe.concurrent` or
 * `it.concurrent`: there the directory of a slow test can go before that test ends.
 */
export async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix))
  onTestFinished(() => removeTree(directory))
  return directory
}

/**
 * Gives the running test an `os.tmpdir()` of its own, removed like `temporaryDirectory`. Call from
 * `beforeEach` when code under test leaves files there for its user, as
 * `goppi task run|evaluate|check --human` leaves the record whose path it prints. It sets `TMPDIR`
 * without `vi.stubEnv`, so a test that calls `vi.unstubAllEnvs()` for its own stubs keeps this root.
 */
export async function ownTemporaryRoot(): Promise<void> {
  const directory = await temporaryDirectory("goppi-tmp-")
  const shared = Reflect.get(process.env, "TMPDIR") as string | undefined
  Reflect.set(process.env, "TMPDIR", directory)
  onTestFinished(() => {
    if (shared === undefined) Reflect.deleteProperty(process.env, "TMPDIR")
    else Reflect.set(process.env, "TMPDIR", shared)
  })
}
