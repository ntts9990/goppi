#!/bin/sh
# Pre-cycle egress check. Runs one container on the runner image and the runner network
# and requires both directions to hold: the public origin remote must be unreachable and
# the operator-declared model endpoint must be reachable.
#
# GOPPI_EGRESS_ALLOWED_URL is required: the probe never assumes a provider endpoint. It must be
# the canonical HTTPS base URL of the OpenAI-compatible endpoint the plan declares.
#
# A non-zero exit means the run must not start, and the code says which reading failed:
#
#   1  the blocked URL is reachable: the allowlist is not in force
#   2  the allowed URL is unreachable: the allowlist is too narrow or the endpoint moved
#   3  the probe itself could not run: docker, the image or the network is unusable
#
# 1 and 2 are findings about the network; 3 is no finding at all and must not be read as
# one. This is a host-layer, address-based control inside the existing trusted-operator
# model; it does not prove the absence of a covert channel.
#
# Usage: GOPPI_EGRESS_ALLOWED_URL=<https-base-url> egress-probe.sh <runner-image> [network]
set -eu

image=${1:?usage: GOPPI_EGRESS_ALLOWED_URL=<https-base-url> egress-probe.sh <runner-image> [network]}
network=${2:-bridge}
blocked_url=${GOPPI_EGRESS_BLOCKED_URL:-https://github.com}
allowed_url=${GOPPI_EGRESS_ALLOWED_URL:?GOPPI_EGRESS_ALLOWED_URL must name the declared HTTPS model endpoint; the probe assumes none}

# The container exits 0 when the TCP and TLS handshake completed and 7 when it did not.
# An HTTP error status still counts as reachable: the question is whether the address is
# permitted, not what it replied. Any other exit code is docker's, not the probe's, so
# the caller can tell an unusable probe apart from an answered one.
probe() {
  docker run --rm --network "$network" --entrypoint /usr/local/bin/node "$image" -e '
const target = process.argv[1]
fetch(target, { signal: AbortSignal.timeout(10000) })
  .then(() => process.exit(0))
  .catch(() => process.exit(7))
' "$1" >/dev/null 2>&1
}

if probe "$blocked_url"; then
  blocked_status=0
else
  blocked_status=$?
fi
if [ "$blocked_status" -eq 0 ]; then
  echo "Egress allowlist failed: $blocked_url is reachable from the runner network." >&2
  exit 1
fi
if [ "$blocked_status" -ne 7 ]; then
  echo "Egress probe failed: docker run exited $blocked_status for $blocked_url; no reading." >&2
  exit 3
fi

if probe "$allowed_url"; then
  allowed_status=0
else
  allowed_status=$?
fi
if [ "$allowed_status" -eq 7 ]; then
  echo "Egress allowlist failed: $allowed_url is not reachable from the runner network." >&2
  exit 2
fi
if [ "$allowed_status" -ne 0 ]; then
  echo "Egress probe failed: docker run exited $allowed_status for $allowed_url; no reading." >&2
  exit 3
fi

printf '{"blocked_url":"%s","blocked":true,"allowed_url":"%s","reachable":true}\n' \
  "$blocked_url" "$allowed_url"
