import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import net from "node:net";
import { createRequire } from "node:module";
import { encryptForTv } from "../pairing-web/public/crypto.js";
import { problem } from "../pairing-web/public/fields.js";
import { parseFragment } from "../pairing-web/public/app.js";

const require = createRequire(import.meta.url);
const pairing = require("../service/pairing.js");
const { Pairing, validatePlaintext, cleanPrefill, decodeBase64url, buildPairingUrl, escapeHtml, pickAddress } = pairing;

const ORIGIN = "https://pairing.example.workers.dev";
const cloud = { v: 1, step: "login", mode: "cloud", email: "user@example.com", password: "secret", localHost: "10.0.0.1" };
// The API-key sign-in no longer exists. These payloads of an older phone page must be rejected.
const localKey = { v: 1, step: "login", mode: "key", keyType: "local", apiKey: "k".repeat(40), localHost: "10.0.0.1" };
const cloudKey = { v: 1, step: "login", mode: "key", keyType: "cloud", apiKey: "k".repeat(40), consoleId: "ABC123:456" };

// ---- Fields ----

const fieldCases = [
  [cloud, true],
  [localKey, false],
  [cloudKey, false],
  [{ ...cloud, mode: undefined }, false],
  [{ v: 1, step: "mfa", mfaCode: "123456" }, true],
  [{ v: 1, step: "mfa", mfaCode: "12345678" }, true],
  [{ v: 1, step: "mfa", mfaCode: "12345" }, false],
  [{ v: 1, step: "mfa", mfaCode: "123456789" }, false],
  [{ v: 1, step: "mfa", mfaCode: "12345a" }, false],
  [{ ...cloud, email: "" }, false],
  [{ ...cloud, email: "e".repeat(254) }, true],
  [{ ...cloud, email: "e".repeat(255) }, false],
  [{ ...cloud, password: "p".repeat(256) }, true],
  [{ ...cloud, password: "p".repeat(257) }, false],
  [{ ...cloud, password: undefined }, false],
  [{ ...cloud, localHost: "[fe80::1]:443" }, true],
  [{ ...cloud, localHost: "10.0.0.1/evil" }, false],
  [{ ...cloud, localHost: "h".repeat(256) }, false],
  [{ ...cloud, mode: "other" }, false],
];

test("the service and the phone page apply the same field rules", () => {
  for (const [data, valid] of fieldCases) {
    assert.equal(validatePlaintext(data) !== null, valid, `service: ${JSON.stringify(data).slice(0, 80)}`);
    assert.equal(problem(data) === null, valid, `page: ${JSON.stringify(data).slice(0, 80)}`);
  }
});

test("the service rejects a plaintext with another version or step", () => {
  assert.equal(validatePlaintext({ ...cloud, v: 2 }), null);
  assert.equal(validatePlaintext({ ...cloud, step: "other" }), null);
  assert.equal(validatePlaintext([cloud]), null);
  assert.equal(validatePlaintext(null), null);
});

test("the service passes only the known fields to the sign-in", () => {
  assert.deepEqual(validatePlaintext({ ...cloud, extra: "x" }).payload, {
    mode: "cloud",
    email: "user@example.com",
    password: "secret",
    localHost: "10.0.0.1",
  });
  assert.equal(validatePlaintext(localKey), null);
});

test("the prefill keeps only non-secret, non-empty values", () => {
  assert.deepEqual(
    cleanPrefill({ mode: "cloud", email: " a@b.c ", password: "secret", apiKey: "key", mfaCode: "123456", localHost: "", keyType: "local", consoleId: "X" }),
    { email: "a@b.c" }
  );
  assert.deepEqual(cleanPrefill(null), {});
});

// ---- Encoding ----

test("base64url decoding is strict", () => {
  assert.deepEqual(decodeBase64url("AQID"), Buffer.from([1, 2, 3]));
  assert.equal(decodeBase64url("AQID="), null);
  assert.equal(decodeBase64url("AQ+D"), null);
  assert.equal(decodeBase64url(""), null);
  assert.equal(decodeBase64url(null), null);
  assert.equal(decodeBase64url("AR"), null); // does not round-trip
});

