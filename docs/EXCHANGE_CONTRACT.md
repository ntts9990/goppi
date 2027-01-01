# goppi and eosa exchange contract

goppi and [eosa](https://github.com/ntts9990/eosa) exchange files. This contract is the one
description of those file formats. It lists each format, its schemas, its examples and the SHA-256
of each file.

- The contract index is [`fixtures/exchange-contract/contract.json`](../fixtures/exchange-contract/contract.json).
- goppi keeps the contract, the schemas and the examples.
- eosa imports the same bytes. It pins them by the SHA-256 of `contract.json`.
- Each repository checks the contract in its own CI.

A pass shows that both programs read the recorded examples as the contract says. It does not show
that an evaluation result is correct. It gives no merge or execution authority.

## Formats

Contract version: `1.3.0`. It has the formats that goppi and eosa both handle.

| Format | goppi command | eosa command | Accepted examples | Refused examples |
| --- | --- | --- | --- | --- |
| `baseline-case-exchange.v2` | `goppi run export-baseline` | `eosa audit-baseline` | `mixed`, `cost-unknown`, `declared-cost` | none |
| `paired-run-exchange.v1` | `goppi run export-paired --exchange-format v1` | `eosa audit-trajectory` | `retained`, `incomplete` | none |
| `paired-run-exchange.v2` | `goppi run export-paired --exchange-format v2` | `eosa audit-trajectory` | `retained`, `incomplete`, `complete`, `not-sent` | none |
| `evalset-authoring-exchange.v1` | `goppi evalset export-authoring` | `eosa audit-authoring` | `approved`, `pending` | `missing`, `tampered`, `cross-mismatch` |
| `operator-answer-exchange.v1` | `goppi evalset export-assessment` | `eosa inspect-result` | `partial` | none |
| `paired-binary-common.v1` | `goppi run statistics-paired --input` | `eosa statistics-paired --input` | ten `common-*` inputs | none |
| `paired-binary-common-report.v1` | `goppi run statistics-paired --exchange` | `eosa statistics-paired --exchange` | `report` | none |
| `paired-binary-common.v3` | `goppi run statistics-paired --input` | `eosa statistics-paired --input` | five `common-*` inputs | none |
| `paired-binary-common-report.v3` | `goppi run statistics-paired --exchange` | `eosa statistics-paired --exchange` | `report` | none |
| `paired-run-exchange.v4` | `goppi run export-paired --exchange-format v4` | `eosa check-result` | `tie`, `better`, `worse`, `closed`, `blank`, `reverse`, `equal` | none |
| `paired-binary-common-input.v2` | `goppi assessment paired-grade` | `eosa statistics-paired --input` | `empty-slots`, `reasons` | none |
| `external-paired-exchange.v1` | `goppi external export-paired` | `eosa statistics-paired --external --exchange` | `normal`, `missing`, `unjudged` | none |

A program does not choose between v1 and v3 of the common paired result formats
(`paired-binary-common.v1`/`.v3` and `paired-binary-common-report.v1`/`.v3`). It writes result v3
only if two or more reasons block the result. [Result version 3](STATISTICS_COMMON_REASONS_V3.md)
has the rule. For those v1 and v3 result formats, the input and the policy stay v1, and eosa has a
result v2 that goppi does not write, so the contract does not contain it. External assessments
separately write `paired-binary-common-input.v2` for eosa.

The paired formats (`v1`, `v2`, `v4`, and `external-paired-exchange.v1`) contain two directories,
`paired/` and `trajectory/`, each with its own schema. `paired-run-exchange.v4` also includes a
root `manifest.json` described by `goppi.paired_run_exchange.manifest.v2.schema.json`.

## Schemas

The paths are relative to `fixtures/`.

| Schema | Owner | SHA-256 |
| --- | --- | --- |
| `exchange-contract/schemas/goppi.baseline_case_exchange.v2.schema.json` | goppi | `282a3e045ef14e6116624f036e7d709207e76fcbc814daf4f8d5584bab3ce421` |
| `exchange-contract/schemas/goppi.baseline_case_exchange.v2.extended.schema.json` | goppi | `f251aaaa2bd8ffa01699c2cd211c43dc994d45b6b53ff6f3583c911471363bba` |
| `exchange-contract/schemas/goppi.paired_run_exchange.v1.schema.json` | goppi | `72dd71c70e6677c774643952bdc52f8a26cb34bd36531c5bf1abfd6a76d27ab8` |
| `exchange-contract/schemas/goppi.paired_run_exchange.v2.schema.json` | goppi | `4deb9e768f2e31e198955597a78a10dada2da9acbbe712a5c498af198ebc553e` |
| `exchange-contract/schemas/goppi.paired_run_exchange.v2.extended.schema.json` | goppi | `97cdae9b91f245ad6562d4fcb816fbfd480c073f1d37d1b7db067a364e74ce54` |
| `exchange-contract/schemas/goppi.paired_trajectory_exchange.v1.schema.json` | goppi | `deb84e4b465302e143e5f9b583fd429fac3fb18b69fbeac7414366fce5dcf6ea` |
| `exchange-contract/schemas/goppi.paired_trajectory_exchange.v2.schema.json` | goppi | `e322cf973985ce4ebc9b9d645f2ac3e73f0969d6b3f0be056a9294e0fb3e533d` |
| `exchange-contract/schemas/goppi.evalset_authoring_exchange.v1.schema.json` | goppi | `5989eb8fe0a09120d8e4c602feb15a86b6ebc95e50aebbec65eac0643221c4ae` |
| `conformance/operator-answer-exchange/schema.json` | goppi | `7622dade4a321965250013432de9d194aae9a61c2509a57692168fb977468341` |
| `conformance/operator-answer-exchange/ume1-schema.json` | eosa | `871b3967641728aae20974368e382fb1b571b1432b873e704ad1aae52e645245` |
| `exchange-contract/schemas/goppi_eosa.paired_binary_common_input.v1.schema.json` | eosa | `cd657c44bebe2fcc4ebb407070fcf0fb68ddf5938f3d403d177308c7fadc3446` |
| `exchange-contract/schemas/goppi_eosa.paired_binary_common_policy.v1.schema.json` | eosa | `5f0137ef9815c425215c2f89835ec4cc46dee6904c893fe9351a9dcdc79beba7` |
| `exchange-contract/schemas/goppi_eosa.paired_binary_common_result.v1.schema.json` | eosa | `a5dc696454b729a1cea46ccd2eb859227db5a9663c6ce34f67ad747656d8df86` |
| `exchange-contract/schemas/goppi_eosa.paired_binary_common_report.v1.schema.json` | eosa | `c60206995cd9e6cc27aab4aa08c6d2d057c853bbf662d5e335e71d48ca444cfa` |
| `exchange-contract/schemas/goppi_eosa.paired_binary_common_result.v3.schema.json` | eosa | `ff2a71c1dda0464cdb4dfb2d83a204d5bbc16084bbf881cb9f060219ec3aaf2e` |
| `exchange-contract/schemas/goppi_eosa.paired_binary_common_report.v3.schema.json` | eosa | `8cbbf3bb9a7d00053cb9aa9e78e3c671c2396e747b339d21edd8fa96ac5dfb7b` |
| `exchange-contract/schemas/goppi.paired_run_exchange.v4.schema.json` | goppi | `ad324788b915bfdf0c8b8b1e8dd2d09ed70c41ab3cd68cd4e850f2c6b13bd561` |
| `exchange-contract/schemas/goppi.paired_run_exchange.manifest.v2.schema.json` | goppi | `f8bd90f5b56f8d0bf60c849597048f570c3409e14197dcacbc7b88ab49788400` |
| `exchange-contract/schemas/goppi_eosa.paired_binary_common_input.v2.schema.json` | eosa | `d534602ab97c084f229167e2658ca893496bc1c6be100381f37c4b2b5411625a` |
| `exchange-contract/schemas/goppi.external_paired_exchange.v1.schema.json` | goppi | `5ee0e96f5568e2196d729b828311c1eb60111fc6a7e70a0da0d885f5ec921609` |
| `exchange-contract/schemas/goppi.external_trajectory_exchange.v1.schema.json` | goppi | `0396e13adaa6510eb4eb3fe543f581f2bfc747f0538390d8515a69afd6341d92` |

The owner repository changes the schema first. eosa checks that its own schema files are equal to
the copies in the contract.

### Extended schemas

Two v2 formats have a base schema and an extended schema. The base schema keeps the bytes of
contract `1.0.0`. The extended schema accepts more values:

| Format | Value | Meaning |
| --- | --- | --- |
| `paired-run-exchange.v2` | `thinking_level: null` with `thinking_level_source: "not_sent"` | goppi did not put a thinking level in the request |
| `baseline-case-exchange.v2` | `usage.status: "cost_unknown"` | The row has its tokens, but its cost is unknown |
| `baseline-case-exchange.v2` | The cost sources `user_declared_token_prices` and `provider_reported` | The cost is an estimate from the prices of the user, or the provider reported it |
| `baseline-case-exchange.v2` | The total cost source `mixed_cost_sources` | The costs have different sources, so the exchange has no total |

`not_sent` does not mean that the model did no reasoning. A Pi extension in the harness can put a
level in the request, and goppi does not know it.

An exchange uses the extended schema only if it contains one of these values. eosa refuses the
values with the base schema. eosa also refuses the extended schema without the values. goppi does
the same for the paired formats, which it can read. eosa 0.0.5 refuses the new values. It also
refuses each baseline export of the runners `pi_1_8_0` and `claude_code_2_1_341_native`. It still
reads the other files. Use eosa 0.0.6 or later for each baseline export, and for a paired v2 export of
a run that sent no reasoning level.

No format has a field for the API of the model requests (Chat Completions or Responses). The person
who gives the files to another person must tell them the API.

goppi 0.0.5 and earlier versions wrote a thinking level for each `openai_compatible` run, but they
did not send it. The bytes of those files do not change. eosa reads them and shows a warning. It
finds them by the package version that goppi wrote in the file. That value is not proof.

## The contract index

`contract.json` has these fields:

| Field | Content |
| --- | --- |
| `contract_version` | The version of the full contract |
| `schemas` | The path and the owner of each schema |
| `formats[].members` | The files of one exchange, and the schema of each file |
| `formats[].examples` | The recorded exchanges and the expected verdict |
| `examples[].schema_overrides` | The extended schemas that the example uses in place of the base schemas in `members` |
| `examples[].facts` | The facts that both programs must read from the example |
| `examples[].verifier` | The goppi command that eosa calls, and the recorded goppi result |
| `files` | The SHA-256 and the size of each schema and example file |

A `pointer` is a JSON Pointer into the schema file. The value at the pointer is a stand-alone JSON
Schema. A member with `copy_of` must have the same bytes as that schema file. An exchange must have
each member that is not `optional`.

A recorded goppi result contains `<INPUT>` for the exchange directory. It contains
`<CONTENT_DIGEST>` because that digest changes with the directory. Verification results for
`external-paired-exchange.v1` do not contain a directory path, so they keep their fixed
`content_digest`.

The paired and baseline examples are synthetic. They contain no model output, credential or local
path. The published goppi 0.0.5 wrote the `mixed`, `incomplete` and `complete` examples. The goppi
0.0.5 release source wrote the `retained` examples from its synthetic trajectory fixture. The goppi
source for 0.0.6 wrote the `not-sent` and `cost-unknown` examples from synthetic runs. The build
record in `not-sent` is also synthetic. A development version of goppi that stores the source of a
cost wrote the `declared-cost` example from a synthetic run. The export writes these cost sources for
each new `openai_compatible` run with a known cost. For `1.3.0`, synthetic local runs from the
development source produced the seven `paired-run-exchange.v4` examples (`tie`, `better`, `worse`,
`closed`, `blank`, `reverse`, `equal`), the two `paired-binary-common-input.v2` examples
(`empty-slots`, `reasons`), and the three `external-paired-exchange.v1` examples (`normal`,
`missing`, `unjudged`) together with their `goppi run verify-paired` outputs.

### JSON used by the release checks

The containment check reads the contract indexes and their pins as UTF-8 JSON
without a byte order mark. Object keys must be unique after decoding escapes.
Strings must contain Unicode scalar values. Escaped and literal forms of the
same character compare equally. Different normalization forms remain distinct.
An input can nest up to 128 objects or arrays.

Numbers compare by value, so `1`, `1.0`, and `1e0` are equivalent. Integral
values must be within ±(2⁵³ − 1). A fractional token must denote the same
decimal value as the shortest decimal that round-trips its IEEE 754 binary64
value. The reader rejects overflow, underflow to zero, precision loss under
this rule, and negative zero. Boolean values are distinct from numbers.

## Checks

| Check | Where it runs | What makes it fail |
| --- | --- | --- |
| `tests/contracts/exchange-contract.test.ts` | goppi quick gate | A new export, an example or a goppi verifier result differs from the contract |
| `tests/quality/exchange-contract.node.mjs` | goppi quick gate | A contract file changed, or `eosa-acceptance.json` names a different contract |
| `node scripts/exchange-contract.mjs check-eosa` | goppi CI | The recorded eosa commit does not contain this contract |
| `tests/gates/test_goppi_exchange_contract.py` | eosa CI | An imported file changed, eosa reads an example differently, or an eosa schema changed |

When the network fails, the online check sends the request again. It waits 5, 15 and 30 seconds
between requests, or longer if the server says so. After 90 seconds it stops and reports the reason.
Then run the CI job again.

goppi checks its own schemas. It does not check documents with the eosa schemas, because Zod does
not read all of their rules. For those documents, goppi checks that it writes the recorded result.
eosa checks the same bytes with every schema.

`tests/contracts/exchange-contract.test.ts` also makes new exports with the current source. It uses
synthetic local runs. It calls no model and needs no network.

### What the checks do not show

- The online check reads the recorded eosa commit by its SHA. It does not check the branch. A commit
  on an eosa branch that is not merged also passes.
- GitHub can possibly show a commit from a fork of eosa at the same address. Such a commit would also
  pass. This case is not tested.
- The offline `check` reads only local files. If the author of a change also edits
  `eosa-acceptance.json`, `check` passes.

The lock is the online check and the review by a person together. A reviewer must check that the
recorded eosa commit is on the eosa `main` branch.

Before a release, the release gate's `eosa-acceptance` check looks for the recorded eosa commit in the
history of eosa `main` and of the eosa commit given with `--eosa-ref`. See the
[criteria](release/RELEASE_GATE.md#criteria).

## Change a format

Do not change the meaning or the bytes of a released format. Add a new format version instead. To add
only a new value, you can add an [extended schema](#extended-schemas). The base schema and each
exchange without the new value must keep their bytes.

1. Change the format in its owner repository.
2. Update the schemas and the examples in `fixtures/exchange-contract/`.
3. For the authoring schema, run
   `pnpm exec vitest run tests/contracts/exchange-contract.test.ts -u`.
4. Change `contract_version`. Use the version rules below.
5. Run `node scripts/exchange-contract.mjs write`. It writes the new file hashes.
6. Update the tables in this document. In
   `tests/quality/exchange-contract-containment.node.mjs`, add the digest of the previous contract
   to `historicalContracts`, and remove the new additions in `deriveHistoricalContract`. In step 8,
   do the same in eosa `tests/gates/test_goppi_exchange_contract_containment.py`.
7. Commit the change in goppi. The goppi quick gate fails now, because eosa has not accepted the
   new contract.
8. In eosa, run `scripts/import_goppi_exchange_contract.py` with the new contract digest and the
   goppi commit. Make the eosa gate pass.
9. Merge the eosa change.
10. In goppi, write the eosa commit, the contract version and the contract digest to
    `fixtures/exchange-contract/eosa-acceptance.json`. The goppi gate passes now.
11. Record the change in the `CHANGELOG.md` of each repository.

| Change | Contract version |
| --- | --- |
| A schema or an example of an existing format changes, or a format is removed | Major |
| A format, an extended schema or an example is added | Minor |
| Only the text of the index changes | Patch |

## Add a format

Use this procedure for the [planned formats](#planned-formats).

1. Wait until the format is merged in its owner repository.
2. Copy each schema to `fixtures/exchange-contract/schemas/`. Add it to `schemas` with its owner.
3. Put the examples in `fixtures/exchange-contract/examples/<format id>/<example name>/`. Use the
   merged fixture bytes. Do not write them again.
4. Add the format to `formats`. Record its members, commands, examples and facts.
5. If goppi writes the format, add a new export to `exportEveryFormat` in
   `tests/contracts/exchange-contract.test.ts`. The test fails until each goppi format has one.
6. Add an eosa reader for the format to the eosa gate. The gate fails until each format has one.
7. Do steps 4 to 11 of [Change a format](#change-a-format). Use a minor version.

## Planned formats

Contract `1.3.0` does not contain these formats, and no check uses them. A format gets its schema,
examples and SHA-256 in the contract only after its change is merged.

| Format | Release | Use |
| --- | --- | --- |
| `external-paired-submission.v1` | 0.0.6 | One answer or patch from another tool, for one sealed slot |
| `external-paired-report.v1` | 0.0.6 | The grades of those submissions, and the eosa input files that goppi writes with them |
| `external-paired-submission.v2` | 0.0.6 | The second submission format. It can also name the HEAD of a repository, which 0.0.6 does not grade |

The formats for staged external runs (`external-staged-exchange.v1`) and three-arm comparisons are
for a later contract version once an eosa reader exists. Do not add them to the `1.3.0` contract.

`paired-run-exchange.v3` is not in the contract, because eosa does not read it. The reviewed answer
exchange is not in the contract, because eosa has no reader for the complete exchange.

## Show that the lock works

These steps change one side. The other side then fails.

### goppi changes a format

1. In a clean goppi checkout, add one space to the end of
   `fixtures/exchange-contract/schemas/goppi.paired_run_exchange.v2.schema.json`.
2. Run `node scripts/exchange-contract.mjs check`. It reports
   `bytes differ from the contract` and exits with 1.
3. Run `node scripts/exchange-contract.mjs write`. This gives the contract a new digest.
4. Run `node scripts/exchange-contract.mjs check` again. It reports
   `eosa accepted contract … , not …` and exits with 1.
5. Import that contract into eosa. The eosa gate fails, because the `schema.json` in each paired v2
   example differs from the new schema.
6. Restore the files with `git restore fixtures/exchange-contract`.

### eosa changes a schema

1. In a clean eosa checkout, change
   `contracts/goppi_eosa.paired_binary_common_report.v1.schema.json`.
2. Run `uv run pytest tests/gates/test_goppi_exchange_contract.py`. It fails, because the schema
   differs from the contract.
3. Restore the file with `git restore contracts`.

Both repositories also run these cases as negative tests.
