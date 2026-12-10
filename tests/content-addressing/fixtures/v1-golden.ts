const DIGEST_A = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
const DIGEST_B = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
const DIGEST_C = "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

export const V1_DIGEST_PARTS_INPUT = ["goppi:fixture", "π", "\u0000", "ab"] as const
export const V1_DIGEST_PARTS =
  "sha256:461a47c11fffaf7bd1ea8a75bbead095fc69298429994363d6f38748819c6e66"

export const V1_SPLIT_POLICY = {
  schema: "goppi.split_policy.v1",
  algorithm: "sha256_threshold_v1",
  salt: "goppi-evalset-v1",
  confirm_fraction: 0.5,
} as const

export const V1_SPLIT_POLICY_DIGEST =
  "sha256:4dcc0348eafb32d6c6706ddf1fdd4752bfbd75dc855ca37bb487176082849c26"

const V1_HARNESS_MANIFEST = {
  system_prompt: DIGEST_A,
  tool_descriptions: DIGEST_A,
  tool_implementations: DIGEST_A,
  middleware: DIGEST_A,
  skills: DIGEST_A,
  subagents: DIGEST_A,
  memory: DIGEST_A,
} as const

export const V1_EVALSET_INPUT = {
  schema: "goppi.evalset.v1",
  evalset_id: "goppi-v1-golden",
  created_at: "2026-08-26T09:00:00Z",
  purpose: "development",
  classification: "synthetic_fixture",
  reporting: { benchmark_claims: "prohibited" },
  split_policy: V1_SPLIT_POLICY,
  cases: [
    {
      case_id: "case-001",
      family: "synthetic-contract",
      instruction: "Complete synthetic task case-001.",
      verifier: {
        verifier_id: "synthetic-exit-code-v1",
        verifier_digest: DIGEST_A,
        outcome: "binary",
        deterministic: true,
      },
      budget: { max_steps: 20, max_tokens: 10_000, max_cost_usd: 5, timeout_ms: 60_000 },
      source: {
        kind: "synthetic",
        reference: "non-benchmark/case-001",
        content_digest: DIGEST_B,
      },
      content_digest: DIGEST_C,
    },
    {
      case_id: "case-002",
      family: "synthetic-contract",
      instruction: "Complete synthetic task case-002.",
      verifier: {
        verifier_id: "synthetic-exit-code-v1",
        verifier_digest: DIGEST_A,
        outcome: "binary",
        deterministic: true,
      },
      budget: { max_steps: 20, max_tokens: 10_000, max_cost_usd: 5, timeout_ms: 60_000 },
      source: {
        kind: "synthetic",
        reference: "non-benchmark/case-002",
        content_digest: DIGEST_B,
      },
      content_digest: DIGEST_C,
    },
  ],
  content_digest: "sha256:293cbffd6f12e128aa5fd06e6b7c774400bdfdeade1e246ed6c510c86b5b46fe",
} as const

export const V1_EVALSET_DIGEST =
  "sha256:293cbffd6f12e128aa5fd06e6b7c774400bdfdeade1e246ed6c510c86b5b46fe"
export const V1_ASSIGNMENT_DIGEST =
  "sha256:0b73844cfb9134453955066839091fd8a65b65b39aab24340354c4b4e0dbdda5"

export const V1_PARTITION_RECEIPT = {
  schema: "goppi.evalset_partition.v1",
  evalset_digest: V1_EVALSET_DIGEST,
  split_policy_digest: V1_SPLIT_POLICY_DIGEST,
  assignment_digest: V1_ASSIGNMENT_DIGEST,
  policy: V1_SPLIT_POLICY,
  assignments: [
    { case_id: "case-001", split: "explore" },
    { case_id: "case-002", split: "confirm" },
  ],
  explore_case_ids: ["case-001"],
  confirm_case_ids: ["case-002"],
} as const

