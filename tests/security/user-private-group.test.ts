import { describe, expect, it } from "vitest"

import {
  observeUserPrivateGroupId,
  userPrivateGroupId,
} from "../../src/security/user-private-group.js"

const ALICE = { uid: 1000, gid: 1000, username: "alice" } as const
// An Ubuntu account made by adduser: a group named after it with no supplementary member.
const UBUNTU = "root:x:0:\nsudo:x:27:alice\nalice:x:1000:\nusers:x:100:alice,bob\n"

describe("user private group", () => {
  it("accepts an Ubuntu default account", () => {
    expect(userPrivateGroupId(ALICE, UBUNTU)).toBe(1000)
    expect(userPrivateGroupId(ALICE, "alice:x:1000:alice")).toBe(1000)
  })

  it.each([
    ["a group named otherwise", "devs:x:1000:\n"],
    ["no line for the GID", "root:x:0:\nusers:x:100:alice\n"],
    ["another supplementary member", "alice:x:1000:bob\n"],
    ["another member beside the account", "alice:x:1000:alice,bob\n"],
    ["a second line for the GID", "alice:x:1000:\nshared:x:1000:\n"],
    ["a GID with surrounding spaces", "alice:x: 1000 :\n"],
    ["a spaced GID beside the account's line", "alice:x:1000:\nshared:x: 1000:bob\n"],
    ["a padded GID beside the account's line", "alice:x:1000:\nshared:x:+1000:bob\n"],
    ["a NIS compatibility line", "alice:x:1000:\n+:::\n"],
    ["a line with extra fields", "alice:x:1000::extra\n"],
  ])("refuses %s", (_label, groups) => {
    expect(userPrivateGroupId(ALICE, groups)).toBeUndefined()
  })

  it("refuses when /etc/group is unreadable or the account has no name", () => {
    expect(userPrivateGroupId(ALICE, undefined)).toBeUndefined()
    expect(userPrivateGroupId({ ...ALICE, username: undefined }, UBUNTU)).toBeUndefined()
    expect(userPrivateGroupId({ ...ALICE, username: "" }, UBUNTU)).toBeUndefined()
  })

  it("refuses an account whose UID and GID differ, as with macOS staff or a shared users group", () => {
    expect(userPrivateGroupId({ uid: 501, gid: 20, username: "alice" }, "staff:*:20:root\n")).toBe(
      undefined,
    )
    expect(userPrivateGroupId({ uid: 1000, gid: 100, username: "alice" }, UBUNTU)).toBeUndefined()
    expect(userPrivateGroupId({ uid: 1000, gid: 1001, username: "alice" }, "alice:x:1001:\n")).toBe(
      undefined,
    )
  })

  it("refuses root", () => {
    expect(userPrivateGroupId({ uid: 0, gid: 0, username: "root" }, "root:x:0:\n")).toBeUndefined()
  })

  it("reads /etc/group for the observed account", async () => {
    const read: string[] = []
    const observed = await observeUserPrivateGroupId({
      account: () => ALICE,
      readFile: async (path) => {
        read.push(path)
        return UBUNTU
      },
    })
    expect(observed).toBe(1000)
    expect(read).toEqual(["/etc/group"])
  })

  it("observes no private group when /etc/group or the account cannot be read", async () => {
    await expect(
      observeUserPrivateGroupId({
        account: () => ALICE,
        readFile: async () => {
          throw Object.assign(new Error("denied"), { code: "EACCES" })
        },
      }),
    ).resolves.toBeUndefined()
    await expect(
      observeUserPrivateGroupId({
        account: () => {
          throw new Error("no passwd entry")
        },
        readFile: async () => UBUNTU,
      }),
    ).resolves.toBeUndefined()
  })
})
