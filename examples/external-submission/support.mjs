// Small parts that the other files share.
import { spawnSync } from "node:child_process"

const OUTPUT_MAX_BYTES = 64 * 1024 * 1024
const STARTS_MAX = 10

/** A reason to stop that the user can act on. The example prints its message without a stack. */
export class ExampleError extends Error {}

/**
 * The text without characters that can change the terminal or hide other text. Each one becomes its
 * escape, for example `\u001b`. The joiners U+200C and U+200D stay, because usual words and emoji have
 * them.
 */
export const showText = (text) =>
  text
    .replaceAll("\r\n", "\n")
    .replace(/[^\P{C}\n\t\u200c\u200d]|[\p{Zl}\p{Zp}]/gu, (character) => {
      const code = character.codePointAt(0).toString(16)
      return code.length > 4 ? `\\u{${code}}` : `\\u${code.padStart(4, "0")}`
    })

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
