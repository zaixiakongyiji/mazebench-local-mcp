const fs = require("fs");
const path = require("path");
const { StringDecoder } = require("node:string_decoder");

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const NOVELTY_WINDOW_SIZE = 50;

function forEachJsonLineSync(filePath, onLine) {
  if (!filePath || !fs.existsSync(filePath)) return false;
  const fd = fs.openSync(filePath, "r");
  try {
    const buffer = Buffer.alloc(1024 * 1024);
    // 保留跨块的 UTF-8 字节，避免中文或 emoji 被替换为乱码。
    const decoder = new StringDecoder("utf8");
    let endsWithNewline = false;
    let carry = "";
    let bytes = 0;
    while ((bytes = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      endsWithNewline = buffer[bytes - 1] === 10;
      const chunk = carry + decoder.write(buffer.subarray(0, bytes));
      const lines = chunk.split("\n");
      carry = lines.pop() || "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed) onLine(trimmed);
      }
    }
    const trimmedCarry = (carry + decoder.end()).trim();
    if (trimmedCarry) onLine(trimmedCarry);
    return endsWithNewline;
  } finally {
    fs.closeSync(fd);
  }
}

function resolvePostViewerState(runDir, actionRecord, blobCache = null) {
  if (!actionRecord || typeof actionRecord !== "object") return null;
  if (actionRecord.post_viewer_state && typeof actionRecord.post_viewer_state === "object") {
    return actionRecord.post_viewer_state;
  }
  const digest = actionRecord.post_viewer_state_digest;
  if (!runDir || typeof digest !== "string" || !SHA256_HEX_PATTERN.test(digest)) {
    return null;
  }
  if (blobCache && blobCache.has(digest)) {
    return blobCache.get(digest);
  }
  const blobsDir = path.resolve(runDir, "blobs");
  const blobPath = path.resolve(blobsDir, `${digest}.json`);
  const blobsPrefix = blobsDir.endsWith(path.sep) ? blobsDir : `${blobsDir}${path.sep}`;
  if (!blobPath.startsWith(blobsPrefix) || !fs.existsSync(blobPath)) {
    if (blobCache) blobCache.set(digest, null);
    return null;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(blobPath, "utf8"));
    const result = parsed && typeof parsed === "object" ? parsed : null;
    if (blobCache) blobCache.set(digest, result);
    return result;
  } catch (_err) {
    if (blobCache) blobCache.set(digest, null);
    return null;
  }
}

function computeNoveltyFromActionRecords(actionRecords, runDir = null) {
  if (!Array.isArray(actionRecords) || actionRecords.length === 0) return 0;
  const noveltyWindow = [];
  const seen = new Set();
  const blobCache = new Map();
  let windowSum = 0;
  let lastNovelty = 0;
  for (const record of actionRecords) {
    if (!record) continue;
    const viewer = resolvePostViewerState(runDir, record, blobCache);
    const room = viewer?.current_room || record.sanitized_status?.current_room || "level_HxI";
    const player = viewer?.player;
    if (player && typeof player.x === "number" && typeof player.y === "number") {
      const cellKey = `${room || "level_HxI"}:${player.x}:${player.y}`;
      const isNovel = seen.has(cellKey) ? 0 : 1;
      seen.add(cellKey);
      noveltyWindow.push(isNovel);
      windowSum += isNovel;
      if (noveltyWindow.length > NOVELTY_WINDOW_SIZE) {
        windowSum -= noveltyWindow.shift();
      }
      lastNovelty = Math.round((windowSum / noveltyWindow.length) * 100);
    }
  }
  return Math.min(100, Math.max(0, lastNovelty));
}

module.exports = {
  NOVELTY_WINDOW_SIZE,
  SHA256_HEX_PATTERN,
  computeNoveltyFromActionRecords,
  forEachJsonLineSync,
  resolvePostViewerState
};
