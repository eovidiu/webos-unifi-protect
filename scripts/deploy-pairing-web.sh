#!/usr/bin/env bash
# Deploys the phone page of the sign-in from a phone (pairing-web/) to Cloudflare Workers, then checks the headers.
# Reads PAIRING_WORKER_NAME and PAIRING_ORIGIN from .env. Needs `npx wrangler login` once on this machine.
# Usage: scripts/deploy-pairing-web.sh
set -euo pipefail
cd "$(dirname "$0")/.."

if [ ! -f .env ]; then
  echo "Missing .env. Copy .env.example to .env and fill in the values." >&2
  exit 1
fi
set -a
# shellcheck disable=SC1091
source .env
set +a
: "${PAIRING_WORKER_NAME:?Set PAIRING_WORKER_NAME in .env}"
: "${PAIRING_ORIGIN:?Set PAIRING_ORIGIN in .env}"

(cd pairing-web && npx --yes wrangler deploy --name "$PAIRING_WORKER_NAME")

# The previous version answers for a few seconds after the deploy. Wait until the CSP of _headers arrives.
for _ in 1 2 3 4 5 6; do
  headers="$(curl -sI "${PAIRING_ORIGIN}/")"
  grep -qi "^content-security-policy: default-src 'none'" <<<"$headers" && break
  sleep 5
done
echo "Headers of ${PAIRING_ORIGIN}/:"
grep -iE '^(HTTP/|content-security-policy:|referrer-policy:|x-content-type-options:|cache-control:)' <<<"$headers"
grep -qi "^content-security-policy: default-src 'none'" <<<"$headers" || { echo "The headers of pairing-web/public/_headers did not arrive." >&2; exit 1; }
