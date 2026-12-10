import { readFileSync } from "node:fs"

import { describe, expect, it } from "vitest"

import * as tooling from "../../scripts/supported-node.mjs"
import * as product from "../../src/runtime/node-version.ts"

describe("supported Node versions", () => {
  it("come from one list for the product gate and the development tooling", () => {
    expect(tooling.SUPPORTED_NODE_MAJORS).toBe(product.SUPPORTED_NODE_MAJORS)
    for (const version of ["24.0.0", "24.20.0", "26.0.0", "26.14.0"]) {
      expect(product.isSupportedNodeVersion(version)).toBe(true)
      expect(tooling.isSupportedNodeVersion(`v${version}`)).toBe(true)
    }
    for (const version of ["22.19.0", "25.2.0", "27.0.0", "240.0.0", "24.invalid", "24"]) {
      expect(product.isSupportedNodeVersion(version)).toBe(false)
      expect(tooling.isSupportedNodeVersion(`v${version}`)).toBe(false)
    }
  })

  it("keeps the build floor above the runtime floor only where the build chain needs it", () => {
    for (const version of ["24.11.0", "24.20.0", "26.0.0", "26.14.0"])
      expect(tooling.isSupportedBuildNodeVersion(`v${version}`)).toBe(true)
    for (const version of ["24.0.0", "24.10.9", "25.2.0", "27.0.0", "22.19.0"])
      expect(tooling.isSupportedBuildNodeVersion(`v${version}`)).toBe(false)
    for (const major of tooling.SUPPORTED_NODE_MAJORS)
      expect(tooling.BUILD_NODE_MINIMUMS[major]?.[0]).toBe(Number(major))
    // The installed CLI still runs on the whole supported major.
    expect(product.isSupportedNodeVersion("24.0.0")).toBe(true)
  })

  it("names every supported major in remediation text", () => {
    expect(product.SUPPORTED_NODE_TEXT).toBe("Node.js 24 or 26")
    expect(tooling.supportedNodeText).toBe("Node 24 or 26")
  })

  it("match package.json engines and the pinned development version", () => {
    const root = new URL("../../", import.meta.url)
    const manifest = JSON.parse(readFileSync(new URL("package.json", root), "utf8"))
    expect(manifest.engines.node).toBe(
      tooling.SUPPORTED_NODE_MAJORS.map((major) => `^${major}.0.0`).join(" || "),
    )
    const pinned = readFileSync(new URL(".nvmrc", root), "utf8").trim()
    expect(pinned).toMatch(/^\d+\.\d+\.\d+$/)
    expect(tooling.isSupportedBuildNodeVersion(pinned)).toBe(true)
  })
})
