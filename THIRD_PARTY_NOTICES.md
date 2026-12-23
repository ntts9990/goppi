# Third-party notices

This inventory records direct runtime dependencies and retained upstream Pi
assets that may be present in a Goppi distribution. Package versions are pinned
in `package.json` and `pnpm-lock.yaml`.

| Component | Version | License | Distribution role |
| --- | --- | --- | --- |
| Zod | 4.6.6 | MIT | Runtime schema validation dependency |
| [MCP TypeScript server](https://github.com/modelcontextprotocol/typescript-sdk) | 2.3.1 | Apache-2.0 manifest; LICENSE file describes an MIT-to-Apache-2.0 transition (see below) | Local stdio MCP 2026-07-28 adapter; loaded only in MCP mode |
| Pi coding agent runtime assets | 1.8.0 | MIT | Selected Docker bootstrap assets under `docker/pi-1.8.0/`, and a development dependency of this repository. Users install Pi themselves for native runs |
| [eosa common evidence schema](https://github.com/ntts9990/eosa/blob/36f6ace6d9cf2c2a278feb0cf56b26fb42c90b6a/contracts/evidence_result.v1.schema.json) | commit `36f6ace6d9cf2c2a278feb0cf56b26fb42c90b6a` | Apache-2.0 | Byte-pinned [runtime resource](resources/operator-answer-exchange/evidence_result.v1.schema.json); SHA-256 `871b396764728aae20974368e382fb1b571b1432b873e704ad1aae52e645245` |

The selected Pi Docker assets include their upstream MIT notice in
`docker/pi-1.8.0/THIRD_PARTY_NOTICES.txt`. The old Pi 1.3.0 Docker context remains source-only and
is excluded from the package allowlist; preserve the selected notice when redistributing Pi 1.8.0.

The repository's `CODE_OF_CONDUCT.md` adapts [Contributor Covenant 2.1](https://www.contributor-covenant.org/version/2/1/code_of_conduct/),
licensed [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Its source and adaptation are
identified in that file; Goppi's Apache-2.0 code license does not relicense the adapted text.

The npm package depends on Zod and `@modelcontextprotocol/server` rather than
copying them into the package archive; license and copyright notices accompany
the installed dependencies. The `@modelcontextprotocol/server` and `@modelcontextprotocol/core`
2.3.1 package manifests declare Apache-2.0, and their installed LICENSE files describe an
MIT-to-Apache-2.0 transition: new code and consented contributions are Apache-2.0,
contributions without relicensing consent retain MIT, and non-specification
documentation is CC-BY-4.0. Preserve those full installed LICENSE files when
redistributing the dependencies. This inventory does not relicense them.

The retained schema, whose identifier is `urn:eosa:contract:evidence_result.v1`, is copied
verbatim from the eosa commit in the table above and remains owned by the eosa project.
The repository also keeps byte-identical conformance fixtures at
`fixtures/conformance/operator-answer-exchange/ume1-schema.json` and
`fixtures/conformance/reviewed-answer-exchange/ume1-schema.json`; the refusal vector
`fixtures/conformance/reviewed-answer-exchange-rejections/g0-wire/ume1-schema.json` keeps the
earlier schema with identifier `urn:underwrite:contract:evidence_result.v1` from
[commit `048daf268b63ba67c8c0ad54e3c29c01b14b11fe`](https://github.com/ntts9990/eosa/commit/048daf268b63ba67c8c0ad54e3c29c01b14b11fe).
These fixtures are kept in the source repository. The upstream
[NOTICE](https://github.com/ntts9990/eosa/blob/36f6ace6d9cf2c2a278feb0cf56b26fb42c90b6a/NOTICE)
includes this applicable attribution:

> eosa
> Copyright (C) 2026 ntts9990 (https://github.com/ntts9990)
> The eosa app and eosa-core are licensed under the Apache License,
> Version 2.0. See LICENSE and LICENSING.md for the terms and file-specific scope.

The full upstream NOTICE also describes the project's trademark and unrelated
documentation adaptations; the link preserves that context. This Goppi copy
does not claim the eosa trademark or change the schema's license.

The repository also keeps two test fixtures from
[eosa commit `1aa40c1ae0db0be0cdeb6464c730e9efcb0a5afa`](https://github.com/ntts9990/eosa/commit/1aa40c1ae0db0be0cdeb6464c730e9efcb0a5afa)
(Apache-2.0) in `tests/fixtures/eosa-statistics-selection/`. These fixtures are kept in the source
repository only. They are not in the npm package.

| Goppi file | Eosa source | SHA-256 of the Goppi file |
| --- | --- | --- |
| `selection-input.json` | [`fixtures/examples/statistics/selection-input.json`](https://github.com/ntts9990/eosa/blob/1aa40c1ae0db0be0cdeb6464c730e9efcb0a5afa/fixtures/examples/statistics/selection-input.json), copied verbatim | `81f9de643b09608ee36a56972b39fbbed0877c658a3eff2fe4b8f878e56e3c2f` |
| `selection-cases.json` | The declaration cases of [`tests/unit/pure/measurement/test_statistics_selection.py`](https://github.com/ntts9990/eosa/blob/1aa40c1ae0db0be0cdeb6464c730e9efcb0a5afa/tests/unit/pure/measurement/test_statistics_selection.py) and the `RESULT_VALUE_KEYS` set of [`src/eosa/instrument/evidence/statistics_selection.py`](https://github.com/ntts9990/eosa/blob/1aa40c1ae0db0be0cdeb6464c730e9efcb0a5afa/src/eosa/instrument/evidence/statistics_selection.py), restated as JSON data | `930c4583bb8bef614e927bdf30e4fb0380570415679c2174e7880c1a6394aece` |

`tests/fixtures/eosa-statistics-selection/SOURCE.md` records the same source. The upstream
[NOTICE at that commit](https://github.com/ntts9990/eosa/blob/1aa40c1ae0db0be0cdeb6464c730e9efcb0a5afa/NOTICE)
gives the attribution that applies to these fixtures:

> eosa
> Copyright (C) 2026 ntts9990 (https://github.com/ntts9990)
> The eosa app and eosa-core are licensed under the Apache License,
> Version 2.0. See LICENSE and LICENSING.md for the terms and file-specific scope.
> This notice is informational and does not modify the license.

The repository also keeps byte-identical copies of four schemas from
[eosa commit `ee17e5ed76c7dd2a7e0e1ae25dd6705b188c2d4e`](https://github.com/ntts9990/eosa/commit/ee17e5ed76c7dd2a7e0e1ae25dd6705b188c2d4e)
(Apache-2.0) in `fixtures/exchange-contract/schemas/`. The exchange contract in the source
repository uses them. They are not in the npm package. The attribution above applies to them.

| eosa source, copied verbatim | SHA-256 |
| --- | --- |
| [`contracts/goppi_eosa.paired_binary_common_input.v1.schema.json`](https://github.com/ntts9990/eosa/blob/ee17e5ed76c7dd2a7e0e1ae25dd6705b188c2d4e/contracts/goppi_eosa.paired_binary_common_input.v1.schema.json) | `cd657c44bebe2fcc4ebb407070fcf0fb68ddf5938f3d403d177308c7fadc3446` |
| [`contracts/goppi_eosa.paired_binary_common_policy.v1.schema.json`](https://github.com/ntts9990/eosa/blob/ee17e5ed76c7dd2a7e0e1ae25dd6705b188c2d4e/contracts/goppi_eosa.paired_binary_common_policy.v1.schema.json) | `5f0137ef9815c425215c2f89835ec4cc46dee6904c893fe9351a9dcdc79beba7` |
| [`contracts/goppi_eosa.paired_binary_common_result.v1.schema.json`](https://github.com/ntts9990/eosa/blob/ee17e5ed76c7dd2a7e0e1ae25dd6705b188c2d4e/contracts/goppi_eosa.paired_binary_common_result.v1.schema.json) | `a5dc696454b729a1cea46ccd2eb859227db5a9663c6ce34f67ad747656d8df86` |
| [`contracts/goppi_eosa.paired_binary_common_report.v1.schema.json`](https://github.com/ntts9990/eosa/blob/ee17e5ed76c7dd2a7e0e1ae25dd6705b188c2d4e/contracts/goppi_eosa.paired_binary_common_report.v1.schema.json) | `c60206995cd9e6cc27aab4aa08c6d2d057c853bbf662d5e335e71d48ca444cfa` |

These copies do not change the license of the eosa material.
