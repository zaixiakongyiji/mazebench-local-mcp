const path = require("path");
const crypto = require("crypto");
const { browserHostForBind } = require("./network");
const { normalizePricingOverride } = require("./pi-pricing");
const {
  VALID_THINKING_LEVELS,
  parseProviderAndModel,
  listPiModels,
  startPiSession
} = require("../scripts/maze-pi-runner");

// 冻结的 runner 状态枚举（API-05）
const RUNNER_STATUSES = Object.freeze([
  "starting",
  "running",
  "stopping",
  "completed",
  "stopped",
  "failed"
]);
const ACTIVE_STATUSES = new Set(["starting", "running", "stopping"]);
const MODEL_CACHE_TTL_MS = 60_000;

function sanitizeModelName(raw, fallback) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  if (typeof raw !== "string") {
    throw { status: 400, code: "INVALID_ARGUMENT", message: "seat.model_name must be a string" };
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128 || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw { status: 400, code: "INVALID_ARGUMENT", message: "seat.model_name must be 1..128 printable characters" };
  }
  return trimmed;
}

function validateSeat(seat, index) {
  if (!seat || typeof seat !== "object" || Array.isArray(seat)) {
    throw { status: 400, code: "INVALID_ARGUMENT", message: `seats[${index}] must be an object` };
  }
  let parsedModel;
  try {
    parsedModel = parseProviderAndModel(seat.model);
  } catch (err) {
    throw { status: 400, code: "INVALID_ARGUMENT", message: `seats[${index}].model: ${err.message}` };
  }

  let thinking = null;
  if (seat.thinking !== undefined && seat.thinking !== null && seat.thinking !== "") {
    thinking = String(seat.thinking).trim().toLowerCase();
    if (!VALID_THINKING_LEVELS.has(thinking)) {
      throw {
        status: 400,
        code: "INVALID_ARGUMENT",
        message: `seats[${index}].thinking must be one of ${Array.from(VALID_THINKING_LEVELS).join(", ")}`
      };
    }
  }

  const modelName = sanitizeModelName(seat.model_name, parsedModel.fullModel);

  let pricingOverride = null;
  if (seat.pricing_override !== undefined && seat.pricing_override !== null) {
    pricingOverride = normalizePricingOverride(seat.pricing_override, {
      provider: parsedModel.provider,
      modelId: parsedModel.modelId
    });
    if (!pricingOverride) {
      throw {
        status: 400,
        code: "INVALID_ARGUMENT",
        message: `seats[${index}].pricing_override requires non-negative finite input and output rates`
      };
    }
  }

  return {
    model: parsedModel.fullModel,
    provider: parsedModel.provider,
    modelId: parsedModel.modelId,
    thinking,
    model_name: modelName,
    pricing_override: pricingOverride
  };
}

class PiRunnerManager {
  constructor({ externalPlay, rootDir, piBin, piAiDataDir, sourcePiAgentDir } = {}) {
    if (!externalPlay) {
      throw new Error("PiRunnerManager requires an externalPlay instance");
    }
    // 禁止在构造函数缓存 dataHome/serverHost/serverPort，每次操作时动态读取
    this.externalPlay = externalPlay;
    this.rootDir = rootDir || path.resolve(__dirname, "..");
    this.piBin = piBin || null;
    this.piAiDataDir = piAiDataDir;
    this.sourcePiAgentDir = sourcePiAgentDir;

    this.runners = new Map();
    this._modelCache = null;
    this._modelCacheAt = 0;
  }

  _dynamicServerUrl() {
    const host = browserHostForBind(this.externalPlay.serverHost || "127.0.0.1");
    const port = this.externalPlay.serverPort || 3000;
    return `http://${host}:${port}`;
  }

  _dynamicDataHome() {
    return this.externalPlay.dataHome;
  }

  _snapshotRecord(record) {
    return {
      runner_id: record.runner_id,
      run_id: record.run_id,
      group_id: record.group_id,
      model: record.model,
      model_name: record.model_name,
      thinking: record.thinking,
      status: record.status,
      pid: record.pid,
      started_at: record.started_at,
      ended_at: record.ended_at,
      error: record.error,
      last_log: record.last_log
    };
  }

  _hasActiveRunnerForRun(runId) {
    for (const record of this.runners.values()) {
      if (!ACTIVE_STATUSES.has(record.status)) continue;
      if (record.run_id === runId || record.target_run_id === runId) {
        return true;
      }
    }
    return false;
  }

