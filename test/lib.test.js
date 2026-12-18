"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const lib = require("../app/lib.js");

const ascii = (text) => [...text].map((c) => c.charCodeAt(0));

// Tile rectangles of the camera wall, as CSS grid places them: the first tile takes 2x2 cells when `hero` is true.
function wallRects(count, width = 1920, height = 1080, gap = 2) {
  const { cols, hero } = lib.wallLayout(count);
  const cellW = (width - gap * (cols - 1)) / cols;
  const cellH = (height - gap * (cols - 1)) / cols;
  const taken = new Set();
  const rects = [];
  for (let i = 0; i < count; i++) {
    const span = hero && i === 0 ? 2 : 1;
    let cell = 0;
    while (taken.has(cell)) cell += 1;
    const col = cell % cols;
    const row = Math.floor(cell / cols);
    for (let r = 0; r < span; r++) for (let c = 0; c < span; c++) taken.add((row + r) * cols + col + c);
    const left = col * (cellW + gap);
    const top = row * (cellH + gap);
    rects.push({ left, top, right: left + cellW * span + gap * (span - 1), bottom: top + cellH * span + gap * (span - 1) });
  }
  return rects;
}

function walk(rects, from, directions) {
  return directions.reduce((idx, dir) => lib.nextTile(rects, idx, dir), from);
}

test("wallLayout keeps the grid square and gives the first camera a 2x2 cell when the rest still fit", () => {
  assert.deepEqual(lib.wallLayout(1), { cols: 1, hero: false });
  assert.deepEqual(lib.wallLayout(4), { cols: 2, hero: false });
  assert.deepEqual(lib.wallLayout(5), { cols: 3, hero: true });
  assert.deepEqual(lib.wallLayout(9), { cols: 3, hero: false });
  assert.deepEqual(lib.wallLayout(13), { cols: 4, hero: true });
  assert.deepEqual(lib.wallLayout(16), { cols: 4, hero: false });
});

test("nextTile on the 13 camera wall: the large tile moves to its real neighbours", () => {
  const rects = wallRects(13);
  assert.equal(lib.nextTile(rects, 0, "right"), 1);
  assert.equal(lib.nextTile(rects, 0, "down"), 5);
  assert.equal(lib.nextTile(rects, 1, "down"), 3);
  assert.equal(lib.nextTile(rects, 3, "left"), 0);
  assert.equal(lib.nextTile(rects, 5, "up"), 0);
});

test("nextTile returns -1 at the edge of the wall", () => {
  const rects = wallRects(13);
  // Up from the large tile once jumped to a small tile on the right, because that tile's centre was higher.
  assert.equal(lib.nextTile(rects, 0, "up"), -1);
  assert.equal(lib.nextTile(rects, 0, "left"), -1);
  assert.equal(lib.nextTile(rects, 2, "right"), -1);
  assert.equal(lib.nextTile(rects, 12, "down"), -1);
});

test("nextTile follows a path across the whole wall", () => {
  const rects = wallRects(13);
  assert.equal(walk(rects, 0, ["right", "right", "down", "down", "down"]), 12);
  assert.equal(walk(rects, 12, ["left", "left", "left"]), 9);
  assert.equal(walk(rects, 9, ["up", "up"]), 0);
});

test("nextTile falls back to a tile in another row or column when the last row is not full", () => {
  const rects = wallRects(7); // 3 columns: rows of 3, 3 and 1
  assert.equal(lib.nextTile(rects, 5, "down"), 6);
  // Nothing lies to the right of the single tile in the last row, so the focus moves to the nearest tile of the next column.
  assert.equal(lib.nextTile(rects, 6, "right"), 4);
  assert.equal(lib.nextTile(rects, 6, "left"), -1);
});

test("initSegmentEnd returns the offset after the moov box, or 0 while the segment is incomplete", () => {
  const ftyp = [0, 0, 0, 16, ...ascii("ftyp"), 0, 0, 0, 0, 0, 0, 0, 0];
  const moov = [0, 0, 0, 12, ...ascii("moov"), 1, 2, 3, 4];
  const moof = [0, 0, 0, 8, ...ascii("moof")];
  assert.equal(lib.initSegmentEnd(new Uint8Array([...ftyp, ...moov, ...moof])), 28);
  assert.equal(lib.initSegmentEnd(new Uint8Array([...ftyp, ...moov.slice(0, 10)])), 0);
  assert.equal(lib.initSegmentEnd(new Uint8Array(ftyp)), 0);
  assert.equal(lib.initSegmentEnd(new Uint8Array([0, 0, 0, 0, ...ascii("ftyp")])), 0);
});