test("the QR address carries the documented keys and no secret", () => {
  const publicKeyRaw = Buffer.alloc(65, 7);
  const url = buildPairingUrl({
    origin: ORIGIN + "/",
    host: "192.168.1.20",
    port: 8080,
    token: "t".repeat(22),
    publicKeyRaw,
    expiresAt: 1_800_000_000_999,
    prefill: { email: "user@example.com", localHost: "10.0.0.1" },
  });
  assert.ok(url.startsWith(`${ORIGIN}/#v=1&h=192.168.1.20:8080&t=${"t".repeat(22)}&k=`));
  const params = new URLSearchParams(url.split("#")[1]);
  assert.equal(params.get("k"), publicKeyRaw.toString("base64url"));
  assert.equal(params.get("x"), "1800000000");
  assert.deepEqual(JSON.parse(Buffer.from(params.get("p"), "base64url")), { email: "user@example.com", localHost: "10.0.0.1" });
  assert.equal(params.has("m"), false);
  assert.ok(url.length < 400);
  assert.ok(buildPairingUrl({ origin: ORIGIN, host: "h", port: 1, token: "t", publicKeyRaw, expiresAt: 0, prefill: {}, mfa: true }).endsWith("&m=1"));
});

test("HTML escaping covers the five characters", () => {
  assert.equal(escapeHtml(`<a href="x">'&'</a>`), "&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;");
});

test("the address is the first non-internal IPv4, eth0 before wlan0", () => {
  const v4 = (address, internal = false) => ({ address, family: "IPv4", internal });
  assert.equal(pickAddress({ lo: [v4("127.0.0.1", true)], wlan0: [v4("192.168.1.30")], eth0: [{ address: "fe80::1", family: "IPv6", internal: false }, v4("192.168.1.20")] }), "192.168.1.20");
  assert.equal(pickAddress({ lo: [v4("127.0.0.1", true)], usb0: [v4("10.0.0.5")], wlan0: [v4("192.168.1.30")] }), "192.168.1.30");
  assert.equal(pickAddress({ lo: [v4("127.0.0.1", true)] }), null);
  assert.equal(pickAddress({ eth0: [{ address: "192.168.1.40", family: 4, internal: false }] }), "192.168.1.40");
});

// ---- Server ----

function harness({ login = async () => ({ ok: true }), ...options } = {}) {
  const events = [];
  const waiters = [];
  const calls = [];
  const p = new Pairing({
    origin: ORIGIN,
    address: "127.0.0.1",
    listenHost: "127.0.0.1",
    preferredPort: 0,
    performLogin: async (payload) => {
      calls.push(payload);
      return login(payload);
    },
    emit: (event) => {
      events.push(event);
      for (const w of waiters.splice(0)) w();
    },
    ...options,
  });
  // Resolves with the next event of this state that arrives after `from`.
  const next = async (state, from = events.length) => {
    for (;;) {
      const found = events.slice(from).find((e) => e.state === state);
      if (found) return found;
      await new Promise((resolve) => waiters.push(resolve));
    }
  };
  return { p, events, calls, next };
}

function qr(url) {
  const params = new URLSearchParams(url.split("#")[1]);
  return { h: params.get("h"), t: params.get("t"), k: params.get("k"), m: params.get("m") };
}

async function submitUrl(url, payload, overrides = {}) {
  const code = qr(url);
  const enc = await encryptForTv({ token: overrides.encryptToken || code.t, tvPublicKey: overrides.tvPublicKey || code.k, payload });
  const q = new URLSearchParams({ t: overrides.t || code.t, e: enc.e, i: enc.i, c: enc.c });
  return `http://${code.h}/s?${q}`;
}

async function get(url, init) {
  const res = await fetch(url, init);
  return { status: res.status, text: await res.text(), headers: res.headers };
}

