import assert from "node:assert/strict"
import { readFile, stat } from "node:fs/promises"
import { join } from "node:path"

/**
 * Checks the `--human` screen of a refused `goppi task run`: four lines, of which the last is the
 * remedy, and the private record file with the same reason and remedy. The Docker smoke of the
 * installed package runs this check, and `task-output-record.test.ts` runs it without Docker.
 *
 * @param {Readonly<{ status: number | null; stdout: string; stderr: string }>} output
 * @param {Readonly<{ code: string; records: string; next: string }>} expected
 */
export async function readTaskHumanError(output, { code, records, next }) {
  assert.equal(output.status, 3, output.stderr)
  assert.equal(output.stdout, "")
  const lines = output.stderr.trimEnd().split("\n")
  assert.equal(lines.length, 4, output.stderr)
  assert.equal(lines[0], `ERROR: ${code}`)
  assert.equal(
    lines[1],
    `Cases: 0; passed: 0; failed: 0; unknown: 0; grant not_consumed; provider not_contacted; next ${next}`,
  )
  const path = lines[2].replace(/^Record: /u, "")
  assert.ok(path.startsWith(join(records, "goppi-task-output-")), lines[2])
  assert.equal((await stat(path)).mode & 0o777, 0o600)
  const saved = await readFile(path, "utf8")
  const record = JSON.parse(saved)
  assert.equal(record.exit_code, 3)
  assert.equal(record.reason, code)
  assert.equal(JSON.parse(record.stderr).error.code, code)
  // The label follows the locale of the command; the sentence is the one in the record.
  assert.ok(typeof record.remedy === "string" && record.remedy.length > 0, saved)
  assert.ok([`Fix: ${record.remedy}`, `고칠 방법: ${record.remedy}`].includes(lines[3]), lines[3])
  return { saved, fullText: record.full_text, remedy: record.remedy }
}