export const V1_APPROVED_PILOT_DRAFT_DIGEST =
  "sha256:8bd817d0ea03268f7a10a3931a7797726077ac2f924b8f6dc5d3d74ffbe0800d"
export const V1_APPROVAL_RECEIPT_DIGEST =
  "sha256:026d22828ba4b8b2991209adb1823b2294545049eec52a5cefa5fbd3a5506383"
export const V1_APPROVAL_RECEIPT_BYTES =
  '{"assignment_digest":"sha256:37782d7eb8d0d61275d909d49c269abe927ec6448830deb70c4d6e184a1fc17c","case_ids":["pilot-001","pilot-002","pilot-003","pilot-004","pilot-005","pilot-006","pilot-007","pilot-008"],"content_digest":"sha256:026d22828ba4b8b2991209adb1823b2294545049eec52a5cefa5fbd3a5506383","decided_at":"2026-08-27T12:00:00.000Z","decision":"approved","draft_digest":"sha256:8bd817d0ea03268f7a10a3931a7797726077ac2f924b8f6dc5d3d74ffbe0800d","evalset_digest":"sha256:15c4672377cf8705eb3d5dd74890eae1c9763b1e23b6ad4f2d96fe0808411af2","leakage_checklist":{"no_hidden_verifier_in_authoring":true,"no_solution_diffs":true,"private_confirm_separated":true,"split_fixed_before_candidate_results":true},"reviewer_id":"reviewer-42","schema":"goppi.evalset_approval_receipt.v1"}\n'

export const V1_APPROVED_PILOT_STORED_BYTES_SHA256 = {
  draft: "sha256:966fa22baae3dfece739f08934b02284b889fdeca91ea95bf5fb55b151bf5f5c",
  evalset: "sha256:1ab956bf100ec1e237f2d80df9bea21a775d658e143f4d5e6aea5b23e5611370",
  approval: "sha256:6d5315cffaf1fd4b6c2f68792614aedbcbd2511b414c341716a72ddc286313ca",
  partition: "sha256:a87fdbee8740dbd404e49262677d08f74f8d93f73de66322fe0493214a81d3a4",
  authoring: "sha256:85defa60bc51967c6eafbc6f5fca403c0cc42c1fc87fed4bef0bf7b6e99de7ca",
} as const

export const V1_REVIEWED_EXPLORE_CASE_IDS = [
  "pilot-001",
  "pilot-002",
  "pilot-003",
  "pilot-004",
  "pilot-005",
  "pilot-006",
  "pilot-008",
] as const

export const V1_PI_TRACE_CONTEXT = {
  case_id: "case-pi-001",
  variant_id: "candidate",
  split: "held_out",
  run_id: "run-pi-001",
  config_digest: DIGEST_A,
  agent_digest: DIGEST_B,
  harness_manifest: V1_HARNESS_MANIFEST,
} as const

