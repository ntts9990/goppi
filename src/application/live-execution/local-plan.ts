import { z } from "zod"
import { assertNotRemovedGoppiDocumentWithPolicy } from "../../measurement/document-version.js"
import type { ReadProjectFileOptions } from "../../project/artifacts.js"
import type { ArmSchedule } from "./arm-schedule.js"
import {
  type LocalNativeCyclePlan,
  LocalNativeCyclePlanSchema,
  loadLocalNativeCyclePlan,
} from "./native-plan.js"
import {
  type LocalDockerCyclePlan,
  LocalDockerCyclePlanSchema,
  loadLocalDockerCyclePlan,
  requiresHoldoutExposureReceipt,
} from "./plan.js"
export type LocalCyclePlan = LocalDockerCyclePlan | LocalNativeCyclePlan
const LocalCyclePlanSchema = z.union([LocalDockerCyclePlanSchema, LocalNativeCyclePlanSchema])
export function parseLocalCyclePlan(input: unknown): LocalCyclePlan {
  assertNotRemovedGoppiDocumentWithPolicy(input)
  return LocalCyclePlanSchema.parse(input)
}
/** Backend is persisted in the authenticated reservation; a missing native plan never falls back. */
export function loadLocalCyclePlan(
  root: string,
  digest: string,
  backend: "native" | "docker",
  options: ReadProjectFileOptions = {},
): Promise<LocalCyclePlan> {
  switch (backend) {
    case "native":
      return loadLocalNativeCyclePlan(root, digest, options)
    case "docker":
      return loadLocalDockerCyclePlan(root, digest, options)
    default:
      return assertNever(backend)
  }
}
/** Every native plan version declares its backend; no Docker plan has the field. */
export function isLocalNativeCyclePlan(plan: LocalCyclePlan): plan is LocalNativeCyclePlan {
  return "backend" in plan
}
export function localPlanRequiresHoldoutReceipt(plan: LocalCyclePlan): boolean {
  return isLocalNativeCyclePlan(plan)
    ? plan.holdout_exposure !== undefined
    : requiresHoldoutExposureReceipt(plan)
}
/** The sealed arm schedule of a plan. Every supported plan version seals one. */
export function localPlanArmSchedule(plan: LocalCyclePlan): ArmSchedule {
  return plan.arm_schedule
}
function assertNever(value: never): never {
  throw new TypeError(`Unexpected local plan: ${JSON.stringify(value)}`)
}
