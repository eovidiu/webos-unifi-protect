"use strict";

const Service = require("webos-service");
const crypto = require("crypto");
const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const { URL, URLSearchParams } = require("url");
const { Pairing } = require("./pairing.js");
const { createBacklogRelay, readUInt64BE } = require("./live-relay.js");

const SERVICE_ID = "com.eovidiu.unifiprotect.service";
// The build writes config.json from .env. Without the file, the user types the values on the sign-in screen.
let config = {};
try {
  config = require("./config.json");
} catch (_) {}
const DEFAULT_LOCAL_HOST = config.consoleHost || "";

const service = new Service(SERVICE_ID);

// Sign-in state, persisted so it survives TV restarts. The only sign-in is a console session (cookie) from the account sign-in.
let state = {
  mode: "local",
  email: "",
  cookies: {}, // name -> value
  csrfToken: "",
  localHost: DEFAULT_LOCAL_HOST,
  updatedAt: null,
};

let storagePath = null;
let bridgePort = 0;
// Other apps on the TV can reach 127.0.0.1, so every bridge request must carry this per-run key.
const bridgeKey = crypto.randomBytes(16).toString("hex");
// A stalled player must not make the service buffer video without bound.
const LIVE_BACKLOG_LIMIT = 8 * 1024 * 1024;

function resolveStoragePath() {
  const candidates = [
    process.env.HOME ? path.join(process.env.HOME, ".unifi-protect-auth.json") : null,
    "/media/developer/.unifi-protect-auth.json",
    path.join(__dirname, ".unifi-protect-auth.json"),
    "/tmp/.unifi-protect-auth.json",
  ].filter(Boolean);

  for (const p of candidates) {
    try {
      const dir = path.dirname(p);
      makeDirectory(dir);
      const testFile = p + ".probe";
      fs.writeFileSync(testFile, "ok", { mode: 0o600 });
      fs.unlinkSync(testFile);
      return p;
    } catch (_) {
      // try next candidate
    }
  }
  return "/tmp/.unifi-protect-auth.json";
}

// fs.mkdirSync with { recursive: true } needs Node.js 10.12. This loop works on Node.js 8.
function makeDirectory(dir) {
  if (fs.existsSync(dir)) return;
  makeDirectory(path.dirname(dir));
  fs.mkdirSync(dir);
}

function loadState() {
  storagePath = resolveStoragePath();
  try {
    if (fs.existsSync(storagePath)) {
      const raw = JSON.parse(fs.readFileSync(storagePath, "utf8"));
      // An older version could save an API-key sign-in. That sign-in no longer exists: the TV is signed out.
      if (raw.mode && raw.mode !== "local") {
        fs.unlinkSync(storagePath);
        return;
      }
      state = { ...state, ...raw };
      delete state.consoleId;
      delete state.apiKey;
    }
  } catch (err) {
    console.error("Failed to load auth state:", err.message);
  }
}

function saveState() {
  if (!storagePath) storagePath = resolveStoragePath();
  state.updatedAt = new Date().toISOString();
  fs.writeFileSync(storagePath, JSON.stringify(state, null, 2), { mode: 0o600 });
}

function clearState() {
  state = {
    mode: "local",
    email: "",
    cookies: {},
    csrfToken: "",
    localHost: "",
    updatedAt: null,
  };
  try {
    if (storagePath && fs.existsSync(storagePath)) fs.unlinkSync(storagePath);
  } catch (_) {}
}

function cookieHeader() {
  return Object.entries(state.cookies)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

function absorbSetCookies(headers) {
  const list = headers.getSetCookie ? headers.getSetCookie() : [];
  for (const raw of list) {
    const first = raw.split(";")[0];
    const idx = first.indexOf("=");
    if (idx > 0) {
      const name = first.slice(0, idx).trim();
      const val = first.slice(idx + 1).trim();
      if (val === "" || val === "deleted") {
        delete state.cookies[name];
      } else {
        state.cookies[name] = val;
      }
    }
  }
  const csrf = headers.get("x-csrf-token") || headers.get("x-updated-csrf-token");
  if (csrf) state.csrfToken = csrf;
}

function isAuthenticated() {
  return Object.keys(state.cookies).length > 0;
}

// The console uses a self-signed certificate. Keep-alive avoids a TLS handshake per snapshot.
const insecureAgent = new https.Agent({ rejectUnauthorized: false, keepAlive: true, maxSockets: 6 });

function httpsRequestBinary(urlStr, headers = {}, allowInsecure = false) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const req = https.request(
      {
        hostname: u.hostname,
        port: u.port || 443,
        path: u.pathname + u.search,
        method: "GET",
        headers,
        agent: allowInsecure ? insecureAgent : undefined,
        timeout: 10000,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      }
    );
    req.on("timeout", () => {
      req.destroy(new Error("Request timeout"));
    });
    req.on("error", reject);
    req.end();
  });
}

