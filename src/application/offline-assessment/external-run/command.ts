import type { ApplicationCommandRequest } from "../../command-contracts.js"
import { ApplicationError } from "../../errors.js"
import { parseRequiredOptions } from "../../required-options.js"
import { exportExternalPairedExchange } from "./exchange.js"
import { showImport, showImportWithoutValues } from "./read-summary.js"
import {
  attachExternal,
  declareExternal,
  exportExternalCommon,
  gradeExternal,
  listExternal,
  reserveExternal,
  reviewExternal,
} from "./service.js"
import { executeStagedCommand, parseRepeat } from "./staged-command.js"

const usage = () => new ApplicationError("CLI_USAGE_INVALID", { command: "external" })

export async function executeExternalCommand(request: ApplicationCommandRequest) {
  const [action, ...input] = request.args
  if (action?.startsWith("staged-")) return executeStagedCommand(request)
  if (
    request.host.kind !== "cli" &&
    (request.host.kind !== "pi_extension" || (action !== "list" && action !== "show"))
  )
    throw usage()
  const bool =
    action === "grade" ? "--close-unattached" : action === "show" ? "--include-slots" : undefined
  const hasBool = bool !== undefined && input.includes(bool)
  if (bool !== undefined && input.filter((item) => item === bool).length > 1) throw usage()
  const args = bool === undefined ? input : input.filter((item) => item !== bool)
  const required =
    action === "list"
      ? []
      : action === "declare"
        ? ["--spec"]
        : action === "review"
          ? ["--import", "--declaration"]
          : action === "reserve"
            ? ["--import", "--case", "--arm", "--repeat"]
            : action === "attach"
              ? ["--import", "--case", "--arm", "--repeat", "--external-run-id", "--file"]
              : action === "grade" || action === "show"
                ? ["--import"]
                : action === "export-common" || action === "export-paired"
                  ? ["--import", "--output"]
                  : undefined
  if (required === undefined) throw usage()
  const allowed =
    action === "reserve" && args.includes("--retry-reason")
      ? [...required, "--retry-reason"]
      : required
  const options = parseRequiredOptions(args, allowed, "external")
  if (required.some((flag) => !options.has(flag))) throw usage()
  const get = (flag: string) => {
    const value = options.get(flag)
    if (value === undefined) throw usage()
    return value
  }
  const root = request.system.cwd
  if (action === "list") return listExternal(root)
  if (action === "declare") return declareExternal(root, get("--spec"))
  const alias = get("--import")
  if (action === "review") return reviewExternal(root, alias, get("--declaration"))
  if (action === "grade") return gradeExternal(root, alias, hasBool)
  if (action === "show")
    return request.host.kind === "cli"
      ? showImport(root, alias, hasBool)
      : showImportWithoutValues(root, alias, hasBool)
  if (action === "export-common") return exportExternalCommon(root, alias, get("--output"))
  if (action === "export-paired") return exportExternalPairedExchange(root, alias, get("--output"))
  const arm = get("--arm")
  const repeat = parseRepeat(get("--repeat"))
  if ((arm !== "baseline" && arm !== "candidate") || repeat === undefined) throw usage()
  const slot = { case_id: get("--case"), arm, repeat } as const
  if (action === "reserve") return reserveExternal(root, alias, slot, options.get("--retry-reason"))
  const file = get("--file")
  if (!file.startsWith("result=") || file.length <= 7) throw usage()
  return attachExternal(root, alias, slot, get("--external-run-id"), file.slice(7))
}
