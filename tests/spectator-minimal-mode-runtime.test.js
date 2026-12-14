const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const rootDir = path.resolve(__dirname, "..");
const liveExternalPlayPath = path.join(rootDir, "public", "external-play.js");
const mirrorExternalPlayPath = path.join(
  rootDir,
  "environments",
  "mazebench",
  "mazebench",
  "runtime",
  "public",
  "external-play.js"
);
const livePlayCorePath = path.join(rootDir, "public", "play-core.js");
const mirrorPlayCorePath = path.join(
  rootDir,
  "environments",
  "mazebench",
  "mazebench",
  "runtime",
  "public",
  "play-core.js"
);

test("spectator minimal mode code parity between live and runtime mirror files", () => {
  assert.ok(fs.existsSync(liveExternalPlayPath), "public/external-play.js must exist");
  assert.ok(fs.existsSync(mirrorExternalPlayPath), "runtime mirror external-play.js must exist");
  assert.ok(fs.existsSync(livePlayCorePath), "public/play-core.js must exist");
  assert.ok(fs.existsSync(mirrorPlayCorePath), "runtime mirror play-core.js must exist");

  const liveExternalPlay = fs.readFileSync(liveExternalPlayPath, "utf8");
  const mirrorExternalPlay = fs.readFileSync(mirrorExternalPlayPath, "utf8");
  assert.equal(
    liveExternalPlay,
    mirrorExternalPlay,
    "public/external-play.js and its runtime mirror must be strictly identical"
  );

  const livePlayCore = fs.readFileSync(livePlayCorePath, "utf8");
  const mirrorPlayCore = fs.readFileSync(mirrorPlayCorePath, "utf8");
  assert.equal(
    livePlayCore,
    mirrorPlayCore,
    "public/play-core.js and its runtime mirror must be strictly identical"
  );
});

test("external-play.js defines STORAGE_KEY_MINIMAL_MODE, queries #playback-minimal-btn, and safely guards localStorage", () => {
  const content = fs.readFileSync(liveExternalPlayPath, "utf8");

  // Storage key definition
  assert.match(
    content,
    /const\s+STORAGE_KEY_MINIMAL_MODE\s*=\s*["']mazebench_spectator_minimal_mode["']/,
    "Must define const STORAGE_KEY_MINIMAL_MODE = 'mazebench_spectator_minimal_mode'"
  );

  // Button query
  assert.match(
    content,
    /getElementById\(["']playback-minimal-btn["']\)/,
    "Must query #playback-minimal-btn by id"
  );

  // localStorage wrapped in try...catch
  assert.match(
    content,
    /try\s*\{[^}]*localStorage\.getItem\([^}]*STORAGE_KEY_MINIMAL_MODE[^}]*\}[^}]*catch/,
    "localStorage.getItem must be wrapped in try...catch"
  );
  assert.match(
    content,
    /try\s*\{[^}]*localStorage\.setItem\([^}]*STORAGE_KEY_MINIMAL_MODE[^}]*\}[^}]*catch/,
    "localStorage.setItem must be wrapped in try...catch"
  );

  // Effect toggling and ticker synchronization
  assert.match(content, /app\.state\.effects\.fuzzyEnabled/);
  assert.match(content, /syncNoiseTicker/);
  assert.match(content, /render\(\)/);
});

