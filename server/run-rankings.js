const fs = require("fs");
const path = require("path");
const {
  NOVELTY_WINDOW_SIZE,
  forEachJsonLineSync,
  resolvePostViewerState
} = require("./jsonl-utils");

const MAX_NOVELTY_CACHE_SIZE = 500;
const noveltyCache = new Map();

function normalizePathForCompare(targetPath) {
  const resolved = path.resolve(targetPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function invalidateNoveltyCache(runDir) {
  if (!runDir || typeof runDir !== "string") return;
  const resolvedDir = normalizePathForCompare(runDir);
  const prefix = resolvedDir.endsWith(path.sep) ? resolvedDir : `${resolvedDir}${path.sep}`;
  for (const key of noveltyCache.keys()) {
    const normalizedKey = normalizePathForCompare(key);
    if (normalizedKey === resolvedDir || normalizedKey.startsWith(prefix)) {
      noveltyCache.delete(key);
    }
  }
}

function setNoveltyCacheEntry(cacheKey, entry) {
  if (noveltyCache.has(cacheKey)) {
    noveltyCache.delete(cacheKey);
  } else if (noveltyCache.size >= MAX_NOVELTY_CACHE_SIZE) {
    const oldestKey = noveltyCache.keys().next().value;
    if (oldestKey !== undefined) noveltyCache.delete(oldestKey);
  }
  noveltyCache.set(cacheKey, entry);
}

function getRunFinalNovelty(runDir, summary = null) {
  if (summary && summary.novelty != null && Number.isFinite(Number(summary.novelty))) {
    return Math.min(100, Math.max(0, Math.round(Number(summary.novelty))));
  }
  if (!runDir || !fs.existsSync(runDir)) return 0;

  const actionsPath = path.join(runDir, "actions.jsonl");
  const journalPath = path.join(runDir, "journal.jsonl");
  // 权威数据源为 journal.jsonl！若 journal.jsonl 存在优先从权威 WAL 计算排名与 novelty
  const targetPath = fs.existsSync(journalPath) ? journalPath : (fs.existsSync(actionsPath) ? actionsPath : null);
  if (!targetPath) return 0;

  try {
    const cacheKey = path.resolve(targetPath);
    const stat = fs.statSync(targetPath);
    const cached = noveltyCache.get(cacheKey);
    if (cached && cached.mtime === stat.mtimeMs && cached.size === stat.size) {
      return cached.novelty;
    }

    const noveltyWindow = [];
    const seen = new Set();
    const blobCache = new Map();
    let windowSum = 0;
    let lastNovelty = 0;

    forEachJsonLineSync(targetPath, (line) => {
      try {
        const entry = JSON.parse(line);
        let room = null;
        let player = null;
        if (entry.type === "action_committed") {
          const viewer = resolvePostViewerState(runDir, entry.action_record, blobCache);
          room = viewer?.current_room || entry.action_record?.sanitized_status?.current_room || "level_HxI";
          player = viewer?.player;
        } else if (entry.post_viewer_state || entry.post_viewer_state_digest) {
          const viewer = resolvePostViewerState(runDir, entry, blobCache);
          room = viewer?.current_room || entry.sanitized_status?.current_room || "level_HxI";
          player = viewer?.player;
        } else if (entry.player && entry.room) {
          room = entry.room;
          player = entry.player;
        }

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
      } catch (_error) {}
    });

    setNoveltyCacheEntry(cacheKey, { mtime: stat.mtimeMs, size: stat.size, novelty: lastNovelty });
    return lastNovelty;
  } catch (_error) {
    return 0;
  }
}

function compareByRooms(left, right) {
  return ((Number(right.room_count) || 0) - (Number(left.room_count) || 0))
    || ((Number(right.gem_count) || 0) - (Number(left.gem_count) || 0))
    || ((Number(right.novelty) || 0) - (Number(left.novelty) || 0))
    || ((Number(left.turns ?? left.moves ?? 0) || 0) - (Number(right.turns ?? right.moves ?? 0) || 0))
    || String(right.created_at || "").localeCompare(String(left.created_at || ""));
}

function compareByGems(left, right) {
  return ((Number(right.gem_count) || 0) - (Number(left.gem_count) || 0))
    || ((Number(right.room_count) || 0) - (Number(left.room_count) || 0))
    || ((Number(right.novelty) || 0) - (Number(left.novelty) || 0))
    || ((Number(left.turns ?? left.moves ?? 0) || 0) - (Number(right.turns ?? right.moves ?? 0) || 0))
    || String(right.created_at || "").localeCompare(String(left.created_at || ""));
}

function dedupePerModel(list) {
  const seen = new Set();
  return list.filter((run) => {
    const key = String(run.model_name || run.model || "").trim().toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function buildLeaderboardRankings(runsList, formatItem) {
  const sortedByRooms = [...runsList].sort(compareByRooms);
  const sortedByGems = [...runsList].sort(compareByGems);
  const format = (list) => list.map((run, index) => formatItem(run, index + 1));

  return {
    by_rooms: {
      per_model: format(dedupePerModel(sortedByRooms)),
      all_runs: format(sortedByRooms)
    },
    by_gems: {
      per_model: format(dedupePerModel(sortedByGems)),
      all_runs: format(sortedByGems)
    }
  };
}

function completionTier(outcome) {
  if (outcome === "won") return 2;
  // token_limit 与 action_limit / timed_out 同属正常耗尽预算的完成层级
  if (outcome === "action_limit" || outcome === "timed_out" || outcome === "token_limit") return 1;
  return 0;
}

function compareCompetitionEntries(left, right) {
  return (completionTier(right.outcome) - completionTier(left.outcome))
    || ((Number(right.rooms_visited) || 0) - (Number(left.rooms_visited) || 0))
    || ((Number(right.gems_collected) || 0) - (Number(left.gems_collected) || 0))
    || ((Number(right.novelty) || 0) - (Number(left.novelty) || 0))
    || ((Number(left.actions_total) || 0) - (Number(right.actions_total) || 0))
    || String(left.entry_id || "").localeCompare(String(right.entry_id || ""));
}

function rankCompetitionEntries(entries) {
  return [...entries].sort(compareCompetitionEntries).map((entry, index) => ({
    rank: index + 1,
    entry_id: entry.entry_id,
    run_id: entry.run_id,
    model_name: entry.model_name,
    harness: entry.harness,
    outcome: entry.outcome,
    rooms_visited: Number(entry.rooms_visited) || 0,
    gems_collected: Number(entry.gems_collected) || 0,
    novelty: Number(entry.novelty) || 0,
    actions_total: Number(entry.actions_total) || 0,
    ...(entry.tokens_used !== undefined ? { tokens_used: entry.tokens_used } : {}),
    ...(entry.estimated_cost_usd !== undefined ? { estimated_cost_usd: entry.estimated_cost_usd } : {})
  }));
}

module.exports = {
  buildLeaderboardRankings,
  compareCompetitionEntries,
  getRunFinalNovelty,
  invalidateNoveltyCache,
  rankCompetitionEntries
};
