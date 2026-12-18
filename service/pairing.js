"use strict";

// Sign-in from a phone. While the QR code shows on the TV, an HTTP server on the local network accepts one
// encrypted submission from the phone page, and signs in with the same code as the TV form.
// This module needs no Luna: service.js passes in the sign-in function and the event callback.
// Specification: OpenSpec capability `phone-sign-in`.

const crypto = require("crypto");
const http = require("http");
const os = require("os");
const { URLSearchParams } = require("url");
const { createPairingKey, decryptFromPhone, toBase64url, fromBase64url } = require("./pairing-crypto.js");

const LIFETIME_MS = 5 * 60 * 1000;
const WARNING_MS = 60 * 1000;
const TEST_WARNING_MS = 10 * 1000;
const MFA_HOLD_MS = 2 * 60 * 1000;
const MAX_FAILURES = 5;
const MAX_ENDED = 10;
const MAX_TARGET = 8192;
const CONNECTION_TIMEOUT_MS = 30 * 1000;
const PREFERRED_PORT = 8080;

// ---- Fields (spec section 6.1). pairing-web/public/fields.js holds the same rules for the phone page. ----

const HOST_RE = /^[A-Za-z0-9.\-:[\]]+$/;
const MFA_RE = /^[0-9]{6,8}$/;

const isText = (v, max) => typeof v === "string" && v.length > 0 && v.length <= max;

// Returns the payload for performLogin, or null when a field breaks a rule.
// step "login" carries the form values; step "mfa" carries only the 2FA code.
// Only the account sign-in exists (mode "cloud"); a payload that asks for any other sign-in is rejected.
function validatePlaintext(data) {
  if (!data || typeof data !== "object" || Array.isArray(data) || data.v !== 1) return null;
  if (data.step === "mfa") return MFA_RE.test(data.mfaCode || "") ? { step: "mfa", mfaCode: data.mfaCode } : null;
  if (data.step !== "login" || data.mode !== "cloud") return null;
  if (!isText(data.email, 254) || !isText(data.password, 256)) return null;
  if (!isText(data.localHost, 255) || !HOST_RE.test(data.localHost)) return null;
  return { step: "login", payload: { mode: "cloud", email: data.email, password: data.password, localHost: data.localHost } };
}

// The non-secret values of the TV form that the QR code carries. Empty and unknown values are left out.
function cleanPrefill(prefill) {
  const out = {};
  if (!prefill || typeof prefill !== "object") return out;
  for (const [key, max] of [["email", 254], ["localHost", 255]]) {
    const value = typeof prefill[key] === "string" ? prefill[key].trim() : "";
    if (value && value.length <= max) out[key] = value;
  }
  return out;
}

// ---- Encoding and pages ----

// Strict base64url: no padding, no other characters, and the text must round-trip.
const decodeBase64url = fromBase64url;

function buildPairingUrl({ origin, host, port, token, publicKeyRaw, expiresAt, prefill, mfa }) {
  const p = toBase64url(Buffer.from(JSON.stringify(prefill)));
  const k = toBase64url(publicKeyRaw);
  const x = Math.floor(expiresAt / 1000);
  return `${origin.replace(/\/+$/, "")}/#v=1&h=${host}:${port}&t=${token}&k=${k}&x=${x}&p=${p}${mfa ? "&m=1" : ""}`;
}

const HTML_ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);

