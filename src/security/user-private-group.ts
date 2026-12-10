import { readFile } from "node:fs/promises"
import { userInfo } from "node:os"

/** This process's real UID and GID, and its account name when getpwuid knows one. */
export type ProcessAccount = Readonly<{ uid: number; gid: number; username: string | undefined }>

/** Where the account and /etc/group come from; tests replace either. */
export type UserPrivateGroupObservation = Readonly<{
  account: () => ProcessAccount
  readFile: (path: string) => Promise<string>
}>

const GROUP_FILE = "/etc/group"

const HOST_OBSERVATION: UserPrivateGroupObservation = {
  account: processAccount,
  readFile: (path) => readFile(path, "utf8"),
}

/**
 * The GID of this account's user private group, whose group write lets in no one but this
 * account, or undefined. A user private group is the primary group made for one account and named
 * after it (login.defs(5) USERGROUPS_ENAB, the Debian, Ubuntu and Fedora default); for such an
 * account pam_umask sets umask 002, so its new directories are group-writable. As USERGROUPS_ENAB
 * requires, the account is not root, its UID equals its GID, /etc/group has the group for that GID,
 * and the group's name is the account's name. In addition the group lists no supplementary member
 * but the account.
 *
 * Anything this cannot decide gives undefined, so the caller keeps refusing group write: an
 * unreadable /etc/group, no line or several lines for the GID, a GID field that is not plain
 * digits but reads as the GID, a NIS compatibility line, or an unknown account name. It reads only
 * /etc/group: an account whose primary group is this GID, or a member another name service (LDAP,
 * SSSD) adds, still gets the group's write.
 */
export function userPrivateGroupId(
  account: ProcessAccount,
  groupFile: string | undefined,
): number | undefined {
  if (account.uid === 0 || account.uid !== account.gid) return undefined
  if (groupFile === undefined || account.username === undefined || account.username === "")
    return undefined
  const lines: string[][] = []
  for (const line of groupFile.split("\n")) {
    if (line.startsWith("+") || line.startsWith("-")) return undefined
    const fields = line.split(":")
    const gid = fields[2]
    if (gid === undefined || !/^[+-]?\d+$/u.test(gid.trim())) continue
    if (Number(gid.trim()) !== account.gid) continue
    if (!/^\d+$/u.test(gid) || fields.length !== 4) return undefined
    lines.push(fields)
  }
  const [name, , , members = ""] = lines.length === 1 ? (lines[0] ?? []) : []
  if (name !== account.username) return undefined
  if (members.split(",").some((member) => member !== "" && member !== account.username))
    return undefined
  return account.gid
}

/** Observes {@link userPrivateGroupId} for this process; getent and other commands are unused. */
export async function observeUserPrivateGroupId(
  observation: Partial<UserPrivateGroupObservation> = {},
): Promise<number | undefined> {
  const { account, readFile: read } = { ...HOST_OBSERVATION, ...observation }
  let observed: ProcessAccount
  try {
    observed = account()
  } catch {
    return undefined
  }
  const groupFile = await read(GROUP_FILE).catch(() => undefined)
  return userPrivateGroupId(observed, groupFile)
}

function processAccount(): ProcessAccount {
  if (typeof process.getuid !== "function" || typeof process.getgid !== "function")
    throw new Error("process has no POSIX identity")
  let username: string | undefined
  try {
    username = userInfo().username
  } catch {
    username = undefined
  }
  return { uid: process.getuid(), gid: process.getgid(), username }
}
