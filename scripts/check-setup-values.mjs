#!/usr/bin/env node
// Fails when a file in git contains a private setup value.
// The values come from .env when the file exists, otherwise from the environment, in the same order as scripts/build.sh.
// The repository is public, and a secret scanner does not flag values such as a console ID or a home network address.
// The report names the file, the line, and the variable. The report never prints the value.
// Usage: node scripts/check-setup-values.mjs
import { execFileSync } from "node:child_process";
import fs from "node:fs";

// The variables of .env whose values must stay out of the repository.
const PRIVATE_KEYS = [
  "TV_IP",
  "TV_MODEL",
  "UNIFI_CONSOLE_ID",
  "UNIFI_CONSOLE_HOST",
  "UNIFI_PROTECT_VERSION",
  "UNIFI_LIVEVIEW_NAME",
  "UNIFI_HERO_CAMERA_NAME",
  "UNIFI_API_KEY",
  "UNIFI_LOCAL_API_KEY",
  "PAIRING_ORIGIN",
];
// A shorter value matches unrelated text too often.
const MIN_LENGTH = 5;

function readEnv(path) {
  const values = {};
  if (!fs.existsSync(path)) return values;
  for (const line of fs.readFileSync(path, "utf8").split("\n")) {
    const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (match) values[match[1]] = match[2].trim().replace(/^"(.*)"$/, "$1");
  }
  return values;
}

function gitFiles(...args) {
  return execFileSync("git", ["ls-files", "-z", ...args], { encoding: "utf8" }).split("\0").filter(Boolean);
}

const env = fs.existsSync(".env") ? readEnv(".env") : process.env;
const placeholders = readEnv(".env.example");
const needles = PRIVATE_KEYS.filter((key) => (env[key] || "").length >= MIN_LENGTH && env[key] !== placeholders[key]).map((key) => ({
  key,
  value: env[key].toLowerCase(),
}));

function findings(files) {
  const found = [];
  for (const file of files) {
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) continue;
    const text = fs.readFileSync(file, "utf8");
    if (text.includes("\0")) continue; // binary file
    text.split("\n").forEach((line, index) => {
      const lower = line.toLowerCase();
      for (const { key, value } of needles) if (lower.includes(value)) found.push(`${file}:${index + 1} contains the value of ${key}`);
    });
  }
  return found;
}

const tracked = findings(gitFiles());
const untracked = findings(gitFiles("--others", "--exclude-standard"));

for (const line of untracked) console.warn(`warning: ${line} (the file is not in git yet)`);
if (tracked.length) {
  for (const line of tracked) console.error(`error: ${line}`);
  console.error("Move the value to .env. scripts/build.sh writes the values into generated files that git ignores.");
  process.exit(1);
}
console.log(`Setup values: none in the ${gitFiles().length} files in git (${needles.length} values checked).`);
