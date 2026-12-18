import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import { encryptForTv } from "../pairing-web/public/crypto.js";

const require = createRequire(import.meta.url);
const { createPairingKey, decryptFromPhone, hkdfSha256, toBase64url, fromBase64url } = require("../service/pairing-crypto.js");

const newToken = () => crypto.randomBytes(16).toString("base64url");
const payload = { v: 1, step: "login", mode: "cloud", email: "user@example.com", password: "pässwörd \"quoted\"", localHost: "10.0.0.1" };

async function submission() {
  const tv = createPairingKey();
  const token = newToken();
  const out = await encryptForTv({ token, tvPublicKey: tv.publicKeyRaw.toString("base64url"), payload });
  return {
    tv,
    token,
    args: {
      privateKey: tv.privateKey,
      token,
      phoneKey: Buffer.from(out.e, "base64url"),
      iv: Buffer.from(out.i, "base64url"),
      ciphertext: Buffer.from(out.c, "base64url"),
    },
  };
}

test("the TV public key is a 65-byte uncompressed point and the token is 22 characters", () => {
  const { publicKeyRaw } = createPairingKey();
  assert.equal(publicKeyRaw.length, 65);
  assert.equal(publicKeyRaw[0], 0x04);
  assert.equal(publicKeyRaw.toString("base64url").length, 87);
  assert.equal(newToken().length, 22);
});

test("the phone module encrypts and the service module decrypts the same payload", async () => {
  const { args } = await submission();
  assert.equal(args.phoneKey.length, 65);
  assert.equal(args.iv.length, 12);
  assert.deepEqual(JSON.parse(decryptFromPhone(args).toString("utf8")), payload);
});

test("a wrong TV key fails", async () => {
  const { args } = await submission();
  assert.throws(() => decryptFromPhone({ ...args, privateKey: createPairingKey().privateKey }));
});

test("a changed ciphertext fails", async () => {
  const { args } = await submission();
  const ciphertext = Buffer.from(args.ciphertext);
  ciphertext[0] ^= 1;
  assert.throws(() => decryptFromPhone({ ...args, ciphertext }));
});

test("a changed tag fails", async () => {
  const { args } = await submission();
  const ciphertext = Buffer.from(args.ciphertext);
  ciphertext[ciphertext.length - 1] ^= 1;
  assert.throws(() => decryptFromPhone({ ...args, ciphertext }));
});

test("a changed IV fails", async () => {
  const { args } = await submission();
  const iv = Buffer.from(args.iv);
  iv[0] ^= 1;
  assert.throws(() => decryptFromPhone({ ...args, iv }));
});

test("another token as additional data fails", async () => {
  const { args } = await submission();
  assert.throws(() => decryptFromPhone({ ...args, token: newToken() }));
});

test("a phone key that is not an uncompressed point fails", async () => {
  const { args } = await submission();
  const phoneKey = Buffer.from(args.phoneKey);
  phoneKey[0] = 0x02;
  assert.throws(() => decryptFromPhone({ ...args, phoneKey }));
  const offCurve = Buffer.alloc(65, 1);
  offCurve[0] = 0x04;
  assert.throws(() => decryptFromPhone({ ...args, phoneKey: offCurve }));
});

test("HKDF-SHA-256 matches the RFC 5869 test vectors (first 32 bytes of the output)", () => {
  const ikm = Buffer.alloc(22, 0x0b);
  const salt = Buffer.from("000102030405060708090a0b0c", "hex");
  const info = Buffer.from("f0f1f2f3f4f5f6f7f8f9", "hex");
  assert.equal(hkdfSha256(ikm, salt, info, 32).toString("hex"), "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf");
  assert.equal(hkdfSha256(ikm, Buffer.alloc(0), Buffer.alloc(0), 32).toString("hex"), "8da4e775a563c18f715f802a063c5a31b8a11f5c5ee1879ec3454e5f3c738d2d");
});

test("HKDF-SHA-256 gives the same key as crypto.hkdfSync", () => {
  for (let i = 0; i < 20; i++) {
    const ikm = crypto.randomBytes(32);
    const salt = crypto.randomBytes(16);
    const info = Buffer.from("unifiprotect-tv-pairing-v1");
    assert.deepEqual(hkdfSha256(ikm, salt, info, 32), Buffer.from(crypto.hkdfSync("sha256", ikm, salt, info, 32)));
  }
});

// Encrypts like the phone, but with Node.js and a chosen tag length.
function encryptWithTag(tv, token, tagLength) {
  const phone = crypto.createECDH("prime256v1");
  phone.generateKeys();
  const key = hkdfSha256(phone.computeSecret(tv.publicKeyRaw), fromBase64url(token), Buffer.from("unifiprotect-tv-pairing-v1"), 32);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv, { authTagLength: tagLength });
  cipher.setAAD(Buffer.from(token, "utf8"));
  const body = Buffer.concat([cipher.update(JSON.stringify(payload)), cipher.final()]);
  return { privateKey: tv.privateKey, token, phoneKey: phone.getPublicKey(), iv, ciphertext: Buffer.concat([body, cipher.getAuthTag()]) };
}

test("a 16-byte tag decrypts and a 12-byte tag fails", () => {
  const tv = createPairingKey();
  const token = newToken();
  assert.deepEqual(JSON.parse(decryptFromPhone(encryptWithTag(tv, token, 16)).toString("utf8")), payload);
  assert.throws(() => decryptFromPhone(encryptWithTag(tv, token, 12)));
});

test("base64url helpers match Node.js and reject padding and other characters", () => {
  for (let n = 0; n < 40; n++) {
    const bytes = crypto.randomBytes(n + 1);
    assert.equal(toBase64url(bytes), bytes.toString("base64url"));
    assert.deepEqual(fromBase64url(bytes.toString("base64url")), bytes);
  }
  assert.equal(fromBase64url("AQID="), null);
  assert.equal(fromBase64url("AQ+D"), null);
  assert.equal(fromBase64url("AR"), null);
  assert.equal(fromBase64url(""), null);
});

// test/node8-smoke.js decrypts the same vector on Node.js 8. This keeps the vector valid for the current code.
test("the saved phone vector decrypts on the current Node.js", async () => {
  const vector = JSON.parse(await import("node:fs").then((fs) => fs.readFileSync(new URL("./fixtures/pairing-vector.json", import.meta.url), "utf8")));
  const privateKey = crypto.createECDH("prime256v1");
  privateKey.setPrivateKey(Buffer.from(vector.tvPrivateKey, "hex"));
  const args = { privateKey, token: vector.token, phoneKey: fromBase64url(vector.e), iv: fromBase64url(vector.i), ciphertext: fromBase64url(vector.c) };
  assert.equal(decryptFromPhone(args).toString("utf8"), vector.plaintext);
});
