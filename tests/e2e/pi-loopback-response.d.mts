import type { IncomingMessage, ServerResponse } from "node:http"

export type NativePiTransportMode =
  | "success"
  | "failure"
  | "cancel"
  | "rate_limit"
  | "drop_before_headers"
  | "drop_after_partial"

export declare function respondToPiLoopbackRequest(
  options: Readonly<{
    mode: NativePiTransportMode
    request: IncomingMessage
    response: ServerResponse
    requestNumber: number
    cancel: () => void
  }>,
): void