function protectBaseUrl() {
  const host = state.localHost.replace(/^https?:\/\//, "").replace(/\/+$/, "");
  return `https://${host}/proxy/protect/api`;
}

function protectHeaders(extra = {}) {
  const h = {
    Accept: "application/json",
    "User-Agent": "Mozilla/5.0 (Web0S; Linux/SmartTV) Chrome/132.0.0.0 Safari/537.36",
    ...extra,
  };
  const ck = cookieHeader();
  if (ck) h.Cookie = ck;
  if (state.csrfToken) h["X-CSRF-Token"] = state.csrfToken;
  return h;
}

async function fetchProtectJson(apiPath) {
  const url = `${protectBaseUrl()}${apiPath}`;
  const res = await httpsRequestBinary(url, protectHeaders(), state.mode === "local");
  if (res.headers["set-cookie"]) {
    absorbSetCookies({
      getSetCookie: () =>
        Array.isArray(res.headers["set-cookie"])
          ? res.headers["set-cookie"]
          : [res.headers["set-cookie"]],
      get: (k) => res.headers[k.toLowerCase()],
    });
    saveState();
  }
  if (res.status === 401 || res.status === 403 || res.status === 302) {
    const err = new Error(`Auth required (HTTP ${res.status})`);
    err.status = res.status;
    throw err;
  }
  if (res.status < 200 || res.status >= 300) {
    const err = new Error(`Protect HTTP ${res.status}: ${res.body.toString("utf8").slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }
  const raw = res.body.toString("utf8");
  if (raw.replace(/^\s+/, "").startsWith("<")) {
    const err = new Error("Protect returned HTML instead of JSON (session/route mismatch)");
    err.status = 401;
    throw err;
  }
  return JSON.parse(raw);
}

async function loginCloud({ email, password, mfaCode, localHost }) {
  const host = (localHost || state.localHost || DEFAULT_LOCAL_HOST)
    .replace(/^https?:\/\//, "")
    .replace(/\/+$/, "");
  if (!host) return { ok: false, error: "Enter the console address" };

  const payload = {
    username: email,
    password,
    rememberMe: true,
  };
  if (mfaCode) payload.token = mfaCode.trim();

  const body = JSON.stringify(payload);
  const res = await new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: host.split(":")[0],
        port: Number(host.split(":")[1] || 443),
        path: "/api/auth/login",
        method: "POST",
        agent: insecureAgent,
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "Content-Length": Buffer.byteLength(body),
        },
        timeout: 12000,
      },
      (r) => {
        const chunks = [];
        r.on("data", (c) => chunks.push(c));
        r.on("end", () =>
          resolve({
            status: r.statusCode,
            headers: r.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          })
        );
      }
    );
    req.on("timeout", () => req.destroy(new Error("Console login timeout")));
    req.on("error", reject);
    req.write(body);
    req.end();
  });

  if (res.headers["set-cookie"]) {
    absorbSetCookies({
      getSetCookie: () =>
        Array.isArray(res.headers["set-cookie"])
          ? res.headers["set-cookie"]
          : [res.headers["set-cookie"]],
      get: (k) => res.headers[k.toLowerCase()],
    });
  }

  let data = {};
  try {
    data = JSON.parse(res.body);
  } catch (_) {
    data = { raw: res.body.slice(0, 200) };
  }
  if (!data || typeof data !== "object") data = {};

  const code = String(data.code || data.error || "");
  const msg = String(data.message || "");
  if (
    res.status === 499 ||
    /mfa|2fa|two.?factor/i.test(code + " " + msg) ||
    data.mfaRequired
  ) {
    return { ok: false, mfaRequired: true, message: "Enter your 2FA / MFA code" };
  }

  if (res.status < 200 || res.status >= 300) {
    return {
      ok: false,
      error: data.message || data.error || `Login failed (HTTP ${res.status})`,
      details: data,
    };
  }

  state.mode = "local";
  state.localHost = host;
  state.email = email;
  saveState();

  return { ok: true, authenticated: true, email: state.email, mode: "local", localHost: host };
}


function maskedControlFrame(opcode, payload) {
  const mask = crypto.randomBytes(4);
  const body = Buffer.from(payload);
  for (let i = 0; i < body.length; i++) body[i] ^= mask[i % 4];
  return Buffer.concat([Buffer.from([0x80 | opcode, 0x80 | body.length]), mask, body]);
}

// Receive-only WebSocket client. Node.js on the TV has no built-in client, and JS services cannot load native addons.
// onClose(upgraded) tells whether the connection was upgraded before it closed.
function openWebSocket(urlStr, extraHeaders, onData, onClose) {
  const u = new URL(urlStr);
  let socket = null;
  let closed = false;
  const req = https.request({
    hostname: u.hostname,
    port: u.port || 443,
    path: u.pathname + u.search,
    rejectUnauthorized: false,
    timeout: 8000,
    headers: Object.assign(
      {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": crypto.randomBytes(16).toString("base64"),
      },
      extraHeaders
    ),
  });
  const finish = () => {
    if (closed) return;
    closed = true;
    if (socket) socket.destroy();
    req.destroy();
    onClose(Boolean(socket));
  };
  req.on("timeout", finish);
  req.on("error", finish);
  req.on("response", finish);
  req.on("upgrade", (_res, upgraded, head) => {
    socket = upgraded;
    let buf = head;
    const parseFrames = () => {
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        let len = buf[1] & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = readUInt64BE(buf, 2);
          offset = 10;
        }
        if (buf.length < offset + len) return;
        const payload = buf.subarray(offset, offset + len);
        buf = buf.subarray(offset + len);
        if (opcode === 0x8) return finish();
        if (opcode === 0x9) socket.write(maskedControlFrame(0xa, payload));
        else if (opcode <= 0x2) onData(payload);
      }
    };
    socket.setTimeout(10000, finish);
    socket.on("data", (chunk) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      parseFrames();
    });
    socket.on("close", finish);
    socket.on("error", finish);
    parseFrames();
  });
  req.end();
  return { close: finish };
}

function sendJson(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

async function serveSnapshot(camId, res) {
  const img = await httpsRequestBinary(
    `${protectBaseUrl()}/cameras/${encodeURIComponent(camId)}/snapshot?force=true`,
    protectHeaders({ Accept: "image/jpeg" }),
    true
  );
  if (img.status !== 200) {
    sendJson(res, img.status === 403 ? 401 : img.status || 502, { error: `Snapshot HTTP ${img.status}` });
    return;
  }
  res.writeHead(200, { "Content-Type": "image/jpeg", "Cache-Control": "no-store" });
  res.end(img.body);
}

// Relays the console's fragmented-MP4 livestream as one chunked HTTP response.
// Without the "progressive" flag the console sends standard ftyp/moov then moof/mdat fragments, which Media Source Extensions accept as-is.
async function serveLive(camId, channel, res) {
  const query = new URLSearchParams({
    allowPartialGOP: "",
    camera: camId,
    channel: String(channel),
    fragmentDurationMillis: "100",
    rebaseTimestampsToZero: "true",
    requestId: crypto.randomBytes(8).toString("hex"),
    type: "fmp4",
  });
  const endpoint = await fetchProtectJson(`/ws/livestream?${query}`);
  if (!endpoint.url && !endpoint.directUrl) throw new Error("Console returned no livestream URL");
  res.writeHead(200, { "Content-Type": "video/mp4", "Cache-Control": "no-store" });
  // Two ways to the stream. "url" goes through the console address with the session cookie, over TLS 1.2.
  // "directUrl" goes to the media server on port 7446, which accepts only TLS 1.3: Node.js 8 cannot reach it.
  // Try "url" first, and "directUrl" when "url" does not upgrade. The cookie goes only to the console address.
  const consoleHost = new URL(protectBaseUrl()).hostname;
  const routes = [];
  if (endpoint.url && new URL(endpoint.url).hostname === consoleHost) {
    routes.push({ url: endpoint.url, headers: protectHeaders({ Accept: "*/*" }) });
  }
  if (endpoint.directUrl) routes.push({ url: endpoint.directUrl, headers: {} });
  if (!routes.length) throw new Error("Console returned no livestream URL on the console address");
  let upstream = { close: () => {} };
  let ended = false;
  // The overflow callback runs only after data arrives, so it refers to the upstream that is open at that time.
  const relay = createBacklogRelay(res, LIVE_BACKLOG_LIMIT, () => upstream.close());
  const open = (index) => {
    upstream = openWebSocket(routes[index].url, routes[index].headers, (chunk) => relay(chunk), (upgraded) => {
      if (!upgraded && !ended && index + 1 < routes.length) return open(index + 1);
      res.end();
    });
  };
  res.on("close", () => {
    ended = true;
    upstream.close();
  });
  open(0);
}

function startBridgeServer() {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    res.setHeader("Access-Control-Allow-Origin", "*");
    if (url.searchParams.get("k") !== bridgeKey) {
      sendJson(res, 403, { error: "Forbidden" });
      return;
    }
    const route = url.pathname.match(/^\/(snap|live)\/([^/]+)$/);
    if (!route) {
      sendJson(res, 404, { error: "Not found" });
      return;
    }
    const camId = decodeURIComponent(route[2]);
    try {
      if (route[1] === "snap") await serveSnapshot(camId, res);
      else await serveLive(camId, Number(url.searchParams.get("channel")) || 0, res);
    } catch (err) {
      if (res.headersSent) res.end();
      else sendJson(res, [401, 403, 302].includes(err.status) ? 401 : 502, { error: err.message });
    }
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      bridgePort = server.address().port;
      resolve();
    });
  });
}

loadState();
const bridgeReady = startBridgeServer();

// The webos-service library exits the process 5 seconds after the last request unless a subscription is open.
// The app subscribes here while it is visible, so the bridge lives exactly as long as the app needs it.
service.register(
  "session",
  (message) => {
    bridgeReady.then(() => {
      message.respond({
        returnValue: true,
        subscribed: Boolean(message.isSubscription),
        authenticated: isAuthenticated(),
        email: state.email,
        target: state.localHost,
        bridgePort,
        bridgeKey,
        updatedAt: state.updatedAt,
      });
    });
  },
  () => {}
);

// The sign-in of the TV form and of the phone (pairing.js). Returns the response fields of the `login` method.
async function performLogin(p) {
  try {
    if (p.mode === "key") return { ok: false, error: "Sign-in with an API key is not available. Sign in with your account." };
    if (!p.email || !p.password) return { ok: false, error: "Email and password are required" };
    return await loginCloud(p);
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

service.register("login", async (message) => {
  message.respond({ returnValue: true, ...(await performLogin(message.payload || {})) });
});

// Sign-in from a phone. The application subscribes while the sign-in screen shows; the subscription keeps the service,
// and with it the pairing server, alive. Cancel stops the server. A call without `subscribe` updates the prefill only.
let pairing = null; // { message, run }
const pairingLifetimeMs = config.pairingLifetimeS > 0 ? config.pairingLifetimeS * 1000 : undefined;

function stopPairing() {
  if (pairing) pairing.run.stop();
  pairing = null;
}

service.register(
  "pairing",
  (message) => {
    const p = message.payload || {};
    if (!message.isSubscription) {
      message.respond({ returnValue: true, subscribed: false, url: pairing ? pairing.run.updatePrefill(p.prefill) : "" });
      return;
    }
    stopPairing();
    const current = { message, run: null };
    current.run = new Pairing({
      origin: config.pairingOrigin || "",
      lifetimeMs: pairingLifetimeMs,
      performLogin,
      emit: (event) => {
        if (pairing === current) message.respond({ returnValue: true, subscribed: true, ...event });
      },
    });
    pairing = current;
    message.respond({ returnValue: true, subscribed: true, state: "starting" });
    current.run.start(p.prefill);
  },
  (message) => {
    if (pairing && (pairing.message === message || pairing.message.uniqueToken === message.uniqueToken)) stopPairing();
  }
);

service.register("bootstrap", async (message) => {
  try {
    if (!isAuthenticated()) {
      message.respond({ returnValue: true, ok: false, authRequired: true, error: "Not logged in" });
      return;
    }
    const data = await fetchProtectJson("/bootstrap");
    const cameras = (data.cameras || [])
      .filter((c) => !c.isDeleting)
      .map((c) => ({
        id: c.id,
        name: c.name,
        isConnected: c.state === "CONNECTED",
        channels: (c.channels || [])
          .filter((ch) => ch.enabled)
          .map((ch) => ({ id: ch.id, width: ch.width, height: ch.height })),
      }));
    const liveviews = (data.liveviews || []).map((lv) => ({
      id: lv.id,
      name: lv.name,
      layout: lv.layout,
      isDefault: lv.isDefault,
      slots: (lv.slots || []).map((s) => ({
        cameras: s.cameras || [],
        cycleMode: s.cycleMode,
      })),
    }));
    message.respond({
      returnValue: true,
      ok: true,
      nvrName: (data.nvr && data.nvr.name) || "UniFi Protect",
      cameras,
      liveviews,
    });
  } catch (err) {
    message.respond({
      returnValue: true,
      ok: false,
      authRequired: err.status === 401 || err.status === 403 || err.status === 302,
      error: err.message,
    });
  }
});

service.register("logout", (message) => {
  clearState();
  message.respond({ returnValue: true, ok: true });
});
