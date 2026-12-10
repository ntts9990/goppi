import { chmod, mkdir, mkdtemp, readFile, realpath, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

const ownerOpenFault = vi.hoisted(() => ({
  target: "",
  mode: "" as "" | "missing" | "empty_after_removal" | "replaced",
}))
const ownerIdentityFault = vi.hoisted(() => ({ target: "", armed: false }))
const ownerResolverFault = vi.hoisted(() => ({
  target: "",
  after: "" as "" | "lstat" | "realpath",
}))
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  return {
    ...actual,
    lstat: (async (...args: Parameters<typeof actual.lstat>) => {
      const result = await actual.lstat(...args)
      if (ownerResolverFault.after === "lstat" && String(args[0]) === ownerResolverFault.target) {
        ownerResolverFault.after = ""
        await actual.rm(ownerResolverFault.target, { recursive: true })
      }
      return result
    }) as typeof actual.lstat,
    realpath: (async (...args: Parameters<typeof actual.realpath>) => {
      const result = await actual.realpath(...args)
      if (
        ownerResolverFault.after === "realpath" &&
        String(args[0]) === ownerResolverFault.target
      ) {
        ownerResolverFault.after = ""
        await actual.rm(ownerResolverFault.target, { recursive: true })
      }
      return result
    }) as typeof actual.realpath,
    opendir: async (...args: Parameters<typeof actual.opendir>) => {
      if (String(args[0]) !== ownerOpenFault.target || ownerOpenFault.mode === "")
        return actual.opendir(...args)
      const mode = ownerOpenFault.mode
      ownerOpenFault.mode = ""
      if (mode === "replaced") {
        await actual.rename(ownerOpenFault.target, `${ownerOpenFault.target}.moved`)
        await actual.mkdir(ownerOpenFault.target, { mode: 0o700 })
      } else {
        await actual.rm(ownerOpenFault.target, { recursive: true, force: true })
      }
      if (mode === "missing") {
        const cause = new Error("owner directory disappeared") as NodeJS.ErrnoException
        cause.code = "ENOENT"
        throw cause
      }
      return {
        async *[Symbol.asyncIterator]() {},
        close: async () => undefined,
      } as Awaited<ReturnType<typeof actual.opendir>>
    },
  }
})

vi.mock("../../../src/project/private-filesystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/project/private-filesystem.js")>()
  return {
    ...actual,
    verifyCanonicalDirectory: async (
      ...args: Parameters<typeof actual.verifyCanonicalDirectory>
    ) => {
      const identity = await actual.verifyCanonicalDirectory(...args)
      if (ownerIdentityFault.armed && args[0] === ownerIdentityFault.target) {
        ownerIdentityFault.armed = false
        const { mkdir, rename } = await import("node:fs/promises")
        await rename(ownerIdentityFault.target, `${ownerIdentityFault.target}.moved`)
        await mkdir(ownerIdentityFault.target, { mode: 0o700 })
      }
      return identity
    },
  }
})

import { LocalAaError } from "../../../src/application/local-aa/errors.js"
import { acquireLocalAaOwner } from "../../../src/application/local-aa/owner-store.js"

const KEY = Uint8Array.from({ length: 32 }, (_, index) => index)
const RUN = `sha256:${"a".repeat(64)}`
const ENROLLMENT = `sha256:${"b".repeat(64)}`
const INSTANCE_1 = `sha256:${"1".repeat(64)}`
const INSTANCE_2 = `sha256:${"2".repeat(64)}`
const roots: string[] = []

