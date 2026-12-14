const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

const {
  resolveModelPricing,
  estimateTurnCost,
  normalizePricingOverride,
  discoverPiAiDataDir,
  clearPricingCache
} = require("../server/pi-pricing");

const EXPECTED_PRICING_KEYS = ["cache_read", "cache_write", "input", "model", "output", "provider"];

function assertStrictSixFields(apiPricing) {
  assert.ok(apiPricing && typeof apiPricing === "object");
  assert.deepEqual(Object.keys(apiPricing).sort(), EXPECTED_PRICING_KEYS);
  assert.equal("tiers" in apiPricing, false);
}

function createMockPiAiDataDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mazebench-pi-ai-data-"));

  // google-ai-ultra.json 含全 0 订阅占位条目
  fs.writeFileSync(
    path.join(dir, "google-ai-ultra.json"),
    JSON.stringify({
      "google-interactions": {
        "chat:gemini-3.5-flash-lite": {
          id: "gemini-3.5-flash-lite",
          provider: "google-ai-ultra",
          type: "chat",
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
        }
      }
    }),
    "utf8"
  );

  // google.json 含标准价格与阶梯价格
  fs.writeFileSync(
    path.join(dir, "google.json"),
    JSON.stringify({
      "google-generative-ai": {
        "chat:gemini-3.5-flash-lite": {
          id: "gemini-3.5-flash-lite",
          provider: "google",
          type: "chat",
          cost: { input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0 }
        },
        "chat:gemini-3.1-pro-preview": {
          id: "gemini-3.1-pro-preview",
          provider: "google",
          type: "chat",
          cost: {
            input: 2,
            output: 12,
            cacheRead: 0.2,
            cacheWrite: 0,
            tiers: [
              { inputTokensAbove: 200000, input: 4, output: 18, cacheRead: 0.4, cacheWrite: 0 }
            ]
          }
        }
      }
    }),
    "utf8"
  );

  // openai-codex.json 全 0 占位 vs openai.json 真实定价
  fs.writeFileSync(
    path.join(dir, "openai-codex.json"),
    JSON.stringify({
      "openai-codex-responses": {
        "chat:gpt-5": {
          id: "gpt-5",
          provider: "openai-codex",
          type: "chat",
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
        }
      }
    }),
    "utf8"
  );

  fs.writeFileSync(
    path.join(dir, "openai.json"),
    JSON.stringify({
      "openai-responses": {
        "chat:gpt-5": {
          id: "gpt-5",
          provider: "openai",
          type: "chat",
          cost: { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 }
        }
      }
    }),
    "utf8"
  );

  // anthropic.json & openrouter.json 供 github-copilot 映射查询
  fs.writeFileSync(
    path.join(dir, "anthropic.json"),
    JSON.stringify({
      "anthropic-messages": {
        "chat:claude-sonnet-4-5": {
          id: "claude-sonnet-4-5",
          provider: "anthropic",
          type: "chat",
          cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }
        }
      }
    }),
    "utf8"
  );

  fs.writeFileSync(
    path.join(dir, "openrouter.json"),
    JSON.stringify({
      "openai-completions": {
        "chat:vendor/custom-or-model": {
          id: "vendor/custom-or-model",
          provider: "openrouter",
          type: "chat",
          cost: { input: 1.5, output: 6, cacheRead: 0.15, cacheWrite: 0 }
        }
      }
    }),
    "utf8"
  );

  return dir;
}

