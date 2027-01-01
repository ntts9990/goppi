import { tmpdir } from "node:os"
import { join } from "node:path"

import { beforeEach, expect, it, vi } from "vitest"
import { runTaskWorldLiveAttemptForHosts } from "../../src/application/assembly/task-world.js"
import { runTaskCli } from "../../src/cli/task.js"
import { ownTemporaryRoot } from "../support/temporary-directory.js"

vi.mock("../../src/application/assembly/task-world.js", async (original) => ({
  ...(await original<typeof import("../../src/application/assembly/task-world.js")>()),
  runTaskWorldLiveAttemptForHosts: vi.fn(),
}))

beforeEach(ownTemporaryRoot)

it("shows the provider error of the run report in task run --human, and not in its JSON", async () => {
  vi.mocked(runTaskWorldLiveAttemptForHosts).mockResolvedValue({
    status: 3,
    stream: "stdout",
    json: JSON.stringify({ state: "handed_to_owner", attempt: { outcome: "completed" } }),
    text: "the full text",
    failure_reason: "http_401",
    provider_error: "authentication (status code 401)",
  })
  const run = async (...options: string[]) => {
    let text = ""
    const write = (part: string) => {
      text += part
    }
    const code = await runTaskCli(
      [
        "run",
        ...["--project", tmpdir()],
        ...["--task", `task-${"a".repeat(32)}`],
        ...["--workspace-root", tmpdir()],
        ...["--grant-file", join(tmpdir(), "no-grant.json")],
        ...options,
      ],
      { cwd: tmpdir(), stdout: write, stderr: write },
    )
    expect(code).toBe(3)
    return text
  }
  expect(await run("--human")).toMatch(
    /^ERROR: http_401\n.*; provider_error authentication \(status code 401\); next inspect_record\n/u,
  )
  expect(await run()).not.toContain("provider_error")
})
