"use strict";

// Writes livestream chunks to an HTTP response and stops when the player falls too far behind.
// Node.js 8 has no writable.writableLength, so the relay counts the bytes written after write() returned false,
// until the response emits "drain". These calls exist in every Node.js version.
function createBacklogRelay(res, limit, onOverflow) {
  let pending = 0;
  let waiting = false;
  let overflowed = false;
  res.on("drain", () => {
    pending = 0;
    waiting = false;
  });
  return (chunk) => {
    if (overflowed) return;
    const flushed = res.write(chunk);
    if (!flushed || waiting) {
      waiting = true;
      pending += chunk.length;
      if (pending > limit) {
        overflowed = true;
        onOverflow();
      }
    }
  };
}

// The length of a WebSocket frame with the 64-bit length field. Node.js 8 has no readBigUInt64BE.
function readUInt64BE(buf, offset) {
  return buf.readUInt32BE(offset) * 4294967296 + buf.readUInt32BE(offset + 4);
}

module.exports = { createBacklogRelay, readUInt64BE };
