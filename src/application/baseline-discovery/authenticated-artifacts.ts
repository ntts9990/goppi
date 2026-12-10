import {
  readAuthenticatedArtifact as readProjectAuthenticatedArtifact,
  writeAuthenticatedArtifact as writeProjectAuthenticatedArtifact,
} from "../../project/authenticated-artifacts.js"
import { ProjectError } from "../../project/errors.js"
import { LocalAaError } from "../local-aa/errors.js"
import { BaselineDiscoveryError } from "./errors.js"

export async function readAuthenticatedArtifact<T>(
  ...args: Parameters<typeof readProjectAuthenticatedArtifact<T>>
): Promise<T | undefined> {
  try {
    return await readProjectAuthenticatedArtifact(...args)
  } catch (cause) {
    throw baselineArtifactFailure(cause)
  }
}

export async function writeAuthenticatedArtifact<T>(
  ...args: Parameters<typeof writeProjectAuthenticatedArtifact<T>>
): Promise<void> {
  try {
    await writeProjectAuthenticatedArtifact(...args)
  } catch (cause) {
    throw baselineArtifactFailure(cause)
  }
}

function baselineArtifactFailure(cause: unknown): unknown {
  if (cause instanceof ProjectError) {
    switch (cause.code) {
      case "AUTHENTICATED_ARTIFACT_INVALID":
        return new BaselineDiscoveryError("BASELINE_DISCOVERY_ARTIFACT_INVALID", { cause })
      case "INTEGRITY_KEY_INVALID":
        return new BaselineDiscoveryError("BASELINE_DISCOVERY_INPUT_INVALID", { cause })
      case "IMMUTABLE_CONFLICT":
        return new BaselineDiscoveryError("BASELINE_DISCOVERY_IDENTITY_CONFLICT", { cause })
    }
  }
  // Existing native contract verifiers still own their A/A authentication errors.
  if (cause instanceof LocalAaError) {
    if (cause.code === "LOCAL_AA_ARTIFACT_INVALID")
      return new BaselineDiscoveryError("BASELINE_DISCOVERY_ARTIFACT_INVALID", { cause })
    if (cause.code === "LOCAL_AA_INPUT_INVALID")
      return new BaselineDiscoveryError("BASELINE_DISCOVERY_INPUT_INVALID", { cause })
  }
  return cause
}
