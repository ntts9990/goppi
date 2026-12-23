# Records that Goppi 0.0.5 wrote for a claude.ai login

`records.json` holds one project as a map from file path to file text. It has a complete baseline
(`claude-baseline`) with its plan file, and a complete paired comparison (`claude-paired`). `capture.ts` made
it with the published `@ntts9990/goppi@0.0.5` command on 2026-12-22, on Linux x64 with Node.js 26.15.1. No
current source of Goppi takes part in a record.

The Claude CLI is a fake one, so no model was called and no login was read. All values are synthetic. The
local integrity key is public and protects nothing outside this fixture.

Current tests can build records in the form of 0.0.5, but only with current code. These files show that
current code reads what 0.0.5 really wrote. Do not edit them, and do not write them again with newer code.

Records keep absolute paths. The work directory has a neutral name, so no record names a person or a
computer. The commands, from the repository root on Linux:

```sh
work=/tmp/goppi-0.0.5-claude-login
npm install --prefix "$work/app" @ntts9990/goppi@0.0.5
pnpm exec tsx tests/fixtures/claude-login-0.0.5/capture.ts "$work"
```

The map leaves out what no read opens: private copies of programs, attempt journals and their key, caches
and the example. A test must restore directories with mode `0700` and files with mode `0600`, because Goppi
refuses project state that is not private.
