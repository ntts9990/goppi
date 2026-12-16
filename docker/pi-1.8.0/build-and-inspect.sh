#!/bin/sh
set -eu

context_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
image_tag=${1:-goppi-pi:1.8.0}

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

if [ "$pi_version" != "1.8.0" ]; then
  echo "Pi version check failed: expected 1.8.0, received $pi_version" >&2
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

# The image's Pi must load the container-local goppi_gateway OpenAI-compatible provider from a
# models.json control file and list its model offline, with no network and no provider key: that is
# the only provider every task attempt uses, whatever external provider the operator declares.
model_catalog=$(docker run --rm \
  --network none \
  --read-only \
  --user 65532:65532 \
  --cap-drop ALL \
  --security-opt no-new-privileges \
  --tmpfs /tmp/goppi-home:rw,noexec,nosuid,nodev,size=16777216,mode=1777 \
  --entrypoint node \
  "$image_tag" -e '
  const fs = require("node:fs")
  const { spawnSync } = require("node:child_process")
  const dir = fs.mkdtempSync("/tmp/goppi-home/catalog-")
  fs.writeFileSync(
    `${dir}/models.json`,
    JSON.stringify({
      providers: {
        goppi_gateway: {
          api: "openai-completions",
          apiKey: "goppi-gateway-held",
          baseUrl: "http://127.0.0.1:8080/v1",
          models: [
            {
              id: "goppi-gateway-catalog-check",
              name: "goppi-gateway-catalog-check",
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 1,
              maxTokens: 1,
            },
          ],
        },
      },
    }),
  )
  const result = spawnSync("pi", ["--offline", "--list-models", "goppi_gateway"], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, PI_CODING_AGENT_DIR: dir },
    stdio: ["ignore", "pipe", "inherit"],
  })
  process.stdout.write(result.stdout ?? "")
  process.exit(result.status ?? 1)
')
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
