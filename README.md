# webOS UniFi Protect

An LG webOS TV application that shows a UniFi Protect camera wall. The application signs in once, keeps the session across TV restarts, and works with the TV remote alone.

## How It Works

- A bundled Node.js service signs in to the UniFi console on the local network and keeps the session.
- The TV plays one video at a time. The focused camera plays live video, and the other cameras show snapshots. The snapshots refresh one camera at a time, in order, about every 2.6 seconds for each camera.
- A single camera opens full screen with live video at the highest camera resolution.
- Sign-in uses the Ubiquiti account: user name, password, console address, and the 2FA code when the console asks for it. The application has no API-key sign-in.
- Sign-in from a phone: the sign-in screen shows a QR code next to the form. The code opens a static page on a Cloudflare Worker (`pairing-web/`) with the same form. The phone encrypts the values with a key from the QR code and sends them directly to the TV on the local network; the values never reach Cloudflare. The TV listens only while the QR code is on screen, and makes a new code every 5 minutes. The specification is the OpenSpec capability `phone-sign-in` (see `AGENTS.md` for the OpenSpec folder).

## Remote Control

The application uses only the navigation ring, the wheel in the center of the ring, and the Back button (↩). The remote needs no other button.

| Screen | Keys |
| --- | --- |
| Camera wall | The ring moves between cameras. A press on the wheel opens the focused camera. Back shows the webOS exit prompt. |
| Options panel | With the pointer, move to the top right corner and select the "Options" button. With the ring, press Up from the top row. The panel opens in the middle of the screen with "View", "Reload cameras", "Account and sign out", and "Close". Back also closes the panel. |
| Single camera | Left and Right switch the camera. A press on the wheel, or Back, returns to the wall. |
| Sign-in | Up and Down move between the fields. The "Show" button reveals the password. The application remembers the last user name and never stores the password. The QR code on the right needs no key: scan it with the phone. |

## Supported TVs

LG TVs with webOS TV 5 or later. The oldest engines are Chrome 68 for the page and Node.js 8 for the service, and one package runs on every supported TV. The project is checked on a webOS 5.6 TV and on a webOS TV SDK 11 TV. TVs with webOS 4 or earlier are not supported. The account sign-in is the only sign-in method.

## Prerequisites

- `@webos-tools/cli` provides `ares-package`, `ares-install`, and `ares-launch`.
- The TV is in Developer Mode and is registered as an ares device. `scripts/build.sh --install` uses `TV_DEVICE` from `.env`; `TV_DEVICE=<device> scripts/build.sh --install` installs on another TV.
- Copy `.env.example` to `.env` and fill in the values. The build script reads these values.
- For the sign-in from a phone: a Cloudflare account, `npx wrangler login` once on the development machine, and the values `PAIRING_ORIGIN` and `PAIRING_WORKER_NAME` in `.env`. Protect the Cloudflare account with 2FA: the account controls the code of the phone page.

## Build and Deploy

```bash
scripts/build.sh            # package only
scripts/build.sh --install  # package, install on the TV, and launch
```

The build script reads `.env` and writes two generated files that git ignores: `app/config.js` and `service/config.json`. The files carry the console address, the preferred view, and the address of the phone page (`PAIRING_ORIGIN`). The source code contains none of these values. Without `.env`, the script reads `UNIFI_CONSOLE_HOST`, `UNIFI_LIVEVIEW_NAME`, and `PAIRING_ORIGIN` from the environment, as in CI, and stops with the name of each missing value. The package name and version come from `app/appinfo.json`.

The package holds no password: the user signs in on the TV or with a phone.

`PAIRING_TEST_LIFETIME_S=30 scripts/build.sh --install` makes a test build in which each phone code lasts 30 seconds and the last-minute warning starts 10 seconds before the end. The script prints a warning. Do not ship that build.

Deploy the phone page after a change in `pairing-web/`:

```bash
scripts/deploy-pairing-web.sh  # deploys pairing-web/ as the Worker PAIRING_WORKER_NAME, then prints the security headers
```

## Checks and Tools

The build script runs these checks before the package step, and stops at the first failure:

- `node scripts/check-setup-values.mjs` fails when a file in git contains a private value from `.env`, for example the console ID.
- `node --check` parses the scripts with the Node.js of the development machine.
- `node scripts/check-compat.mjs` fails when the application page uses a call newer than Chrome 68, when the service uses a call newer than Node.js 8, or when the stylesheet uses a CSS feature newer than Chrome 68, such as `inset` or `gap` in a flexbox rule. The report names the file and the line. A line that ends with the comment `compat-ok: <reason>` is skipped, for example a call that a feature check guards.
- `scripts/check-node8.sh` parses every service file and every script of the page with Node.js 8. Set `NODE8_BIN` in `.env` or in the shell to a Node.js 8 binary, for example the macOS x64 build of Node.js 8.12.0, which runs through Rosetta on Apple silicon. Without `NODE8_BIN`, the script uses the Docker image `node:8`.
- `node --test test/*.test.js test/*.test.mjs` runs the tests of `app/lib.js`, of the sign-in from a phone, and of the livestream relay. `app/lib.js` holds the logic that needs no page: the stream header, the choice of channel, the views, the wall geometry, and the countdown of the phone panel. `test/pairing-crypto.test.mjs` runs the encryption of the phone page against the decryption of the service. `test/pairing.test.mjs` runs the pairing server of the service on 127.0.0.1 against the phone page code. `test/node8-smoke.js` runs on Node.js 8 through `scripts/check-node8.sh`.

`scripts/tv.mjs` drives the application on the TV through the web inspector. The script reads the state, sends presses of the remote and pointer clicks, and saves a screenshot. Run the script without arguments for the usage.

```bash
scripts/tv.mjs state key:right state click:#btn-options shot:/tmp/options.png
```

## Release

GitHub Actions checks every push and pull request (`.github/workflows/ci.yml`) with placeholder setup values. The release package contains your private setup values from `.env`, so build it on your own machine and never upload it to a public repository.

1. Set the same version in `app/appinfo.json` and `service/package.json`, and commit.
2. Build the package: `scripts/build.sh`. The package is `dist/<app id>_<version>_all.ipk`.
3. Deploy the phone page if `pairing-web/` changed: `scripts/deploy-pairing-web.sh`.
4. Install the package on each TV: `ares-install -d <device> dist/*.ipk`, or run `scripts/build.sh --install`.
5. Run the checklist on every supported TV before daily use: start, sign-in on the TV with the 2FA code, sign-in from a phone, camera wall, single camera, options, Back, and the return after another application. A failed step stops the release.

## License

The MIT License covers this project. See `LICENSE`.

`app/webOSTVjs-1.2.13` contains the LG webOSTV.js library under the Apache License 2.0. `app/vendor/qrcode-generator` contains the QR code generator by Kazuhiko Arase (version 2.0.4) under the MIT License; see the `LICENSE` file in that folder. This project is not affiliated with Ubiquiti or LG.
