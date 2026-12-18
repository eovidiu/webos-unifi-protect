"use strict";

// Runs on Node.js 8, the oldest Node.js of a supported TV. Plain CommonJS and the assert module only.
// Loads every service module and checks the phone sign-in decryption against a vector made by the phone module.
// Usage: $NODE8_BIN test/node8-smoke.js   (scripts/check-node8.sh runs it)

const assert = require("assert");
const Module = require("module");
const path = require("path");

// The webOS service library exists only on the TV. A stub lets service.js load; nothing here calls Luna.
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "webos-service") {
    return function Service() {
      this.register = function () {};
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};

// service.js reads and may delete the saved sign-in in $HOME. Use a temporary home, never the real one.
// The saved sign-in is an API-key sign-in of an older version, which the service must treat as signed out.
const fs = require("fs");
const os = require("os");
const home = fs.mkdtempSync(path.join(os.tmpdir(), "node8-smoke-"));
process.env.HOME = home;
const savedAuth = path.join(home, ".unifi-protect-auth.json");
fs.writeFileSync(savedAuth, JSON.stringify({ mode: "localKey", apiKey: "test-key", localHost: "10.0.0.1" }));

const serviceDir = path.join(__dirname, "..", "service");
const pairingCrypto = require(path.join(serviceDir, "pairing-crypto.js"));
const pairing = require(path.join(serviceDir, "pairing.js"));
const relay = require(path.join(serviceDir, "live-relay.js"));
require(path.join(serviceDir, "service.js"));

const crypto = require("crypto");
const vector = require("./fixtures/pairing-vector.json");

let passed = 0;
if (fs.existsSync(savedAuth)) {
  console.error("not ok - a saved API-key sign-in must read as signed out and be deleted");
  process.exit(1);
}
passed += 1;
console.log("ok - a saved API-key sign-in of an older version reads as signed out and is deleted");

function tvKey() {
  const key = crypto.createECDH("prime256v1");
  key.setPrivateKey(Buffer.from(vector.tvPrivateKey, "hex"));
  return key;
}

function args(overrides) {
  const base = {
    privateKey: tvKey(),
    token: vector.token,
    phoneKey: pairingCrypto.fromBase64url(vector.e),
    iv: pairingCrypto.fromBase64url(vector.i),
    ciphertext: pairingCrypto.fromBase64url(vector.c),
  };
  return Object.assign(base, overrides || {});
}

function check(name, fn) {
  fn();
  passed += 1;
  console.log("ok - " + name);
}

check("decrypts the payload that the phone module encrypted", () => {
  assert.strictEqual(pairingCrypto.decryptFromPhone(args()).toString("utf8"), vector.plaintext);
});

check("rejects a changed ciphertext, tag, IV, token, and phone key", () => {
  const c = Buffer.from(args().ciphertext);
  c[0] ^= 1;
  assert.throws(() => pairingCrypto.decryptFromPhone(args({ ciphertext: c })));
  const t = Buffer.from(args().ciphertext);
  t[t.length - 1] ^= 1;
  assert.throws(() => pairingCrypto.decryptFromPhone(args({ ciphertext: t })));
  const iv = Buffer.from(args().iv);
  iv[0] ^= 1;
  assert.throws(() => pairingCrypto.decryptFromPhone(args({ iv: iv })));
  assert.throws(() => pairingCrypto.decryptFromPhone(args({ token: pairingCrypto.toBase64url(crypto.randomBytes(16)) })));
  const offCurve = Buffer.alloc(65, 1);
  offCurve[0] = 0x04;
  assert.throws(() => pairingCrypto.decryptFromPhone(args({ phoneKey: offCurve })));
});

check("HKDF-SHA-256 matches the RFC 5869 test vectors", () => {
  const ikm = Buffer.alloc(22, 0x0b);
  const salt = Buffer.from("000102030405060708090a0b0c", "hex");
  const info = Buffer.from("f0f1f2f3f4f5f6f7f8f9", "hex");
  assert.strictEqual(pairingCrypto.hkdfSha256(ikm, salt, info, 32).toString("hex"), "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf");
  assert.strictEqual(pairingCrypto.hkdfSha256(ikm, Buffer.alloc(0), Buffer.alloc(0), 32).toString("hex"), "8da4e775a563c18f715f802a063c5a31b8a11f5c5ee1879ec3454e5f3c738d2d");
});

check("a new pairing key is a 65-byte uncompressed point, and the QR address builds", () => {
  const key = pairingCrypto.createPairingKey();
  assert.strictEqual(key.publicKeyRaw.length, 65);
  assert.strictEqual(key.publicKeyRaw[0], 4);
  const url = pairing.buildPairingUrl({ origin: "https://example.invalid", host: "10.0.0.2", port: 8080, token: "A".repeat(22), publicKeyRaw: key.publicKeyRaw, expiresAt: 0, prefill: { email: "a@b.c" } });
  assert.ok(url.indexOf("#v=1&h=10.0.0.2:8080&t=") > 0);
});

check("the account payload passes the field check and an API-key payload fails", () => {
  assert.ok(pairing.validatePlaintext(JSON.parse(vector.plaintext)));
  assert.strictEqual(pairing.validatePlaintext({ v: 1, step: "login", mode: "key", keyType: "local", apiKey: "k", localHost: "10.0.0.1" }), null);
});

check("the 64-bit WebSocket length reads without BigInt", () => {
  const buf = Buffer.alloc(10);
  buf.writeUInt32BE(1, 2);
  buf.writeUInt32BE(5, 6);
  assert.strictEqual(relay.readUInt64BE(buf, 2), 4294967301);
});

// ---- A full phone sign-in through the pairing server, on Node.js 8 ----

const http = require("http");
const { URLSearchParams } = require("url");

// Encrypts like the phone page: ECDH P-256, HKDF-SHA-256, AES-256-GCM with the token as additional data.
function encryptLikePhone(code, payload) {
  const phone = crypto.createECDH("prime256v1");
  phone.generateKeys();
  const secret = phone.computeSecret(pairingCrypto.fromBase64url(code.k));
  const key = pairingCrypto.hkdfSha256(secret, pairingCrypto.fromBase64url(code.t), Buffer.from("unifiprotect-tv-pairing-v1"), 32);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(code.t, "utf8"));
  const body = Buffer.concat([cipher.update(JSON.stringify(payload)), cipher.final(), cipher.getAuthTag()]);
  return { e: pairingCrypto.toBase64url(phone.getPublicKey()), i: pairingCrypto.toBase64url(iv), c: pairingCrypto.toBase64url(body) };
}

