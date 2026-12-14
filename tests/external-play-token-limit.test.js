const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const {
  validateJournalRecord,
  validateSummary,
  validateSSEEvent,
  validateManifest,
  validateRunGroupManifest,
  validateRunGroupResult
} = require("../shared/validators.standalone");
const { ExternalPlayService, DEFAULT_MAX_TOKENS } = require("../server/external-play");
const { TERMINAL_STATUSES } = require("../server/external-run-groups");
const { buildRunInstructions } = require("../server/external-run-instructions");
const { rankCompetitionEntries } = require("../server/run-rankings");
const { createAgentRunService } = require("../server/agent-runs");
const { createServerApp } = require("../server/app");
const { StdioMcpAdapter, TOOLS_MANIFEST } = require("../scripts/maze-external-mcp");

function httpJson(baseUrl, method, urlPath, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlPath, baseUrl);
    const reqHeaders = { ...headers };
    let payloadStr = null;
    if (body !== null && body !== undefined) {
      payloadStr = JSON.stringify(body);
      reqHeaders["Content-Type"] = "application/json";
    } else if (["POST", "PUT", "PATCH", "DELETE"].includes(method.toUpperCase())) {
      reqHeaders["Content-Type"] = "application/json";
    }
    const req = http.request({
      method,
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      headers: reqHeaders
    }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { data += chunk; });
      res.on("end", () => {
        let json = null;
        try { json = data ? JSON.parse(data) : null; } catch (_e) {}
        resolve({ status: res.statusCode, headers: res.headers, text: data, json });
      });
    });
    req.on("error", reject);
    if (payloadStr !== null) req.write(payloadStr);
    req.end();
  });
}

