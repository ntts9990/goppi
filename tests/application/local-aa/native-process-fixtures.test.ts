import { spawn } from "node:child_process"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { expect, it } from "vitest"

import { observeNativeRunner } from "./native-process-fixtures.js"

it("observes an already-published runner marker without a filesystem event", async () => {
  const root = await mkdtemp(join(tmpdir(), "goppi-native-observer-existing-"))
  const marker = join(root, ".goppi/started.pid")
  try {
    await mkdir(join(root, ".goppi"))
    await writeFile(marker, String(process.pid))
    const observer = observeNativeRunner(root)
    try {
      await expect(observer.started).resolves.toEqual({ pid: process.pid, marker })
    } finally {
      observer.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it("reports controller exit before runner start with bounded stderr", async () => {
  const root = await mkdtemp(join(tmpdir(), "goppi-native-observer-exit-"))
  const worker = spawn(
    process.execPath,
    ["-e", "process.stderr.write('early stop');process.exit(7)"],
    {
      stdio: ["ignore", "ignore", "pipe"],
    },
  )
  const observer = observeNativeRunner(root)
  try {
    observer.observeController(worker)
    await expect(observer.started).rejects.toThrow(
      "native controller exited before runner start (code=7, signal=null, stderr=early stop)",
    )
  } finally {
    observer.close()
    if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL")
    await rm(root, { recursive: true, force: true })
  }
})
