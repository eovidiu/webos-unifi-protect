#!/usr/bin/env node
// Fails when the application page or the JS service uses a call or a CSS feature that the oldest supported TV lacks.
// The oldest supported TV runs Chrome 68 for the page and Node.js 8 for the service.
// The Node.js 8 parse check (scripts/check-node8.sh) catches new syntax. This check catches calls and CSS that parse but are missing.
// A line that ends with the comment "compat-ok: <reason>" is skipped, for example when a feature check guards the call.
// Usage: node scripts/check-compat.mjs
import fs from "node:fs";
import path from "node:path";

const root = path.join(path.dirname(new URL(import.meta.url).pathname), "..");

// Calls that the JS service must not use on Node.js 8.
const SERVICE_RULES = [
  [/require\(\s*["']node:/, 'the "node:" module prefix (Node.js 14.18)'],
  [/\.writableLength\b/, "writable.writableLength (Node.js 9.4)"],
  [/\.(writableEnded|readableEnded|writableFinished)\b/, "stream end flags (Node.js 12.9)"],
  [/\.trim(Start|End)\(/, "String.prototype.trimStart/trimEnd (Node.js 10)"],
  [/\brecursive\s*:/, "the recursive option of fs (Node.js 10.12)"],
  [/\bhkdfSync\b|\bhkdf\(/, "crypto.hkdf (Node.js 15)"],
  [/\bgenerateKeyPair(Sync)?\b/, "crypto.generateKeyPair (Node.js 10.12)"],
  [/\bdiffieHellman\(|\bcreatePublicKey\b|\bcreatePrivateKey\b|\bKeyObject\b/, "crypto KeyObject calls (Node.js 11.6 and later)"],
  [/["']base64url["']/, 'the "base64url" encoding (Node.js 15.7)'],
  [/\bauthTagLength\b/, "the authTagLength option (Node.js 11)"],
  [/\brandomUUID\b/, "crypto.randomUUID (Node.js 14.17)"],
  [/\.(read|write)Big(U)?Int64(BE|LE)\b|\bBigInt\b/, "BigInt and the 64-bit Buffer calls (Node.js 10.4 and 12)"],
  [/\.finally\(/, "Promise.prototype.finally (Node.js 10)"],
  [/\.off\(/, "EventEmitter.off (Node.js 10); use removeListener"],
  [/\bObject\.fromEntries\b/, "Object.fromEntries (Node.js 12)"],
  [/\.flat(Map)?\(/, "Array.prototype.flat/flatMap (Node.js 11)"],
  [/\.matchAll\(|\.replaceAll\(/, "String.prototype.matchAll/replaceAll (Node.js 12/15)"],
  [/\bPromise\.(allSettled|any)\b/, "Promise.allSettled/any (Node.js 12.9/15)"],
  [/\bglobalThis\b|\bqueueMicrotask\b|\bstructuredClone\b/, "globalThis, queueMicrotask, structuredClone (Node.js 11 and later)"],
  [/\bfs\.promises\b|require\(\s*["']fs\/promises/, "fs.promises (Node.js 10)"],
  [/\bnew (TextEncoder|TextDecoder)\b/, "global TextEncoder/TextDecoder (Node.js 11)"],
  [/(^|[^.\w])fetch\(|\bAbortController\b/, "global fetch/AbortController (Node.js 15 and later)"],
];

// Calls that the application page must not use on Chrome 68 without a feature check.
const PAGE_RULES = [
  [/\bObject\.fromEntries\b/, "Object.fromEntries (Chrome 73)"],
  [/\.flat(Map)?\(/, "Array.prototype.flat/flatMap (Chrome 69)"],
  [/\.matchAll\(/, "String.prototype.matchAll (Chrome 73)"],
  [/\.replaceAll\(/, "String.prototype.replaceAll (Chrome 85)"],
  [/\bPromise\.(allSettled|any)\b/, "Promise.allSettled/any (Chrome 76/85)"],
  [/\bglobalThis\b/, "globalThis (Chrome 71)"],
  [/\bqueueMicrotask\b/, "queueMicrotask (Chrome 71)"],
  [/\bstructuredClone\b/, "structuredClone (Chrome 98)"],
  [/\bObject\.hasOwn\b/, "Object.hasOwn (Chrome 93)"],
  [/\.findLast(Index)?\(/, "Array.prototype.findLast (Chrome 97)"],
  [/\.at\(-?\d/, "Array.prototype.at (Chrome 92)"],
  [/\bAbortSignal\.timeout\b/, "AbortSignal.timeout (Chrome 103)"],
  [/\bVideoDecoder\b|\bVideoFrame\b|\bEncodedVideoChunk\b/, "WebCodecs (Chrome 94); guard it with a feature check"],
  [/\brequestVideoFrameCallback\b/, "requestVideoFrameCallback (Chrome 83); guard it with a feature check"],
  [/\.replaceChildren\(/, "Element.replaceChildren (Chrome 86)"],
  [/\.toggleAttribute\(/, "Element.toggleAttribute (Chrome 69)"],
  [/\.requestSubmit\(/, "HTMLFormElement.requestSubmit (Chrome 76)"],
  [/\.checkVisibility\(/, "Element.checkVisibility (Chrome 105)"],
  [/\bIntl\.(RelativeTimeFormat|ListFormat|DisplayNames|Segmenter)\b/, "newer Intl formatters (Chrome 71 and later)"],
  [/\bscrollIntoView\(\s*\{/, "scrollIntoView with options (Chrome 61; check the options used)"],
];

// CSS features that Chrome 68 lacks. Flexbox gap is handled separately, because grid gap works on Chrome 68.
const CSS_RULES = [
  [/(^|[;{\s])inset\s*:/, "inset (Chrome 87)"],
  [/\baspect-ratio\s*:/, "aspect-ratio (Chrome 88)"],
  [/:is\(|:where\(|:has\(/, ":is/:where/:has (Chrome 88 and later)"],
  [/\bclamp\(|[\s:(]min\(|[\s:(]max\(/, "clamp/min/max (Chrome 79)"],
  [/\bbackdrop-filter\s*:/, "backdrop-filter (Chrome 76)"],
  [/@container\b/, "container queries (Chrome 105)"],
  [/:focus-visible|:focus-within/, ":focus-visible/:focus-within (Chrome 86/60)"],
];

const SKIP = /compat-ok:/;
const isComment = (line) => /^\s*(\/\/|\*|\/\*)/.test(line);

function listFiles(dir, ext) {
  const full = path.join(root, dir);
  if (!fs.existsSync(full)) return [];
  return fs.readdirSync(full, { withFileTypes: true }).flatMap((entry) => {
    const rel = path.join(dir, entry.name);
    if (entry.isDirectory()) return listFiles(rel, ext);
    return entry.name.endsWith(ext) ? [rel] : [];
  });
}

function checkLines(file, rules, findings) {
  const lines = fs.readFileSync(path.join(root, file), "utf8").split("\n");
  lines.forEach((line, index) => {
    if (SKIP.test(line) || isComment(line)) return;
    for (const [pattern, name] of rules) if (pattern.test(line)) findings.push(`${file}:${index + 1} uses ${name}`);
  });
  return lines;
}

function checkGlobalUrl(file, lines, findings) {
  const text = lines.join("\n");
  if (/require\(\s*["'](node:)?url["']\s*\)/.test(text)) return;
  lines.forEach((line, index) => {
    if (SKIP.test(line) || isComment(line)) return;
    if (/\bnew URL\(|\bURLSearchParams\b/.test(line)) findings.push(`${file}:${index + 1} uses the global URL or URLSearchParams (Node.js 10); require them from "url"`);
  });
}

function checkCss(file, text, lineOffset, findings) {
  const lines = text.split("\n");
  lines.forEach((line, index) => {
    if (SKIP.test(line)) return;
    for (const [pattern, name] of CSS_RULES) if (pattern.test(line)) findings.push(`${file}:${lineOffset + index + 1} uses ${name}`);
  });
  // A rule with "gap" but without "display: grid" or a grid template is a flexbox gap (Chrome 84).
  const rule = /([^{}]*)\{([^{}]*)\}/g;
  let match;
  while ((match = rule.exec(text))) {
    const body = match[2];
    if (!/(^|[;\s])(row-|column-)?gap\s*:/.test(body) || /display\s*:\s*(inline-)?grid|grid-template/.test(body) || SKIP.test(body)) continue;
    const at = match.index + match[1].length + body.search(/(row-|column-)?gap\s*:/) + 1;
    const lineNo = lineOffset + text.slice(0, at).split("\n").length;
    findings.push(`${file}:${lineNo} uses gap outside a grid rule (flexbox gap needs Chrome 84)`);
  }
}

const findings = [];
for (const file of listFiles("service", ".js")) {
  const lines = checkLines(file, SERVICE_RULES, findings);
  checkGlobalUrl(file, lines, findings);
}
for (const file of [...listFiles("app", ".js")].filter((f) => !f.includes("webOSTVjs"))) checkLines(file, PAGE_RULES, findings);
for (const file of listFiles("app", ".css")) checkCss(file, fs.readFileSync(path.join(root, file), "utf8"), 0, findings);
for (const file of listFiles("app", ".html")) {
  const html = fs.readFileSync(path.join(root, file), "utf8");
  const style = /<style[^>]*>([\s\S]*?)<\/style>/g;
  let m;
  while ((m = style.exec(html))) checkCss(file, m[1], html.slice(0, m.index).split("\n").length - 1, findings);
}

if (findings.length) {
  for (const line of findings) console.error(`error: ${line}`);
  console.error(`${findings.length} compatibility problem(s). The oldest supported TV runs Chrome 68 and Node.js 8.`);
  process.exit(1);
}
console.log("Compatibility: no call or CSS feature newer than Chrome 68 (page) or Node.js 8 (service).");
