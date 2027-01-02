import { ExternalRunError } from "./errors.js"
import { readExternalJournal } from "./journal.js"
import { showExternal } from "./service.js"
import { showStagedExternal } from "./staged.js"
import { STAGED_JOURNAL_MAX_EVENTS } from "./staged-rules.js"

/** Reads the stored state of an import of either shape. */
export async function showImport(root: string, alias: string, includeSlots: boolean) {
  const { value } = (await readExternalJournal(root, alias, STAGED_JOURNAL_MAX_EVENTS)).declaration
  const schema = typeof value === "object" && value !== null ? Reflect.get(value, "schema") : null
  if (schema === "goppi.external_run_spec.v1") return showExternal(root, alias, includeSlots)
  if (schema === "goppi.external_staged_declaration.v1")
    return showStagedExternal(root, alias, includeSlots)
  throw new ExternalRunError("EXTERNAL_DECLARATION_INVALID")
}

const mismatchCount = (data: { condition_findings: readonly { mismatch: boolean }[] }) =>
  data.condition_findings.filter((item) => item.mismatch).length

/** The stored state for a host that gives it to a model: counts, and no value from a file. */
export async function showImportWithoutValues(root: string, alias: string, includeSlots: boolean) {
  const data = await showImport(root, alias, includeSlots)
  if ("stages" in data) return data
  const { condition_findings: _values, ...rest } = data
  return { ...rest, condition_mismatch_count: mismatchCount(data) }
}

/** Redacted read model shared by the external MCP tools. */
export async function readExternalSummary(root: string, alias: string) {
  const data = await showImport(root, alias, false)
  const common = {
    schema: "goppi.external_import_summary.v1",
    import_alias: data.import_alias,
    identity_assurance: "declared",
    execution_observed_by_goppi: false,
    declaration_precedes_external_execution: "unverified",
  }
  if ("stages" in data)
    return {
      ...common,
      shape: "staged",
      state: "staged",
      spec_digest: data.declaration_digest,
      planned_slots: data.stages.reduce((total, stage) => total + stage.planned_slots, 0),
      stages: data.stages,
    }
  return {
    ...common,
    shape: "single_stage",
    state: data.state,
    spec_digest: data.spec_digest,
    planned_slots: data.planned_slots,
    attachment_count: data.attachment_count,
    grade_count: data.grade_count,
    condition_mismatch_count: mismatchCount(data),
  }
}
