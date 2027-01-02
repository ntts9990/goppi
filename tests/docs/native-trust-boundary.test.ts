import { readFile } from "node:fs/promises"
import { describe, expect, it } from "vitest"

describe("native public trust boundary", () => {
  it("states the host access and process-group limits beside the Docker option", async () => {
    const guide = await readFile("docs/LOCAL_NATIVE_EVALUATION.md", "utf8")
    for (const phrase of [
      "host filesystem",
      "host network",
      "memory",
      "CPU",
      "PID",
      "process group",
      "escape",
      "win32",
      "WSL2",
      "LOCAL_DOCKER_EVALUATION.md",
      "outcome_unknown_after_start",
      "1.8.0",
    ])
      expect(guide).toContain(phrase)
    expect(guide).toContain("trusted local")
    expect(guide).not.toContain("native sandbox")
  })
  it("provides the default install and try journey without a Docker requirement", async () => {
    const quickstart = await readFile("docs/QUICKSTART.md", "utf8")
    expect(quickstart).toContain("npm install")
    expect(quickstart).toContain("goppi try --human")
    expect(quickstart).toContain("config plan seal")
    expect(quickstart).toContain("cycle --plan")
    expect(quickstart).not.toMatch(/Docker (?:is )?required|Docker가 필요|Docker 필요/u)
  })
})

it("documents A/A through the installed CLI and generated private authoring", async () => {
  const guide = await readFile("docs/LOCAL_AA_PAIR.md", "utf8")
  expect(guide).toContain(
    "goppi aa --plan .goppi/examples/local/policy-better/aa-plan-authoring.json --run aa-demo-1 --for-self-improvement-gate",
  )
  expect(guide).toContain("goppi aa --run aa-demo-1 --finalize-existing-result")
  expect(guide).toContain("goppi init example --scenario policy-better")
  expect(guide).not.toContain("이 기능은 설치된 `goppi` CLI나")
  expect(guide).not.toContain("node --input-type=module <<'JS'")
})

it("retains immutable snapshots and journals required by recorded replay", async () => {
  const runbook = await readFile("docs/OPERATIONS_RUNBOOK.md", "utf8")
  const snapshotRow = runbook.split("\n").find((line) => line.startsWith("| `.goppi/workspaces/`"))
  expect(snapshotRow).toContain("A/A replay and finalization fail")
  const retention = runbook.split("## Reclaim disk")[1]?.split("## Limits you will meet")[0] ?? ""
  for (const path of [
    ".goppi/workspaces",
    ".goppi/native-attempts",
    ".goppi/aa-pairs",
    ".goppi/local-integrity",
  ])
    expect(retention).toContain(path)
  expect(retention).toContain("Retain these together for recorded runs")
  expect(runbook).not.toContain("The last two are scratch")
  expect(retention).not.toContain("**Safe to remove.** `.goppi/workspaces")
  expect(retention).not.toContain("the next run rebuilds")
})
