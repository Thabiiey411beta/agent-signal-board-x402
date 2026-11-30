#!/usr/bin/env bash
# Run the verification suite against a deployed URL.
# Usage: BASE_URL=https://agent-signal-board-x402.vercel.app ./deploy/verify-live.sh
set -euo pipefail
cd "$(dirname "$0")/.."
if [ -z "${BASE_URL:-}" ]; then
  echo "Usage: BASE_URL=https://<deployment-url> ./deploy/verify-live.sh" >&2
  exit 1
fi
node test/local-test.js
