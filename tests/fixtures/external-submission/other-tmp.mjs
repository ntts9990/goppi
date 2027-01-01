// Loaded with `node --import` before an example. The real path of /tmp is then the `tmp` of the URL, as
// if /tmp were a link to it. A test cannot make a directory next to the /tmp of the computer.
import fs from "node:fs"
import { syncBuiltinESMExports } from "node:module"

const tmp = new URL(import.meta.url).searchParams.get("tmp")
const { realpathSync } = fs
fs.realpathSync = (path, ...rest) => (path === "/tmp" ? tmp : realpathSync(path, ...rest))
syncBuiltinESMExports()
