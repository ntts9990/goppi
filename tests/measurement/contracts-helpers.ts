import { expect } from "vitest"

import { MeasurementContractError } from "../../src/measurement/errors.js"

export function expectMeasurementBoundaryCode(action: () => unknown, code: string): void {
  try {
    action()
  } catch (error) {
    if (!(error instanceof MeasurementContractError)) {
      throw error
    }
    expect(error.code).toBe(code)
    return
  }
  throw new Error("expected measurement boundary to be rejected")
}