function portOpen(port) {
  return new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1");
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

const portOf = (url) => Number(qr(url).h.split(":")[1]);

test("a valid submission signs in, answers the phone, and closes the port", async () => {
  const { p, events, calls, next } = harness();
  await p.start({ mode: "cloud", email: "user@example.com", password: "never" });
  const ready = await next("ready", 0);
  assert.equal(ready.step, "login");
  assert.equal(ready.rotatesAt - ready.warnAt, 60_000);
  assert.ok(!ready.url.includes("never"));
  const res = await get(await submitUrl(ready.url, cloud));
  assert.equal(res.status, 200);
  assert.match(res.text, /Signed in\. Look at your TV\./);
  assert.equal(res.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.match(res.headers.get("content-security-policy"), /^default-src 'none'; style-src 'sha256-[A-Za-z0-9+/]+=*'$/);
  assert.equal(res.headers.get("referrer-policy"), "no-referrer");
  assert.doesNotMatch(res.text, /<script/i);
  assert.deepEqual(calls, [{ mode: "cloud", email: "user@example.com", password: "secret", localHost: "10.0.0.1" }]);
  assert.deepEqual(events.map((e) => e.state), ["ready", "received", "result"]);
  assert.equal(events[2].ok, true);
  assert.equal(await portOpen(portOf(ready.url)), false);
  p.stop();
});

test("request checks answer 405, 404, and 414 without signing in", async () => {
  const { p, calls, next } = harness();
  await p.start({});
  const ready = await next("ready", 0);
  const base = `http://${qr(ready.url).h}`;
  assert.equal((await get(`${base}/s`, { method: "POST" })).status, 405);
  assert.equal((await get(`${base}/other`)).status, 404);
  assert.equal((await get(`${base}/s?t=${"a".repeat(9000)}`)).status, 414);
  assert.equal((await get(`${base}/s`)).status, 404);
  const valid = new URL(await submitUrl(ready.url, cloud));
  for (const [key, value] of [["e", "AAAA"], ["i", "AAAA"], ["t", "short"], ["c", "not base64url!"]]) {
    const u = new URL(valid);
    u.searchParams.set(key, value);
    assert.equal((await get(u)).status, 404, key);
  }
  const unknown = new URL(valid);
  unknown.searchParams.set("t", crypto.randomBytes(16).toString("base64url"));
  assert.equal((await get(unknown)).status, 404);
  assert.equal(calls.length, 0);
  p.stop();
});

test("a valid token encrypted to another key gets 404 and the server keeps listening", async () => {
  const { p, events, calls, next } = harness();
  await p.start({});
  const ready = await next("ready", 0);
  const other = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey.export({ format: "jwk" });
  const otherRaw = Buffer.concat([Buffer.from([4]), Buffer.from(other.x, "base64url"), Buffer.from(other.y, "base64url")]).toString("base64url");
  const res = await get(await submitUrl(ready.url, cloud, { tvPublicKey: otherRaw }));
  assert.equal(res.status, 404);
  assert.match(res.text, /Not found\./);
  assert.deepEqual(events.map((e) => e.state), ["ready"]);
  assert.equal(calls.length, 0);
  assert.equal(await portOpen(portOf(ready.url)), true);
  // The right key still works afterwards.
  assert.equal((await get(await submitUrl(ready.url, cloud))).status, 200);
  p.stop();
});

test("a correctly encrypted API-key submission gets 404 and does not sign in", async () => {
  const { p, events, calls, next } = harness();
  await p.start({});
  const ready = await next("ready", 0);
  for (const payload of [localKey, cloudKey]) {
    const res = await get(await submitUrl(ready.url, payload));
    assert.equal(res.status, 404);
    assert.match(res.text, /Not found\./);
  }
  assert.deepEqual(events.map((e) => e.state), ["ready"]);
  assert.equal(calls.length, 0);
  p.stop();
});

test("five failed decryptions remove the token and show a new code", async () => {
  const { p, next } = harness();
  await p.start({});
  const first = await next("ready", 0);
  const wrongAad = async () => get(await submitUrl(first.url, cloud, { encryptToken: crypto.randomBytes(16).toString("base64url") }));
  for (let i = 0; i < 4; i++) assert.equal((await wrongAad()).status, 404);
  const from = 1;
  assert.equal((await wrongAad()).status, 404);
  const second = await next("ready", from);
  assert.notEqual(qr(second.url).t, qr(first.url).t);
  // The removed token is unknown, not ended.
  assert.equal((await get(await submitUrl(first.url, cloud))).status, 404);
  assert.equal((await get(await submitUrl(second.url, cloud))).status, 200);
  p.stop();
});

test("a token that ended by rotation gets 410", async () => {
  const { p, next } = harness({ lifetimeMs: 150 });
  await p.start({});
  const first = await next("ready", 0);
  assert.equal(first.rotatesAt - first.warnAt, 10_000);
  const second = await next("ready", 1);
  assert.notEqual(qr(second.url).t, qr(first.url).t);
  const res = await get(await submitUrl(first.url, cloud));
  assert.equal(res.status, 410);
  assert.match(res.text, /This code has ended\. Scan the new code on the TV\./);
  p.stop();
});

test("a failed sign-in shows the error and a new code, and the old URL no longer works", async () => {
  const { p, events, next } = harness({ login: async () => ({ ok: false, error: "Bad <password>" }) });
  await p.start({});
  const first = await next("ready", 0);
  const url = await submitUrl(first.url, cloud);
  const res = await get(url);
  assert.equal(res.status, 200);
  assert.match(res.text, /Sign-in failed: Bad &lt;password&gt;\. Scan the new code on the TV to try again\./);
  const second = await next("ready", 1);
  assert.deepEqual(events.map((e) => e.state), ["ready", "received", "result", "ready"]);
  assert.equal(events[2].error, "Bad <password>");
  assert.notEqual(qr(second.url).t, qr(first.url).t);
  // Replay: refused when the port changed, 404 when the new server took the same port.
  const replay = await fetch(url).then((r) => r.status, () => "refused");
  assert.ok(replay === 404 || replay === "refused", String(replay));
  p.stop();
});

test("a field that breaks a limit gets 404 and no sign-in", async () => {
  const { p, calls, next } = harness();
  await p.start({});
  const ready = await next("ready", 0);
  assert.equal((await get(await submitUrl(ready.url, { ...cloud, password: "p".repeat(257) }))).status, 404);
  assert.equal(calls.length, 0);
  p.stop();
});

test("a 2FA step submission without a pending step gets 404", async () => {
  const { p, calls, next } = harness();
  await p.start({});
  const ready = await next("ready", 0);
  assert.equal((await get(await submitUrl(ready.url, { v: 1, step: "mfa", mfaCode: "123456" }))).status, 404);
  assert.equal(calls.length, 0);
  p.stop();
});

test("the 2FA step keeps the account values in memory and completes with the code", async () => {
  let attempt = 0;
  const { p, events, calls, next } = harness({ login: async () => (++attempt === 1 ? { ok: false, mfaRequired: true, message: "Enter your 2FA / MFA code" } : { ok: true }) });
  await p.start({ mode: "cloud", email: "user@example.com" });
  const first = await next("ready", 0);
  const res = await get(await submitUrl(first.url, cloud));
  assert.match(res.text, /Your account needs a 2FA code\. Scan the new code on the TV\./);
  const mfaReady = await next("ready", 1);
  assert.deepEqual(events.slice(1).map((e) => e.state), ["received", "result", "ready"]);
  assert.equal(events[2].mfaRequired, true);
  assert.equal(mfaReady.step, "mfa");
  assert.equal(qr(mfaReady.url).m, "1");
  const done = await get(await submitUrl(mfaReady.url, { v: 1, step: "mfa", mfaCode: "654321" }));
  assert.match(done.text, /Signed in\./);
  assert.deepEqual(calls[1], { mode: "cloud", email: "user@example.com", password: "secret", localHost: "10.0.0.1", mfaCode: "654321" });
  assert.equal(p.pending, null);
  p.stop();
});

test("an unused 2FA step ends after the hold time with a normal code", async () => {
  const { p, next } = harness({ mfaHoldMs: 100, login: async () => ({ ok: false, mfaRequired: true }) });
  await p.start({});
  const first = await next("ready", 0);
  await get(await submitUrl(first.url, cloud));
  const mfaReady = await next("ready", 1);
  assert.equal(mfaReady.step, "mfa");
  const normal = await next("ready", 4);
  assert.equal(normal.step, "login");
  assert.equal(qr(normal.url).m, null);
  assert.equal(p.pending, null);
  p.stop();
});

test("stop closes the port and clears the 2FA values", async () => {
  const { p, next } = harness({ login: async () => ({ ok: false, mfaRequired: true }) });
  await p.start({});
  const first = await next("ready", 0);
  await get(await submitUrl(first.url, cloud));
  const mfaReady = await next("ready", 1);
  p.stop();
  assert.equal(p.pending, null);
  assert.equal(await portOpen(portOf(mfaReady.url)), false);
});

test("a taken preferred port falls back to a system-assigned port", async () => {
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, "127.0.0.1", resolve));
  const taken = blocker.address().port;
  const { p, next } = harness({ preferredPort: taken });
  await p.start({});
  const ready = await next("ready", 0);
  assert.notEqual(portOf(ready.url), taken);
  assert.equal(await portOpen(portOf(ready.url)), true);
  p.stop();
  blocker.close();
});

