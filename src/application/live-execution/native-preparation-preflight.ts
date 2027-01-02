import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { readNativeExecutable } from "../../runtime/native-material.js"
import { readClaudeAccountExecutable } from "./native-claude-account.js"
import {
  type NativePiBaseIdentity,
  type NativePiRuntimePaths,
  verifyNativePiBaseIdentityForProfile,
} from "./native-pi-identity.js"
import type { LocalNativeCyclePlan } from "./native-plan.js"
import {
  isLegacyPiRunnerProfile,
  LegacyPiRuntimeUnavailableError,
  PI_1_8_0_PROFILE_DESCRIPTOR,
} from "./pi-profile-descriptor.js"

type PlanExecutables = Pick<LocalNativeCyclePlan, "runner" | "verifier">

export async function validateExecutables(plan: PlanExecutables): Promise<void> {
  const claude = plan.runner.profile === "claude_code_2_1_341_native" ? plan.runner : undefined
  if (claude !== undefined) await readClaudeAccountExecutable(claude)
  const identities = new Map(
    [...(claude === undefined ? [plan.runner.executable] : []), plan.verifier.executable].map(
      (executable) => [canonicalJson(executable), executable],
    ),
  )
  for (const executable of identities.values()) await readNativeExecutable({ executable })
}

export async function verifyPiRuntime(
  plan: Pick<PlanExecutables, "runner">,
  paths?: NativePiRuntimePaths,
): Promise<NativePiBaseIdentity | undefined> {
  if (isLegacyPiRunnerProfile(plan.runner.profile)) throw new LegacyPiRuntimeUnavailableError()
  return plan.runner.profile === PI_1_8_0_PROFILE_DESCRIPTOR.runnerProfile
    ? verifyNativePiBaseIdentityForProfile(
        PI_1_8_0_PROFILE_DESCRIPTOR,
        plan.runner.profile_identity_digest,
        paths,
      )
    : undefined
}
