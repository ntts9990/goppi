import { z } from "zod"

import type { ApplicationCommandRequest } from "../../command-contracts.js"
import { ApplicationError } from "../../errors.js"
import { parseRequiredOptions } from "../../required-options.js"
import {
  attachStagedExternal,
  declareStagedExternal,
  gateStagedExternal,
  gradeStagedExternal,
  reserveStagedExternal,
  reviewStagedExternal,
  showStagedExternal,
} from "./staged.js"
import { exportExternalStagedExchange } from "./staged-exchange-export.js"

const usage = () => new ApplicationError("CLI_USAGE_INVALID", { command: "external" })
const stage = z.enum(["same_batch", "held_in", "held_out"])

/** Only plain decimal text, so that an empty shell variable does not mean repeat 0. */
export const parseRepeat = (text: string): number | undefined =>
  /^(?:0|[1-9][0-9]*)$/u.test(text) ? Number(text) : undefined

export async function executeStagedCommand(request: ApplicationCommandRequest) {
  const [action, ...input] = request.args
  if (
    request.host.kind !== "cli" &&
    (request.host.kind !== "pi_extension" || action !== "staged-show")
  )
    throw usage()
  const bool =
    action === "staged-grade"
      ? "--close-unattached"
      : action === "staged-show"
        ? "--include-slots"
        : undefined
  const hasBool = bool !== undefined && input.includes(bool)
  if (bool !== undefined && input.filter((item) => item === bool).length > 1) throw usage()
  const args = bool === undefined ? input : input.filter((item) => item !== bool)
  const required =
    action === "staged-declare"
      ? ["--spec"]
      : action === "staged-review"
        ? ["--import", "--declaration"]
        : action === "staged-reserve"
          ? ["--import", "--stage", "--case", "--arm", "--repeat"]
          : action === "staged-attach"
            ? ["--import", "--stage", "--case", "--arm", "--repeat", "--external-run-id", "--file"]
            : action === "staged-grade" || action === "staged-gate"
              ? ["--import", "--stage"]
              : action === "staged-show"
                ? ["--import"]
                : action === "staged-export"
                  ? ["--import", "--output", "--assignment-salt-output"]
                  : undefined
  if (required === undefined) throw usage()
  const allowed =
    action === "staged-reserve" && args.includes("--retry-reason")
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
  if (action === "staged-declare") return declareStagedExternal(root, get("--spec"))
  const alias = get("--import")
  if (action === "staged-review") return reviewStagedExternal(root, alias, get("--declaration"))
  if (action === "staged-show") return showStagedExternal(root, alias, hasBool)
  if (action === "staged-export")
    return exportExternalStagedExchange(
      root,
      alias,
      get("--output"),
      get("--assignment-salt-output"),
    )
  const basis = stage.safeParse(get("--stage"))
  if (!basis.success) throw usage()
  if (action === "staged-grade") return gradeStagedExternal(root, alias, basis.data, hasBool)
  if (action === "staged-gate") return gateStagedExternal(root, alias, basis.data)
  const arm = get("--arm")
  const repeat = parseRepeat(get("--repeat"))
  if ((arm !== "baseline" && arm !== "candidate") || repeat === undefined) throw usage()
  const slot = { stage: basis.data, case_id: get("--case"), arm, repeat } as const
  if (action === "staged-reserve")
    return reserveStagedExternal(root, alias, slot, options.get("--retry-reason"))
  const file = get("--file")
  if (!file.startsWith("result=") || file.length <= 7) throw usage()
  return attachStagedExternal(root, alias, slot, get("--external-run-id"), file.slice(7))
}
