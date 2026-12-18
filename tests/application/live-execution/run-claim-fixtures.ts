import { spawnSync } from "node:child_process"
import { chmod, mkdir, readdir, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import { PROCESS_PID_NAMESPACE_IDENTITY } from "../../../src/runtime/docker-store.js"

/** The PID of a process that has already exited and been reaped. */
export function exitedPid(): number {
  const child = spawnSync(process.execPath, ["-e", ""])
  if (child.pid === undefined) throw new Error("no child pid")
  return child.pid
}

export function claimDirectory(root: string, alias: string): string {
  return join(root, ".goppi/run-claims", alias)
}

export function claimRecordName(generation: number, state: "claimed" | "released"): string {
  return `${String(generation).padStart(8, "0")}-${state}.json`
}

/** The alias's claim records in generation order. */
export async function claimRecords(root: string, alias: string): Promise<readonly string[]> {
  return (await readdir(claimDirectory(root, alias))).sort()
}

/** One canonical record in the alias's private claim directory. */
export async function writeClaimFile(
  root: string,
  alias: string,
  name: string,
  text: string,
): Promise<void> {
  await mkdir(claimDirectory(root, alias), { recursive: true, mode: 0o700 })
  await chmod(join(root, ".goppi/run-claims"), 0o700)
  await writeFile(join(claimDirectory(root, alias), name), text, { mode: 0o600 })
}

/** An unreleased generation, as a controller that was killed while holding the alias leaves it. */
export async function writeClaimRecord(
  root: string,
  alias: string,
  generation: number,
  owner: Readonly<{
    pid: number
    hostname: string
    instance_id?: string
    pid_namespace_identity?: string | null
  }>,
): Promise<void> {
  await writeClaimFile(
    root,
    alias,
    claimRecordName(generation, "claimed"),
    `${canonicalJson({
      schema: "goppi.local_run_claim.v1",
      generation,
      owner: {
        pid_namespace_identity: PROCESS_PID_NAMESPACE_IDENTITY,
        ...owner,
        instance_id: owner.instance_id ?? `ended-${generation}`,
      },
    })}\n`,
  )
}

export async function writeReleaseRecord(
  root: string,
  alias: string,
  generation: number,
  instanceId: string,
): Promise<void> {
  await writeClaimFile(
    root,
    alias,
    claimRecordName(generation, "released"),
    `${canonicalJson({
      schema: "goppi.local_run_claim_release.v1",
      generation,
      owner_instance_id: instanceId,
    })}\n`,
  )
}
