#!/usr/bin/env node

const fs = require("fs");
const path = require("path");
const os = require("os");
const http = require("http");
const https = require("https");
const crypto = require("crypto");
const { spawn, execFile } = require("child_process");
const { resolveModelPricing, estimateTurnCost, normalizePricingOverride } = require("../server/pi-pricing");

const ROOT_DIR = path.resolve(__dirname, "..");
const DEFAULT_MAX_TOKENS = 200_000_000;
const MIN_MAX_TOKENS = 1000;
const MAX_MAX_TOKENS = 10_000_000_000;
const DEFAULT_MAX_CONSECUTIVE_IDLE_NUDGES = 5;
const DEFAULT_MAX_TOTAL_IDLE_NUDGES = 25;
const VALID_THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const TERMINAL_OUTCOMES = new Set(["won", "action_limit", "timed_out", "token_limit", "cancelled", "failed"]);

// 统一数据目录解析顺序：MAZEBENCH_DATA_HOME || MAZEBENCH_HOME || ~/.mazebench
function resolveDataHome(override) {
  const custom = override || process.env.MAZEBENCH_DATA_HOME || process.env.MAZEBENCH_HOME;
  if (custom) {
    return path.resolve(String(custom).replace(/^~(?=$|\/|\\)/, os.homedir()));
  }
  return path.join(os.homedir(), ".mazebench");
}

// 解析带 k/m/b 后缀或纯整数的 token 数量
function parseTokenAmount(raw) {
  if (raw === undefined || raw === null || raw === "") {
    throw new Error("max-tokens value is required");
  }
  const text = String(raw).trim().toLowerCase().replace(/_/g, "");
  const match = text.match(/^(\d+(?:\.\d+)?)([kmb])?$/);
  if (!match) {
    throw new Error(`Invalid max-tokens value '${raw}'. Expected integer or k/m/b suffix (e.g. 200m, 500k, 50000).`);
  }
  const base = Number(match[1]);
  const suffix = match[2] || "";
  const mult = suffix === "k" ? 1e3 : suffix === "m" ? 1e6 : suffix === "b" ? 1e9 : 1;
  const value = Math.round(base * mult);
  if (!Number.isSafeInteger(value) || value < MIN_MAX_TOKENS || value > MAX_MAX_TOKENS) {
    throw new Error(`max-tokens must be an integer between ${MIN_MAX_TOKENS} and ${MAX_MAX_TOKENS} (got ${raw}).`);
  }
  return value;
}

function parseProviderAndModel(modelSpec) {
  const clean = String(modelSpec || "").trim();
  if (!clean || /[\u0000-\u001f\u007f]/.test(clean)) {
    throw new Error("Invalid --model value");
  }
  const slash = clean.indexOf("/");
  if (slash <= 0 || slash === clean.length - 1) {
    throw new Error(`Model must be in '<provider>/<model-id>' format (got '${modelSpec}')`);
  }
  return {
    provider: clean.slice(0, slash).trim(),
    modelId: clean.slice(slash + 1).trim(),
    fullModel: clean
  };
}

function stripAnsi(text) {
  return String(text || "").replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "");
}

function resolveRealpathOrAncestor(targetPath) {
  const resolved = path.resolve(targetPath);
  const parts = [];
  let cursor = resolved;
  while (true) {
    if (fs.existsSync(cursor)) {
      let real = cursor;
      try {
        real = fs.realpathSync(cursor);
      } catch (_err) {}
      return parts.length > 0 ? path.join(real, ...parts.reverse()) : real;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) return resolved;
    parts.push(path.basename(cursor));
    cursor = parent;
  }
}

function isPathInside(parentPath, childPath) {
  const rel = path.relative(parentPath, childPath);
  if (!rel) return true;
  return !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * 严格隔离前检（AGENTS.md）：
 * 1. targetPath 必须在 dataHome 之内；
 * 2. targetPath 绝对不可位于仓库 rootDir 之内（含符号链接穿透检查）。
 */
function assertIsolatedPath(targetPath, dataHome, rootDir = ROOT_DIR) {
  const realTarget = resolveRealpathOrAncestor(targetPath);
  const realDataHome = resolveRealpathOrAncestor(dataHome);
  const realRoot = resolveRealpathOrAncestor(rootDir);

  if (!isPathInside(realDataHome, realTarget)) {
    throw new Error(`Isolation preflight failed: ${realTarget} is outside data home (${realDataHome})`);
  }
  if (isPathInside(realRoot, realTarget)) {
    throw new Error(`Isolation preflight failed: ${realTarget} is inside repository root (${realRoot})`);
  }
  return { realTarget, realDataHome, realRoot };
}

/**
 * 解析本机 pi 的可直接 spawn 入口（Windows 下直接解析 .cmd 指向的 cli.js 以 process.execPath 启动，避免 shell: true）。
 */
function resolvePiInvocation(piBin) {
  const resolveCandidate = (candidate) => {
    if (!candidate) return null;
    const trimmed = String(candidate).trim();
    if (!trimmed) return null;

    const lower = trimmed.toLowerCase();
    if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) {
      const resolvedJs = path.resolve(trimmed);
      if (fs.existsSync(resolvedJs)) {
        return { command: process.execPath, prefixArgs: [resolvedJs], resolvedEntry: resolvedJs };
      }
      return null;
    }

    if (lower.endsWith(".cmd") || lower.endsWith(".bat")) {
      if (!fs.existsSync(trimmed)) return null;
      try {
        const content = fs.readFileSync(trimmed, "utf8");
        const match = content.match(/"%dp0%[\\/]([^"]+\.(?:js|mjs|cjs))"/i);
        if (match) {
          const jsPath = path.resolve(path.dirname(trimmed), match[1]);
          if (fs.existsSync(jsPath)) {
            return { command: process.execPath, prefixArgs: [jsPath], resolvedEntry: jsPath };
          }
        }
      } catch (_err) {}
      return null;
    }

    if (fs.existsSync(trimmed)) {
      let real = trimmed;
      try {
        real = fs.realpathSync(trimmed);
      } catch (_err) {}
      const realLower = real.toLowerCase();
      if (realLower.endsWith(".js") || realLower.endsWith(".mjs") || realLower.endsWith(".cjs")) {
        return { command: process.execPath, prefixArgs: [real], resolvedEntry: real };
      }
      try {
        const head = fs.readFileSync(real, "utf8").slice(0, 128);
        if (/^#!.*\bnode\b/.test(head)) {
          return { command: process.execPath, prefixArgs: [real], resolvedEntry: real };
        }
      } catch (_err) {}
      return { command: real, prefixArgs: [], resolvedEntry: real };
    }

    return null;
  };

  const explicit = piBin || process.env.MAZEBENCH_PI_BIN;
  if (explicit) {
    const direct = resolveCandidate(explicit);
    if (direct) return direct;
    // 允许测试或调用方传入 PATH 上的二进制名
    if (!explicit.includes(path.sep) && !explicit.includes("/")) {
      return { command: explicit, prefixArgs: [], resolvedEntry: explicit };
    }
    return null;
  }

  // 从 PATH 查找 pi
  const pathDirs = String(process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const names = process.platform === "win32" ? ["pi.cmd", "pi.exe", "pi"] : ["pi"];
  for (const dir of pathDirs) {
    for (const name of names) {
      const hit = resolveCandidate(path.join(dir, name));
      if (hit) return hit;
    }
  }

  // 常见全局 npm 安装路径兜底
  const nodeDir = path.dirname(process.execPath);
  const fallbackJsPaths = [
    path.join(nodeDir, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js"),
    path.join(nodeDir, "..", "lib", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js"),
    process.env.APPDATA
      ? path.join(process.env.APPDATA, "npm", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js")
      : null,
    "/usr/local/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"
  ].filter(Boolean);

  for (const jsPath of fallbackJsPaths) {
    const hit = resolveCandidate(jsPath);
    if (hit) return hit;
  }

  return null;
}

function execFileNoShell(command, args, { timeoutMs = 15000, env = process.env } = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      {
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
        env
      },
      (err, stdout, stderr) => {
        if (err) {
          err.stdout = stdout;
          err.stderr = stderr;
          reject(err);
        } else {
          resolve({ stdout: String(stdout || ""), stderr: String(stderr || "") });
        }
      }
    );
  });
}

