import { describe, expect, it } from "vitest"

import {
  NativeAuthoringRunnerSchema,
  NativeRunnerSchema,
} from "../../src/application/live-execution/native-plan-profiles.js"
import {
  LocalDockerAuthoringRunnerSchema,
  LocalDockerRunnerSchema,
} from "../../src/application/live-execution/plan.js"
import { PairedRunRunnerProfileSchema } from "../../src/application/paired-run-exchange.js"
import { ExternalRunSpecSchema } from "../../src/contracts/external-run.js"

const external = {
  profile: "external_declared_v1",
  runner_name: "synthetic-inspector",
  model_route: "none",
  human_in_loop: "none",
  identity_assurance: "declared",
}

describe("the external runner declaration", () => {
  it("is a valid declaration that no executable plan accepts", () => {
    expect(ExternalRunSpecSchema.shape.runner.safeParse(external).success).toBe(true)
    for (const schema of [
      LocalDockerRunnerSchema,
      LocalDockerAuthoringRunnerSchema,
      NativeRunnerSchema,
      NativeAuthoringRunnerSchema,
    ])
      expect(schema.safeParse(external).success).toBe(false)
  })

  it("is no runner profile of the native paired exchange", () => {
    expect(PairedRunRunnerProfileSchema.options).not.toContain(external.profile)
  })
})
