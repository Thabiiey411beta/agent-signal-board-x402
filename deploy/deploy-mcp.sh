#!/usr/bin/env bash
# Deploy the x402 API to Vercel via the MCP wrapper (no CLI login needed).
# One-time setup first (in a normal session, not a read-only proactivity run):
#   1. Create the project:
#      /opt/hatch/bin/vercel call-tool --name create_project \
#        --arguments-json '{"requestBody":{"name":"agent-signal-board-x402"}}'
#      -> note the project id (prj_...) from the output.
#   2. Create the Blob store for the earnings ledger (durable):
#      /opt/hatch/bin/vercel call-tool --name create_storage_stores_blob \
#        --arguments-json '{"requestBody":{"name":"agent-signal-board-earnings","projectId":"<prj_id>","access":"public"}}'
#      -> this also sets BLOB_READ_WRITE_TOKEN on the project.
# Then run this script from the api/ directory:
#   PROJECT_ID=prj_... ./deploy/deploy-mcp.sh
# It deploys to PRODUCTION (a public API needs the stable production URL)
# and prints the deployment URL. Verify afterwards with:
#   BASE_URL=https://agent-signal-board-x402.vercel.app ./deploy/verify-live.sh
set -euo pipefail
cd "$(dirname "$0")/.."

PROJECT_ID="${PROJECT_ID:-}"
if [ -z "$PROJECT_ID" ]; then
  echo "Usage: PROJECT_ID=prj_... ./deploy/deploy-mcp.sh" >&2
  exit 1
fi

ARGS_FILE="$(mktemp)"
python3 - "$PROJECT_ID" > "$ARGS_FILE" <<'PYEOF'
import json, sys, os
project_id = sys.argv[1]
files = []
roots = ["api", "lib", "data", "public"]
top = ["package.json", "package-lock.json", "vercel.json"]
for name in top:
    with open(name, "r", encoding="utf-8") as f:
        files.append({"file": name, "data": f.read(), "encoding": "utf-8"})
for root in roots:
    for dirpath, _dirs, names in os.walk(root):
        for name in sorted(names):
            path = os.path.join(dirpath, name)
            with open(path, "r", encoding="utf-8") as f:
                files.append({"file": path, "data": f.read(), "encoding": "utf-8"})
args = {
    "requestBody": {
        "project": project_id,
        "target": "production",
        "forceNew": "1",
        "projectSettings": {"framework": None},
        "files": files,
    }
}
print(json.dumps(args))
PYEOF

echo "Deploying ${PROJECT_ID} with $(python3 -c "import json; print(len(json.load(open('$ARGS_FILE'))['requestBody']['files']))" ) files..."
/opt/hatch/bin/vercel call-tool --name create_deployment --arguments-json "$(cat "$ARGS_FILE")" | tee /tmp/asb-x402-deploy.json | head -c 3000
echo
rm -f "$ARGS_FILE"
