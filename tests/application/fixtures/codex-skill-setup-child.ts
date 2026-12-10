import { pathToFileURL } from "node:url"

import { executeCodexSkillSetup } from "../../../src/application/codex-skill-setup.js"

const [projectRoot, assetPath, mode] = process.argv.slice(2)
if (projectRoot === undefined || assetPath === undefined || mode === undefined)
  throw new Error("fixture arguments missing")

async function reportAndPause(kind: "staged" | "linked", path: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("fixture continuation missing")), 10_000)
    process.once("message", (message) => {
      clearTimeout(timeout)
      if (message === "continue") resolve()
      else reject(new Error("unexpected fixture message"))
    })
    process.send?.({ kind, path })
  })
}

try {
  const result = await executeCodexSkillSetup({
    projectRoot,
    assetUrl: pathToFileURL(assetPath),
    action: "install",
    testHooks: {
      async afterStagingPrepared(path) {
        if (mode === "pause-staging") await reportAndPause("staged", path)
        if (mode === "exit-staging") {
          await new Promise<void>((resolve, reject) => {
            if (process.send === undefined) return reject(new Error("fixture IPC unavailable"))
            process.send({ kind: "staged", path }, (error) =>
              error === null ? resolve() : reject(error),
            )
          })
          process.exit(23)
        }
      },
      async afterTargetLinked(path) {
        if (mode === "pause-linked") await reportAndPause("linked", path)
      },
    },
  })
  process.send?.({ kind: "result", outcome: result.outcome }, () => process.disconnect?.())
} catch (cause) {
  const error = cause as Error & { code?: string }
  process.exitCode = 1
  process.send?.({ kind: "error", code: error.code, message: error.message }, () =>
    process.disconnect?.(),
  )
}
