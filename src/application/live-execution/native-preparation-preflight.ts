import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { readNativeExecutable } from "../../runtime/native-material.js"
import {
  type NativePiBaseIdentity,
  type NativePiRuntimePaths,
  verifyNativePiBaseIdentityForProfile,
} from "./native-pi-identity.js"
import type { LocalNativeCyclePlan } from "./native-plan.js"
import {
  isLegacyPiRunnerProfile,
  LegacyPiRuntimeUnavailableError,
  PI_1_5_0_PROFILE_DESCRIPTOR,
} from "./pi-profile-descriptor.js"

export async function validateExecutables(plan: LocalNativeCyclePlan): Promise<void> {
  const identities = new Map(
    [plan.runner.executable, plan.verifier.executable].map((executable) => [
      canonicalJson(executable),
      executable,
    ]),
  )
  for (const executable of identities.values()) await readNativeExecutable({ executable })
}

export async function verifyPiRuntime(
  plan: LocalNativeCyclePlan,
  paths?: NativePiRuntimePaths,
): Promise<NativePiBaseIdentity | undefined> {
  if (isLegacyPiRunnerProfile(plan.runner.profile)) throw new LegacyPiRuntimeUnavailableError()
  return plan.runner.profile === PI_1_5_0_PROFILE_DESCRIPTOR.runnerProfile
    ? verifyNativePiBaseIdentityForProfile(
        PI_1_5_0_PROFILE_DESCRIPTOR,
        plan.runner.profile_identity_digest,
        paths,
      )
    : undefined
}