function parseListModelsOutput(stdout, { piAiDataDir } = {}) {
  const lines = stripAnsi(stdout).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const models = [];
  for (const line of lines) {
    // 跳过表头与分隔线
    if (/^provider\s+model\b/i.test(line)) continue;
    if (/^[-=─]+/.test(line)) continue;
    const cols = line.split(/\s+/);
    if (cols.length < 6) continue;
    const [provider, modelId, context, maxOut, thinkingStr, imagesStr] = cols;
    if (!provider || !modelId) continue;
    const pricing = resolveModelPricing({ provider, modelId, piAiDataDir });
    models.push({
      id: `${provider}/${modelId}`,
      provider,
      model_id: modelId,
      context,
      max_out: maxOut,
      thinking: String(thinkingStr || "").toLowerCase() === "yes",
      images: String(imagesStr || "").toLowerCase() === "yes",
      api_pricing: pricing.api_pricing,
      pricing_source: pricing.pricing_source
    });
  }
  return models;
}

/**
 * 查询本机 pi 版本及可用登录模型（不抛 500，无 pi 或无可用模型时返回 available: false）。
 */
async function listPiModels({ piBin, piAiDataDir, timeoutMs = 15000 } = {}) {
  const invocation = resolvePiInvocation(piBin);
  if (!invocation) {
    return {
      available: false,
      pi_version: null,
      error: "Pi CLI (@earendil-works/pi-coding-agent) not found on PATH",
      models: []
    };
  }

  let piVersion = null;
  try {
    const verRes = await execFileNoShell(invocation.command, [...invocation.prefixArgs, "--version"], { timeoutMs });
    piVersion = stripAnsi(verRes.stdout).trim().split(/\r?\n/)[0] || null;
  } catch (err) {
    return {
      available: false,
      pi_version: null,
      error: `Failed to execute pi --version: ${err.message}`,
      models: []
    };
  }

  try {
    const listRes = await execFileNoShell(invocation.command, [...invocation.prefixArgs, "--list-models"], { timeoutMs });
    const models = parseListModelsOutput(listRes.stdout, { piAiDataDir });
    if (models.length === 0) {
      return {
        available: false,
        pi_version: piVersion,
        error: "No authenticated Pi models available",
        models: []
      };
    }
    return {
      available: true,
      pi_version: piVersion,
      models
    };
  } catch (err) {
    return {
      available: false,
      pi_version: piVersion,
      error: `Failed to list Pi models: ${err.message}`,
      models: []
    };
  }
}

/**
 * 创建严格隔离的运行工作区与同级 agent-dir：
 * - workspace/：空目录，作为 pi cwd
 * - agent-dir/：与 workspace 同级且在其外部，含 mcp.json / settings.json / 裁剪 auth.json / 可选 models.json / 复制的 guard 扩展
 */
function prepareIsolatedEnvironment({
  runnerId,
  dataHome,
  rootDir = ROOT_DIR,
  serverUrl,
  provider,
  sourcePiAgentDir
}) {
  const runnerRoot = path.join(dataHome, "external-runs", "_pi-runners", runnerId);
  const workspaceDir = path.join(runnerRoot, "workspace");
  const agentDir = path.join(runnerRoot, "agent-dir");
  const extPrivateDir = path.join(agentDir, "extensions-private");

  assertIsolatedPath(runnerRoot, dataHome, rootDir);
  assertIsolatedPath(workspaceDir, dataHome, rootDir);
  assertIsolatedPath(agentDir, dataHome, rootDir);

  if (isPathInside(resolveRealpathOrAncestor(workspaceDir), resolveRealpathOrAncestor(agentDir))) {
    throw new Error("Isolation preflight failed: agent-dir must be outside workspace");
  }

  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(extPrivateDir, { recursive: true, mode: 0o700 });

  // 验证 workspace 严格为空目录
  const existingWorkspaceEntries = fs.readdirSync(workspaceDir);
  if (existingWorkspaceEntries.length > 0) {
    throw new Error(`Isolation preflight failed: workspace is not empty (${workspaceDir})`);
  }

  const mcpScriptPath = path.join(rootDir, "scripts", "maze-external-mcp.js");
  if (!fs.existsSync(mcpScriptPath)) {
    throw new Error(`MazeBench MCP script not found: ${mcpScriptPath}`);
  }
  const guardSourcePath = path.join(rootDir, "scripts", "maze-pi-guard-extension.mjs");
  if (!fs.existsSync(guardSourcePath)) {
    throw new Error(`MazeBench Pi guard extension not found: ${guardSourcePath}`);
  }

  // 复制 guard 扩展进隔离目录，避免通过 CLI 参数暴露仓库路径
  const copiedGuardPath = path.join(extPrivateDir, "maze-pi-guard-extension.mjs");
  fs.copyFileSync(guardSourcePath, copiedGuardPath);

  // 仅配置批准的 mazebench MCP server，显式关闭 codemode 并直连 15 工具
  const mcpConfig = {
    autoEnableCodemode: false,
    mcpServers: {
      mazebench: {
        command: process.execPath,
        args: [mcpScriptPath],
        exposure: "direct",
        env: {
          MAZEBENCH_DATA_HOME: dataHome,
          MAZEBENCH_SERVER_URL: serverUrl
        }
      }
    }
  };
  fs.writeFileSync(path.join(agentDir, "mcp.json"), `${JSON.stringify(mcpConfig, null, 2)}\n`, "utf8");

  // 关闭默认工具与 cacheWarming
  const settingsConfig = {
    quietStartup: true,
    defaultTools: [],
    cacheWarming: "off"
  };
  fs.writeFileSync(path.join(agentDir, "settings.json"), `${JSON.stringify(settingsConfig, null, 2)}\n`, "utf8");

  // 仅裁剪复制当前目标 provider 的 auth.json 凭据条目
  const resolvedSourceAgentDir = sourcePiAgentDir
    || process.env.PI_CODING_AGENT_DIR
    || path.join(os.homedir(), ".pi", "agent");
  const sourceAuthPath = path.join(resolvedSourceAgentDir, "auth.json");
  if (fs.existsSync(sourceAuthPath)) {
    try {
      const rawAuth = JSON.parse(fs.readFileSync(sourceAuthPath, "utf8"));
      if (rawAuth && typeof rawAuth === "object" && !Array.isArray(rawAuth)) {
        const trimmedAuth = {};
        if (provider && Object.prototype.hasOwnProperty.call(rawAuth, provider)) {
          trimmedAuth[provider] = rawAuth[provider];
        }
        fs.writeFileSync(
          path.join(agentDir, "auth.json"),
          `${JSON.stringify(trimmedAuth, null, 2)}\n`,
          { encoding: "utf8", mode: 0o600 }
        );
      }
    } catch (_err) {}
  }

  // 如存在自定义 models.json，仅裁剪目标 provider 定义（无 providers 映射则直接忽略无关 provider）
  const sourceModelsPath = path.join(resolvedSourceAgentDir, "models.json");
  if (fs.existsSync(sourceModelsPath)) {
    try {
      const rawModels = JSON.parse(fs.readFileSync(sourceModelsPath, "utf8"));
      if (rawModels && typeof rawModels === "object") {
        if (rawModels.providers && typeof rawModels.providers === "object") {
          if (provider && Object.prototype.hasOwnProperty.call(rawModels.providers, provider)) {
            const trimmedModels = {
              ...(rawModels.$schema ? { $schema: rawModels.$schema } : {}),
              providers: { [provider]: rawModels.providers[provider] }
            };
            fs.writeFileSync(
              path.join(agentDir, "models.json"),
              `${JSON.stringify(trimmedModels, null, 2)}\n`,
              { encoding: "utf8", mode: 0o600 }
            );
          }
        } else {
          fs.copyFileSync(sourceModelsPath, path.join(agentDir, "models.json"));
        }
      }
    } catch (_err) {}
  }

  return {
    runnerRoot,
    workspaceDir,
    agentDir,
    copiedGuardPath
  };
}

