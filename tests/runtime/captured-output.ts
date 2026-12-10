import { type CapturedOutput, CapturedStream } from "../../src/runtime/captured-stream.js"

/** One captured stream of a test process that wrote this text as UTF-8, or these bytes. */
export function capturedStream(value: string | Uint8Array): CapturedStream {
  if (typeof value !== "string") return CapturedStream.of(value)
  // Text that is not well formed has no UTF-8 bytes; a test that means invalid bytes passes them.
  const stream = CapturedStream.ofExactText(value)
  if (stream === null) throw new TypeError("TEST_STREAM_TEXT_NOT_WELL_FORMED")
  return stream
}

/** The captured output of a test process that wrote these streams. */
export function capturedOutput(
  stdout: string | Uint8Array = "",
  stderr: string | Uint8Array = "",
): CapturedOutput {
  return { stdout: capturedStream(stdout), stderr: capturedStream(stderr) }
}

/**
 * A captured output as plain bytes for an assertion. `toEqual` compares own enumerable properties,
 * and a stream keeps its bytes in a private field, so two streams would always look equal.
 */
export function outputBytes(
  output: Readonly<{ stdout: CapturedStream; stderr: CapturedStream }>,
): Readonly<{ stdout: Buffer; stderr: Buffer }> {
  return { stdout: Buffer.from(output.stdout.bytes()), stderr: Buffer.from(output.stderr.bytes()) }
}
