// Field rules of the phone sign-in (OpenSpec capability `phone-sign-in`, requirement "Field limits").
// service/pairing.js checks the same rules again. test/pairing.test.mjs runs one set of cases through both.

const HOST_RE = /^[A-Za-z0-9.\-:[\]]+$/;
const MFA_RE = /^[0-9]{6,8}$/;

function text(value, max, label) {
  if (typeof value !== "string" || value.length === 0) return `Enter the ${label}`;
  if (value.length > max) return `The ${label} is longer than ${max} characters`;
  return null;
}

function host(value, label) {
  return text(value, 255, label) || (HOST_RE.test(value) ? null : `The ${label} contains a character that is not allowed`);
}

// Returns null when the plaintext object is valid, or a message for the user. Only the account sign-in exists.
export function problem(data) {
  if (data.step === "mfa") return MFA_RE.test(data.mfaCode || "") ? null : "Enter the 6 to 8 digits of the 2FA code";
  if (data.mode !== "cloud") return "Sign in with your account";
  return text(data.email, 254, "email or user name") || text(data.password, 256, "password") || host(data.localHost, "console address");
}