test("without an origin or a network address the pairing is unavailable", async () => {
  const a = harness({ origin: "" });
  await a.p.start({});
  assert.deepEqual(a.events, [{ state: "unavailable", error: "the build has no PAIRING_ORIGIN" }]);
  const b = harness({ address: null, networkInterfaces: { lo: [{ address: "127.0.0.1", family: "IPv4", internal: true }] } });
  await b.p.start({});
  assert.deepEqual(b.events, [{ state: "unavailable", error: "the TV has no network address" }]);
});

test("a prefill update keeps the token and changes the address", async () => {
  const { p, events, next } = harness();
  await p.start({ email: "a@example.com" });
  const ready = await next("ready", 0);
  const url = p.updatePrefill({ mode: "key", keyType: "local", localHost: "10.0.0.9", apiKey: "secret-key", consoleId: "ABC:1" });
  assert.equal(qr(url).t, qr(ready.url).t);
  assert.deepEqual(JSON.parse(Buffer.from(new URLSearchParams(url.split("#")[1]).get("p"), "base64url")), { localHost: "10.0.0.9" });
  assert.equal(events.length, 1);
  p.stop();
});

test("the phone page reads the address that the service builds, and rejects a malformed one", () => {
  const publicKeyRaw = Buffer.alloc(65, 9);
  const token = crypto.randomBytes(16).toString("base64url");
  const prefill = { email: "user@example.com", localHost: "10.0.0.1" };
  const url = buildPairingUrl({ origin: ORIGIN, host: "192.168.1.20", port: 8080, token, publicKeyRaw, expiresAt: 1_800_000_000_000, prefill, mfa: true });
  const hash = "#" + url.split("#")[1];
  assert.deepEqual(parseFragment(hash), {
    h: "192.168.1.20:8080",
    t: token,
    k: publicKeyRaw.toString("base64url"),
    expiresAt: 1_800_000_000_000,
    prefill,
    mfa: true,
  });
  assert.equal(parseFragment(""), null);
  assert.equal(parseFragment(hash.replace("v=1", "v=2")), null);
  assert.equal(parseFragment(hash.replace("h=192.168.1.20:8080", "h=evil.example:80")), null);
  assert.equal(parseFragment(hash.replace(`t=${token}`, "t=short")), null);
  assert.equal(parseFragment(hash.replace(/p=[^&]+/, "p=bm90IGpzb24")), null);
  assert.equal(parseFragment(hash.replace("m=1", "m=2")), null);
});

