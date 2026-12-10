# Pre-rule curated draft fixture

One `curated_development` evaluation set drafted before goppi generated split salts. Its
authoring spec, `spec.json`, still wrote `split_policy.salt` itself
(`PRE_RULE_HUMAN_SALT_CANARY_3`), which the drafting rule now refuses. Tests use it to show
that such a draft is still read and approved, that its approval reports a salt supplied in
the authoring spec, and that drafting the same `evalset_id` without a salt refuses instead of
re-splitting its cases.

The files are raw output of the CLI at exact Git commit
`8b64c374b4ef56944021131096d12238837e0a2e`, using Node `24.20.0`. No model was contacted.

```text
git archive 8b64c37 | tar -x -C <capture-root>/source
ln -s <repository>/node_modules <capture-root>/source/node_modules
mkdir -m 700 <capture-root>/project <capture-root>/project/harness
cd <capture-root>/project
node --import <capture-root>/source/node_modules/tsx/dist/loader.mjs <capture-root>/source/src/cli.ts init --target harness --json
install -d -m 700 .goppi/authoring
cp spec.json .goppi/authoring/evalset.json
node --import <capture-root>/source/node_modules/tsx/dist/loader.mjs <capture-root>/source/src/cli.ts evalset draft --spec .goppi/authoring/evalset.json --json
```

The fixture copies four of the files that drafting wrote, unchanged: the draft, its private
explore and confirm material, and the `draft` alias. It leaves out the project configuration,
policy and data identity that `init` wrote, and the approval worksheet. A test initializes a
fresh project and materializes these files into it with directories at mode `0700` and files
at `0600`.

| File | Bytes | SHA-256 |
| --- | ---: | --- |
| `project/.goppi/evalset/draft/e794ea2a9ee62a2a262e9d96d3100751c8e5d744af269c8b417e5b0f0f02e46b.json` | 3286 | `aa492e1e72759141cd830e69ba35ecb02eddb9486c5a1f73f30dbc4a5156eb94` |
| `project/.goppi/evalset/private/bceabb45b68e609ea4dcdbe949d065f31d772822039923b15fdc01820d224fe5/confirm.json` | 725 | `346dc11921a1a472f0b19b6fafb5b0f80233e20dd33e5a39178779ec58111aa2` |
| `project/.goppi/evalset/private/bceabb45b68e609ea4dcdbe949d065f31d772822039923b15fdc01820d224fe5/explore.json` | 578 | `7b75feb3a07983045b1aa2b8000f92ba85bcaaade77c8a236d72ab0c42c809d3` |
| `project/.goppi/local-references/draft/pre-rule-curated-v1.json` | 166 | `6e6f687d0014ec7aff6344696b2b2459e88aa6a870b47ffc8a0b411e330868cb` |

All cases are synthetic arithmetic tasks labelled `manual`, so the classification is
`curated_development`; the salt is a published test value, not a secret.