test("play-core.js initializes fuzzyEnabled: false when spectator minimal mode is saved in localStorage", () => {
  const content = fs.readFileSync(livePlayCorePath, "utf8");

  // In line 212 area, check for spectator minimal mode fallback
  assert.match(
    content,
    /mazebench_spectator_minimal_mode/,
    "play-core.js must reference mazebench_spectator_minimal_mode for zero-flash initial state"
  );
  assert.match(
    content,
    /try\s*\{[^}]*localStorage\.getItem\(["']mazebench_spectator_minimal_mode["']\)/,
    "play-core.js localStorage access must be wrapped in try...catch"
  );
});

function createMockSpectatorEnv({ initialStorage = {} } = {}) {
  const storage = new Map(Object.entries(initialStorage));
  const localStorageMock = {
    getItem: (key) => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, val) => {
      storage.set(key, String(val));
    },
    removeItem: (key) => {
      storage.delete(key);
    },
    clear: () => {
      storage.clear();
    }
  };

  const elements = new Map();

  function createMockElement(id) {
    const classListSet = new Set();
    const attributes = new Map();
    const listeners = new Map();

    const elem = {
      id,
      tagName: "BUTTON",
      classList: {
        add: (cls) => classListSet.add(cls),
        remove: (cls) => classListSet.delete(cls),
        contains: (cls) => classListSet.has(cls),
        toggle: (cls, force) => {
          if (force === undefined) {
            if (classListSet.has(cls)) {
              classListSet.delete(cls);
              return false;
            } else {
              classListSet.add(cls);
              return true;
            }
          }
          if (force) {
            classListSet.add(cls);
            return true;
          } else {
            classListSet.delete(cls);
            return false;
          }
        }
      },
      setAttribute: (name, val) => attributes.set(name, String(val)),
      getAttribute: (name) => (attributes.has(name) ? attributes.get(name) : null),
      hasAttribute: (name) => attributes.has(name),
      removeAttribute: (name) => attributes.delete(name),
      addEventListener: (type, handler) => {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(handler);
      },
      dispatchEvent: (type, event = {}) => {
        const handlers = listeners.get(type) || [];
        for (const h of handlers) {
          h(event);
        }
      },
      click: () => {
        elem.dispatchEvent("click", { target: elem, preventDefault: () => {} });
      },
      querySelector: () => null,
      querySelectorAll: () => [],
      remove: () => {},
      appendChild: () => {},
      style: {}
    };
    return elem;
  }

  // Prepopulate standard spectator elements
  const requiredIds = [
    "playback-minimal-btn",
    "playback-scrubber",
    "playback-play-btn",
    "playback-prev-btn",
    "playback-next-btn",
    "playback-step-label",
    "playback-live-btn",
    "playback-summary-btn",
    "spectator-action-feed",
    "action-feed-list",
    "summary-overlay",
    "summary-outcome-badge",
    "summary-outcome",
    "summary-elapsed",
    "summary-actions",
    "summary-gems",
    "summary-rooms",
    "summary-cli",
    "summary-replay-btn",
    "summary-dismiss-btn",
    "summary-close-btn",
    "spectator-overlay-hud",
    "toggle-hud-btn",
    "cancel-run-btn",
    "spectator-budget",
    "spectator-budget-val",
    "spectator-rooms-stat",
    "spectator-rooms-val",
    "spectator-gems",
    "spectator-gems-val",
    "spectator-actions",
    "spectator-actions-val",
    "spectator-room",
    "spectator-room-val",
    "controller-status"
  ];

  for (const id of requiredIds) {
    const elem = createMockElement(id);
    if (id === "playback-minimal-btn") {
      elem.setAttribute("aria-pressed", "false");
    }
    elements.set(id, elem);
  }

  const documentMock = {
    readyState: "complete",
    getElementById: (id) => elements.get(id) || null,
    querySelector: (sel) => {
      if (sel.startsWith("#")) {
        return elements.get(sel.slice(1)) || null;
      }
      return null;
    },
    querySelectorAll: () => [],
    createElement: (tag) => createMockElement(`created-${tag}-${Date.now()}`),
    addEventListener: () => {}
  };

  const activeIntervals = new Map();
  let nextIntervalId = 1;

  const windowMock = {
    localStorage: localStorageMock,
    document: documentMock,
    console,
    __EXTERNAL_PLAY_RUN__: { run_id: "test-run-123", status: "running" },
    __MAZEBENCH_SPECTATOR_HOST__: {
      applySnapshot: async () => {},
      executeAction: async () => true
    },
    fetch: async () => ({
      ok: true,
      json: async () => ({
        snapshot: {
          actions_total: 0,
          current_room: "level_HxI",
          events: [],
          gems_collected: 0
        },
        events: [],
        actions_total: 0,
        gems_collected: 0,
        current_room: "level_HxI"
      })
    }),
    EventSource: function () {
      return { addEventListener: () => {}, close: () => {} };
    },
    setInterval: (fn, delay) => {
      const id = nextIntervalId++;
      activeIntervals.set(id, { fn, delay, cleared: false });
      return id;
    },
    clearInterval: (id) => {
      const entry = activeIntervals.get(id);
      if (entry) {
        entry.cleared = true;
      }
    },
    setTimeout: () => 456,
    clearTimeout: () => {},
    TextEncoder,
    crypto: {
      subtle: {
        digest: async () => new Uint8Array([1, 2, 3]).buffer
      }
    }
  };

  windowMock.window = windowMock;
  windowMock.globalThis = windowMock;
  windowMock.self = windowMock;

  return { windowMock, documentMock, localStorageMock, elements, storage, activeIntervals };
}

test("runtime behavior: button click toggles minimal mode, localStorage, and app effects", async () => {
  const { windowMock, elements, localStorageMock } = createMockSpectatorEnv();

  let syncNoiseTickerCalled = 0;
  let renderCalled = 0;

  const mockApp = {
    state: {
      effects: {
        fuzzyEnabled: true,
        edgeOutlinesEnabled: true
      }
    },
    syncNoiseTicker: () => {
      syncNoiseTickerCalled++;
    },
    render: () => {
      renderCalled++;
    }
  };

  windowMock.__MAZEBENCH_APP__ = mockApp;

  const scriptCode = fs.readFileSync(liveExternalPlayPath, "utf8");
  const context = vm.createContext(windowMock);
  vm.runInContext(scriptCode, context);

  const minimalBtn = elements.get("playback-minimal-btn");
  assert.ok(minimalBtn, "#playback-minimal-btn must exist");

  // Initial state: not minimal
  assert.equal(minimalBtn.classList.contains("is-active"), false, "Initially not active");
  assert.equal(minimalBtn.getAttribute("aria-pressed"), "false", "Initially aria-pressed is false");
  assert.equal(mockApp.state.effects.fuzzyEnabled, true, "Initially fuzzyEnabled is true");

  // Click 1: Activate Minimal Mode
  minimalBtn.click();

  assert.equal(minimalBtn.classList.contains("is-active"), true, "Should be active after click");
  assert.equal(minimalBtn.getAttribute("aria-pressed"), "true", "aria-pressed should be true");
  assert.equal(localStorageMock.getItem("mazebench_spectator_minimal_mode"), "true", "Saved as true in storage");
  assert.equal(mockApp.state.effects.fuzzyEnabled, false, "fuzzyEnabled must be toggled to false");
  assert.ok(syncNoiseTickerCalled >= 1, "syncNoiseTicker must be called");
  assert.ok(renderCalled >= 1, "render must be called");

  // Click 2: Deactivate Minimal Mode
  const prevSyncCount = syncNoiseTickerCalled;
  const prevRenderCount = renderCalled;
  minimalBtn.click();

  assert.equal(minimalBtn.classList.contains("is-active"), false, "Should be inactive after second click");
  assert.equal(minimalBtn.getAttribute("aria-pressed"), "false", "aria-pressed should be false");
  assert.equal(localStorageMock.getItem("mazebench_spectator_minimal_mode"), "false", "Saved as false in storage");
  assert.equal(mockApp.state.effects.fuzzyEnabled, true, "fuzzyEnabled must be toggled back to true");
  assert.ok(syncNoiseTickerCalled > prevSyncCount, "syncNoiseTicker must be called on toggle back");
  assert.ok(renderCalled > prevRenderCount, "render must be called on toggle back");
});

test("runtime behavior: boots with minimal mode active if saved in localStorage", async () => {
  const { windowMock, elements } = createMockSpectatorEnv({
    initialStorage: { mazebench_spectator_minimal_mode: "true" }
  });

  let syncNoiseTickerCalled = 0;
  let renderCalled = 0;

  const mockApp = {
    state: {
      effects: {
        fuzzyEnabled: true,
        edgeOutlinesEnabled: true
      }
    },
    syncNoiseTicker: () => {
      syncNoiseTickerCalled++;
    },
    render: () => {
      renderCalled++;
    }
  };

  windowMock.__MAZEBENCH_APP__ = mockApp;

  const scriptCode = fs.readFileSync(liveExternalPlayPath, "utf8");
  const context = vm.createContext(windowMock);
  vm.runInContext(scriptCode, context);

  const minimalBtn = elements.get("playback-minimal-btn");
  assert.equal(minimalBtn.classList.contains("is-active"), true, "Must be .is-active on boot");
  assert.equal(minimalBtn.getAttribute("aria-pressed"), "true", "Must have aria-pressed='true' on boot");
  assert.equal(mockApp.state.effects.fuzzyEnabled, false, "fuzzyEnabled must be set to false on boot");
  assert.ok(syncNoiseTickerCalled >= 1, "syncNoiseTicker must be called on boot when active");
  assert.ok(renderCalled >= 1, "render must be called on boot when active");
});

test("runtime behavior: handles localStorage exceptions gracefully without throwing", () => {
  const { windowMock, elements } = createMockSpectatorEnv();

  // Make localStorage throw SecurityError
  windowMock.localStorage.getItem = () => {
    throw new Error("SecurityError: Access denied");
  };
  windowMock.localStorage.setItem = () => {
    throw new Error("SecurityError: Access denied");
  };

  const scriptCode = fs.readFileSync(liveExternalPlayPath, "utf8");
  const context = vm.createContext(windowMock);

  assert.doesNotThrow(() => {
    vm.runInContext(scriptCode, context);
  }, "Script execution must not throw when localStorage throws");

  const minimalBtn = elements.get("playback-minimal-btn");
  assert.doesNotThrow(() => {
    minimalBtn.click();
  }, "Clicking button must not throw when localStorage throws");
});

test("runtime behavior: delayed app mounting picks up minimal mode and clears polling interval", () => {
  const { windowMock, activeIntervals } = createMockSpectatorEnv({
    initialStorage: { mazebench_spectator_minimal_mode: "true" }
  });

  // Ensure window.__MAZEBENCH_APP__ is initially null / undefined
  assert.equal(windowMock.__MAZEBENCH_APP__, undefined);

  const scriptCode = fs.readFileSync(liveExternalPlayPath, "utf8");
  const context = vm.createContext(windowMock);
  vm.runInContext(scriptCode, context);

  // An interval with 50ms delay should have been registered for polling the app
  const appPollInterval = Array.from(activeIntervals.values()).find((entry) => entry.delay === 50);
  assert.ok(appPollInterval, "Should register polling interval with 50ms delay");
  assert.equal(appPollInterval.cleared, false, "Interval should initially not be cleared");

  // Tick the interval once while app is still not mounted
  appPollInterval.fn();
  assert.equal(appPollInterval.cleared, false, "Interval should still not be cleared if app is still missing");

  // Now simulate delayed app mounting (using renderOncePerFrame to also verify fallback)
  let syncNoiseTickerCalled = 0;
  let renderOncePerFrameCalled = 0;

  const mockApp = {
    state: {
      effects: {
        fuzzyEnabled: true,
        edgeOutlinesEnabled: true
      }
    },
    syncNoiseTicker: () => {
      syncNoiseTickerCalled++;
    },
    renderOncePerFrame: () => {
      renderOncePerFrameCalled++;
    }
  };

  windowMock.__MAZEBENCH_APP__ = mockApp;

  // Next tick of the interval should detect app, apply minimal mode, and clear interval
  appPollInterval.fn();

  assert.equal(appPollInterval.cleared, true, "Interval must be cleared once app is detected and synced");
  assert.equal(mockApp.state.effects.fuzzyEnabled, false, "fuzzyEnabled must be updated to false");
  assert.ok(syncNoiseTickerCalled >= 1, "syncNoiseTicker must have been called");
  assert.ok(renderOncePerFrameCalled >= 1, "renderOncePerFrame fallback must have been called");
});

test("runtime behavior: group cancel button sends application/json body and surfaces errors", async () => {
  const listeners = new Map();
  function makeElem(id) {
    return {
      id,
      disabled: false,
      hidden: false,
      textContent: "",
      innerHTML: "",
      addEventListener: (type, handler) => {
        if (!listeners.has(id)) listeners.set(id, new Map());
        if (!listeners.get(id).has(type)) listeners.get(id).set(type, []);
        listeners.get(id).get(type).push(handler);
      },
      trigger: async (type, event = {}) => {
        const list = listeners.get(id)?.get(type) || [];
        for (const fn of list) {
          await fn(event);
        }
      }
    };
  }

  const elems = new Map([
    ["external-group-status", makeElem("external-group-status")],
    ["external-group-claim-count", makeElem("external-group-claim-count")],
    ["external-group-entries", makeElem("external-group-entries")],
    ["cancel-external-group", makeElem("cancel-external-group")]
  ]);

  const fetchCalls = [];
  const alerts = [];
  let failNextCancel = false;

  const documentMock = {
    readyState: "complete",
    getElementById: (id) => elems.get(id) || null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {}
  };

  const windowMock = {
    document: documentMock,
    console,
    localStorage: { getItem: () => "en", setItem: () => {} },
    MazeBenchI18n: { getLanguage: () => "en", isZh: () => false },
    __EXTERNAL_PLAY_GROUP__: {
      group_id: "grp-cancel-1",
      mode: "concurrent",
      status: "running",
      entries: [{ entry_id: "e1", status: "running", model_name: "m1", replay_url: "/r/1" }]
    },
    alert: (msg) => alerts.push(msg),
    fetch: async (url, options = {}) => {
      fetchCalls.push({ url, options });
      if (url.endsWith("/cancel")) {
        if (failNextCancel) {
          return {
            ok: false,
            status: 415,
            json: async () => ({ error: "Unsupported Media Type" })
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            group_id: "grp-cancel-1",
            mode: "concurrent",
            status: "completed",
            entries: [{ entry_id: "e1", status: "cancelled", model_name: "m1", replay_url: "/r/1" }]
          })
        };
      }
      return { ok: true, status: 200, json: async () => windowMock.__EXTERNAL_PLAY_GROUP__ };
    },
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {}
  };
  windowMock.window = windowMock;
  windowMock.globalThis = windowMock;
  windowMock.self = windowMock;

  const scriptCode = fs.readFileSync(liveExternalPlayPath, "utf8");
  vm.runInContext(scriptCode, vm.createContext(windowMock));

  const cancelBtn = elems.get("cancel-external-group");
  await cancelBtn.trigger("click");

  const cancelCall = fetchCalls.find((c) => c.url.endsWith("/cancel"));
  assert.ok(cancelCall, "cancel endpoint must be requested");
  assert.equal(cancelCall.options.method, "POST");
  assert.equal(cancelCall.options.headers?.["Content-Type"], "application/json");
  assert.equal(cancelCall.options.body, "{}");
  assert.equal(elems.get("external-group-status").textContent, "completed");
  assert.equal(cancelBtn.disabled, false);
  assert.equal(alerts.length, 0);

  failNextCancel = true;
  await cancelBtn.trigger("click");
  assert.equal(alerts.length, 1, "cancel failure must alert user instead of failing silently");
  assert.match(alerts[0], /Unsupported Media Type/);
  assert.equal(cancelBtn.disabled, false, "cancel button must re-enable after error");
});

