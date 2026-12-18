import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createBacklogRelay, readUInt64BE } = require("../service/live-relay.js");

test("the relay closes the upstream when a slow reader falls past the backlog limit", async () => {
  let overflowed = false;
  let written = 0;
  const limit = 256 * 1024;
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "video/mp4" });
    const relay = createBacklogRelay(res, limit, () => {
      overflowed = true;
    });
    const chunk = Buffer.alloc(64 * 1024, 1);
    const timer = setInterval(() => {
      if (overflowed || written > 64 * 1024 * 1024) return clearInterval(timer);
      relay(chunk);
      written += chunk.length;
    }, 1);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  // A client that sends the request and then never reads: the response backs up.
  const client = net.connect(server.address().port, "127.0.0.1");
  client.write("GET /live HTTP/1.1\r\nHost: x\r\n\r\n");
  client.pause();
  for (let i = 0; i < 200 && !overflowed; i++) await new Promise((r) => setTimeout(r, 20));
  client.destroy();
  server.closeAllConnections();
  server.close();
  assert.equal(overflowed, true);
  assert.ok(written < 64 * 1024 * 1024, "the relay stopped well before the safety cap");
});

test("the relay does not close the upstream for a reader that keeps up", async () => {
  let overflowed = false;
  const server = http.createServer(async (_req, res) => {
    res.writeHead(200);
    const relay = createBacklogRelay(res, 256 * 1024, () => {
      overflowed = true;
    });
    // Paced like a livestream: one fragment at a time, not one synchronous burst.
    for (let i = 0; i < 50; i++) {
      relay(Buffer.alloc(16 * 1024, 2));
      await new Promise((r) => setTimeout(r, 2));
    }
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/`);
  assert.equal((await response.arrayBuffer()).byteLength, 50 * 16 * 1024);
  server.closeAllConnections();
  server.close();
  assert.equal(overflowed, false);
});

test("the 64-bit WebSocket length is read without BigInt", () => {
  const buf = Buffer.alloc(10);
  buf.writeUInt32BE(1, 2);
  buf.writeUInt32BE(5, 6);
  assert.equal(readUInt64BE(buf, 2), 4294967296 + 5);
  const small = Buffer.from([0, 0, 0, 0, 0, 0, 0, 1, 0, 0]);
  assert.equal(readUInt64BE(small, 2), 65536);
});