test("codecsOf builds the H.264 codec string from the avcC box", () => {
  const video = [...ascii("avcC"), 1, 0x4d, 0x40, 0x1f];
  assert.equal(lib.codecsOf(new Uint8Array(video)), "avc1.4d401f");
  assert.equal(lib.codecsOf(new Uint8Array([...video, ...ascii("mp4a")])), "avc1.4d401f,mp4a.40.2");
  assert.equal(lib.codecsOf(new Uint8Array([...video, ...ascii("Opus")])), "avc1.4d401f,opus");
});

test("codecsOf builds the H.265 codec string with the standard compatibility value", () => {
  const hvcC = new Array(17).fill(0);
  ascii("hvcC").forEach((byte, i) => (hvcC[i] = byte));
  hvcC[5] = 0x01; // profile Main
  hvcC[6] = 0x06; // compatibility flags as the console writes them, which the function must ignore
  hvcC[16] = 150; // level 5.0
  assert.equal(lib.codecsOf(new Uint8Array(hvcC)), "hev1.1.6.L150.B0");
  hvcC[5] = 0x02; // profile Main 10
  assert.equal(lib.codecsOf(new Uint8Array(hvcC)), "hev1.2.4.L150.B0");
});

test("concatBytes joins two byte arrays", () => {
  assert.deepEqual([...lib.concatBytes(new Uint8Array([1, 2]), new Uint8Array([3]))], [1, 2, 3]);
});

test("channelOrder puts the largest channel that fits first, then smaller ones, then larger ones", () => {
  const cam = { channels: [{ id: 0, height: 2160 }, { id: 1, height: 720 }, { id: 2, height: 360 }] };
  assert.deepEqual(lib.channelOrder(cam, 720), [1, 2, 0]);
  assert.deepEqual(lib.channelOrder(cam, Infinity), [0, 1, 2]);
  assert.deepEqual(lib.channelOrder(cam, 100), [2, 1, 0]);
  assert.deepEqual(lib.channelOrder({ channels: [] }, 720), []);
});

test("buildViews maps live views to cameras, without duplicates and unknown cameras", () => {
  const cameras = [{ id: "a" }, { id: "b" }, { id: "c" }];
  const liveviews = [
    { name: "Wall", isDefault: false, slots: [{ cameras: ["b"] }, { cameras: ["a"] }, { cameras: ["b"] }, { cameras: ["gone"] }] },
    { name: "Empty", isDefault: true, slots: [{ cameras: ["gone"] }] },
  ];
  assert.deepEqual(lib.buildViews(cameras, liveviews), [{ name: "Wall", isDefault: false, cameras: [{ id: "b" }, { id: "a" }] }]);
});

test("buildViews falls back to all cameras, and never returns more than 16 tiles", () => {
  const cameras = Array.from({ length: 20 }, (_, i) => ({ id: String(i) }));
  const fallback = lib.buildViews(cameras, []);
  assert.equal(fallback.length, 1);
  assert.equal(fallback[0].name, "All cameras");
  assert.equal(fallback[0].cameras.length, 16);
  const big = lib.buildViews(cameras, [{ name: "Big", isDefault: true, slots: cameras.map((cam) => ({ cameras: [cam.id] })) }]);
  assert.equal(big[0].cameras.length, 16);
});

test("pairingCountdown counts to the next code and warns in the last minute", () => {
  const rotatesAt = 1_000_000;
  const warnAt = rotatesAt - 60_000;
  assert.deepEqual(lib.pairingCountdown(rotatesAt - 252_000, rotatesAt, warnAt), { text: "New code in 4:12", warning: false });
  assert.deepEqual(lib.pairingCountdown(rotatesAt - 300_000, rotatesAt, warnAt), { text: "New code in 5:00", warning: false });
  assert.deepEqual(lib.pairingCountdown(rotatesAt - 60_001, rotatesAt, warnAt), { text: "New code in 1:01", warning: false });
  assert.deepEqual(lib.pairingCountdown(warnAt, rotatesAt, warnAt), { text: "New code in 1:00. Wait for the new code before you scan.", warning: true });
  assert.deepEqual(lib.pairingCountdown(rotatesAt - 42_000, rotatesAt, warnAt), { text: "New code in 0:42. Wait for the new code before you scan.", warning: true });
  assert.deepEqual(lib.pairingCountdown(rotatesAt + 5_000, rotatesAt, warnAt), { text: "New code in 0:00. Wait for the new code before you scan.", warning: true });
});