function cleanupIsolatedEnvironment(paths) {
  if (!paths) return;
  // 优先强制删除含临时 auth.json 的 agent-dir
  if (paths.agentDir && fs.existsSync(paths.agentDir)) {
    try {
      fs.rmSync(paths.agentDir, { recursive: true, force: true });
    } catch (_err) {}
  }
  if (paths.runnerRoot && fs.existsSync(paths.runnerRoot)) {
    try {
      fs.rmSync(paths.runnerRoot, { recursive: true, force: true });
    } catch (_err) {}
  }
}

// 清洗 pi 子进程环境变量，杜绝仓库或数据目录路径泄露
function buildSanitizedPiEnv({ maxTokens = 0, initialTokensUsed = 0, isResume = false } = {}) {
  const env = { ...process.env };
  const strippedKeys = [
    "PWD",
    "INIT_CWD",
    "MAZEBENCH_REPO_ROOT",
    "MAZEBENCH_DATA_HOME",
    "MAZEBENCH_HOME",
    "MAZEBENCH_STATE_FILE",
    "MAZEBENCH_LOCAL_MCP_TOKEN",
    "PI_CODING_AGENT_DIR"
  ];
  for (const key of strippedKeys) {
    delete env[key];
  }
  env.PI_OFFLINE = "1";
  if (Number.isSafeInteger(maxTokens) && maxTokens > 0) {
    env.MAZEBENCH_PI_MAX_TOKENS = String(maxTokens);
  } else {
    delete env.MAZEBENCH_PI_MAX_TOKENS;
  }
  env.MAZEBENCH_PI_INITIAL_TOKENS_USED = String(Math.max(0, Math.floor(Number(initialTokensUsed || 0))));
  env.MAZEBENCH_PI_IS_RESUME = isResume ? "1" : "0";
  return env;
}

function buildCleanSystemPrompt({ modelName, resumeRunId, maxTokens }) {
  const budgetNote = maxTokens > 0
    ? `This run has a strict token budget of ${maxTokens} total tokens (including input, cache, output, and reasoning). Play efficiently and stop immediately if the server reports ended=true or the budget is reached.`
    : "Follow the server-enforced run budget reported when the session starts.";

  if (resumeRunId) {
    return [
      "You are an autonomous game-playing agent competing in MazeBench through MCP tools.",
      "You only have access to the approved mcp__mazebench__* game tools. Do not attempt to invoke any shell, filesystem, or non-game tools.",
      `First, call mcp__mazebench__resume with {"run_id": ${JSON.stringify(resumeRunId)}}.`,
      "If mcp__mazebench__resume returns status \"pending_approval\", stop immediately and reply briefly that you are waiting for approval; do NOT call any other tools until you receive confirmation that approval was granted.",
      "Once the session is attached, follow the returned run_instructions and keep taking legal game actions until ended=true, the maze is won, or no legal recovery remains.",
      budgetNote
    ].join("\n\n");
  }

  return [
    "You are an autonomous game-playing agent competing in MazeBench through MCP tools.",
    "You only have access to the approved mcp__mazebench__* game tools. Do not attempt to invoke any shell, filesystem, or non-game tools.",
    `First, call mcp__mazebench__start with {"model_name": ${JSON.stringify(modelName)}} to claim the armed session.`,
    "After start succeeds, read run_instructions and the returned game observation carefully, then continue taking legal game actions until the server reports ended=true, the maze is won, or no legal recovery remains. Do not stop to ask the user for ordinary movement decisions.",
    budgetNote
  ].join("\n\n");
}

function buildInitialPrompt({ modelName, resumeRunId }) {
  if (resumeRunId) {
    return `Resume MazeBench run "${resumeRunId}" now by calling mcp__mazebench__resume with {"run_id": "${resumeRunId}"}. If it returns status "pending_approval", stop immediately without calling other tools and wait for approval.`;
  }
  return `Claim the armed MazeBench run now by calling mcp__mazebench__start with {"model_name": ${JSON.stringify(modelName)}}, then read the returned instructions and play continuously until ended=true.`;
}

function httpJsonRequest(baseUrl, method, urlPath, body = null, headers = {}, timeoutMs = 20000) {
  const url = new URL(urlPath, baseUrl);
  const client = url.protocol === "https:" ? https : http;
  const serialized = body !== null && body !== undefined ? JSON.stringify(body) : null;
  const reqHeaders = {
    ...(serialized !== null ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(serialized, "utf8") } : {}),
    ...headers
  };

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(value);
    };

    const req = client.request(
      {
        method,
        hostname: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        headers: reqHeaders
      },
      (res) => {
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          raw += chunk;
        });
        res.on("error", (err) => finish(err));
        res.on("end", () => {
          let parsed = null;
          try {
            parsed = raw ? JSON.parse(raw) : null;
          } catch (_err) {
            finish(Object.assign(new Error(`Invalid JSON response from ${urlPath} (HTTP ${res.statusCode})`), {
              statusCode: res.statusCode
            }));
            return;
          }
          if (res.statusCode >= 200 && res.statusCode < 300) {
            finish(null, parsed);
          } else {
            finish(Object.assign(new Error(parsed?.error || parsed?.message || `HTTP ${res.statusCode}`), {
              statusCode: res.statusCode,
              data: parsed
            }));
          }
        });
      }
    );

    const timer = setTimeout(() => {
      req.destroy();
      finish(Object.assign(new Error(`HTTP ${method} ${urlPath} timed out after ${timeoutMs}ms`), { code: "ETIMEDOUT" }));
    }, timeoutMs);

    req.on("error", (err) => finish(err));
    if (serialized !== null) req.write(serialized);
    req.end();
  });
}

function readServerJson(dataHome) {
  const filePath = path.join(dataHome, "server.json");
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (_err) {
    return null;
  }
}

async function sleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 独立 Runner 认证：通过 server.json 的 runner_bootstrap_nonce 换取 runner_token（遇 403 轮转退避重试）。
 */
async function authenticateRunnerSession({ dataHome, serverUrl, runnerId, runnerToken }) {
  let resolvedUrl = serverUrl || null;
  let serverJson = readServerJson(dataHome);
  if (!resolvedUrl && serverJson?.url) {
    resolvedUrl = serverJson.url;
  }

  if (runnerToken) {
    if (!resolvedUrl) throw new Error("serverUrl is required when runnerToken is provided without server.json");
    return {
      serverUrl: resolvedUrl,
      runnerToken,
      runnerId,
      instanceId: serverJson?.instance_id || null
    };
  }

  if (!serverJson) {
    for (let i = 0; i < 3; i += 1) {
      await sleep(150);
      serverJson = readServerJson(dataHome);
      if (serverJson) break;
    }
  }
  if (!resolvedUrl && serverJson?.url) {
    resolvedUrl = serverJson.url;
  }
  if (!resolvedUrl) {
    throw new Error(`MazeBench server is not running (missing ${path.join(dataHome, "server.json")}). Start it with 'mazebench launch' or pass --server-url.`);
  }

  for (let retry = 0; retry < 12; retry += 1) {
    serverJson = readServerJson(dataHome);
    const nonce = serverJson?.runner_bootstrap_nonce;
    if (!nonce) {
      await sleep(50 + retry * 20);
      continue;
    }
    try {
      const res = await httpJsonRequest(resolvedUrl, "POST", "/api/external-play/runner/session", {
        runner_bootstrap_nonce: nonce,
        runner_id: runnerId
      });
      return {
        serverUrl: resolvedUrl,
        runnerToken: res.runner_token,
        runnerId: res.runner_id || runnerId,
        instanceId: res.instance_id || serverJson.instance_id || null
      };
    } catch (err) {
      if (err.statusCode === 403) {
        await sleep(25 + Math.floor(Math.random() * 50) + retry * 20);
        continue;
      }
      throw err;
    }
  }

  throw new Error("Failed to authenticate Pi runner session with MazeBench server (runner_bootstrap_nonce rejected or missing).");
}