// The look of the phone form (pairing-web/public/style.css): dark background, a card, the message large and centered.
// The policy allows exactly this style element, by its hash; scripts and every outside resource stay blocked.
const PAGE_STYLE =
  "*{box-sizing:border-box;margin:0;padding:0}" +
  "body{min-height:100vh;min-height:100dvh;display:flex;align-items:center;justify-content:center;padding:24px;" +
  "background:#0a0e14 radial-gradient(circle at top,#132238,#0a0e14 70%) fixed;color:#eef3f8;" +
  'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}' +
  ".card{width:100%;max-width:520px;padding:32px 24px 36px;border-radius:14px;background:rgba(17,24,36,0.96);" +
  "border:1px solid #263449;border-top:4px solid var(--accent);text-align:center}" +
  ".success{--accent:#22c55e}.info{--accent:#00a0ff}.error{--accent:#ef4444}.warning{--accent:#fbbf24}.neutral{--accent:#99aabb}" +
  "h1{font-size:17px;font-weight:600;color:#99aabb;margin-bottom:24px}" +
  ".mark{width:64px;height:64px;margin:0 auto 20px;border-radius:50%;border:3px solid var(--accent);color:var(--accent);" +
  "display:flex;align-items:center;justify-content:center;font-size:30px;font-weight:700;line-height:1}" +
  ".info .mark{font-size:19px}" +
  ".message{font-size:26px;line-height:1.35;font-weight:600}";

const RESPONSE_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Content-Security-Policy": `default-src 'none'; style-src 'sha256-${crypto.createHash("sha256").update(PAGE_STYLE, "utf8").digest("base64")}'`,
  "Referrer-Policy": "no-referrer",
  Connection: "close",
};

// kind: success, info (2FA needed), error (sign-in failed), warning (code ended), neutral (rejected request).
const MARK = { success: "✓", info: "2FA", error: "!", warning: "⏱", neutral: "?" };

function page(kind, text) {
  return (
    '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    `<title>UniFi Protect TV</title><style>${PAGE_STYLE}</style></head><body>` +
    `<main class="card ${kind}"><h1>UniFi Protect TV</h1><div class="mark" aria-hidden="true">${MARK[kind]}</div>` +
    `<p class="message">${escapeHtml(text)}</p></main></body></html>`
  );
}

const TEXT = {
  ok: "Signed in. Look at your TV.",
  mfa: "Your account needs a 2FA code. Scan the new code on the TV.",
  failed: (message) => `Sign-in failed: ${message}. Scan the new code on the TV to try again.`,
  ended: "This code has ended. Scan the new code on the TV.",
  notFound: "Not found.",
  method: "Method not allowed.",
  tooLong: "Request too long.",
};

function resultText(result) {
  if (result.ok) return TEXT.ok;
  if (result.mfaRequired) return TEXT.mfa;
  return TEXT.failed(String(result.error || result.message || "unknown error").replace(/\.+$/, ""));
}

const resultKind = (result) => (result.ok ? "success" : result.mfaRequired ? "info" : "error");

// ---- Network address ----

// The first non-internal IPv4 address: eth0 first, then wlan0, then any other interface.
function pickAddress(interfaces = os.networkInterfaces()) {
  const names = Object.keys(interfaces).sort((a, b) => rank(a) - rank(b));
  for (const name of names) {
    for (const info of interfaces[name] || []) {
      if (!info.internal && (info.family === "IPv4" || info.family === 4)) return info.address;
    }
  }
  return null;
}

const rank = (name) => (name === "eth0" ? 0 : name === "wlan0" ? 1 : 2);

// ---- Pairing ----

class Pairing {
  // options: origin, performLogin(payload) -> result, emit(event), lifetimeMs, mfaHoldMs, listenHost,
  // address or networkInterfaces (both for tests), preferredPort, now.
  constructor(options) {
    this.origin = options.origin;
    this.performLogin = options.performLogin;
    this.emit = options.emit;
    this.lifetimeMs = options.lifetimeMs || LIFETIME_MS;
    this.warningMs = this.lifetimeMs < LIFETIME_MS ? TEST_WARNING_MS : WARNING_MS;
    this.mfaHoldMs = options.mfaHoldMs || MFA_HOLD_MS;
    this.listenHost = options.listenHost || "0.0.0.0";
    this.address = options.address || null;
    this.networkInterfaces = options.networkInterfaces;
    this.preferredPort = options.preferredPort === undefined ? PREFERRED_PORT : options.preferredPort;
    this.now = options.now || Date.now;
    this.prefill = {};
    this.server = null;
    this.port = 0;
    this.active = null; // { token, privateKey, publicKeyRaw, expiresAt, failures }
    this.ended = []; // [{ token, expiresAt }]
    this.rotateTimer = null;
    this.pending = null; // 2FA step: { email, password, localHost, timer }
    this.stopped = false;
  }

