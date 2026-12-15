const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");
const { pathToFileURL } = require("node:url");

const {
  assertIsolatedPath,
  prepareIsolatedEnvironment,
  cleanupIsolatedEnvironment,
  buildSanitizedPiEnv,
  parseTokenAmount,
  parseCliArgs,
  resolvePiInvocation,
  startPiSession,
  runPiSession
} = require("../scripts/maze-pi-runner");
const { PiRunnerManager, RUNNER_STATUSES } = require("../server/pi-runner-manager");

const ROOT_DIR = path.resolve(__dirname, "..");
const GUARD_MODULE_URL = pathToFileURL(path.join(ROOT_DIR, "scripts", "maze-pi-guard-extension.mjs")).href;

function makeMockPiApi() {
  const handlers = new Map();
  const appendedEntries = [];
  return {
    handlers,
    appendedEntries,
    on(eventName, fn) {
      if (!handlers.has(eventName)) handlers.set(eventName, []);
      handlers.get(eventName).push(fn);
    },
    appendEntry(customType, data) {
      appendedEntries.push({ customType, data });
    },
    emit(eventName, event, ctx) {
      const fns = handlers.get(eventName) || [];
      let lastResult;
      for (const fn of fns) {
        lastResult = fn(event, ctx);
      }
      return lastResult;
    }
  };
}

function makeMockCtx(contextTokens = null) {
  let aborted = 0;
  let shutdowns = 0;
  return {
    get aborted() { return aborted; },
    get shutdowns() { return shutdowns; },
    abort() { aborted += 1; },
    shutdown() { shutdowns += 1; },
    getContextUsage() {
      return contextTokens !== null ? { tokens: contextTokens } : null;
    }
  };
}

function createFakePiScript(dir, scriptBody) {
  const scriptPath = path.join(dir, `fake-pi-${Date.now()}-${Math.random().toString(16).slice(2)}.js`);
  fs.writeFileSync(scriptPath, scriptBody, "utf8");
  return scriptPath;
}

async function startMockServer(handler) {
  const server = http.createServer(async (req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    for await (const chunk of req) raw += chunk;
    let body = null;
    if (raw) {
      try { body = JSON.parse(raw); } catch (_err) { body = raw; }
    }
    const url = new URL(req.url, "http://127.0.0.1");
    await handler(req, res, { url, body });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    server,
    port,
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

function sendJson(res, status, data) {
  const text = JSON.stringify(data);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text, "utf8") });
  res.end(text);
}

test("guard extension: cache_warming stop, compaction cancel, 5-path clamping, preflight abort, and tool_call isolation", async () => {
  const guard = await import(GUARD_MODULE_URL);

  // 1. 5 类 provider payload 钳制
  const payload = {
    generation_config: { max_output_tokens: 4096 },
    generationConfig: { maxOutputTokens: 4096 },
    max_output_tokens: 4096,
    max_tokens: 4096,
    max_completion_tokens: 4096
  };
  const clamped = guard.clampProviderPayload(payload, 512);
  assert.equal(clamped.generation_config.max_output_tokens, 512);
  assert.equal(clamped.generationConfig.maxOutputTokens, 512);
  assert.equal(clamped.max_output_tokens, 512);
  assert.equal(clamped.max_tokens, 512);
  assert.equal(clamped.max_completion_tokens, 512);
  // 原对象不被原地破坏
  assert.equal(payload.max_tokens, 4096);

  // 2. 完整生命周期钩子
  const pi = makeMockPiApi();
  const state = guard.registerGuardHandlers(pi, { maxTokens: 2000, initialTokensUsed: 0 });
  const ctx = makeMockCtx(500);

  // cache_warming_decision 恒返 stop
  assert.deepEqual(pi.emit("cache_warming_decision", { action: "warm" }, ctx), { action: "stop" });

  // 非 mcp__mazebench__* 工具一律拦截
  const blockedBash = pi.emit("tool_call", { toolName: "bash", input: { command: "ls" } }, ctx);
  assert.equal(blockedBash.block, true);
  assert.equal(blockedBash.terminate, true);

  // 余额充足时 before_provider_request 钳制输出上限：2000 - 500 - 64 = 1436
  const resPayload = pi.emit("before_provider_request", {
    payload: { generation_config: { max_output_tokens: 65536 }, max_tokens: 8192 }
  }, ctx);
  assert.equal(resPayload.generation_config.max_output_tokens, 1436);
  assert.equal(resPayload.max_tokens, 1436);
  assert.equal(ctx.aborted, 0);

  // thinking.budget_tokens 超过 allowedOutput 时直接预检中止（不抛错）
  const thinkCtx = makeMockCtx(1200);
  // allowedOutput = 2000 - 1200 - 64 = 736 <= thinking.budget_tokens(1024)
  pi.emit("before_provider_request", {
    payload: { max_tokens: 4096, thinking: { budget_tokens: 1024 } }
  }, thinkCtx);
  assert.equal(state.budgetExhausted, true);
  assert.equal(thinkCtx.aborted, 1);
  assert.equal(thinkCtx.shutdowns, 1);
  assert.equal(pi.appendedEntries.length, 1);
  assert.equal(pi.appendedEntries[0].customType, "mazebench_budget_exhausted");

  // 余额耗尽时 compaction 必须被取消
  assert.deepEqual(pi.emit("session_before_compact", { preparation: { tokensBefore: 500 } }, thinkCtx), { cancel: true });

  // 余额耗尽但尚未绑定会话：允许首次 start，但阻断游戏动作
  assert.equal(pi.emit("tool_call", { toolName: "mcp__mazebench__start", input: { model_name: "m" } }, thinkCtx), undefined);
  const blockedMove = pi.emit("tool_call", { toolName: "mcp__mazebench__up", input: {} }, thinkCtx);
  assert.equal(blockedMove.block, true);
  assert.equal(blockedMove.terminate, true);
  assert.match(blockedMove.reason, /token_limit/);

  // start 返回后绑定会话，随后连 start 也不再放行
  pi.emit("tool_result", {
    toolName: "mcp__mazebench__start",
    isError: false,
    content: [{ type: "text", text: JSON.stringify({ run_id: "ext-1", max_tokens: 2000, tokens_used: 0, ended: false }) }]
  }, thinkCtx);
  assert.equal(state.sessionBound, true);
  const blockedSecondStart = pi.emit("tool_call", { toolName: "mcp__mazebench__start", input: { model_name: "m" } }, thinkCtx);
  assert.equal(blockedSecondStart.block, true);
});