function parseToolResultText(result) {
  const content = result?.content;
  if (!Array.isArray(content)) return null;
  for (const item of content) {
    if (item?.type === "text" && typeof item.text === "string") {
      try {
        return JSON.parse(item.text);
      } catch (_err) {
        return null;
      }
    }
  }
  return null;
}

function buildTokenBudgetFromRun(run) {
  if (!run) return null;
  const maxTokens = Number.isSafeInteger(run.maxTokens) ? run.maxTokens : (run.manifest?.max_tokens ?? null);
  const used = Number(run.tokenUsage?.total_tokens ?? 0);
  const ended = TERMINAL_OUTCOMES.has(run.status) || run.status === "finalizing";
  return {
    run_id: run.runId,
    status: run.status,
    ended,
    outcome: run.outcome || run.targetOutcome || null,
    max_tokens: maxTokens,
    tokens_used: used,
    tokens_remaining: maxTokens ? Math.max(0, maxTokens - used) : null,
    token_budget_exhausted: Boolean(run.tokenBudgetExhausted || (maxTokens && used >= maxTokens)),
    token_usage: run.tokenUsage || null
  };
}

/**
 * 启动一次隔离的 Pi RPC 游玩会话，立即返回可控句柄（含 stop / stopSync / promise）。
 */
