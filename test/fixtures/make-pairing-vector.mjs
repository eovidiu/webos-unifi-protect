// Writes test/fixtures/pairing-vector.json: one phone sign-in payload, encrypted by the phone module for a fixed TV key.
// test/node8-smoke.js decrypts it on Node.js 8; test/pairing-crypto.test.mjs decrypts it on the current Node.js.
// The key, the token, and the payload are test values only.
// Usage: node test/fixtures/make-pairing-vector.mjs
import crypto from "node:crypto";
import fs from "node:fs";
import { encryptForTv } from "../../pairing-web/public/crypto.js";

const tv = crypto.createECDH("prime256v1");
tv.generateKeys();
const token = crypto.randomBytes(16).toString("base64url");
const payload = { v: 1, step: "login", mode: "cloud", email: "user@example.com", password: "pässwörd \"quoted\"", localHost: "10.0.0.1" };
const out = await encryptForTv({ token, tvPublicKey: tv.getPublicKey().toString("base64url"), payload });
const vector = { tvPrivateKey: tv.getPrivateKey("hex"), token, e: out.e, i: out.i, c: out.c, plaintext: JSON.stringify(payload) };
fs.writeFileSync(new URL("./pairing-vector.json", import.meta.url), JSON.stringify(vector, null, 2) + "\n");
console.log("wrote test/fixtures/pairing-vector.json");