afterEach(async () => {
  ownerOpenFault.target = ""
  ownerOpenFault.mode = ""
  ownerIdentityFault.target = ""
  ownerIdentityFault.armed = false
  ownerResolverFault.target = ""
  ownerResolverFault.after = ""
  const { rm } = await import("node:fs/promises")
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("local A/A pair owner store", () => {
  it("AA-OWN-001/004 publishes private immutable generations and releases", async () => {
    const root = await projectRoot()
    const first = await acquire(root, { pid: 101, hostname: "host-a", instanceId: INSTANCE_1 })
    expect(first.reservation.generation).toBe(0)
    expect((await stat(ownerPath(root, "00000000-reserved.json"))).mode & 0o777).toBe(0o600)
    expect((await stat(join(root, ".goppi/aa-pairs/pair/owners"))).mode & 0o777).toBe(0o700)

    await first.release()
    await first.release()
    const second = await acquire(root, { pid: 102, hostname: "host-a", instanceId: INSTANCE_2 })
    expect(second.reservation.generation).toBe(1)
    await second.release()
  })

  it("AA-OWN-002 refuses live same-host and unreleased foreign-host owners", async () => {
    const root = await projectRoot()
    await acquire(root, { pid: 101, hostname: "host-a", instanceId: INSTANCE_1 })
    await expect(
      acquire(root, {
        pid: 102,
        hostname: "host-a",
        instanceId: INSTANCE_2,
        isProcessAlive: () => true,
      }),
    ).rejects.toMatchObject({ code: "LOCAL_AA_BUSY" })
    await expect(
      acquire(root, {
        pid: 102,
        hostname: "host-b",
        instanceId: INSTANCE_2,
        isProcessAlive: () => false,
      }),
    ).rejects.toMatchObject({ code: "LOCAL_AA_BUSY" })
  })

  it("AA-OWN-003 permits one dead-owner takeover winner under a race", async () => {
    const root = await projectRoot()
    await acquire(root, { pid: 101, hostname: "host-a", instanceId: INSTANCE_1 })
    const attempts = await Promise.allSettled([
      acquire(root, {
        pid: 102,
        hostname: "host-a",
        instanceId: INSTANCE_2,
        isProcessAlive: () => false,
      }),
      acquire(root, {
        pid: 103,
        hostname: "host-a",
        instanceId: `sha256:${"3".repeat(64)}`,
        isProcessAlive: () => false,
      }),
    ])
    const winners = attempts.filter((attempt) => attempt.status === "fulfilled")
    const losers = attempts.filter((attempt) => attempt.status === "rejected")
    expect(winners).toHaveLength(1)
    expect(winners[0]?.status === "fulfilled" && winners[0].value.reservation.generation).toBe(1)
    expect(losers).toHaveLength(1)
    expect(losers[0]?.status === "rejected" && losers[0].reason).toMatchObject({
      code: "LOCAL_AA_BUSY",
    })
  })

  it("AA-OWN-005 fails closed on extra owner names and authentication tampering", async () => {
    const root = await projectRoot()
    const lease = await acquire(root, {
      pid: 101,
      hostname: "host-a",
      instanceId: INSTANCE_1,
    })
    await lease.release()
    const reserved = ownerPath(root, "00000000-reserved.json")
    const value = JSON.parse(await readFile(reserved, "utf8"))
    value.authentication_tag = `sha256:${"0".repeat(64)}`
    await writeFile(reserved, `${JSON.stringify(value)}\n`, { mode: 0o600 })
    await chmod(reserved, 0o600)
    await expect(
      acquire(root, { pid: 102, hostname: "host-a", instanceId: INSTANCE_2 }),
    ).rejects.toBeInstanceOf(LocalAaError)

    const extraRoot = await projectRoot()
    const owners = join(extraRoot, ".goppi/aa-pairs/pair/owners")
    await mkdir(owners, { recursive: true, mode: 0o700 })
    await chmod(join(extraRoot, ".goppi"), 0o700)
    await chmod(join(extraRoot, ".goppi/aa-pairs"), 0o700)
    await chmod(join(extraRoot, ".goppi/aa-pairs/pair"), 0o700)
    await writeFile(join(owners, "extra.json"), "{}\n", { mode: 0o600 })
    await expect(
      acquire(extraRoot, { pid: 102, hostname: "host-a", instanceId: INSTANCE_2 }),
    ).rejects.toMatchObject({ code: "LOCAL_AA_HISTORY_INVALID" })
  })

  it.each(["missing", "empty_after_removal", "replaced"] as const)(
    "refuses owner history lost after a positive path observation (%s)",
    async (mode) => {
      const root = await projectRoot()
      await acquire(root, { pid: 101, hostname: "host-a", instanceId: INSTANCE_1 })
      ownerOpenFault.target = join(await realpath(root), ".goppi/aa-pairs/pair/owners")
      ownerOpenFault.mode = mode
      await expect(
        acquire(root, { pid: 102, hostname: "host-a", instanceId: INSTANCE_2 }),
      ).rejects.toMatchObject({ code: "LOCAL_AA_HISTORY_INVALID" })
      expect(ownerOpenFault.mode).toBe("")
      await expect(stat(ownerPath(root, "00000000-reserved.json"))).rejects.toMatchObject({
        code: "ENOENT",
      })
    },
  )

  it("refuses a replacement immediately after the resolver's positive identity check", async () => {
    const root = await projectRoot()
    await acquire(root, { pid: 101, hostname: "host-a", instanceId: INSTANCE_1 })
    ownerIdentityFault.target = join(await realpath(root), ".goppi/aa-pairs/pair/owners")
    ownerIdentityFault.armed = true
    await expect(
      acquire(root, { pid: 102, hostname: "host-a", instanceId: INSTANCE_2 }),
    ).rejects.toMatchObject({ code: "LOCAL_AA_HISTORY_INVALID" })
    expect(ownerIdentityFault.armed).toBe(false)
    await expect(stat(ownerPath(root, "00000000-reserved.json"))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it.each(["lstat", "realpath"] as const)(
    "reports owner history lost during positive %s resolution",
    async (after) => {
      const root = await projectRoot()
      await acquire(root, { pid: 101, hostname: "host-a", instanceId: INSTANCE_1 })
      ownerResolverFault.target = join(await realpath(root), ".goppi/aa-pairs/pair/owners")
      ownerResolverFault.after = after
      await expect(
        acquire(root, { pid: 102, hostname: "host-a", instanceId: INSTANCE_2 }),
      ).rejects.toMatchObject({ code: "LOCAL_AA_HISTORY_INVALID" })
      expect(ownerResolverFault.after).toBe("")
      await expect(stat(ownerPath(root, "00000000-reserved.json"))).rejects.toMatchObject({
        code: "ENOENT",
      })
    },
  )
})

async function projectRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "goppi-aa-owner-"))
  roots.push(root)
  return root
}

function acquire(
  projectRoot: string,
  testOptions: NonNullable<Parameters<typeof acquireLocalAaOwner>[0]["testOptions"]>,
) {
  return acquireLocalAaOwner({
    projectRoot,
    key: KEY,
    budget: { remainingBytes: 64 * 1024 * 1024 },
    binding: {
      alias: "pair",
      aa_run_id: RUN,
      enrollment_digest: ENROLLMENT,
      arm_order: ["baseline", "candidate"],
    },
    testOptions,
  })
}

function ownerPath(root: string, name: string): string {
  return join(root, ".goppi/aa-pairs/pair/owners", name)
}