export const V1_PI_JSON_EVENTS = [
  {
    observed_at_unix_nano: "100",
    event: {
      type: "session",
      version: 3,
      id: "session-001",
      timestamp: "2026-08-26T10:00:00.000Z",
      cwd: "/private/repository",
    },
  },
  { observed_at_unix_nano: "101", event: { type: "agent_start" } },
  { observed_at_unix_nano: "102", event: { type: "turn_start" } },
  {
    observed_at_unix_nano: "103",
    event: {
      type: "message_start",
      message: { role: "assistant", content: [{ type: "text", text: "raw-assistant-secret" }] },
    },
  },
  {
    observed_at_unix_nano: "104",
    event: {
      type: "message_update",
      usage: {
        input: 11,
        output: 1,
        cacheRead: 2,
        cacheWrite: 3,
        cacheWrite1h: 1,
        reasoning: 4,
        totalTokens: 17,
        cost: { input: 0.1, output: 0.2, cacheRead: 0.01, cacheWrite: 0.02, total: 0.33 },
      },
      assistantMessageEvent: { type: "text_delta", delta: "streaming-secret" },
    },
  },
  {
    observed_at_unix_nano: "105",
    event: {
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "raw-final-secret" }],
        api: "openai-responses",
        provider: "openai",
        model: "model-id",
        usage: {
          input: 11,
          output: 7,
          cacheRead: 2,
          cacheWrite: 3,
          cacheWrite1h: 1,
          reasoning: 4,
          totalTokens: 23,
          cost: { input: 0.1, output: 0.2, cacheRead: 0.01, cacheWrite: 0.02, total: 0.33 },
        },
        stopReason: "stop",
        timestamp: 0,
      },
    },
  },
  {
    observed_at_unix_nano: "106",
    event: {
      type: "tool_execution_start",
      toolCallId: "tool-call-001",
      toolName: "write",
      args: { path: "/private/file", content: "tool-argument-secret" },
    },
  },
  {
    observed_at_unix_nano: "107",
    event: {
      type: "tool_execution_end",
      toolCallId: "tool-call-001",
      toolName: "write",
      result: { content: "tool-result-secret" },
      isError: false,
    },
  },
  {
    observed_at_unix_nano: "108",
    event: { type: "turn_end", message: { role: "user", content: "ignored" }, toolResults: [] },
  },
  {
    observed_at_unix_nano: "109",
    event: {
      type: "agent_end",
      messages: [{ role: "user", content: "raw-agent-end-secret" }],
      willRetry: false,
    },
  },
  { observed_at_unix_nano: "110", event: { type: "agent_settled" } },
] as const

export const V1_NORMALIZED_ADAPTER_TRACE_JSON =
  '{"schema":"goppi.eval_trace.v1","resourceSpans":[{"resource":{"attributes":[{"key":"eval.case_id","value":{"stringValue":"case-pi-001"}},{"key":"eval.run_id","value":{"stringValue":"run-pi-001"}},{"key":"eval.agent.version","value":{"stringValue":"sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}},{"key":"eval.agent.manifest","value":{"stringValue":"{\\"system_prompt\\":\\"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\\",\\"tool_descriptions\\":\\"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\\",\\"tool_implementations\\":\\"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\\",\\"middleware\\":\\"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\\",\\"skills\\":\\"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\\",\\"subagents\\":\\"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\\",\\"memory\\":\\"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\\"}"}},{"key":"eval.config_hash","value":{"stringValue":"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}},{"key":"eval.split","value":{"stringValue":"held_out"}},{"key":"eval.variant_id","value":{"stringValue":"candidate"}}]},"scopeSpans":[{"spans":[{"spanId":"b697ddad02bc65d3db95715610839003","startTimeUnixNano":"103","endTimeUnixNano":"105","attributes":[{"key":"openinference.span.kind","value":{"stringValue":"LLM"}},{"key":"eval.step.id","value":{"stringValue":"pi.assistant.1"}},{"key":"llm.provider","value":{"stringValue":"openai"}},{"key":"llm.model_name","value":{"stringValue":"model-id"}},{"key":"llm.token_count.prompt","value":{"intValue":"11"}},{"key":"llm.token_count.completion","value":{"intValue":"7"}},{"key":"llm.token_count.total","value":{"intValue":"23"}},{"key":"gen_ai.usage.input_tokens","value":{"intValue":"11"}},{"key":"gen_ai.usage.output_tokens","value":{"intValue":"7"}},{"key":"gen_ai.usage.cache_read_tokens","value":{"intValue":"2"}},{"key":"gen_ai.usage.cache_write_tokens","value":{"intValue":"3"}},{"key":"gen_ai.usage.total_tokens","value":{"intValue":"23"}},{"key":"gen_ai.usage.cost.total","value":{"doubleValue":0.33}}]},{"spanId":"40d01743e2c4dc1c11541d8d341db126","startTimeUnixNano":"106","endTimeUnixNano":"107","attributes":[{"key":"openinference.span.kind","value":{"stringValue":"TOOL"}},{"key":"eval.step.id","value":{"stringValue":"pi.tool.1"}},{"key":"tool.name","value":{"stringValue":"write"}},{"key":"goppi.tool.status","value":{"stringValue":"ok"}}]}]}]}]}'