  async start(prefill) {
    this.prefill = cleanPrefill(prefill);
    if (!this.origin) return this.unavailable("the build has no PAIRING_ORIGIN");
    await this.openServer();
  }

  // Updates the non-secret values for the QR code. Returns the address with the current token, or "" without one.
  updatePrefill(prefill) {
    this.prefill = cleanPrefill(prefill);
    return this.active ? this.url() : "";
  }

  stop() {
    this.stopped = true;
    this.clearPending();
    this.closeServer();
  }

  unavailable(error) {
    this.emit({ state: "unavailable", error });
  }

  async openServer() {
    const address = this.address || pickAddress(this.networkInterfaces);
    if (!address) return this.unavailable("the TV has no network address");
    const server = http.createServer((req, res) => this.handle(req, res));
    server.requestTimeout = CONNECTION_TIMEOUT_MS;
    server.headersTimeout = CONNECTION_TIMEOUT_MS;
    server.setTimeout(CONNECTION_TIMEOUT_MS, (socket) => socket.destroy());
    try {
      this.port = await listen(server, this.preferredPort, this.listenHost).catch((err) => {
        if (err.code !== "EADDRINUSE" || this.preferredPort === 0) throw err;
        return listen(server, 0, this.listenHost);
      });
    } catch (err) {
      return this.unavailable(`no port could be opened (${err.code || err.message})`);
    }
    if (this.stopped) {
      server.close();
      return;
    }
    this.server = server;
    this.host = address;
    this.ended = [];
    this.rotate();
  }

  closeServer() {
    clearTimeout(this.rotateTimer);
    this.rotateTimer = null;
    this.active = null;
    this.ended = [];
    if (this.server) this.server.close();
    this.server = null;
  }

  // A new key pair and token. The previous token ends, and a late request with it gets 410.
  rotate() {
    clearTimeout(this.rotateTimer);
    if (this.active) {
      this.ended.push({ token: this.active.token, expiresAt: this.active.expiresAt });
      if (this.ended.length > MAX_ENDED) this.ended.shift();
    }
    const { privateKey, publicKeyRaw } = createPairingKey();
    const expiresAt = this.now() + this.lifetimeMs;
    this.active = { token: toBase64url(crypto.randomBytes(16)), privateKey, publicKeyRaw, expiresAt, failures: 0 };
    this.rotateTimer = setTimeout(() => this.rotate(), this.lifetimeMs);
    this.emit({ state: "ready", url: this.url(), rotatesAt: expiresAt, warnAt: expiresAt - this.warningMs, step: this.pending ? "mfa" : "login" });
  }

  url() {
    const a = this.active;
    return buildPairingUrl({
      origin: this.origin,
      host: this.host,
      port: this.port,
      token: a.token,
      publicKeyRaw: a.publicKeyRaw,
      expiresAt: a.expiresAt,
      prefill: this.prefill,
      mfa: Boolean(this.pending),
    });
  }

  // Rejected requests are neutral, an ended code is a warning; sign-in results pass their own kind.
  answer(res, status, text, kind = status === 410 ? "warning" : "neutral") {
    res.writeHead(status, RESPONSE_HEADERS);
    res.end(page(kind, text));
  }

