import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { beforeAll, describe, expect, it } from "vitest"

import { materializeNativePiProfileForDescriptor } from "../../src/application/live-execution/native-pi-profile.js"
import { PI_1_8_0_PROFILE_DESCRIPTOR } from "../../src/application/live-execution/pi-profile-descriptor.js"
import { exerciseNativePiTransport } from "../e2e/native-pi-transport.mjs"
import { PI_SELECTION } from "../support/provider-selection.js"

const root = fileURLToPath(new URL("../..", import.meta.url))
const launcherPath = join(root, "src/runtime/native-pi-launcher-v3.ts")
let settings: Readonly<{ content: string; sha256: string }>

beforeAll(async () => {
  const profile = await materializeNativePiProfileForDescriptor(PI_1_8_0_PROFILE_DESCRIPTOR, {
    ...PI_SELECTION,
    harnessRoot: root,
    model: "example-model-1",
    maxTokens: 64,
    systemPromptPaths: [],
    extensionPaths: [],
    skillPaths: [],
    launcherPath,
  })
  settings = profile.controlFiles.settings
  expect(JSON.parse(settings.content)).toMatchObject({
    retry: { enabled: false, maxRetries: 0, provider: { maxRetries: 0 } },
  })
})

describe("sealed native Pi retry controls against loopback faults", () => {
  it.each([
    ["success", 2, ["toolUse", "stop"]],
    ["rate_limit", 1, ["error"]],
    ["failure", 1, ["error"]],
    ["drop_before_headers", 1, ["error"]],
    ["drop_after_partial", 1, ["error"]],
  ] as const)(
    "keeps %s request and terminal units distinct",
    async (mode, requests, reasons) => {
      const result = await exerciseNativePiTransport(root, undefined, {
        mode,
        settingsContent: settings.content,
        launcherPath,
        bindInstalledEvents: false,
      })
      expect(result).toMatchObject({
        pi_version: "1.8.0",
        control_settings_digest: settings.sha256,
        loopback_requests: requests,
        terminal_event: "agent_settled",
        assistant_stop_reasons: reasons,
        exit_code: 0,
      })
      if (mode === "drop_after_partial") {
        expect(result.assistant_message_text).toContain("partial answer")
      }
      expect(result.assistant_reported_usage).toHaveLength(reasons.length)
      if (mode === "success") {
        // The real binary prices each loopback usage chunk with its catalog and marks the total
        // as that estimate rather than a provider-billed cost.
        expect(result.assistant_reported_usage).toMatchObject([
          { input: 19, output: 7, cacheRead: 0, cacheWrite: 0, reasoning: 3, totalTokens: 26 },
          { input: 37, output: 5, cacheRead: 0, cacheWrite: 0, reasoning: 2, totalTokens: 42 },
        ])
        for (const usage of result.assistant_reported_usage) {
          expect(usage).toMatchObject({ cost: { totalFromProvider: false } })
        }
      } else {
        for (const usage of result.assistant_reported_usage) {
          expect(usage).toMatchObject({ totalTokens: 0, cost: { total: 0 } })
        }
      }
    },
    30_000,
  )
})
