import { z } from "zod"
import type { ReadProjectFileOptions } from "../../project/artifacts.js"
import {
  type LocalNativeCyclePlan,
  LocalNativeCyclePlanSchema,
  loadLocalNativeCyclePlan,
} from "./native-plan.js"
import {
  type LocalDockerCyclePlan,
  LocalDockerCyclePlanSchema,
  loadLocalDockerCyclePlan,
} from "./plan.js"
export type LocalCyclePlan = LocalDockerCyclePlan | LocalNativeCyclePlan
const LocalCyclePlanSchema = z.union([LocalDockerCyclePlanSchema, LocalNativeCyclePlanSchema])
export function parseLocalCyclePlan(input: unknown): LocalCyclePlan {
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
export function localPlanRequiresHoldoutReceipt(plan: LocalCyclePlan): boolean {
  return plan.schema === "goppi.local_native_cycle_plan.v1"
    ? plan.holdout_exposure !== undefined
    : plan.schema === "goppi.local_docker_cycle_plan.v4"
}
function assertNever(value: never): never {
  throw new TypeError(`Unexpected local plan: ${JSON.stringify(value)}`)
}