function startPiSession(options = {}) {
  const runnerId = options.runnerId || `pi-${crypto.randomUUID().slice(0, 12)}`;
  const rootDir = options.rootDir || ROOT_DIR;
  const dataHome = resolveDataHome(options.dataHome || options.externalPlay?.dataHome);
  const parsedModel = parseProviderAndModel(options.model);
  const thinking = options.thinking ? String(options.thinking).trim().toLowerCase() : null;
  if (thinking && !VALID_THINKING_LEVELS.has(thinking)) {
    throw new Error(`Invalid thinking level '${options.thinking}'. Supported: ${Array.from(VALID_THINKING_LEVELS).join(", ")}`);
  }
  const modelName = String(options.modelName || parsedModel.fullModel).trim();
  const resumeRunId = options.resumeRunId ? String(options.resumeRunId).trim() : null;
  const createRunFlag = Boolean(options.create);
  if (createRunFlag && resumeRunId) {
    throw new Error("--create and --resume are mutually exclusive");
  }

  let pricingOverride = null;
  if (options.pricingOverride) {
    pricingOverride = normalizePricingOverride(options.pricingOverride, {
      provider: parsedModel.provider,
      modelId: parsedModel.modelId
    });
    if (!pricingOverride) {
      throw new Error("Invalid pricing override: input and output must be non-negative finite numbers");
    }
  }

  const onStatus = typeof options.onStatus === "function" ? options.onStatus : () => {};
  const onLog = typeof options.onLog === "function" ? options.onLog : () => {};
  const onRunBound = typeof options.onRunBound === "function" ? options.onRunBound : () => {};
  const resumePollIntervalMs = Math.max(50, Number(options.resumePollIntervalMs || 2000));
  const stopTimeoutMs = Math.max(200, Number(options.stopTimeoutMs || 4000));
  const maxConsecutiveIdleNudges = Number.isInteger(options.maxConsecutiveIdleNudges) && options.maxConsecutiveIdleNudges >= 0
    ? options.maxConsecutiveIdleNudges
    : DEFAULT_MAX_CONSECUTIVE_IDLE_NUDGES;
  const maxTotalIdleNudges = Number.isInteger(options.maxTotalIdleNudges) && options.maxTotalIdleNudges >= 0
    ? options.maxTotalIdleNudges
    : DEFAULT_MAX_TOTAL_IDLE_NUDGES;

  let child = null;
  let isolatedPaths = null;
  let stopped = false;
  let resumePollTimer = null;
  let cleanupDone = false;

  const log = (msg) => {
    onLog(msg);
    if (options.verbose !== false && !options.quiet) {
      process.stderr.write(`[maze-pi-runner:${runnerId}] ${msg}\n`);
    }
  };

  const cleanupNow = () => {
    if (resumePollTimer) {
      clearTimeout(resumePollTimer);
      resumePollTimer = null;
    }
    if (!isolatedPaths || cleanupDone) {
      return;
    }
    cleanupIsolatedEnvironment(isolatedPaths);
    const agentStillExists = Boolean(isolatedPaths.agentDir && fs.existsSync(isolatedPaths.agentDir));
    const rootStillExists = Boolean(isolatedPaths.runnerRoot && fs.existsSync(isolatedPaths.runnerRoot));
    if (!agentStillExists && !rootStillExists) {
      cleanupDone = true;
    }
  };

  const stopSync = () => {
    stopped = true;
    if (resumePollTimer) {
      clearTimeout(resumePollTimer);
      resumePollTimer = null;
    }
    if (child && child.exitCode === null && !child.killed) {
      try { child.stdin?.end?.(); } catch (_err) {}
      try { child.kill("SIGTERM"); } catch (_err) {}
      try { child.kill("SIGKILL"); } catch (_err) {}
    }
    cleanupNow();
  };

  const stop = async () => {
    stopped = true;
    if (resumePollTimer) {
      clearTimeout(resumePollTimer);
      resumePollTimer = null;
    }
    if (child && child.exitCode === null) {
      try {
        if (child.stdin && !child.stdin.destroyed && child.stdin.writable) {
          child.stdin.write(`${JSON.stringify({ id: "abort-stop", type: "abort" })}\n`);
          child.stdin.end();
        }
      } catch (_err) {}

      await new Promise((resolve) => {
        if (!child || child.exitCode !== null) {
          resolve();
          return;
        }
        let finished = false;
        const done = () => {
          if (finished) return;
          finished = true;
          clearTimeout(graceTimer);
          clearTimeout(killTimer);
          resolve();
        };
        child.once("exit", done);
        const graceTimer = setTimeout(() => {
          if (child && child.exitCode === null) {
            try { child.kill("SIGTERM"); } catch (_err) {}
          }
        }, Math.min(1200, Math.floor(stopTimeoutMs / 2)));
        const killTimer = setTimeout(() => {
          if (child && child.exitCode === null) {
            try { child.kill("SIGKILL"); } catch (_err) {}
          }
          done();
        }, stopTimeoutMs);
        graceTimer.unref?.();
        killTimer.unref?.();
      });
    }
    cleanupNow();
  };

  const promise = (async () => {
    const externalPlay = options.externalPlay || null;
    const useInProcessApi = Boolean(externalPlay && typeof externalPlay.recordTokenUsage === "function");

    let serverUrl = options.serverUrl || null;
    let runnerToken = options.runnerToken || null;
    let effectiveRunnerId = runnerId;

    if (!useInProcessApi) {
      const auth = await authenticateRunnerSession({
        dataHome,
        serverUrl,
        runnerId,
        runnerToken
      });
      serverUrl = auth.serverUrl;
      runnerToken = auth.runnerToken;
      effectiveRunnerId = auth.runnerId;
    } else if (!serverUrl) {
      const host = externalPlay.serverHost === "0.0.0.0" || externalPlay.serverHost === "::"
        ? "localhost"
        : (externalPlay.serverHost || "127.0.0.1");
      serverUrl = `http://${host}:${externalPlay.serverPort || 3000}`;
    }

    const authedRequest = async (method, urlPath, body = null) => {
      try {
        return await httpJsonRequest(serverUrl, method, urlPath, body, {
          Authorization: `Bearer ${runnerToken}`
        });
      } catch (err) {
        if (err.statusCode === 401 && !options.runnerToken) {
          const refreshed = await authenticateRunnerSession({ dataHome, serverUrl, runnerId: effectiveRunnerId });
          runnerToken = refreshed.runnerToken;
          return await httpJsonRequest(serverUrl, method, urlPath, body, {
            Authorization: `Bearer ${runnerToken}`
          });
        }
        throw err;
      }
    };

    const fetchTokenBudget = async (targetRunId) => {
      if (useInProcessApi) {
        const run = externalPlay.getRun(targetRunId);
        if (!run) throw Object.assign(new Error(`Run not found: ${targetRunId}`), { statusCode: 404 });
        return buildTokenBudgetFromRun(run);
      }
      return await authedRequest("GET", `/api/external-play/runs/${encodeURIComponent(targetRunId)}/token-budget`);
    };

    const postTokenUsage = async (targetRunId, payload) => {
      if (useInProcessApi) {
        return await externalPlay.recordTokenUsage(targetRunId, payload, { runnerId: effectiveRunnerId });
      }
      return await authedRequest("POST", `/api/external-play/runs/${encodeURIComponent(targetRunId)}/token-usage`, payload);
    };

    const getResumeRequestStatus = async (requestId) => {
      if (useInProcessApi && typeof externalPlay.getResumeRequestStatusForRunner === "function") {
        try {
          return externalPlay.getResumeRequestStatusForRunner(requestId);
        } catch (err) {
          if (err?.status === 404) return null;
          throw err;
        }
      }
      try {
        return await authedRequest("GET", `/api/external-play/runner/resume-requests/${encodeURIComponent(requestId)}`);
      } catch (err) {
        if (err?.statusCode === 404) return null;
        throw err;
      }
    };

    // 确定初始 max_tokens / initialTokensUsed 与建局或校验已有 armed 局
    const explicitMaxTokens = options.maxTokens !== undefined && options.maxTokens !== null
      ? Number(options.maxTokens)
      : null;
    let maxTokens = explicitMaxTokens || 0;
    let initialTokensUsed = 0;

    if (stopped) {
      return {
        runner_id: effectiveRunnerId,
        run_id: resumeRunId || null,
        status: "stopped",
        ended: false,
        outcome: null,
        tokens_used: initialTokensUsed,
        zero_usage_warning: false
      };
    }

    if (createRunFlag) {
      const targetBudget = explicitMaxTokens || DEFAULT_MAX_TOKENS;
      maxTokens = targetBudget;
      if (useInProcessApi) {
        const created = await externalPlay.createRun({ maxTokens: targetBudget });
        log(`Created armed run ${created.runId} (max_tokens=${targetBudget})`);
      } else {
        const created = await httpJsonRequest(serverUrl, "POST", "/api/external-play/runs", {
          max_tokens: targetBudget
        });
        log(`Created armed run ${created.run_id} (max_tokens=${targetBudget})`);
      }
    } else if (resumeRunId) {
      const budget = await fetchTokenBudget(resumeRunId);
      if (budget.ended) {
        log(`Run ${resumeRunId} already ended (${budget.outcome || budget.status}); skipping launch.`);
        return {
          runner_id: effectiveRunnerId,
          run_id: resumeRunId,
          status: "completed",
          ended: true,
          outcome: budget.outcome || budget.status,
          tokens_used: budget.tokens_used || 0,
          zero_usage_warning: false
        };
      }
      if (explicitMaxTokens !== null && budget.max_tokens !== explicitMaxTokens) {
        throw new Error(
          `--max-tokens (${explicitMaxTokens}) conflicts with existing run ${resumeRunId} (server max_tokens=${budget.max_tokens ?? "none"})`
        );
      }
      maxTokens = Number.isSafeInteger(budget.max_tokens) ? budget.max_tokens : 0;
      initialTokensUsed = Number(budget.tokens_used || 0);
      log(`Synced resume run ${resumeRunId} budget: used=${initialTokensUsed}, max_tokens=${maxTokens || "none"}`);
    } else if (!useInProcessApi) {
      // 附加已有 armed 局：若显式传入 --max-tokens 且与服务端武装局不一致则直接报错退出
      const runsRes = await httpJsonRequest(serverUrl, "GET", "/api/external-play/runs");
      const activeRunId = runsRes?.active_run_id || null;
      const runsList = Array.isArray(runsRes?.runs) ? runsRes.runs : [];
      const activeRun = activeRunId ? runsList.find((r) => r.run_id === activeRunId) : null;
      if (activeRun) {
        const serverMaxTokens = activeRun.max_tokens ?? activeRun.manifest?.max_tokens ?? null;
        if (explicitMaxTokens !== null && serverMaxTokens !== explicitMaxTokens) {
          throw new Error(
            `--max-tokens (${explicitMaxTokens}) does not match armed run ${activeRun.run_id} (server max_tokens=${serverMaxTokens ?? "none"}). Use --create to start a new token-limited run.`
          );
        }
        if (explicitMaxTokens === null && Number.isSafeInteger(serverMaxTokens) && serverMaxTokens > 0) {
          maxTokens = serverMaxTokens;
        }
      } else if (explicitMaxTokens !== null) {
        throw new Error("No armed run available on server. Pass --create to create a new token-limited run.");
      }
    }

    const invocation = resolvePiInvocation(options.piBin);
    if (!invocation) {
      throw new Error("Pi CLI (@earendil-works/pi-coding-agent) not found. Install it globally or set MAZEBENCH_PI_BIN.");
    }

    if (stopped) {
      return {
        runner_id: effectiveRunnerId,
        run_id: resumeRunId || null,
        status: "stopped",
        ended: false,
        outcome: null,
        tokens_used: initialTokensUsed,
        zero_usage_warning: false
      };
    }

    // 执行绝对隔离目录准备
    isolatedPaths = prepareIsolatedEnvironment({
      runnerId: effectiveRunnerId,
      dataHome,
      rootDir,
      serverUrl,
      provider: parsedModel.provider,
      sourcePiAgentDir: options.sourcePiAgentDir
    });

    const systemPrompt = buildCleanSystemPrompt({ modelName, resumeRunId, maxTokens });
    const piArgs = [
      ...invocation.prefixArgs,
      "--mode", "rpc",
      "--agent-dir", isolatedPaths.agentDir,
      "--no-session",
      "--offline",
      "--no-builtin-tools",
      "--no-extensions",
      "-e", "builtin:mcp",
      "-e", isolatedPaths.copiedGuardPath,
      "--no-skills",
      "--no-prompt-templates",
      "--no-context-files",
      "--no-approve",
      "--tools", "mcp__mazebench__*",
      "--model", parsedModel.fullModel,
      ...(thinking ? ["--thinking", thinking] : []),
      "--system-prompt", systemPrompt
    ];

    const childEnv = buildSanitizedPiEnv({
      maxTokens,
      initialTokensUsed,
      isResume: Boolean(resumeRunId)
    });

    if (stopped) {
      cleanupNow();
      return {
        runner_id: effectiveRunnerId,
        run_id: resumeRunId || null,
        status: "stopped",
        ended: false,
        outcome: null,
        tokens_used: initialTokensUsed,
        zero_usage_warning: false
      };
    }

    child = spawn(invocation.command, piArgs, {
      cwd: isolatedPaths.workspaceDir,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true
    });

    onStatus("running", { pid: child.pid });
    log(`Spawned isolated pi (pid=${child.pid}, model=${parsedModel.fullModel})`);

    let boundRunId = null;
    let usedTokens = initialTokensUsed;
    let opSeq = 0;
    let runEnded = false;
    let lastOutcome = null;
    let zeroUsageTurns = 0;
    let consecutiveZeroUsageTurns = 0;
    let zeroUsageWarning = false;
    let pendingResumeApproval = null;
    let budgetExhaustedSeen = false;
    let lastAssistantStopReason = null;
    let consecutiveIdleNudges = 0;
    let totalIdleNudges = 0;
    let idleNudgeCheckInFlight = false;
    const pendingTurnReports = [];
    let reportQueue = Promise.resolve();
    let shuttingDownChild = false;

    const sendRpcCommand = (cmd) => {
      if (!child || child.exitCode !== null || !child.stdin || child.stdin.destroyed || !child.stdin.writable) {
        return false;
      }
      try {
        child.stdin.write(`${JSON.stringify(cmd)}\n`);
        return true;
      } catch (_err) {
        return false;
      }
    };

    const initiateOrderlyClose = (reason) => {
      if (shuttingDownChild) return;
      shuttingDownChild = true;
      if (reason) log(`Closing pi RPC session (${reason})`);
      reportQueue.finally(() => {
        if (child && child.exitCode === null) {
          try { child.stdin?.end?.(); } catch (_err) {}
        }
      });
    };

    const enqueueReport = (targetRunId, payload) => {
      reportQueue = reportQueue
        .then(async () => {
          const res = await postTokenUsage(targetRunId, payload);
          if (res?.ended) {
            runEnded = true;
            lastOutcome = res.outcome || lastOutcome;
            initiateOrderlyClose(`server_ended:${lastOutcome || "ended"}`);
          }
          return res;
        })
        .catch((err) => {
          log(`Token usage report failed for ${targetRunId}: ${err.message}`);
        });
      return reportQueue;
    };

    const flushPendingReports = (targetRunId) => {
      while (pendingTurnReports.length > 0) {
        const queued = pendingTurnReports.shift();
        // 如在 start 返回后才得知 maxTokens，补齐 budget_exhausted 标志
        if (maxTokens > 0 && queued._cumulativeAfter >= maxTokens && !queued.payload.budget_exhausted) {
          queued.payload.budget_exhausted = true;
          queued.payload.exhausted_reason = queued.payload.exhausted_reason || "token_limit_reached";
        }
        enqueueReport(targetRunId, queued.payload);
      }
    };

    const scheduleResumeApprovalPoll = (approvalInfo) => {
      const poll = async () => {
        if (stopped || runEnded || !pendingResumeApproval || pendingResumeApproval.requestId !== approvalInfo.requestId) {
          return;
        }
        try {
          const match = await getResumeRequestStatus(approvalInfo.requestId);
          if (!match) {
            log(`Resume request ${approvalInfo.requestId} no longer exists; stopping.`);
            pendingResumeApproval = null;
            initiateOrderlyClose("resume_request_missing");
            return;
          }
          if (match.status === "approved") {
            log(`Resume request ${approvalInfo.requestId} approved! Syncing budget and continuing.`);
            pendingResumeApproval = null;
            // 审批通过后即绑定 run_id 并立即补报暂存的 token 账本（防止模型直接调用 observe/动作而非二次 resume 时漏报）
            if (!boundRunId) {
              boundRunId = approvalInfo.runId;
              onRunBound(boundRunId);
            }
            flushPendingReports(boundRunId);
            await reportQueue.catch(() => {});
            if (stopped || runEnded) {
              return;
            }
            try {
              const latestBudget = await fetchTokenBudget(approvalInfo.runId);
              if (latestBudget?.ended) {
                runEnded = true;
                lastOutcome = latestBudget.outcome || latestBudget.status;
                initiateOrderlyClose("resume_run_ended_while_waiting");
                return;
              }
              if (Number.isSafeInteger(latestBudget?.tokens_used)) {
                usedTokens = Math.max(usedTokens, latestBudget.tokens_used);
              }
            } catch (_err) {}
            sendRpcCommand({
              id: `resume-approved-${Date.now()}`,
              type: "prompt",
              message: `Approval granted for run "${approvalInfo.runId}". Call mcp__mazebench__resume with {"run_id": "${approvalInfo.runId}"} now to attach and receive the latest observation, then continue playing until ended=true.`
            });
            return;
          }
          if (match.status === "rejected" || match.status === "expired" || match.status === "superseded") {
            log(`Resume request ${approvalInfo.requestId} ${match.status}; stopping.`);
            pendingResumeApproval = null;
            initiateOrderlyClose(`resume_${match.status}`);
            return;
          }
        } catch (err) {
          log(`Resume approval poll error: ${err.message}`);
        }
        if (!stopped && !runEnded && pendingResumeApproval) {
          resumePollTimer = setTimeout(poll, resumePollIntervalMs);
          resumePollTimer.unref?.();
        }
      };
      resumePollTimer = setTimeout(poll, resumePollIntervalMs);
      resumePollTimer.unref?.();
    };

    const handleRpcRecord = (record) => {
      if (!record || typeof record !== "object") return;
      const type = record.type;

      if (type === "message_end" && record.message?.role === "assistant") {
        const stopReason = String(record.message.stopReason || "");
        lastAssistantStopReason = stopReason || null;
        const isErrorOrAbort = stopReason === "error" || stopReason === "aborted";
        const { delta, pricing_source, api_pricing } = estimateTurnCost({
          usage: record.message.usage || {},
          provider: parsedModel.provider,
          modelId: parsedModel.modelId,
          pricingOverride,
          piAiDataDir: options.piAiDataDir
        });

        // 错误/中止轮且 0 token 不计入正常 turn 0-usage 告警，也不虚增 turn
        if (isErrorOrAbort && delta.total_tokens === 0) {
          return;
        }

        usedTokens += delta.total_tokens;

        if (!isErrorOrAbort) {
          if (delta.total_tokens === 0) {
            zeroUsageTurns += 1;
            consecutiveZeroUsageTurns += 1;
            if (consecutiveZeroUsageTurns >= 3) {
              zeroUsageWarning = true;
              log(`WARNING: ${consecutiveZeroUsageTurns} consecutive turns reported 0 token usage (zero_usage_warning=true)`);
            }
          } else {
            consecutiveZeroUsageTurns = 0;
            zeroUsageWarning = false;
          }
        }

        const exhausted = Boolean(maxTokens > 0 && usedTokens >= maxTokens);
        if (exhausted) {
          budgetExhaustedSeen = true;
        }
        const payload = {
          operation_id: `tok-${effectiveRunnerId}-${++opSeq}`,
          event_kind: "turn",
          delta,
          pricing_source,
          api_pricing,
          budget_exhausted: exhausted,
          exhausted_reason: exhausted ? "token_limit_reached" : null
        };

        if (!boundRunId) {
          pendingTurnReports.push({ payload, _cumulativeAfter: usedTokens });
        } else {
          enqueueReport(boundRunId, payload);
        }
        return;
      }

      if (type === "compaction_end" && record.result?.usage) {
        const { delta, pricing_source, api_pricing } = estimateTurnCost({
          usage: record.result.usage,
          provider: parsedModel.provider,
          modelId: parsedModel.modelId,
          pricingOverride,
          piAiDataDir: options.piAiDataDir
        });
        usedTokens += delta.total_tokens;
        const exhausted = Boolean(maxTokens > 0 && usedTokens >= maxTokens);
        if (exhausted) {
          budgetExhaustedSeen = true;
        }
        const payload = {
          operation_id: `tok-${effectiveRunnerId}-${++opSeq}`,
          event_kind: "compaction",
          delta,
          pricing_source,
          api_pricing,
          budget_exhausted: exhausted,
          exhausted_reason: exhausted ? "compaction_token_limit_reached" : null
        };
        if (!boundRunId) {
          pendingTurnReports.push({ payload, _cumulativeAfter: usedTokens });
        } else {
          enqueueReport(boundRunId, payload);
        }
        return;
      }

      if (type === "entry_appended") {
        const entry = record.entry;
        if (entry?.customType === "mazebench_budget_exhausted") {
          budgetExhaustedSeen = true;
          const payload = {
            operation_id: `tok-${effectiveRunnerId}-${++opSeq}`,
            event_kind: "budget_exhausted",
            delta: {
              input_tokens: 0,
              cached_input_tokens: 0,
              cache_write_tokens: 0,
              output_tokens: 0,
              reasoning_tokens: 0,
              total_tokens: 0,
              turn_cost_usd: null
            },
            pricing_source: "unavailable",
            api_pricing: null,
            budget_exhausted: true,
            exhausted_reason: entry?.data?.reason || "token_limit_reached"
          };
          if (!boundRunId) {
            pendingTurnReports.push({ payload, _cumulativeAfter: usedTokens });
          } else {
            enqueueReport(boundRunId, payload);
          }
        }
        return;
      }

      if (type === "tool_execution_end") {
        const toolName = String(record.toolName || "");
        const parsed = parseToolResultText(record.result);

        if (toolName.startsWith("mcp__mazebench__") && !record.isError) {
          consecutiveIdleNudges = 0;
        }

        if (toolName === "mcp__mazebench__start" && !record.isError && parsed?.run_id) {
          boundRunId = parsed.run_id;
          if (!maxTokens && Number.isSafeInteger(parsed.max_tokens) && parsed.max_tokens > 0) {
            maxTokens = parsed.max_tokens;
          }
          onRunBound(boundRunId);
          log(`Claimed run ${boundRunId}; flushing ${pendingTurnReports.length} buffered report(s).`);
          flushPendingReports(boundRunId);
          if (parsed.ended === true) {
            runEnded = true;
            lastOutcome = parsed.outcome || lastOutcome;
            initiateOrderlyClose("start_returned_ended");
          }
          return;
        }

        if (toolName === "mcp__mazebench__resume" && !record.isError && parsed) {
          if (parsed.status === "pending_approval") {
            pendingResumeApproval = {
              requestId: parsed.request_id,
              runId: parsed.run_id || resumeRunId,
              reviewUrl: parsed.review_url || null
            };
            log(`Resume pending user approval (${parsed.request_id}) at ${parsed.review_url || "/external-play"}`);
            return;
          }
          if (parsed.run_id) {
            pendingResumeApproval = null;
            boundRunId = parsed.run_id;
            if (!maxTokens && Number.isSafeInteger(parsed.max_tokens) && parsed.max_tokens > 0) {
              maxTokens = parsed.max_tokens;
            }
            onRunBound(boundRunId);
            flushPendingReports(boundRunId);
            if (parsed.ended === true) {
              runEnded = true;
              lastOutcome = parsed.outcome || lastOutcome;
              initiateOrderlyClose("resume_returned_ended");
            }
            return;
          }
        }

        if (toolName.startsWith("mcp__mazebench__") && parsed?.ended === true) {
          runEnded = true;
          lastOutcome = parsed.outcome || lastOutcome;
          initiateOrderlyClose(`tool_ended:${lastOutcome || "ended"}`);
        }
        return;
      }

      if (type === "agent_settled") {
        if (pendingResumeApproval && !stopped && !runEnded) {
          // 保持 pi RPC 进程存活并低频轮询审批，期间不触发模型请求消耗 token
          scheduleResumeApprovalPoll(pendingResumeApproval);
          return;
        }
        if (boundRunId && pendingTurnReports.length > 0) {
          flushPendingReports(boundRunId);
        }

        const hitNudgeCap = (
          (maxConsecutiveIdleNudges > 0 && consecutiveIdleNudges >= maxConsecutiveIdleNudges)
          || (maxTotalIdleNudges > 0 && totalIdleNudges >= maxTotalIdleNudges)
        );
        const canAutoNudge = Boolean(
          boundRunId
          && !stopped
          && !shuttingDownChild
          && !runEnded
          && !budgetExhaustedSeen
          && !record.aborted
          && lastAssistantStopReason !== "error"
          && lastAssistantStopReason !== "aborted"
          && !(maxTokens > 0 && usedTokens >= maxTokens)
          && maxConsecutiveIdleNudges > 0
          && maxTotalIdleNudges > 0
          && !hitNudgeCap
        );

        if (!canAutoNudge) {
          const closeReason = hitNudgeCap && boundRunId && !runEnded
            ? `agent_settled_max_nudges(consecutive=${consecutiveIdleNudges},total=${totalIdleNudges})`
            : "agent_settled";
          initiateOrderlyClose(closeReason);
          return;
        }

        if (idleNudgeCheckInFlight) {
          return;
        }
        idleNudgeCheckInFlight = true;

        // 等待在途 token 上报落账并向服务端核验最新状态后再决定是否自动续推
        reportQueue.finally(async () => {
          try {
            if (stopped || shuttingDownChild || runEnded || budgetExhaustedSeen || (maxTokens > 0 && usedTokens >= maxTokens)) {
              initiateOrderlyClose("agent_settled");
              return;
            }
            let latestBudget;
            try {
              latestBudget = await fetchTokenBudget(boundRunId);
            } catch (err) {
              log(`Auto-continue budget check failed for ${boundRunId}: ${err.message}`);
              initiateOrderlyClose("agent_settled_budget_check_failed");
              return;
            }
            if (stopped || shuttingDownChild || runEnded) {
              return;
            }
            if (latestBudget) {
              if (Number.isSafeInteger(latestBudget.tokens_used)) {
                usedTokens = Math.max(usedTokens, latestBudget.tokens_used);
              }
              if (latestBudget.ended || latestBudget.token_budget_exhausted || (maxTokens > 0 && usedTokens >= maxTokens)) {
                runEnded = true;
                lastOutcome = latestBudget.outcome || latestBudget.status || lastOutcome;
                initiateOrderlyClose(`agent_settled_server_ended:${lastOutcome || "ended"}`);
                return;
              }
            }

            consecutiveIdleNudges += 1;
            totalIdleNudges += 1;
            const remainingHint = maxTokens > 0
              ? ` (${Math.max(0, maxTokens - usedTokens).toLocaleString("en-US")} tokens remaining of ${maxTokens.toLocaleString("en-US")})`
              : "";
            log(`Agent settled while run ${boundRunId} is still active; sending auto-continue nudge ${consecutiveIdleNudges}/${maxConsecutiveIdleNudges} (total ${totalIdleNudges}/${maxTotalIdleNudges})${remainingHint}.`);
            const sent = sendRpcCommand({
              id: `auto-continue-${totalIdleNudges}-${Date.now()}`,
              type: "prompt",
              message: `The MazeBench run is still active (ended=false)${remainingHint}. Do not stop to summarize or ask for confirmation. Continue calling MazeBench game tools (mcp__mazebench__*) until the server reports ended=true.`
            });
            if (!sent) {
              initiateOrderlyClose("agent_settled_nudge_send_failed");
            }
          } finally {
            idleNudgeCheckInFlight = false;
          }
        });
      }
    };

    // 严格按 LF (\n) 切分 JSONL 流（不使用 readline，避免 U+2028/U+2029 误切分）
    let stdoutBuffer = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdoutBuffer += chunk;
      let nlIndex;
      while ((nlIndex = stdoutBuffer.indexOf("\n")) !== -1) {
        let line = stdoutBuffer.slice(0, nlIndex);
        stdoutBuffer = stdoutBuffer.slice(nlIndex + 1);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line);
          handleRpcRecord(parsed);
        } catch (_err) {
          log(`Ignored non-JSON stdout line: ${line.slice(0, 160)}`);
        }
      }
    });

    let stderrTail = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderrTail = (stderrTail + chunk).slice(-4096);
      for (const line of chunk.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) log(`pi stderr: ${trimmed}`);
      }
    });

    // 发送初始 RPC prompt
    sendRpcCommand({
      id: "prompt-1",
      type: "prompt",
      message: buildInitialPrompt({ modelName, resumeRunId })
    });

    // 监听 close 而非 exit，确保 stdout/stderr 尾帧完全排空并入队 reportQueue 后再清理目录
    const exitInfo = await new Promise((resolve, reject) => {
      child.once("error", (err) => reject(err));
      child.once("close", (code, signal) => resolve({ code, signal }));
    });

    // 处理 stdout 尾行
    if (stdoutBuffer.trim()) {
      try {
        handleRpcRecord(JSON.parse(stdoutBuffer.trim()));
      } catch (_err) {}
    }

    // 等待所有在途 token 上报完成
    await reportQueue;

    cleanupNow();

    const finalStatus = stopped
      ? "stopped"
      : (runEnded || exitInfo.code === 0 ? "completed" : "failed");

    if (finalStatus === "failed") {
      const errMsg = `Pi process exited with code=${exitInfo.code} signal=${exitInfo.signal || "none"}${stderrTail ? `: ${stderrTail.trim().slice(-300)}` : ""}`;
      throw new Error(errMsg);
    }

    return {
      runner_id: effectiveRunnerId,
      run_id: boundRunId || resumeRunId || null,
      status: finalStatus,
      ended: runEnded,
      outcome: lastOutcome,
      tokens_used: usedTokens,
      zero_usage_turns: zeroUsageTurns,
      zero_usage_warning: zeroUsageWarning,
      exit_code: exitInfo.code
    };
  })().finally(() => {
    cleanupNow();
  });

  return {
    runnerId,
    promise,
    stop,
    stopSync,
    getPid: () => (child && child.exitCode === null ? child.pid : null),
    getPaths: () => isolatedPaths
  };
}