async function waitForTerminal(run, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (!TERMINAL_STATUSES.has(run.status)) {
    if (Date.now() > deadline) {
      throw new Error(`Run ${run.runId} did not reach terminal status (current: ${run.status})`);
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

async function createController(service, name) {
  const session = await service.handleControllerSession(service.mcpBootstrapNonce, { name });
  return service.validateControllerToken(`Bearer ${session.controller_token}`);
}

const SAMPLE_PRICING = {
  model: "gemini-3.5-flash-lite",
  provider: "google",
  input: 0.3,
  output: 2.5,
  cache_read: 0.03,
  cache_write: 0
};

async function runTests() {
  console.log("Starting External Play Token Limit backend tests...");
  assert.equal(DEFAULT_MAX_TOKENS, 200_000_000);
  assert.ok(TERMINAL_STATUSES.has("token_limit"));
  assert.equal(TOOLS_MANIFEST.length, 15, "MCP tool manifest must stay strictly 15 tools");

  // 1. Schema 兼容性与新字段校验
  console.log("  [Test 1] Schema validators for token_limit & token_usage");
  {
    const tokenManifest = {
      run_id: "ext-12345678-abcd-ef01-2345-6789abcdef01",
      run_kind: "external_play",
      execution_class: "external",
      benchmark_eligible: false,
      created_at: "2026-12-14T10:00:00.000Z",
      max_tokens: 200_000_000
    };
    assert.equal(validateManifest(tokenManifest), true);

    const groupManifestValid = {
      schema_version: 1,
      group_id: "grp-12345678-abcd-ef01-2345-6789abcdef01",
      mode: "competition",
      created_at: "2026-12-14T10:00:00.000Z",
      world_bundle_digest: "a".repeat(64),
      common_config: { max_tokens: 50000 },
      entries: [
        { entry_id: "entry-1", run_id: "ext-11111111-1111-4111-8111-111111111111" },
        { entry_id: "entry-2", run_id: "ext-22222222-2222-4222-8222-222222222222" }
      ]
    };
    assert.equal(validateRunGroupManifest(groupManifestValid), true);
    assert.equal(validateRunGroupManifest({
      ...groupManifestValid,
      common_config: { max_actions: 100, max_tokens: 50000 }
    }), false, "common_config must reject mixed max_actions + max_tokens");

    const validTokenSummary = {
      total_tokens: 940,
      input_tokens: 548,
      cached_input_tokens: 0,
      cache_write_tokens: 0,
      output_tokens: 392,
      reasoning_tokens: 390,
      turns: 1,
      compactions: 0,
      zero_usage_turns: 0,
      consecutive_zero_usage_turns: 0,
      zero_usage_warning: false,
      estimated_cost_usd: 0.001144,
      pricing_source: "catalog",
      api_pricing: SAMPLE_PRICING
    };
    assert.equal(validateSSEEvent({
      event_id: 2,
      type: "token_usage",
      max_tokens: 200_000_000,
      token_usage: validTokenSummary
    }), true);
    assert.equal(validateSSEEvent({
      event_id: 2,
      type: "token_usage",
      max_tokens: 200_000_000,
      token_usage: { ...validTokenSummary, api_pricing: { ...SAMPLE_PRICING, tiers: [] } }
    }), false, "api_pricing must reject extra fields like tiers");

    const tokenLimitSummary = {
      summary_schema_version: 1,
      run_id: "ext-12345678-abcd-ef01-2345-6789abcdef01",
      outcome: "token_limit",
      is_partial: false,
      started_at: "2026-12-14T10:00:01.000Z",
      ended_at: "2026-12-14T10:01:00.000Z",
      elapsed_seconds: 59,
      gems_collected: 0,
      gems_total: 90,
      rooms_visited: 1,
      rooms_total: 256,
      actions_total: 0,
      max_tokens: 2000,
      token_usage: validTokenSummary,
      declared_cli: "pi-runner",
      declared_model: "gemini-3.5-flash-lite",
      route: ["level_HxI"],
      progress_curve: [{ action_seq: 0, gems: 0, rooms: 1 }]
    };
    assert.equal(validateSummary(tokenLimitSummary), true);
    assert.equal(validateSummary({ ...tokenLimitSummary, is_partial: true }), false);
    assert.equal(validateJournalRecord({
      journal_seq: 3,
      timestamp: "2026-12-14T10:00:05.000Z",
      run_id: "ext-12345678-abcd-ef01-2345-6789abcdef01",
      type: "token_usage",
      operation_id: "tok-1",
      request_fingerprint: "b".repeat(64),
      runner_id: "pi-runner-1",
      event_id: 1,
      event_kind: "turn",
      delta: {
        input_tokens: 548,
        cached_input_tokens: 0,
        cache_write_tokens: 0,
        output_tokens: 392,
        reasoning_tokens: 390,
        total_tokens: 940,
        turn_cost_usd: 0.001144
      },
      token_usage: validTokenSummary,
      budget_exhausted: false,
      exhausted_reason: null
    }), true);

    assert.equal(validateRunGroupResult({
      schema_version: 1,
      group_id: "grp-12345678-abcd-ef01-2345-6789abcdef01",
      mode: "competition",
      completed_at: "2026-12-14T10:02:00.000Z",
      entries: [
        {
          entry_id: "entry-1",
          run_id: "ext-11111111-1111-4111-8111-111111111111",
          model_name: "model-a",
          harness: "pi-runner",
          status: "token_limit",
          outcome: "token_limit",
          started_at: "2026-12-14T10:00:01.000Z",
          ended_at: "2026-12-14T10:01:00.000Z",
          rooms_visited: 2,
          gems_collected: 1,
          actions_total: 4,
          novelty: 80,
          replay_url: "/external-play/ext-11111111-1111-4111-8111-111111111111",
          max_tokens: 5000,
          tokens_used: 5100,
          estimated_cost_usd: 0.005,
          pricing_source: "catalog"
        },
        {
          entry_id: "entry-2",
          run_id: "ext-22222222-2222-4222-8222-222222222222",
          model_name: "model-b",
          harness: "pi-runner",
          status: "cancelled",
          outcome: "cancelled",
          started_at: "2026-12-14T10:00:01.000Z",
          ended_at: "2026-12-14T10:01:00.000Z",
          rooms_visited: 10,
          gems_collected: 5,
          actions_total: 10,
          novelty: 90,
          replay_url: "/external-play/ext-22222222-2222-4222-8222-222222222222",
          max_tokens: 5000,
          tokens_used: 0,
          estimated_cost_usd: null,
          pricing_source: "unavailable"
        }
      ],
      ranking: [
        {
          rank: 1,
          entry_id: "entry-1",
          run_id: "ext-11111111-1111-4111-8111-111111111111",
          model_name: "model-a",
          harness: "pi-runner",
          outcome: "token_limit",
          rooms_visited: 2,
          gems_collected: 1,
          novelty: 80,
          actions_total: 4,
          tokens_used: 5100,
          estimated_cost_usd: 0.005
        },
        {
          rank: 2,
          entry_id: "entry-2",
          run_id: "ext-22222222-2222-4222-8222-222222222222",
          model_name: "model-b",
          harness: "pi-runner",
          outcome: "cancelled",
          rooms_visited: 10,
          gems_collected: 5,
          novelty: 90,
          actions_total: 10,
          tokens_used: 0,
          estimated_cost_usd: null
        }
      ]
    }), true);

    // 验证 competition ranking 中 token_limit 为 tier 1（高于 cancelled，低于 won）
    const ranked = rankCompetitionEntries([
      { entry_id: "entry-1", run_id: "ext-1", outcome: "cancelled", rooms_visited: 20, gems_collected: 10, novelty: 90, actions_total: 10, tokens_used: 100, estimated_cost_usd: 0.01 },
      { entry_id: "entry-2", run_id: "ext-2", outcome: "token_limit", rooms_visited: 3, gems_collected: 1, novelty: 40, actions_total: 5, tokens_used: 2000, estimated_cost_usd: 0.02 },
      { entry_id: "entry-3", run_id: "ext-3", outcome: "won", rooms_visited: 1, gems_collected: 0, novelty: 10, actions_total: 99, tokens_used: 1500, estimated_cost_usd: 0.015 }
    ]);
    assert.deepEqual(ranked.map((r) => r.entry_id), ["entry-3", "entry-2", "entry-1"]);
    assert.equal(ranked[1].tokens_used, 2000);
    assert.equal(ranked[1].estimated_cost_usd, 0.02);
  }

  // 2. 启动 HTTP 服务并验证互斥限制、独立 Runner 认证、Token 账本、硬刹车与 Pi 路由
  const dataHome = fs.mkdtempSync(path.join(os.tmpdir(), "mazebench-token-limit-test-"));
  const service = new ExternalPlayService({ dataHome, port: 0, defaultMaxActions: 256 });
  await service.initialize({ writeServerJson: false });

  // 503 检查：未注入 piRunnerManager 时所有 /pi/* 路由返回 503
  const appWithoutPi = createServerApp({ externalPlay: service });
  const serverWithoutPi = http.createServer(appWithoutPi.createRequestHandler());
  await new Promise((resolve) => serverWithoutPi.listen(0, "127.0.0.1", resolve));
  const noPiUrl = `http://127.0.0.1:${serverWithoutPi.address().port}`;
  try {
    console.log("  [Test 2] Pi routes return 503 when piRunnerManager is not injected");
    assert.equal((await httpJson(noPiUrl, "GET", "/api/external-play/pi/models")).status, 503);
    assert.equal((await httpJson(noPiUrl, "POST", "/api/external-play/pi/launch", { target_type: "run", target_id: "ext-1", seats: [] })).status, 503);
    assert.equal((await httpJson(noPiUrl, "GET", "/api/external-play/pi/runners")).status, 503);
    assert.equal((await httpJson(noPiUrl, "POST", "/api/external-play/pi/runners/r-1/stop", {})).status, 503);
  } finally {
    await new Promise((resolve) => serverWithoutPi.close(resolve));
  }

  // 注入 mock piRunnerManager 的完整 HTTP 服务器
  const piCalls = [];
  const mockPiManager = {
    async listModels(opts) {
      piCalls.push({ method: "listModels", opts });
      return { available: true, pi_version: "0.99.0", models: [{ id: "google/gemini-3.5-flash-lite" }] };
    },
    async launch(opts) {
      piCalls.push({ method: "launch", opts });
      return { target_type: opts.targetType, target_id: opts.targetId, launched: [{ runner_id: "r-mock-1" }] };
    },
    getStatus(opts) {
      piCalls.push({ method: "getStatus", opts });
      return { runners: [{ runner_id: "r-mock-1", status: "running" }] };
    },
    async stopRunner(runnerId) {
      piCalls.push({ method: "stopRunner", runnerId });
      return { stopped: true, runner_id: runnerId };
    }
  };

  const app = createServerApp({ externalPlay: service, piRunnerManager: mockPiManager });
  const server = http.createServer(app.createRequestHandler());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  service.publishListeningPort(port);
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    console.log("  [Test 3] Pi routes forward cleanly when piRunnerManager is injected");
    const mRes = await httpJson(baseUrl, "GET", "/api/external-play/pi/models?refresh=1");
    assert.equal(mRes.status, 200);
    assert.equal(mRes.json.available, true);
    const lRes = await httpJson(baseUrl, "POST", "/api/external-play/pi/launch", {
      target_type: "run",
      target_id: "ext-test",
      seats: [{ model: "google/gemini-3.5-flash-lite" }]
    });
    assert.equal(lRes.status, 201);
    assert.equal(lRes.json.target_id, "ext-test");
    const rRes = await httpJson(baseUrl, "GET", "/api/external-play/pi/runners?run_id=ext-test");
    assert.equal(rRes.status, 200);
    assert.equal(rRes.json.runners.length, 1);
    const sRes = await httpJson(baseUrl, "POST", "/api/external-play/pi/runners/r-mock-1/stop", {});
    assert.equal(sRes.status, 200);
    assert.equal(sRes.json.stopped, true);
    assert.equal(piCalls.length, 4);
    assert.equal(piCalls[0].opts.refresh, true);
    assert.equal(piCalls[2].opts.runId, "ext-test");

    console.log("  [Test 4] HTTP strict mutual exclusion & service _normalizeRunOptions");
    for (const badBody of [
      { max_actions: 10, duration_ms: 60000 },
      { max_actions: 10, max_tokens: 2000 },
      { duration_ms: 60000, max_tokens: 2000 },
      { max_actions: 10, duration_ms: 60000, max_tokens: 2000 },
      { max_tokens: 999 },
      { max_tokens: 10_000_000_001 },
      { max_tokens: 1500.5 }
    ]) {
      const runBad = await httpJson(baseUrl, "POST", "/api/external-play/runs", badBody);
      assert.equal(runBad.status, 400, `POST /runs must reject ${JSON.stringify(badBody)}`);
      assert.equal(runBad.json.code, "INVALID_ARGUMENT");
      const grpBad = await httpJson(baseUrl, "POST", "/api/external-play/groups", { mode: "concurrent", count: 2, ...badBody });
      assert.equal(grpBad.status, 400, `POST /groups must reject ${JSON.stringify(badBody)}`);
      assert.equal(grpBad.json.code, "INVALID_ARGUMENT");
    }
    await assert.rejects(
      service.createRun({ maxTokens: 2000, maxActions: 10 }),
      (e) => e?.status === 400 && e?.code === "INVALID_ARGUMENT"
    );
    await assert.rejects(
      service.createRun({ maxTokens: 2000, durationMs: 60000 }),
      (e) => e?.status === 400 && e?.code === "INVALID_ARGUMENT"
    );

    console.log("  [Test 5] Independent runner_bootstrap_nonce & runner_token isolation");
    const serverJson = JSON.parse(fs.readFileSync(service.serverJsonPath, "utf8"));
    assert.match(serverJson.runner_bootstrap_nonce, /^[0-9a-f]{64}$/);
    assert.notEqual(serverJson.runner_bootstrap_nonce, serverJson.mcp_bootstrap_nonce);

    // 错误 nonce 拒绝且不轮转
    const badNonceRes = await httpJson(baseUrl, "POST", "/api/external-play/runner/session", {
      runner_bootstrap_nonce: "0".repeat(64)
    });
    assert.equal(badNonceRes.status, 403);
    assert.equal(service.runnerBootstrapNonce, serverJson.runner_bootstrap_nonce);

    // 非法 runnerInfo.name 在轮转前报错，有效 nonce 不被烧毁
    const badNameRes = await httpJson(baseUrl, "POST", "/api/external-play/runner/session", {
      runner_bootstrap_nonce: serverJson.runner_bootstrap_nonce,
      runnerInfo: { name: "bad\nname" }
    });
    assert.equal(badNameRes.status, 400);
    assert.equal(service.runnerBootstrapNonce, serverJson.runner_bootstrap_nonce);

    // 合法兑换签发 run_ token 并轮转 nonce
    const runnerSessionRes = await httpJson(baseUrl, "POST", "/api/external-play/runner/session", {
      runner_bootstrap_nonce: serverJson.runner_bootstrap_nonce,
      runnerInfo: { name: "pi-test-runner" }
    });
    assert.equal(runnerSessionRes.status, 200);
    assert.ok(runnerSessionRes.json.runner_token.startsWith("run_"));
    assert.ok(runnerSessionRes.json.runner_id.startsWith("pi-test-runner-"));
    assert.equal(runnerSessionRes.json.instance_id, service.instanceId);
    assert.notEqual(service.runnerBootstrapNonce, serverJson.runner_bootstrap_nonce);
    const runnerToken = runnerSessionRes.json.runner_token;

    // 重放旧 nonce 必须 403
    const replayNonceRes = await httpJson(baseUrl, "POST", "/api/external-play/runner/session", {
      runner_bootstrap_nonce: serverJson.runner_bootstrap_nonce
    });
    assert.equal(replayNonceRes.status, 403);

    // 创建 max_tokens 局并验证 GET /runs、GET /snapshot、armed 拒绝入账、token 隔离
    console.log("  [Test 6] Token run lifecycle, armed 409, idempotency, 0-usage warning, pricing preservation, SSE & finalize");
    const createRes = await httpJson(baseUrl, "POST", "/api/external-play/runs", { max_tokens: 2000 });
    assert.equal(createRes.status, 201);
    const runId = createRes.json.run_id;
    const run = service.getRun(runId);
    assert.equal(run.maxTokens, 2000);
    assert.equal(run.maxActions, null);
    assert.equal(run.durationMs, null);
    assert.equal(run.deadlineAt, null);
    assert.match(buildRunInstructions(run), /2,000 tokens/);

    // GET /runs 不输出 duration_ms/deadline_at
    const listRes = await httpJson(baseUrl, "GET", "/api/external-play/runs");
    const runMeta = listRes.json.runs.find((r) => r.run_id === runId);
    assert.equal(runMeta.max_tokens, 2000);
    assert.equal(runMeta.max_actions, null);
    assert.equal("duration_ms" in runMeta, false, "Token run must not include duration_ms");
    assert.equal("deadline_at" in runMeta, false, "Token run must not include deadline_at");
    assert.equal(runMeta.token_usage.total_tokens, 0);

    // 凭据隔离：controller token 不可访问 /token-budget 与 /token-usage；runner token 不可访问 /mcp
    const ctrlSession = await service.handleControllerSession(service.mcpBootstrapNonce, { name: "pi-mcp" });
    const ctrlToken = ctrlSession.controller_token;
    assert.equal(
      (await httpJson(baseUrl, "GET", `/api/external-play/runs/${runId}/token-budget`, null, { Authorization: `Bearer ${ctrlToken}` })).status,
      401
    );
    assert.equal(
      (await httpJson(baseUrl, "POST", "/api/external-play/mcp", { tool: "start", arguments: { model_name: "m" } }, { Authorization: `Bearer ${runnerToken}` })).status,
      401
    );

    // Runner 端点无需 viewer token，可凭 runner_token 直接访问
    const armedBudgetRes = await httpJson(
      baseUrl,
      "GET",
      `/api/external-play/runs/${runId}/token-budget`,
      null,
      { Authorization: `Bearer ${runnerToken}` }
    );
    assert.equal(armedBudgetRes.status, 200);
    assert.equal(armedBudgetRes.json.max_tokens, 2000);
    assert.equal(armedBudgetRes.json.tokens_remaining, 2000);
    assert.equal(armedBudgetRes.json.status, "armed");

    // armed 状态上报返回 409 RUN_NOT_ACTIVE，绝不触发 token_limit
    const armedUsageRes = await httpJson(
      baseUrl,
      "POST",
      `/api/external-play/runs/${runId}/token-usage`,
      {
        operation_id: "tok-armed",
        event_kind: "turn",
        delta: { input_tokens: 1500, cached_input_tokens: 0, cache_write_tokens: 0, output_tokens: 1000, reasoning_tokens: 0, total_tokens: 2500, turn_cost_usd: 0.01 },
        pricing_source: "catalog",
        api_pricing: SAMPLE_PRICING
      },
      { Authorization: `Bearer ${runnerToken}` }
    );
    assert.equal(armedUsageRes.status, 409);
    assert.equal(armedUsageRes.json.code, "RUN_NOT_ACTIVE");
    assert.equal(run.status, "armed");

    // 认领进入 active，检查无 deadline_at
    const ctrl = service.validateControllerToken(`Bearer ${ctrlToken}`);
    const claimRes = await service.claimRun(ctrl, { model_name: "gemini-3.5-flash-lite" }, "op-claim-tok");
    assert.equal(claimRes.max_tokens, 2000);
    assert.equal(claimRes.tokens_used, 0);
    assert.equal(claimRes.tokens_remaining, 2000);
    assert.equal(run.deadlineAt, null, "Active token run must never set deadlineAt");

    // 校验非法上报（多余 api_pricing.tiers、负数、NaN、未知 event_kind）
    for (const badPayload of [
      { operation_id: "bad-1", event_kind: "invalid", delta: { total_tokens: 10 } },
      { operation_id: "", event_kind: "turn", delta: { total_tokens: 10 } },
      { operation_id: "bad-2", event_kind: "turn", delta: { input_tokens: -1, total_tokens: 10 } },
      { operation_id: "bad-3", event_kind: "turn", delta: { total_tokens: 10, extra_field: 1 } },
      { operation_id: "bad-4", event_kind: "turn", delta: { total_tokens: 10 }, pricing_source: "catalog", api_pricing: { ...SAMPLE_PRICING, tiers: [{ inputTokensAbove: 1000 }] } }
    ]) {
      const badRes = await httpJson(
        baseUrl,
        "POST",
        `/api/external-play/runs/${runId}/token-usage`,
        badPayload,
        { Authorization: `Bearer ${runnerToken}` }
      );
      assert.equal(badRes.status, 400, `Invalid payload must return 400: ${JSON.stringify(badPayload)}`);
      assert.equal(badRes.json.code, "INVALID_ARGUMENT");
    }

    // 正常 Turn 1 上报（含全量口径 + catalog 定价）
    const turn1Payload = {
      operation_id: "tok-turn-1",
      event_kind: "turn",
      delta: {
        input_tokens: 400,
        cached_input_tokens: 100,
        cache_write_tokens: 0,
        output_tokens: 200,
        reasoning_tokens: 150,
        total_tokens: 700,
        turn_cost_usd: 0.000623
      },
      pricing_source: "catalog",
      api_pricing: SAMPLE_PRICING,
      budget_exhausted: false,
      exhausted_reason: null
    };
    const turn1Res = await httpJson(
      baseUrl,
      "POST",
      `/api/external-play/runs/${runId}/token-usage`,
      turn1Payload,
      { Authorization: `Bearer ${runnerToken}` }
    );
    assert.equal(turn1Res.status, 200);
    assert.equal(turn1Res.json.ended, false);
    assert.equal(turn1Res.json.tokens_used, 700);
    assert.equal(turn1Res.json.tokens_remaining, 1300);
    assert.equal(turn1Res.json.token_usage.estimated_cost_usd, 0.000623);

    // 幂等重复上报（不重复累加）
    const turn1Dup = await httpJson(
      baseUrl,
      "POST",
      `/api/external-play/runs/${runId}/token-usage`,
      turn1Payload,
      { Authorization: `Bearer ${runnerToken}` }
    );
    assert.equal(turn1Dup.status, 200);
    assert.equal(turn1Dup.json.tokens_used, 700);

    // 同 operation_id 不同载荷 -> 409 IDEMPOTENCY_CONFLICT
    const turn1Conflict = await httpJson(
      baseUrl,
      "POST",
      `/api/external-play/runs/${runId}/token-usage`,
      { ...turn1Payload, delta: { ...turn1Payload.delta, total_tokens: 701 } },
      { Authorization: `Bearer ${runnerToken}` }
    );
    assert.equal(turn1Conflict.status, 409);
    assert.equal(turn1Conflict.json.code, "IDEMPOTENCY_CONFLICT");

    // 连续 3 轮 0-usage（pricing_source: "unavailable"）触发 zero_usage_warning 且保留原有效定价
    for (let i = 1; i <= 3; i += 1) {
      const zeroRes = await service.recordTokenUsage(runId, {
        operation_id: `tok-zero-${i}`,
        event_kind: "turn",
        delta: { input_tokens: 0, cached_input_tokens: 0, cache_write_tokens: 0, output_tokens: 0, reasoning_tokens: 0, total_tokens: 0, turn_cost_usd: null },
        pricing_source: "unavailable",
        api_pricing: null
      });
      assert.equal(zeroRes.token_usage.zero_usage_turns, i);
      assert.equal(zeroRes.token_usage.consecutive_zero_usage_turns, i);
      assert.equal(zeroRes.token_usage.zero_usage_warning, i >= 3);
      assert.equal(zeroRes.token_usage.pricing_source, "catalog", "unavailable must not overwrite valid pricing_source");
      assert.deepEqual(zeroRes.token_usage.api_pricing, SAMPLE_PRICING);
    }

    // compaction 0-usage 不计入 zero_usage_turns
    const compactRes = await service.recordTokenUsage(runId, {
      operation_id: "tok-compact-1",
      event_kind: "compaction",
      delta: { input_tokens: 0, cached_input_tokens: 0, cache_write_tokens: 0, output_tokens: 0, reasoning_tokens: 0, total_tokens: 0, turn_cost_usd: null },
      pricing_source: "unavailable",
      api_pricing: null
    });
    assert.equal(compactRes.token_usage.compactions, 1);
    assert.equal(compactRes.token_usage.zero_usage_turns, 3);
    assert.equal(compactRes.token_usage.consecutive_zero_usage_turns, 3);

    // 非零 turn 归零连续段
    const turnNonZero = await service.recordTokenUsage(runId, {
      operation_id: "tok-turn-2",
      event_kind: "turn",
      delta: { input_tokens: 200, cached_input_tokens: 0, cache_write_tokens: 0, output_tokens: 100, reasoning_tokens: 0, total_tokens: 0, turn_cost_usd: 0.00031 },
      pricing_source: "catalog",
      api_pricing: SAMPLE_PRICING
    });
    // total_tokens 传 0 时回退分项之和 200 + 100 = 300
    assert.equal(turnNonZero.tokens_used, 1000);
    assert.equal(turnNonZero.token_usage.consecutive_zero_usage_turns, 0);
    assert.equal(turnNonZero.token_usage.zero_usage_warning, false);

    // Snapshot & SSE WAL 重放校验
    const viewerToken = service.generateViewerToken(runId);
    const snapRes = await httpJson(
      baseUrl,
      "GET",
      `/api/external-play/runs/${runId}/snapshot`,
      null,
      { Authorization: `Bearer ${viewerToken}` }
    );
    assert.equal(snapRes.status, 200);
    assert.equal(snapRes.json.max_tokens, 2000);
    assert.equal(snapRes.json.token_usage.total_tokens, 1000);
    assert.equal("duration_ms" in snapRes.json, false);
    assert.equal("deadline_at" in snapRes.json, false);

    // 越界上报触发原子 token_limit 终态
    const finalTurnRes = await httpJson(
      baseUrl,
      "POST",
      `/api/external-play/runs/${runId}/token-usage`,
      {
        operation_id: "tok-turn-final",
        event_kind: "turn",
        delta: { input_tokens: 700, cached_input_tokens: 0, cache_write_tokens: 0, output_tokens: 400, reasoning_tokens: 0, total_tokens: 1100, turn_cost_usd: 0.00121 },
        pricing_source: "catalog",
        api_pricing: SAMPLE_PRICING
      },
      { Authorization: `Bearer ${runnerToken}` }
    );
    assert.equal(finalTurnRes.status, 200);
    assert.equal(finalTurnRes.json.ended, true);
    assert.equal(finalTurnRes.json.outcome, "token_limit");
    assert.equal(finalTurnRes.json.tokens_remaining, 0);

    // 终态/finalizing 下迟到上报幂等返回 200 ended: true，不覆盖 outcome
    const lateRes = await service.recordTokenUsage(runId, {
      operation_id: "tok-late-after-end",
      event_kind: "turn",
      delta: { input_tokens: 100, cached_input_tokens: 0, cache_write_tokens: 0, output_tokens: 50, reasoning_tokens: 0, total_tokens: 150, turn_cost_usd: 0.001 },
      pricing_source: "catalog",
      api_pricing: SAMPLE_PRICING
    });
    assert.equal(lateRes.ended, true);
    assert.equal(lateRes.outcome, "token_limit");
    assert.equal(lateRes.tokens_used, 2100, "Late report after finalizing must not mutate ledger");

    await waitForTerminal(run);
    assert.equal(run.status, "token_limit");
    assert.equal(run.outcome, "token_limit");
    const savedSummary = JSON.parse(fs.readFileSync(run.summaryPath, "utf8"));
    assert.equal(savedSummary.outcome, "token_limit");
    assert.equal(savedSummary.is_partial, false);
    assert.equal(savedSummary.max_tokens, 2000);
    assert.equal(savedSummary.token_usage.total_tokens, 2100);

    // 验证 SSE 追赶重放包含 token_usage 与 ended(token_limit)
    const runForSse = await service.createRun({ maxTokens: 2000 });
    const ctrlSse = await createController(service, "sse-ctrl");
    await service.claimRun(ctrlSse, { model_name: "sse-model" }, "op-sse-claim");
    await service.recordTokenUsage(runForSse.runId, {
      operation_id: "tok-sse-1",
      event_kind: "turn",
      delta: { input_tokens: 100, cached_input_tokens: 0, cache_write_tokens: 0, output_tokens: 50, reasoning_tokens: 0, total_tokens: 150, turn_cost_usd: 0.0002 },
      pricing_source: "catalog",
      api_pricing: SAMPLE_PRICING
    });
    const sseViewerToken = service.generateViewerToken(runForSse.runId);
    const sseChunks = await new Promise((resolve, reject) => {
      const url = new URL(`/api/external-play/runs/${runForSse.runId}/events?after_event_id=0`, baseUrl);
      const req = http.request({
        method: "GET",
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        headers: { Authorization: `Bearer ${sseViewerToken}` }
      }, (res) => {
        let buf = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          buf += chunk;
          if (buf.includes("event: token_usage")) {
            req.destroy();
            resolve(buf);
          }
        });
      });
      req.on("error", (err) => {
        if (err.code !== "ECONNRESET") reject(err);
      });
      req.end();
    });
    assert.match(sseChunks, /event: token_usage/);
    assert.match(sseChunks, /"total_tokens":150/);
    await runForSse.cancelRun();
    await waitForTerminal(runForSse);

    // 7. executeAction 硬刹车 & action_sequence token_limit 处理
    console.log("  [Test 7] executeAction hard brake & MCP adapter action_sequence token_limit");
    const brakeRun = await service.createRun({ maxTokens: 1500 });
    const brakeCtrl = await createController(service, "brake-ctrl");
    const brakeClaim = await service.claimRun(brakeCtrl, { model_name: "brake-model" }, "op-brake-claim");
    // 模拟已超限但仍处于 active（例如同步异常/直接状态到达）
    brakeRun.tokenUsage.total_tokens = 1500;
    brakeRun.tokenBudgetExhausted = true;
    const brakeRes = await brakeRun.executeAction(
      brakeCtrl,
      brakeClaim.lease_id,
      brakeClaim.lease_epoch,
      "rotate_camera_left",
      {},
      "op-brake-action"
    );
    assert.equal(brakeRes.resultType, "complete");
    assert.equal(brakeRes.isError, true);
    const brakePayload = JSON.parse(brakeRes.content[0].text);
    assert.equal(brakePayload.ok, false);
    assert.equal(brakePayload.error, "Token budget exhausted");
    assert.equal(brakePayload.outcome, "token_limit");
    assert.equal(brakePayload.ended, true);
    assert.equal(brakePayload.action_seq, 0, "Action must NOT be committed after token budget exhausted");
    assert.equal(brakePayload.tokens_remaining, 0);
    await waitForTerminal(brakeRun);
    assert.equal(brakeRun.status, "token_limit");

    // 测试 StdioMcpAdapter 的 action_sequence 处理 token_limit + resume 透传
    const adapter = new StdioMcpAdapter();
    adapter.initialized = true;
    adapter.controllerToken = "mcp_fake";
    adapter.activeRunId = "ext-seq-tok";
    adapter.claimedState = "ext-seq-tok";
    adapter.leaseId = "lease-seq";
    adapter.leaseEpoch = 1;
    let seqCallIdx = 0;
    adapter.httpRequest = async () => {
      seqCallIdx += 1;
      if (seqCallIdx === 1) {
        return {
          result: {
            content: [{
              type: "text",
              text: JSON.stringify({
                run_id: "ext-seq-tok",
                action_seq: 1,
                observation: { current_room: "level_HxI", player_dead: false },
                ended: false,
                max_tokens: 2000,
                tokens_used: 1800,
                tokens_remaining: 200,
                estimated_cost_usd: 0.002
              })
            }],
            isError: false
          }
        };
      }
      return {
        result: {
          content: [{
            type: "text",
            text: JSON.stringify({
              ok: false,
              error: "Token budget exhausted",
              outcome: "token_limit",
              ended: true,
              action_seq: 1,
              max_tokens: 2000,
              tokens_used: 2000,
              tokens_remaining: 0,
              estimated_cost_usd: 0.0025
            })
          }],
          isError: true
        }
      };
    };
    const stdoutMessages = [];
    const origStdoutWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk) => {
      stdoutMessages.push(JSON.parse(String(chunk)));
      return true;
    };
    try {
      await adapter.handleRequest({
        jsonrpc: "2.0",
        id: 101,
        method: "tools/call",
        params: { name: "action_sequence", arguments: { actions: ["rotate_camera_left", "rotate_camera_right", "up"] } }
      });
    } finally {
      process.stdout.write = origStdoutWrite;
    }
    const seqOut = JSON.parse(stdoutMessages[0].result.content[0].text);
    assert.equal(seqOut.stop_reason, "token_limit");
    assert.equal(seqOut.ended, true);
    assert.equal(seqOut.completed_count, 1);
    assert.equal(seqOut.attempted_count, 2);
    assert.equal(seqOut.steps[0].accepted, true);
    assert.equal(seqOut.steps[1].accepted, false);
    assert.equal(seqOut.max_tokens, 2000);
    assert.equal(seqOut.tokens_remaining, 0);
    assert.equal(adapter.activeRunId, null, "Lease must be cleaned up on ended=true");
    assert.equal(adapter.leaseId, null);
    assert.equal(adapter.claimedState, "ext-seq-tok", "claimedState must be preserved for terminal reclaim check");

    // 测试 StdioMcpAdapter 的 resume 获批分支透传 max_tokens / tokens_used / tokens_remaining / estimated_cost_usd
    const resumeAdapter = new StdioMcpAdapter();
    resumeAdapter.initialized = true;
    resumeAdapter.controllerToken = "mcp_fake_resume";
    resumeAdapter.httpRequest = async () => ({
      result: {
        content: [{
          type: "text",
          text: JSON.stringify({
            status: "approved",
            request_id: "resume-req-1",
            run_id: "ext-resumed-tok",
            run_status: "active",
            lease_id: "lease-resumed",
            lease_epoch: 2,
            model_name: "gemini-3.5-flash-lite",
            harness: "pi-mcp",
            instructions_version: "external-mcp-v2",
            run_instructions: "budget",
            action_seq: 3,
            observation: { current_room: "level_HxI" },
            max_tokens: 5000,
            tokens_used: 1200,
            tokens_remaining: 3800,
            estimated_cost_usd: 0.0042
          })
        }],
        isError: false
      }
    });
    const resumeStdout = [];
    process.stdout.write = (chunk) => {
      resumeStdout.push(JSON.parse(String(chunk)));
      return true;
    };
    try {
      await resumeAdapter.handleRequest({
        jsonrpc: "2.0",
        id: 102,
        method: "tools/call",
        params: { name: "resume", arguments: { run_id: "ext-resumed-tok" } }
      });
    } finally {
      process.stdout.write = origStdoutWrite;
      resumeAdapter.stopHeartbeat();
    }
    const resumeOut = JSON.parse(resumeStdout[0].result.content[0].text);
    assert.equal(resumeOut.max_tokens, 5000);
    assert.equal(resumeOut.tokens_used, 1200);
    assert.equal(resumeOut.tokens_remaining, 3800);
    assert.equal(resumeOut.estimated_cost_usd, 0.0042);

    // 验证 token_limit 终态局支持 previous_run_id 权威终态核验；以及 finalizing(action_limit) 不被迟到 token_usage 覆盖
    const reclaimSession = await service.handleControllerSession(
      service.mcpBootstrapNonce,
      { name: "reclaim-after-tok" },
      { previousRunId: runId }
    );
    assert.equal(reclaimSession.previous_run.run_id, runId);
    assert.equal(reclaimSession.previous_run.ended, true);
    assert.equal(reclaimSession.previous_run.status, "token_limit");

    const actRun = await service.createRun({ maxActions: 1 });
    const actCtrl = await createController(service, "act-finalizing-ctrl");
    const actClaim = await service.claimRun(actCtrl, { model_name: "act-model" }, "op-act-claim");
    await actRun.executeAction(actCtrl, actClaim.lease_id, actClaim.lease_epoch, "rotate_camera_left", {}, "op-act-1");
    assert.equal(actRun.status, "finalizing");
    const lateOnActionLimit = await service.recordTokenUsage(actRun.runId, {
      operation_id: "tok-late-action-limit",
      event_kind: "turn",
      delta: { input_tokens: 500, cached_input_tokens: 0, cache_write_tokens: 0, output_tokens: 500, reasoning_tokens: 0, total_tokens: 1000, turn_cost_usd: 0.001 },
      pricing_source: "catalog",
      api_pricing: SAMPLE_PRICING,
      budget_exhausted: true,
      exhausted_reason: "should_not_override"
    });
    assert.equal(lateOnActionLimit.ended, true);
    assert.equal(lateOnActionLimit.outcome, "action_limit");
    await waitForTerminal(actRun);
    assert.equal(actRun.status, "action_limit");

    // 8. Lifecycle listeners (cancelRun, cancelGroup, deleteRun, deleteGroup, shutdownAsync)
    console.log("  [Test 8] Lifecycle listener notifications & competition group with max_tokens");
    const lifecycleEvents = [];
    const unsubscribe = service.registerLifecycleListener(async (ev) => {
      lifecycleEvents.push(ev);
    });
    const grp = await service.createGroup({ mode: "competition", count: 2, maxTokens: 3000 });
    assert.equal(grp.common_config.max_tokens, 3000);
    const gc1 = await createController(service, "grp-c1");
    const gc2 = await createController(service, "grp-c2");
    const gs1 = await service.claimRun(gc1, { model_name: "tok-grp-m1" }, "op-gc1");
    const gs2 = await service.claimRun(gc2, { model_name: "tok-grp-m2" }, "op-gc2");
    await service.recordTokenUsage(gs1.run_id, {
      operation_id: "tok-g1-1",
      event_kind: "turn",
      delta: { input_tokens: 2000, cached_input_tokens: 0, cache_write_tokens: 0, output_tokens: 1200, reasoning_tokens: 0, total_tokens: 3200, turn_cost_usd: 0.0036 },
      pricing_source: "catalog",
      api_pricing: SAMPLE_PRICING
    });
    await waitForTerminal(service.getRun(gs1.run_id));
    await service.cancelGroup(grp.group_id);
    await waitForTerminal(service.getRun(gs2.run_id));
    const finalGrp = service.getGroup(grp.group_id);
    assert.equal(finalGrp.status, "completed");
    assert.equal(finalGrp.result.ranking[0].run_id, gs1.run_id, "token_limit tier 1 must outrank cancelled tier 0");
    assert.equal(finalGrp.result.ranking[0].tokens_used, 3200);
    assert.equal(finalGrp.result.ranking[0].estimated_cost_usd, 0.0036);

    const tmpRun = await service.createRun({ maxTokens: 2000 });
    await tmpRun.cancelRun();
    await waitForTerminal(tmpRun);
    await service.deleteRun(tmpRun.runId);
    await service.deleteGroup(grp.group_id);
    assert.ok(lifecycleEvents.some((e) => e.type === "group_cancelled" && e.groupId === grp.group_id));
    assert.ok(lifecycleEvents.some((e) => e.type === "run_cancelled" && e.runId === tmpRun.runId));
    assert.ok(lifecycleEvents.some((e) => e.type === "run_deleted" && e.runId === tmpRun.runId));
    assert.ok(lifecycleEvents.some((e) => e.type === "group_deleted" && e.groupId === grp.group_id));
    unsubscribe();

    // 9. SSR 隔离验证：标准 max_actions 局不显示 token HUD 且注入 token_usage: null；max_tokens 局正常显示
    console.log("  [Test 9] SSR spectator page hides token HUD on standard max_actions runs and shows it on max_tokens runs");
    const stdRun = await service.createRun({ maxActions: 256 });
    const stdHtmlRes = await fetch(`${baseUrl}/external-play/${encodeURIComponent(stdRun.runId)}`);
    assert.equal(stdHtmlRes.status, 200);
    const stdHtml = await stdHtmlRes.text();
    assert.match(
      stdHtml,
      /<span id="spectator-token-hud"[^>]*\bhidden\b/,
      "标准 max_actions 局的 #spectator-token-hud 必须带 hidden 属性"
    );
    const stdRunDataMatch = stdHtml.match(/window\.__EXTERNAL_PLAY_RUN__\s*=\s*(\{[\s\S]*?\});/);
    assert.ok(stdRunDataMatch, "SSR 页面应注入 window.__EXTERNAL_PLAY_RUN__");
    const stdRunData = JSON.parse(stdRunDataMatch[1]);
    assert.equal(stdRunData.max_tokens, null);
    assert.equal(stdRunData.token_usage, null, "无 token 上报的标准步数局不得注入非空 token_usage");
    await stdRun.cancelRun();
    await waitForTerminal(stdRun);
    await service.deleteRun(stdRun.runId);

    const tokSsrRun = await service.createRun({ maxTokens: 200000000 });
    const tokHtmlRes = await fetch(`${baseUrl}/external-play/${encodeURIComponent(tokSsrRun.runId)}`);
    assert.equal(tokHtmlRes.status, 200);
    const tokHtml = await tokHtmlRes.text();
    const tokHudTag = tokHtml.match(/<span id="spectator-token-hud"[^>]*>/);
    assert.ok(tokHudTag && !/\bhidden\b/.test(tokHudTag[0]), "Token 限制局的 #spectator-token-hud 应默认可见");
    assert.ok(tokHtml.includes("0 / 200M"), "Token 限制局初始 HUD 应展示 0 / 200M");
    await tokSsrRun.cancelRun();
    await waitForTerminal(tokSsrRun);
    await service.deleteRun(tokSsrRun.runId);

    // 10. Restart recovery for token_limit & active token usage WAL replay
    console.log("  [Test 10] Server restart recovery for token runs");
    const restartRun = await service.createRun({ maxTokens: 2500 });
    const restartCtrl = await createController(service, "restart-tok-ctrl");
    await service.claimRun(restartCtrl, { model_name: "restart-tok-model" }, "op-restart-tok");
    await service.recordTokenUsage(restartRun.runId, {
      operation_id: "tok-pre-restart",
      event_kind: "turn",
      delta: { input_tokens: 1000, cached_input_tokens: 0, cache_write_tokens: 0, output_tokens: 500, reasoning_tokens: 0, total_tokens: 1500, turn_cost_usd: 0.00155 },
      pricing_source: "catalog",
      api_pricing: SAMPLE_PRICING
    });
    // 追加一条已达上限的 token_usage 记录但未写 finalize_intent（模拟崩溃）
    const crashRecord = {
      journal_seq: restartRun.lastJournalSeq + 1,
      timestamp: new Date().toISOString(),
      run_id: restartRun.runId,
      type: "token_usage",
      operation_id: "tok-crash-limit",
      request_fingerprint: "c".repeat(64),
      runner_id: "pi-runner-crash",
      event_id: restartRun.lastEventId + 1,
      event_kind: "turn",
      delta: { input_tokens: 800, cached_input_tokens: 0, cache_write_tokens: 0, output_tokens: 300, reasoning_tokens: 0, total_tokens: 1100, turn_cost_usd: 0.001 },
      token_usage: {
        ...restartRun.tokenUsage,
        total_tokens: 2600,
        input_tokens: 1800,
        output_tokens: 800,
        turns: 2,
        estimated_cost_usd: 0.00255
      },
      budget_exhausted: true,
      exhausted_reason: "Crashed right after hitting token limit"
    };
    fs.appendFileSync(restartRun.journalPath, `${JSON.stringify(crashRecord)}\n`, "utf8");

    let asyncShutdownNotified = false;
    let asyncShutdownCalls = 0;
    let releaseAsyncShutdown;
    const asyncShutdownGate = new Promise((resolve) => { releaseAsyncShutdown = resolve; });
    service.registerLifecycleListener(async (ev) => {
      if (ev.type === "shutdown" && ev.sync === false) {
        asyncShutdownCalls += 1;
        await asyncShutdownGate;
        asyncShutdownNotified = true;
      }
    });
    // 重入调用 shutdownAsync() 必须共享同一个未完成 Promise，不可提前 resolve
    const p1 = service.shutdownAsync();
    const p2 = service.shutdownAsync();
    assert.strictEqual(p1, p2, "Re-entrant shutdownAsync must return the exact same in-flight promise");
    let secondResolvedEarly = false;
    p2.then(() => { secondResolvedEarly = true; });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(secondResolvedEarly, false, "Second shutdownAsync caller must wait for in-flight cleanup");
    releaseAsyncShutdown();
    await Promise.all([p1, p2]);
    assert.equal(asyncShutdownCalls, 1, "Async shutdown listener must run once");
    assert.equal(asyncShutdownNotified, true, "shutdownAsync must await async lifecycle listeners");
    assert.equal(service.runnerTokens.size, 0, "shutdown must clear runnerTokens");

    const service2 = new ExternalPlayService({ dataHome, port: 0, defaultMaxActions: 256 });
    await service2.initialize({ writeServerJson: false });
    try {
      const recovered = service2.getRun(restartRun.runId);
      assert.ok(recovered);
      await waitForTerminal(recovered);
      assert.equal(recovered.status, "token_limit");
      assert.equal(recovered.tokenUsage.total_tokens, 2600);

      // 验证异步 shutdownAsync() 在途时发生同步 shutdown()（如 process exit 兜底），仍须执行同步停机与核心清理且不重复执行
      let syncFallbackTriggered = false;
      let releaseService2Async;
      const service2AsyncGate = new Promise((resolve) => { releaseService2Async = resolve; });
      service2.registerLifecycleListener(async (ev) => {
        if (ev.type === "shutdown" && ev.sync === false) {
          await service2AsyncGate;
        }
        if (ev.type === "shutdown" && ev.sync === true) {
          syncFallbackTriggered = true;
        }
      });
      const s2AsyncPromise = service2.shutdownAsync();
      await new Promise((r) => setTimeout(r, 10));
      service2.shutdown();
      assert.equal(syncFallbackTriggered, true, "Sync shutdown fallback must run when shutdownAsync is still in flight");
      assert.equal(service2.serviceState, "SHUTDOWN");
      releaseService2Async();
      await s2AsyncPromise;
    } finally {
      service2.shutdown();
    }

    // 11. Leaderboard & Diagnostics (agent-runs.js)
    console.log("  [Test 11] Leaderboard token_limited scope & getRunDiagnostics");
    const origDataHome = process.env.MAZEBENCH_DATA_HOME;
    process.env.MAZEBENCH_DATA_HOME = dataHome;
    try {
      const agentRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mazebench-agent-tok-"));
      try {
        const agentService = createAgentRunService({
          agentEnvironment: () => ({ docker: false, docker_installed: false }),
          ensureDirectory: (dir) => fs.mkdirSync(dir, { recursive: true }),
          getGame: () => ({ id: "maze", name: "Maze", worldMap: { levels: [{ id: "level_HxI" }] } }),
          buildWorlds: { countWorldGems: () => 0 },
          loadJson: (p, fb) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch (_e) { return fb; } },
          rootDir: agentRoot,
          worldMaps: { defaultLevelIdForGame: () => "level_HxI", isMazeWorldLevelId: () => true }
        });

        const summarized = agentService.summarizeRun(runId);
        assert.equal(summarized.status, "stopped");
        assert.equal(summarized.is_token_limited, true);
        assert.equal(summarized.is_time_limited, false);
        assert.equal(summarized.max_actions, null);
        assert.equal(summarized.unlimited, false);
        assert.equal(summarized.max_tokens, 2000);
        assert.equal(summarized.tokens_used, 2100);
        assert.equal(summarized.pricing_source, "catalog");

        const lb = agentService.getLeaderboard();
        assert.ok(lb.token_limited, "Leaderboard must include token_limited scope");
        const tokEntry = lb.token_limited.by_rooms.all_runs.find((item) => item.id === runId);
        assert.ok(tokEntry, "Token-limited run must appear in token_limited leaderboard");
        assert.equal(tokEntry.is_token_limited, true);
        assert.equal(tokEntry.max_actions, null);
        assert.equal(tokEntry.max_tokens, 2000);
        assert.equal(tokEntry.tokens_used, 2100);
        assert.equal(tokEntry.limit_label, "2K");
        assert.equal(lb.standard.by_rooms.all_runs.some((item) => item.id === runId), false, "Token-limited run must be excluded from standard 256 scope");

        const diag = agentService.getRunDiagnostics(runId);
        assert.equal(diag.is_token_limited, true);
        assert.equal(diag.max_tokens, 2000);
        assert.equal(diag.max_actions, null, "Diagnostics must not fall back to max_actions: 256 for token runs");
        assert.equal(diag.token_usage.total_tokens, 2100);
      } finally {
        fs.rmSync(agentRoot, { recursive: true, force: true });
      }
    } finally {
      if (origDataHome === undefined) delete process.env.MAZEBENCH_DATA_HOME;
      else process.env.MAZEBENCH_DATA_HOME = origDataHome;
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (service.serviceState !== "SHUTDOWN") service.shutdown();
    fs.rmSync(dataHome, { recursive: true, force: true });
  }

  console.log("All External Play Token Limit backend tests PASSED!");
}

runTests().catch((err) => {
  console.error("External Play Token Limit backend tests FAILED:", err);
  process.exit(1);
});
