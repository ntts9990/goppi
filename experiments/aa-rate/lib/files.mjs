import { readFileSync } from "node:fs"

/** A fault in the command line or in a file that the command cannot read. Exit code 2. */
export class InputError extends Error {}

export function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"))
  } catch (cause) {
    throw new InputError(`${path} is not a readable JSON file: ${cause.message}`)
  }
}

/**
 * Reads `--name value` pairs. Returns undefined unless each of `names` is there one time. A name
 * of `optional` can be there one time.
 */
export function namedOptions(args, names, optional = []) {
  const values = {}
  for (let index = 0; index < args.length; index += 2) {
    const name = args[index]
    if (
      !(names.includes(name) || optional.includes(name)) ||
      args[index + 1] === undefined ||
      values[name] !== undefined
    )
      return undefined
    values[name] = args[index + 1]
  }
  return names.every((name) => values[name] !== undefined) ? values : undefined
}

/** Runs a command body. Exit code 1: findings. 2: an InputError. */
export async function main(body) {
  try {
    process.exitCode = (await body()) ?? 0
  } catch (cause) {
    if (!(cause instanceof InputError)) throw cause
    process.stderr.write(`${cause.message}\n`)
    process.exitCode = 2
  }
}

export function findings(errors) {
  const count = errors.length === 1 ? "1 finding" : `${errors.length} findings`
  process.stdout.write(`not valid: ${count}\n${errors.join("\n")}\n`)
  return 1
}
