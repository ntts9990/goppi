import { join } from "node:path"

import { ensurePrivateProjectDirectory } from "../../../src/project/artifacts.js"
import {
  atomicReplaceCanonicalJson,
  publishPrivateFileNoReplace,
} from "../../../src/project/private-filesystem.js"

const BOUNDARIES = ["linked", "written", "beside", "renaming"]
const root = process.argv[2]
const boundary = process.argv[3] ?? "linked"
if (root === undefined) throw new Error("project root required")
if (!BOUNDARIES.includes(boundary)) throw new Error("unknown boundary")
const hold = async (state: string) => {
  process.on("message", () => {})
  process.send?.({ state })
  await new Promise<void>(() => {})
}
await ensurePrivateProjectDirectory(root, ".goppi/objects")
if (boundary === "renaming") {
  const target = join(root, ".goppi/objects/alias.json")
  await atomicReplaceCanonicalJson({ target, value: { version: 1 } })
  await atomicReplaceCanonicalJson({
    target,
    value: { version: 2 },
    beforeRename: () => hold("renaming"),
  })
} else {
  const publish = (held: boolean) =>
    publishPrivateFileNoReplace({
      target: join(root, ".goppi/objects/killed.diff"),
      artifact: "killed.diff",
      content: "retained exact bytes\n",
      observerRetainedHandle: async ({ phase }) => {
        if (held && boundary !== "linked" && phase === "before_link") await hold(boundary)
      },
      afterTargetLink: async () => {
        if (held && boundary === "linked") await hold("linked")
      },
    })
  // Beside an existing target the link meets EEXIST; a kill before it leaves what one after it does.
  if (boundary === "beside") await publish(false)
  await publish(true)
}