function get(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let text = "";
      res.on("data", (d) => (text += d));
      res.on("end", () => resolve({ status: res.statusCode, text: text }));
    }).on("error", reject);
  });
}

function pairingRoundTrip() {
  return new Promise((resolve, reject) => {
    const calls = [];
    let readyEvent = null;
    const run = new pairing.Pairing({
      origin: "https://example.invalid",
      performLogin: (p) => {
        calls.push(p);
        return Promise.resolve({ ok: true });
      },
      emit: (event) => {
        if (event.state === "unavailable") return reject(new Error("pairing unavailable: " + event.error));
        if (event.state !== "ready" || readyEvent) return;
        readyEvent = event;
        const q = new URLSearchParams(event.url.split("#")[1]);
        const code = { h: q.get("h"), t: q.get("t"), k: q.get("k") };
        // The pairing server listens on the network address; reach it on the loopback address with the same port.
        const base = "http://127.0.0.1:" + code.h.split(":")[1] + "/s?";
        const keyPayload = { v: 1, step: "login", mode: "key", keyType: "local", apiKey: "k".repeat(40), localHost: "10.0.0.1" };
        const accountPayload = JSON.parse(vector.plaintext);
        get(base + new URLSearchParams(Object.assign({ t: code.t }, encryptLikePhone(code, keyPayload))))
          .then((keyRes) => {
            assert.strictEqual(keyRes.status, 404, "API-key submission");
            return get(base + new URLSearchParams(Object.assign({ t: code.t }, encryptLikePhone(code, accountPayload))));
          })
          .then((res) => {
            assert.strictEqual(res.status, 200, "account submission");
            assert.ok(/Signed in/.test(res.text));
            assert.strictEqual(calls.length, 1);
            assert.strictEqual(calls[0].email, accountPayload.email);
            run.stop();
            resolve();
          })
          .catch((err) => {
            run.stop();
            reject(err);
          });
      },
    });
    run.start({ email: "user@example.com" });
    setTimeout(() => reject(new Error("no pairing round trip within 10 s")), 10000);
  });
}

pairingRoundTrip()
  .then(() => {
    passed += 1;
    console.log("ok - the pairing server starts, rejects an API-key submission, and signs in with an account submission");
    console.log("Node.js " + process.version + ": " + passed + " checks passed.");
    // service.js opened its bridge server; end the process.
    process.exit(0);
  })
  .catch((err) => {
    console.error("not ok - pairing round trip: " + (err && err.stack ? err.stack.split("\n").slice(0, 3).join(" | ") : err));
    process.exit(1);
  });
