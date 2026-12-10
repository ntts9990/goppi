// Scans bounded escape-only sources in a fresh process and reports time and added resident memory.
// Synthetic values only.
import { scanForCredentialLeak } from "../../src/security/credential-leak-scan.js"

const [unit = "%41", mebibytes = "32", countText = "1"] = process.argv.slice(2)
const size = Number(mebibytes) * 1024 * 1024
const sourceCount = Number(countText)
const one = Buffer.from(unit, "latin1")
const sources = Array.from({ length: sourceCount }, () => {
  const source = Buffer.allocUnsafe(size)
  for (let at = 0; at < size; at += one.length)
    one.copy(source, at, 0, Math.min(one.length, size - at))
  return source
})
const before = process.resourceUsage().maxRSS
const started = performance.now()
const syntheticCredential = [
  "4f0c2a9e",
  "7b6d5c3a",
  "1e8f9b0d",
  "2c4a6e8f",
  ".GoPpIcA",
  "nArYkEy1",
  "6x",
].join("")
const hit = scanForCredentialLeak([syntheticCredential], sources).status === "credential_detected"
const elapsed_ms = performance.now() - started
const after = process.resourceUsage().maxRSS
process.stdout.write(
  `${JSON.stringify({ hit, added_bytes: (after - before) * 1024, size: size * sourceCount, elapsed_ms })}\n`,
)
