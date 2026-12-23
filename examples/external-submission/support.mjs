// Small parts that the other files share.
import { spawnSync } from "node:child_process"

const OUTPUT_MAX_BYTES = 64 * 1024 * 1024
const STARTS_MAX = 10

/** A reason to stop that the user can act on. The example prints its message without a stack. */
export class ExampleError extends Error {}

/** The variables with these names that are set. The others, for example a key, stay out. */
export const pickEnvironment = (names) =>
  Object.fromEntries(
    names.flatMap((name) => (process.env[name] ? [[name, process.env[name]]] : [])),
  )

/**
 * Runs one command to its end. Without `mayFail`, a failure stops the example.
 *
 * The command gets its own process group, so Ctrl+C in the terminal reaches only the example. The
 * Node.js documentation names `detached` only for `spawn`, but `spawnSync` obeys it too. The tests
 * send Ctrl+C many times to check this.
 *
 * Ctrl+C can still reach the command in the short time before it has its group. The command then
 * ends before its program starts, so it is safe to start it again.
 */
export function execute(command, args, { env, mayFail = false, ...options }) {
  const start = () =>
    spawnSync(command, args, {
      env,
      encoding: "utf8",
      maxBuffer: OUTPUT_MAX_BYTES,
      detached: true,
      ...options,
    })
  let child = start()
  for (let starts = 1; child.signal === "SIGINT" && starts < STARTS_MAX; starts++) child = start()
  if (child.error?.code === "ENOENT") throw new ExampleError(`${command} is not on PATH.`)
  if (child.status !== 0 && !mayFail)
    throw new ExampleError(
      `${command} ${args.slice(0, 2).join(" ")} failed.\n${child.stderr}${child.stdout}`,
    )
  return child
}
