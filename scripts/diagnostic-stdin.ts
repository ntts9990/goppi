const MAXIMUM_INPUT_BYTES = 65_536

export async function runDiagnosticFromStdin(
  diagnose: (input: unknown) => object,
  errorMessage: string,
): Promise<void> {
  try {
    const chunks: Buffer[] = []
    let bytes = 0
    for await (const chunk of process.stdin) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      bytes += buffer.length
      if (bytes > MAXIMUM_INPUT_BYTES) throw new Error("Input limit exceeded")
      chunks.push(buffer)
    }
    const input: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"))
    const result = diagnose(input)
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  } catch {
    process.stderr.write(`${errorMessage}\n`)
    process.exitCode = 1
  }
}