test("guard extension: Turn 1 over-budget defers abort until start binds, then blocks actions and shuts down", async () => {
  const guard = await import(GUARD_MODULE_URL);
  const pi = makeMockPiApi();
  const state = guard.registerGuardHandlers(pi, { maxTokens: 1500, initialTokensUsed: 0 });
  const ctx = makeMockCtx(400);

  // Turn 1 assistant 消耗 1800 > 1500 并同时请求调用 mcp__mazebench__start
  pi.emit("message_end", {
    message: {
      role: "assistant",
      content: [{ type: "toolCall", name: "mcp__mazebench__start" }],
      usage: { input: 1000, output: 800, cacheRead: 0, cacheWrite: 0, totalTokens: 1800 }
    }
  }, ctx);
  assert.equal(state.budgetExhausted, true);
  assert.equal(pi.appendedEntries.length, 1);
  // 等待 start 完成认领，尚未立即 abort
  assert.equal(ctx.aborted, 0);

  // start 放行，up 拦截
  assert.equal(pi.emit("tool_call", { toolName: "mcp__mazebench__start" }, ctx), undefined);
  assert.equal(pi.emit("tool_call", { toolName: "mcp__mazebench__right" }, ctx).block, true);

  // start 返回结果后立刻 abort + shutdown
  pi.emit("tool_result", {
    toolName: "mcp__mazebench__start",
    isError: false,
    content: [{ type: "text", text: JSON.stringify({ run_id: "ext-small", max_tokens: 1500, ended: false }) }]
  }, ctx);
  assert.equal(state.sessionBound, true);
  assert.ok(ctx.aborted >= 1);
  assert.ok(ctx.shutdowns >= 1);

  // session_compact 同样计入累计 token
  const pi2 = makeMockPiApi();
  const state2 = guard.registerGuardHandlers(pi2, { maxTokens: 1000, initialTokensUsed: 700, sessionBound: true });
  const ctx2 = makeMockCtx(700);
  pi2.emit("session_compact", { compactionEntry: { usage: { input: 200, output: 150, cacheRead: 0, cacheWrite: 0, totalTokens: 350 } } }, ctx2);
  assert.equal(state2.usedTokens, 1050);
  assert.equal(state2.budgetExhausted, true);
  assert.equal(ctx2.aborted, 1);
});

