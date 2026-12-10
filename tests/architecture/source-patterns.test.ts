import { describe, expect, it } from "vitest"

import { ratchetLedgers } from "./ratchets.js"
import { sourcePatternRules } from "./source-patterns.js"

describe("source patterns an import graph cannot express", () => {
  it("registers each pattern as a rule of the ledger", () => {
    expect(Object.keys(ratchetLedgers.source_patterns.rules)).toEqual(
      Object.keys(sourcePatternRules),
    )
  })

  it("matches each rule's pattern and no neighbor", () => {
    const count = (rule: string, source: string) =>
      (source.match(sourcePatternRules[rule]?.pattern ?? /$^/g) ?? []).length
    expect(count("text_decoder", 'new TextDecoder("utf-8", { fatal: true })')).toBe(1)
    expect(count("lossy_utf8_decoding", "bytes.toString(\"utf8\") + raw.toString('utf-8')")).toBe(2)
    expect(count("lossy_utf8_decoding", 'bytes.toString("base64")')).toBe(0)
    // The comparison E4a-0b fixed: decoded text measured against the run's raw output cap.
    expect(
      count(
        "output_cap_from_text_length",
        'Buffer.byteLength(stdout, "utf8") + Buffer.byteLength(stderr, "utf8") >\n  Math.min(request.limits.output_bytes, 4 * 1024 * 1024)',
      ),
    ).toBe(1)
    expect(
      count("output_cap_from_text_length", "PREFLIGHT_OUTPUT_LIMIT < Buffer.byteLength(text)"),
    ).toBe(1)
    // A request size is not an output cap, and raw bytes are not text.
    expect(
      count(
        "output_cap_from_text_length",
        "Buffer.byteLength(content) > CANDIDATE_OUTPUT_REQUEST_MAX_BYTES",
      ),
    ).toBe(0)
    expect(count("output_cap_from_text_length", "bytes.byteLength > output_bytes")).toBe(0)
    // The option the reviewed probe found, across lines and a nested call; a byte read is not text.
    expect(
      count(
        "child_process_text_encoding",
        'spawnSync(git, ["ls-files", "-z"], {\n  env: { ...gitEnvironment() },\n  encoding: "utf8",\n})',
      ),
    ).toBe(1)
    expect(
      count("child_process_text_encoding", 'execFileSync("git", ["log"], { encoding: "utf-8" })'),
    ).toBe(1)
    expect(count("child_process_text_encoding", 'spawn(cmd, args, { stdio: "pipe" })')).toBe(0)
    expect(
      count("child_process_text_encoding", 'spawnSync(cmd, args, { encoding: "buffer" })'),
    ).toBe(0)
    expect(count("child_process_text_encoding", 'readFile(path, { encoding: "utf8" })')).toBe(0)
  })
})
