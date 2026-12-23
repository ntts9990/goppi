// The quick gate runs this file on each pull request. It does not run the tests with the fake CLI,
// which also fail on Linux when this variable comes back.
import assert from "node:assert/strict"
import test from "node:test"
import { register } from "tsx/esm/api"

register()
const { CLAUDE_NATIVE_ENVIRONMENT, claudeNativeEnvironment } = await import(
  "../../src/application/live-execution/native-claude-account.ts"
)

test("Claude Code gets the variable that needs bubblewrap on Linux only on macOS", () => {
  const { CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: scrub, ...others } = claudeNativeEnvironment("darwin")
  assert.equal(scrub, "1")
  // Without bubblewrap, Claude Code does not start on Linux with this variable.
  assert.deepEqual(claudeNativeEnvironment("linux"), others)
  assert.deepEqual(CLAUDE_NATIVE_ENVIRONMENT, claudeNativeEnvironment(process.platform))
})
