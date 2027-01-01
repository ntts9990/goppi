import { executeLocalAaCommand } from "../src/application/local-aa/command.js"
import { LocalAaError } from "../src/application/local-aa/errors.js"
import { serializeLocalAaPairSummary } from "../src/application/local-aa/index.js"
import { DocumentVersionError } from "../src/measurement/document-version.js"

const controller = new AbortController()
const interrupt = () => {
  process.exitCode = 130
  controller.abort()
}
const terminate = () => {
  process.exitCode = 143
  controller.abort()
}
process.on("SIGINT", interrupt)
process.on("SIGTERM", terminate)
try {
  const result = await executeLocalAaCommand({
    projectRoot: process.cwd(),
    args: process.argv.slice(2),
    signal: controller.signal,
  })
  process.stdout.write(serializeLocalAaPairSummary(result))
} catch (cause) {
  // The repository wrapper retains its original sanitized input diagnostic.
  const line =
    cause instanceof DocumentVersionError
      ? `${cause.code}: ${cause.message}`
      : cause instanceof LocalAaError
        ? cause.code
        : "LOCAL_AA_INPUT_OR_EXECUTION_FAILED"
  process.stderr.write(`${line}\n`)
  process.exitCode ??= 1
} finally {
  process.removeListener("SIGINT", interrupt)
  process.removeListener("SIGTERM", terminate)
}
