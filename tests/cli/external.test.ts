import { afterEach, describe, expect, it } from "vitest"

import {
  attach,
  declareAndReview,
  externalWorkspace,
  goppi,
  IMPORT_ALIAS,
  resultFile,
  slotArgs,
} from "../application/external-run/fixture.js"

const workspace = externalWorkspace()
afterEach(workspace.cleanup)
const human = (root: string, ...args: string[]) => goppi(root, ["external", ...args], "--human")

describe("goppi external", () => {
  it.each([
    ["an unknown subcommand", ["unknown"]],
    ["a missing option", ["declare"]],
    ["an unknown arm", ["reserve", ...slotArgs("pipe-a", "baseline").with(5, "control")]],
    ["an unknown file role", ["attach", ...slotArgs("pipe-a", "baseline"), "--file", "other=/x"]],
  ])("refuses %s as a usage error", async (_name, args) => {
    const root = await workspace.project()
    expect(await goppi(root, ["external", ...args])).toMatchObject({
      exit: 3,
      data: { application_code: "CLI_USAGE_INVALID" },
    })
  })

  it("seals a command result whose authority stays with a person", async () => {
    const root = await workspace.project()
    const { exit, stdout } = await goppi(
      root,
      ["external", "declare", "--spec", "spec.json"],
      "--json-envelope",
    )
    expect(exit).toBe(0)
    expect(JSON.parse(stdout)).toMatchObject({
      schema: "goppi.command_result.v1",
      command: "external",
      human_review: "required",
      merge_authorized: false,
      content_digest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
    })
  })

  it("shows people the value each next step needs", async () => {
    const root = await workspace.project()
    expect((await human(root, "declare", "--spec", "spec.json")).stdout).toMatch(
      /sha256:[a-f0-9]{64}/u,
    )
    await declareAndReview(root)
    const reserved = await human(root, "reserve", ...slotArgs("pipe-a", "baseline"))
    const nonce = /gx1_[a-f0-9]{64}/u.exec(reserved.stdout)?.[0] ?? ""
    expect((await attach(root, "pipe-a", "baseline", resultFile(nonce, "baseline"))).exit).toBe(0)
    const incomplete = await human(root, "grade", "--import", IMPORT_ALIAS)
    expect(incomplete.exit).toBe(2)
    expect(incomplete.stdout).toContain("--close-unattached")
    const closed = await human(root, "grade", "--import", IMPORT_ALIAS, "--close-unattached")
    expect(closed.stdout).toMatch(/observed 1; no verifier verdict 0; unattached 3/u)
    const shown = await human(root, "show", "--import", IMPORT_ALIAS)
    expect(shown.stdout).toContain("closed")
    expect(shown.stdout).toContain("External execution and reviewer identity remain unverified")
  })

  it.each([
    [
      "a missing review",
      2,
      "EXTERNAL_REVIEW_REQUIRED",
      ["reserve", ...slotArgs("pipe-a", "baseline")],
    ],
    ["an unknown import", 3, "EXTERNAL_IMPORT_NOT_FOUND", ["show", "--import", "never-declared"]],
    ["an invalid spec", 3, "EXTERNAL_SPEC_INVALID", ["declare", "--spec", "absent.json"]],
  ])("names %s and one next step", async (_name, exit, code, args) => {
    const root = await workspace.project()
    await goppi(root, ["external", "declare", "--spec", "spec.json"])
    const refused = await human(root, ...args)
    expect(refused.exit).toBe(exit)
    expect(refused.stdout).toContain(code)
    expect(refused.stdout).toMatch(/\nRemediation: \S.*goppi external/u)
    expect((await goppi(root, ["external", ...args])).data).toMatchObject({
      failure_code: code,
      remediation: expect.stringContaining("goppi external"),
    })
  })
})
