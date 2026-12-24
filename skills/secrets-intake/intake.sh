#!/usr/bin/env bash
# secrets-intake: one-shot intake + wait + deliver.
# Usage: bash intake.sh "<item>" "<reason>"
# Output: the secret value on stdout (or an error on stderr, exit 1).
#
# The agent runs this single command and gets the value back.
# No multi-step reasoning needed.

set -euo pipefail

# node may not be on PATH in non-interactive shells (nvm installs)
if ! command -v node >/dev/null 2>&1; then
  for d in "$HOME"/.nvm/versions/node/*/bin /usr/local/bin /opt/node*/bin; do
    [ -x "$d/node" ] && PATH="$d:$PATH" && break
  done
fi
command -v node >/dev/null 2>&1 || { echo "ERROR: node not found — needed to parse config" >&2; exit 1; }

ITEM="${1:?Usage: intake.sh <item> <reason>}"
REASON="${2:?Usage: intake.sh <item> <reason>}"
CONFIG="${SECRETS_INTAKE_CONFIG:-$HOME/.pi/agent/secrets-intake.json}"

if [ ! -f "$CONFIG" ]; then
  echo "ERROR: no config at $CONFIG — this machine is not registered with the" >&2
  echo "       secrets-intake server. Ask Mark to provision the agent API key" >&2
  echo "       (git-ignored ~/.pi/agent/secrets-intake.json)." >&2
  exit 1
fi

# --- Read credentials ---
API_KEY=$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).apiKey)' "$CONFIG")
BASE_URL=$(node -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(d.baseUrl||"")' "$CONFIG")
# LAN-first: any machine on the home network can reach the server directly;
# config baseUrl (the CI runner box uses loopback) wins when present, else LAN default.
case "$BASE_URL" in
  http://*|https://*) ;;
  *) BASE_URL="${SECRETS_INTAKE_BASE_URL:-http://<SEARXNG_HOST>:4870}" ;;
esac

# --- Health check ---
if ! curl -sSf --max-time 5 "$BASE_URL/healthz" >/dev/null 2>&1; then
  echo "ERROR: secrets-intake server is not healthy at $BASE_URL" >&2
  exit 1
fi

# --- Create intake ---
RESP=$(curl -sSf -X POST "$BASE_URL/intake" \
  -H "Authorization: Bearer $API_KEY" \
  -H 'Content-Type: application/json' \
  -d "{\"item\":\"$ITEM\",\"reason\":\"$REASON\"}")

# Extract deliverToken from the response (now a top-level field)
DELIVER_TOKEN=$(echo "$RESP" | node -e '
  const d = JSON.parse(require("fs").readFileSync(0,"utf8"));
  process.stdout.write(d.deliverToken || d.deliverUrl.split("/").pop());
')

# Extract expiresAt to calculate poll budget
EXPIRES_AT=$(echo "$RESP" | node -e '
  const d = JSON.parse(require("fs").readFileSync(0,"utf8"));
  process.stdout.write(d.expiresAt);
')

# Calculate poll iterations: poll every 5s until 30s before expiry
NOW_MS=$(node -e 'process.stdout.write(String(Date.now()))')
EXPIRES_MS=$(echo "$EXPIRES_AT" | node -e 'process.stdout.write(String(new Date(require("fs").readFileSync(0,"utf8").trim()).getTime()))')
POLL_SECONDS=$(( (EXPIRES_MS - NOW_MS - 30000) / 1000 ))
MAX_ITER=$(( POLL_SECONDS / 5 ))
[ $MAX_ITER -lt 1 ] && MAX_ITER=1
[ $MAX_ITER -gt 100 ] && MAX_ITER=100  # cap at ~8 min

echo "Polling /status/ for up to $MAX_ITER iterations (~$(( MAX_ITER * 5 / 60 )) min)" >&2

# --- Poll /status/ until fulfilled (dynamic window based on TTL) ---
STATE=""
for i in $(seq 1 $MAX_ITER); do
  STATUS_JSON=$(curl -sSf --max-time 5 "$BASE_URL/status/$DELIVER_TOKEN" 2>/dev/null || echo '{}')
  STATE=$(echo "$STATUS_JSON" | node -e '
    try { process.stdout.write(JSON.parse(require("fs").readFileSync(0,"utf8")).state || ""); } catch(e) {}
  ' 2>/dev/null)

  case "$STATE" in
    fulfilled) break ;;
    expired|rejected)
      echo "ERROR: record is $STATE — the user did not deliver" >&2
      exit 1
      ;;
    *) sleep 5 ;;
  esac
done

if [ "$STATE" != "fulfilled" ]; then
  echo "ERROR: timed out waiting for delivery (last state: ${STATE:-unknown})" >&2
  exit 1
fi

# --- Consume the value (one-shot) ---
VALUE=$(curl -sSf --max-time 10 "$BASE_URL/d/$DELIVER_TOKEN")

# --- Output the value to stdout ---
printf '%s' "$VALUE"
