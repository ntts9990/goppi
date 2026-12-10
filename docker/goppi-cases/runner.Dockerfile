# Runner image: the pinned Pi 1.5.0 image plus the case material with every pinned
# test removed.
#
# Removal happens twice, because the pinned path exists twice. `verifier-tests/` holds
# the head bytes the verifier measures against, and `parent/` holds the parent version
# of the same file. Leaving either one in place would hand the agent the measurement.
# PINNED_PATHS carries one `<case_id>/parent/<path>` entry per pinned test and per
# support file, space separated; build-and-inspect.sh rejects whitespace inside those
# paths. Support files are the non-test files under `tests/` that a pinned test imports:
# the verifier overlays them at head bytes, so the runner must not hold them either.
#
# Deletion alone is not enough on its own: the Pi image carries git and bash and runs
# with `network: "bridge"`, so the public origin remote stays reachable unless the host
# firewall allowlist restricts outbound access and egress-probe.sh passes.

ARG CASES_BASE=goppi-cases-base
ARG PI_IMAGE=goppi-pi:1.5.0

FROM ${CASES_BASE} AS cases
ARG PINNED_PATHS=""
RUN set -eu; \
    rm -rf /cases/*/verifier-tests; \
    for path in ${PINNED_PATHS}; do rm -f "/cases/${path}"; done

FROM ${PI_IMAGE}
COPY --from=cases /cases /cases
# The per-group installs each case's `node_modules` symlink points at. They live beside
# `/cases` rather than inside it, so the case listing and the measurement-file checks keep
# walking case material only.
COPY --from=cases /groups /groups
USER 65532:65532
WORKDIR /work
