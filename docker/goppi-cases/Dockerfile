# Base layer holding one pilot's case material.
#
# The build context is staged by build-and-inspect.sh: `cases/<case_id>/parent` is a
# `git archive` of the parent tree and `cases/<case_id>/verifier-tests` holds the head
# bytes of the pinned tests. No `.git` database enters the context. A shared image can
# still expose an earlier fix through a later case's parent; use build-isolated.cjs
# for separate case trees.
#
# One image serves cases from more than one lockfile group. `groups/<key>` holds the
# `pnpm-lock.yaml` of one group and a `package.json` synthesised from the manifest fields
# that determine the install, and each group is installed exactly once. The key is a digest
# over exactly those two things, so cases differing only in `engines` or
# `pnpm.executionEnv` share an install; see group-key.cjs. Every case is then linked at the
# group its own staged bytes determine, so image size grows with the number of groups, not
# with the number of cases.

ARG NODE_IMAGE=node:24-bookworm-slim@sha256:ba849c60be29959425b8734d57b8b4b7d56f98edd9504c9af091d5281095a71e

FROM ${NODE_IMAGE} AS dependencies
# Staged by build-and-inspect.sh, one directory per lockfile group of the pilot.
COPY groups /groups
# One install per group. The loop enters each group directory so corepack reads that
# group's own `packageManager` pin instead of borrowing another group's.
RUN set -eu; \
    corepack enable; \
    for group in /groups/*/; do \
      (cd "$group" && pnpm install --frozen-lockfile --ignore-scripts); \
    done; \
    rm -rf /root/.cache /root/.local/share/pnpm/store

FROM ${NODE_IMAGE}
COPY cases /cases
# The installs keep the path they were built at, so pnpm's relative links inside each
# `node_modules` stay valid.
COPY --from=dependencies /groups /groups
# Each case resolves its own group's install through its own path, as the verifier
# expects. The group is recomputed here from the case's own staged bytes with the same
# program that staged the groups, rather than read from a mapping file, so the link cannot
# disagree with what was staged: a case whose lockfile and determining manifest fields were
# never installed fails the build instead of linking at another group's tree. The program
# is a build tool, not case material, so it is removed in the same layer and no derived
# image copies it.
COPY group-key.cjs /group-key.cjs
#
# The `.git` scan covers both trees this image carries and descends into the installs too,
# so it is the full statement the build script's header makes. `set -eu` plus an assigned
# result means a find that cannot run fails the build rather than reading as "none found".
RUN set -eu; \
    node /group-key.cjs link /cases /groups; \
    rm -f /group-key.cjs; \
    found=$(find /cases /groups -name .git -print); \
    [ -z "$found" ]
