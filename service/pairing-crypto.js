"use strict";

// TV side of the phone sign-in encryption: ECDH P-256, HKDF-SHA-256, AES-256-GCM.
// The phone side is pairing-web/public/crypto.js. test/pairing-crypto.test.mjs runs both against each other.
// Every call here exists in Node.js 8, the oldest Node.js of a supported TV.

const crypto = require("crypto");

const INFO = Buffer.from("unifiprotect-tv-pairing-v1", "utf8");
const CURVE = "prime256v1";
const POINT_LENGTH = 65;
const TAG_LENGTH = 16;
const KEY_LENGTH = 32;

// base64url without padding (RFC 4648 section 5).
function toBase64url(bytes) {
  return Buffer.from(bytes).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// Strict base64url decoding: the URL-safe alphabet, no padding, and the text must round-trip. Returns null otherwise.
function fromBase64url(text) {
  if (typeof text !== "string" || !text || !/^[A-Za-z0-9_-]+$/.test(text)) return null;
  const bytes = Buffer.from(text.replace(/-/g, "+").replace(/_/g, "/"), "base64");
  return toBase64url(bytes) === text ? bytes : null;
}

// HKDF-SHA-256 (RFC 5869) for an output of at most 32 bytes: one expand block.
function hkdfSha256(ikm, salt, info, length) {
  if (length > 32) throw new Error("HKDF output longer than one block");
  const prk = crypto.createHmac("sha256", salt).update(ikm).digest();
  return crypto.createHmac("sha256", prk).update(info).update(Buffer.from([1])).digest().slice(0, length);
}

// A new key pair for one token. The public key is the raw uncompressed point that the QR code carries.
function createPairingKey() {
  const privateKey = crypto.createECDH(CURVE);
  privateKey.generateKeys();
  return { privateKey, publicKeyRaw: privateKey.getPublicKey() };
}

// Returns the plaintext as a Buffer. Throws when the key, the token, the IV, or the ciphertext does not match.
// token: the token string from the QR code; its decoded bytes are the HKDF salt, its UTF-8 bytes the AES-GCM additional data.
function decryptFromPhone({ privateKey, token, phoneKey, iv, ciphertext }) {
  if (ciphertext.length <= TAG_LENGTH) throw new Error("Ciphertext too short");
  if (phoneKey.length !== POINT_LENGTH || phoneKey[0] !== 0x04) throw new Error("Phone key is not an uncompressed P-256 point");
  const salt = fromBase64url(token);
  if (!salt) throw new Error("Token is not base64url");
  // computeSecret throws for a point that is not on the curve.
  const secret = privateKey.computeSecret(phoneKey);
  const key = hkdfSha256(secret, salt, INFO, KEY_LENGTH);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(Buffer.from(token, "utf8"));
  // The tag is always the last 16 bytes. Node.js 8 accepts a shorter tag, so the length is fixed here, not taken from the input.
  const tag = ciphertext.slice(ciphertext.length - TAG_LENGTH);
  if (tag.length !== TAG_LENGTH) throw new Error("Tag is not 16 bytes");
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext.slice(0, ciphertext.length - TAG_LENGTH)), decipher.final()]);
}

module.exports = { createPairingKey, decryptFromPhone, hkdfSha256, toBase64url, fromBase64url };