test("runtime behavior: #summary-json-link intercepts click and downloads authenticated summary Blob", async () => {
  const { windowMock, documentMock, elements } = createMockSpectatorEnv();

  const summaryListeners = [];
  const summaryJsonLink = {
    id: "summary-json-link",
    addEventListener: (type, handler) => {
      if (type === "click") summaryListeners.push(handler);
    }
  };
  elements.set("summary-json-link", summaryJsonLink);

  const appendedLinks = [];
  let clickedDownload = null;
  documentMock.body = {
    appendChild: (node) => appendedLinks.push(node)
  };
  documentMock.createElement = (tag) => {
    const node = {
      tagName: tag.toUpperCase(),
      href: "",
      download: "",
      style: {},
      click: () => {
        clickedDownload = { href: node.href, download: node.download };
      },
      remove: () => {}
    };
    return node;
  };

  let createdBlobParts = null;
  let revokedUrls = [];
  windowMock.Blob = class MockBlob {
    constructor(parts, opts) {
      this.parts = parts;
      this.type = opts?.type;
      createdBlobParts = parts;
    }
  };
  windowMock.URL = {
    createObjectURL: () => "blob:mock-summary-url",
    revokeObjectURL: (u) => revokedUrls.push(u)
  };
  const timeoutCallbacks = [];
  windowMock.setTimeout = (fn) => {
    timeoutCallbacks.push(fn);
    return timeoutCallbacks.length;
  };

  let summaryRequests = 0;
  let tokenRefreshCalls = 0;
  windowMock.fetch = async (url, options = {}) => {
    if (url.endsWith("/viewer-token")) {
      tokenRefreshCalls += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({ viewer_token: `tok-${tokenRefreshCalls}` })
      };
    }
    if (url.endsWith("/summary")) {
      summaryRequests += 1;
      const auth = options.headers?.Authorization || "";
      if (summaryRequests === 1) {
        assert.notEqual(auth, "", "first summary request should send current token when available");
        return { ok: false, status: 401, json: async () => ({ error: "expired" }) };
      }
      assert.equal(auth, `Bearer tok-${tokenRefreshCalls}`, "retry must use refreshed viewer token");
      return {
        ok: true,
        status: 200,
        json: async () => ({ run_id: "test-run-123", outcome: "won", novelty: 73 })
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        status: "running",
        action_seq: 0,
        as_of_event_id: 0,
        base_viewer_state: { v: 1, current_room: "level_HxI", player: { x: 1, y: 1 }, actors: [], gems: [] },
        current_viewer_state: { v: 1, current_room: "level_HxI", player: { x: 1, y: 1 }, actors: [], gems: [] }
      })
    };
  };

  const scriptCode = fs.readFileSync(liveExternalPlayPath, "utf8");
  vm.runInContext(scriptCode, vm.createContext(windowMock));
  await new Promise((r) => setImmediate(r));

  assert.equal(summaryListeners.length, 1, "#summary-json-link must have click handler bound");

  let prevented = false;
  await summaryListeners[0]({ preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true, "click handler must prevent default unauthenticated navigation");
  assert.equal(summaryRequests, 2, "401 must trigger viewerFetch token refresh and retry");
  assert.deepEqual(clickedDownload, { href: "blob:mock-summary-url", download: "summary.json" });
  assert.ok(createdBlobParts && JSON.parse(createdBlobParts[0]).novelty === 73);

  for (const cb of timeoutCallbacks) cb();
  assert.deepEqual(revokedUrls, ["blob:mock-summary-url"], "blob URL must be revoked after download");

  // Second click should reuse cached currentSummaryData without extra network requests
  await summaryListeners[0]({ preventDefault: () => {} });
  assert.equal(summaryRequests, 2, "cached currentSummaryData should be reused on subsequent downloads");
});

