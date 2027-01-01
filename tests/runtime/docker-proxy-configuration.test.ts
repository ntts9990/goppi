import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, expect, it } from "vitest"

import { writeProxyDockerConfiguration } from "./docker-proxy-configuration.js"

let source: string
let target: string
beforeEach(() => {
  source = mkdtempSync(join(tmpdir(), "goppi-docker-config-source-"))
  target = mkdtempSync(join(tmpdir(), "goppi-docker-config-target-"))
})
afterEach(() => {
  rmSync(source, { recursive: true, force: true })
  rmSync(target, { recursive: true, force: true })
})
const written = () => JSON.parse(readFileSync(join(target, "config.json"), "utf8"))
const PROXY = "http://proxy.example:3128"

it("takes over what selects the daemon, and no credential", () => {
  writeFileSync(
    join(source, "config.json"),
    JSON.stringify({
      auths: { "registry.example": { auth: "SECRET-auth" } },
      credsStore: "SECRET-store",
      credHelpers: { "registry.example": "SECRET-helper" },
      HttpHeaders: { Authorization: "SECRET-header" },
      proxies: { default: { httpProxy: "http://SECRET-proxy" } },
      currentContext: "rootless",
    }),
  )
  writeFileSync(join(source, "other-file"), "SECRET-file")
  mkdirSync(join(source, "contexts/meta/one"), { recursive: true })
  writeFileSync(join(source, "contexts/meta/one/meta.json"), '{"Name":"rootless"}')

  writeProxyDockerConfiguration(source, target, PROXY)

  expect(readdirSync(target).sort()).toEqual(["config.json", "contexts"])
  expect(readFileSync(join(target, "contexts/meta/one/meta.json"), "utf8")).toBe(
    '{"Name":"rootless"}',
  )
  expect(Object.keys(written()).sort()).toEqual(["currentContext", "proxies"])
  expect(written()).toMatchObject({
    currentContext: "rootless",
    proxies: { default: { httpProxy: PROXY, allProxy: PROXY } },
  })
  expect(readFileSync(join(target, "config.json"), "utf8")).not.toContain("SECRET")
})

it("writes only the proxies when the source has no configuration", () => {
  writeProxyDockerConfiguration(source, target, PROXY)
  expect(readdirSync(target)).toEqual(["config.json"])
  expect(Object.keys(written())).toEqual(["proxies"])
})
