#!/usr/bin/env node
// Drives the application on the TV through the web inspector: reads the state, and sends signals of the remote.
// The script reads TV_DEVICE and WEBOS_APP_ID from .env, and needs Node.js 22 or later.
//
// Usage: scripts/tv.mjs <step>...     The steps run in order.
//   state               print the state of the application as JSON
//   key:<name>          a press on the remote: left, up, right, down, ok, back
//   point:<x>,<y>       move the pointer to a position on the 1920x1080 page
//   click:<selector>    move the pointer to the center of the element, and click
//   eval:<expression>   evaluate JavaScript in the page, and print the result
//   shot:<file.png>     save a screenshot of the page
//   wait:<milliseconds>
//
// Example: scripts/tv.mjs state key:right wait:500 state click:#btn-options shot:/tmp/options.png
//
// Limits:
// - The script brings the application to the foreground on the TV.
// - A signal proves the handler of the application. A signal does not prove that the physical remote works.
// - A screenshot does not contain the video picture.
// - key:back on the camera wall opens the exit prompt of webOS, and the prompt stays on the TV.
import { spawn } from "node:child_process";
import fs from "node:fs";

const KEYS = { left: 37, up: 38, right: 39, down: 40, ok: 13, back: 461 };
const SETTLE_MS = 400;
const TIMEOUT_MS = 120000;

const STATE = `(() => {
  const app = document.getElementById("app");
  const video = document.getElementById("live-video");
  const tiles = [...document.querySelectorAll(".cam-tile")];
  return {
    screen: app.dataset.screen,
    zone: app.dataset.zone || null,
    live: app.dataset.live || null,
    tiles: tiles.length,
    tilesWithPicture: tiles.filter((tile) => tile.querySelector("img").naturalWidth > 0).length,
    focusedTile: tiles.findIndex((tile) => tile.classList.contains("focused")),
    focusedElement: (document.activeElement && document.activeElement.id) || null,
    optionsOpen: !document.getElementById("toolbar").classList.contains("bar-hidden"),
    accountOpen: !document.getElementById("account-modal").classList.contains("hidden"),
    singleCamera: document.getElementById("solo-name").textContent,
    video: { width: video.videoWidth, height: video.videoHeight, time: Number(video.currentTime.toFixed(1)), readyState: video.readyState },
    hidden: document.hidden,
  };
})()`;

function readEnv(path) {
  const values = {};
  for (const line of fs.readFileSync(path, "utf8").split("\n")) {
    const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (match) values[match[1]] = match[2].trim().replace(/^"(.*)"$/, "$1");
  }
  return values;
}

function usage(message) {
  if (message) console.error(message);
  console.error(fs.readFileSync(new URL(import.meta.url), "utf8").split("\n").slice(1, 20).map((line) => line.replace(/^\/\/ ?/, "")).join("\n"));
  process.exit(2);
}

const steps = process.argv.slice(2).map((arg) => {
  const split = arg.indexOf(":");
  return split < 0 ? { verb: arg, value: "" } : { verb: arg.slice(0, split), value: arg.slice(split + 1) };
});
if (!steps.length) usage();
for (const { verb, value } of steps) {
  if (!["state", "key", "point", "click", "eval", "shot", "wait"].includes(verb)) usage(`Unknown step: ${verb}`);
  if (verb === "key" && !(value in KEYS)) usage(`Unknown key: ${value}`);
}

const env = readEnv(new URL("../.env", import.meta.url));
const inspector = spawn("ares-inspect", ["-d", env.TV_DEVICE, "-a", env.WEBOS_APP_ID]);
const finish = (code) => {
  inspector.kill();
  process.exit(code);
};
const timer = setTimeout(() => {
  console.error("Timeout. Is the TV on, and is Developer Mode active?");
  finish(1);
}, TIMEOUT_MS);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let connected = false;
inspector.stderr.on("data", (data) => process.stderr.write(data));
inspector.stdout.on("data", (data) => {
  const match = data.toString().match(/ws=([^\s]+)/);
  if (!match || connected) return;
  connected = true;
  const socket = new WebSocket(`ws://${match[1]}`);
  const pending = new Map();
  let nextId = 0;
  const send = (method, params = {}) =>
    new Promise((resolve) => {
      nextId += 1;
      pending.set(nextId, resolve);
      socket.send(JSON.stringify({ id: nextId, method, params }));
    });
  const evaluate = async (expression) => {
    const { result } = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || "The expression failed");
    return result.result.value;
  };
  const pointer = (type, x, y, extra = {}) => send("Input.dispatchMouseEvent", { type, x, y, ...extra });

  socket.onmessage = ({ data: message }) => {
    const reply = JSON.parse(message);
    pending.get(reply.id)?.(reply);
    pending.delete(reply.id);
  };
  socket.onerror = () => {
    console.error("The inspector connection failed.");
    finish(1);
  };
  socket.onopen = async () => {
    try {
      for (const { verb, value } of steps) {
        if (verb === "state") {
          console.log(JSON.stringify(await evaluate(STATE)));
        } else if (verb === "key") {
          const code = { windowsVirtualKeyCode: KEYS[value], nativeVirtualKeyCode: KEYS[value] };
          await send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...code });
          await send("Input.dispatchKeyEvent", { type: "keyUp", ...code });
          await sleep(SETTLE_MS);
        } else if (verb === "point") {
          const [x, y] = value.split(",").map(Number);
          await pointer("mouseMoved", x, y);
          await sleep(SETTLE_MS);
        } else if (verb === "click") {
          const center = await evaluate(`(() => {
            const element = document.querySelector(${JSON.stringify(value)});
            if (!element) return null;
            const rect = element.getBoundingClientRect();
            return rect.width ? [Math.round(rect.left + rect.width / 2), Math.round(rect.top + rect.height / 2)] : null;
          })()`);
          if (!center) throw new Error(`No visible element for ${value}`);
          await pointer("mouseMoved", ...center);
          await sleep(SETTLE_MS);
          await pointer("mousePressed", ...center, { button: "left", clickCount: 1 });
          await pointer("mouseReleased", ...center, { button: "left", clickCount: 1 });
          await sleep(SETTLE_MS);
        } else if (verb === "eval") {
          const result = await evaluate(value);
          console.log(typeof result === "string" ? result : JSON.stringify(result));
        } else if (verb === "shot") {
          const reply = await send("Page.captureScreenshot", { format: "png" });
          fs.writeFileSync(value, Buffer.from(reply.result.data, "base64"));
          console.log(`Saved ${value}`);
        } else if (verb === "wait") {
          await sleep(Number(value));
        }
      }
      clearTimeout(timer);
      finish(0);
    } catch (error) {
      console.error(error.message);
      finish(1);
    }
  };
});
