import { readFileSync } from "node:fs"

import { describe, expect, it } from "vitest"

import * as tooling from "../../scripts/supported-node.mjs"
import * as product from "../../src/runtime/node-version.ts"

describe("supported Node versions", () => {
  it("come from one list for the product gate and the development tooling", () => {
    expect(tooling.SUPPORTED_NODE_MAJORS).toBe(product.SUPPORTED_NODE_MAJORS)
    for (const version of ["24.0.0", "24.20.0", "26.15.1", "26.15.2", "26.16.0"]) {
      expect(product.isSupportedNodeVersion(version)).toBe(true)
      expect(tooling.isSupportedNodeVersion(`v${version}`)).toBe(true)
    }
    for (const version of ["26.16.0-nightly20261220abcdef0123", "26.15.2-rc.1", "24.21.0-pre"]) {
      expect(product.isSupportedNodeVersion(version)).toBe(false)
      expect(tooling.isSupportedNodeVersion(`v${version}`)).toBe(false)
      expect(tooling.isSupportedBuildNodeVersion(`v${version}`)).toBe(false)
    }
    // 26.x before 26.15.1 has CVE-2026-143945.
    for (const version of ["26.0.0", "26.14.0", "26.14.9", "26.15.0"]) {
      expect(product.isSupportedNodeVersion(version)).toBe(false)
      expect(tooling.isSupportedNodeVersion(`v${version}`)).toBe(false)
    }
    for (const version of [
      "22.19.0",
      "25.2.0",
      "27.0.0",
      "27.15.1",
      "240.0.0",
      "24.invalid",
      "24",
    ]) {
      expect(product.isSupportedNodeVersion(version)).toBe(false)
      expect(tooling.isSupportedNodeVersion(`v${version}`)).toBe(false)
    }
  })

  it("keeps the build floor above the runtime floor only where the build chain needs it", () => {
    for (const version of ["24.11.0", "24.20.0", "26.15.1", "26.16.0"])
      expect(tooling.isSupportedBuildNodeVersion(`v${version}`)).toBe(true)
    for (const version of ["24.0.0", "24.10.9", "25.2.0", "26.0.0", "26.15.0", "27.0.0", "22.19.0"])
      expect(tooling.isSupportedBuildNodeVersion(`v${version}`)).toBe(false)
    // The installed CLI still runs on every 24.x release.
    expect(product.isSupportedNodeVersion("24.0.0")).toBe(true)
  })

  it("names every supported major and a minimum above its first release in remediation text", () => {
    expect(product.SUPPORTED_NODE_TEXT).toBe("Node.js 24.x or 26.x (26.15.1 or later)")
    expect(tooling.supportedNodeText).toBe(product.SUPPORTED_NODE_TEXT)
    expect(tooling.supportedBuildNodeText).toBe(
      "Node.js 24.x (24.11.0 or later) or 26.x (26.15.1 or later)",
    )
  })

  it("match package.json engines and the pinned development version", () => {
    const root = new URL("../../", import.meta.url)
    const manifest = JSON.parse(readFileSync(new URL("package.json", root), "utf8"))
    expect(manifest.engines.node).toBe("^24.0.0 || ^26.15.1")
    expect(manifest.engines.node).toBe(
      product.SUPPORTED_NODE_MINIMUMS.map((minimum) => `^${minimum}`).join(" || "),
    )
    const pinned = readFileSync(new URL(".nvmrc", root), "utf8").trim()
    expect(pinned).toMatch(/^\d+\.\d+\.\d+$/)
    expect(tooling.isSupportedBuildNodeVersion(pinned)).toBe(true)
  })
})
