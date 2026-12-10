import { mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, expect, it, vi } from "vitest"

const fileIdentity = vi.hoisted(() => ({
  target: undefined as string | undefined,
  targetSuffix: undefined as string | undefined,
  original: 2n ** 53n,
  replacement: 2n ** 53n + 1n,
  replaced: false,
}))

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  return {
    ...actual,
    async lstat(...args: Parameters<typeof actual.lstat>) {
      const stats = await actual.lstat(...args)
      if (
        fileIdentity.targetSuffix === undefined ||
        !String(args[0]).endsWith(fileIdentity.targetSuffix)
      )
        return stats
      const options = args[1]
      const exact =
        typeof options === "object" &&
        options !== null &&
        "bigint" in options &&
        options.bigint === true
      return withInode(
        stats,
        fileIdentity.replaced ? fileIdentity.replacement : fileIdentity.original,
        exact,
      )
    },
  }
  function withInode<T extends object>(stats: T, inode: bigint, exact: boolean): T {
    return new Proxy(stats, {
      get(target, property) {
        if (property === "ino") return exact ? inode : Number(inode)
        const value = Reflect.get(target, property, target)
        return typeof value === "function" ? value.bind(target) : value
      },
    })
  }
})

vi.mock("../../src/project/file-descriptors.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/project/file-descriptors.js")>()
  return {
    ...actual,
    async openNonBlockingNoFollow(path: string | URL) {
      const handle = await actual.openNonBlockingNoFollow(path)
      if (
        fileIdentity.targetSuffix === undefined ||
        !String(path).endsWith(fileIdentity.targetSuffix)
      )
        return handle
      const inode = fileIdentity.replaced ? fileIdentity.replacement : fileIdentity.original
      return new Proxy(handle, {
        get(target, property) {
          if (property === "stat")
            return async (options?: { bigint?: boolean }) => {
              const stats = await target.stat(options)
              return new Proxy(stats, {
                get(value, key) {
                  if (key === "ino") return options?.bigint === true ? inode : Number(inode)
                  const result = Reflect.get(value, key, value)
                  return typeof result === "function" ? result.bind(value) : result
                },
              })
            }
          const result = Reflect.get(target, property, target)
          return typeof result === "function" ? result.bind(target) : result
        },
      })
    },
  }
})

import { sealBaselineVerifierControlIntent } from "../../src/application/baseline-discovery/verifier-control-contracts.js"
import { createBaselineVerifierControlStore } from "../../src/application/baseline-discovery/verifier-control-store.js"
import { ensurePrivateProjectDirectory } from "../../src/project/artifacts.js"

const roots = new Set<string>()
const key = new Uint8Array(32).fill(7)
const digest = `sha256:${"1".repeat(64)}`
const controlRoot = ".goppi/baseline-discoveries/run/verifier-controls/suite"

afterEach(async () => {
  fileIdentity.target = undefined
  fileIdentity.targetSuffix = undefined
  fileIdentity.replaced = false
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

it("rejects a replaced verifier-control file whose inode rounds to the same Number", async () => {
  const root = await mkdtemp(join(tmpdir(), "goppi-verifier-control-large-inode-"))
  roots.add(root)
  await ensurePrivateProjectDirectory(root, controlRoot)
  const store = () =>
    createBaselineVerifierControlStore({
      projectRoot: root,
      alias: "run",
      key,
      budget: { remainingBytes: 64 * 1024 * 1024 },
      historyTestHooks: {
        afterSuiteSnapshot: async () => {
          const target = fileIdentity.target
          if (target === undefined) throw new Error("missing target")
          const bytes = await readFile(target)
          await rename(target, `${target}.displaced`)
          await writeFile(target, bytes, { mode: 0o600 })
          fileIdentity.replaced = true
        },
      },
    })
  const intent = sealBaselineVerifierControlIntent(
    {
      schema: "goppi.baseline_verifier_control_intent.v1",
      alias: "run",
      suite_id: "suite",
      preparation_digest: digest,
      input_binding_digest: digest,
      spec_digest: digest,
      controls: [
        {
          control_id: "pass",
          case_id: "case",
          expected_outcome: { kind: "binary", value: true },
          attempt_id: "a".repeat(64),
          request_digest: digest,
        },
        {
          control_id: "fail",
          case_id: "case",
          expected_outcome: { kind: "binary", value: false },
          attempt_id: "b".repeat(64),
          request_digest: digest,
        },
      ],
    },
    key,
  )
  await store().writeIntent(intent)
  fileIdentity.target = await realpath(join(root, controlRoot, "intent.json"))
  fileIdentity.targetSuffix = `/${controlRoot}/intent.json`
  expect(fileIdentity.original).not.toBe(fileIdentity.replacement)
  expect(Number(fileIdentity.original)).toBe(Number(fileIdentity.replacement))

  await expect(store().readHistory()).rejects.toThrow("BASELINE_VERIFIER_CONTROL_HISTORY_INVALID")
  expect(fileIdentity.replaced).toBe(true)
})
