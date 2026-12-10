import { readFile } from "node:fs/promises"

import { describe, expect, it } from "vitest"

import { startHolds } from "../integration/docker-start-holds.js"

// architecture:check keeps the Docker CLI limit of real Docker tests with their one owner
// (tests/architecture/test-tree-policy.ts); this reads the holds the tests record.
describe("real Docker test limits have one owner", () => {
  it("reads each container's attach-to-start hold from Docker's events", async () => {
    // Real Engine 29 lines for one container: attach at ...817565426, start at ...873338426.
    const fixture = JSON.parse(
      await readFile(
        new URL("../runtime/docker-engine-events.fixture.json", import.meta.url),
        "utf8",
      ),
    ) as Readonly<{ lines: readonly string[] }>
    expect(startHolds(fixture.lines.join("\n"))).toEqual({ f7464ea8df43: 55 })
    // The fields are read by name, in whatever order Docker writes them.
    const reordered = fixture.lines.map((line) =>
      JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(line)).reverse())),
    )
    expect(startHolds(reordered.join("\n"))).toEqual({ f7464ea8df43: 55 })
    // An attach without a start is a container whose start never came.
    expect(
      startHolds(fixture.lines.filter((line) => !line.includes('"start"')).join("\n")),
    ).toEqual({ f7464ea8df43: null })
  })
})
