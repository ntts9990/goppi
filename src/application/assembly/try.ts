import {
  isResolvablePrivateFilePublicationResidue,
  parsePrivateFilePublicationTemporary,
} from "../../project/private-filesystem.js"
import {
  inspectFileNativeLinkage,
  locationDependentNodeRemediation,
  readFailureAdvice,
} from "../../runtime/native-linkage.js"
import { inspectNativeExecutable } from "../../runtime/native-material.js"
import { SUPPORTED_NODE_TEXT } from "../../runtime/node-version.js"

/**
 * The goppi try host boundary for what a killed writer left in its directory, judged by the
 * private writers' own rules. Read-only.
 */

/** The PID a private writer's temporary name records; undefined for a reserved name not theirs. */
export function crashLeftoverWriterPid(name: string): number | undefined {
  return parsePrivateFilePublicationTemporary(name)?.pid
}

/** Whether the private writers resolve that temporary themselves, so a rerun need not stop on it. */
export function isSelfResolvingCrashLeftover(path: string): Promise<boolean> {
  return isResolvablePrivateFilePublicationResidue(path)
}

/**
 * Why native execution cannot run this Node.js, which every native goppi process runs as a private
 * copy, or undefined when it can: it loads a library from a path relative to its own location, or
 * reading it failed with an operating-system error (named by its code), so its linkage is unknown.
 * A Node.js that is not Mach-O, or that goppi is not permitted to read, is left to the system.
 */
export async function nativeNodeRefusal(
  executable: string,
): Promise<Readonly<{ failure_code: string; remediation: string }> | undefined> {
  const inspection = await inspectFileNativeLinkage(executable)
  if (inspection.kind === "location_dependent") {
    try {
      await inspectNativeExecutable(executable)
      return undefined
    } catch {
      return {
        failure_code: "NODE_EXECUTABLE_LOCATION_DEPENDENT",
        remediation: locationDependentNodeRemediation(executable, inspection.library),
      }
    }
  }
  if (inspection.kind === "unchecked" && inspection.reason === "not_mach_o") {
    try {
      await inspectNativeExecutable(executable)
    } catch (cause) {
      if (
        cause instanceof Error &&
        "code" in cause &&
        cause.code === "EXECUTABLE_LOCATION_DEPENDENT"
      )
        return {
          failure_code: "NODE_EXECUTABLE_LOCATION_DEPENDENT",
          remediation: `Goppi cannot pin a library used by this Node.js (${executable}). Use a supported ${SUPPORTED_NODE_TEXT} binary with available libraries.`,
        }
    }
  }
  if (inspection.kind === "unchecked" && inspection.reason === "read_failed") {
    return {
      failure_code: inspection.code,
      remediation: `goppi try could not read the Node.js executable that runs it (${executable}) to check which libraries it loads: ${inspection.code}; ${readFailureAdvice(inspection.code)}, or run goppi with a self-contained ${SUPPORTED_NODE_TEXT} binary from nodejs.org, nvm or fnm.`,
    }
  }
  return undefined
}
