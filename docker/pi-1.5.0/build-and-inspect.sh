#!/bin/sh
set -eu

context_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
image_tag=${1:-goppi-pi:1.5.0}

docker build --pull --tag "$image_tag" "$context_dir" >/dev/null

pi_version=$(docker run --rm \
  --network none \
  --read-only \
  --user 65532:65532 \
  --cap-drop ALL \
  --security-opt no-new-privileges \
  --tmpfs /tmp/goppi-home:rw,noexec,nosuid,nodev,size=16777216,mode=1777 \
  --tmpfs /work:rw,noexec,nosuid,nodev,size=16777216,mode=1777 \
  "$image_tag" --version)

if [ "$pi_version" != "1.5.0" ]; then
  echo "Pi version check failed: expected 1.5.0, received $pi_version" >&2
  exit 1
fi

docker run --rm \
  --network none \
  --read-only \
  --user 65532:65532 \
  --cap-drop ALL \
  --security-opt no-new-privileges \
  --entrypoint node \
  "$image_tag" /opt/goppi-pi/verify-closure.mjs >/dev/null

node_version=$(docker run --rm \
  --network none \
  --read-only \
  --user 65532:65532 \
  --cap-drop ALL \
  --security-opt no-new-privileges \
  --entrypoint node \
  "$image_tag" --version)
if [ "$node_version" != "v24.20.0" ]; then
  echo "Node version check failed: expected v24.20.0, received $node_version" >&2
  exit 1
fi

model_catalog=$(docker run --rm \
  --network none \
  --read-only \
  --user 65532:65532 \
  --cap-drop ALL \
  --security-opt no-new-privileges \
  --env ZAI_API_KEY=placeholder-offline-catalog-only \
  --tmpfs /tmp/goppi-home:rw,noexec,nosuid,nodev,size=16777216,mode=1777 \
  --tmpfs /work:rw,noexec,nosuid,nodev,size=16777216,mode=1777 \
  "$image_tag" --offline --list-models zai)

printf '%s\n' "$model_catalog" | node "$context_dir/verify-model-catalog.mjs" >/dev/null

repo_digest=$(docker image inspect "$image_tag" \
  --format '{{range .RepoDigests}}{{println .}}{{end}}' \
  | sed -n '1p')

if [ -z "$repo_digest" ]; then
  echo "Docker did not publish a locally resolvable RepoDigest for $image_tag." >&2
  echo "Use a Docker image store that records RepoDigests, then rerun this command." >&2
  exit 1
fi

docker image inspect "$repo_digest" >/dev/null

printf '{"image_repo_digest":"%s","pi_version":"%s","node_version":"%s"}\n' \
  "$repo_digest" "$pi_version" "${node_version#v}"