async function runPiSession(options = {}) {
  const handle = startPiSession(options);
  if (typeof options.onHandle === "function") {
    options.onHandle(handle);
  }
  return await handle.promise;
}

function parseCliArgs(argv) {
  const args = {
    model: null,
    thinking: null,
    modelName: null,
    resumeRunId: null,
    create: false,
    maxTokens: null,
    serverUrl: null,
    dataHome: null,
    listModels: false,
    help: false,
    priceInput: null,
    priceOutput: null,
    priceCacheRead: null,
    priceCacheWrite: null
  };

  const readVal = (flag, inlineVal, index) => {
    if (inlineVal !== undefined) return { value: inlineVal, nextIndex: index };
    if (index + 1 >= argv.length) {
      throw new Error(`Missing value for ${flag}`);
    }
    return { value: argv[index + 1], nextIndex: index + 1 };
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "-h" || token === "--help") {
      args.help = true;
      continue;
    }
    if (token === "--list-models") {
      args.listModels = true;
      continue;
    }
    if (token === "--create") {
      args.create = true;
      continue;
    }

    let flag = token;
    let inlineVal;
    const eqIdx = token.indexOf("=");
    if (token.startsWith("--") && eqIdx !== -1) {
      flag = token.slice(0, eqIdx);
      inlineVal = token.slice(eqIdx + 1);
    }

    if (flag === "--model" || flag === "-m") {
      const r = readVal(flag, inlineVal, i);
      args.model = r.value;
      i = r.nextIndex;
    } else if (flag === "--thinking") {
      const r = readVal(flag, inlineVal, i);
      args.thinking = r.value;
      i = r.nextIndex;
    } else if (flag === "--model-name") {
      const r = readVal(flag, inlineVal, i);
      args.modelName = r.value;
      i = r.nextIndex;
    } else if (flag === "--resume") {
      const r = readVal(flag, inlineVal, i);
      args.resumeRunId = r.value;
      i = r.nextIndex;
    } else if (flag === "--max-tokens") {
      const r = readVal(flag, inlineVal, i);
      args.maxTokens = parseTokenAmount(r.value);
      i = r.nextIndex;
    } else if (flag === "--server-url") {
      const r = readVal(flag, inlineVal, i);
      args.serverUrl = r.value;
      i = r.nextIndex;
    } else if (flag === "--data-home") {
      const r = readVal(flag, inlineVal, i);
      args.dataHome = r.value;
      i = r.nextIndex;
    } else if (flag === "--price-input") {
      const r = readVal(flag, inlineVal, i);
      args.priceInput = String(r.value).trim() === "" ? NaN : Number(r.value);
      i = r.nextIndex;
    } else if (flag === "--price-output") {
      const r = readVal(flag, inlineVal, i);
      args.priceOutput = String(r.value).trim() === "" ? NaN : Number(r.value);
      i = r.nextIndex;
    } else if (flag === "--price-cache-read") {
      const r = readVal(flag, inlineVal, i);
      args.priceCacheRead = String(r.value).trim() === "" ? NaN : Number(r.value);
      i = r.nextIndex;
    } else if (flag === "--price-cache-write") {
      const r = readVal(flag, inlineVal, i);
      args.priceCacheWrite = String(r.value).trim() === "" ? NaN : Number(r.value);
      i = r.nextIndex;
    } else {
      throw new Error(`Unknown option: ${token}`);
    }
  }

  let pricingOverride = null;
  const hasAnyPrice = args.priceInput !== null || args.priceOutput !== null || args.priceCacheRead !== null || args.priceCacheWrite !== null;
  if (hasAnyPrice) {
    if (args.priceInput === null || args.priceOutput === null) {
      throw new Error("Both --price-input and --price-output are required when overriding pricing");
    }
    pricingOverride = normalizePricingOverride({
      input: args.priceInput,
      output: args.priceOutput,
      cache_read: args.priceCacheRead ?? 0,
      cache_write: args.priceCacheWrite ?? 0
    });
    if (!pricingOverride) {
      throw new Error("Pricing override values must be non-negative finite numbers");
    }
  }
  args.pricingOverride = pricingOverride;

  if (args.create && args.resumeRunId) {
    throw new Error("--create and --resume are mutually exclusive");
  }

  return args;
}