test("runtime behavior: showSummaryModal renews expired viewerToken via viewerFetch on 401", async () => {
  const { windowMock, elements } = createMockSpectatorEnv();
  elements.get("action-feed-list").replaceChildren = () => {};
  elements.set("external-status-pill", {
    id: "external-status-pill",
    textContent: "",
    className: ""
  });

  let tokenIssueCount = 0;
  let summaryAttempts = 0;
  windowMock.fetch = async (url, options = {}) => {
    if (url.endsWith("/viewer-token")) {
      tokenIssueCount += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({ viewer_token: `renewed-tok-${tokenIssueCount}` })
      };
    }
    if (url.endsWith("/snapshot")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          status: "won",
          action_seq: 0,
          as_of_event_id: 0,
          base_viewer_state: { v: 1, current_room: "level_HxI", player: { x: 1, y: 1 }, actors: [], gems: [] },
          current_viewer_state: { v: 1, current_room: "level_HxI", player: { x: 1, y: 1 }, actors: [], gems: [] }
        })
      };
    }
    if (url.endsWith("/summary")) {
      summaryAttempts += 1;
      if (summaryAttempts === 1) {
        return { ok: false, status: 401, json: async () => ({ error: "token expired" }) };
      }
      assert.equal(options.headers?.Authorization, `Bearer renewed-tok-${tokenIssueCount}`);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          outcome: "won",
          elapsed_seconds: 95,
          actions_total: 42,
          gems_collected: 7,
          rooms_visited: 4,
          declared_cli: "test-cli"
        })
      };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };

  const scriptCode = fs.readFileSync(liveExternalPlayPath, "utf8");
  vm.runInContext(scriptCode, vm.createContext(windowMock));
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(summaryAttempts, 2, "showSummaryModal must retry /summary after refreshing viewer token on 401");
  assert.equal(tokenIssueCount, 2, "viewer token must be obtained initially and refreshed once on 401");
  assert.equal(elements.get("summary-actions").textContent, 42);
  assert.equal(elements.get("summary-gems").textContent, 7);
  assert.equal(elements.get("summary-rooms").textContent, 4);
  assert.equal(elements.get("summary-overlay").hidden, false);
});

