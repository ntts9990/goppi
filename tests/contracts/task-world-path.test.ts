import { describe, expect, it } from "vitest"

import {
  isSupportedTaskWorldPath,
  taskWorldWorkspaceCollisionKey,
} from "../../src/contracts/task-world-path.js"

describe("task-world path admission and workspace collision key", () => {
  it("keeps the versioned admission rule that stored task worlds were checked with", () => {
    // Its `.git` normalization is NFKD, lower case and marks removed: dotless i (U+0131) and
    // mathematical italic dotless i (U+1D6A4) do not fold to `i` there, so stored paths holding
    // them still re-validate.
    for (const path of [".gıt/config", ".g\u{1d6a4}t", "src/a.js", "café", "σς"])
      expect(isSupportedTaskWorldPath(path), path).toBe(true)
    for (const path of [".git", ".GIT/hooks", ".git./x", "a/.GİT", "x/.gít", " lead"])
      expect(isSupportedTaskWorldPath(path), path).toBe(false)
  })

  it("folds more for new host writes than the admission rule does", () => {
    expect(taskWorldWorkspaceCollisionKey(".gıt")).toBe(".git")
    expect(taskWorldWorkspaceCollisionKey(".g\u{1d6a4}t")).toBe(".git")
    for (const [left, right] of [
      ["σ", "ς"],
      ["straße", "STRASSE"],
      ["ͅ", "ι"],
      ["café", "café"],
      ["name.", "NAME"],
    ] as const)
      expect(taskWorldWorkspaceCollisionKey(left), right).toBe(
        taskWorldWorkspaceCollisionKey(right),
      )
    expect(taskWorldWorkspaceCollisionKey("a")).not.toBe(taskWorldWorkspaceCollisionKey("b"))
  })
})