test("pricing priority: override beats provider cost, catalog, and local_free", () => {
  const dir = createMockPiAiDataDir();
  try {
    clearPricingCache();
    const res = estimateTurnCost({
      provider: "lmstudio",
      modelId: "local-qwen",
      pricingOverride: { input: 2, output: 8, cache_read: 0.5, cache_write: 1 },
      piAiDataDir: dir,
      usage: {
        input: 500_000,
        output: 250_000,
        cacheRead: 200_000,
        cacheWrite: 100_000,
        totalTokens: 1_050_000,
        cost: { total: 99.9 }
      }
    });

    assert.equal(res.pricing_source, "override");
    assertStrictSixFields(res.api_pricing);
    assert.equal(res.api_pricing.input, 2);
    assert.equal(res.api_pricing.output, 8);
    // 0.5*2 + 0.25*8 + 0.2*0.5 + 0.1*1 = 1 + 2 + 0.1 + 0.1 = 3.2
    assert.equal(res.delta.turn_cost_usd, 3.2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("provider non-zero usage.cost.total takes priority over catalog when no override", () => {
  const dir = createMockPiAiDataDir();
  try {
    clearPricingCache();
    const res = estimateTurnCost({
      provider: "google-ai-ultra",
      modelId: "gemini-3.5-flash-lite",
      piAiDataDir: dir,
      usage: {
        input: 1000,
        output: 500,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 1500,
        cost: { total: 0.012345 }
      }
    });

    assert.equal(res.pricing_source, "provider");
    assert.equal(res.delta.turn_cost_usd, 0.012345);
    assertStrictSixFields(res.api_pricing);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("subscription provider mappings ignore $0 placeholders and resolve first-party catalogs", () => {
  const dir = createMockPiAiDataDir();
  try {
    clearPricingCache();

    // google-ai-ultra -> google
    const g = resolveModelPricing({ provider: "google-ai-ultra", modelId: "gemini-3.5-flash-lite", piAiDataDir: dir });
    assert.equal(g.pricing_source, "catalog");
    assertStrictSixFields(g.api_pricing);
    assert.equal(g.api_pricing.provider, "google");
    assert.equal(g.api_pricing.input, 0.3);
    assert.equal(g.api_pricing.output, 2.5);
    assert.equal(g.api_pricing.cache_read, 0.03);

    // openai-codex -> openai
    const o = resolveModelPricing({ provider: "openai-codex", modelId: "gpt-5", piAiDataDir: dir });
    assert.equal(o.pricing_source, "catalog");
    assertStrictSixFields(o.api_pricing);
    assert.equal(o.api_pricing.provider, "openai");
    assert.equal(o.api_pricing.input, 1.25);

    // github-copilot -> anthropic / openrouter
    const c1 = resolveModelPricing({ provider: "github-copilot", modelId: "claude-sonnet-4-5", piAiDataDir: dir });
    assert.equal(c1.pricing_source, "catalog");
    assert.equal(c1.api_pricing.provider, "anthropic");
    assert.equal(c1.api_pricing.cache_write, 3.75);

    const c2 = resolveModelPricing({ provider: "github-copilot", modelId: "custom-or-model", piAiDataDir: dir });
    assert.equal(c2.pricing_source, "catalog");
    assert.equal(c2.api_pricing.provider, "openrouter");
    assert.equal(c2.api_pricing.output, 6);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("tiered pricing checks input + cacheRead + cacheWrite against inputTokensAbove and strips tiers from api_pricing", () => {
  const dir = createMockPiAiDataDir();
  try {
    clearPricingCache();

    // 整轮输入 = 150k + 40k + 0 = 190k <= 200k，命中基础档 ($2 / $12 / $0.2)
    const baseTurn = estimateTurnCost({
      provider: "google-ai-ultra",
      modelId: "gemini-3.1-pro-preview",
      piAiDataDir: dir,
      usage: { input: 150_000, cacheRead: 40_000, cacheWrite: 0, output: 10_000, totalTokens: 200_000 }
    });
    assert.equal(baseTurn.pricing_source, "catalog");
    assertStrictSixFields(baseTurn.api_pricing);
    // 0.15*2 + 0.04*0.2 + 0.01*12 = 0.3 + 0.008 + 0.12 = 0.428
    assert.equal(baseTurn.delta.turn_cost_usd, 0.428);

    // 整轮输入 = 150k + 60k + 0 = 210k > 200k，命中高阶档 ($4 / $18 / $0.4)
    const tieredTurn = estimateTurnCost({
      provider: "google-ai-ultra",
      modelId: "gemini-3.1-pro-preview",
      piAiDataDir: dir,
      usage: { input: 150_000, cacheRead: 60_000, cacheWrite: 0, output: 10_000, totalTokens: 220_000 }
    });
    assert.equal(tieredTurn.pricing_source, "catalog");
    assertStrictSixFields(tieredTurn.api_pricing);
    // 0.15*4 + 0.06*0.4 + 0.01*18 = 0.6 + 0.024 + 0.18 = 0.804
    assert.equal(tieredTurn.delta.turn_cost_usd, 0.804);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("static fallback, local_free, unavailable, and totalTokens fallback without double-counting reasoning", () => {
  clearPricingCache();

  // 无 piAiDataDir 时走静态兜底表
  const fallback = estimateTurnCost({
    provider: "google-ai-ultra",
    modelId: "gemini-3.5-flash-lite",
    piAiDataDir: null,
    usage: {
      input: 548,
      output: 392,
      reasoning: 390,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0
    }
  });
  assert.equal(fallback.pricing_source, "catalog");
  assertStrictSixFields(fallback.api_pricing);
  // total_tokens = 548 + 392 = 940（reasoning 不重复叠加）
  assert.equal(fallback.delta.total_tokens, 940);
  assert.equal(fallback.delta.reasoning_tokens, 390);
  // (548*0.3 + 392*2.5)/1e6 = 0.0011444
  assert.equal(fallback.delta.turn_cost_usd, 0.0011444);

  // 本地免费推理 provider（lmstudio / ollama / llama-cpp）
  for (const localProvider of ["lmstudio", "ollama", "llama-cpp"]) {
    const local = estimateTurnCost({
      provider: localProvider,
      modelId: "gemini-3.5-flash-lite",
      piAiDataDir: null,
      usage: { input: 1000, output: 500, totalTokens: 1500 }
    });
    assert.equal(local.pricing_source, "local_free");
    assertStrictSixFields(local.api_pricing);
    assert.equal(local.api_pricing.provider, localProvider);
    assert.equal(local.delta.turn_cost_usd, 0);
  }

  // 未知模型 -> unavailable
  const unknown = estimateTurnCost({
    provider: "unknown-vendor",
    modelId: "mystery-model-9000",
    piAiDataDir: null,
    usage: { input: 100, output: 50, totalTokens: 150 }
  });
  assert.equal(unknown.pricing_source, "unavailable");
  assert.equal(unknown.api_pricing, null);
  assert.equal(unknown.delta.turn_cost_usd, null);
});

test("real installed @earendil-works/pi-ai catalog lookup (when available)", (t) => {
  clearPricingCache();
  const realDir = discoverPiAiDataDir();
  if (!realDir) {
    t.skip("No local @earendil-works/pi-ai data directory installed");
    return;
  }
  const res = resolveModelPricing({ provider: "google-ai-ultra", modelId: "gemini-3.5-flash-lite" });
  assert.equal(res.pricing_source, "catalog");
  assertStrictSixFields(res.api_pricing);
  assert.equal(res.api_pricing.provider, "google");
  assert.ok(res.api_pricing.input > 0 && res.api_pricing.output > 0);
});

test("normalizePricingOverride strictly rejects null, empty strings, whitespace, and booleans", () => {
  const invalidPayloads = [
    { input: null, output: 1 },
    { input: 1, output: null },
    { input: "", output: "2" },
    { input: "   ", output: "2" },
    { input: "1", output: "" },
    { input: true, output: 2 },
    { input: 1, output: false },
    { input: 1, output: 2, cache_read: null },
    { input: 1, output: 2, cache_write: true },
    { input: 1, output: 2, cache_read: "abc" }
  ];
  for (const payload of invalidPayloads) {
    assert.equal(
      normalizePricingOverride(payload, { provider: "custom", modelId: "m" }),
      null,
      `Must reject invalid pricing override: ${JSON.stringify(payload)}`
    );
  }

  const validZero = normalizePricingOverride({ input: 0, output: "0", cache_read: "", cache_write: "  " }, { provider: "custom", modelId: "m" });
  assertStrictSixFields(validZero);
  assert.equal(validZero.input, 0);
  assert.equal(validZero.output, 0);
  assert.equal(validZero.cache_read, 0);
  assert.equal(validZero.cache_write, 0);
});
