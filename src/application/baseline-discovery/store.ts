import type { ZodType } from "zod"

import type { ReadProjectByteBudget } from "../../project/artifacts.js"
import { claimAuthenticatedArtifact } from "../../project/authenticated-artifacts.js"
import { readAuthenticatedArtifact, writeAuthenticatedArtifact } from "./authenticated-artifacts.js"
import {
  AnyBaselineDiscoveryResultSchema,
  type BaselineDiscoveryPlan,
  BaselineDiscoveryPlanSchema,
  type BaselineDiscoveryPreparation,
  BaselineDiscoveryPreparationSchema,
  type BaselineDiscoveryResult,
  type BaselineGrantConsumption,
  BaselineGrantConsumptionSchema,
  verifyBaselineGrantConsumption,
  verifyBaselinePlan,
  verifyBaselinePreparation,
  verifyBaselineResult,
} from "./contracts.js"

const MAX_CONTROL_BYTES = 16 * 1024 * 1024

export function createBaselineDiscoveryStore(input: {
  projectRoot: string
  alias: string
  key: Uint8Array
  budget: ReadProjectByteBudget
}) {
  const root = `.goppi/baseline-discoveries/${input.alias}`
  const read = <T>(
    path: string,
    schema: ZodType<T>,
    verify: (value: unknown, key: Uint8Array) => T,
  ) =>
    readAuthenticatedArtifact(input.projectRoot, path, schema, verify, input.key, {
      maxBytes: MAX_CONTROL_BYTES,
      budget: input.budget,
    })
  const write = <T>(
    path: string,
    schema: ZodType<T>,
    verify: (value: unknown, key: Uint8Array) => T,
    value: T,
  ) =>
    writeAuthenticatedArtifact(
      input.projectRoot,
      path,
      schema,
      verify,
      input.key,
      MAX_CONTROL_BYTES,
      value,
      input.budget,
    )
  return Object.freeze({
    paths: Object.freeze({
      root,
      plan: `${root}/plan.json`,
      preparation: `${root}/preparation.json`,
      consumption: `${root}/grant-consumption.json`,
      result: `${root}/result.json`,
    }),
    readPlan: (): Promise<BaselineDiscoveryPlan | undefined> =>
      read(`${root}/plan.json`, BaselineDiscoveryPlanSchema, verifyBaselinePlan),
    writePlan: (value: BaselineDiscoveryPlan) =>
      write(`${root}/plan.json`, BaselineDiscoveryPlanSchema, verifyBaselinePlan, value),
    readPreparation: (): Promise<BaselineDiscoveryPreparation | undefined> =>
      read(
        `${root}/preparation.json`,
        BaselineDiscoveryPreparationSchema,
        verifyBaselinePreparation,
      ),
    writePreparation: (value: BaselineDiscoveryPreparation) =>
      write(
        `${root}/preparation.json`,
        BaselineDiscoveryPreparationSchema,
        verifyBaselinePreparation,
        value,
      ),
    readConsumption: (): Promise<BaselineGrantConsumption | undefined> =>
      read(
        `${root}/grant-consumption.json`,
        BaselineGrantConsumptionSchema,
        verifyBaselineGrantConsumption,
      ),
    writeConsumption: (value: BaselineGrantConsumption) =>
      write(
        `${root}/grant-consumption.json`,
        BaselineGrantConsumptionSchema,
        verifyBaselineGrantConsumption,
        value,
      ),
    claimConsumption: async (value: BaselineGrantConsumption): Promise<"claimed" | "existing"> => {
      const path = `${root}/grant-consumption.json`
      const state = await claimAuthenticatedArtifact(
        input.projectRoot,
        path,
        verifyBaselineGrantConsumption,
        input.key,
        value,
      )
      if (state === "claimed") return "claimed"
      const existing = await read(
        path,
        BaselineGrantConsumptionSchema,
        verifyBaselineGrantConsumption,
      )
      if (existing === undefined || existing.alias !== value.alias)
        throw new Error("BASELINE_DISCOVERY_IDENTITY_CONFLICT")
      return "existing"
    },
    readResult: (): Promise<BaselineDiscoveryResult | undefined> =>
      read(`${root}/result.json`, AnyBaselineDiscoveryResultSchema, verifyBaselineResult),
    writeResult: (value: BaselineDiscoveryResult) =>
      write(`${root}/result.json`, AnyBaselineDiscoveryResultSchema, verifyBaselineResult, value),
  })
}
