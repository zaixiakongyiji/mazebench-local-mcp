const fs = require("fs");
const path = require("path");
const os = require("os");

// 订阅/代理类 provider 映射到对应一厂 API 定价目录，优先于其自身全 0 订阅占位条目。
const SUBSCRIPTION_PROVIDER_MAP = Object.freeze({
  "google-ai-ultra": Object.freeze(["google"]),
  "openai-codex": Object.freeze(["openai"]),
  "github-copilot": Object.freeze(["anthropic", "openai", "google", "openrouter"])
});

// 本地免费推理 provider（无 API 计费）
const LOCAL_FREE_PROVIDERS = new Set(["lmstudio", "ollama", "llama-cpp"]);

// 常规付费 provider 未在自身目录命中时，依次回退查询的一厂/聚合目录顺序
const FALLBACK_CATALOG_PROVIDERS = Object.freeze([
  "google",
  "openai",
  "anthropic",
  "deepseek",
  "xai",
  "mistral",
  "moonshotai",
  "minimax",
  "openrouter"
]);

// 无本机 @earendil-works/pi-ai 数据目录时的静态兜底价格表（USD / 1M tokens）
const STATIC_FALLBACK_CATALOG = Object.freeze({
  "gemini-3.5-flash-lite": { provider: "google", input: 0.3, output: 2.5, cache_read: 0.03, cache_write: 0 },
  "gemini-3.5-flash": { provider: "google", input: 1.5, output: 9, cache_read: 0.15, cache_write: 0 },
  "gemini-3.1-flash-lite": { provider: "google", input: 0.25, output: 1.5, cache_read: 0.025, cache_write: 0 },
  "gemini-3.1-pro-preview": {
    provider: "google",
    input: 2,
    output: 12,
    cache_read: 0.2,
    cache_write: 0,
    tiers: [{ inputTokensAbove: 200000, input: 4, output: 18, cache_read: 0.4, cache_write: 0 }]
  },
  "gemini-2.5-flash": { provider: "google", input: 0.3, output: 2.5, cache_read: 0.03, cache_write: 0 },
  "gemini-2.5-flash-lite": { provider: "google", input: 0.1, output: 0.4, cache_read: 0.01, cache_write: 0 },
  "gemini-2.5-pro": { provider: "google", input: 0.75, output: 3.75, cache_read: 0.075, cache_write: 0 },
  "gemini-4-hydrogen": { provider: "google", input: 1.5, output: 7.5, cache_read: 0.075, cache_write: 0 },
  "gemini-4-neon": { provider: "google", input: 3, output: 15, cache_read: 0.15, cache_write: 0 },
  "gemini-4-carbon": { provider: "google", input: 4, output: 20, cache_read: 0.2, cache_write: 0 },
  "gpt-5": { provider: "openai", input: 1.25, output: 10, cache_read: 0.125, cache_write: 0 },
  "gpt-5-mini": { provider: "openai", input: 0.25, output: 2, cache_read: 0.025, cache_write: 0 },
  "gpt-5-nano": { provider: "openai", input: 0.05, output: 0.4, cache_read: 0.005, cache_write: 0 },
  "gpt-4.1": { provider: "openai", input: 2, output: 8, cache_read: 0.5, cache_write: 0 },
  "gpt-4.1-mini": { provider: "openai", input: 0.4, output: 1.6, cache_read: 0.1, cache_write: 0 },
  "gpt-4o": { provider: "openai", input: 2.5, output: 10, cache_read: 1.25, cache_write: 0 },
  "o3": { provider: "openai", input: 2, output: 8, cache_read: 0.5, cache_write: 0 },
  "o4-mini": { provider: "openai", input: 1.1, output: 4.4, cache_read: 0.275, cache_write: 0 },
  "claude-opus-4-5": { provider: "anthropic", input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 },
  "claude-sonnet-4-5": { provider: "anthropic", input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
  "claude-sonnet-4": { provider: "anthropic", input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
  "claude-opus-4": { provider: "anthropic", input: 15, output: 75, cache_read: 1.5, cache_write: 18.75 },
  "claude-haiku-4-5": { provider: "anthropic", input: 1, output: 5, cache_read: 0.1, cache_write: 1.25 },
  "deepseek-chat": { provider: "deepseek", input: 0.27, output: 1.1, cache_read: 0.07, cache_write: 0 },
  "deepseek-reasoner": { provider: "deepseek", input: 0.55, output: 2.19, cache_read: 0.14, cache_write: 0 }
});

let cachedDiscoveredDataDir;
const catalogFileCache = new Map();

function isValidRate(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function toNonNegInt(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.floor(num);
}

function roundUsd(value) {
  if (!Number.isFinite(value) || value < 0) return null;
  const rounded = Math.round(value * 1e9) / 1e9;
  return Object.is(rounded, -0) ? 0 : rounded;
}

// 构造严格 6 字段的 api_pricing 对象，禁止透传 tiers 或其他多余键。
function buildApiPricing({ model, provider, input, output, cache_read = 0, cache_write = 0 }) {
  return {
    model: String(model || ""),
    provider: String(provider || ""),
    input: Number(input),
    output: Number(output),
    cache_read: Number(cache_read || 0),
    cache_write: Number(cache_write || 0)
  };
}

function normalizeTiers(rawTiers) {
  if (!Array.isArray(rawTiers)) return [];
  const tiers = [];
  for (const tier of rawTiers) {
    if (!tier || typeof tier !== "object") continue;
    const threshold = Number(tier.inputTokensAbove);
    const input = Number(tier.input);
    const output = Number(tier.output);
    const cacheRead = Number(tier.cache_read ?? tier.cacheRead ?? 0);
    const cacheWrite = Number(tier.cache_write ?? tier.cacheWrite ?? 0);
    if (
      !Number.isFinite(threshold) || threshold < 0 ||
      !Number.isFinite(input) || input < 0 ||
      !Number.isFinite(output) || output < 0 ||
      !Number.isFinite(cacheRead) || cacheRead < 0 ||
      !Number.isFinite(cacheWrite) || cacheWrite < 0
    ) {
      continue;
    }
    tiers.push({
      inputTokensAbove: threshold,
      input,
      output,
      cache_read: cacheRead,
      cache_write: cacheWrite
    });
  }
  return tiers;
}

function parseStrictNonNegativeRate(raw) {
  if (typeof raw === "number") {
    return isValidRate(raw) ? raw : NaN;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return NaN;
    const num = Number(trimmed);
    return isValidRate(num) ? num : NaN;
  }
  return NaN;
}

function normalizePricingOverride(pricingOverride, { provider = "", modelId = "" } = {}) {
  if (!pricingOverride || typeof pricingOverride !== "object" || Array.isArray(pricingOverride)) {
    return null;
  }
  const input = parseStrictNonNegativeRate(pricingOverride.input);
  const output = parseStrictNonNegativeRate(pricingOverride.output);
  if (!isValidRate(input) || !isValidRate(output)) {
    return null;
  }
  const rawCacheRead = pricingOverride.cache_read !== undefined
    ? pricingOverride.cache_read
    : pricingOverride.cacheRead;
  const rawCacheWrite = pricingOverride.cache_write !== undefined
    ? pricingOverride.cache_write
    : pricingOverride.cacheWrite;
  const cacheRead = rawCacheRead === undefined || (typeof rawCacheRead === "string" && rawCacheRead.trim() === "")
    ? 0
    : parseStrictNonNegativeRate(rawCacheRead);
  const cacheWrite = rawCacheWrite === undefined || (typeof rawCacheWrite === "string" && rawCacheWrite.trim() === "")
    ? 0
    : parseStrictNonNegativeRate(rawCacheWrite);
  if (!isValidRate(cacheRead) || !isValidRate(cacheWrite)) {
    return null;
  }
  return buildApiPricing({
    model: modelId || pricingOverride.model || "",
    provider: provider || pricingOverride.provider || "",
    input,
    output,
    cache_read: cacheRead,
    cache_write: cacheWrite
  });
}

function parseProviderModel(provider, modelId) {
  let cleanProvider = String(provider || "").trim().toLowerCase();
  let cleanModelId = String(modelId || "").trim();
  if (!cleanProvider && cleanModelId.includes("/")) {
    const slash = cleanModelId.indexOf("/");
    cleanProvider = cleanModelId.slice(0, slash).trim().toLowerCase();
    cleanModelId = cleanModelId.slice(slash + 1).trim();
  }
  return { provider: cleanProvider, modelId: cleanModelId };
}

function candidatePiAiDataDirs() {
  const candidates = [];
  if (process.env.MAZEBENCH_PI_AI_DATA_DIR) {
    candidates.push(path.resolve(process.env.MAZEBENCH_PI_AI_DATA_DIR));
  }

  // 尝试从当前 Node 模块解析路径定位 @earendil-works/pi-ai
  for (const pkg of ["@earendil-works/pi-ai/package.json", "@earendil-works/pi-coding-agent/package.json"]) {
    try {
      const pkgPath = require.resolve(pkg);
      const pkgDir = path.dirname(pkgPath);
      if (pkg.includes("pi-ai")) {
        candidates.push(path.join(pkgDir, "dist", "providers", "data"));
      } else {
        candidates.push(path.join(pkgDir, "node_modules", "@earendil-works", "pi-ai", "dist", "providers", "data"));
        candidates.push(path.resolve(pkgDir, "..", "pi-ai", "dist", "providers", "data"));
      }
    } catch (_err) {}
  }

  // 根据 PATH 中的 pi 可执行文件反推全局 node_modules 目录
  const pathEntries = String(process.env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const dir of pathEntries) {
    for (const candidateName of process.platform === "win32" ? ["pi.cmd", "pi"] : ["pi"]) {
      const full = path.join(dir, candidateName);
      if (!fs.existsSync(full)) continue;
      if (candidateName.endsWith(".cmd")) {
        try {
          const text = fs.readFileSync(full, "utf8");
          const match = text.match(/node_modules[\\/]+@earendil-works[\\/]+pi-coding-agent/i);
          if (match) {
            const pkgDir = path.join(dir, "node_modules", "@earendil-works", "pi-coding-agent");
            candidates.push(path.join(pkgDir, "node_modules", "@earendil-works", "pi-ai", "dist", "providers", "data"));
            candidates.push(path.join(dir, "node_modules", "@earendil-works", "pi-ai", "dist", "providers", "data"));
          }
        } catch (_err) {}
      } else {
        try {
          const real = fs.realpathSync(full);
          const idx = real.toLowerCase().indexOf(`${path.sep}@earendil-works${path.sep}pi-coding-agent`);
          if (idx !== -1) {
            const pkgDir = real.slice(0, idx + `@earendil-works${path.sep}pi-coding-agent`.length + 1);
            candidates.push(path.join(pkgDir, "node_modules", "@earendil-works", "pi-ai", "dist", "providers", "data"));
            candidates.push(path.resolve(pkgDir, "..", "pi-ai", "dist", "providers", "data"));
          }
        } catch (_err) {}
      }
    }
  }

  // 常见全局 npm 安装路径兜底
  const nodeDir = path.dirname(process.execPath);
  const globalRoots = [
    path.join(nodeDir, "node_modules"),
    path.join(nodeDir, "..", "lib", "node_modules"),
    process.env.APPDATA ? path.join(process.env.APPDATA, "npm", "node_modules") : null,
    path.join(os.homedir(), ".npm-global", "lib", "node_modules"),
    "/usr/local/lib/node_modules",
    "/usr/lib/node_modules"
  ].filter(Boolean);

  for (const root of globalRoots) {
    candidates.push(path.join(root, "@earendil-works", "pi-coding-agent", "node_modules", "@earendil-works", "pi-ai", "dist", "providers", "data"));
    candidates.push(path.join(root, "@earendil-works", "pi-ai", "dist", "providers", "data"));
  }

  return Array.from(new Set(candidates));
}

function discoverPiAiDataDir() {
  if (cachedDiscoveredDataDir !== undefined) {
    return cachedDiscoveredDataDir;
  }
  for (const dir of candidatePiAiDataDirs()) {
    try {
      if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
        cachedDiscoveredDataDir = dir;
        return dir;
      }
    } catch (_err) {}
  }
  cachedDiscoveredDataDir = null;
  return null;
}

function loadProviderCatalog(dataDir, catalogProvider) {
  if (!dataDir || !catalogProvider) return null;
  const safeName = String(catalogProvider).trim().toLowerCase().replace(/[^a-z0-9._-]/g, "");
  if (!safeName) return null;
  const filePath = path.join(dataDir, `${safeName}.json`);
  if (catalogFileCache.has(filePath)) {
    return catalogFileCache.get(filePath);
  }
  if (!fs.existsSync(filePath)) {
    catalogFileCache.set(filePath, null);
    return null;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    const entries = [];
    if (parsed && typeof parsed === "object") {
      for (const apiBucket of Object.values(parsed)) {
        if (!apiBucket || typeof apiBucket !== "object") continue;
        for (const [entryKey, modelEntry] of Object.entries(apiBucket)) {
          if (!modelEntry || typeof modelEntry !== "object") continue;
          if (modelEntry.type && modelEntry.type !== "chat") continue;
          if (!modelEntry.type && entryKey.includes(":") && !entryKey.startsWith("chat:")) continue;
          const cost = modelEntry.cost;
          if (!cost || typeof cost !== "object") continue;
          const input = Number(cost.input ?? 0);
          const output = Number(cost.output ?? 0);
          const cacheRead = Number(cost.cacheRead ?? cost.cache_read ?? 0);
          const cacheWrite = Number(cost.cacheWrite ?? cost.cache_write ?? 0);
          if (!isValidRate(input) || !isValidRate(output)) continue;
          entries.push({
            id: String(modelEntry.id || "").trim(),
            idLower: String(modelEntry.id || "").trim().toLowerCase(),
            provider: String(modelEntry.provider || safeName).trim().toLowerCase(),
            input,
            output,
            cache_read: isValidRate(cacheRead) ? cacheRead : 0,
            cache_write: isValidRate(cacheWrite) ? cacheWrite : 0,
            tiers: normalizeTiers(cost.tiers)
          });
        }
      }
    }
    catalogFileCache.set(filePath, entries);
    return entries;
  } catch (_err) {
    catalogFileCache.set(filePath, null);
    return null;
  }
}

function findNonZeroEntryInCatalog(entries, modelId) {
  if (!Array.isArray(entries) || !modelId) return null;
  const targetLower = modelId.toLowerCase();
  const strippedTarget = targetLower.includes("/") ? targetLower.slice(targetLower.lastIndexOf("/") + 1) : targetLower;

  // 1. 精确 id 匹配（跳过 input===0 && output===0 的订阅占位项）
  let matched = entries.find((e) => e.idLower === targetLower && !(e.input === 0 && e.output === 0));
  if (matched) return matched;

  // 2. 兼容 openrouter 等带 "<vendor>/<model>" 前缀的目录项
  matched = entries.find((e) => {
    if (e.input === 0 && e.output === 0) return false;
    if (e.idLower.endsWith(`/${strippedTarget}`)) return true;
    if (e.idLower === strippedTarget) return true;
    return false;
  });
  return matched || null;
}

function lookupDynamicCatalog({ provider, modelId, piAiDataDir }) {
  const dataDir = piAiDataDir !== undefined ? piAiDataDir : discoverPiAiDataDir();
  if (!dataDir || !modelId) return null;

  const searchOrder = [];
  const pushUnique = (name) => {
    if (name && !searchOrder.includes(name)) searchOrder.push(name);
  };

  if (SUBSCRIPTION_PROVIDER_MAP[provider]) {
    // 订阅/代理 provider 先查映射的一厂目录，再查自身目录（仍忽略全 0 占位项）
    for (const mapped of SUBSCRIPTION_PROVIDER_MAP[provider]) pushUnique(mapped);
    pushUnique(provider);
  } else {
    pushUnique(provider);
    for (const fallback of FALLBACK_CATALOG_PROVIDERS) pushUnique(fallback);
  }

  for (const catalogProvider of searchOrder) {
    const entries = loadProviderCatalog(dataDir, catalogProvider);
    const hit = findNonZeroEntryInCatalog(entries, modelId);
    if (hit) {
      return {
        pricing_source: "catalog",
        api_pricing: buildApiPricing({
          model: hit.id,
          provider: catalogProvider,
          input: hit.input,
          output: hit.output,
          cache_read: hit.cache_read,
          cache_write: hit.cache_write
        }),
        tiers: hit.tiers
      };
    }
  }
  return null;
}

function lookupStaticFallback({ modelId }) {
  if (!modelId) return null;
  const targetLower = modelId.toLowerCase();
  const stripped = targetLower.includes("/") ? targetLower.slice(targetLower.lastIndexOf("/") + 1) : targetLower;
  const hitKey = STATIC_FALLBACK_CATALOG[targetLower]
    ? targetLower
    : (STATIC_FALLBACK_CATALOG[stripped] ? stripped : null);
  if (!hitKey) return null;
  const entry = STATIC_FALLBACK_CATALOG[hitKey];
  return {
    pricing_source: "catalog",
    api_pricing: buildApiPricing({
      model: hitKey,
      provider: entry.provider,
      input: entry.input,
      output: entry.output,
      cache_read: entry.cache_read,
      cache_write: entry.cache_write
    }),
    tiers: normalizeTiers(entry.tiers)
  };
}

/**
 * 解析模型 API 单价与阶梯规则。
 * 优先级：pricingOverride > 本地免费 provider > 动态 pi-ai catalog（含订阅映射）> 静态兜底表 > unavailable
 */
function resolveModelPricing({ provider, modelId, pricingOverride, piAiDataDir } = {}) {
  const parsed = parseProviderModel(provider, modelId);
  const resolvedProvider = parsed.provider;
  const resolvedModelId = parsed.modelId;

  // 1. 显式用户覆盖单价最高优先级
  const normalizedOverride = normalizePricingOverride(pricingOverride, {
    provider: resolvedProvider,
    modelId: resolvedModelId
  });
  if (normalizedOverride) {
    return {
      pricing_source: "override",
      api_pricing: normalizedOverride,
      tiers: []
    };
  }

  // 2. 本地免费推理 provider 直接返回 0 费率，不误匹配云端同名模型
  if (LOCAL_FREE_PROVIDERS.has(resolvedProvider)) {
    return {
      pricing_source: "local_free",
      api_pricing: buildApiPricing({
        model: resolvedModelId,
        provider: resolvedProvider,
        input: 0,
        output: 0,
        cache_read: 0,
        cache_write: 0
      }),
      tiers: []
    };
  }

  // 3. 动态查询本机 @earendil-works/pi-ai/dist/providers/data/*.json
  const dynamicHit = lookupDynamicCatalog({
    provider: resolvedProvider,
    modelId: resolvedModelId,
    piAiDataDir
  });
  if (dynamicHit) {
    return dynamicHit;
  }

  // 4. 静态兜底价格表
  const staticHit = lookupStaticFallback({ modelId: resolvedModelId });
  if (staticHit) {
    return staticHit;
  }

  // 5. 未知模型
  return {
    pricing_source: "unavailable",
    api_pricing: null,
    tiers: []
  };
}

/**
 * 计算单轮 token 增量与预估 API 费用（USD）。
 * 优先级：override > provider 非零 usage.cost.total > catalog/tiers > local_free > unavailable
 */
function estimateTurnCost({ usage, provider, modelId, pricingOverride, piAiDataDir } = {}) {
  const u = usage && typeof usage === "object" ? usage : {};
  const inputTokens = toNonNegInt(u.input ?? u.input_tokens);
  const cachedInputTokens = toNonNegInt(u.cacheRead ?? u.cached_input_tokens);
  const cacheWriteTokens = toNonNegInt(u.cacheWrite ?? u.cache_write_tokens);
  const outputTokens = toNonNegInt(u.output ?? u.output_tokens);
  const reasoningTokens = toNonNegInt(
    u.reasoning ?? u.reasoningTokens ?? u.reasoning_tokens ?? u.thoughtsTokenCount
  );
  const rawTotal = toNonNegInt(u.totalTokens ?? u.total_tokens);
  const totalTokens = rawTotal > 0
    ? rawTotal
    : (inputTokens + cachedInputTokens + cacheWriteTokens + outputTokens);

  const resolved = resolveModelPricing({ provider, modelId, pricingOverride, piAiDataDir });

  let pricingSource = resolved.pricing_source;
  let apiPricing = resolved.api_pricing ? buildApiPricing(resolved.api_pricing) : null;
  let turnCostUsd = null;

  const providerCostTotal = Number(u?.cost?.total);
  const hasProviderNonZeroCost = Number.isFinite(providerCostTotal) && providerCostTotal > 0;

  if (resolved.pricing_source === "override") {
    const rates = resolved.api_pricing;
    turnCostUsd = roundUsd((
      inputTokens * rates.input +
      outputTokens * rates.output +
      cachedInputTokens * rates.cache_read +
      cacheWriteTokens * rates.cache_write
    ) / 1_000_000);
    pricingSource = "override";
  } else if (hasProviderNonZeroCost) {
    // 无显式 override 时优先信任 provider 返回的非零 usage.cost.total
    turnCostUsd = roundUsd(providerCostTotal);
    pricingSource = "provider";
  } else if (resolved.api_pricing) {
    // 按整轮 input + cacheRead + cacheWrite 与 tiers.inputTokensAbove 选档计费
    const totalInputForTier = inputTokens + cachedInputTokens + cacheWriteTokens;
    let rates = resolved.api_pricing;
    let matchedThreshold = -1;
    for (const tier of resolved.tiers || []) {
      if (totalInputForTier > tier.inputTokensAbove && tier.inputTokensAbove > matchedThreshold) {
        rates = tier;
        matchedThreshold = tier.inputTokensAbove;
      }
    }
    const rawCost = (
      inputTokens * rates.input +
      outputTokens * rates.output +
      cachedInputTokens * rates.cache_read +
      cacheWriteTokens * rates.cache_write
    ) / 1_000_000;
    turnCostUsd = roundUsd(rawCost);
    pricingSource = resolved.pricing_source;
  } else {
    turnCostUsd = null;
    pricingSource = "unavailable";
    apiPricing = null;
  }

  return {
    delta: {
      input_tokens: inputTokens,
      cached_input_tokens: cachedInputTokens,
      cache_write_tokens: cacheWriteTokens,
      output_tokens: outputTokens,
      reasoning_tokens: reasoningTokens,
      total_tokens: totalTokens,
      turn_cost_usd: turnCostUsd
    },
    pricing_source: pricingSource,
    api_pricing: apiPricing
  };
}

function clearPricingCache() {
  cachedDiscoveredDataDir = undefined;
  catalogFileCache.clear();
}

module.exports = {
  SUBSCRIPTION_PROVIDER_MAP,
  LOCAL_FREE_PROVIDERS,
  FALLBACK_CATALOG_PROVIDERS,
  STATIC_FALLBACK_CATALOG,
  discoverPiAiDataDir,
  normalizePricingOverride,
  resolveModelPricing,
  estimateTurnCost,
  clearPricingCache
};
