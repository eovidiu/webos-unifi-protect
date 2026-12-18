// The logic of the application that needs no page: the stream header, the choice of channel, the views, and the wall geometry.
// index.html loads this file before app.js. The tests load the same file in Node.js.
(function (root) {
  "use strict";

  const MAX_TILES = 16;

  function indexOfAscii(bytes, text) {
    outer: for (let i = 0; i + text.length <= bytes.length; i++) {
      for (let k = 0; k < text.length; k++) if (bytes[i + k] !== text.charCodeAt(k)) continue outer;
      return i;
    }
    return -1;
  }

  // Byte offset just past the "moov" box, or 0 while the initialization segment is incomplete.
  function initSegmentEnd(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = 0;
    while (offset + 8 <= bytes.length) {
      const size = view.getUint32(offset);
      if (size < 8) return 0;
      const isMoov = indexOfAscii(bytes.subarray(offset + 4, offset + 8), "moov") === 0;
      offset += size;
      if (isMoov) return offset <= bytes.length ? offset : 0;
    }
    return 0;
  }

  const hex2 = (n) => n.toString(16).padStart(2, "0");

  // Media Source Extensions need the codec string before the first append, so read it from the initialization segment.
  function codecsOf(init) {
    const codecs = [];
    const avcC = indexOfAscii(init, "avcC");
    const hvcC = indexOfAscii(init, "hvcC");
    if (avcC >= 0) {
      codecs.push(`avc1.${hex2(init[avcC + 5])}${hex2(init[avcC + 6])}${hex2(init[avcC + 7])}`);
    } else if (hvcC >= 0) {
      // The console writes the HEVC compatibility flags bit-reversed, so use the standard value for the profile.
      const profile = init[hvcC + 5] & 0x1f;
      codecs.push(`hev1.${profile}.${profile === 2 ? 4 : 6}.L${init[hvcC + 16]}.B0`);
    }
    if (indexOfAscii(init, "mp4a") >= 0) codecs.push("mp4a.40.2");
    else if (indexOfAscii(init, "Opus") >= 0) codecs.push("opus");
    return codecs.join(",");
  }

  function concatBytes(a, b) {
    const out = new Uint8Array(a.length + b.length);
    out.set(a, 0);
    out.set(b, a.length);
    return out;
  }

  // Best channel first: the largest that fits, then smaller ones, then anything left.
  function channelOrder(cam, maxHeight) {
    const tallestFirst = [...cam.channels].sort((a, b) => b.height - a.height);
    const fitting = tallestFirst.filter((ch) => ch.height <= maxHeight);
    const tooLarge = tallestFirst.filter((ch) => ch.height > maxHeight).reverse();
    return [...fitting, ...tooLarge].map((ch) => ch.id);
  }

  // One view for each live view of the console that has a known camera. Without such a view, one view with all cameras.
  function buildViews(cameras, liveviews) {
    const byId = new Map(cameras.map((cam) => [cam.id, cam]));
    const views = liveviews
      .map((lv) => ({
        name: lv.name,
        isDefault: lv.isDefault,
        cameras: [...new Set(lv.slots.map((slot) => slot.cameras[0]))]
          .map((id) => byId.get(id))
          .filter(Boolean)
          .slice(0, MAX_TILES),
      }))
      .filter((view) => view.cameras.length);
    return views.length ? views : [{ name: "All cameras", isDefault: true, cameras: cameras.slice(0, MAX_TILES) }];
  }

  // A square grid keeps every cell 16:9. The first camera takes a 2x2 cell if the other cameras still fit.
  function wallLayout(count) {
    const cols = count <= 1 ? 1 : count <= 4 ? 2 : count <= 9 ? 3 : 4;
    return { cols, hero: cols > 1 && count + 3 <= cols * cols };
  }

  // Index of the nearest tile that lies fully beyond the edge of tile `fromIdx` in the direction, or -1 at the edge of the wall.
  // Comparing edges, not centres, keeps the 2x2 tile from jumping to a smaller tile beside it.
  // Each rectangle has left, top, right, and bottom.
  function nextTile(rects, fromIdx, dir) {
    const from = rects[fromIdx];
    const horizontal = dir === "left" || dir === "right";
    let best = -1;
    let bestScore = Infinity;
    rects.forEach((to, idx) => {
      if (idx === fromIdx) return;
      const gap =
        dir === "left" ? from.left - to.right : dir === "right" ? to.left - from.right : dir === "up" ? from.top - to.bottom : to.top - from.bottom;
      if (gap < -1) return;
      const overlap = horizontal
        ? Math.min(from.bottom, to.bottom) - Math.max(from.top, to.top)
        : Math.min(from.right, to.right) - Math.max(from.left, to.left);
      const offAxis = horizontal
        ? Math.abs(to.top + to.bottom - from.top - from.bottom) / 2
        : Math.abs(to.left + to.right - from.left - from.right) / 2;
      // Tiles in the same row or column win; others are a fallback for walls with empty cells.
      const score = gap * 4 + offAxis + (overlap > 1 ? 0 : 10000);
      if (score < bestScore) {
        bestScore = score;
        best = idx;
      }
    });
    return best;
  }

  // The countdown of the phone panel. rotatesAt: when the QR code changes; warnAt: when the last-minute warning starts.
  function pairingCountdown(now, rotatesAt, warnAt) {
    const seconds = Math.max(0, Math.ceil((rotatesAt - now) / 1000));
    const time = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
    if (now >= warnAt) return { text: `New code in ${time}. Wait for the new code before you scan.`, warning: true };
    return { text: `New code in ${time}`, warning: false };
  }

  const api = { initSegmentEnd, codecsOf, concatBytes, channelOrder, buildViews, wallLayout, nextTile, pairingCountdown };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.UnifiLib = api;
})(typeof self !== "undefined" ? self : this);
