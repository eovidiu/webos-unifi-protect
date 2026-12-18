#!/usr/bin/env bash
# Parses the JS service and the scripts of the application page with Node.js 8, the oldest engine of a supported TV.
# Node.js 8 (V8 6.2) parses less than Chrome 68 (V8 6.8), so a file that passes here also parses on every supported TV.
# The Node.js 8 binary comes from NODE8_BIN. Without NODE8_BIN, the script uses the Docker image node:8.12.
# webOS 5 TVs run Node.js 8.12.0, so check with that version, not a later 8.x.
# Usage: scripts/check-node8.sh
set -euo pipefail
cd "$(dirname "$0")/.."

files=(service/*.js app/*.js app/vendor/*/*.js)

if [ -n "${NODE8_BIN:-}" ]; then
  run() { "$NODE8_BIN" "$@"; }
elif command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  run() { docker run --rm -v "$PWD":/src -w /src node:8.12 node "$@"; }
else
  echo "Node.js 8 not found. Set NODE8_BIN to a Node.js 8.12 binary, or start Docker for the image node:8.12." >&2
  exit 1
fi

version=$(run -v)
case "$version" in
  v8.*) ;;
  *) echo "NODE8_BIN runs Node.js $version, not Node.js 8." >&2; exit 1 ;;
esac

failed=0
for file in "${files[@]}"; do
  [ -f "$file" ] || continue
  if ! out=$(run --check "$file" 2>&1); then
    echo "error: $file does not parse on Node.js 8:" >&2
    echo "$out" | sed -n '1,5p' >&2
    failed=1
  fi
done
if [ "$failed" -ne 0 ]; then exit 1; fi
echo "Node.js 8 parse: ${#files[@]} files parse on Node.js ${version#v}."

# Load every service module on Node.js 8 and check the phone sign-in decryption against a vector of the phone module.
if ! out=$(run test/node8-smoke.js 2>&1); then
  echo "error: the Node.js 8 smoke test failed:" >&2
  echo "$out" | sed -n '1,20p' >&2
  exit 1
fi
echo "$out" | tail -1
