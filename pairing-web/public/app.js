// The phone page of the sign-in from a phone (OpenSpec capability `phone-sign-in`).
// The QR code on the TV opens this page with the TV address, a token, and the TV public key in the fragment.
// The browser never sends the fragment to Cloudflare. The page encrypts the form values and navigates to the TV.

import { encryptForTv, base64urlDecode } from "./crypto.js";
import { problem } from "./fields.js";

const $ = (id) => document.getElementById(id);

// Returns the values of the QR code, or null when the fragment is missing or malformed.
export function parseFragment(hash) {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const h = params.get("h") || "";
  const t = params.get("t") || "";
  const k = params.get("k") || "";
  const x = params.get("x") || "";
  const m = params.get("m");
  if (params.get("v") !== "1") return null;
  if (!/^\d{1,3}(\.\d{1,3}){3}:\d{1,5}$/.test(h)) return null;
  if (!/^[A-Za-z0-9_-]{22}$/.test(t) || !/^[A-Za-z0-9_-]{87}$/.test(k) || !/^\d{1,12}$/.test(x)) return null;
  if (m !== null && m !== "1") return null;
  let prefill = {};
  const p = params.get("p");
  if (p) {
    try {
      prefill = JSON.parse(new TextDecoder().decode(base64urlDecode(p)));
    } catch (_) {
      return null;
    }
    if (!prefill || typeof prefill !== "object" || Array.isArray(prefill)) return null;
  }
  return { h, t, k, expiresAt: Number(x) * 1000, prefill, mfa: m === "1" };
}

const text = (value) => (typeof value === "string" ? value : "");

function start() {
  const code = parseFragment(location.hash);
  // Keep the token and the TV key out of the history and out of a shared address.
  history.replaceState(null, "", location.pathname + location.search);
  if (!code) {
    $("no-code").classList.remove("hidden");
    return;
  }
  $("pairing").classList.remove("hidden");

  const end = new Date(code.expiresAt);
  const hhmm = `${String(end.getHours()).padStart(2, "0")}:${String(end.getMinutes()).padStart(2, "0")}`;
  $("ends").textContent = `This code ends at ${hhmm}. If it ends, scan the new code on the TV.`;

  function toggleSecret(input, button) {
    const show = input.type === "password";
    input.type = show ? "text" : "password";
    button.textContent = show ? "Hide" : "Show";
  }

  $("inp-email").value = text(code.prefill.email);
  $("inp-console").value = text(code.prefill.localHost);

  if (code.mfa) {
    // 2FA step: the TV holds the other values. The page asks only for the code.
    for (const id of ["password-wrap", "console-wrap"]) $(id).classList.add("hidden");
    $("mfa-wrap").classList.remove("hidden");
    $("inp-email").readOnly = true;
  }

  $("btn-toggle-pass").addEventListener("click", () => toggleSecret($("inp-password"), $("btn-toggle-pass")));

  // Only the account sign-in exists. The plaintext keeps mode "cloud", which the TV expects.
  function values() {
    if (code.mfa) return { v: 1, step: "mfa", mfaCode: $("inp-mfa").value.trim() };
    return { v: 1, step: "login", mode: "cloud", email: $("inp-email").value.trim(), password: $("inp-password").value, localHost: $("inp-console").value.trim() };
  }

  function showError(message) {
    $("login-error").textContent = message;
    $("login-error").classList.toggle("hidden", !message);
  }

  $("login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const data = values();
    const message = problem(data);
    showError(message || "");
    if (message) return;
    const button = $("btn-signin");
    button.disabled = true;
    button.textContent = "Signing in...";
    try {
      const enc = await encryptForTv({ token: code.t, tvPublicKey: code.k, payload: data });
      // A page restored with the Back button must not show the secrets again.
      for (const id of ["inp-password", "inp-mfa"]) $(id).value = "";
      // A navigation, not fetch: Safari blocks fetch from an HTTPS page to http:// (mixed content).
      location.href = `http://${code.h}/s?${new URLSearchParams({ t: code.t, e: enc.e, i: enc.i, c: enc.c })}`;
    } catch (err) {
      showError(`This phone could not encrypt the values: ${err.message}`);
      button.disabled = false;
      button.textContent = "Sign In";
    }
  });
}

if (typeof document !== "undefined") {
  // A new scan can open this page in the tab that already shows it. Safari then changes only the fragment and does not
  // reload, so the page would keep the previous code. Reload, so that start() reads the new code.
  window.addEventListener("hashchange", () => location.reload());
  // Back from the result page of the TV restores this page with a code that the TV already used. Reload: without a
  // fragment, the page asks for a new scan.
  window.addEventListener("pageshow", (e) => e.persisted && location.reload());
  start();
}
