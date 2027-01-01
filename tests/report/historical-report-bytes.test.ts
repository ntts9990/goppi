import { createHash } from "node:crypto"

import { describe, expect, it } from "vitest"

import { renderReviewReport } from "../../src/report/render.js"
import { fixture } from "./render-fixtures.js"

const vectors = [
  {
    kind: "screened",
    report_digest: "sha256:0e830de0e556374db70cf434a6644eab2f9f112814237ed32988a70dc70c392a",
    canonical_sha256: "sha256:ef3b13202c7a007a63174d997f3cd65fc64c5aa0e2d7f721afdbc54f51a50e0b",
    markdown_sha256: "sha256:6e22027c60ae87f112f11ce371ae60d559ed6fe7b1c1507ece92afeb9f1e1d5d",
    canonical_bytes: 3927,
    markdown_bytes: 4230,
  },
  {
    kind: "indeterminate",
    report_digest: "sha256:09cf24af8da63abe71ef741db1b2c458ef8f20677f009635462d4a54ee340912",
    canonical_sha256: "sha256:24463ba700db8dc0efdb7468173849b14ec33fdcb1185279ee5d9b1ee207654a",
    markdown_sha256: "sha256:54cfffd02610b229ee71ca2bc85e848a3d1e4d096035c64148f41057549cde25",
    canonical_bytes: 2486,
    markdown_bytes: 3441,
  },
] as const

const sha256 = (value: string) => `sha256:${createHash("sha256").update(value).digest("hex")}`

describe("pre-assurance report byte vectors", () => {
  it.each(vectors)("preserves the $kind canonical and rendered bytes", (vector) => {
    const rendered = renderReviewReport(fixture(vector.kind))

    const limit =
      "- catastrophe_absence: not measured. selection_validity: not measured. The gate reads recorded failures and the candidate declaration only.\n"
    expect(rendered.markdown).toContain(limit)
    expect(sha256(rendered.markdown)).toBe(
      vector.kind === "screened"
        ? "sha256:d52df6d96aec90e4ecb8a3570d0ef99dab1b2746aaca10f602999280ad3b507c"
        : "sha256:98a630a4a63d90bfb8810584600b4a2a5d0b5ac2f0053ecd9acc5eac30809db4",
    )
    // The disclosure labels both claim rows. Keep the original vectors too.
    const historicalMarkdown = rendered.markdown
      .replace(limit, "")
      .replace("not measured (gate read pass)", "pass")
      .replace("not measured (gate read not_measured)", "not_measured")
    expect({
      report_digest: rendered.report.content_digest,
      canonical_sha256: sha256(rendered.canonical_json),
      markdown_sha256: sha256(historicalMarkdown),
      canonical_bytes: Buffer.byteLength(rendered.canonical_json),
      markdown_bytes: Buffer.byteLength(historicalMarkdown),
    }).toEqual({
      report_digest: vector.report_digest,
      canonical_sha256: vector.canonical_sha256,
      markdown_sha256: vector.markdown_sha256,
      canonical_bytes: vector.canonical_bytes,
      markdown_bytes: vector.markdown_bytes,
    })
  })
})
