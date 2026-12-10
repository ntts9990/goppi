import { expect } from "vitest"

import type { BindingFailureCode } from "../../src/binding/types.js"
import { VerifierBindingError } from "../../src/binding/types.js"

export function expectBindingFailure(
  invoke: () => unknown,
  expectedCode: BindingFailureCode,
  expectedHasCause: boolean,
): VerifierBindingError {
  const error = captureBindingError(invoke)
  expect(error).toBeInstanceOf(VerifierBindingError)
  expect(error.code).toBe(expectedCode)
  switch (expectedHasCause) {
    case true:
      expect(error.cause).toBeDefined()
      break
    case false:
      expect(error.cause).toBeUndefined()
      break
  }
  return error
}

export function captureBindingError(invoke: () => unknown): VerifierBindingError {
  try {
    invoke()
  } catch (error) {
    if (error instanceof VerifierBindingError) {
      return error
    }
    throw error
  }
  throw new Error("expected verifier binding to fail")
}
