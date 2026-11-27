#!/bin/zsh
set -e
cd -- "${0:A:h}"
if [[ ! -d node_modules/@aws-sdk/client-s3 ]]; then npm ci --ignore-scripts; fi
weed_bin=${RELAY_WEED_BIN:-}
if [[ -f .local/s3.json && -n "$weed_bin" && -x "$weed_bin" ]] && ! curl --silent --max-time 1 --output /dev/null http://127.0.0.1:18743/; then
  node lib/pull/seaweed.mjs "$weed_bin" &
  store_pid=$!
  trap 'kill "$store_pid" 2>/dev/null || true' EXIT
fi
node pull-server.mjs
