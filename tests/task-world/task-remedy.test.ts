import { afterEach, describe, expect, it, vi } from "vitest"

import { type TaskFailure, taskRemedy } from "../../src/application/task-world/task-remedy.js"
import * as texts from "../../src/application/task-world/task-remedy-text.js"
import type { PrivateJsonInputReason } from "../../src/cli/private-json-input.js"
import {
  TaskWorldExecutorRefusalReasonSchema,
  TaskWorldPatchIneligibilitySchema,
} from "../../src/contracts/task-world-attempt-evaluation.js"
import { TASK_WORLD_PI_EXPECTED_VERSION } from "../../src/contracts/task-world-execution.js"
import { TaskWorldHostAuthorizationUnknownCauseSchema } from "../../src/contracts/task-world-host-authorization.js"
import {
  TaskWorldAttemptOutcomeSchema,
  TaskWorldExecutionGateSchema,
} from "../../src/contracts/task-world-task.js"

// The application cannot name the CLI's private file reasons, so their coverage is typed here.
texts.GRANT_FILE_REMEDIES satisfies Record<PrivateJsonInputReason, texts.RemedyText>

function sentences(value: unknown): texts.RemedyText[] {
  if (typeof value !== "object" || value === null) return []
  if ("en" in value && "ko" in value) return [value as texts.RemedyText]
  return Object.values(value).flatMap(sentences)
}

const all = sentences({ ...texts })

function english(failure: Partial<TaskFailure> & Pick<TaskFailure, "action" | "code">): string {
  vi.stubEnv("LC_ALL", "C")
  return taskRemedy({ refused: false, ...failure })
}
const refusedRun = (code: string, rest: Partial<TaskFailure> = {}) =>
  english({ action: "run", code, refused: true, ...rest })
const dispatchedRun = (code: string, rest: Partial<TaskFailure> = {}) =>
  english({ action: "run", code, ...rest })
const evaluation = (code: string, rest: Partial<TaskFailure> = {}) =>
  english({ action: "evaluate", code, ...rest })

afterEach(() => {
  vi.unstubAllEnvs()
})

