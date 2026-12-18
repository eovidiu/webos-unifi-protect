#!/usr/bin/env bash
# Checks the source, then builds the package. Writes the setup values into two generated files that git ignores,
# so that the source code carries no address or view name.
# The setup values come from .env when the file exists, otherwise from the environment (CI).
# Usage: scripts/build.sh [--install]. TV_DEVICE set in the shell wins over .env, for example TV_DEVICE=dormitor scripts/build.sh --install.
set -euo pipefail
cd "$(dirname "$0")/.."

device_from_shell="${TV_DEVICE:-}"
if [ -f .env ]; then
  set -a
  # shellcheck disable=SC1091
  source .env
  set +a
fi
if [ -n "$device_from_shell" ]; then TV_DEVICE="$device_from_shell"; fi

# The values that the package needs. The script names a missing value and never prints a value.
missing=()
for name in UNIFI_CONSOLE_HOST UNIFI_LIVEVIEW_NAME PAIRING_ORIGIN; do
  if [ -z "${!name:-}" ]; then missing+=("$name"); fi
done
if [ "${1:-}" = "--install" ] && [ -z "${TV_DEVICE:-}" ]; then missing+=("TV_DEVICE"); fi
if [ "${#missing[@]}" -ne 0 ]; then
  echo "Missing setup values: ${missing[*]}. Set them in .env (see .env.example) or in the environment." >&2
  exit 1
fi

# The package holds no password and no API key: the user signs in on the TV or with a phone.
# The service builds the QR code address, so only service/config.json carries the pairing values.
CONSOLE_HOST="$UNIFI_CONSOLE_HOST" LIVEVIEW="$UNIFI_LIVEVIEW_NAME" \
PAIRING_ORIGIN="$PAIRING_ORIGIN" PAIRING_TEST_LIFETIME_S="${PAIRING_TEST_LIFETIME_S:-}" node -e '
const fs = require("node:fs");
const config = { consoleHost: process.env.CONSOLE_HOST, liveviewName: process.env.LIVEVIEW };
fs.writeFileSync("app/config.js", "window.UNIFI_CONFIG = " + JSON.stringify(config, null, 2) + ";\n");
const service = { consoleHost: config.consoleHost, pairingOrigin: process.env.PAIRING_ORIGIN };
if (process.env.PAIRING_TEST_LIFETIME_S) {
  service.pairingLifetimeS = Number(process.env.PAIRING_TEST_LIFETIME_S);
  console.warn(`warning: test build, the phone sign-in code lasts ${service.pairingLifetimeS} seconds. Do not ship this build.`);
}
fs.writeFileSync("service/config.json", JSON.stringify(service, null, 2) + "\n");
'

node scripts/check-setup-values.mjs
for file in app/*.js service/*.js; do node --check "$file"; done
node scripts/check-compat.mjs
scripts/check-node8.sh
# Test files, not the folder: Node.js 22 (CI) does not accept a folder for --test.
node --test test/*.test.js test/*.test.mjs
ares-package ./app ./service -o ./dist

app_id=$(node -p 'require("./app/appinfo.json").id')
version=$(node -p 'require("./app/appinfo.json").version')
package="./dist/${app_id}_${version}_all.ipk"
echo "Package: $package"

if [ "${1:-}" = "--install" ]; then
  ares-install -d "$TV_DEVICE" "$package"
  ares-launch -d "$TV_DEVICE" "$app_id"
fi
