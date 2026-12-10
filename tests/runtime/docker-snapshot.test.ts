import { execFile, execFileSync } from "node:child_process"
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { promisify } from "node:util"

import { expect, it } from "vitest"

const execFileAsync = promisify(execFile)
const dockerSnapshotUrl = pathToFileURL(
  join(import.meta.dirname, "../../src/runtime/docker-snapshot.ts"),
).href

it.skipIf(process.platform === "win32")(
  "rejects a Docker snapshot leaf exchanged for a FIFO without waiting for a writer",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-docker-snapshot-fifo-"))
    try {
      const goppi = join(root, ".goppi")
      const workspaces = join(goppi, "workspaces")
      const run = join(workspaces, "fifo-probe")
      const source = join(run, "baseline")
      for (const directory of [goppi, workspaces, run]) {
        await mkdir(directory, { mode: 0o700 })
        await chmod(directory, 0o700)
      }
      await mkdir(source, { mode: 0o755 })
      await chmod(source, 0o755)
      execFileSync("mkfifo", ["-m", "444", join(source, "system-prompt.md")])
      const script = `
        import { Dirent } from "node:fs";
        import { validateDockerHarnessSnapshot } from ${JSON.stringify(dockerSnapshotUrl)};

        const originalIsFile = Dirent.prototype.isFile;
        Dirent.prototype.isFile = function () {
          return this.name === "system-prompt.md" || originalIsFile.call(this);
        };
        try {
          await validateDockerHarnessSnapshot(process.argv[1], {
            source_leaf_relative: ".goppi/workspaces/fifo-probe/baseline",
            source_digest: "sha256:${"0".repeat(64)}",
            target: "/goppi/harness",
            mode: "readonly",
          });
          process.stdout.write(JSON.stringify({ status: "accepted" }));
        } catch (error) {
          process.stdout.write(JSON.stringify({ status: "rejected", message: error?.message }));
        }
      `

      const { stdout } = await execFileAsync(
        process.execPath,
        ["--import", "tsx", "--input-type=module", "--eval", script, root],
        { timeout: 2000, killSignal: "SIGKILL" },
      )
      expect(JSON.parse(stdout)).toEqual({
        status: "rejected",
        message: "DOCKER_SNAPSHOT_FILE_INVALID",
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
)
