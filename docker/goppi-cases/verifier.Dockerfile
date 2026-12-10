# Verifier image: plain Node plus the complete case material.
#
# It carries the pinned head tests, which the runner image must not. It is run with
# `network: none` and `node -e COMPANION_TEST_VERIFIER_SCRIPT`, so it needs no entry
# point of its own.
# The script embeds COMPANION_TEST_FILE_PATTERN and COMPANION_TEST_SUPPORT_FILE_LIMIT from
# the retained companion-test body contract; the image does not import that source module.

ARG CASES_BASE=goppi-cases-base
ARG NODE_IMAGE=node:24-bookworm-slim@sha256:ba849c60be29959425b8734d57b8b4b7d56f98edd9504c9af091d5281095a71e

FROM ${CASES_BASE} AS cases

FROM ${NODE_IMAGE}
# Companion tests of this repository shell out to `git` (temporary repositories under
# /tmp), so the verifier carries the git binary. The image still holds no `.git`
# directory; the build script asserts that separately.
RUN apt-get update \
  && apt-get install --no-install-recommends --yes git \
  && rm -rf /var/lib/apt/lists/* \
  && git config --system user.name goppi-verifier \
  && git config --system user.email goppi-verifier@localhost \
  && git config --system safe.directory '*' \
  && git config --system init.defaultBranch main
COPY --from=cases /cases /cases
# The per-group installs each case's `node_modules` symlink points at; see
# docker/goppi-cases/Dockerfile.
COPY --from=cases /groups /groups
# The verifier request sets working_directory to /work and the executor runs the
# container --read-only, so /work must already exist in the image. It stays read-only
# at run time; the script does its work under the /tmp tmpfs instead.
RUN mkdir -p /work
WORKDIR /work
