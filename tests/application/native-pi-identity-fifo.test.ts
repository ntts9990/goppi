import { execFile, execFileSync } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { expect, it } from "vitest"

it.skipIf(process.platform === "win32")(
  "rejects a FIFO in the installed Pi launcher path without waiting for a writer",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-pi-identity-fifo-"))
    const launcher = join(root, "launcher.mjs")
    const moduleUrl = pathToFileURL(
      join(import.meta.dirname, "../../src/application/live-execution/native-pi-identity.ts"),
    ).href
    try {
      execFileSync("mkfifo", ["-m", "600", launcher])
      const descriptorUrl = pathToFileURL(
        join(import.meta.dirname, "../../src/application/live-execution/pi-profile-descriptor.ts"),
      ).href
      const code = `import {readNativePiBaseIdentityForProfile} from ${JSON.stringify(moduleUrl)};import {PI_1_3_0_PROFILE_DESCRIPTOR} from ${JSON.stringify(descriptorUrl)};try{await readNativePiBaseIdentityForProfile(PI_1_3_0_PROFILE_DESCRIPTOR,{launcherPath:${JSON.stringify(launcher)}});process.stdout.write("accepted")}catch(error){process.stdout.write(error.message??"rejected")}`
      const { stdout } = await promisify(execFile)(
        process.execPath,
        ["--import", "tsx", "--input-type=module", "-e", code],
        { timeout: 5000, killSignal: "SIGKILL" },
      )
      expect(stdout).toBe("NATIVE_PI_RUNTIME_FILE_INVALID")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
  10_000,
)
