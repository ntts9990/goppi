import { createHash } from "node:crypto"

import { describe, expect, it } from "vitest"

import { renderReviewReport } from "../../src/report/render.js"
import { fixture } from "./render-fixtures.js"

const vectors = [
  {
    kind: "screened",
    report_digest: "sha256:0e830de0e556374db70cf434a6644eab2f9f112814237ed32988a70dc70c392a",
    canonical_sha256: "sha256:ef3b13202c7a007a63174d997f3cd65fc64c5aa0e2d7f721afdbc54f51a50e0b",
    markdown_sha256: "sha256:f3479e8692dddfb01dd04957acfabea39b8b4ad8dc1b002d0c8f339625292c1d",
    canonical_bytes: 3927,
    markdown_bytes: 3590,
  },
  {
    kind: "indeterminate",
    report_digest: "sha256:09cf24af8da63abe71ef741db1b2c458ef8f20677f009635462d4a54ee340912",
    canonical_sha256: "sha256:24463ba700db8dc0efdb7468173849b14ec33fdcb1185279ee5d9b1ee207654a",
    markdown_sha256: "sha256:21e8de945f49374705a3ba9e55e6a02f294f128a3254b1a35dc2c5eda353011e",
    canonical_bytes: 2486,
    markdown_bytes: 2855,
  },
] as const

const sha256 = (value: string) => `sha256:${createHash("sha256").update(value).digest("hex")}`

describe("pre-assurance report byte vectors", () => {
  it.each(vectors)("preserves the $kind canonical and rendered bytes", (vector) => {
    const rendered = renderReviewReport(fixture(vector.kind))

    expect({
      report_digest: rendered.report.content_digest,
      canonical_sha256: sha256(rendered.canonical_json),
      markdown_sha256: sha256(rendered.markdown),
      canonical_bytes: Buffer.byteLength(rendered.canonical_json),
      markdown_bytes: Buffer.byteLength(rendered.markdown),
    }).toEqual({
      report_digest: vector.report_digest,
      canonical_sha256: vector.canonical_sha256,
      markdown_sha256: vector.markdown_sha256,
      canonical_bytes: vector.canonical_bytes,
      markdown_bytes: vector.markdown_bytes,
    })
  })
})