  _hasActiveRunnerForGroup(groupId) {
    for (const record of this.runners.values()) {
      if (!ACTIVE_STATUSES.has(record.status)) continue;
      if (record.group_id === groupId) {
        return true;
      }
    }
    return false;
  }

  async listModels({ refresh = false } = {}) {
    const now = Date.now();
    if (!refresh && this._modelCache && (now - this._modelCacheAt) < MODEL_CACHE_TTL_MS) {
      return this._modelCache;
    }
    try {
      const result = await listPiModels({
        piBin: this.piBin,
        piAiDataDir: this.piAiDataDir
      });
      this._modelCache = result;
      this._modelCacheAt = now;
      return result;
    } catch (err) {
      return {
        available: false,
        pi_version: null,
        error: err?.message || "Failed to query Pi models",
        models: []
      };
    }
  }

  async launch({ targetType, targetId, seats } = {}) {
    if (targetType !== "run" && targetType !== "group") {
      throw { status: 400, code: "INVALID_ARGUMENT", message: "target_type must be 'run' or 'group'" };
    }
    if (typeof targetId !== "string" || !targetId.trim()) {
      throw { status: 400, code: "INVALID_ARGUMENT", message: "target_id is required" };
    }
    if (!Array.isArray(seats) || seats.length === 0) {
      throw { status: 400, code: "INVALID_ARGUMENT", message: "seats must be a non-empty array" };
    }

    const validatedSeats = seats.map((seat, idx) => validateSeat(seat, idx));
    let targetMaxTokens = null;

    if (targetType === "run") {
      const run = this.externalPlay.getRun(targetId);
      if (!run) {
        throw { status: 404, code: "NOT_FOUND", message: `Run not found: ${targetId}` };
      }
      if (validatedSeats.length !== 1) {
        throw { status: 409, code: "CONFLICT", message: "Launching against a single run requires exactly 1 seat" };
      }
      if (this._hasActiveRunnerForRun(targetId)) {
        throw { status: 409, code: "RUNNER_ALREADY_ACTIVE", message: `An active Pi runner already exists for run ${targetId}` };
      }
      if (this.externalPlay.activeGroupId || targetId !== this.externalPlay.activeRunId || run.status !== "armed") {
        throw { status: 409, code: "CONFLICT", message: `Run ${targetId} is not the currently armed claimable run` };
      }
      targetMaxTokens = Number.isSafeInteger(run.maxTokens) ? run.maxTokens : (run.manifest?.max_tokens ?? null);
    } else {
      const group = this.externalPlay.getGroup(targetId);
      if (!group) {
        throw { status: 404, code: "NOT_FOUND", message: `Run group not found: ${targetId}` };
      }
      if (this._hasActiveRunnerForGroup(targetId)) {
        throw { status: 409, code: "RUNNER_ALREADY_ACTIVE", message: `Active Pi runners already exist for group ${targetId}` };
      }
      const claimableCount = Array.isArray(this.externalPlay.claimableRunIds)
        ? this.externalPlay.claimableRunIds.length
        : 0;
      if (targetId !== this.externalPlay.activeGroupId || claimableCount === 0) {
        throw { status: 409, code: "CONFLICT", message: `Group ${targetId} is not the active claimable group` };
      }
      if (validatedSeats.length !== claimableCount) {
        throw {
          status: 409,
          code: "CONFLICT",
          message: `Group ${targetId} has ${claimableCount} claimable seat(s), but received ${validatedSeats.length} seat configuration(s)`
        };
      }
      targetMaxTokens = group.common_config?.max_tokens ?? group.manifest?.common_config?.max_tokens ?? null;
    }

    // 每次 launch 动态获取当前 dataHome 与 serverUrl
    const dataHome = this._dynamicDataHome();
    const serverUrl = this._dynamicServerUrl();
    const launched = [];

    for (const seat of validatedSeats) {
      const runnerId = `pi-${crypto.randomUUID().slice(0, 12)}`;
      const record = {
        runner_id: runnerId,
        run_id: targetType === "run" ? targetId : null,
        target_run_id: targetType === "run" ? targetId : null,
        group_id: targetType === "group" ? targetId : null,
        model: seat.model,
        model_name: seat.model_name,
        thinking: seat.thinking,
        status: "starting",
        pid: null,
        started_at: new Date().toISOString(),
        ended_at: null,
        error: null,
        last_log: null,
        handle: null
      };

      this.runners.set(runnerId, record);

      const handle = startPiSession({
        runnerId,
        rootDir: this.rootDir,
        dataHome,
        serverUrl,
        externalPlay: this.externalPlay,
        piBin: this.piBin,
        piAiDataDir: this.piAiDataDir,
        sourcePiAgentDir: this.sourcePiAgentDir,
        model: seat.model,
        thinking: seat.thinking,
        modelName: seat.model_name,
        maxTokens: targetMaxTokens,
        pricingOverride: seat.pricing_override,
        quiet: true,
        onStatus: (nextStatus, meta = {}) => {
          if (record.status === "stopping" || !ACTIVE_STATUSES.has(record.status)) return;
          if (RUNNER_STATUSES.includes(nextStatus)) {
            record.status = nextStatus;
          }
          if (meta.pid !== undefined) {
            record.pid = meta.pid;
          }
        },
        onRunBound: (boundRunId) => {
          record.run_id = boundRunId;
        },
        onLog: (msg) => {
          record.last_log = String(msg).slice(0, 500);
        }
      });

      record.handle = handle;
      handle.promise.then(
        (result) => {
          if (result?.run_id) record.run_id = result.run_id;
          if (record.status === "stopping" || record.status === "stopped") {
            record.status = "stopped";
          } else if (result?.status === "stopped") {
            record.status = "stopped";
          } else {
            record.status = "completed";
          }
          record.pid = null;
          record.ended_at = record.ended_at || new Date().toISOString();
        },
        (err) => {
          if (record.status === "stopping" || record.status === "stopped") {
            record.status = "stopped";
          } else {
            record.status = "failed";
            record.error = err?.message || String(err);
          }
          record.pid = null;
          record.ended_at = record.ended_at || new Date().toISOString();
        }
      );

      launched.push(this._snapshotRecord(record));
    }

    return {
      target_type: targetType,
      target_id: targetId,
      launched
    };
  }

