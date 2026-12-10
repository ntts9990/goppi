import { expect } from "vitest"

import { PiTraceAdapterError } from "../../src/adapters/pi-json.js"

type AdapterErrorCode = PiTraceAdapterError["code"]

export function expectAdapterFailure(
  invoke: () => unknown,
  expectedCode: AdapterErrorCode,
): PiTraceAdapterError {
  const error = captureAdapterError(invoke)
  expect(error).toBeInstanceOf(PiTraceAdapterError)
  expect(error.code).toBe(expectedCode)
  expect(error.cause).toBeUndefined()
  return error
}

export function captureAdapterError(invoke: () => unknown): PiTraceAdapterError {
  try {
    invoke()
  } catch (error) {
    if (error instanceof PiTraceAdapterError) {
      return error
    }
    throw error
  }
  throw new Error("expected Pi trace adaptation to fail")
}
