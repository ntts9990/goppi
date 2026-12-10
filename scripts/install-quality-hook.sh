#!/bin/sh
set -eu
root=$(git rev-parse --show-toplevel)
cd "$root"
current=$(git config --get core.hooksPath || true)
if [ -n "$current" ] && [ "$current" != '.githooks' ]; then
  printf '%s\n' "Existing core.hooksPath=$current; integrate .githooks/pre-push manually instead of overwriting it." >&2
  exit 1
fi
if [ -z "$current" ]; then
  existing=$(git rev-parse --git-path hooks/pre-push)
  if [ -e "$existing" ]; then
    printf '%s\n' "Existing pre-push hook at $existing; integrate it without overwriting it." >&2
    exit 1
  fi
fi
chmod +x .githooks/pre-push
git config --local core.hooksPath .githooks
printf '%s\n' 'Installed goppi local pre-push quality gate.'