test("runtime behavior: leaderboard onLanguageSwitch does not throw and heatmap pre-parses/strides long trajectories", async () => {
  const leaderboardPath = path.join(rootDir, "public", "ai-leaderboard.js");
  const scriptCode = fs.readFileSync(leaderboardPath, "utf8");

  const docListeners = new Map();
  const elemMap = new Map();
  function makeNode(selectorKey) {
    const attrs = new Map();
    const classes = new Set();
    return {
      selectorKey,
      hidden: false,
      textContent: "",
      innerHTML: "",
      value: 0,
      min: 0,
      max: 0,
      dataset: {},
      style: { setProperty: () => {} },
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        contains: (c) => classes.has(c)
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => attrs.get(k) || null,
      addEventListener: () => {},
      replaceChildren: (...children) => {
        elemMap.get(selectorKey)._children = children;
      },
      append: () => {},
      getBoundingClientRect: () => ({ width: 320, height: 150 }),
      getContext: () => ({
        scale: () => {},
        clearRect: () => {},
        beginPath: () => {},
        moveTo: () => {},
        lineTo: () => {},
        closePath: () => {},
        stroke: () => {},
        fill: () => {},
        fillText: () => {},
        arc: () => {},
        save: () => {},
        restore: () => {},
        createLinearGradient: () => ({ addColorStop: () => {} })
      })
    };
  }

  for (const id of [
    "#bar-title",
    "#leaderboard-bars",
    "#leaderboard-empty",
    "#run-detail",
    "#run-detail-empty",
    "#run-detail-content",
    "#diag-model-title",
    "#diag-badges",
    "#diag-rooms",
    "#diag-gems",
    "#diag-moves",
    "#diag-actions",
    "#diag-actions-label",
    "#diag-status",
    "#diag-rooms-badge",
    "#diag-gems-badge",
    "#diag-novelty-badge",
    "#diag-rooms-canvas",
    "#diag-gems-canvas",
    "#diag-novelty-canvas",
    "#diag-unique-cells",
    "#diag-source-link",
    "#diag-heatmap-container",
    "#diag-play-btn",
    "#diag-scrubber",
    "#diag-step-counter"
  ]) {
    elemMap.set(id, makeNode(id));
  }

  let lang = "zh";
  const intervals = new Map();
  let nextTimerId = 1;

  const longTrajectory = Array.from({ length: 10000 }, (_, i) => ({
    seq: i + 1,
    room: i % 2 === 0 ? "level_HxI" : "level_IxI",
    x: i % 16,
    y: Math.floor(i / 16) % 16
  }));

  const documentMock = {
    readyState: "complete",
    querySelector: (sel) => {
      for (const part of sel.split(",").map((s) => s.trim())) {
        if (elemMap.has(part)) return elemMap.get(part);
      }
      return null;
    },
    querySelectorAll: () => [],
    createElement: (tag) => makeNode(`created-${tag}`),
    addEventListener: (type, handler) => {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(handler);
    }
  };

  const windowMock = {
    document: documentMock,
    console,
    devicePixelRatio: 1,
    localStorage: { getItem: () => lang, setItem: () => {} },
    i18n: {
      isZh: () => lang === "zh",
      getLanguage: () => lang,
      t: (k) => k,
      applyI18n: () => {}
    },
    MazeBenchI18n: {
      isZh: () => lang === "zh",
      getLanguage: () => lang
    },
    addEventListener: () => {},
    setInterval: (fn, ms) => {
      const id = nextTimerId++;
      intervals.set(id, { fn, ms, cleared: false });
      return id;
    },
    clearInterval: (id) => {
      const entry = intervals.get(id);
      if (entry) entry.cleared = true;
    },
    fetch: async (url) => {
      if (url === "/api/agent/leaderboard") {
        return {
          ok: true,
          json: async () => ({
            standard: {
              by_gems: {
                per_model: [
                  {
                    id: "ext-lb-1",
                    model_name: "demo-model",
                    room_count: 2,
                    gem_count: 1,
                    room_percentage: 1,
                    gem_percentage: 2,
                    moves: 10000,
                    max_actions: 10000,
                    status: "finished",
                    url: "/external-play/ext-lb-1"
                  }
                ],
                all_runs: []
              },
              by_rooms: { per_model: [], all_runs: [] }
            }
          })
        };
      }
      return {
        ok: true,
        json: async () => ({
          turns: 10000,
          room_count: 2,
          gem_count: 1,
          unique_cells: 512,
          trajectory: longTrajectory
        })
      };
    }
  };
  windowMock.window = windowMock;
  windowMock.globalThis = windowMock;
  windowMock.self = windowMock;

  vm.runInContext(scriptCode, vm.createContext(windowMock));
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  assert.match(elemMap.get("#bar-title").textContent, /收集最多宝石/);
  assert.match(elemMap.get("#diag-heatmap-container").innerHTML, /<svg /);
  assert.match(elemMap.get("#diag-step-counter").textContent, /10000 \/ 10000/);

  // Language switch must not throw TypeError (previously accessed non-existent state.runs)
  lang = "en";
  for (const evt of ["languagechange", "mazebench:langchange"]) {
    const handlers = docListeners.get(evt) || [];
    assert.ok(handlers.length >= 1, `must listen for ${evt}`);
    assert.doesNotThrow(() => {
      for (const h of handlers) h();
    }, `${evt} handler must not throw`);
  }
  await new Promise((r) => setImmediate(r));
  assert.equal(elemMap.get("#bar-title").textContent, "GEMS COLLECTED");
  assert.equal(elemMap.get("#diag-status").textContent, "FINISHED");

  // Long trajectory playback must stride > 1 step per 60ms frame and finish cleanly
  const playBtn = elemMap.get("#diag-play-btn");
  assert.equal(typeof playBtn.onclick, "function");
  playBtn.onclick();
  const activeTimer = Array.from(intervals.values()).find((t) => !t.cleared && t.ms === 60);
  assert.ok(activeTimer, "play button should start 60ms playback timer");

  activeTimer.fn();
  const stepAfterOneTick = Number(elemMap.get("#diag-scrubber").value);
  assert.ok(stepAfterOneTick > 1, `expected stride > 1 for 10000-step trajectory, got ${stepAfterOneTick}`);

  let guard = 0;
  while (!activeTimer.cleared && guard < 400) {
    activeTimer.fn();
    guard += 1;
  }
  assert.equal(activeTimer.cleared, true, "long trajectory playback must complete within 400 frames");
  assert.equal(Number(elemMap.get("#diag-scrubber").value), 10000);
});


