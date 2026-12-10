import { mkdtemp, readdir, readFile, rm, stat, unlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import { listPendingBaselineAnswerMetadata } from "../../src/application/observations/pending-query.js"
import { savePendingBaselineAnswer } from "../../src/application/observations/store.js"

const EVALSET = `sha256:${"a".repeat(64)}`
const OTHER_EVALSET = `sha256:${"b".repeat(64)}`
const INPUT = `sha256:${"c".repeat(64)}`
const VERIFIER = `sha256:${"d".repeat(64)}`
const roots = new Set<string>()
const missingDirectoryAtOpen = vi.hoisted(() => ({ enabled: false }))
const missingCheckpointAtOpen = vi.hoisted(() => ({ name: undefined as string | undefined }))

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  return {
    ...actual,
    opendir: (async (...args: Parameters<typeof actual.opendir>) => {
      if (
        missingDirectoryAtOpen.enabled &&
        String(args[0]).endsWith("/.goppi/observations/private/pending-baseline")
      ) {
        const cause = new Error("directory disappeared before open") as NodeJS.ErrnoException
        cause.code = "ENOENT"
        throw cause
      }
      return actual.opendir(...args)
    }) as typeof actual.opendir,
    open: (async (...args: Parameters<typeof actual.open>) => {
      if (
        missingCheckpointAtOpen.name !== undefined &&
        String(args[0]).endsWith(
          `/.goppi/observations/private/pending-baseline/${missingCheckpointAtOpen.name}`,
        )
      ) {
        const cause = new Error("checkpoint disappeared before read") as NodeJS.ErrnoException
        cause.code = "ENOENT"
        throw cause
      }
      return actual.open(...args)
    }) as typeof actual.open,
  }
})

afterEach(async () => {
  missingDirectoryAtOpen.enabled = false
  missingCheckpointAtOpen.name = undefined
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("pending baseline answer metadata query", () => {
  it("returns validated metadata only for the exact attempt and evalset scope", async () => {
    const root = await temporaryRoot("filtered")
    const selected = await checkpoint(root, "selected", EVALSET)
    await checkpoint(root, "other-attempt", EVALSET)
    await checkpoint(root, "other-evalset", OTHER_EVALSET)

    const result = await listPendingBaselineAnswerMetadata(root, {
      expected_attempt_ids: ["selected", "absent"],
      evalset_digest: EVALSET,
    })
    expect(result).toEqual({
      schema: "goppi.pending_baseline_answer_metadata_list.v1",
      authenticity: "content_digest_only",
      scorable: false,
      inventory_complete: true,
      reason_codes: [],
      scanned_entries: 3,
      items: [
        {
          observation_id: selected.observation_id,
          checkpoint_digest: selected.content_digest,
          case_id: "case-selected",
          attempt_id: "selected",
          evalset_digest: EVALSET,
          answer_digest: selected.answer.content_digest,
          answer_availability: "private_object",
          retention_profile: "audit_private",
          verifier_status: "not_recorded",
          completion_status: "not_published",
        },
      ],
    })
    expect(JSON.stringify(result)).not.toContain("private answer")
  })

  it("fails closed with no metadata when a selected private object is corrupted", async () => {
    const root = await temporaryRoot("corrupt")
    const selected = await checkpoint(root, "corrupt-attempt", EVALSET)
    const answerPath = join(
      root,
      ".goppi",
      "observations",
      "private",
      "objects",
      "sha256",
      `${selected.answer.content_digest.slice(7)}.json`,
    )
    const object = JSON.parse(await readFile(answerPath, "utf8")) as Record<string, unknown>
    await writeFile(answerPath, `${JSON.stringify({ ...object, value: "tampered" })}\n`)

    expect(
      await listPendingBaselineAnswerMetadata(root, {
        expected_attempt_ids: ["corrupt-attempt"],
        evalset_digest: EVALSET,
      }),
    ).toMatchObject({
      inventory_complete: false,
      reason_codes: ["invalid_entry"],
      items: [],
    })
  })

  it.each(["answer", "runner_receipt"] as const)(
    "reports an incomplete inventory when a selected %s object is missing",
    async (reference) => {
      const root = await temporaryRoot(`missing-${reference}`)
      const selected = await checkpoint(root, `missing-${reference}`, EVALSET)
      await unlink(
        join(
          root,
          ".goppi",
          "observations",
          "private",
          "objects",
          "sha256",
          `${selected[reference].content_digest.slice(7)}.json`,
        ),
      )

      expect(
        await listPendingBaselineAnswerMetadata(root, {
          expected_attempt_ids: [selected.identity.attempt_id],
          evalset_digest: EVALSET,
        }),
      ).toMatchObject({
        inventory_complete: false,
        reason_codes: ["invalid_entry"],
        scanned_entries: 1,
        items: [],
      })
    },
  )

  it("reports a bounded incomplete scan without returning partial metadata", async () => {
    const root = await temporaryRoot("bounded")
    await checkpoint(root, "first", EVALSET)
    await checkpoint(root, "second", EVALSET)

    expect(
      await listPendingBaselineAnswerMetadata(root, {
        expected_attempt_ids: ["first", "second"],
        evalset_digest: EVALSET,
        max_entries: 1,
      }),
    ).toMatchObject({
      inventory_complete: false,
      reason_codes: ["entry_limit"],
      scanned_entries: 1,
      items: [],
    })
  })

  it("reads an absent store without creating project files", async () => {
    const root = await temporaryRoot("empty")
    expect(
      await listPendingBaselineAnswerMetadata(root, {
        expected_attempt_ids: ["expected"],
        evalset_digest: EVALSET,
      }),
    ).toMatchObject({ inventory_complete: true, scanned_entries: 0, items: [] })
    expect(await readdir(root)).toEqual([])
    await expect(stat(join(root, ".goppi"))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("does not report an empty store when its directory disappears after inspection", async () => {
    const root = await temporaryRoot("vanished-directory")
    await checkpoint(root, "vanished", EVALSET)
    missingDirectoryAtOpen.enabled = true

    expect(
      await listPendingBaselineAnswerMetadata(root, {
        expected_attempt_ids: ["vanished"],
        evalset_digest: EVALSET,
      }),
    ).toMatchObject({
      inventory_complete: false,
      reason_codes: ["invalid_entry"],
      scanned_entries: 0,
      items: [],
    })
  })

  it("reports an incomplete inventory when an enumerated checkpoint disappears", async () => {
    const root = await temporaryRoot("vanished-checkpoint")
    const selected = await checkpoint(root, "vanished-checkpoint", EVALSET)
    missingCheckpointAtOpen.name = `${selected.observation_id.slice(7)}.json`

    expect(
      await listPendingBaselineAnswerMetadata(root, {
        expected_attempt_ids: ["vanished-checkpoint"],
        evalset_digest: EVALSET,
      }),
    ).toMatchObject({
      inventory_complete: false,
      reason_codes: ["invalid_entry"],
      scanned_entries: 1,
      items: [],
    })
  })
})

async function checkpoint(root: string, attemptId: string, evalsetDigest: string) {
  return savePendingBaselineAnswer(root, {
    identity: {
      case_id: `case-${attemptId}`,
      repeat_index: 0,
      attempt_id: attemptId,
      evalset_digest: evalsetDigest,
      input_digest: INPUT,
      verifier_digest: VERIFIER,
    },
    retention_profile: "audit_private",
    answer: { value: "private answer" },
    runner_receipt: { attempt_id: attemptId },
  })
}

async function temporaryRoot(label: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), `goppi-pending-query-${label}-`))
  roots.add(root)
  return root
}
