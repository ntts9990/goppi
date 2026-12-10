import { execFileSync } from "node:child_process"
import { unlink } from "node:fs/promises"
import { join } from "node:path"
import {
  ensurePrivateProjectJsonTemplate,
  readProjectFile,
} from "../../../src/project/artifacts.js"
import {
  publishPrivateFileNoReplace,
  verifyPrivateRegularFile,
} from "../../../src/project/private-filesystem.js"

const [root, operation] = process.argv.slice(2)
if (root === undefined) throw new Error("fixture root required")
process.send?.({ kind: "ready" })
try {
  const target = join(root, ".goppi/objects/input.json")
  const replaceWithFifo = async () => {
    await unlink(target)
    execFileSync("mkfifo", ["-m", "600", target])
  }
  if (operation === "read") await readProjectFile(root, ".goppi/objects/input.json")
  else if (operation === "validate") await verifyPrivateRegularFile(target, "input.json")
  else if (operation === "template")
    await ensurePrivateProjectJsonTemplate(root, ".goppi/objects/input.json", { value: 1 })
  else if (operation === "publish-swap")
    await publishPrivateFileNoReplace({
      target,
      artifact: "input.json",
      content: '{"value":1}\n',
      observerRetainedHandle: async ({ phase }) => {
        if (phase === "after_unlink") await replaceWithFifo()
      },
    })
  else throw new Error("unknown fixture operation")
  process.send?.({ kind: "result", status: "accepted" })
} catch (error) {
  process.send?.({
    kind: "result",
    status: "rejected",
    code: error instanceof Error && "code" in error ? error.code : "UNKNOWN",
  })
}
process.disconnect?.()