export const V1_TRACE_DIGEST =
  "sha256:319981d3ea0bd1265c4e716760657b7437b6ba3d2058c3cc366c91efc812c3ef"
export const V1_MUTATED_TRACE_DIGEST =
  "sha256:289411798a024ed25e3ee4e2a701c3cd24b4bd45ad3aa5759f40ec0b78849616"

export const V1_VERIFIER_EVIDENCE_DIGEST_INPUT = {
  schema: "goppi.verifier_evidence.v1",
  trace_digest: V1_TRACE_DIGEST,
  evalset_digest: V1_EVALSET_DIGEST,
  split_policy_digest: V1_SPLIT_POLICY_DIGEST,
  assignment_digest: V1_ASSIGNMENT_DIGEST,
  outcomes: [
    {
      schema: "goppi.verifier_outcome.v1",
      case_id: "case-001",
      run_id: "run-001",
      variant_id: "candidate",
      split: "held_in",
      agent: { version: DIGEST_A, manifest: V1_HARNESS_MANIFEST },
      config_hash: DIGEST_B,
      verifier: { verifier_id: "synthetic-exit-code-v1", verifier_digest: DIGEST_A },
      trace_digest: V1_TRACE_DIGEST,
      evalset_digest: V1_EVALSET_DIGEST,
      split_policy_digest: V1_SPLIT_POLICY_DIGEST,
      assignment_digest: V1_ASSIGNMENT_DIGEST,
      outcome: { kind: "binary", value: true },
    },
  ],
} as const

export const V1_VERIFIER_EVIDENCE_DIGEST =
  "sha256:c45e27d7b501a32410ec852a3b321f749d93a993b20a443163861cdbe61b61de"

