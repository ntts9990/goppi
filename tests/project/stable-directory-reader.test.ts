import { execFile } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { promisify } from "node:util"

import { describe, expect, it } from "vitest"

import { readStableDirectory } from "../../src/project/stable-directory-reader.js"

const execFileAsync = promisify(execFile)
const readerUrl = pathToFileURL(
  join(import.meta.dirname, "../../src/project/stable-directory-reader.ts"),
).href

describe("stable directory reader", () => {
  it("rechecks its original snapshot after another closure has been read", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-stable-final-check-"))
    try {
      const path = join(root, "data.json")
      await writeFile(path, "{}\n", { mode: 0o600 })
      const snapshot = await readStableDirectory({
        root,
        files: [{ name: "data.json", maxBytes: 1024 }],
        maxBytes: 1024,
        maxReadMs: 1000,
      })
      await snapshot.assertUnchanged()
      await writeFile(path, '{"changed":true}\n')
      await expect(snapshot.assertUnchanged()).rejects.toMatchObject({ code: "INPUT_INVALID" })
      await rm(path)
      await expect(snapshot.assertUnchanged()).rejects.toMatchObject({ code: "INPUT_INVALID" })
      expect(snapshot.bytes["data.json"].toString()).toBe("{}\n")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  it.skipIf(process.platform === "win32")(
    "rejects a regular leaf exchanged for a FIFO without waiting for a writer",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "goppi-stable-reader-fifo-"))
      const firstName = "rows.jsonl"
      const name = "manifest.json"
      await writeFile(join(root, firstName), "{}\n", { mode: 0o600 })
      await writeFile(join(root, name), "{}\n", { mode: 0o600 })

      const script = `
        import { execFileSync } from "node:child_process";
        import { rm } from "node:fs/promises";
        import { join } from "node:path";
        import { readStableDirectory } from ${JSON.stringify(readerUrl)};

        const root = process.argv[1];
        const firstName = "rows.jsonl";
        const name = "manifest.json";
        try {
          await readStableDirectory(
            {
              root,
              files: [
                { name: firstName, maxBytes: 1024 },
                { name, maxBytes: 1024 },
              ],
              maxBytes: 2048,
              maxReadMs: 1000,
            },
            {
              async afterRead(readName) {
                if (readName === firstName) {
                  const path = join(root, name);
                  await rm(path);
                  execFileSync("mkfifo", ["-m", "600", path]);
                }
              },
            },
          );
          process.stdout.write(JSON.stringify({ status: "accepted" }));
        } catch (error) {
          process.stdout.write(JSON.stringify({ status: "rejected", code: error?.code }));
        }
      `

      try {
        const { stdout } = await execFileAsync(
          process.execPath,
          ["--import", "tsx", "--input-type=module", "--eval", script, root],
          { timeout: 2000, killSignal: "SIGKILL" },
        )
        expect(JSON.parse(stdout)).toEqual({ status: "rejected", code: "INPUT_INVALID" })
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
  )
})
