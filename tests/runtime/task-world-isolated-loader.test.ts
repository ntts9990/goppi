import { createHash } from "node:crypto"

import { describe, expect, it } from "vitest"

import {
  TASK_WORLD_EXERCISE_SCRIPT_TARGET,
  TASK_WORLD_JUDGE_SCRIPT_TARGET,
  taskWorldCalibrationLoaderSource,
  taskWorldIsolatedLoaderSource,
} from "../../src/runtime/task-world-calibration-loader.js"

const workspace = `sha256:${"a".repeat(64)}`
const script = `sha256:${"b".repeat(64)}`

describe("task-world v4 loaders", () => {
  it("keeps the retired profile's loader byte for byte, so its journaled requests still resume", () => {
    // The source the retired profile's requests were journaled with at 28173d3, before IV1.
    const source = taskWorldCalibrationLoaderSource(workspace, script)
    expect(`sha256:${createHash("sha256").update(source).digest("hex")}`).toBe(
      "sha256:c17fe80d3677e78c764070064a10e72848c1c7e31739157f76a2826ca1125703",
    )
  })

  it.each([
    ["exercise", TASK_WORLD_EXERCISE_SCRIPT_TARGET],
    ["judge", TASK_WORLD_JUDGE_SCRIPT_TARGET],
  ] as const)("checks the inputs and imports only the %s script it mounts", (_phase, target) => {
    const source = taskWorldIsolatedLoaderSource({
      workspaceInventoryDigest: workspace,
      scriptSha256: script,
      scriptTarget: target,
      injection: "none",
    })
    // The marker is written with one writeSync, so it is the output's first line whatever the
    // stream mode, and only after both inputs match the request.
    expect(source).toContain(`readFileSync(${JSON.stringify(target)})`)
    expect(source.indexOf("mounted_input_mismatch")).toBeLessThan(source.indexOf("writeSync(1,"))
    expect(source.trimEnd().endsWith(`await import(${JSON.stringify(`file://${target}`)})`)).toBe(
      true,
    )
    // Nothing is injected outside calibration's hostile controls.
    expect(source).not.toContain("registerHooks")
    // An exercise never names where the hidden test is mounted.
    if (target === TASK_WORLD_EXERCISE_SCRIPT_TARGET)
      expect(source).not.toContain(TASK_WORLD_JUDGE_SCRIPT_TARGET)
  })

  it("injects a delay into the first changed file the exercise imports, in a scope of its own", () => {
    const source = taskWorldIsolatedLoaderSource({
      workspaceInventoryDigest: workspace,
      scriptSha256: script,
      scriptTarget: TASK_WORLD_EXERCISE_SCRIPT_TARGET,
      injection: "slow_import",
      delayMs: 10_000,
      paths: ["src/my state.js", "src/state.js"],
    })
    expect(source).toContain("import {registerHooks} from 'node:module'")
    // Only the known-wrong commit's files are targets, as the file URLs Node loads them by.
    expect(source).toContain(
      `const targets=new Set(${JSON.stringify(["src/my state.js", "src/state.js"])}.map((path)=>pathToFileURL('/work/'+path).href))`,
    )
    expect(source).not.toContain("url.startsWith('file:///work/')")
    // A query or a fragment only names another instance of the same file, which is still a target.
    expect(source).toContain(
      "const file=new URL(url);file.search='';file.hash='';if(injected||!targets.has(file.href)",
    )
    // `require(esm)` cannot await, so only an `import` load is delayed.
    expect(source).toContain("includes('import')")
    // The delay runs in a data: module, out of reach of names the original module shadows, and its
    // bytes are appended without decoding the module's own.
    expect(source).toContain(
      encodeURIComponent("await new Promise((resolve)=>setTimeout(resolve,10000))"),
    )
    expect(source).toContain("Buffer.concat([Buffer.from(loaded.source)")
    expect(source).not.toContain("toString(")
  })

  it("injects an exit 0 that runs before the first changed file's body", () => {
    const source = taskWorldIsolatedLoaderSource({
      workspaceInventoryDigest: workspace,
      scriptSha256: script,
      scriptTarget: TASK_WORLD_EXERCISE_SCRIPT_TARGET,
      injection: "exit_at_import",
      paths: ["src/state.js"],
    })
    // A static import is evaluated before the importing module's body, and also under require(esm).
    expect(source).toContain(
      JSON.stringify(`\n;import ${JSON.stringify("data:text/javascript,process.exit(0)")};\n`),
    )
    expect(source).not.toContain("includes('import')")
  })

  it("refuses inputs it cannot bind", () => {
    const input = {
      workspaceInventoryDigest: workspace,
      scriptSha256: script,
      scriptTarget: TASK_WORLD_EXERCISE_SCRIPT_TARGET,
      injection: "none",
    } as const
    expect(() =>
      taskWorldIsolatedLoaderSource({ ...input, workspaceInventoryDigest: "sha256:abc" }),
    ).toThrow("CALIBRATION_LOADER_DIGEST_INVALID")
    expect(() =>
      taskWorldIsolatedLoaderSource({
        ...input,
        scriptTarget: "/goppi/other.mjs" as typeof TASK_WORLD_EXERCISE_SCRIPT_TARGET,
      }),
    ).toThrow("CALIBRATION_LOADER_TARGET_INVALID")
    for (const delayMs of [0, 1.5, Number.NaN])
      expect(() =>
        taskWorldIsolatedLoaderSource({
          ...input,
          injection: "slow_import",
          delayMs,
          paths: ["src/state.js"],
        }),
      ).toThrow("CALIBRATION_LOADER_DELAY_INVALID")
    // A hostile injection names 1 to 32 relative files.
    const files = (count: number) => Array.from({ length: count }, (_, i) => `src/${i}.js`)
    expect(
      taskWorldIsolatedLoaderSource({ ...input, injection: "exit_at_import", paths: files(32) }),
    ).toContain(JSON.stringify(files(32)))
    for (const paths of [[], ["/etc/passwd"], files(33)])
      expect(() =>
        taskWorldIsolatedLoaderSource({ ...input, injection: "exit_at_import", paths }),
      ).toThrow("CALIBRATION_LOADER_PATHS_INVALID")
  })
})
