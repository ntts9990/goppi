// Loaded with `node --import` before an example. It divides each wait of 50 to 60 seconds by 30, so a
// test does not wait for the limit of the sandbox check. The examples have no option or variable for
// this. The `log` of the URL gets one line with the true time of each such wait.
import { appendFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import timers from "node:timers/promises"

const log = new URL(import.meta.url).searchParams.get("log")
const wait = timers.setTimeout
timers.setTimeout = (time, ...rest) => {
  if (time < 50_000 || time > 60_000) return wait(time, ...rest)
  appendFileSync(log, `${time}\n`)
  return wait(time / 30, ...rest)
}
syncBuiltinESMExports()
