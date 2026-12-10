import { describe, expect, it } from "vitest"

import { PatchManifestSchema } from "../../src/contracts/index.js"
import { createPatchManifest, DIGEST_B, DIGEST_C } from "./fixtures.js"

describe("PatchManifestSchema", () => {
  it("accepts a falsifiable single-component patch contract", () => {
    // Given
    const manifest = createPatchManifest()

    // When
    const result = PatchManifestSchema.safeParse(manifest)

    // Then
    expect(result.success).toBe(true)
  })

  it("rejects a patch that writes outside the harness workspace", () => {
    // Given
    const manifest = createPatchManifest()
    const unsafe = {
      ...manifest,
      changes: [{ ...manifest.changes[0], path: "gates/acceptance.ts" }],
    }

    // When
    const result = PatchManifestSchema.safeParse(unsafe)

    // Then
    expect(result.success).toBe(false)
  })

  it("rejects a traversal path that escapes the harness workspace", () => {
    // Given
    const manifest = createPatchManifest()
    const unsafe = {
      ...manifest,
      changes: [{ ...manifest.changes[0], path: "harness/../gates/acceptance.ts" }],
    }

    // When
    const result = PatchManifestSchema.safeParse(unsafe)

    // Then
    expect(result.success).toBe(false)
  })

  it("rejects a component claim that does not match the harness path", () => {
    // Given
    const manifest = createPatchManifest()
    const mislabeled = {
      ...manifest,
      changes: [{ ...manifest.changes[0], path: "harness/memory/lessons.md" }],
    }

    // When
    const result = PatchManifestSchema.safeParse(mislabeled)

    // Then
    expect(result.success).toBe(false)
  })

  it("rejects a single-component attribution that changes two components", () => {
    // Given
    const manifest = createPatchManifest()
    const ambiguous = {
      ...manifest,
      changes: [
        ...manifest.changes,
        {
          ...manifest.changes[0],
          component: "memory",
          path: "harness/memory/lessons.md",
        },
      ],
    }

    // When
    const result = PatchManifestSchema.safeParse(ambiguous)

    // Then
    expect(result.success).toBe(false)
  })

  it("accepts a multi-component change only with a bound ladder ablation plan", () => {
    // Given
    const manifest = createPatchManifest()
    const ablation = {
      ...manifest,
      candidate: {
        ...manifest.candidate,
        manifest: { ...manifest.candidate.manifest, memory: DIGEST_B },
      },
      attribution: {
        mode: "ladder_ablation",
        components: ["skills", "memory"],
        plan_digest: DIGEST_C,
      },
      changes: [
        ...manifest.changes,
        {
          ...manifest.changes[0],
          component: "memory",
          path: "harness/memory/lessons.md",
        },
      ],
    }

    // When
    const result = PatchManifestSchema.safeParse(ablation)

    // Then
    expect(result.success).toBe(true)
  })

  it("rejects an undeclared component digest change", () => {
    // Given
    const manifest = createPatchManifest()
    const inconsistent = {
      ...manifest,
      candidate: {
        ...manifest.candidate,
        manifest: { ...manifest.candidate.manifest, memory: DIGEST_B },
      },
    }

    // When
    const result = PatchManifestSchema.safeParse(inconsistent)

    // Then
    expect(result.success).toBe(false)
  })

  it("requires modify operations to bind both file digests", () => {
    // Given
    const manifest = createPatchManifest()
    const unbound = {
      ...manifest,
      changes: [{ ...manifest.changes[0], after_digest: undefined }],
    }

    // When
    const result = PatchManifestSchema.safeParse(unbound)

    // Then
    expect(result.success).toBe(false)
  })
})
