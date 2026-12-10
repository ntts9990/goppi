# Reviewed answer exchange refusal vectors

These inputs pair with the G1 golden in
[`../reviewed-answer-exchange/`](../reviewed-answer-exchange/) to test how
`goppi assessment verify-exchange` refuses what it must not accept. The
[reviewed exchange profile](../../../docs/OPERATOR_ANSWER_EXCHANGE_PROFILE.md) defines the
behavior; this table only names the inputs. Every refusal exits `3` and reports its reason in
`data.failure_code`. The outer `code` is `COMMAND_INPUT_INVALID` for an input the caller can fix
and `COMMAND_FAILED` when the bytes disagree with the exchange.

Build each exchange directory from exactly the five golden members, mode `0600` in a new `0700`
directory. A Git checkout does not keep private modes, so copy `source-salt.json` into a new `0700`
directory as mode `0600` too; otherwise every successful retained-pair check reports the salt as
P11 does.

| Case | Input | `data.failure_code` | Outer `code` |
| --- | --- | --- | --- |
| P3 | `--source` without `--source-salt` | `REVIEWED_ANSWER_VERIFY_SOURCE_PAIR_INCOMPLETE` | `COMMAND_INPUT_INVALID` |
| P4 | `--source-salt` without `--source` | `REVIEWED_ANSWER_VERIFY_SOURCE_PAIR_INCOMPLETE` | `COMMAND_INPUT_INVALID` |
| P5 | Retained answer with one byte changed at the same length | `REVIEWED_ANSWER_VERIFY_SOURCE_MISMATCH` | `COMMAND_FAILED` |
| P6 | A private salt directory from another export | `REVIEWED_ANSWER_VERIFY_SOURCE_SALT_MISMATCH` | `COMMAND_FAILED` |
| P7 | [`short-source-salt/`](short-source-salt/) copied privately: a well-formed record with a 16-byte salt. Any salt file not in that exact canonical form, such as a pretty-printed or malformed one, gets the same code; a well-formed record from another export is P6 | `REVIEWED_ANSWER_VERIFY_SOURCE_SALT_INVALID` | `COMMAND_INPUT_INVALID` |
| P8 | The golden `source-salt.json` added to the exchange directory as a sixth file | `REVIEWED_ANSWER_VERIFY_INPUT_INVALID` | `COMMAND_INPUT_INVALID` |
| P9 | One byte of `assessment.json` changed, with or without the retained pair | `REVIEWED_ANSWER_VERIFY_EXCHANGE_INVALID` | `COMMAND_FAILED` |
| P10 | [`g0-wire/`](g0-wire/), the superseded G0 exchange, with or without the retained pair | `REVIEWED_ANSWER_VERIFY_EXCHANGE_INVALID` | `COMMAND_FAILED` |

P11 is a reported finding, not a refusal. With the golden salt in a `0755` directory as a `0644`
file, verify exits `0` with `source_check: "matched_source_commitment"` and
`source_salt_privacy_status: "private_defaults_differ"`. Anyone who can read the salt can test
guesses about the answer, so narrow the directory to `0700` and the file to `0600`. Any mode other
than those defaults is reported the same way, stricter ones included.

`g0-wire/` holds, byte for byte, the five members of the superseded G0 golden; its `manifest.json`
has SHA-256 `c8154473e4bd6483433eadd918ec58c56bb88c366f5090e6abcf7a77a63b4b8d`. Its
`assessment.json` records the synthetic answer's plain SHA-256 and byte length, which is the
disclosure that G1 removed. Never use that shape for real data. The G0 `ume1-schema.json` holds the
former underwrite-named bytes of the schema described in [third-party notices](../../../THIRD_PARTY_NOTICES.md).

The JSON files here are excluded from Biome formatting, because their exact bytes are the vectors.
The portable verification tests check P3 to P11. The installed-package test runs every case
through the packed CLI and checks each outer code; every verify run there, successful or refused,
must keep the answer, the salt and both paths off stdout and stderr. Both suites simulate P6
without a second export: they compute the documented commitment for the same answer with another
salt.