// Every kind of answer: the policy names the hash of the one style element, and nothing else can load.
function checkPage(res, kind, text) {
  const styles = [...res.text.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]);
  assert.equal(styles.length, 1, `${kind}: one style element`);
  const hash = crypto.createHash("sha256").update(styles[0], "utf8").digest("base64");
  assert.equal(res.headers.get("content-security-policy"), `default-src 'none'; style-src 'sha256-${hash}'`);
  assert.doesNotMatch(res.text, /<script|\ssrc=|\shref=|@import|url\(/i, `${kind}: no script or outside resource`);
  assert.match(res.text, new RegExp(`<main class="card ${kind}">`), `${kind}: card kind`);
  assert.ok(res.text.includes(`<p class="message">${text}</p>`), `${kind}: message`);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(res.headers.get("referrer-policy"), "no-referrer");
}

test("every answer page is styled by its hashed style element and loads nothing else", async () => {
  // Rejected requests and an ended code: a short lifetime makes the first code end.
  const short = harness({ lifetimeMs: 150 });
  await short.p.start({});
  const first = await short.next("ready", 0);
  const base = `http://${qr(first.url).h}`;
  const neutral = await get(`${base}/other`);
  assert.equal(neutral.status, 404);
  checkPage(neutral, "neutral", "Not found.");
  checkPage(await get(`${base}/s`, { method: "POST" }), "neutral", "Method not allowed.");
  const ended = await submitUrl(first.url, cloud);
  await short.next("ready", 1);
  const endedRes = await get(ended);
  assert.equal(endedRes.status, 410);
  checkPage(endedRes, "warning", "This code has ended. Scan the new code on the TV.");
  short.p.stop();

  // Sign-in results, with the normal lifetime: failure, 2FA needed, success.
  let attempt = 0;
  const results = [{ ok: false, error: "Bad <b>password</b>" }, { ok: false, mfaRequired: true }, { ok: true }];
  const { p, next } = harness({ login: async () => results[attempt++] });
  await p.start({});
  let ready = await next("ready", 0);
  const failed = await get(await submitUrl(ready.url, cloud));
  assert.equal(failed.status, 200);
  checkPage(failed, "error", "Sign-in failed: Bad &lt;b&gt;password&lt;/b&gt;. Scan the new code on the TV to try again.");
  ready = await next("ready", 1);
  checkPage(await get(await submitUrl(ready.url, cloud)), "info", "Your account needs a 2FA code. Scan the new code on the TV.");
  ready = await next("ready", 4);
  checkPage(await get(await submitUrl(ready.url, { v: 1, step: "mfa", mfaCode: "123456" })), "success", "Signed in. Look at your TV.");
  p.stop();
});
