(() => {
  const MODEL_FAMILY_COLORS = {
    claude: "#ff9b45",
    gemini: "#b18cff",
    gemma: "#b18cff",
    gpt: "#72c7ff",
    kimi: "#67d88b",
    deepseek: "#4fd6c8",
    qwen: "#ff7db8",
    llama: "#f3c05f",
    mistral: "#cf8cff",
    grok: "#d8dd6b"
  };
  const MODEL_FALLBACK_COLORS = [
    "#4fd6c8",
    "#ff7db8",
    "#f3c05f",
    "#7ea6ff",
    "#ff8a72",
    "#cf8cff",
    "#d8dd6b"
  ];
  const DEFAULT_MODEL_COLOR = "#aeb8d8";

  const state = {
    data: null,
    metric: "gems",       // "gems" | "rooms"
    budget: "all",        // "token_100m" | "token_200m" | "all"
    agg: "per_model",     // "per_model" | "all_runs"
    sort: "score",        // "score" | "recent"
    selectedId: "",
    filterPanelOpen: false
  };

  const elements = {};

  function refreshElements() {
    elements.barTitle = document.querySelector("#bar-title");
    elements.filtersButton = document.querySelector("#filters-button");
    elements.filterPanel = document.querySelector("#leaderboard-filter-panel");
    elements.filterDone = document.querySelector("#filter-panel-done");
    elements.resultsCount = document.querySelector("#results-count");
    elements.bars = document.querySelector("#leaderboard-bars");
    elements.empty = document.querySelector("#leaderboard-empty");
    elements.emptyTitle = document.querySelector("#leaderboard-empty strong");
    elements.emptyDesc = document.querySelector("#leaderboard-empty span");
    elements.detail = document.querySelector("#run-detail, #leaderboard-selected-detail");
    elements.detailEmpty = document.querySelector("#run-detail-empty");
    elements.detailContent = document.querySelector("#run-detail-content");
    elements.selectedName = document.querySelector("#selected-run-name");
    elements.selectedMeta = document.querySelector("#selected-run-meta");
    elements.sourceLink = document.querySelector("#run-source-link, #selected-run-link");
    elements.selectedRooms = document.querySelector("#selected-rooms");
    elements.selectedGems = document.querySelector("#selected-gems");
    elements.selectedMoves = document.querySelector("#selected-moves");

    // 全尺寸诊断仪表盘节点
    elements.diagTitle = document.querySelector("#diag-model-title");
    elements.diagBadges = document.querySelector("#diag-badges");
    elements.diagRooms = document.querySelector("#diag-rooms");
    elements.diagGems = document.querySelector("#diag-gems");
    elements.diagMoves = document.querySelector("#diag-moves");
    elements.diagTokensCard = document.querySelector("#diag-tokens-card");
    elements.diagTokens = document.querySelector("#diag-tokens");
    elements.diagCostCard = document.querySelector("#diag-cost-card");
    elements.diagCost = document.querySelector("#diag-cost");
    elements.diagRoomsBadge = document.querySelector("#diag-rooms-badge");
    elements.diagGemsBadge = document.querySelector("#diag-gems-badge");
    elements.diagNoveltyBadge = document.querySelector("#diag-novelty-badge");
    elements.diagRoomsCanvas = document.querySelector("#diag-rooms-canvas");
    elements.diagGemsCanvas = document.querySelector("#diag-gems-canvas");
    elements.diagNoveltyCanvas = document.querySelector("#diag-novelty-canvas");
    elements.diagUniqueCells = document.querySelector("#diag-unique-cells");
    elements.diagSourceLink = document.querySelector("#diag-source-link, #run-source-link");
    elements.diagHeatmapContainer = document.querySelector("#diag-heatmap-container");
    elements.diagPlayBtn = document.querySelector("#diag-play-btn");
    elements.diagScrubber = document.querySelector("#diag-scrubber");
    elements.diagStepCounter = document.querySelector("#diag-step-counter");
  }

  function modelColor(modelName) {
    if (!modelName) return DEFAULT_MODEL_COLOR;
    const clean = String(modelName).trim().toLowerCase();
    for (const [key, color] of Object.entries(MODEL_FAMILY_COLORS)) {
      if (clean.includes(key)) return color;
    }
    let hash = 0;
    for (const char of clean) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
    return MODEL_FALLBACK_COLORS[hash % MODEL_FALLBACK_COLORS.length];
  }

  function escapeText(text) {
    return String(text || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  // 紧凑格式化 Token 数量与预估费用
  function formatCompactTokens(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) return "0";
    if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(n % 1_000_000_000 === 0 ? 0 : 2)}B`;
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 2)}M`;
    if (n >= 1_000) return `${(n / 1_000).toFixed(n % 1_000 === 0 ? 0 : 1)}K`;
    return String(Math.round(n));
  }

  function formatCostUsd(value) {
    if (value === null || value === undefined || value === "") return null;
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) return null;
    if (n === 0) return "~$0.00";
    if (n < 0.01) return `~$${n.toFixed(4)}`;
    return `~$${n.toFixed(2)}`;
  }

  function updateFilterIndicators() {
    document.querySelectorAll(".filter-options").forEach((group) => {
      const active = group.querySelector(".filter-option[aria-pressed='true']");
      if (!active || active.offsetWidth === 0) return;
      const left = active.offsetLeft;
      const width = active.offsetWidth;
      group.style.setProperty("--indicator-x", `${left}px`);
      group.style.setProperty("--indicator-width", `${width}px`);
    });
  }

  function positionFilterPanel() {
    if (!elements.filtersButton || !elements.filterPanel) return;
    const rect = elements.filtersButton.getBoundingClientRect();
    const panelWidth = Math.min(390, window.innerWidth - 32);
    const left = Math.max(16, Math.min(window.innerWidth - panelWidth - 16, rect.right - panelWidth));
    const top = Math.min(window.innerHeight - 120, rect.bottom + 10);
    elements.filterPanel.style.left = `${left}px`;
    elements.filterPanel.style.top = `${top}px`;
  }

  function setFilterPanelOpen(nextOpen) {
    state.filterPanelOpen = Boolean(nextOpen);
    if (elements.filtersButton) {
      elements.filtersButton.setAttribute("aria-expanded", state.filterPanelOpen ? "true" : "false");
    }
    if (elements.filterPanel) {
      elements.filterPanel.hidden = !state.filterPanelOpen;
    }
    if (state.filterPanelOpen) {
      positionFilterPanel();
      requestAnimationFrame(() => updateFilterIndicators());
    }
  }

  function syncFiltersButtonState(matchingCount) {
    if (elements.resultsCount) {
      elements.resultsCount.textContent = isZh()
        ? `${matchingCount} 条匹配记录`
        : `${matchingCount} matching runs`;
    }
    if (elements.filtersButton) {
      const isFiltered = state.budget !== "all" || state.agg !== "per_model" || state.sort !== "score";
      elements.filtersButton.setAttribute("data-active", isFiltered ? "true" : "false");
    }
  }

  function wireFilters() {
    refreshElements();

    if (elements.filtersButton) {
      elements.filtersButton.addEventListener("click", (event) => {
        event.stopPropagation();
        setFilterPanelOpen(!state.filterPanelOpen);
      });
    }

    if (elements.filterDone) {
      elements.filterDone.addEventListener("click", () => {
        setFilterPanelOpen(false);
      });
    }

    document.addEventListener("click", (event) => {
      if (!state.filterPanelOpen) return;
      if (elements.filterPanel?.contains(event.target) || elements.filtersButton?.contains(event.target)) return;
      setFilterPanelOpen(false);
    });

    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && state.filterPanelOpen) {
        setFilterPanelOpen(false);
      }
    });

    // 1. Token budget tier: token_100m | token_200m | all
    document.querySelectorAll("[data-budget]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.budget = btn.dataset.budget;
        document.querySelectorAll("[data-budget]").forEach((b) => {
          b.setAttribute("aria-pressed", b.dataset.budget === state.budget ? "true" : "false");
        });
        updateFilterIndicators();
        renderView();
      });
    });

    // 2. Metric: gems | rooms
    document.querySelectorAll("[data-metric]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.metric = btn.dataset.metric;
        document.querySelectorAll("[data-metric]").forEach((b) => {
          b.setAttribute("aria-pressed", b.dataset.metric === state.metric ? "true" : "false");
        });
        updateFilterIndicators();
        renderView();
      });
    });

    // 3. Aggregation: per_model | all_runs
    document.querySelectorAll("[data-agg]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.agg = btn.dataset.agg;
        document.querySelectorAll("[data-agg]").forEach((b) => {
          b.setAttribute("aria-pressed", b.dataset.agg === state.agg ? "true" : "false");
        });
        updateFilterIndicators();
        renderView();
      });
    });

    // 4. Sort order: score | recent
    document.querySelectorAll("[data-sort]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.sort = btn.dataset.sort;
        document.querySelectorAll("[data-sort]").forEach((b) => {
          b.setAttribute("aria-pressed", b.dataset.sort === state.sort ? "true" : "false");
        });
        updateFilterIndicators();
        renderView();
      });
    });
  }

  async function fetchLeaderboardData() {
    refreshElements();
    try {
      const res = await fetch("/api/agent/leaderboard", { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}: Failed to load leaderboard data.`);
      state.data = await res.json();
      renderView();
    } catch (e) {
      console.error("[Leaderboard] Fetch error:", e);
      refreshElements();
      if (elements.bars) {
        elements.bars.innerHTML = `<p class="ai-error" style="color:#f87171;padding:24px;text-align:center;">${escapeText(e.message || "Failed to load leaderboard data.")}</p>`;
      }
    }
  }

  function deriveTokenTierEntries(targetTokens) {
    const allDim = state.metric === "rooms" ? state.data?.all?.by_rooms : state.data?.all?.by_gems;
    const allRuns = (allDim && allDim.all_runs) || [];
    const matched = allRuns.filter((item) => Boolean(item.is_token_limited) && Number(item.max_tokens) === targetTokens);
    if (state.agg === "all_runs") return matched;
    // 同模型仅保留最佳一条（all_runs 已按分数降序排列）
    const seen = new Set();
    const bestPerModel = [];
    for (const item of matched) {
      const key = String(item.model_name || item.model || "").trim().toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      bestPerModel.push(item);
    }
    return bestPerModel;
  }

  function getActiveEntries() {
    if (!state.data) return [];
    let entries = [];
    if (state.data[state.budget]) {
      const scopeData = state.data[state.budget];
      const dimension = state.metric === "rooms" ? scopeData.by_rooms : scopeData.by_gems;
      entries = [...((dimension && dimension[state.agg]) || [])];
    } else if (state.budget === "token_100m") {
      entries = deriveTokenTierEntries(100_000_000);
    } else if (state.budget === "token_200m") {
      entries = deriveTokenTierEntries(200_000_000);
    } else {
      const allData = state.data.all || { by_rooms: { per_model: [], all_runs: [] }, by_gems: { per_model: [], all_runs: [] } };
      const dimension = state.metric === "rooms" ? allData.by_rooms : allData.by_gems;
      entries = [...((dimension && dimension[state.agg]) || [])];
    }

    if (state.sort === "recent") {
      entries.sort((a, b) => {
        const cmp = String(b.created_at || "").localeCompare(String(a.created_at || ""));
        return cmp !== 0 ? cmp : String(b.id || "").localeCompare(String(a.id || ""));
      });
    }

    return entries;
  }

  function isZh() {
    if (window.MazeBenchI18n && typeof window.MazeBenchI18n.getLanguage === "function") {
      return window.MazeBenchI18n.getLanguage() === "zh";
    }
    if (window.i18n && typeof window.i18n.isZh === "function") {
      return Boolean(window.i18n.isZh());
    }
    try {
      return localStorage.getItem("mazebench_locale") === "zh" || localStorage.getItem("mazebench_lang") === "zh";
    } catch (_e) {
      return false;
    }
  }

  function renderView() {
    refreshElements();
    if (!elements.bars) return;

    // 严格单语标题更新
    if (elements.barTitle) {
      if (isZh()) {
        elements.barTitle.textContent = state.metric === "rooms" ? "探索最多房间" : "收集最多宝石";
      } else {
        elements.barTitle.textContent = state.metric === "rooms" ? "Rooms visited" : "Gems collected";
      }
    }

    const entries = getActiveEntries();
    syncFiltersButtonState(entries.length);

    if (elements.empty) {
      const hasAnyRuns = Number(state.data?.total_named_runs || 0) > 0;
      if (elements.emptyTitle && elements.emptyDesc) {
        if (hasAnyRuns) {
          elements.emptyTitle.textContent = isZh() ? "当前筛选条件下暂无匹配记录" : "No runs match the current filters";
          elements.emptyDesc.textContent = isZh()
            ? "可切换 Token 档位或选择「全部」查看所有评测记录。"
            : "Try switching the token budget tier or selecting All to see every run.";
        } else {
          elements.emptyTitle.textContent = isZh() ? "暂无带模型名称的评测记录" : "No named agent runs yet";
          elements.emptyDesc.textContent = isZh()
            ? "创建场次或通过 MCP 运行评测时输入模型名称，即可登上荣誉榜！"
            : "Specify a model name when launching runs or via MCP to appear on the leaderboard!";
        }
      }
      elements.empty.hidden = entries.length > 0;
      elements.empty.style.display = entries.length > 0 ? "none" : "flex";
    }

    if (!entries.length) {
      elements.bars.replaceChildren();
      if (elements.detail) elements.detail.hidden = true;
      return;
    }

    // 如果当前选中的不在列表中，默认选中第一条
    if (!entries.some((e) => e.id === state.selectedId)) {
      state.selectedId = entries[0].id;
    }

    elements.bars.dataset.metric = state.metric;
    elements.bars.replaceChildren(...entries.map((entry, index) => createLeaderboardBar(entry, index)));

    renderDetail(entries.find((e) => e.id === state.selectedId) || entries[0]);
    if (state.filterPanelOpen) updateFilterIndicators();
  }

  function createLeaderboardBar(entry, index) {
    const isRooms = state.metric === "rooms";
    const percentage = isRooms ? (entry.room_percentage ?? 0) : (entry.gem_percentage ?? 0);
    const roomMax = entry.room_total || 256;
    const gemMax = entry.gem_total || 90;
    const primaryScoreText = isRooms
      ? (isZh() ? `${entry.room_count} / ${roomMax} 房间` : `${entry.room_count} / ${roomMax} rooms`)
      : (isZh() ? `${entry.gem_count} / ${gemMax} 宝石` : `${entry.gem_count} / ${gemMax} gems`);

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "leaderboard-bar";
    btn.setAttribute("role", "listitem");
    btn.setAttribute("aria-pressed", entry.id === state.selectedId ? "true" : "false");
    btn.dataset.runId = entry.id;

    // 前三名样式高亮
    if (index === 0) btn.classList.add("rank-top-1");
    else if (index === 1) btn.classList.add("rank-top-2");
    else if (index === 2) btn.classList.add("rank-top-3");

    const color = modelColor(entry.model_name || entry.model);
    btn.style.setProperty("--bar-value", `${percentage}%`);
    btn.style.setProperty("--model-accent", color);

    const identity = document.createElement("span");
    identity.className = "leaderboard-bar__identity";

    const modelSpan = document.createElement("span");
    modelSpan.className = "leaderboard-bar__model";

    const nameStrong = document.createElement("strong");
    nameStrong.textContent = entry.model_name || entry.model || "Unknown";
    nameStrong.title = nameStrong.textContent;
    nameStrong.style.color = color;

    const configSmall = document.createElement("small");
    const metaParts = [];
    if (entry.harness) metaParts.push(entry.harness);
    const isTokenLimited = Boolean(entry.is_token_limited || entry.max_tokens);
    const tokensUsed = entry.tokens_used ?? entry.token_usage?.total_tokens ?? null;
    const estCost = entry.estimated_cost_usd ?? entry.token_usage?.estimated_cost_usd ?? null;
    // 显式三态预算标签（token / time / actions）
    if (isTokenLimited) {
      const budgetLabel = entry.limit_label || formatCompactTokens(entry.max_tokens);
      if (tokensUsed != null) {
        metaParts.push(`🪙 ${formatCompactTokens(tokensUsed)} / ${budgetLabel}`);
      } else {
        metaParts.push(`🪙 ${budgetLabel}`);
      }
    } else if (entry.is_time_limited && entry.duration_ms) {
      const mins = Math.round(Number(entry.duration_ms) / 60000);
      metaParts.push(mins >= 1 ? `⏱️ ${mins}m` : `⏱️ ${Math.round(Number(entry.duration_ms) / 1000)}s`);
    } else if (entry.max_actions && entry.max_actions !== 256) {
      metaParts.push(`🎯 ${entry.max_actions}`);
    }
    const costStr = formatCostUsd(estCost);
    if (costStr) {
      metaParts.push(costStr);
    }
    if (entry.elapsed_seconds) {
      const elapsedMin = Math.round(Number(entry.elapsed_seconds) / 60);
      if (elapsedMin > 0 && !entry.is_time_limited) metaParts.push(`${elapsedMin}m`);
    }
    configSmall.textContent = metaParts.join(" · ") || entry.config_label || entry.harness || "";

    modelSpan.append(nameStrong, configSmall);
    identity.append(modelSpan);

    const plot = document.createElement("span");
    plot.className = "leaderboard-bar__plot";

    const fill = document.createElement("span");
    fill.className = "leaderboard-bar__fill";

    const val = document.createElement("span");
    val.className = "leaderboard-bar__value";
    val.textContent = `${percentage}%`;
    val.title = primaryScoreText;

    plot.append(fill, val);
    btn.append(identity, plot);

    btn.addEventListener("click", () => {
      state.selectedId = entry.id;
      document.querySelectorAll(".leaderboard-bar").forEach((b) => {
        b.setAttribute("aria-pressed", b.dataset.runId === entry.id ? "true" : "false");
      });
      renderDetail(entry);
    });

    return btn;
  }

  const ROOM_COORD_PATTERN = /^level_([A-Z])x([A-Z])$/i;
  const HEATMAP_MAX_PLAYBACK_FRAMES = 300;
  // 预计算访问频次对应的填充色查找表（count >= 6 饱和）
  const HEATMAP_FILL_LUT = Array.from({ length: 7 }, (_, count) => {
    const t = Math.min(1, Math.max(0, count - 1) / 5);
    const hue = 195 - t * 18;
    const lightness = 38.66 + t * 37.34;
    return `hsl(${hue.toFixed(2)} 88% ${lightness.toFixed(2)}%)`;
  });

  let currentPlayback = {
    timer: null,
    isPlaying: false,
    trajectory: [],
    currentStep: 0,
    runId: null,
    bounds: null,
    stepStride: 1,
    renderedStep: 0,
    cellVisits: null
  };

  function stopPlayback() {
    if (currentPlayback.timer) {
      clearInterval(currentPlayback.timer);
      currentPlayback.timer = null;
    }
    currentPlayback.isPlaying = false;
    if (elements.diagPlayBtn) elements.diagPlayBtn.textContent = "▶";
  }

  function drawCoordinatedChart(canvas, points, options = {}) {
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    const width = rect.width || 320;
    const height = rect.height || 150;
    canvas.width = width * dpr;
    canvas.height = height * dpr;
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, width, height);

    const {
      lineColor = "#65f3d4",
      fillColor = "rgba(101, 243, 212, 0.18)",
      isStep = false,
      isPercentage = false,
      yMin = 0,
      yMax = 10,
      yTicks = null,
      maxStep = 256
    } = options;

    const padLeft = isPercentage ? 38 : 28;
    const padRight = 14;
    const padTop = 14;
    const padBottom = 22;
    const plotW = width - padLeft - padRight;
    const plotH = height - padTop - padBottom;

    // 1. 计算与生成 y 轴刻度
    let ticks = [];
    if (isPercentage) {
      ticks = [
        { v: 100, label: "100%" },
        { v: 75, label: "75%" },
        { v: 50, label: "50%" },
        { v: 25, label: "25%" },
        { v: 0, label: "0%" }
      ];
    } else if (yTicks && yTicks.length) {
      ticks = yTicks.map((t) => ({ v: t, label: String(t) }));
    } else {
      const effMin = yMin;
      const effMax = Math.max(effMin + 1, yMax);
      if (effMax - effMin <= 4) {
        for (let v = effMax; v >= effMin; v--) {
          ticks.push({ v, label: String(v) });
        }
      } else {
        const step = Math.max(1, Math.ceil((effMax - effMin) / 4));
        for (let v = effMax; v >= effMin; v -= step) {
          ticks.push({ v, label: String(v) });
        }
        if (!ticks.some((t) => t.v === effMin)) {
          ticks.push({ v: effMin, label: String(effMin) });
        }
      }
    }

    const domainMin = isPercentage ? 0 : Math.min(...ticks.map((t) => t.v));
    const domainMax = isPercentage ? 100 : Math.max(...ticks.map((t) => t.v));
    const domainRange = domainMax - domainMin || 1;

    // 2. 绘制水平网格参考线与 y 轴标签
    ctx.font = '10px "JetBrains Mono", monospace, sans-serif';
    ctx.textBaseline = "middle";

    ticks.forEach((tick) => {
      const y = padTop + plotH - ((tick.v - domainMin) / domainRange) * plotH;

      ctx.beginPath();
      ctx.moveTo(padLeft, y);
      ctx.lineTo(padLeft + plotW, y);
      ctx.strokeStyle = "rgba(255, 255, 255, 0.08)";
      ctx.lineWidth = 1;
      ctx.stroke();

      ctx.fillStyle = "#64748b";
      ctx.textAlign = "right";
      ctx.fillText(tick.label, padLeft - 6, y);
    });

    // 3. 绘制 x 轴底部起止步数刻度
    ctx.textBaseline = "bottom";
    ctx.fillStyle = "#64748b";
    ctx.textAlign = "left";
    ctx.fillText("1", padLeft, height - 2);
    ctx.textAlign = "right";
    ctx.fillText(maxStep.toLocaleString(), padLeft + plotW, height - 2);

    if (!points || points.length === 0) return;

    // 4. 将数据点映射到画布像素
    const coords = [];
    const totalPoints = points.length;

    for (let i = 0; i < totalPoints; i++) {
      const p = points[i];
      const stepIdx = p.seq != null ? p.seq : (i + 1);
      const ratio = maxStep > 1 ? Math.max(0, Math.min(1, (stepIdx - 1) / (maxStep - 1))) : 0;
      const x = padLeft + ratio * plotW;
      const clampedV = Math.max(domainMin, Math.min(domainMax, p.v));
      const y = padTop + plotH - ((clampedV - domainMin) / domainRange) * plotH;
      coords.push({ x, y });
    }

    if (coords.length === 1) {
      coords.push({ x: padLeft + plotW, y: coords[0].y });
    }

    // 5. 区域填充
    ctx.beginPath();
    ctx.moveTo(coords[0].x, padTop + plotH);
    if (isStep) {
      for (let i = 0; i < coords.length; i++) {
        if (i > 0) ctx.lineTo(coords[i].x, coords[i - 1].y);
        ctx.lineTo(coords[i].x, coords[i].y);
      }
    } else {
      coords.forEach((c) => ctx.lineTo(c.x, c.y));
    }
    ctx.lineTo(coords[coords.length - 1].x, padTop + plotH);
    ctx.closePath();

    const grad = ctx.createLinearGradient(0, padTop, 0, padTop + plotH);
    grad.addColorStop(0, fillColor);
    grad.addColorStop(1, "rgba(0, 0, 0, 0)");
    ctx.fillStyle = grad;
    ctx.fill();

    // 6. 曲线主体
    ctx.beginPath();
    ctx.moveTo(coords[0].x, coords[0].y);
    if (isStep) {
      for (let i = 1; i < coords.length; i++) {
        ctx.lineTo(coords[i].x, coords[i - 1].y);
        ctx.lineTo(coords[i].x, coords[i].y);
      }
    } else {
      for (let i = 1; i < coords.length; i++) {
        ctx.lineTo(coords[i].x, coords[i].y);
      }
    }
    ctx.strokeStyle = lineColor;
    ctx.lineWidth = 2.5;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    ctx.stroke();

    // 7. 终点高亮发光小圆点
    const last = coords[coords.length - 1];
    ctx.save();
    ctx.shadowColor = lineColor;
    ctx.shadowBlur = 8;
    ctx.beginPath();
    ctx.arc(last.x, last.y, 4, 0, Math.PI * 2);
    ctx.fillStyle = lineColor;
    ctx.fill();
    ctx.restore();
  }

  function drawMiniCharts(diag) {
    if (!diag) return;
    const isTokenDiag = Boolean(diag.is_token_limited || diag.max_tokens);
    const maxMoves = Math.max(1, diag.turns || (isTokenDiag ? 1 : (diag.max_actions || 256)));

    // 1. Rooms visited (图 1: 阶梯折线，y轴起点为 1)
    const rooms = Math.max(1, diag.room_count || 1);
    const roomsPoints =
      diag.progress_curve && diag.progress_curve.length > 0
        ? diag.progress_curve.map((p) => ({ seq: p.seq || p.action_seq, v: p.rooms || 1 }))
        : [{ seq: 1, v: 1 }, { seq: maxMoves, v: rooms }];

    let roomTicks = [1, 3, 6, 8, 10];
    if (rooms <= 4) {
      roomTicks = Array.from({ length: rooms }, (_, i) => i + 1);
    } else {
      roomTicks = [1, Math.round(rooms * 0.3), Math.round(rooms * 0.6), Math.round(rooms * 0.8), rooms];
      roomTicks = [...new Set(roomTicks)].sort((a, b) => a - b);
    }

    drawCoordinatedChart(elements.diagRoomsCanvas, roomsPoints, {
      lineColor: "#65f3d4",
      fillColor: "rgba(101, 243, 212, 0.22)",
      isStep: true,
      isPercentage: false,
      yMin: 1,
      yMax: rooms,
      yTicks: roomTicks,
      maxStep: maxMoves
    });
    if (elements.diagRoomsBadge) elements.diagRoomsBadge.textContent = rooms;

    // 2. Gems collected (图 2: 阶梯折线，从 0 开始)
    const gems = diag.gem_count || 0;
    const gemsPoints =
      diag.progress_curve && diag.progress_curve.length > 0
        ? diag.progress_curve.map((p) => ({ seq: p.seq || p.action_seq, v: p.gems || 0 }))
        : [{ seq: 1, v: 0 }, { seq: maxMoves, v: gems }];

    const gemTicks = gems <= 1 ? [0, 1] : [0, Math.round(gems / 2), gems];

    drawCoordinatedChart(elements.diagGemsCanvas, gemsPoints, {
      lineColor: "#fcd34d",
      fillColor: "rgba(252, 211, 77, 0.22)",
      isStep: true,
      isPercentage: false,
      yMin: 0,
      yMax: Math.max(1, gems),
      yTicks: gemTicks,
      maxStep: maxMoves
    });
    if (elements.diagGemsBadge) elements.diagGemsBadge.textContent = gems;

    // 3. Board-state novelty (图 3: 波动折线，固定 0%~100% 刻度)
    const noveltyPoints =
      diag.novelty_curve && diag.novelty_curve.length > 0
        ? diag.novelty_curve.map((p) => ({ seq: p.seq, v: p.pct }))
        : [{ seq: 1, v: 100 }, { seq: Math.round(maxMoves * 0.5), v: 75 }, { seq: maxMoves, v: 80 }];

    drawCoordinatedChart(elements.diagNoveltyCanvas, noveltyPoints, {
      lineColor: "#f472b6",
      fillColor: "rgba(244, 114, 182, 0.22)",
      isStep: false,
      isPercentage: true,
      maxStep: maxMoves
    });
    const lastNovelty = noveltyPoints[noveltyPoints.length - 1]?.v || 0;
    if (elements.diagNoveltyBadge) elements.diagNoveltyBadge.textContent = `${lastNovelty}%`;
  }

  // 一次性预解析轨迹点的房间坐标与单元格键，避免播放期间每帧重复正则匹配
  function parseTrajectory(rawTrajectory) {
    if (!Array.isArray(rawTrajectory) || rawTrajectory.length === 0) return [];
    const parsed = new Array(rawTrajectory.length);
    for (let i = 0; i < rawTrajectory.length; i++) {
      const point = rawTrajectory[i] || {};
      const match = ROOM_COORD_PATTERN.exec(String(point.room || ""));
      let col = 7;
      let row = 8;
      if (match) {
        col = match[1].toUpperCase().charCodeAt(0) - 65;
        row = match[2].toUpperCase().charCodeAt(0) - 65;
      }
      const cellX = Math.max(0, Math.min(15, Number(point.x) || 0));
      const cellY = Math.max(0, Math.min(15, Number(point.y) || 0));
      const worldCellX = col * 16 + cellX;
      const worldCellY = row * 16 + cellY;
      parsed[i] = {
        col,
        row,
        cellX,
        cellY,
        worldCellKey: `${worldCellX},${worldCellY}`,
        seq: point.seq
      };
    }
    return parsed;
  }

  function calculateHeatmapBounds(trajectory) {
    if (!trajectory || !trajectory.length) return null;

    let minCol = 16, maxCol = -1;
    let minRow = 16, maxRow = -1;

    for (let i = 0; i < trajectory.length; i++) {
      const point = trajectory[i];
      let colIdx = point.col;
      let rowIdx = point.row;
      if (typeof colIdx !== "number" || typeof rowIdx !== "number") {
        const match = ROOM_COORD_PATTERN.exec(String(point.room || ""));
        colIdx = match ? match[1].toUpperCase().charCodeAt(0) - 65 : 7;
        rowIdx = match ? match[2].toUpperCase().charCodeAt(0) - 65 : 8;
      }
      if (colIdx < minCol) minCol = colIdx;
      if (colIdx > maxCol) maxCol = colIdx;
      if (rowIdx < minRow) minRow = rowIdx;
      if (rowIdx > maxRow) maxRow = rowIdx;
    }

    if (maxCol < 0) {
      minCol = 7; maxCol = 7;
      minRow = 8; maxRow = 8;
    }

    // 精确根据实际访问过的房间范围自适应裁切视口，不再强制补足 4 列或外加 padding
    const viewMinCol = minCol;
    const viewMaxCol = maxCol;
    const viewMinRow = minRow;
    const viewMaxRow = maxRow;

    const roomSpanX = viewMaxCol - viewMinCol + 1;
    const roomSpanY = viewMaxRow - viewMinRow + 1;
    const ROOM_PX = 80;
    const CELL_PX = 5;
    const svgWidth = roomSpanX * ROOM_PX;
    const svgHeight = roomSpanY * ROOM_PX;

    // 预先生成固定的网格分割线与房间外边框，全程稳定不跳变
    const gridLines = [];
    gridLines.push(`<rect x="0.5" y="0.5" width="${svgWidth - 1}" height="${svgHeight - 1}" fill="none" class="heatmap-room-line"></rect>`);
    for (let c = 1; c < roomSpanX; c++) {
      const x = c * ROOM_PX;
      gridLines.push(`<line x1="${x}" y1="0" x2="${x}" y2="${svgHeight}" class="heatmap-room-line"></line>`);
    }
    for (let r = 1; r < roomSpanY; r++) {
      const y = r * ROOM_PX;
      gridLines.push(`<line x1="0" y1="${y}" x2="${svgWidth}" y2="${y}" class="heatmap-room-line"></line>`);
    }

    return {
      viewMinCol,
      viewMaxCol,
      viewMinRow,
      viewMaxRow,
      roomSpanX,
      roomSpanY,
      ROOM_PX,
      CELL_PX,
      svgWidth,
      svgHeight,
      gridLines: gridLines.join("")
    };
  }

  function accumulateHeatmapVisits(cellVisits, trajectory, startIndex, endIndex, bounds) {
    for (let i = startIndex; i < endIndex; i++) {
      const point = trajectory[i];
      const existing = cellVisits.get(point.worldCellKey);
      if (existing) {
        existing.count += 1;
      } else {
        cellVisits.set(point.worldCellKey, {
          count: 1,
          px: (point.col - bounds.viewMinCol) * bounds.ROOM_PX + point.cellX * bounds.CELL_PX,
          py: (point.row - bounds.viewMinRow) * bounds.ROOM_PX + point.cellY * bounds.CELL_PX
        });
      }
    }
  }

  function generateHeatmapSvg(trajectory, currentStep, bounds, cachedVisits = null) {
    if (!trajectory || !trajectory.length || !bounds) {
      return `<div class="diag-heatmap-placeholder">No trajectory points available for this run.</div>`;
    }

    const stepCount = Math.max(0, Math.min(trajectory.length, currentStep));
    if (stepCount === 0) {
      return `<svg viewBox="0 0 ${bounds.svgWidth} ${bounds.svgHeight}" width="${bounds.svgWidth}" height="${bounds.svgHeight}" class="heatmap-svg" role="img" aria-label="Player visit heatmap">
        ${bounds.gridLines}
      </svg>`;
    }

    let cellVisits = cachedVisits;
    if (!cellVisits) {
      cellVisits = new Map();
      accumulateHeatmapVisits(cellVisits, trajectory, 0, stepCount, bounds);
    }

    const rects = [];
    cellVisits.forEach(({ count, px, py }) => {
      const fill = HEATMAP_FILL_LUT[count >= 6 ? 6 : count];
      rects.push(`<rect x="${px}" y="${py}" width="${bounds.CELL_PX}" height="${bounds.CELL_PX}" fill="${fill}" class="heatmap-cell"></rect>`);
    });

    // 玩家最新位置：双层结构，外层呼吸光环 + 内层小白点，彻底避免 transform: scale 导致的斜向晃动 Bug
    const lastPoint = trajectory[stepCount - 1];
    let markerHtml = "";
    if (lastPoint) {
      const mx = (lastPoint.col - bounds.viewMinCol) * bounds.ROOM_PX + lastPoint.cellX * bounds.CELL_PX + 2.5;
      const my = (lastPoint.row - bounds.viewMinRow) * bounds.ROOM_PX + lastPoint.cellY * bounds.CELL_PX + 2.5;
      markerHtml = `
        <circle cx="${mx}" cy="${my}" r="6" class="heatmap-player-halo"></circle>
        <circle cx="${mx}" cy="${my}" r="3" class="heatmap-player-dot"></circle>
      `;
    }

    return `<svg viewBox="0 0 ${bounds.svgWidth} ${bounds.svgHeight}" width="${bounds.svgWidth}" height="${bounds.svgHeight}" class="heatmap-svg" role="img" aria-label="Player visit heatmap with ${cellVisits.size} visited cells through action ${stepCount}">
      ${rects.join("")}
      ${markerHtml}
      ${bounds.gridLines}
    </svg>`;
  }

  function updateHeatmapDisplay() {
    if (!elements.diagHeatmapContainer || !currentPlayback.bounds) return;
    const targetStep = Math.max(0, Math.min(currentPlayback.trajectory.length, currentPlayback.currentStep));
    if (!currentPlayback.cellVisits || targetStep < currentPlayback.renderedStep) {
      currentPlayback.cellVisits = new Map();
      currentPlayback.renderedStep = 0;
    }
    if (targetStep > currentPlayback.renderedStep) {
      accumulateHeatmapVisits(
        currentPlayback.cellVisits,
        currentPlayback.trajectory,
        currentPlayback.renderedStep,
        targetStep,
        currentPlayback.bounds
      );
      currentPlayback.renderedStep = targetStep;
    }
    const svgHtml = generateHeatmapSvg(
      currentPlayback.trajectory,
      targetStep,
      currentPlayback.bounds,
      currentPlayback.cellVisits
    );
    elements.diagHeatmapContainer.innerHTML = svgHtml;
    if (elements.diagStepCounter) {
      const zh = isZh();
      elements.diagStepCounter.textContent = zh
        ? `第 ${targetStep} / ${currentPlayback.trajectory.length} 步`
        : `Step ${targetStep} / ${currentPlayback.trajectory.length}`;
    }
    if (elements.diagScrubber) {
      elements.diagScrubber.value = targetStep;
    }
  }

  function setupHeatmapPlayback(diag) {
    currentPlayback.trajectory = parseTrajectory(diag.trajectory);
    currentPlayback.bounds = calculateHeatmapBounds(currentPlayback.trajectory);
    currentPlayback.currentStep = currentPlayback.trajectory.length;
    currentPlayback.renderedStep = 0;
    currentPlayback.cellVisits = new Map();
    // 长轨迹按帧预算自适应步进，避免上万步逐帧卡顿
    currentPlayback.stepStride = Math.max(1, Math.ceil(currentPlayback.trajectory.length / HEATMAP_MAX_PLAYBACK_FRAMES));

    if (elements.diagScrubber) {
      elements.diagScrubber.min = 0;
      elements.diagScrubber.max = currentPlayback.trajectory.length;
      elements.diagScrubber.value = currentPlayback.currentStep;
      elements.diagScrubber.oninput = (e) => {
        stopPlayback();
        currentPlayback.currentStep = Number(e.target.value);
        updateHeatmapDisplay();
      };
    }

    if (elements.diagPlayBtn) {
      elements.diagPlayBtn.onclick = () => {
        if (currentPlayback.isPlaying) {
          stopPlayback();
        } else {
          if (currentPlayback.currentStep >= currentPlayback.trajectory.length) {
            currentPlayback.currentStep = 0;
          }
          currentPlayback.isPlaying = true;
          elements.diagPlayBtn.textContent = "⏸";
          currentPlayback.timer = setInterval(() => {
            const total = currentPlayback.trajectory.length;
            if (currentPlayback.currentStep < total) {
              currentPlayback.currentStep = Math.min(total, currentPlayback.currentStep + currentPlayback.stepStride);
              updateHeatmapDisplay();
              if (currentPlayback.currentStep >= total) {
                stopPlayback();
              }
            } else {
              stopPlayback();
            }
          }, 60);
        }
      };
    }

    updateHeatmapDisplay();
  }

  function renderDetail(entry) {
    if (!elements.detail) return;
    if (!entry) {
      if (elements.detailEmpty) elements.detailEmpty.hidden = false;
      if (elements.detailContent) elements.detailContent.hidden = true;
      stopPlayback();
      return;
    }

    if (elements.detailEmpty) elements.detailEmpty.hidden = true;
    if (elements.detailContent) elements.detailContent.hidden = false;
    elements.detail.hidden = false;

    stopPlayback();
    currentPlayback.runId = entry.id;

    const modelTitle = entry.model_name || entry.model || "MODEL-NAME";
    if (elements.diagTitle) {
      elements.diagTitle.textContent = modelTitle.toUpperCase();
      elements.diagTitle.style.color = modelColor(entry.model_name);
    }
    if (elements.selectedName) {
      elements.selectedName.textContent = modelTitle;
      elements.selectedName.style.color = modelColor(entry.model_name);
    }

    if (elements.diagBadges) {
      const harnessText = entry.harness || entry.config_label || "LOCAL MCP";
      elements.diagBadges.innerHTML = `
        <span class="diag-badge diag-badge--cyan">ASCII</span>
        <span class="diag-badge diag-badge--emerald">NO TOOLS</span>
        <span class="diag-badge diag-badge--purple">${escapeText(harnessText.toUpperCase())}</span>
      `;
    }

    const entryTokenUsage = entry.token_usage || null;
    const entryTokensUsed = entry.tokens_used ?? entryTokenUsage?.total_tokens ?? null;
    const entryCostUsd = entry.estimated_cost_usd ?? entryTokenUsage?.estimated_cost_usd ?? null;

    if (elements.diagRooms) elements.diagRooms.textContent = entry.room_count || 1;
    if (elements.diagGems) elements.diagGems.textContent = entry.gem_count || 0;
    if (elements.diagMoves) elements.diagMoves.textContent = Number(entry.turns ?? entry.moves ?? 0).toLocaleString("en-US");

    // 更新诊断面板的 Token 总量与预估费用卡片（精确千分位整数格式）
    function syncDiagTokenCards(tokUsed, costUsd) {
      if (elements.diagTokensCard && elements.diagTokens) {
        elements.diagTokensCard.hidden = false;
        elements.diagTokens.textContent = tokUsed != null
          ? Number(tokUsed).toLocaleString("en-US")
          : "-";
      }
      if (elements.diagCostCard && elements.diagCost) {
        elements.diagCostCard.hidden = false;
        elements.diagCost.textContent = formatCostUsd(costUsd) || (isZh() ? "暂无定价" : "N/A");
      }
    }
    syncDiagTokenCards(entryTokensUsed, entryCostUsd);

    if (elements.selectedRooms) elements.selectedRooms.textContent = `${entry.room_count} / ${entry.room_total || 256}`;
    if (elements.selectedGems) elements.selectedGems.textContent = `${entry.gem_count} / ${entry.gem_total || 90}`;
    if (elements.selectedMoves) elements.selectedMoves.textContent = `${Number(entry.moves ?? entry.turns ?? 0).toLocaleString("en-US")}`;

    if (elements.diagSourceLink) {
      elements.diagSourceLink.href = entry.url;
      elements.diagSourceLink.textContent = window.i18n?.t("lb_open_run") || (isZh() ? "查看完整评测 →" : "Open agent run →");
    }
    if (elements.sourceLink) elements.sourceLink.href = entry.url;

    if (elements.diagHeatmapContainer) {
      elements.diagHeatmapContainer.innerHTML = `<div class="diag-heatmap-placeholder"><span class="inline-spinner"></span></div>`;
    }

    fetch(`/api/agent/runs/${encodeURIComponent(entry.id)}/diagnostics`)
      .then((res) => (res.ok ? res.json() : null))
      .then((diag) => {
        if (!diag || currentPlayback.runId !== entry.id) return;
        if (diag.turns != null && elements.diagMoves) {
          elements.diagMoves.textContent = Number(diag.turns).toLocaleString("en-US");
        }
        const diagTokUsed = diag.token_usage?.total_tokens ?? entryTokensUsed;
        const diagCostUsd = diag.token_usage?.estimated_cost_usd ?? entryCostUsd;
        syncDiagTokenCards(diagTokUsed, diagCostUsd);
        if (elements.diagUniqueCells) {
          const count = diag.unique_cells || diag.trajectory?.length || 0;
          elements.diagUniqueCells.textContent = isZh()
            ? `${count} 个独立单元格`
            : `${count} unique cells`;
        }
        drawMiniCharts(diag);
        setupHeatmapPlayback(diag);
      })
      .catch((err) => {
        console.warn("Failed to load run diagnostics:", err);
      });
  }

  function initLeaderboard() {
    wireFilters();
    updateFilterIndicators();
    void fetchLeaderboardData();
  }

  if (document.readyState === "loading") {
    window.addEventListener("DOMContentLoaded", initLeaderboard);
  } else {
    initLeaderboard();
  }

  window.addEventListener("resize", () => {
    if (state.filterPanelOpen) {
      positionFilterPanel();
      updateFilterIndicators();
    }
  });

  window.addEventListener("scroll", () => {
    if (state.filterPanelOpen) {
      positionFilterPanel();
    }
  }, { passive: true });

  function onLanguageSwitch() {
    if (window.i18n?.applyI18n) window.i18n.applyI18n();
    renderView();
    if (state.filterPanelOpen) {
      requestAnimationFrame(() => updateFilterIndicators());
    }
  }

  document.addEventListener("languagechange", onLanguageSwitch);
  document.addEventListener("mazebench:langchange", onLanguageSwitch);

  // 暴露给外部刷新
  window.MazeBenchLeaderboard = {
    fetch: fetchLeaderboardData,
    render: renderView,
    state
  };
})();
