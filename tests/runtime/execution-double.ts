import type { ProcessRequest, ProcessResult } from "../../src/runtime/process-executor.js"
import { normalizeProcessReceipt } from "../../src/runtime/receipt.js"
import type { TrustedExecutionPort } from "../../src/runtime/secure-executor.js"

type GuardedProcessRequest = Omit<ProcessRequest, "cwd">

export function createProcessExecutionDouble(
  handler: (request: GuardedProcessRequest) => ProcessResult | Promise<ProcessResult>,
): TrustedExecutionPort {
  return async (request) => {
    const process = await handler(request)
    return {
      kind: "executed",
      process,
      receipt: normalizeProcessReceipt({
        executable: request.executable,
        argv: request.argv,
        environmentNames: request.environmentAllowlist,
        result: process,
      }),
    }
  }
}