const CLI_USAGE = `Usage: mazebench pi-play [options]

Launch an isolated local Pi agent against MazeBench External Play.

Options:
  --model <provider/id>        Model to run (required unless --list-models)
  --thinking <level>           Thinking level: off|minimal|low|medium|high|xhigh|max
  --model-name <name>          Display model name passed to start()
  --create                     Create a new token-limited armed run before launching
  --resume <run_id>            Resume an existing run (mutually exclusive with --create)
  --max-tokens <200m|int>      Token budget (supports k/m/b suffix, default 200m with --create)
  --price-input <usd/1M>       Override input price (USD per 1M tokens)
  --price-output <usd/1M>      Override output price (USD per 1M tokens)
  --price-cache-read <usd/1M>  Override cache read price (USD per 1M tokens)
  --price-cache-write <usd/1M> Override cache write price (USD per 1M tokens)
  --server-url <url>           MazeBench server URL (defaults to server.json)
  --data-home <path>           Override MAZEBENCH_DATA_HOME
  --list-models                List available local Pi models with estimated API pricing
  -h, --help                   Show this help
`;

async function runCli(argv = process.argv.slice(2)) {
  const args = parseCliArgs(argv);
  if (args.help) {
    process.stdout.write(CLI_USAGE);
    return 0;
  }

  if (args.listModels) {
    const result = await listPiModels();
    if (!result.available) {
      process.stderr.write(`Pi models unavailable: ${result.error || "unknown error"}\n`);
      return 1;
    }
    process.stdout.write(`Pi v${result.pi_version || "?"} (${result.models.length} models)\n`);
    for (const m of result.models) {
      const priceLabel = m.api_pricing
        ? `$${m.api_pricing.input}/$${m.api_pricing.output} per 1M (${m.pricing_source})`
        : m.pricing_source;
      process.stdout.write(`  ${m.id}  ctx=${m.context}  max_out=${m.max_out}  thinking=${m.thinking ? "yes" : "no"}  pricing=${priceLabel}\n`);
    }
    return 0;
  }

  if (!args.model) {
    throw new Error("--model <provider/id> is required (or pass --list-models)");
  }

  let activeHandle = null;
  const handleSignal = (sig) => {
    process.stderr.write(`[maze-pi-runner] Received ${sig}, stopping isolated Pi session...\n`);
    if (activeHandle) {
      activeHandle.stopSync();
    }
    process.exit(130);
  };
  process.once("SIGINT", handleSignal);
  process.once("SIGTERM", handleSignal);

  try {
    const summary = await runPiSession({
      model: args.model,
      thinking: args.thinking,
      modelName: args.modelName,
      resumeRunId: args.resumeRunId,
      create: args.create,
      maxTokens: args.maxTokens,
      pricingOverride: args.pricingOverride,
      serverUrl: args.serverUrl,
      dataHome: args.dataHome,
      onHandle: (h) => {
        activeHandle = h;
      }
    });
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return 0;
  } finally {
    process.removeListener("SIGINT", handleSignal);
    process.removeListener("SIGTERM", handleSignal);
  }
}

if (require.main === module) {
  runCli().then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write(`maze-pi-runner error: ${err.message}\n`);
      process.exit(1);
    }
  );
}

module.exports = {
  DEFAULT_MAX_TOKENS,
  MIN_MAX_TOKENS,
  MAX_MAX_TOKENS,
  VALID_THINKING_LEVELS,
  resolveDataHome,
  parseTokenAmount,
  parseProviderAndModel,
  assertIsolatedPath,
  resolvePiInvocation,
  parseListModelsOutput,
  listPiModels,
  prepareIsolatedEnvironment,
  cleanupIsolatedEnvironment,
  buildSanitizedPiEnv,
  parseCliArgs,
  startPiSession,
  runPiSession,
  runCli
};