export const V1_OFFLINE_ASSESSMENT_COMMAND_OUTPUTS = [
  {
    mode: "new_assessment",
    bytes:
      '{"assessment":{"action":"assess_answers","assessment_id":"v1-golden-one-case","cases":[{"case_id":"case-001","disposition":"verifier_binary_true","reason_code":"binary_true","submission_fingerprint":"hmac-sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}],"confirmation_case_access":false,"control_expectations_authenticated":false,"controls":{"controls_matched":2,"controls_mismatched":0,"controls_operational":0,"controls_planned":2,"controls_unstarted":0},"counts":{"binary_false":0,"binary_true":1,"cases_not_provided":0,"cases_planned":1,"count_scope":"terminal_complete","indeterminate":0,"not_started":0,"operational_failure":0,"submissions_provided":1,"unknown":0},"credential_resolver_called":false,"goppi_model_or_provider_port_called":false,"grant_consumed":false,"human_review":"required","merge_authorized":false,"next_command":"goppi evalset inspect-assessment --assessment v1-golden-one-case --human","paired_effect_available":false,"producer_claim":{"id":"golden-agent","version":"v1"},"producer_execution_authenticated":false,"provider_cost_measured":false,"public_projection_digest":"sha256:e4d2c699f4bbb41543ef480fd7d6aab0314f2673f73eb19245d93b637d111f1a","revert_authorized":false,"runner_started_by_goppi":false,"runtime_performance_measured":false,"schema":"goppi.offline_answer_assessment.v1","submission_source":"operator_submitted","terminal_status":"complete","verifier_external_network_or_model_contact":"not_observed","view_state":"terminal"},"invocation":{"mode":"new_assessment","verifier_process_starts":{"completeness":"complete","observed":3,"observed_not_started":0,"unresolved":0}},"schema":"goppi.offline_answer_assessment_command.v1"}',
    digest: "sha256:1c0fd7d70c51fe5a1084051d29ad20acdb16d57e8fab02f4d4ca153e2b3556d0",
  },
  {
    mode: "completed_replay",
    bytes:
      '{"assessment":{"action":"assess_answers","assessment_id":"v1-golden-one-case","cases":[{"case_id":"case-001","disposition":"verifier_binary_true","reason_code":"binary_true","submission_fingerprint":"hmac-sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}],"confirmation_case_access":false,"control_expectations_authenticated":false,"controls":{"controls_matched":2,"controls_mismatched":0,"controls_operational":0,"controls_planned":2,"controls_unstarted":0},"counts":{"binary_false":0,"binary_true":1,"cases_not_provided":0,"cases_planned":1,"count_scope":"terminal_complete","indeterminate":0,"not_started":0,"operational_failure":0,"submissions_provided":1,"unknown":0},"credential_resolver_called":false,"goppi_model_or_provider_port_called":false,"grant_consumed":false,"human_review":"required","merge_authorized":false,"next_command":"goppi evalset inspect-assessment --assessment v1-golden-one-case --human","paired_effect_available":false,"producer_claim":{"id":"golden-agent","version":"v1"},"producer_execution_authenticated":false,"provider_cost_measured":false,"public_projection_digest":"sha256:e4d2c699f4bbb41543ef480fd7d6aab0314f2673f73eb19245d93b637d111f1a","revert_authorized":false,"runner_started_by_goppi":false,"runtime_performance_measured":false,"schema":"goppi.offline_answer_assessment.v1","submission_source":"operator_submitted","terminal_status":"complete","verifier_external_network_or_model_contact":"not_observed","view_state":"terminal"},"invocation":{"mode":"completed_replay","verifier_process_starts":{"completeness":"complete","observed":0,"observed_not_started":0,"unresolved":0}},"schema":"goppi.offline_answer_assessment_command.v1"}',
    digest: "sha256:ffdca2e45132bd5e67621a6084e0290879661279a162dfcd06a237c35d336a05",
  },
  {
    mode: "read_only_inspection",
    bytes:
      '{"assessment":{"action":"inspect_assessment","assessment_id":"v1-golden-one-case","cases":[{"case_id":"case-001","disposition":"verifier_binary_true","reason_code":"binary_true","submission_fingerprint":"hmac-sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}],"confirmation_case_access":false,"control_expectations_authenticated":false,"controls":{"controls_matched":2,"controls_mismatched":0,"controls_operational":0,"controls_planned":2,"controls_unstarted":0},"counts":{"binary_false":0,"binary_true":1,"cases_not_provided":0,"cases_planned":1,"count_scope":"terminal_complete","indeterminate":0,"not_started":0,"operational_failure":0,"submissions_provided":1,"unknown":0},"credential_resolver_called":false,"goppi_model_or_provider_port_called":false,"grant_consumed":false,"human_review":"required","merge_authorized":false,"next_action":"review_terminal_evidence","next_command":null,"paired_effect_available":false,"producer_claim":{"id":"golden-agent","version":"v1"},"producer_execution_authenticated":false,"provider_cost_measured":false,"public_projection_digest":"sha256:e0d07407666fcf5ed78000a750c1bf3599a7ca76301fea6f4ad21683b1188619","revert_authorized":false,"runner_started_by_goppi":false,"runtime_performance_measured":false,"schema":"goppi.offline_answer_assessment.v1","submission_source":"operator_submitted","terminal_status":"complete","verifier_external_network_or_model_contact":"not_observed","view_state":"terminal"},"invocation":{"mode":"read_only_inspection","verifier_process_starts":{"completeness":"complete","observed":0,"observed_not_started":0,"unresolved":0}},"schema":"goppi.offline_answer_assessment_command.v1"}',
    digest: "sha256:d7de83336fdb2c87a829257af3812a958b1f264867bfc4c8dd93b6fe5e4601cd",
  },
] as const
