import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import {
  credentialLeakScanCorePath,
  credentialLeakScanSourcePath,
  renderCredentialLeakScanSource,
} from "./credential-leak-scan-source.js"

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url))
const core = readFileSync(join(repositoryRoot, credentialLeakScanCorePath), "utf8")
writeFileSync(
  join(repositoryRoot, credentialLeakScanSourcePath),
  renderCredentialLeakScanSource(core),
)
process.stdout.write(`${credentialLeakScanSourcePath}\n`)