test("AGENTS.md isolation preflight, trimmed auth.json, clean env, CLI parsing, and .cmd resolution", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mazebench-iso-test-"));
  const dataHome = path.join(tempRoot, "data-home");
  const fakePiAgentDir = path.join(tempRoot, "source-pi-agent");
  fs.mkdirSync(dataHome, { recursive: true });
  fs.mkdirSync(fakePiAgentDir, { recursive: true });

  try {
    // 1. 拒绝仓库内部路径
    assert.throws(
      () => assertIsolatedPath(path.join(ROOT_DIR, "tmp-runner"), ROOT_DIR, ROOT_DIR),
      /inside repository root/i
    );
    // 2. 拒绝 dataHome 之外路径
    assert.throws(
      () => assertIsolatedPath(os.tmpdir(), dataHome, ROOT_DIR),
      /outside data home/i
    );

    // 3. 写入多平台 auth.json & models.json，验证仅裁剪目标 provider
    fs.writeFileSync(
      path.join(fakePiAgentDir, "auth.json"),
      JSON.stringify({
        "google-ai-ultra": { access: "secret-google-token" },
        "openai": { apiKey: "secret-openai-should-not-copy" },
        "anthropic": { apiKey: "secret-anthropic-should-not-copy" }
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(fakePiAgentDir, "models.json"),
      JSON.stringify({
        providers: {
          "google-ai-ultra": { baseUrl: "https://example.invalid" },
          "lmstudio": { baseUrl: "http://127.0.0.1:1234" }
        }
      }),
      "utf8"
    );

    const paths = prepareIsolatedEnvironment({
      runnerId: "pi-iso-1",
      dataHome,
      rootDir: ROOT_DIR,
      serverUrl: "http://127.0.0.1:4321",
      provider: "google-ai-ultra",
      sourcePiAgentDir: fakePiAgentDir
    });

    // workspace 严格为空，agent-dir 在 workspace 之外（兼容 Windows 跨盘符路径）
    assert.deepEqual(fs.readdirSync(paths.workspaceDir), []);
    const relAgentFromWorkspace = path.relative(paths.workspaceDir, paths.agentDir);
    assert.equal(relAgentFromWorkspace.startsWith("..") || path.isAbsolute(relAgentFromWorkspace), true);

    // mcp.json 仅含 mazebench 且关闭 codemode
    const mcpJson = JSON.parse(fs.readFileSync(path.join(paths.agentDir, "mcp.json"), "utf8"));
    assert.equal(mcpJson.autoEnableCodemode, false);
    assert.deepEqual(Object.keys(mcpJson.mcpServers), ["mazebench"]);
    assert.equal(mcpJson.mcpServers.mazebench.exposure, "direct");
    assert.equal(mcpJson.mcpServers.mazebench.env.MAZEBENCH_DATA_HOME, dataHome);

    // settings.json 关闭 cacheWarming 与默认工具
    const settingsJson = JSON.parse(fs.readFileSync(path.join(paths.agentDir, "settings.json"), "utf8"));
    assert.equal(settingsJson.cacheWarming, "off");
    assert.deepEqual(settingsJson.defaultTools, []);

    // auth.json 仅保留目标 provider，不泄露其他平台凭据
    const trimmedAuth = JSON.parse(fs.readFileSync(path.join(paths.agentDir, "auth.json"), "utf8"));
    assert.deepEqual(Object.keys(trimmedAuth), ["google-ai-ultra"]);

    // models.json 仅保留目标 provider
    const trimmedModels = JSON.parse(fs.readFileSync(path.join(paths.agentDir, "models.json"), "utf8"));
    assert.deepEqual(Object.keys(trimmedModels.providers), ["google-ai-ultra"]);

    // guard 扩展被复制进隔离目录（不在 repo 内，兼容 Windows 跨盘符路径）
    assert.ok(fs.existsSync(paths.copiedGuardPath));
    const relGuardFromRepo = path.relative(ROOT_DIR, paths.copiedGuardPath);
    assert.equal(relGuardFromRepo.startsWith("..") || path.isAbsolute(relGuardFromRepo), true);

    // 清理后 agent-dir 与 auth.json 彻底消失
    cleanupIsolatedEnvironment(paths);
    assert.equal(fs.existsSync(paths.agentDir), false);
    assert.equal(fs.existsSync(paths.runnerRoot), false);

    // 4. 环境变量清洗
    const origEnv = { ...process.env };
    process.env.MAZEBENCH_REPO_ROOT = ROOT_DIR;
    process.env.MAZEBENCH_DATA_HOME = dataHome;
    process.env.MAZEBENCH_STATE_FILE = path.join(dataHome, "server.json");
    process.env.MAZEBENCH_LOCAL_MCP_TOKEN = "legacy-token";
    process.env.INIT_CWD = ROOT_DIR;
    try {
      const cleanEnv = buildSanitizedPiEnv({ maxTokens: 5000, initialTokensUsed: 120, isResume: false });
      assert.equal(cleanEnv.MAZEBENCH_REPO_ROOT, undefined);
      assert.equal(cleanEnv.MAZEBENCH_DATA_HOME, undefined);
      assert.equal(cleanEnv.MAZEBENCH_STATE_FILE, undefined);
      assert.equal(cleanEnv.MAZEBENCH_LOCAL_MCP_TOKEN, undefined);
      assert.equal(cleanEnv.INIT_CWD, undefined);
      assert.equal(cleanEnv.PWD, undefined);
      assert.equal(cleanEnv.MAZEBENCH_PI_MAX_TOKENS, "5000");
      assert.equal(cleanEnv.MAZEBENCH_PI_INITIAL_TOKENS_USED, "120");
    } finally {
      Object.assign(process.env, origEnv);
      delete process.env.MAZEBENCH_LOCAL_MCP_TOKEN;
    }

    // 5. Token 解析与 CLI 互斥校验
    assert.equal(parseTokenAmount("200m"), 200_000_000);
    assert.equal(parseTokenAmount("50k"), 50_000);
    assert.equal(parseTokenAmount("1.5m"), 1_500_000);
    assert.equal(parseTokenAmount("2b"), 2_000_000_000);
    assert.throws(() => parseTokenAmount("500"), /between 1000/);
    assert.throws(() => parseCliArgs(["--create", "--resume", "ext-1"]), /mutually exclusive/i);
    assert.throws(() => parseCliArgs(["--price-input", "1.0"]), /Both --price-input and --price-output/i);

    // 6. Windows .cmd shim 解析为 node + cli.js（不使用 shell: true）
    const fakeBinDir = path.join(tempRoot, "fake-bin");
    const fakeCliJs = path.join(fakeBinDir, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
    fs.mkdirSync(path.dirname(fakeCliJs), { recursive: true });
    fs.writeFileSync(fakeCliJs, "// stub\n", "utf8");
    const fakeCmd = path.join(fakeBinDir, "pi.cmd");
    fs.writeFileSync(
      fakeCmd,
      `"%_prog%"  "%dp0%\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\bundle\\cli.js" %*\r\n`,
      "utf8"
    );
    const inv = resolvePiInvocation(fakeCmd);
    assert.equal(inv.command, process.execPath);
    assert.deepEqual(inv.prefixArgs, [fakeCliJs]);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("E2E mock HTTP + fake pi RPC: 403 nonce retry, Turn 1 buffer flush, over-budget token_limit, 0-usage warning, and cleanup", async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mazebench-e2e-pi-"));
  const dataHome = path.join(tempRoot, "data-home");
  const sourcePiDir = path.join(tempRoot, "source-pi");
  fs.mkdirSync(dataHome, { recursive: true });
  fs.mkdirSync(sourcePiDir, { recursive: true });
  fs.writeFileSync(path.join(sourcePiDir, "auth.json"), JSON.stringify({ "google-ai-ultra": { token: "t1" } }), "utf8");

  let activeNonce = "nonce-initial";
  let authAttempts = 0;
  const receivedUsageReports = [];
  let runStatus = "armed";
  let serverTokensUsed = 0;
  const runMaxTokens = 2000;

  const mockServer = await startMockServer(async (req, res, { url, body }) => {
    if (req.method === "POST" && url.pathname === "/api/external-play/runner/session") {
      authAttempts += 1;
      // 首次请求模拟并发 nonce 轮转返回 403 并更新 server.json
      if (authAttempts === 1) {
        activeNonce = "nonce-rotated-2";
        fs.writeFileSync(
          path.join(dataHome, "server.json"),
          JSON.stringify({ url: mockServer.url, instance_id: "srv-test", runner_bootstrap_nonce: activeNonce }),
          "utf8"
        );
        sendJson(res, 403, { error: "Bootstrap nonce rotated", code: "FORBIDDEN" });
        return;
      }
      assert.equal(body.runner_bootstrap_nonce, activeNonce);
      sendJson(res, 200, { runner_token: "run_test_token_123", runner_id: body.runner_id, instance_id: "srv-test" });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/external-play/runs") {
      sendJson(res, 200, {
        active_run_id: "ext-e2e-1",
        runs: [{ run_id: "ext-e2e-1", status: runStatus, max_tokens: runMaxTokens }]
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/external-play/runs/ext-e2e-1/token-usage") {
      assert.equal(req.headers.authorization, "Bearer run_test_token_123");
      receivedUsageReports.push(body);
      serverTokensUsed += body.delta.total_tokens;
      const ended = serverTokensUsed >= runMaxTokens || body.budget_exhausted === true;
      if (ended) runStatus = "token_limit";
      sendJson(res, 200, {
        run_id: "ext-e2e-1",
        status: ended ? "token_limit" : "active",
        ended,
        outcome: ended ? "token_limit" : null,
        max_tokens: runMaxTokens,
        tokens_used: serverTokensUsed,
        tokens_remaining: Math.max(0, runMaxTokens - serverTokensUsed)
      });
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  });

  fs.writeFileSync(
    path.join(dataHome, "server.json"),
    JSON.stringify({ url: mockServer.url, instance_id: "srv-test", runner_bootstrap_nonce: activeNonce }),
    "utf8"
  );

  // 记录 fake pi 实际收到的 argv/cwd/env，并模拟 Turn 1 先 message_end 再 tool_execution_end(start) + 3 轮 0-usage + 超限
  const inspectPath = path.join(tempRoot, "fake-pi-inspect.json");
  const fakePi = createFakePiScript(tempRoot, `
    const fs = require("fs");
    fs.writeFileSync(${JSON.stringify(inspectPath)}, JSON.stringify({
      argv: process.argv.slice(2),
      cwd: process.cwd(),
      envHasRepoRoot: "MAZEBENCH_REPO_ROOT" in process.env,
      envHasDataHome: "MAZEBENCH_DATA_HOME" in process.env,
      envMaxTokens: process.env.MAZEBENCH_PI_MAX_TOKENS
    }));

    let buf = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      buf += chunk;
      if (!buf.includes("\\n")) return;
      // 模拟 Turn 1（尚未认领前产生 token，必须被 runner 缓存直到 start 返回 run_id）
      process.stdout.write(JSON.stringify({
        type: "message_end",
        message: { role: "assistant", stopReason: "toolUse", usage: { input: 600, output: 400, cacheRead: 0, cacheWrite: 0, totalTokens: 1000 } }
      }) + "\\n");
      process.stdout.write(JSON.stringify({
        type: "tool_execution_end",
        toolName: "mcp__mazebench__start",
        isError: false,
        result: { content: [{ type: "text", text: JSON.stringify({ run_id: "ext-e2e-1", max_tokens: 2000, ended: false }) }] }
      }) + "\\n");
      // 连续 3 轮 0-usage 触发告警
      for (let i = 0; i < 3; i++) {
        process.stdout.write(JSON.stringify({
          type: "message_end",
          message: { role: "assistant", stopReason: "toolUse", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 } }
        }) + "\\n");
      }
      // 最终超限轮（1000 + 1200 = 2200 >= 2000）
      process.stdout.write(JSON.stringify({
        type: "message_end",
        message: { role: "assistant", stopReason: "stop", usage: { input: 800, output: 400, cacheRead: 0, cacheWrite: 0, totalTokens: 1200 } }
      }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "agent_settled", aborted: false }) + "\\n");
    });
    process.stdin.on("end", () => process.exit(0));
  `);

  try {
    // 1. --max-tokens 与服务端武装局不一致时在启动 pi 前直接拒绝
    await assert.rejects(
      () => runPiSession({
        dataHome,
        rootDir: ROOT_DIR,
        piBin: fakePi,
        sourcePiAgentDir: sourcePiDir,
        model: "google-ai-ultra/gemini-3.5-flash-lite",
        maxTokens: 9999,
        quiet: true
      }),
      /does not match armed run/i
    );
    assert.equal(fs.existsSync(inspectPath), false);

    // 2. 正常启动（不传 --max-tokens 自动继承 armed 局 2000）
    let capturedPaths = null;
    const logs = [];
    const summary = await runPiSession({
      dataHome,
      rootDir: ROOT_DIR,
      piBin: fakePi,
      sourcePiAgentDir: sourcePiDir,
      model: "google-ai-ultra/gemini-3.5-flash-lite",
      thinking: "low",
      quiet: true,
      onLog: (msg) => logs.push(msg),
      onHandle: (h) => {
        capturedPaths = h;
      }
    });

    assert.ok(authAttempts >= 2, "should retry after 403 nonce rotation");
    assert.equal(summary.run_id, "ext-e2e-1");
    assert.equal(summary.ended, true);
    assert.equal(summary.outcome, "token_limit");
    assert.equal(summary.tokens_used, 2200);
    assert.equal(summary.zero_usage_turns, 3);
    // 第 3 次连续 0-usage 触发过告警日志；第 5 轮非零 token 后 consecutive_zero_usage_turns 归零
    assert.ok(logs.some((m) => m.includes("zero_usage_warning=true")));
    assert.equal(summary.zero_usage_warning, false);

    // Turn 1 缓存的 1000 tokens 必须是第一条上报记录
    assert.equal(receivedUsageReports.length, 5);
    assert.equal(receivedUsageReports[0].delta.total_tokens, 1000);
    assert.equal(receivedUsageReports[0].pricing_source, "catalog");
    assert.equal(receivedUsageReports[4].delta.total_tokens, 1200);
    assert.equal(receivedUsageReports[4].budget_exhausted, true);

    // 验证 pi 进程严格隔离参数
    const inspected = JSON.parse(fs.readFileSync(inspectPath, "utf8"));
    assert.equal(inspected.envHasRepoRoot, false);
    assert.equal(inspected.envHasDataHome, false);
    assert.equal(inspected.envMaxTokens, "2000");
    const relCwdFromRepo = path.relative(ROOT_DIR, inspected.cwd);
    assert.equal(relCwdFromRepo.startsWith("..") || path.isAbsolute(relCwdFromRepo), true);
    assert.ok(inspected.argv.includes("--mode") && inspected.argv.includes("rpc"));
    assert.ok(inspected.argv.includes("--no-builtin-tools"));
    assert.ok(inspected.argv.includes("--no-extensions"));
    assert.ok(inspected.argv.includes("--no-skills"));
    assert.ok(inspected.argv.includes("--no-prompt-templates"));
    assert.ok(inspected.argv.includes("--no-context-files"));
    assert.ok(inspected.argv.includes("--no-approve"));
    assert.ok(inspected.argv.includes("builtin:mcp"));
    assert.ok(inspected.argv.includes("mcp__mazebench__*"));
    // CLI 参数中不得出现仓库根目录路径
    for (const arg of inspected.argv) {
      assert.equal(arg.includes(ROOT_DIR), false, `CLI arg leaked repo path: ${arg}`);
    }

    // 退出后临时 agent-dir（含 auth.json）必须已彻底删除
    const pathsAfter = capturedPaths.getPaths();
    assert.equal(fs.existsSync(pathsAfter.agentDir), false);
    assert.equal(fs.existsSync(pathsAfter.runnerRoot), false);
  } finally {
    await mockServer.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("E2E --resume flow: syncs token-budget, waits on pending_approval without burning tokens, resumes after approval", async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mazebench-resume-pi-"));
  const dataHome = path.join(tempRoot, "data-home");
  fs.mkdirSync(dataHome, { recursive: true });

  let resumeRequestStatus = "pending_approval";
  let pollCount = 0;
  let serverTokensUsed = 1200;
  const maxTokens = 5000;

  const mockServer = await startMockServer(async (req, res, { url, body }) => {
    if (req.method === "POST" && url.pathname === "/api/external-play/runner/session") {
      sendJson(res, 200, { runner_token: "run_resume_tok", runner_id: body.runner_id, instance_id: "srv-r" });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/external-play/runs/ext-res-1/token-budget") {
      assert.equal(req.headers.authorization, "Bearer run_resume_tok");
      sendJson(res, 200, {
        run_id: "ext-res-1",
        status: "active",
        ended: false,
        outcome: null,
        max_tokens: maxTokens,
        tokens_used: serverTokensUsed,
        tokens_remaining: maxTokens - serverTokensUsed,
        token_budget_exhausted: false
      });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/external-play/runner/resume-requests/req-approve-1") {
      assert.equal(req.headers.authorization, "Bearer run_resume_tok");
      pollCount += 1;
      if (pollCount >= 2) resumeRequestStatus = "approved";
      sendJson(res, 200, {
        request_id: "req-approve-1",
        run_id: "ext-res-1",
        status: resumeRequestStatus
      });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/external-play/runs/ext-res-1/token-usage") {
      serverTokensUsed += body.delta.total_tokens;
      sendJson(res, 200, {
        run_id: "ext-res-1",
        status: "active",
        ended: false,
        outcome: null,
        max_tokens: maxTokens,
        tokens_used: serverTokensUsed,
        tokens_remaining: maxTokens - serverTokensUsed
      });
      return;
    }
    sendJson(res, 404, { error: "Not found" });
  });

  fs.writeFileSync(
    path.join(dataHome, "server.json"),
    JSON.stringify({ url: mockServer.url, instance_id: "srv-r", runner_bootstrap_nonce: "nonce-r" }),
    "utf8"
  );

  // fake pi：首次 prompt 返回 pending_approval + agent_settled；收到二次 prompt 后附着并结束
  const promptCountFile = path.join(tempRoot, "prompts.json");
  const fakePi = createFakePiScript(tempRoot, `
    const fs = require("fs");
    const prompts = [];
    let buf = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf("\\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const cmd = JSON.parse(line);
        if (cmd.type !== "prompt") continue;
        prompts.push({ message: cmd.message, initialUsedEnv: process.env.MAZEBENCH_PI_INITIAL_TOKENS_USED });
        fs.writeFileSync(${JSON.stringify(promptCountFile)}, JSON.stringify(prompts));
        if (prompts.length === 1) {
          process.stdout.write(JSON.stringify({
            type: "tool_execution_end",
            toolName: "mcp__mazebench__resume",
            isError: false,
            result: { content: [{ type: "text", text: JSON.stringify({ status: "pending_approval", request_id: "req-approve-1", run_id: "ext-res-1", review_url: "/external-play" }) }] }
          }) + "\\n");
          process.stdout.write(JSON.stringify({ type: "agent_settled", aborted: false }) + "\\n");
        } else {
          process.stdout.write(JSON.stringify({
            type: "tool_execution_end",
            toolName: "mcp__mazebench__resume",
            isError: false,
            result: { content: [{ type: "text", text: JSON.stringify({ run_id: "ext-res-1", status: "active", ended: false }) }] }
          }) + "\\n");
          process.stdout.write(JSON.stringify({
            type: "message_end",
            message: { role: "assistant", stopReason: "stop", usage: { input: 200, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 300 } }
          }) + "\\n");
          process.stdout.write(JSON.stringify({
            type: "tool_execution_end",
            toolName: "mcp__mazebench__up",
            isError: false,
            result: { content: [{ type: "text", text: JSON.stringify({ ended: true, outcome: "won" }) }] }
          }) + "\\n");
          process.stdout.write(JSON.stringify({ type: "agent_settled", aborted: false }) + "\\n");
        }
      }
    });
    process.stdin.on("end", () => process.exit(0));
  `);

  try {
    const res = await runPiSession({
      dataHome,
      rootDir: ROOT_DIR,
      piBin: fakePi,
      model: "google-ai-ultra/gemini-3.5-flash-lite",
      resumeRunId: "ext-res-1",
      resumePollIntervalMs: 60,
      quiet: true
    });

    assert.equal(res.run_id, "ext-res-1");
    assert.equal(res.ended, true);
    assert.equal(res.outcome, "won");
    assert.equal(res.tokens_used, 1500); // 1200 历史同步 + 300 新消耗
    assert.ok(pollCount >= 2);

    const recordedPrompts = JSON.parse(fs.readFileSync(promptCountFile, "utf8"));
    assert.equal(recordedPrompts.length, 2);
    assert.equal(recordedPrompts[0].initialUsedEnv, "1200");
  } finally {
    await mockServer.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("PiRunnerManager: listModels, launch validation, dynamic config lookup, stopRunner 404, and stopAllSync cleanup", async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mazebench-mgr-test-"));
  const initialDataHome = path.join(tempRoot, "initial-home");
  const updatedDataHome = path.join(tempRoot, "updated-home");
  const sourcePiDir = path.join(tempRoot, "source-pi");
  fs.mkdirSync(initialDataHome, { recursive: true });
  fs.mkdirSync(updatedDataHome, { recursive: true });
  fs.mkdirSync(sourcePiDir, { recursive: true });
  fs.writeFileSync(path.join(sourcePiDir, "auth.json"), JSON.stringify({ "google-ai-ultra": { token: "mgr-secret" } }), "utf8");

  // fake pi：支持 --version、--list-models 与长驻 --mode rpc
  const fakePi = createFakePiScript(tempRoot, `
    const args = process.argv.slice(2);
    if (args.includes("--version")) {
      process.stdout.write("1.9.1-test\\n");
      process.exit(0);
    }
    if (args.includes("--list-models")) {
      process.stdout.write("provider         model                  context  max-out  thinking  images\\n");
      process.stdout.write("google-ai-ultra  gemini-3.5-flash-lite  1.0M     65.5K    yes       yes\\n");
      process.exit(0);
    }
    // 长驻等待被 stopRunner 或 stopAllSync 停止
    process.stdin.resume();
    process.stdin.on("end", () => process.exit(0));
  `);

  // 1. 不存在的 piBin -> available: false，不抛 500
  const mockExternalPlay = {
    dataHome: initialDataHome,
    serverHost: "127.0.0.1",
    serverPort: 3111,
    activeRunId: "ext-mgr-1",
    activeGroupId: null,
    claimableRunIds: ["ext-mgr-1"],
    getRun(id) {
      if (id === "ext-mgr-1") return { runId: "ext-mgr-1", status: "armed", maxTokens: 50000, manifest: { max_tokens: 50000 } };
      if (id === "ext-old") return { runId: "ext-old", status: "active", maxTokens: 50000 };
      return null;
    },
    getGroup(id) {
      if (id === "grp-mgr-1") return { group_id: "grp-mgr-1", common_config: { max_tokens: 100000 } };
      return null;
    },
    async recordTokenUsage() {
      return { ended: false };
    }
  };

  try {
    const missingMgr = new PiRunnerManager({
      externalPlay: mockExternalPlay,
      rootDir: ROOT_DIR,
      piBin: path.join(tempRoot, "definitely-missing-pi.js")
    });
    const missingRes = await missingMgr.listModels();
    assert.equal(missingRes.available, false);
    assert.deepEqual(missingRes.models, []);

    // 2. 正常 PiRunnerManager：构造后动态修改 dataHome/serverPort 验证不缓存旧值
    const mgr = new PiRunnerManager({
      externalPlay: mockExternalPlay,
      rootDir: ROOT_DIR,
      piBin: fakePi,
      sourcePiAgentDir: sourcePiDir
    });
    mockExternalPlay.dataHome = updatedDataHome;
    mockExternalPlay.serverPort = 4567;

    const listed = await mgr.listModels();
    assert.equal(listed.available, true);
    assert.equal(listed.pi_version, "1.9.1-test");
    assert.equal(listed.models.length, 1);
    assert.equal(listed.models[0].id, "google-ai-ultra/gemini-3.5-flash-lite");
    assert.equal(listed.models[0].pricing_source, "catalog");

    // 3. 校验 404 / 409 错误码
    await assert.rejects(
      () => mgr.launch({ targetType: "run", targetId: "ext-missing", seats: [{ model: "google-ai-ultra/gemini-3.5-flash-lite" }] }),
      (err) => err.status === 404 && err.code === "NOT_FOUND"
    );
    await assert.rejects(
      () => mgr.launch({ targetType: "run", targetId: "ext-old", seats: [{ model: "google-ai-ultra/gemini-3.5-flash-lite" }] }),
      (err) => err.status === 409 && err.code === "CONFLICT"
    );
    await assert.rejects(
      () => mgr.stopRunner("pi-nonexistent"),
      (err) => err.status === 404 && err.code === "NOT_FOUND"
    );

    // 4. 启动单局 runner
    const launchRes = await mgr.launch({
      targetType: "run",
      targetId: "ext-mgr-1",
      seats: [{ model: "google-ai-ultra/gemini-3.5-flash-lite", thinking: "low" }]
    });
    assert.equal(launchRes.target_type, "run");
    assert.equal(launchRes.launched.length, 1);
    const runnerId = launchRes.launched[0].runner_id;
    assert.ok(RUNNER_STATUSES.includes(launchRes.launched[0].status));

    // 等待子进程进入 running 且在 updatedDataHome 下创建隔离目录
    const deadline = Date.now() + 4000;
    let runnerPaths = null;
    while (Date.now() < deadline) {
      const st = mgr.getStatus({ runId: "ext-mgr-1" });
      if (st.runners[0]?.status === "running" && st.runners[0]?.pid) {
        runnerPaths = mgr.runners.get(runnerId).handle.getPaths();
        break;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.ok(runnerPaths, "runner should reach running state");
    assert.ok(runnerPaths.agentDir.startsWith(updatedDataHome), "must read updated dataHome dynamically");
    assert.ok(fs.existsSync(path.join(runnerPaths.agentDir, "auth.json")));

    // 5. 同 run 重复启动报 409 RUNNER_ALREADY_ACTIVE
    await assert.rejects(
      () => mgr.launch({ targetType: "run", targetId: "ext-mgr-1", seats: [{ model: "google-ai-ultra/gemini-3.5-flash-lite" }] }),
      (err) => err.status === 409 && err.code === "RUNNER_ALREADY_ACTIVE"
    );

    // 6. stopAllSync 同步终止子进程并删除临时 agent-dir（含 auth.json），且后续 promise 拒绝不得覆写为 failed
    mgr.stopAllSync();
    assert.equal(fs.existsSync(runnerPaths.agentDir), false);
    assert.equal(mgr.getStatus({ runId: "ext-mgr-1" }).runners[0].status, "stopped");
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(mgr.getStatus({ runId: "ext-mgr-1" }).runners[0].status, "stopped");
    assert.equal(mgr.getStatus({ runId: "ext-mgr-1" }).runners[0].error, null);

    // 7. Group 席位数量不匹配报 409 CONFLICT
    mockExternalPlay.activeGroupId = "grp-mgr-1";
    mockExternalPlay.claimableRunIds = ["ext-g1", "ext-g2"];
    await assert.rejects(
      () => mgr.launch({
        targetType: "group",
        targetId: "grp-mgr-1",
        seats: [{ model: "google-ai-ultra/gemini-3.5-flash-lite" }]
      }),
      (err) => err.status === 409 && err.code === "CONFLICT"
    );
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("Real-server --resume integration: runner polls /runner/resume-requests/:id cleanly across approval and superseded states", async () => {
  const { ExternalPlayService } = require("../server/external-play");
  const { createServerApp } = require("../server/app");

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mb-pi-real-resume-"));
  const dataHome = path.join(tempRoot, "data-home");
  fs.mkdirSync(dataHome, { recursive: true });

  const service = new ExternalPlayService({ dataHome, port: 0, defaultMaxActions: 256 });
  await service.initialize({ writeServerJson: false });
  const app = createServerApp({ externalPlay: service });
  const server = http.createServer(app.createRequestHandler());

  await new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      service.publishListeningPort(server.address().port);
      resolve();
    });
  });

  try {
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // 1. 创建真实 Token 局并认领 + 记入初始 2000 tokens
    const run = await service.createRun({ maxTokens: 10000 });
    const origSess = await service.handleControllerSession(service.mcpBootstrapNonce, { name: "orig-cli" });
    const origCtrl = service.validateControllerToken(`Bearer ${origSess.controller_token}`);
    await service.claimRun(origCtrl, { model_name: "gemini-3.5-flash-lite" }, "op-claim-real-resume");
    await service.recordTokenUsage(run.runId, {
      operation_id: "tok-init-real-resume",
      event_kind: "turn",
      delta: {
        input_tokens: 1500,
        cached_input_tokens: 0,
        cache_write_tokens: 0,
        output_tokens: 500,
        reasoning_tokens: 100,
        total_tokens: 2000,
        turn_cost_usd: 0.0017
      },
      pricing_source: "catalog",
      api_pricing: { model: "gemini-3.5-flash-lite", provider: "google", input: 0.3, output: 2.5, cache_read: 0.03, cache_write: 0 },
      budget_exhausted: false,
      exhausted_reason: null
    });

    // 2. 创建真实 resume 申请
    const newSess = await service.handleControllerSession(service.mcpBootstrapNonce, { name: "pi-resume-cli" });
    const newCtrl = service.validateControllerToken(`Bearer ${newSess.controller_token}`);
    const resumePending = await service.createResumeRequest(newCtrl, run.runId);
    const requestId = resumePending.request_id;
    assert.equal(service.getResumeRequests().length, 1);

    // 验证未鉴权访问 /runner/resume-requests/:id 返回 401
    const unauthRes = await fetch(`${baseUrl}/api/external-play/runner/resume-requests/${encodeURIComponent(requestId)}`);
    assert.equal(unauthRes.status, 401);

    // 3. fake pi 首次 prompt 返回真实 request_id 的 pending_approval，审批后收到二次 prompt 并完成
    const promptsFile = path.join(tempRoot, "real-resume-prompts.json");
    const fakePi = createFakePiScript(tempRoot, `
      const fs = require("fs");
      const prompts = [];
      let buf = "";
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf("\\n")) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const cmd = JSON.parse(line);
          if (cmd.type !== "prompt") continue;
          prompts.push({ message: cmd.message, initialUsedEnv: process.env.MAZEBENCH_PI_INITIAL_TOKENS_USED });
          fs.writeFileSync(${JSON.stringify(promptsFile)}, JSON.stringify(prompts));
          if (prompts.length === 1) {
            process.stdout.write(JSON.stringify({
              type: "tool_execution_end",
              toolName: "mcp__mazebench__resume",
              isError: false,
              result: { content: [{ type: "text", text: JSON.stringify({ status: "pending_approval", request_id: ${JSON.stringify(requestId)}, run_id: ${JSON.stringify(run.runId)}, review_url: "/external-play" }) }] }
            }) + "\\n");
            process.stdout.write(JSON.stringify({ type: "agent_settled", aborted: false }) + "\\n");
          } else {
            process.stdout.write(JSON.stringify({
              type: "message_end",
              message: { role: "assistant", stopReason: "stop", usage: { input: 200, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 300 } }
            }) + "\\n");
            process.stdout.write(JSON.stringify({
              type: "tool_execution_end",
              toolName: "mcp__mazebench__up",
              isError: false,
              result: { content: [{ type: "text", text: JSON.stringify({ ended: true, outcome: "won" }) }] }
            }) + "\\n");
            process.stdout.write(JSON.stringify({ type: "agent_settled", aborted: false }) + "\\n");
          }
        }
      });
      process.stdin.on("end", () => process.exit(0));
    `);

    // 180ms 后通过真实 approveResumeRequest 批准（此时 getResumeRequests() 将变为空数组！）
    setTimeout(async () => {
      try {
        await service.approveResumeRequest(requestId, { force: true });
      } catch (_err) {}
    }, 180);

    const res = await runPiSession({
      dataHome,
      rootDir: ROOT_DIR,
      piBin: fakePi,
      model: "google-ai-ultra/gemini-3.5-flash-lite",
      resumeRunId: run.runId,
      resumePollIntervalMs: 50,
      quiet: true
    });

    assert.equal(service.getResumeRequests().length, 0, "获批后待审批列表为空");
    const runnerStatus = service.getResumeRequestStatusForRunner(requestId);
    assert.deepEqual(Object.keys(runnerStatus).sort(), ["request_id", "run_id", "status"]);
    assert.equal(runnerStatus.status, "approved");

    const prompts = JSON.parse(fs.readFileSync(promptsFile, "utf8"));
    assert.equal(prompts.length, 2, "真实服务端审批通过后 runner 必须向 pi 发送二次续跑 prompt");
    assert.equal(prompts[0].initialUsedEnv, "2000");
    assert.equal(res.status, "completed");
    assert.equal(run.tokenUsage.total_tokens, 2300);

    // 4. 验证 superseded 状态不会卡死，runner 会正常收口退出
    const ctrlA = service.validateControllerToken(`Bearer ${(await service.handleControllerSession(service.mcpBootstrapNonce, { name: "cli-a" })).controller_token}`);
    const ctrlB = service.validateControllerToken(`Bearer ${(await service.handleControllerSession(service.mcpBootstrapNonce, { name: "cli-b" })).controller_token}`);
    const reqA = await service.createResumeRequest(ctrlA, run.runId);
    const reqB = await service.createResumeRequest(ctrlB, run.runId);
    await service.approveResumeRequest(reqB.request_id, { force: true });
    assert.equal(service.getResumeRequestStatusForRunner(reqA.request_id).status, "superseded");

    const supersededPi = createFakePiScript(tempRoot, `
      let buf = "";
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf("\\n")) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const cmd = JSON.parse(line);
          if (cmd.type === "prompt") {
            process.stdout.write(JSON.stringify({
              type: "tool_execution_end",
              toolName: "mcp__mazebench__resume",
              isError: false,
              result: { content: [{ type: "text", text: JSON.stringify({ status: "pending_approval", request_id: ${JSON.stringify(reqA.request_id)}, run_id: ${JSON.stringify(run.runId)}, review_url: "/external-play" }) }] }
            }) + "\\n");
            process.stdout.write(JSON.stringify({ type: "agent_settled", aborted: false }) + "\\n");
          }
        }
      });
      process.stdin.on("end", () => process.exit(0));
    `);

    const supRes = await runPiSession({
      dataHome,
      rootDir: ROOT_DIR,
      piBin: supersededPi,
      model: "google-ai-ultra/gemini-3.5-flash-lite",
      resumeRunId: run.runId,
      resumePollIntervalMs: 40,
      quiet: true
    });
    assert.equal(supRes.status, "completed");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    service.shutdown();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("Startup stop() race: cancelling during in-flight auth or pre-spawn HTTP neither creates orphaned runs nor leaks auth.json", async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mb-pi-stop-race-"));
  const dataHome = path.join(tempRoot, "data-home");
  const sourcePiDir = path.join(tempRoot, "source-pi");
  fs.mkdirSync(dataHome, { recursive: true });
  fs.mkdirSync(sourcePiDir, { recursive: true });
  fs.writeFileSync(
    path.join(sourcePiDir, "auth.json"),
    JSON.stringify({ "google-ai-ultra": { type: "oauth", access: "secret-never-leak" } }),
    "utf8"
  );

  let createRunCalls = 0;
  let authRequestStarted;
  const authStartedPromise = new Promise((resolve) => { authRequestStarted = resolve; });
  let releaseAuth;
  const authGate = new Promise((resolve) => { releaseAuth = resolve; });

  let runsRequestStarted;
  const runsStartedPromise = new Promise((resolve) => { runsRequestStarted = resolve; });
  let releaseRuns;
  const runsGate = new Promise((resolve) => { releaseRuns = resolve; });

  let delayAuth = true;
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", async () => {
      const send = (status, body) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (req.method === "POST" && req.url === "/api/external-play/runner/session") {
        if (delayAuth) {
          authRequestStarted();
          await authGate;
        }
        return send(200, { runner_token: "run_stop_race_tok", runner_id: "race-runner" });
      }
      if (req.method === "POST" && req.url === "/api/external-play/runs") {
        createRunCalls += 1;
        return send(201, { run_id: "ext-orphaned-should-not-exist", max_tokens: 5000 });
      }
      if (req.method === "GET" && req.url === "/api/external-play/runs") {
        runsRequestStarted();
        await runsGate;
        return send(200, { active_run_id: null, runs: [] });
      }
      return send(404, { error: "not found" });
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  fs.writeFileSync(
    path.join(dataHome, "server.json"),
    JSON.stringify({ url: `http://127.0.0.1:${port}`, instance_id: "srv-stop-race", runner_bootstrap_nonce: "nonce-stop-race" }),
    "utf8"
  );

  try {
    const fakePi = createFakePiScript(tempRoot, "process.exit(0);");

    // 场景 A：authenticateRunnerSession 在途时调用 stop()，不得建局、不得写入 auth.json
    const handleA = startPiSession({
      dataHome,
      rootDir: ROOT_DIR,
      sourcePiAgentDir: sourcePiDir,
      piBin: fakePi,
      model: "google-ai-ultra/gemini-3.5-flash-lite",
      create: true,
      maxTokens: 5000,
      quiet: true
    });
    await authStartedPromise;
    await handleA.stop();
    releaseAuth();
    const resA = await handleA.promise;
    assert.equal(resA.status, "stopped");
    assert.equal(createRunCalls, 0, "stop() during auth must prevent orphaned createRun");
    assert.equal(handleA.getPaths(), null, "stop() before prepareIsolatedEnvironment must not create agent-dir");

    // 场景 B：GET /api/external-play/runs 在途时调用 stop()，不得进入 prepareIsolatedEnvironment 泄露 auth.json
    delayAuth = false;
    const handleB = startPiSession({
      dataHome,
      rootDir: ROOT_DIR,
      sourcePiAgentDir: sourcePiDir,
      piBin: fakePi,
      model: "google-ai-ultra/gemini-3.5-flash-lite",
      quiet: true
    });
    await runsStartedPromise;
    await handleB.stop();
    releaseRuns();
    const resB = await handleB.promise;
    assert.equal(resB.status, "stopped");
    assert.equal(handleB.getPaths(), null, "stop() during pre-spawn GET /runs must not write auth.json");

    const piRunnersRoot = path.join(dataHome, "external-runs", "_pi-runners");
    const leftovers = fs.existsSync(piRunnersRoot) ? fs.readdirSync(piRunnersRoot) : [];
    assert.deepEqual(leftovers, [], "No _pi-runners directories or auth.json may remain on disk");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("agent_settled auto-continue: nudges active run, resets counter after tool progress, and stops on server ended", async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mb-pi-nudge-ok-"));
  const dataHome = path.join(tempRoot, "data-home");
  const sourcePiDir = path.join(tempRoot, "pi-agent");
  fs.mkdirSync(dataHome, { recursive: true });
  fs.mkdirSync(sourcePiDir, { recursive: true });
  fs.writeFileSync(path.join(sourcePiDir, "auth.json"), JSON.stringify({ "google-ai-ultra": { access: "tok" } }), "utf8");

  let totalUsed = 0;
  let serverEnded = false;
  const budgetChecks = [];
  const mockServer = await startMockServer((req, res, { body }) => {
    if (req.method === "POST" && req.url === "/api/external-play/runner/session") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ runner_token: "run_nudge_tok", runner_id: "runner-nudge-1", instance_id: "srv-nudge" }));
      return;
    }
    if (req.method === "GET" && req.url === "/api/external-play/runs") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ active_run_id: "ext-nudge-1", runs: [{ run_id: "ext-nudge-1", max_tokens: 5000 }] }));
      return;
    }
    if (req.method === "POST" && req.url === "/api/external-play/runs/ext-nudge-1/token-usage") {
      totalUsed += Number(body?.delta?.total_tokens || 0);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ run_id: "ext-nudge-1", ended: serverEnded, outcome: serverEnded ? "won" : null, tokens_used: totalUsed }));
      return;
    }
    if (req.method === "GET" && req.url === "/api/external-play/runs/ext-nudge-1/token-budget") {
      budgetChecks.push({ totalUsed, serverEnded });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        run_id: "ext-nudge-1",
        status: serverEnded ? "won" : "active",
        ended: serverEnded,
        outcome: serverEnded ? "won" : null,
        max_tokens: 5000,
        tokens_used: totalUsed,
        tokens_remaining: Math.max(0, 5000 - totalUsed),
        token_budget_exhausted: totalUsed >= 5000
      }));
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });

  fs.writeFileSync(
    path.join(dataHome, "server.json"),
    JSON.stringify({ url: mockServer.url, instance_id: "srv-nudge", runner_bootstrap_nonce: "nonce-nudge" }),
    "utf8"
  );

  const promptsFile = path.join(tempRoot, "prompts.json");
  const fakePi = createFakePiScript(tempRoot, `
    const fs = require("fs");
    const prompts = [];
    let buf = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf("\\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const cmd = JSON.parse(line);
        if (cmd.type !== "prompt") continue;
        prompts.push(cmd.message);
        fs.writeFileSync(${JSON.stringify(promptsFile)}, JSON.stringify(prompts));
        if (prompts.length === 1) {
          // 首次认领后输出纯文本总结触发 agent_settled（此时仅用 500/5000 tokens）
          process.stdout.write(JSON.stringify({
            type: "tool_execution_end",
            toolName: "mcp__mazebench__start",
            isError: false,
            result: { content: [{ type: "text", text: JSON.stringify({ run_id: "ext-nudge-1", max_tokens: 5000, ended: false }) }] }
          }) + "\\n");
          process.stdout.write(JSON.stringify({
            type: "message_end",
            message: { role: "assistant", stopReason: "stop", usage: { input: 400, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 500 } }
          }) + "\\n");
          process.stdout.write(JSON.stringify({ type: "agent_settled", aborted: false }) + "\\n");
        } else if (prompts.length === 2) {
          // 收到第 1 次续推后调用游戏工具（重置连续计数），随后再次早退
          process.stdout.write(JSON.stringify({
            type: "tool_execution_end",
            toolName: "mcp__mazebench__up",
            isError: false,
            result: { content: [{ type: "text", text: JSON.stringify({ ended: false }) }] }
          }) + "\\n");
          process.stdout.write(JSON.stringify({
            type: "message_end",
            message: { role: "assistant", stopReason: "stop", usage: { input: 300, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 400 } }
          }) + "\\n");
          process.stdout.write(JSON.stringify({ type: "agent_settled", aborted: false }) + "\\n");
        } else if (prompts.length === 3) {
          // 收到第 2 次续推后正常通关结束
          process.stdout.write(JSON.stringify({
            type: "message_end",
            message: { role: "assistant", stopReason: "stop", usage: { input: 200, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 300 } }
          }) + "\\n");
          process.stdout.write(JSON.stringify({
            type: "tool_execution_end",
            toolName: "mcp__mazebench__right",
            isError: false,
            result: { content: [{ type: "text", text: JSON.stringify({ ended: true, outcome: "won" }) }] }
          }) + "\\n");
          process.stdout.write(JSON.stringify({ type: "agent_settled", aborted: false }) + "\\n");
        }
      }
    });
    process.stdin.on("end", () => process.exit(0));
  `);

  try {
    // 故意把连续上限设为 1，验证第 2 轮调用工具后连续计数已清零，才能成功触发第 2 次续推
    const res = await runPiSession({
      dataHome,
      rootDir: ROOT_DIR,
      sourcePiAgentDir: sourcePiDir,
      piBin: fakePi,
      model: "google-ai-ultra/gemini-3.5-flash-lite",
      maxConsecutiveIdleNudges: 1,
      maxTotalIdleNudges: 5,
      quiet: true
    });
    assert.equal(res.ended, true);
    assert.equal(res.outcome, "won");
    assert.equal(res.tokens_used, 1200);
    const prompts = JSON.parse(fs.readFileSync(promptsFile, "utf8"));
    assert.equal(prompts.length, 3, "Expected initial prompt + 2 auto-continue nudges");
    assert.match(prompts[1], /ended=false/);
    assert.match(prompts[1], /4,500 tokens remaining/);
    assert.match(prompts[2], /4,100 tokens remaining/);
    assert.equal(budgetChecks.length, 2, "Must query server token-budget before each nudge");
  } finally {
    await mockServer.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("agent_settled auto-continue caps consecutive nudges and never nudges on error or budget_exhausted", async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mb-pi-nudge-cap-"));
  const dataHome = path.join(tempRoot, "data-home");
  const sourcePiDir = path.join(tempRoot, "pi-agent");
  fs.mkdirSync(dataHome, { recursive: true });
  fs.mkdirSync(sourcePiDir, { recursive: true });
  fs.writeFileSync(path.join(sourcePiDir, "auth.json"), JSON.stringify({ "google-ai-ultra": { access: "tok" } }), "utf8");

  let totalUsed = 0;
  const mockServer = await startMockServer((req, res, { body }) => {
    if (req.method === "POST" && req.url === "/api/external-play/runner/session") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ runner_token: "run_cap_tok", runner_id: "runner-cap-1", instance_id: "srv-cap" }));
      return;
    }
    if (req.method === "GET" && req.url === "/api/external-play/runs") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ active_run_id: "ext-cap-1", runs: [{ run_id: "ext-cap-1", max_tokens: 10000 }] }));
      return;
    }
    if (req.method === "POST" && req.url === "/api/external-play/runs/ext-cap-1/token-usage") {
      totalUsed += Number(body?.delta?.total_tokens || 0);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ run_id: "ext-cap-1", ended: Boolean(body?.budget_exhausted), outcome: body?.budget_exhausted ? "token_limit" : null, tokens_used: totalUsed }));
      return;
    }
    if (req.method === "GET" && req.url === "/api/external-play/runs/ext-cap-1/token-budget") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        run_id: "ext-cap-1",
        status: "active",
        ended: false,
        outcome: null,
        max_tokens: 10000,
        tokens_used: totalUsed,
        tokens_remaining: Math.max(0, 10000 - totalUsed),
        token_budget_exhausted: false
      }));
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });

  fs.writeFileSync(
    path.join(dataHome, "server.json"),
    JSON.stringify({ url: mockServer.url, instance_id: "srv-cap", runner_bootstrap_nonce: "nonce-cap" }),
    "utf8"
  );

  // 场景 A：模型连续输出纯文本不调工具，超过 maxConsecutiveIdleNudges=2 后自动停机防死循环
  const promptsCapFile = path.join(tempRoot, "prompts-cap.json");
  const fakePiCap = createFakePiScript(tempRoot, `
    const fs = require("fs");
    const prompts = [];
    let buf = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf("\\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const cmd = JSON.parse(line);
        if (cmd.type !== "prompt") continue;
        prompts.push(cmd.message);
        fs.writeFileSync(${JSON.stringify(promptsCapFile)}, JSON.stringify(prompts));
        if (prompts.length === 1) {
          process.stdout.write(JSON.stringify({
            type: "tool_execution_end",
            toolName: "mcp__mazebench__start",
            isError: false,
            result: { content: [{ type: "text", text: JSON.stringify({ run_id: "ext-cap-1", max_tokens: 10000, ended: false }) }] }
          }) + "\\n");
        }
        process.stdout.write(JSON.stringify({
          type: "message_end",
          message: { role: "assistant", stopReason: "stop", usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150 } }
        }) + "\\n");
        process.stdout.write(JSON.stringify({ type: "agent_settled", aborted: false }) + "\\n");
      }
    });
    process.stdin.on("end", () => process.exit(0));
  `);

  // 场景 B：遇到 stopReason="error" 时绝对不续推
  const promptsErrFile = path.join(tempRoot, "prompts-err.json");
  const fakePiErr = createFakePiScript(tempRoot, `
    const fs = require("fs");
    const prompts = [];
    let buf = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf("\\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const cmd = JSON.parse(line);
        if (cmd.type !== "prompt") continue;
        prompts.push(cmd.message);
        fs.writeFileSync(${JSON.stringify(promptsErrFile)}, JSON.stringify(prompts));
        process.stdout.write(JSON.stringify({
          type: "tool_execution_end",
          toolName: "mcp__mazebench__start",
          isError: false,
          result: { content: [{ type: "text", text: JSON.stringify({ run_id: "ext-cap-1", max_tokens: 10000, ended: false }) }] }
        }) + "\\n");
        process.stdout.write(JSON.stringify({
          type: "message_end",
          message: { role: "assistant", stopReason: "error", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 } }
        }) + "\\n");
        process.stdout.write(JSON.stringify({ type: "agent_settled", aborted: false }) + "\\n");
      }
    });
    process.stdin.on("end", () => process.exit(0));
  `);

  try {
    const resCap = await runPiSession({
      dataHome,
      rootDir: ROOT_DIR,
      sourcePiAgentDir: sourcePiDir,
      piBin: fakePiCap,
      model: "google-ai-ultra/gemini-3.5-flash-lite",
      maxConsecutiveIdleNudges: 2,
      maxTotalIdleNudges: 10,
      quiet: true
    });
    assert.equal(resCap.ended, false);
    const capPrompts = JSON.parse(fs.readFileSync(promptsCapFile, "utf8"));
    assert.equal(capPrompts.length, 3, "Must stop after 1 initial prompt + 2 consecutive nudges");

    const resErr = await runPiSession({
      dataHome,
      rootDir: ROOT_DIR,
      sourcePiAgentDir: sourcePiDir,
      piBin: fakePiErr,
      model: "google-ai-ultra/gemini-3.5-flash-lite",
      maxConsecutiveIdleNudges: 3,
      quiet: true
    });
    assert.equal(resErr.ended, false);
    const errPrompts = JSON.parse(fs.readFileSync(promptsErrFile, "utf8"));
    assert.equal(errPrompts.length, 1, "Must NOT auto-nudge after stopReason=error");
  } finally {
    await mockServer.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
