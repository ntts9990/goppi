import type { RatchetLedgerSpec } from "./ratchet-ledger.js"

/**
 * The static ratchet ledgers `architecture:check` judges, by ID. Each file has the shared format of
 * `ratchet-ledger.ts`; the detectors stay with their policy, and these entries say how each rule is
 * judged and which fields a ledger may use. Rule names are written here, not imported, so reading
 * the registry loads no detector; each detector's tests check that its names match.
 */
export const ratchetLedgers = {
  /**
   * The violation store of the r12 kind matrix (C0-e): forbidden downward and feature-to-feature
   * dependencies not yet removed, one entry per file edge. Each edge expires with the slice that
   * removes it: its WP-C4 group (maintainer decision (2026-11-16)).
   */
  target_module_frozen_edges: {
    ledger: "target_module_frozen_edges",
    path: "tests/architecture/target-module-frozen-edges.json",
    rules: {
      forbidden_kind_dependency: "present",
      unfrozen_feature_dependency: "present",
      upward_kind_dependency: "hard",
    },
    until: ["C4.1", "C4.2", "C4.3", "C4.4"],
  },
  /**
   * A verdict for each src file no import chain from a build entry reaches (WP-C0.4), with a reason
   * code `source-reachability.ts` verifies.
   */
  source_reachability: {
    ledger: "source_reachability",
    path: "tests/architecture/source-reachability.json",
    rules: { unreachable_from_build: "present" },
    reasons: "code",
  },
  /**
   * The copies of each identifier grammar outside its owners (C2-b): exceptions by design and the
   * deferred copies each C2-b slice removes. The debt stays pinned at 41 copies until C0-f (42
   * until AX-1 removed the MCP failure code copy); lower the pin as slices remove copies, never
   * raise it.
   */
  identifier_grammar_copies: {
    ledger: "identifier_grammar_copies",
    path: "tests/architecture/identifier-grammar-copies.json",
    rules: {
      path_segment: "exact",
      proposal_id: "exact",
      colon_token: "exact",
      open_colon_token: "exact",
      task_world_task_id: "exact",
      task_world_test_id: "exact",
      task_world_pi_attempt_id: "exact",
      task_world_attempt_acceptance_id: "exact",
      task_world_calibration_attempt_id: "exact",
      task_world_test_sidecar_attempt_id: "exact",
      evolve_block_id: "exact",
      redacted_failure_code: "exact",
      explore_case_reference: "exact",
      executor_environment_name: "exact",
      executor_reserved_environment_prefix: "exact",
      recorded_environment_name: "exact",
      cause_code: "exact",
      task_world_executor_code: "exact",
      git_case_id: "exact",
      application_failure_code: "exact",
      candidate_export_name: "exact",
      multi_part_kebab_id: "exact",
      workspace_leaf_any_namespace: "exact",
      workspace_baseline_leaf_any_namespace: "exact",
      workspace_leaf_hex_namespace: "exact",
      image_reference_without_space_or_at: "exact",
      image_reference_lowercase: "exact",
      image_reference_without_space: "exact",
      image_reference_digest_suffix: "exact",
      grammar_owner_once: "hard",
    },
    until: ["design", "C2-b-1b", "C2-b-2", "C2-b-3", "C2-b-4"],
    pinned: { count: 41, scope: "debt" },
  },
  /**
   * Source text occurrences outside each byte or call rule's owner (E4a-0c). The ledger stays
   * pinned at 29 entries and 38 occurrences until C0-f; lower the pins as entries go, never raise
   * them.
   */
  source_patterns: {
    ledger: "source_patterns",
    path: "tests/architecture/source-pattern-allowlist.json",
    rules: {
      text_decoder: "exact",
      lossy_utf8_decoding: "exact",
      output_cap_from_text_length: "exact",
      child_process_text_encoding: "exact",
    },
    until: ["design", "C3 증거 판독 exact-or-absent"],
    pinned: { entries: 27, count: 34, scope: "all" },
  },
  /** The files under tests/ that still spell the macOS temporary root, as path data (CI-1). */
  test_temporary_root: {
    ledger: "test_temporary_root",
    path: "tests/architecture/test-temporary-root.json",
    rules: { macos_temporary_root_literal: "exact" },
    until: ["design"],
  },
} as const satisfies Readonly<Record<string, RatchetLedgerSpec>>
