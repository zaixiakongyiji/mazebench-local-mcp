const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");
const readline = require("node:readline");
const crypto = require("node:crypto");

const { createRequestHandler, externalPlay } = require("../server/app");

class TestJsonRpcClient {
  constructor(childProc) {
    this.child = childProc;
    this.pending = new Map();
    this.rl = readline.createInterface({
      input: childProc.stdout,
      terminal: false
    });

    this.rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch (err) {
        throw new Error(`Non-JSON stdout received from MCP adapter: "${trimmed}"`);
      }
      if (parsed.id !== undefined && this.pending.has(parsed.id)) {
        const { resolve } = this.pending.get(parsed.id);
        this.pending.delete(parsed.id);
        resolve(parsed);
      }
    });

    this.child.on("exit", (code) => {
      for (const [id, { reject }] of this.pending.entries()) {
        reject(new Error(`Child process exited with code ${code} while waiting for response to request ${id}`));
      }
      this.pending.clear();
    });
  }

  async sendRequest(id, method, params = {}) {
    const req = { jsonrpc: "2.0", id, method, params };
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.stdin.write(JSON.stringify(req) + "\n");
    });
  }

  async sendNotification(method, params = {}) {
    const notif = { jsonrpc: "2.0", method, params };
    this.child.stdin.write(JSON.stringify(notif) + "\n");
  }
}

