// Keeps the capture machine's name out of the recorded activity owner.
import { createRequire, syncBuiltinESMExports } from "node:module"

const os = createRequire(import.meta.url)("node:os")
os.hostname = () => "fixture-host"
syncBuiltinESMExports()
await import("./capture-paired-baseline.ts")
