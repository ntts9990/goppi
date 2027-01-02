import { canonicalJson } from "../content-addressing/canonical-json.js"
import { isRecord } from "./docker-container-ops.js"

// What a full `docker container inspect` must show for a container Goppi locked down, as pure
// predicates with one meaning for every owner that checks a container before it starts it. An
// owner compares the rest of the configuration (user, command, mounts, network) itself.

/** The one inspected container, by its ID and image ID, or null for any other answer. */
export function singleInspection(
  inspection: unknown,
  containerId: string,
  imageId: string,
): Readonly<{
  config: Record<string, unknown>
  host: Record<string, unknown>
  mounts: readonly unknown[]
  networks: Record<string, unknown>
}> | null {
  if (!Array.isArray(inspection) || inspection.length !== 1 || !isRecord(inspection[0])) return null
  const value = inspection[0]
  const config = value["Config"]
  const host = value["HostConfig"]
  const mounts = value["Mounts"]
  const settings = value["NetworkSettings"]
  const networks = isRecord(settings) ? settings["Networks"] : undefined
  if (
    value["Id"] !== containerId ||
    value["Image"] !== imageId ||
    !isRecord(config) ||
    !isRecord(host) ||
    !Array.isArray(mounts) ||
    !isRecord(networks)
  )
    return null
  return { config, host, mounts, networks }
}

/** A read-only root, no privilege, the exact memory, CPU and pid limits, and no capability. */
export function commonHostPolicy(
  host: Record<string, unknown>,
  limits: Readonly<{ memory_bytes: number; cpu_count: number; pids: number }>,
): boolean {
  return (
    host["ReadonlyRootfs"] === true &&
    host["Privileged"] === false &&
    host["Memory"] === limits.memory_bytes &&
    host["NanoCpus"] === limits.cpu_count * 1_000_000_000 &&
    host["PidsLimit"] === limits.pids &&
    Array.isArray(host["CapDrop"]) &&
    host["CapDrop"].includes("ALL") &&
    Array.isArray(host["SecurityOpt"]) &&
    host["SecurityOpt"].some(
      (option: unknown) => typeof option === "string" && option.startsWith("no-new-privileges"),
    )
  )
}

/** One runtime mount of a named volume at a target, writable or read-only as expected. */
export function volumeMount(
  value: unknown,
  name: string,
  target: string,
  writable: boolean,
): boolean {
  return (
    isRecord(value) &&
    value["Type"] === "volume" &&
    value["Name"] === name &&
    value["Destination"] === target &&
    value["RW"] === writable
  )
}

export function sameJson(actual: unknown, expected: unknown): boolean {
  try {
    return canonicalJson(actual) === canonicalJson(expected)
  } catch {
    return false
  }
}

/** Full `docker container inspect` output omits empty HostConfig maps and lists. */
export function absentOrEmpty(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    (Array.isArray(value) && value.length === 0) ||
    (isRecord(value) && Object.keys(value).length === 0)
  )
}
