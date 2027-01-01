import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { onTestFinished } from "vitest"

import { candidateOutputProgram } from "../../../src/application/live-execution/fixed-programs.js"

/** Where the producer program makes its work directory: `/tmp` is the container's own. */
const CONTAINER_WORK_DIRECTORY = '"/tmp/goppi-candidate-"'

/**
 * The producer program for a test that runs it on the host. It makes its work directory in a
 * directory of the running test instead of the host's `/tmp`. A candidate that ends the process also
 * skips the program's own cleanup; the test removes its directory whichever way the process ended.
 * The program uses the path as the text of a `file://` URL, so a `TMPDIR` with `%`, `#` or `?` in it
 * fails these tests.
 */
export function hostProducerProgram(program = candidateOutputProgram()): string {
  if (!program.includes(CONTAINER_WORK_DIRECTORY))
    throw new Error("the producer program does not make its work directory in /tmp")
  const directory = mkdtempSync(join(tmpdir(), "goppi-producer-"))
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  return program.replace(CONTAINER_WORK_DIRECTORY, () =>
    JSON.stringify(join(directory, "goppi-candidate-")),
  )
}
