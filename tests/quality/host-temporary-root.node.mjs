import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"

import { HOST_TEMPORARY_ROOT } from "../support/host-temporary-root.mjs"

const owner = new URL("../support/host-temporary-root.mjs", import.meta.url)

// architecture:check keeps the hard-coded macOS root out of tests
// (tests/architecture/test-tree-policy.ts); this checks the owner tests use instead.
test("resolves TMPDIR through a symbolic link to its canonical directory", () => {
  const scratch = mkdtempSync(join(HOST_TEMPORARY_ROOT, "goppi-host-root-"))
  try {
    const directory = join(scratch, "directory")
    const link = join(scratch, "link")
    mkdirSync(directory)
    symlinkSync(directory, link)
    const child = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const { HOST_TEMPORARY_ROOT } = await import(${JSON.stringify(owner.href)}); process.stdout.write(HOST_TEMPORARY_ROOT)`,
      ],
      { encoding: "utf8", env: { ...process.env, TMPDIR: link } },
    )
    assert.equal(child.status, 0, child.stderr)
    assert.equal(child.stdout, realpathSync(directory))
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})
