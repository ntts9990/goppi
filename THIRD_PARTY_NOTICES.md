# Third-party notices

This inventory records direct runtime dependencies and retained upstream Pi
assets that may be present in a Goppi distribution. Package versions are pinned
in `package.json` and `pnpm-lock.yaml`.

| Component | Version | License | Distribution role |
| --- | --- | --- | --- |
| Zod | 4.6.6 | MIT | Runtime schema validation dependency |
| [MCP TypeScript server](https://github.com/modelcontextprotocol/typescript-sdk) | 2.3.1 | Apache-2.0 manifest; LICENSE file describes an MIT-to-Apache-2.0 transition (see below) | Local stdio MCP 2026-07-28 adapter; loaded only in MCP mode |
| Pi coding agent runtime assets | 1.8.0 | MIT | Exact direct runtime dependency and selected Docker bootstrap assets under `docker/pi-1.8.0/` |
| [eosa common evidence schema](https://github.com/ntts9990/eosa/blob/36f6ace6d9cf2c2a278feb0cf56b26fb42c90b6a/contracts/evidence_result.v1.schema.json) | commit `36f6ace6d9cf2c2a278feb0cf56b26fb42c90b6a` | Apache-2.0 | Byte-pinned [runtime resource](resources/operator-answer-exchange/evidence_result.v1.schema.json); SHA-256 `871b396764728aae20974368e382fb1b571b1432b873e704ad1aae52e645245` |

The selected Pi Docker assets include their upstream MIT notice in
`docker/pi-1.8.0/THIRD_PARTY_NOTICES.txt`. The old Pi 1.3.0 Docker context remains source-only and
is excluded from the package allowlist; preserve the selected notice when redistributing Pi 1.8.0.

The repository's `CODE_OF_CONDUCT.md` adapts [Contributor Covenant 2.1](https://www.contributor-covenant.org/version/2/1/code_of_conduct/),
licensed [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Its source and adaptation are
identified in that file; Goppi's Apache-2.0 code license does not relicense the adapted text.

The npm package depends on Pi coding agent 1.8.0, Zod and `@modelcontextprotocol/server` rather than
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