describe("task remedies", () => {
  it("writes each remedy as one line of at most two sentences in both languages", () => {
    expect(all.length).toBeGreaterThan(150)
    for (const { en, ko } of all) {
      expect(en).toMatch(/^[ -~]+\.$/u)
      expect(ko).toMatch(/[가-힣]/u)
      for (const text of [en, ko]) {
        // One line, without an absolute path or an issue number.
        expect(text).not.toMatch(/[\r\n]|(?:^|[\s"'(=])\/\w|#[0-9]/u)
        expect(text.match(/\.(?= |$)/gu)?.length ?? 0).toBeLessThanOrEqual(2)
      }
      // Options, field names and commands are the same words in both languages. `goppi task create`
      // may be left out where the sentence already says to create a new task.
      const names = (text: string) =>
        new Set(text.match(/goppi task (?!create)[a-z]+|--[a-z-]+|[a-z]+(?:_[a-z]+)+/gu) ?? [])
      expect(names(ko), en).toEqual(names(en))
    }
  })

  it("has a sentence of its own for every known code", () => {
    const fallback = texts.RUN_FALLBACK_REMEDY.en
    for (const outcome of TaskWorldAttemptOutcomeSchema.options)
      if (outcome !== "completed") expect(dispatchedRun(outcome, { outcome })).not.toBe(fallback)
    for (const gate of TaskWorldExecutionGateSchema.options)
      if (gate !== "attempt_recorded") expect(dispatchedRun(gate)).not.toBe(fallback)
    for (const cause of TaskWorldHostAuthorizationUnknownCauseSchema.options)
      expect(refusedRun("authorization_state_unknown", { cause, location: ".local" })).toBe(
        texts.HOST_STATE_REMEDIES[cause].en,
      )
    for (const code of TaskWorldPatchIneligibilitySchema.options)
      expect(evaluation(code)).toBe(texts.EVALUATE_REMEDIES[code].en)
    // The stored note of a test that did not start and the executor's own answer read the same.
    for (const code of TaskWorldExecutorRefusalReasonSchema.options) {
      expect(evaluation(code)).toBe(texts.EVALUATE_DOCKER_REMEDIES[code].en)
      expect(evaluation(code.toUpperCase())).toBe(evaluation(code))
    }
  })

  it("chooses the sentence of a refusal by its cause", () => {
    expect(refusedRun("grant_file_invalid", { cause: "mode_not_private" })).toContain("chmod 600")
    expect(refusedRun("grant_file_invalid", { cause: "json_invalid" })).toContain("by hand")
    expect(refusedRun("grant_file_invalid", { cause: "not_known" })).toBe(
      texts.RUN_REFUSAL_REMEDIES.grant_invalid.en,
    )
    expect(refusedRun("host_unsupported", { cause: "engine_api_refused" })).toContain("1.44")
    // Without a cause the account or platform has no host state; Docker was not asked yet.
    expect(refusedRun("host_unsupported")).toBe(texts.HOST_REMEDIES.platform_unsupported.en)
    expect(refusedRun("workspace_roster_refused", { cause: "git_alias" })).toContain(".git")
    // The person builds the Pi image, and another build can give another value.
    for (const code of ["pi_image_unavailable", "pi_image_mismatch"])
      expect(refusedRun(code)).toMatch(
        /build-and-inspect\.sh again .* equals pi_image_repo_digest .* same command again; if not, create a new task with the new value/u,
      )
    for (const code of ["gateway_image_unavailable", "gateway_image_mismatch"])
      expect(refusedRun(code)).toContain("docker pull with the gateway_image_repo_digest")
    expect(refusedRun("pi_image_mismatch", { reportedImage: true })).toContain(
      "reported_repo_digests",
    )
    expect(refusedRun("pi_version_mismatch")).toContain(TASK_WORLD_PI_EXPECTED_VERSION)
  })

  it("never tells a person to repeat a command whose grant is used", () => {
    for (const code of Object.keys(texts.RUN_REFUSAL_REMEDIES)) {
      const remedy = refusedRun(code, {
        grantConsumption: "consumed",
        nextAction: "resolve_unstarted_claim",
      })
      expect(remedy, code).not.toContain("run the same command again")
      expect(remedy, code).not.toContain("Run the same command again")
    }
    expect(
      refusedRun("grant_already_claimed", {
        grantConsumption: "consumed",
        nextAction: "evaluate_attempt",
      }),
    ).toContain("goppi task evaluate")
    expect(
      refusedRun("attempt_conflict", {
        grantConsumption: "consumed",
        nextAction: "recover_attempt",
      }),
    ).toContain("goppi task recover")
    // Unknown consumption counts as used.
    for (const [code, cause] of [
      ["interrupted", undefined],
      ["host_binding_mismatch", undefined],
      ["authorization_state_unknown", "publication_unsettled"],
    ] as const)
      expect(
        refusedRun(code, { cause, grantConsumption: "unknown", nextAction: "preserve_evidence" }),
      ).toBe(texts.GRANT_UNKNOWN_REMEDY.en)
    expect(refusedRun("host_binding_mismatch", { nextAction: "fix_grant_file" })).toContain(
      "--grant-file",
    )
  })

  it("puts recovery of a dispatched attempt before a new task", () => {
    const unnamed = dispatchedRun("timeout", { outcome: "timeout" })
    expect(unnamed).toMatch(/does not know which one.* workload_timeout_ms/u)
    // The gateway's own deadline names the limit.
    expect(dispatchedRun("timeout", { outcome: "timeout", completionReason: "deadline" })).toBe(
      texts.RUN_PROVIDER_REMEDIES.deadline.en,
    )
    // The same code names the provider's answer when the attempt itself completed.
    expect(dispatchedRun("timeout", { outcome: "completed" })).toContain("provider's status")
    // An agent refused past a budget can keep asking until the time is up: the budget is the cause.
    for (const [completionReason, words] of [
      ["request_limit_reached", "max_gateway_requests"],
      ["normalized_request_bytes", "max_gateway_request_bytes"],
      ["oversize", "smaller tasks"],
      ["deadline", "workload_timeout_ms"],
    ] as const)
      expect(dispatchedRun("timeout", { outcome: "timeout", completionReason })).toContain(words)
    expect(dispatchedRun("DOCKER_UNAVAILABLE")).toContain("goppi task create")
    expect(dispatchedRun("DOCKER_UNAVAILABLE", { nextAction: "recover_attempt" })).toContain(
      "goppi task recover",
    )
    expect(dispatchedRun("STORAGE_FAILED", { nextAction: "wait_for_attempt" })).toMatch(/^Wait /u)
    expect(dispatchedRun("STOP_UNCONFIRMED", { nextAction: "recover_attempt" })).toContain(
      "may still run",
    )
  })

  // The provider error is on the status line, so the remedy must speak about the same error.
  it("names the provider error of an attempt that then waited until its time was up", () => {
    const timedOut = (rest: Partial<TaskFailure>) =>
      dispatchedRun("timeout", { outcome: "timeout", ...rest })
    for (const providerStatus of [302, 400, 401, 402, 404, 408, 413, 429, 503])
      expect(timedOut({ completionReason: "http_status", providerStatus })).toBe(
        dispatchedRun(`http_${providerStatus}`, { outcome: "completed", providerStatus }),
      )
    for (const contactReason of [
      "tunnel_refused",
      "tls_failed",
      "timeout",
      "closed_before_headers",
    ])
      expect(timedOut({ completionReason: "contact_unknown_after_forward", contactReason })).toBe(
        dispatchedRun("contact_unknown_after_forward", { outcome: "completed", contactReason }),
      )
    expect(timedOut({ completionReason: "malformed_stream", providerStatus: 200 })).toBe(
      texts.RUN_PROVIDER_REMEDIES.malformed_stream.en,
    )
    // An answer from the provider is no reason for the end.
    expect(timedOut({ providerStatus: 200 })).toBe(texts.RUN_OUTCOME_REMEDIES.timeout.en)
  })

  // The gateway withholds an answer that holds the key, whatever its status.
  it("says first to replace a key that the provider's answer contained", () => {
    const shown = texts.RUN_PROVIDER_REMEDIES.credential_withheld.en
    const completionReason = "credential_withheld"
    for (const [code, providerStatus] of [
      ["http_401", 401],
      ["http_503", 503],
      ["credential_withheld", 200],
    ] as const)
      expect(dispatchedRun(code, { outcome: "completed", completionReason, providerStatus })).toBe(
        shown,
      )
    expect(dispatchedRun("timeout", { outcome: "timeout", completionReason })).toBe(shown)
    // What may still run is stopped first.
    for (const code of ["http_401", "STOP_UNCONFIRMED", "CONCLUSION_PENDING"])
      expect(dispatchedRun(code, { completionReason, nextAction: "recover_attempt" })).toContain(
        "goppi task recover",
      )
  })

  it("asks for a new task with the new image once the grant is used", () => {
    for (const code of ["IMAGE_UNAVAILABLE", "IMAGE_IDENTITY_MISMATCH"])
      expect(dispatchedRun(code)).toMatch(
        /build-and-inspect\.sh again .* create a new task whose pi_image_repo_digest is the value/u,
      )
  })

  it("keeps a person's own work and looks before it widens the scope", () => {
    expect(evaluation("task_workspace_changed")).toMatch(/^If you .* first copy .* Then undo/u)
    expect(evaluation("scope_violation")).toMatch(/Scope violations.* only the paths/u)
  })

  it("asks for a new task only where another evaluation cannot work", () => {
    for (const code of ["container_identity_mismatch", "attempt_conflict"]) {
      expect(evaluation(code)).toContain("goppi task evaluate again")
      expect(evaluation(code)).not.toContain("new task")
    }
  })

  it("names what a live run checks again before the agent starts", () => {
    // A live copy is never mounted, so file sharing explains this code only for an evaluation.
    expect(dispatchedRun("INPUT_BINDING_MISMATCH")).toMatch(/^The grant expired, .* changed/u)
    expect(evaluation("INPUT_BINDING_MISMATCH")).toContain("file sharing")
  })

  it.each([
    ["http_400", "max_completion_tokens"],
    ["http_408", "provider's status"],
    ["http_413", "--include"],
    ["http_401", "key"],
    ["http_403", "key"],
    ["http_404", "endpoint"],
    ["http_429", "usage limit"],
    ["http_302", "redirect"],
    ["http_503", "provider's status"],
    ["http_418", "Look up this HTTP code"],
  ])("explains %s", (code, words) => {
    expect(dispatchedRun(code, { outcome: "completed" })).toContain(words)
  })

  it("says to evaluate again only while the test has no final state", () => {
    const codes = ["interrupted_sigint", "interrupted_sigterm", "evaluation_incomplete", "ABORTED"]
    for (const code of codes) {
      for (const acceptanceRun of ["not_run", "in_progress", null])
        expect(evaluation(code, { acceptanceRun })).toMatch(/^Run the same goppi task evaluate/u)
      expect(evaluation(code, { acceptanceRun: "unknown" })).toContain("stays unknown")
      for (const acceptanceRun of [
        "observed_accept_local_unverified",
        "observed_reject",
        "apply_failed",
      ])
        expect(evaluation(code, { acceptanceRun })).toContain("goppi task result --human")
    }
    // A final state replaces no sentence that names something else.
    expect(evaluation("scope_violation", { acceptanceRun: "unknown" })).toContain("--include")
  })

  it("tells how to retry an unobserved start across both exercise and judge stages", () => {
    for (const acceptanceRun of ["not_run", "in_progress"] as const) {
      const en = evaluation("evaluation_infrastructure_unobserved", { acceptanceRun })
      expect(en).toContain("Check that Docker runs without errors")
      expect(en).toContain("goppi task evaluate")
      expect(en).toContain("at most three start attempts")
      expect(en).toContain("not run a second time")
      vi.stubEnv("LC_ALL", "ko_KR.UTF-8")
      const ko = taskRemedy({
        action: "evaluate",
        code: "evaluation_infrastructure_unobserved",
        refused: false,
        acceptanceRun,
      })
      expect(ko).toContain("Docker")
      expect(ko).toContain("세 번까지")
      expect(ko).toContain("다시 실행하지 않습니다")
    }
  })

  it("names the reach and the mode of unsafe or damaged host state", () => {
    const state = (cause: string, location?: string) =>
      refusedRun("authorization_state_unknown", { cause, location })
    const root = ".local/state/goppi/authorizations"
    for (const location of [root, `${root}/key`, `${root}/records`])
      expect(state("host_state_unsafe", location)).toContain("chmod 700")
    for (const location of [".local", ".local/state/goppi"])
      expect(state("host_state_unsafe", location)).toContain("chmod go-w")
    for (const location of [undefined, "."])
      expect(state("host_state_unsafe", location)).toContain("Check that your home directory")
    // Beside the key every task of the account is refused; beside a record only this one.
    expect(state("publication_residue", `${root}/key`)).toBe(state("key_unavailable"))
    expect(state("publication_residue", `${root}/records/ab/abcd`)).toContain("create a new task")
  })

  it("names the refusal of a first request that never left the gateway", () => {
    expect(
      dispatchedRun("provider_not_contacted", {
        outcome: "completed",
        completionReason: "request_bytes",
      }),
    ).toContain("max_gateway_request_bytes")
    expect(dispatchedRun("provider_not_contacted", { outcome: "completed" })).toContain(
      "pi_image_repo_digest",
    )
  })

  it("points to the record only where it holds what the sentence names", () => {
    expect(all.filter(({ en }) => /\b(?:in|from) the record\b/u.test(en))).toEqual([
      texts.HOST_STATE_REMEDIES.host_state_unsafe,
      texts.PRIVATE_HOST_STATE_REMEDY,
      texts.REPORTED_IMAGE_REMEDIES.pi_image_mismatch,
      texts.REPORTED_IMAGE_REMEDIES.gateway_image_mismatch,
    ])
  })

  it("answers a code it does not know with a general step", () => {
    for (const code of ["new_reason", "constructor", "__proto__", "http_999999", ""]) {
      expect(dispatchedRun(code)).toBe(texts.RUN_FALLBACK_REMEDY.en)
      expect(refusedRun(code)).toBe(texts.RUN_FALLBACK_REMEDY.en)
      expect(evaluation(code)).toBe(texts.EVALUATE_REMEDIES.evaluation_incomplete.en)
      expect(english({ action: "check", code })).toBe(texts.SHARED_REMEDIES.check.output_invalid.en)
    }
  })
})
