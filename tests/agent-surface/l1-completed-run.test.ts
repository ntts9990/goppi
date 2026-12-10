import { mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { runCli } from "../../src/cli/run.js"
import { runTry } from "../../src/cli/try.js"
import { canonicalProjectRoot } from "../../src/project/private-filesystem.js"
import { HOST_TEMPORARY_ROOT } from "../support/host-temporary-root.mjs"
import { allToolNames, cli, expectInvariants, printed, withServer } from "./l1-harness.js"

/**
 * A completed stored run made by `goppi try` (AX-1 review M8). The synthetic example runs with
 * native host processes and no model; its `incomplete` scenario stores its sealed, authenticated
 * result after a third of the better scenario's runner units, in about 25 seconds.
 */
describe("a completed synthetic run made by goppi try (AX-1 review M8)", () => {
  it("states its authenticated classification through the tool and its CLI twin", async () => {
    const root = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-l1-try-"))
    try {
      const output = { stdout: "", stderr: "" }
      const exit = await runTry(["--dir", "try", "--scenario", "incomplete", "--json"], {
        cwd: root,
        env: Object.fromEntries(
          ["PATH", "HOME", "TMPDIR"].flatMap((name) =>
            process.env[name] === undefined ? [] : [[name, process.env[name]]],
          ),
        ),
        stdout: (text) => {
          output.stdout += text
        },
        stderr: (text) => {
          output.stderr += text
        },
      })
      expect(exit, output.stderr).toBe(0)
      const tried = await canonicalProjectRoot(join(root, "try"))
      const allTools = await allToolNames(tried)
      await withServer(tried, false, async (call, tools) => {
        const result = await call("goppi_get_run", { run_alias: "try-1" })
        const envelope = expectInvariants("goppi_get_run", result, tools, allTools)
        // The stored result's own classification, authenticated by this project's key; a code that
        // only says the record is complete is no reason.
        expect(envelope).toMatchObject({
          status: "complete",
          verdict: {
            kind: "run_classification",
            value: "incomplete",
            authority: "local_result_authenticated",
            reason_codes: [],
          },
        })
        expect(envelope.limits.codes).toEqual(
          expect.arrayContaining(["evidence_refs_not_proof", "local_authentication_not_portable"]),
        )
        expect(envelope.sealed_refs.map((ref) => ref.role)).toEqual(["subject", "run", "plan"])
        expect(
          await cli(
            (context) => runCli(["run", "show", "--run", "try-1", "--json-envelope"], context),
            tried,
          ),
        ).toEqual({ code: 0, stdout: printed(result), stderr: "" })
        const listed = expectInvariants(
          "goppi_list_runs",
          await call("goppi_list_runs", {}),
          tools,
          allTools,
        )
        expect(listed.status).toBe("complete")
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 300_000)
})
