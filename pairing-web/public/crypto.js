// Phone side of the phone sign-in encryption: ECDH P-256, HKDF-SHA-256, AES-256-GCM.
// The TV side is service/pairing-crypto.js. test/pairing-crypto.test.mjs runs both against each other.

const INFO = new TextEncoder().encode("unifiprotect-tv-pairing-v1");

export function base64urlEncode(bytes) {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64urlDecode(text) {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new Error("Not base64url");
  const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

// token: the token string from the QR code. tvPublicKey: the raw uncompressed TV point, as base64url (from the QR code).
// Returns the base64url query values: e (phone public key), i (IV), c (ciphertext with the tag).
export async function encryptForTv({ token, tvPublicKey, payload }) {
  const subtle = globalThis.crypto.subtle;
  const tvKey = await subtle.importKey("raw", base64urlDecode(tvPublicKey), { name: "ECDH", namedCurve: "P-256" }, false, []);
  const phone = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  const secret = await subtle.deriveBits({ name: "ECDH", public: tvKey }, phone.privateKey, 256);
  const hkdfKey = await subtle.importKey("raw", secret, "HKDF", false, ["deriveKey"]);
  const aesKey = await subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: base64urlDecode(token), info: INFO },
    hkdfKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt"]
  );
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const plaintext = new TextEncoder().encode(JSON.stringify(payload));
  const ciphertext = await subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(token), tagLength: 128 },
    aesKey,
    plaintext
  );
  const phoneRaw = new Uint8Array(await subtle.exportKey("raw", phone.publicKey));
  return { e: base64urlEncode(phoneRaw), i: base64urlEncode(iv), c: base64urlEncode(new Uint8Array(ciphertext)) };
}