async function runBrowserTest() {
  console.log("Starting External Play Playwright E2E Browser Test...");

  let playwright;
  try {
    playwright = require("playwright-core");
  } catch (_e) {
    try {
      playwright = require("playwright");
    } catch (_e2) {
      if (process.env.CI) {
        throw new Error("Playwright is not installed in CI environment!");
      }
      console.log("Playwright is not installed in local environment, skipping browser test.");
      return;
    }
  }

  const testDataHome = fs.mkdtempSync(path.join(os.tmpdir(), "mazebench-browser-test-"));
  process.env.MAZEBENCH_DATA_HOME = testDataHome;
  externalPlay.options.dataHome = testDataHome;

  const server = http.createServer(createRequestHandler());
  const port = 38992;

  await new Promise((resolve) => {
    server.listen(port, "127.0.0.1", async () => {
      externalPlay.serverPort = port;
      await externalPlay.initialize();
      resolve();
    });
  });

  let browser = null;
  let mcpProc = null;

  try {
    let executablePath = undefined;
    if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
      executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
    }

    try {
      browser = await playwright.chromium.launch({
        headless: true,
        executablePath
      });
    } catch (err) {
      if (process.env.CI) {
        throw new Error(`Chromium launch failed in CI: ${err.message}`);
      }
      console.log(`Chromium launch skipped (${err.message})`);
      return;
    }

    const context = await browser.newContext();
    assert.equal(externalPlay.activeRunId, null, "service startup must not create a run");
    const run = await externalPlay.createRun();
    const runId = run.runId;

    // 1. Launch stdio MCP client process and perform initial actions BEFORE browser opens
    console.log("  [Step 1] Launching stdio MCP adapter process and executing initial actions...");
    const mcpScriptPath = path.join(__dirname, "..", "scripts", "maze-external-mcp.js");
    mcpProc = spawn(process.execPath, [mcpScriptPath], {
      env: {
        ...process.env,
        MAZEBENCH_DATA_HOME: testDataHome,
        MAZEBENCH_EXTERNAL_PLAY_PORT: String(port)
      },
      stdio: ["pipe", "pipe", "pipe"]
    });

    const mcpClient = new TestJsonRpcClient(mcpProc);

    // Initialize MCP handshake with token & declared CLI
    const initRes = await mcpClient.sendRequest(1, "initialize", {
      protocolVersion: "2024-11-05",
      clientInfo: { name: "browser-test-cli", version: "1.0.0" }
    });
    assert.equal(initRes.result?.serverInfo?.name, "mazebench");

    // Call "start" tool
    const startToolRes = await mcpClient.sendRequest(2, "tools/call", {
      name: "start",
      arguments: { model_name: "browser-test-model" }
    });
    assert.equal(startToolRes.result?.isError, false);

    // Call 3 movement actions: down, right, left
    await mcpClient.sendRequest(3, "tools/call", { name: "down", arguments: {} });
    await mcpClient.sendRequest(4, "tools/call", { name: "right", arguments: {} });
    await mcpClient.sendRequest(5, "tools/call", { name: "left", arguments: {} });

    assert.equal(run.lastActionSeq, 3);
    assert.ok(fs.existsSync(run.actionsPath), "actions.jsonl must exist on disk");

    // 2. Spectator opens page (Late Join test)
    console.log("  [Step 2] Late spectator joins and performs historical action catch-up...");
    const page = await context.newPage();
    page.on("pageerror", (err) => console.log("  [Spectator Page Error]:", err));
    page.on("console", (msg) => console.log("  [Spectator Page Console]:", msg.text()));

    const url = `http://127.0.0.1:${port}/external-play/${encodeURIComponent(runId)}`;
    await page.goto(url, { waitUntil: "domcontentloaded" });

    // Check Title & Canvas
    const title = await page.title();
    assert.ok(title.includes("External Play Spectator"), `Expected spectator title, got: ${title}`);

    const canvas = await page.$("#maze-canvas, canvas");
    assert.ok(canvas, "3D Spectator viewport canvas must be present in DOM");

    const box = await canvas.boundingBox();
    assert.ok(box && box.width > 50 && box.height > 50, "Canvas should have non-zero layout dimensions");

    // Verify URL does not contain bootstrap_nonce
    await page.waitForTimeout(500);
    const currentUrl = page.url();
    assert.ok(!currentUrl.includes("bootstrap_nonce"), "Bootstrap nonce must not be in URL");

    // Wait for 3D Game Engine to initialize
    await page.waitForFunction(() => Boolean(window.__MAZEBENCH_APP__), { timeout: 10000 });

    const appState = await page.evaluate(() => {
      const app = window.__MAZEBENCH_APP__;
      if (!app) return null;
      return {
        levelId: app.currentLevelId,
        actorCount: app.state?.actors?.length || 0,
        hasRenderer: Boolean(app.renderer)
      };
    });
    assert.ok(appState, "MazeBench 3D game engine must be running on spectator page");
    assert.ok(appState.actorCount > 0, "Game engine must have actors initialized in state");

    // Verify Standalone Validators in browser
    const validatorsLoaded = await page.evaluate(() => {
      return Boolean(window.Validators && typeof window.Validators.validateViewerTransition === "function");
    });
    assert.ok(validatorsLoaded, "Standalone Schema Validator must be loaded on spectator page");

    // Wait for late catch-up to process all 3 historical actions
    await page.waitForFunction(() => document.getElementById("spectator-actions")?.textContent.includes("3"), { timeout: 5000 });
    let actionsText = await page.$eval("#spectator-actions", (el) => el.textContent);
    assert.ok(actionsText.includes("3"), `Spectator HUD should catch up to 3 actions, got: ${actionsText}`);

    // Verify Player Position matches authoritative viewer state
    const playerPos = await page.evaluate(() => {
      const app = window.__MAZEBENCH_APP__;
      const p = app.state?.actors?.find((a) => (typeof app.isMainPlayerActor === "function" ? app.isMainPlayerActor(a) : a.type === "player"));
      return p ? { x: p.x, y: p.y } : null;
    });
    assert.ok(playerPos, "Authoritative player actor must exist in 3D state");

    // Verify Camera Pitch mapping
    const cameraTilt = await page.evaluate(() => {
      const app = window.__MAZEBENCH_APP__;
      return typeof app.getSpectatorCameraTilt === "function" ? app.getSpectatorCameraTilt() : null;
    });
    assert.ok(cameraTilt !== null && Math.abs(cameraTilt - 0.22) < 0.05, `Camera tilt should match 0.22 rad, got ${cameraTilt}`);

    // 3. Verify Real WebGL Scene Pixels are Non-Zero
    console.log("  [Step 3] Verifying WebGL scene renders non-zero pixel buffer...");
    const pixelsRendered = await page.evaluate(() => {
      const app = window.__MAZEBENCH_APP__;
      if (!app) return false;
      if (typeof app.render === "function") app.render();
      const canvasEl = document.querySelector("#maze-canvas, canvas");
      if (!canvasEl) return false;
      const gl = canvasEl.getContext("webgl2") || canvasEl.getContext("webgl");
      if (!gl) return false;
      const sampleW = Math.min(canvasEl.width, 32);
      const sampleH = Math.min(canvasEl.height, 32);
      const pixels = new Uint8Array(sampleW * sampleH * 4);
      gl.readPixels(0, 0, sampleW, sampleH, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      return Array.from(pixels).some((byte) => byte > 0);
    });
    assert.ok(pixelsRendered, "WebGL canvas must contain rendered non-zero pixel data");

    // 4. Execute 4th and 5th actions live over stdio MCP -> HTTP -> SSE
    console.log("  [Step 4] Executing live actions via stdio MCP (up, rotate_camera_right)...");
    await mcpClient.sendRequest(6, "tools/call", { name: "up", arguments: {} });
    await mcpClient.sendRequest(7, "tools/call", { name: "rotate_camera_right", arguments: {} });
    await page.waitForFunction(() => document.getElementById("spectator-actions")?.textContent.includes("5"), { timeout: 5000 });
    actionsText = await page.$eval("#spectator-actions", (el) => el.textContent);
    assert.ok(actionsText.includes("5"), `Spectator HUD should update to 5 actions via SSE, got: ${actionsText}`);

    // Verify 3D Camera Yaw was updated
    const liveYaw = await page.evaluate(() => {
      const app = window.__MAZEBENCH_APP__;
      return typeof app.getSpectatorCameraYaw === "function" ? app.getSpectatorCameraYaw() : null;
    });
    assert.ok(liveYaw !== null && Math.abs(liveYaw - Math.PI / 2) < 0.1, `3D camera yaw should update to Math.PI/2, got ${liveYaw}`);

    // 5. Test Cross-Room Navigation (goto_level / SpectatorHost transition)
    console.log("  [Step 5] Executing cross-room transition via goto_level and SpectatorHost...");
    await mcpClient.sendRequest(8, "tools/call", { name: "go_to_level", arguments: { x: "H", y: "I" } });
    await page.waitForTimeout(800);

    const roomText = await page.$eval("#spectator-room", (el) => el.textContent);
    assert.ok(roomText.includes("level_HxI"), `Spectator HUD room should be level_HxI, got: ${roomText}`);

    // Verify 3D Host transition method switchPlayWorldLevel directly
    await page.evaluate(() => {
      window.__MAZEBENCH_SPECTATOR_HOST__.applySnapshot({ current_room: "level_HxH" });
    });
    await page.waitForTimeout(1200);

    const appRoom = await page.evaluate(() => window.__MAZEBENCH_APP__?.currentLevelId);
    assert.equal(appRoom, "level_HxH", `3D game engine currentLevelId should transition to level_HxH, got: ${appRoom}`);

    // 6. Cancel run and assert Summary Overlay is rendered
    console.log("  [Step 6] Cancelling run and validating summary modal...");
    await run.cancelRun();
    await page.waitForTimeout(800);

    const summaryVisible = await page.$eval("#summary-overlay", (el) => !el.hidden);
    assert.ok(summaryVisible, "Summary modal dialog should be visible after session ends");

    const summaryOutcome = await page.$eval("#summary-outcome", (el) => el.textContent);
    assert.ok(
      ["CANCELLED", "已取消"].includes(summaryOutcome.trim()),
      `Unexpected localized cancellation label: ${summaryOutcome}`
    );

    const summaryCli = await page.$eval("#summary-cli", (el) => el.textContent);
    assert.ok(summaryCli.includes("browser-test-cli"), `Expected declared_cli browser-test-cli, got: ${summaryCli}`);

    const homeBtnHref = await page.$eval("#summary-home-btn", (el) => el.getAttribute("href"));
    assert.equal(homeBtnHref, "/", "Summary modal must provide a link back to homepage");

    // 7. Test Terminal Spectator (Joining already finalized run with fast-forward)
    console.log("  [Step 7] Testing spectator joining an already finalized run...");
    const terminalPage = await context.newPage();
    terminalPage.on("pageerror", (err) => console.log("  [Terminal Page Error]:", err));
    terminalPage.on("console", (msg) => console.log("  [Terminal Page Console]:", msg.text()));
    await terminalPage.goto(`http://127.0.0.1:${port}/external-play/${encodeURIComponent(runId)}`, { waitUntil: "domcontentloaded" });
    await terminalPage.waitForFunction(() => !document.getElementById("summary-overlay")?.hidden, { timeout: 10000 });

    const terminalSummaryVisible = await terminalPage.$eval("#summary-overlay", (el) => !el.hidden);
    assert.ok(terminalSummaryVisible, "Terminal spectator must replay historical actions fast and show summary modal");

    const unauthenticatedSnapshot = await fetch(
      `http://127.0.0.1:${port}/api/external-play/runs/${encodeURIComponent(runId)}/snapshot`
    );
    assert.equal(
      unauthenticatedSnapshot.status,
      401,
      "terminal run data must still require a viewer token"
    );

    // 8. Test Blob Tampering, Missing Blob (404), and Schema Validation Rejection
    console.log("  [Step 8] Testing blob tampering, 404 missing blobs, and schema validator rejection...");
    const actionRecords = fs.readFileSync(run.actionsPath, "utf8")
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const validTransition = actionRecords.find((record) => record.viewer_transition)?.viewer_transition;
    assert.ok(validTransition, "Browser test requires one valid inline transition as a tamper fixture");
    const validTransitionText = JSON.stringify(validTransition);
    const tamperedDigest = crypto.createHash("sha256").update(validTransitionText, "utf8").digest("hex");
    const tamperedTransition = {
      ...validTransition,
      duration_ms: validTransition.duration_ms + 1
    };
    fs.writeFileSync(
      path.join(run.blobsDir, `${tamperedDigest}.json`),
      JSON.stringify(tamperedTransition),
      "utf8"
    );

    const blobNegativeResults = await page.evaluate(async ({ testRunId, tamperedDigest: digest }) => {
      const results = {};

      // a) The real spectator fetch path must reject schema-valid bytes whose
      // content no longer matches their content-addressed filename.
      results.tamperedRejected = (await window.__MAZEBENCH_EXTERNAL_PLAY_DEBUG__
        .fetchAndVerifyBlob(digest, "transition")) === null;

      // b) Missing Blob 404 with Viewer Token
      const fakeDigest = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
      const tokenRes = await fetch(`/api/external-play/runs/${encodeURIComponent(testRunId)}/viewer-token`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}"
      });
      const { viewer_token: testViewerToken } = await tokenRes.json();
      const missingRes = await fetch(`/api/external-play/runs/${encodeURIComponent(testRunId)}/blobs/${fakeDigest}`, {
        headers: { Authorization: `Bearer ${testViewerToken}` }
      });
      results.missingIs404 = missingRes.status === 404;

      // c) Schema Validator negative cases
      const V = window.Validators;
      if (V) {
        // Invalid transition: missing keyframes / invalid type
        const invalidTransition = { v: 1, type: "invalid_type", duration_ms: -5 };
        results.invalidTransitionRejected = V.validateViewerTransition(invalidTransition) === false;

        // Invalid viewer_state: missing required fields
        const invalidViewerState = { v: 2, current_room: 12345 };
        results.invalidViewerStateRejected = V.validateViewerState(invalidViewerState) === false;

        // Invalid summary: missing outcome
        const invalidSummary = { summary_schema_version: 1, run_id: "ext-invalid" };
        results.invalidSummaryRejected = V.validateSummary(invalidSummary) === false;
      }

      return results;
    }, { testRunId: runId, tamperedDigest });

    assert.equal(blobNegativeResults.tamperedRejected, true, "Spectator must reject a schema-valid blob with a mismatched digest");
    assert.equal(blobNegativeResults.missingIs404, true, "Missing blob must return HTTP 404");
    assert.equal(blobNegativeResults.invalidTransitionRejected, true, "Malformed viewer_transition must be rejected by validator");
    assert.equal(blobNegativeResults.invalidViewerStateRejected, true, "Malformed viewer_state must be rejected by validator");
    assert.equal(blobNegativeResults.invalidSummaryRejected, true, "Malformed summary must be rejected by validator");

    // 释放前面步骤已验证完成的 WebGL 页面，避免无头 Chromium 并发 WebGL 上下文堆积导致后续页面导航超时
    await terminalPage.close();
    await page.close();

    // 9. Test Resume Request approval & forced takeover confirmation dialog
    console.log("  [Step 9] Testing resume request approval UI and confirm dialog...");
    const run9 = await externalPlay.createRun();
    const ctrl9Session = await externalPlay.handleControllerSession(externalPlay.mcpBootstrapNonce, { name: "orig-ctrl" });
    const ctrl9 = externalPlay.validateControllerToken(`Bearer ${ctrl9Session.controller_token}`);
    await externalPlay.claimRun(ctrl9, { model_name: "orig-model" }, "op-start-9");

    const newCtrlSession = await externalPlay.handleControllerSession(externalPlay.mcpBootstrapNonce, { name: "new-ctrl" });
    const newCtrl = externalPlay.validateControllerToken(`Bearer ${newCtrlSession.controller_token}`);
    const resumeReq9 = await externalPlay.createResumeRequest(newCtrl, run9.runId);

    const landingPage = await context.newPage();
    await landingPage.goto(`http://127.0.0.1:${port}/external-play`, { waitUntil: "domcontentloaded" });

    await landingPage.waitForSelector("#resume-requests-section", { state: "visible", timeout: 5000 });
    await landingPage.waitForSelector(`.btn-approve-resume[data-id="${resumeReq9.request_id}"]`, { timeout: 5000 });

    // Click approve button - since orig-ctrl is active, confirm dialog must show up
    await landingPage.click(`.btn-approve-resume[data-id="${resumeReq9.request_id}"]`);
    await landingPage.waitForSelector("#ext-confirm-modal:not([hidden])", { timeout: 3000 });

    const dialogTitle = await landingPage.$eval("#ext-confirm-title", (el) => el.textContent);
    assert.ok(dialogTitle.includes("强制切换确认") || dialogTitle.includes("确认"), `Expected confirm dialog, got: ${dialogTitle}`);

    // Click Confirm button in the modal
    await landingPage.click("#ext-confirm-ok");

    // Wait for modal to hide
    await landingPage.waitForSelector("#ext-confirm-modal", { state: "hidden", timeout: 3000 });

    // Request should now be approved in externalPlay
    const reqStatus = await externalPlay.getResumeRequestStatus(newCtrl, resumeReq9.request_id);
    assert.equal(reqStatus.status, "approved");
    assert.equal(reqStatus.lease_epoch, 2);
    await landingPage.close();

    // 5 万步回放只请求一个窗口，并按历史增量标记宝石。
    const longPage = await context.newPage();
    const pageErrors = [];
    longPage.on("pageerror", error => pageErrors.push(error.message));
    let actionPages = 0;
    let snapshotRequests = 0;
    let eventRequests = 0;
    const longPrefix = `/api/external-play/runs/${run9.runId}`;
    await longPage.route("**/api/external-play/runs/**", async route => {
      const u = new URL(route.request().url());
      if (u.pathname === `${longPrefix}/snapshot`) {
        snapshotRequests++;
        return route.fulfill({ json: {
          base_viewer_state: run9.baseViewerState, current_viewer_state: run9.currentViewerState,
          action_seq: 50000, as_of_event_id: 50000, status: "active", started_at: run9.startedAt,
          max_actions: 60000, visited_levels: ["level_HxI"]
        } });
      }
      if (u.pathname === `${longPrefix}/actions`) {
        actionPages++;
        const from = Number(u.searchParams.get("from_seq"));
        const to = Math.min(50000, Number(u.searchParams.get("to_seq")), from + Number(u.searchParams.get("limit")) - 1);
        return route.fulfill({ json: { actions: Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => ({
          seq: from + i, tool: "left", post_viewer_state: run9.currentViewerState,
          sanitized_status: { current_room: "level_HxI", collected_gems_count: from + i >= 321 ? 1 : 0 }
        })) } });
      }
      if (u.pathname === `${longPrefix}/events`) {
        eventRequests++;
        if (eventRequests === 1) return route.fulfill({ status: 410, json: { code: "CURSOR_EXPIRED" } });
        return route.fulfill({ contentType: "text/event-stream", body: ": heartbeat\n\n" });
      }
      return route.continue();
    });
    await longPage.goto(`http://127.0.0.1:${port}/external-play/${run9.runId}`, { waitUntil: "domcontentloaded" });
    await longPage.waitForFunction(() => document.querySelector("#playback-scrubber")?.value === "50000");
    await longPage.waitForTimeout(500);
    assert.equal(snapshotRequests, 2, "事件缺口仅重载一次快照");
    assert.equal(actionPages, 2, "每次快照只加载一个动作窗口");
    assert.ok(await longPage.locator(".feed-item").count() <= 200, "指令 DOM 数量有界");
    assert.equal(await longPage.locator(".feed-item-status--gem").count(), 0, "后续步骤不能误报宝石");
    const steps = await longPage.locator(".feed-item").evaluateAll(items => items.map(item => item.dataset.step));
    assert.equal(new Set(steps).size, steps.length, "重连不重复追加历史");
    await longPage.locator("#playback-scrubber").evaluate(input => {
      input.value = "321";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await longPage.waitForSelector('.feed-item[data-step="321"].is-current');
    assert.equal(await longPage.locator(".feed-item-status--gem").count(), 1, "只有实际获得宝石的步骤标记一次");
    assert.equal(await longPage.locator('.feed-item[data-step="321"] .feed-item-status--gem').count(), 1);
    assert.equal(pageErrors.length, 0, pageErrors.join("\n"));
    await longPage.close();

    // 10. 测试 Token 限制创建表单、预设按钮隔离、托管 Pi 启动器（route stub 兼容无 pi 的 CI）、实时 token_usage SSE HUD、Pi 停机与 token_limit 结算弹窗
    console.log("  [Step 10] Testing Token Limit form, Pi launcher stub, live token_usage SSE HUD, and token_limit summary modal...");
    const tokenLandingPage = await context.newPage();
    const tokenLandingErrors = [];
    tokenLandingPage.on("pageerror", (err) => tokenLandingErrors.push(err.message));

    let capturedCreatePayload = null;
    let capturedPiLaunchPayload = null;
    await tokenLandingPage.route("**/api/external-play/pi/models*", async (route) => {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          available: true,
          pi_version: "0.99.0-stub",
          models: [
            {
              id: "google-ai-ultra/gemini-3.5-flash-lite",
              provider: "google-ai-ultra",
              model_id: "gemini-3.5-flash-lite",
              context: 1000000,
              max_out: 65536,
              thinking: true,
              images: true,
              pricing_source: "catalog",
              api_pricing: {
                model: "gemini-3.5-flash-lite",
                provider: "google",
                input: 0.3,
                output: 2.5,
                cache_read: 0.03,
                cache_write: 0
              }
            }
          ]
        })
      });
    });
    await tokenLandingPage.route("**/api/external-play/runs", async (route) => {
      if (route.request().method() === "POST") {
        capturedCreatePayload = JSON.parse(route.request().postData() || "{}");
        return route.fulfill({
          status: 201,
          contentType: "application/json",
          body: JSON.stringify({ run_id: "ext-stub-token-run", status: "armed", max_tokens: capturedCreatePayload.max_tokens })
        });
      }
      return route.continue();
    });
    await tokenLandingPage.route("**/api/external-play/pi/launch", async (route) => {
      capturedPiLaunchPayload = JSON.parse(route.request().postData() || "{}");
      return route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify({
          target_type: capturedPiLaunchPayload.target_type,
          target_id: capturedPiLaunchPayload.target_id,
          launched: [{ runner_id: "pi-runner-stub-1", status: "starting" }]
        })
      });
    });
    await tokenLandingPage.route("**/external-play/ext-stub-token-run", async (route) => {
      return route.fulfill({ status: 200, contentType: "text/html", body: "<!DOCTYPE html><html><body>stub redirected</body></html>" });
    });

    await tokenLandingPage.goto(`http://127.0.0.1:${port}/external-play`, { waitUntil: "domcontentloaded" });

    // 验证时间预设与 Token 预设互不清除激活样式
    await tokenLandingPage.click("#mode-opt-time");
    await tokenLandingPage.click('.preset-btn[data-seconds="300"]');
    assert.equal(await tokenLandingPage.$eval("#ext-time-limit", (el) => el.value), "300");

    await tokenLandingPage.click("#mode-opt-tokens");
    assert.equal(await tokenLandingPage.$eval("#ext-token-limit", (el) => el.value), "200000000", "Token Limit 默认应为 200M");
    await tokenLandingPage.click('.preset-btn[data-tokens="50000000"]');
    assert.equal(await tokenLandingPage.$eval("#ext-token-limit", (el) => el.value), "50000000");

    // 切回时间面板确认 300s 预设样式未被 Token 预设点击清掉
    const timePresetStillHighlighted = await tokenLandingPage.$eval(
      '.preset-btn[data-seconds="300"]',
      (el) => el.classList.contains("is-active")
    );
    assert.equal(timePresetStillHighlighted, true, "点击 data-tokens 预设不得清除 data-seconds 预设激活样式");

    // 开启本机 Pi 启动器并验证模型列表、参考单价提示与多席位联动
    await tokenLandingPage.check("#ext-pi-enable");
    await tokenLandingPage.waitForSelector('#ext-pi-seats select[data-pi-field="model"]', { timeout: 5000 });
    const pricingHintText = await tokenLandingPage.$eval('[data-pi-pricing-hint="0"]', (el) => el.textContent);
    assert.ok(pricingHintText.includes("0.3") && pricingHintText.includes("2.5"), `应展示参考 API 单价，实际: ${pricingHintText}`);

    // 切换并发模式 count=3，验证渲染 3 个席位配置行后再切回单模型
    await tokenLandingPage.click('label.session-type-option:has(input[value="concurrent"])');
    await tokenLandingPage.fill("#ext-group-count", "3");
    assert.equal(await tokenLandingPage.locator("#ext-pi-seats .pi-seat-card").count(), 3, "并发模式应渲染 3 个 Pi 席位行");
    await tokenLandingPage.click('label.session-type-option:has(input[value="single"])');
    assert.equal(await tokenLandingPage.locator("#ext-pi-seats .pi-seat-card").count(), 1, "单模型模式应渲染 1 个 Pi 席位行");

    // 提交表单并验证 snake_case 请求体
    await Promise.all([
      tokenLandingPage.waitForURL("**/external-play/ext-stub-token-run", { timeout: 5000 }),
      tokenLandingPage.click("#create-ext-run-btn")
    ]);
    assert.deepEqual(capturedCreatePayload, { max_tokens: 50000000 }, "Token 模式提交体应仅包含 max_tokens");
    assert.equal(capturedPiLaunchPayload?.target_type, "run");
    assert.equal(capturedPiLaunchPayload?.target_id, "ext-stub-token-run");
    assert.equal(capturedPiLaunchPayload?.seats?.length, 1);
    assert.equal(capturedPiLaunchPayload?.seats?.[0]?.model, "google-ai-ultra/gemini-3.5-flash-lite");
    assert.equal(tokenLandingErrors.length, 0, tokenLandingErrors.join("\n"));
    await tokenLandingPage.close();

    // 观战页实时 token_usage SSE 更新、started 不抬高 lastEventId、Pi 停机按钮 JSON 请求体与 token_limit 结算弹窗
    const tokenSpecPage = await context.newPage();
    const tokenSpecErrors = [];
    tokenSpecPage.on("pageerror", (err) => tokenSpecErrors.push(err.message));

    const specPrefix = `/api/external-play/runs/${run9.runId}`;
    let tokenSseCalls = 0;
    let secondSseAfterId = null;
    let releaseEndedSse = null;
    const endedSseGate = new Promise((resolve) => {
      releaseEndedSse = resolve;
    });
    let piStopCaptured = null;
    let piRunnerStatus = "running";

    await tokenSpecPage.route("**/api/external-play/pi/runners**", async (route) => {
      const req = route.request();
      const u = new URL(req.url());
      if (req.method() === "POST" && u.pathname.endsWith("/stop")) {
        piStopCaptured = {
          contentType: req.headers()["content-type"] || "",
          body: req.postData() || ""
        };
        piRunnerStatus = "stopped";
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ stopped: true, runner_id: "pi-runner-spec-1" })
        });
      }
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          runners: [
            {
              runner_id: "pi-runner-spec-1",
              run_id: run9.runId,
              group_id: null,
              model: "google-ai-ultra/gemini-3.5-flash-lite",
              model_name: "gemini-3.5-flash-lite",
              thinking: "low",
              status: piRunnerStatus
            }
          ]
        })
      });
    });

    await tokenSpecPage.route("**/api/external-play/runs/**", async (route) => {
      const u = new URL(route.request().url());
      if (u.pathname === `${specPrefix}/snapshot`) {
        return route.fulfill({
          json: {
            base_viewer_state: run9.baseViewerState,
            current_viewer_state: run9.currentViewerState,
            action_seq: 0,
            as_of_event_id: 0,
            status: "armed",
            started_at: null,
            max_actions: null,
            max_tokens: 200000000,
            token_usage: null,
            visited_levels: ["level_HxI"]
          }
        });
      }
      if (u.pathname === `${specPrefix}/events`) {
        tokenSseCalls += 1;
        if (tokenSseCalls === 1) {
          // 刻意让 started 与首条 token_usage 同为 id: 1，验证 started 不抬高 lastEventId
          const startedPayload = JSON.stringify({
            type: "started",
            started_at: new Date().toISOString(),
            max_tokens: 200000000
          });
          const tokenPayload = JSON.stringify({
            event_id: 1,
            type: "token_usage",
            max_tokens: 200000000,
            token_usage: {
              total_tokens: 195000000,
              input_tokens: 100000000,
              cached_input_tokens: 50000000,
              cache_write_tokens: 0,
              output_tokens: 45000000,
              reasoning_tokens: 10000000,
              turns: 12,
              compactions: 0,
              zero_usage_turns: 0,
              consecutive_zero_usage_turns: 0,
              zero_usage_warning: false,
              estimated_cost_usd: 12.34,
              pricing_source: "catalog",
              api_pricing: {
                model: "gemini-3.5-flash-lite",
                provider: "google",
                input: 0.3,
                output: 2.5,
                cache_read: 0.03,
                cache_write: 0
              }
            }
          });
          return route.fulfill({
            status: 200,
            contentType: "text/event-stream",
            body: `event: started\nid: 1\ndata: ${startedPayload}\n\nevent: token_usage\nid: 1\ndata: ${tokenPayload}\n\n`
          });
        }
        secondSseAfterId = u.searchParams.get("after_event_id");
        await endedSseGate;
        const endedPayload = JSON.stringify({
          event_id: 2,
          type: "ended",
          outcome: "token_limit",
          summary: {
            summary_schema_version: 1,
            run_id: run9.runId,
            outcome: "token_limit",
            is_partial: false,
            started_at: new Date(Date.now() - 42000).toISOString(),
            ended_at: new Date().toISOString(),
            elapsed_seconds: 42,
            actions_total: 5,
            gems_collected: 2,
            rooms_visited: 3,
            declared_cli: "pi-runner",
            max_tokens: 200000000,
            token_usage: {
              total_tokens: 200000000,
              input_tokens: 105000000,
              cached_input_tokens: 50000000,
              cache_write_tokens: 0,
              output_tokens: 45000000,
              reasoning_tokens: 10000000,
              turns: 13,
              compactions: 0,
              zero_usage_turns: 0,
              consecutive_zero_usage_turns: 0,
              zero_usage_warning: false,
              estimated_cost_usd: 12.5,
              pricing_source: "catalog"
            }
          }
        });
        return route.fulfill({
          status: 200,
          contentType: "text/event-stream",
          body: `event: ended\nid: 2\ndata: ${endedPayload}\n\n`
        });
      }
      return route.continue();
    });

    await tokenSpecPage.goto(`http://127.0.0.1:${port}/external-play/${encodeURIComponent(run9.runId)}`, { waitUntil: "domcontentloaded" });
    await tokenSpecPage.waitForFunction(
      () => document.getElementById("spectator-token-val")?.textContent.includes("195M"),
      null,
      { timeout: 5000 }
    );
    const liveTokenHudText = await tokenSpecPage.$eval("#spectator-token-val", (el) => el.textContent);
    assert.ok(liveTokenHudText.includes("195M / 200M"), `Token HUD 应展示 195M / 200M，实际: ${liveTokenHudText}`);
    assert.ok(liveTokenHudText.includes("$12.34"), `Token HUD 应展示预估费用 ~$12.34，实际: ${liveTokenHudText}`);
    const hasWarningClass = await tokenSpecPage.$eval("#spectator-token-hud", (el) => el.classList.contains("is-warning"));
    assert.equal(hasWarningClass, true, "剩余 <= 5% 时 Token HUD 应进入警告样式");

    // 验证托管 Pi 状态徽标与停止按钮（强制带 application/json 与 "{}"）
    await tokenSpecPage.waitForSelector("#spectator-pi-stop-btn:not([hidden])", { timeout: 5000 });
    await tokenSpecPage.click("#spectator-pi-stop-btn");
    await tokenSpecPage.waitForFunction(
      () => document.getElementById("spectator-pi-status-text")?.textContent.includes("stopped"),
      null,
      { timeout: 5000 }
    );
    assert.ok(piStopCaptured, "点击停止 Pi 按钮应调用停机接口");
    assert.ok(piStopCaptured.contentType.includes("application/json"), `停机接口必须带 application/json，实际: ${piStopCaptured.contentType}`);
    assert.equal(piStopCaptured.body, "{}", "停机接口请求体必须为 {}");

    // 放行第 2 次 SSE，验证 token_limit 结算弹窗展示 Token 与费用
    releaseEndedSse();
    await tokenSpecPage.waitForFunction(() => !document.getElementById("summary-overlay")?.hidden, null, { timeout: 8000 });
    assert.equal(secondSseAfterId, "1", "重连 SSE 的 after_event_id 应为 1（首条 token_usage 事件）");

    const tokenOutcomeText = await tokenSpecPage.$eval("#summary-outcome", (el) => el.textContent.trim());
    assert.ok(
      ["达到 Token 上限", "Token Limit", "TOKEN_LIMIT"].includes(tokenOutcomeText),
      `结算弹窗应正确本地化 token_limit，实际: ${tokenOutcomeText}`
    );
    const summaryTokensText = await tokenSpecPage.$eval("#summary-tokens", (el) => el.textContent.trim());
    assert.ok(summaryTokensText.includes("200M / 200M"), `结算弹窗应展示 200M / 200M，实际: ${summaryTokensText}`);
    const summaryCostText = await tokenSpecPage.$eval("#summary-cost", (el) => el.textContent.trim());
    assert.ok(summaryCostText.includes("$12.50"), `结算弹窗应展示 ~$12.50，实际: ${summaryCostText}`);
    assert.equal(tokenSpecErrors.length, 0, tokenSpecErrors.join("\n"));
    await tokenSpecPage.close();

    console.log("Playwright E2E browser test PASSED!");
  } finally {
    if (mcpProc) {
      mcpProc.kill("SIGTERM");
    }
    if (browser) {
      await browser.close().catch(() => {});
    }
    externalPlay.shutdown();
    server.close();
    fs.rmSync(testDataHome, { recursive: true, force: true });
  }
}

if (require.main === module) {
  runBrowserTest().catch((err) => {
    console.error("Browser test failed:", err);
    process.exit(1);
  });
}

module.exports = { runBrowserTest };