  getStatus({ runId, groupId } = {}) {
    const runners = [];
    for (const record of this.runners.values()) {
      if (runId && record.run_id !== runId && record.target_run_id !== runId) continue;
      if (groupId && record.group_id !== groupId) continue;
      runners.push(this._snapshotRecord(record));
    }
    return { runners };
  }

  async stopRunner(runnerId) {
    const record = this.runners.get(runnerId);
    if (!record) {
      throw { status: 404, code: "NOT_FOUND", message: `Pi runner not found: ${runnerId}` };
    }
    if (ACTIVE_STATUSES.has(record.status)) {
      record.status = "stopping";
      try {
        await record.handle?.stop?.();
      } catch (_err) {}
      record.status = "stopped";
      record.pid = null;
      record.ended_at = record.ended_at || new Date().toISOString();
    }
    return { stopped: true, runner_id: runnerId };
  }

  async stopRun(runId) {
    if (!runId) return;
    const targets = [];
    for (const record of this.runners.values()) {
      if (record.run_id === runId || record.target_run_id === runId) {
        targets.push(record.runner_id);
      }
    }
    await Promise.all(targets.map((id) => this.stopRunner(id).catch(() => {})));
  }

  async stopGroup(groupId) {
    if (!groupId) return;
    const targets = [];
    for (const record of this.runners.values()) {
      if (record.group_id === groupId) {
        targets.push(record.runner_id);
      }
    }
    await Promise.all(targets.map((id) => this.stopRunner(id).catch(() => {})));
  }

  async stopAll() {
    const targets = Array.from(this.runners.keys());
    await Promise.all(targets.map((id) => this.stopRunner(id).catch(() => {})));
  }

  // 同步急停并清理所有临时 agent-dir（供 externalPlay.shutdown() 与 process exit 兜底调用）
  stopAllSync() {
    for (const record of this.runners.values()) {
      try {
        if (ACTIVE_STATUSES.has(record.status)) {
          record.status = "stopped";
          record.pid = null;
          record.ended_at = record.ended_at || new Date().toISOString();
        }
        record.handle?.stopSync?.();
      } catch (_err) {}
    }
  }
}

module.exports = {
  RUNNER_STATUSES,
  PiRunnerManager
};
