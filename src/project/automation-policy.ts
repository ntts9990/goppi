import { z } from "zod"
import { readProjectFile } from "./artifacts.js"
import { GOPPI_LAYOUT } from "./layout.js"
import { isMissing } from "./private-filesystem.js"

const POLICY_MAX_BYTES = 64 * 1024

export const AutomationPolicySchema = z
  .object({
    schema: z.literal("goppi.policy.v1"),
    scheduler: z.object({ enabled: z.boolean() }).strict().readonly(),
    sandbox: z.object({ container_required_for_automation: z.boolean() }).strict().readonly(),
  })
  .strict()
  .readonly()

export class NativeAutomationPolicyError extends Error {
  constructor(
    readonly code:
      | "NATIVE_POLICY_REQUIRES_CONTAINER"
      | "NATIVE_POLICY_MISSING"
      | "NATIVE_POLICY_INVALID",
  ) {
    super(code)
    this.name = "NativeAutomationPolicyError"
  }
}
export async function assertNativeAutomationAllowed(root: string): Promise<void> {
  let source: string
  try {
    source = await readProjectFile(root, GOPPI_LAYOUT.policy, { maxBytes: POLICY_MAX_BYTES })
  } catch (cause) {
    throw new NativeAutomationPolicyError(
      isMissing(cause) ? "NATIVE_POLICY_MISSING" : "NATIVE_POLICY_INVALID",
    )
  }
  let policy: z.infer<typeof AutomationPolicySchema>
  try {
    policy = AutomationPolicySchema.parse(JSON.parse(source))
  } catch {
    throw new NativeAutomationPolicyError("NATIVE_POLICY_INVALID")
  }
  if (policy.sandbox.container_required_for_automation)
    throw new NativeAutomationPolicyError("NATIVE_POLICY_REQUIRES_CONTAINER")
}