  async handle(req, res) {
    // 1. Method and path.
    if (req.method !== "GET") return this.answer(res, 405, TEXT.method);
    const target = req.url || "";
    const query = target.indexOf("?");
    const pathname = query < 0 ? target : target.slice(0, query);
    if (pathname !== "/s") return this.answer(res, 404, TEXT.notFound);
    // 2. Length.
    if (Buffer.byteLength(target) > MAX_TARGET) return this.answer(res, 414, TEXT.tooLong);
    // 3. Parameters.
    const params = new URLSearchParams(query < 0 ? "" : target.slice(query + 1));
    const token = params.get("t") || "";
    const tokenBytes = decodeBase64url(token);
    const phoneKey = decodeBase64url(params.get("e"));
    const iv = decodeBase64url(params.get("i"));
    const ciphertext = decodeBase64url(params.get("c"));
    if (!tokenBytes || tokenBytes.length !== 16 || !phoneKey || phoneKey.length !== 65 || !iv || iv.length !== 12 || !ciphertext) {
      return this.answer(res, 404, TEXT.notFound);
    }
    // 4. Token.
    const entry = this.active && sameToken(this.active.token, token) ? this.active : null;
    if (!entry) {
      const ended = this.ended.some((e) => sameToken(e.token, token));
      return this.answer(res, ended ? 410 : 404, ended ? TEXT.ended : TEXT.notFound);
    }
    // 5. Decryption.
    let plaintext;
    try {
      plaintext = decryptFromPhone({ privateKey: entry.privateKey, token, phoneKey, iv, ciphertext });
    } catch (_) {
      entry.failures += 1;
      if (entry.failures >= MAX_FAILURES) {
        // Too many guesses for this token: drop it, without a 410 for it later, and show a new code.
        this.active = null;
        this.rotate();
      }
      return this.answer(res, 404, TEXT.notFound);
    }
    // 6. Fields.
    let data;
    try {
      data = JSON.parse(plaintext.toString("utf8"));
    } catch (_) {
      return this.answer(res, 404, TEXT.notFound);
    }
    const submission = validatePlaintext(data);
    if (!submission) return this.answer(res, 404, TEXT.notFound);
    // 7. 2FA step.
    if (submission.step === "mfa" && !this.pending) return this.answer(res, 404, TEXT.notFound);

    await this.signIn(submission, res);
  }

  async signIn(submission, res) {
    this.closeServer();
    this.emit({ state: "received" });
    let payload = submission.payload;
    if (submission.step === "mfa") {
      const { email, password, localHost } = this.pending;
      payload = { mode: "cloud", email, password, localHost, mfaCode: submission.mfaCode };
    }
    this.clearPending();
    let result;
    try {
      result = await this.performLogin(payload);
    } catch (err) {
      result = { ok: false, error: err.message };
    }
    if (!result.ok && result.mfaRequired && payload.mode === "cloud" && !this.stopped) this.holdForMfa(payload);
    this.answer(res, 200, resultText(result), resultKind(result));
    this.emit({ state: "result", ok: Boolean(result.ok), error: result.ok ? undefined : result.error || result.message, mfaRequired: Boolean(result.mfaRequired) });
    if (!result.ok && !this.stopped) await this.openServer();
  }

  // Keeps the account values in memory for the 2FA code. The password is never written to disk.
  holdForMfa({ email, password, localHost }) {
    const timer = setTimeout(() => {
      this.clearPending();
      // Continue with a normal code when the 2FA step ends unused.
      if (this.server) this.rotate();
    }, this.mfaHoldMs);
    this.pending = { email, password, localHost, timer };
  }

  clearPending() {
    if (this.pending) clearTimeout(this.pending.timer);
    this.pending = null;
  }
}

function sameToken(a, b) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.removeListener("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener("error", onError);
      resolve(server.address().port);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
}

module.exports = {
  Pairing,
  validatePlaintext,
  cleanPrefill,
  decodeBase64url,
  buildPairingUrl,
  escapeHtml,
  pickAddress,
  resultText,
  MFA_HOLD_MS,
};
