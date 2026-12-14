(function () {
  "use strict";

  const STORAGE_KEY_MINIMAL_MODE = "mazebench_spectator_minimal_mode";

  function readMinimalModeFromStorage() {
    try {
      return localStorage.getItem(STORAGE_KEY_MINIMAL_MODE) === "true";
    } catch (_) {
      return false;
    }
  }

  function writeMinimalModeToStorage(value) {
    try {
      localStorage.setItem(STORAGE_KEY_MINIMAL_MODE, value ? "true" : "false");
    } catch (_) {}
  }

  let viewerToken = null;
  let currentGenerationId = 0;

  function escapeHtml(value) {
    return String(value ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#039;");
  }

  // 紧凑格式化 Token 数量（例如 200000000 -> 200M）
  function formatCompactTokens(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) return "0";
    if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(n % 1_000_000_000 === 0 ? 0 : 2)}B`;
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 2)}M`;
    if (n >= 1_000) return `${(n / 1_000).toFixed(n % 1_000 === 0 ? 0 : 1)}K`;
    return String(Math.round(n));
  }

  // 格式化预估 API 费用（USD）
  function formatCostUsd(value) {
    if (value === null || value === undefined || value === "") return null;
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) return null;
    if (n === 0) return "~$0.00";
    if (n < 0.01) return `~$${n.toFixed(4)}`;
    return `~$${n.toFixed(2)}`;
  }

  function getUiLangIsZh() {
    if (window.MazeBenchI18n && typeof window.MazeBenchI18n.getLanguage === "function") {
      return window.MazeBenchI18n.getLanguage() === "zh";
    }
    if (window.i18n && typeof window.i18n.isZh === "function") {
      return Boolean(window.i18n.isZh());
    }
    try {
      const loc = localStorage.getItem("mazebench_locale") || localStorage.getItem("mazebench_lang");
      if (loc) return loc === "zh";
    } catch (_) {}
    return true;
  }

  function translateText(key, zhFallback, enFallback) {
    const zh = getUiLangIsZh();
    const fallback = zh ? zhFallback : enFallback;
    if (window.i18n && typeof window.i18n.t === "function") {
      return window.i18n.t(key, fallback);
    }
    if (window.MazeBenchI18n && typeof window.MazeBenchI18n.t === "function") {
      return window.MazeBenchI18n.t(key, fallback);
    }
    return fallback;
  }

  function formatPricingSourceLabel(source) {
    const s = String(source || "").toLowerCase();
    const map = {
      provider: ["供应商实报", "Provider"],
      override: ["自定义单价", "Override"],
      catalog: ["内置目录估算", "Catalog"],
      local_free: ["本地免费", "Local Free"],
      unavailable: ["暂无定价", "Unavailable"]
    };
    const pair = map[s];
    if (!pair) return s || "";
    return translateText(`pricing_source_${s}`, pair[0], pair[1]);
  }

  function isActivePiRunnerStatus(status) {
    return ["starting", "running", "stopping"].includes(String(status || "").toLowerCase());
  }

  // 停止托管的本机 Pi Runner（强制携带 JSON Content-Type 与空对象请求体）
  async function stopManagedPiRunner(runnerId) {
    const res = await fetch(`/api/external-play/pi/runners/${encodeURIComponent(runnerId)}/stop`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}"
    });
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.error || errData.message || `HTTP ${res.status}`);
    }
    return res.json().catch(() => ({ stopped: true, runner_id: runnerId }));
  }

  // Simple in-browser SHA-256 for blob validation
  async function computeSha256Hex(text) {
    const encoder = new TextEncoder();
    const data = encoder.encode(text);
    const hashBuffer = await crypto.subtle.digest("SHA-256", data);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    return hashArray.map((b) => b.toString(16).padStart(2, "0")).join("");
  }

  function showConfirmDialog({ title, message, confirmText, cancelText, onConfirm }) {
    let modal = document.getElementById("ext-confirm-modal");
    if (!modal) {
      modal = document.createElement("div");
      modal.id = "ext-confirm-modal";
      modal.className = "summary-overlay confirm-overlay";
      modal.innerHTML = `
        <div class="summary-card-dialog confirm-dialog" style="max-width: 460px;">
          <div class="summary-header">
            <h3 id="ext-confirm-title" style="margin: 0; font-size: 1.15rem;">确认 / Confirm</h3>
            <button id="ext-confirm-close" class="modal-close-btn" type="button">✕</button>
          </div>
          <div class="summary-body" style="padding: 18px 20px;">
            <p id="ext-confirm-message" style="margin: 0 0 20px 0; line-height: 1.5; color: #e2e8f0;"></p>
            <div style="display: flex; justify-content: flex-end; gap: 10px;">
              <button id="ext-confirm-cancel" class="button" type="button">取消</button>
              <button id="ext-confirm-ok" class="button button--danger" type="button">确认强制切换</button>
            </div>
          </div>
        </div>
      `;
      document.body.appendChild(modal);
    }

    const titleElem = document.getElementById("ext-confirm-title");
    const msgElem = document.getElementById("ext-confirm-message");
    const cancelBtn = document.getElementById("ext-confirm-cancel");
    const okBtn = document.getElementById("ext-confirm-ok");
    const closeBtn = document.getElementById("ext-confirm-close");

    titleElem.textContent = title || "确认";
    msgElem.textContent = message || "确认执行该操作？";
    okBtn.textContent = confirmText || "确认";
    cancelBtn.textContent = cancelText || "取消";

    modal.hidden = false;
    modal.style.display = "flex";

    const hide = () => {
      modal.hidden = true;
      modal.style.display = "none";
    };

    closeBtn.onclick = hide;
    cancelBtn.onclick = hide;
    okBtn.onclick = () => {
      hide();
      if (typeof onConfirm === "function") onConfirm();
    };
  }

  function initResumeRequestsManager({ containerId, countId, targetRunId = null, onCountChange = null }) {
    const container = document.getElementById(containerId);
    if (!container) return null;
    const countElem = countId ? document.getElementById(countId) : null;

    let pollTimer = null;

    async function fetchAndRender() {
      try {
        const res = await fetch("/api/external-play/resume-requests", {
          headers: { "Content-Type": "application/json" }
        });
        if (!res.ok) return;
        const data = await res.json();
        let requests = data.requests || [];
        if (targetRunId) {
          requests = requests.filter((r) => r.run_id === targetRunId);
        }

        if (countElem) {
          countElem.textContent = `${requests.length} pending`;
        }
        if (typeof onCountChange === "function") {
          onCountChange(requests.length);
        }

        if (requests.length === 0) {
          container.innerHTML = `<p class="muted" style="margin: 0;">暂无待审批恢复申请</p>`;
          return;
        }

        container.innerHTML = `
          <div class="resume-requests-table-wrapper" style="overflow-x: auto;">
            <table class="resume-requests-table" style="width: 100%; border-collapse: collapse; font-size: 0.875rem;">
              <thead>
                <tr style="border-bottom: 1px solid rgba(255,255,255,0.1); text-align: left; color: #94a3b8;">
                  <th style="padding: 8px;">目标 Run</th>
                  <th style="padding: 8px;">原模型</th>
                  <th style="padding: 8px;">申请客户端</th>
                  <th style="padding: 8px;">原租约状态</th>
                  <th style="padding: 8px;">申请时间</th>
                  <th style="padding: 8px; text-align: right;">操作</th>
                </tr>
              </thead>
              <tbody>
                ${requests.map((req) => {
                  const isOnline = req.previous_lease_active;
                  const leaseBadge = isOnline
                    ? `<span class="badge" style="background: rgba(239,68,68,0.2); color: #f87171; border: 1px solid #dc2626;">在线中 (Active)</span>`
                    : `<span class="badge" style="background: rgba(148,163,184,0.2); color: #cbd5e1;">已断开 (Expired)</span>`;
                  const clientText = escapeHtml(req.declared_cli || req.client_info?.name || "MCP Client");
                  return `
                    <tr style="border-bottom: 1px solid rgba(255,255,255,0.05);" data-req-id="${escapeHtml(req.request_id)}">
                      <td style="padding: 8px;"><code>${escapeHtml(req.run_id)}</code></td>
                      <td style="padding: 8px;"><strong>${escapeHtml(req.model_name || "-")}</strong></td>
                      <td style="padding: 8px;">${clientText}</td>
                      <td style="padding: 8px;">${leaseBadge}</td>
                      <td style="padding: 8px; color: #94a3b8;">${new Date(req.created_at).toLocaleTimeString()}</td>
                      <td style="padding: 8px; text-align: right; white-space: nowrap;">
                        <button class="button button--small button--primary btn-approve-resume" data-id="${escapeHtml(req.request_id)}" data-online="${isOnline}" style="margin-right: 6px;">批准</button>
                        <button class="button button--small button--danger btn-reject-resume" data-id="${escapeHtml(req.request_id)}">拒绝</button>
                      </td>
                    </tr>
                  `;
                }).join("")}
              </tbody>
            </table>
          </div>
        `;

        container.querySelectorAll(".btn-approve-resume").forEach((btn) => {
          btn.addEventListener("click", async () => {
            const reqId = btn.getAttribute("data-id");
            const isOnline = btn.getAttribute("data-online") === "true";

            const doApprove = async (force) => {
              try {
                btn.disabled = true;
                const approveRes = await fetch(`/api/external-play/resume-requests/${encodeURIComponent(reqId)}/approve`, {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({ force })
                });
                const body = await approveRes.json().catch(() => ({}));
                if (!approveRes.ok) {
                  if (approveRes.status === 409 && body.code === "LEASE_ACTIVE") {
                    showConfirmDialog({
                      title: "强制切换确认 / Forced Takeover",
                      message: "原客户端连接当前仍在线！若批准接管，原连接将被立即撤销。确定强制切换吗？",
                      confirmText: "强制接管",
                      cancelText: "取消",
                      onConfirm: () => doApprove(true)
                    });
                    return;
                  }
                  alert("审批失败: " + (body.error || body.message || `HTTP ${approveRes.status}`));
                } else {
                  fetchAndRender();
                }
              } catch (err) {
                alert("网络错误: " + err.message);
              } finally {
                btn.disabled = false;
              }
            };

            if (isOnline) {
              showConfirmDialog({
                title: "强制切换确认 / Forced Takeover",
                message: "原客户端连接当前仍在线！若批准接管，原连接将被立即撤销。确定强制切换吗？",
                confirmText: "强制接管",
                cancelText: "取消",
                onConfirm: () => doApprove(true)
              });
            } else {
              doApprove(false);
            }
          });
        });

        container.querySelectorAll(".btn-reject-resume").forEach((btn) => {
          btn.addEventListener("click", async () => {
            const reqId = btn.getAttribute("data-id");
            if (!confirm("确定拒绝该恢复申请吗？")) return;
            try {
              btn.disabled = true;
              const rejectRes = await fetch(`/api/external-play/resume-requests/${encodeURIComponent(reqId)}/reject`, {
                method: "POST",
                headers: { "Content-Type": "application/json" }
              });
              if (!rejectRes.ok) {
                const body = await rejectRes.json().catch(() => ({}));
                alert("拒绝失败: " + (body.error || body.message || `HTTP ${rejectRes.status}`));
              }
              fetchAndRender();
            } catch (err) {
              alert("网络错误: " + err.message);
            } finally {
              btn.disabled = false;
            }
          });
        });

      } catch (_e) {}
    }

    fetchAndRender();
    pollTimer = setInterval(fetchAndRender, 3000);
    return {
      stop: () => {
        if (pollTimer) clearInterval(pollTimer);
      },
      refresh: fetchAndRender
    };
  }

  // 1. Landing Page Logic
  function initLandingPage() {
    const form = document.getElementById("create-external-run-form");
    if (!form) return;

    const modeOptActions = document.getElementById("mode-opt-actions");
    const modeOptTime = document.getElementById("mode-opt-time");
    const modeOptTokens = document.getElementById("mode-opt-tokens");
    const fieldMaxActions = document.getElementById("field-max-actions");
    const fieldTimeLimit = document.getElementById("field-time-limit");
    const fieldTokenLimit = document.getElementById("field-token-limit");
    const maxActionsInput = document.getElementById("ext-max-actions");
    const timeLimitInput = document.getElementById("ext-time-limit");
    const tokenLimitInput = document.getElementById("ext-token-limit");
    // 时间预设与 Token 预设严格按 data-seconds / data-tokens 隔离，互不清除激活样式
    const timePresetBtns = [...form.querySelectorAll(".preset-btn[data-seconds]")];
    const tokenPresetBtns = [...form.querySelectorAll(".preset-btn[data-tokens]")];
    const sessionTypeInputs = [...form.querySelectorAll('input[name="ext-session-type"]')];
    const groupCountField = document.getElementById("field-group-count");
    const groupCountInput = document.getElementById("ext-group-count");
    const piEnableCheckbox = document.getElementById("ext-pi-enable");
    const piPanel = document.getElementById("ext-pi-panel");
    const piRefreshBtn = document.getElementById("ext-pi-refresh-btn");
    const piStatusElem = document.getElementById("ext-pi-status");
    const piSeatsContainer = document.getElementById("ext-pi-seats");
    const statusText = document.getElementById("create-ext-status");
    const submitBtn = document.getElementById("create-ext-run-btn");

    let currentMode = "actions";
    let currentSessionType = "single";
    let piModelsState = null;
    let piLoading = false;
    let piSeatDrafts = [];
    const PI_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

    function isZh() {
      return getUiLangIsZh();
    }

    function updateSessionTypeButtons(type) {
      sessionTypeInputs.forEach((input) => {
        const parentLabel = input.closest("label");
        if (!parentLabel) return;
        if (input.value === type) {
          parentLabel.classList.add("is-selected");
        } else {
          parentLabel.classList.remove("is-selected");
        }
      });
    }

    function getSubmitButtonText(type) {
      if (isZh()) {
        if (type === "single") return "创建并启动会话";
        if (type === "competition") return "创建同台竞技赛";
        return "创建多模型并发组";
      } else {
        if (type === "single") return "Create Armed Session";
        if (type === "competition") return "Create Competition";
        return "Create Concurrent Group";
      }
    }

    function getDesiredSeatCount() {
      if (currentSessionType === "single") return 1;
      const raw = parseInt(groupCountInput?.value, 10);
      if (!Number.isFinite(raw)) return 2;
      return Math.max(2, Math.min(8, raw));
    }

    function formatModelPricingHint(modelObj) {
      if (!modelObj) return "";
      if (modelObj.pricing_source === "local_free") {
        return translateText("pi_pricing_local_free", "本地免费模型 ($0)", "Local free model ($0)");
      }
      if (modelObj.api_pricing) {
        const p = modelObj.api_pricing;
        const prefix = translateText("pi_pricing_ref", "参考 API 单价", "API Ref Price");
        return `${prefix} (USD/1M): in $${p.input} · out $${p.output} · cacheR $${p.cache_read ?? 0} · cacheW $${p.cache_write ?? 0}`;
      }
      return translateText("pi_pricing_unavailable", "无内置单价（可自定义覆盖）", "No built-in pricing (override optional)");
    }

    function ensureSeatDraft(index, models) {
      if (!piSeatDrafts[index]) {
        const defaultModel = models[index % models.length] || models[0] || null;
        piSeatDrafts[index] = {
          model: defaultModel ? defaultModel.id : "",
          thinking: defaultModel?.thinking ? "low" : "off",
          model_name: "",
          override_enabled: false,
          price_input: "",
          price_output: "",
          price_cache_read: "",
          price_cache_write: ""
        };
      } else if (models.length > 0 && !models.some((m) => m.id === piSeatDrafts[index].model)) {
        piSeatDrafts[index].model = models[0].id;
      }
      return piSeatDrafts[index];
    }

    // 渲染本机 Pi 启动器的席位配置行（单模型 1 行，并发/竞技 2-8 行）
    function renderPiSeats() {
      if (!piSeatsContainer) return;
      if (!piEnableCheckbox?.checked) return;

      const models = Array.isArray(piModelsState?.models) ? piModelsState.models : [];
      if (!piModelsState?.available || models.length === 0) {
        piSeatsContainer.innerHTML = "";
        return;
      }

      const seatCount = getDesiredSeatCount();
      const seatLabelText = translateText("pi_seat_label", "席位", "Seat");
      const modelLabelText = translateText("pi_model_label", "模型 (provider/model_id)", "Model (provider/model_id)");
      const thinkingLabelText = translateText("pi_thinking_label", "思考等级", "Thinking");
      const displayNameLabel = translateText("pi_display_name_label", "展示名称（可选）", "Display Name (optional)");
      const displayNamePlaceholder = translateText("pi_display_name_placeholder", "留空默认使用模型 ID", "Leave empty to use model ID");
      const overrideLabel = translateText("pi_price_override_toggle", "自定义单价 (USD / 1M tokens)", "Custom Pricing (USD / 1M tokens)");
      const pInLabel = translateText("pi_price_input", "输入", "Input");
      const pOutLabel = translateText("pi_price_output", "输出", "Output");
      const pCrLabel = translateText("pi_price_cache_read", "缓存读", "Cache Read");
      const pCwLabel = translateText("pi_price_cache_write", "缓存写", "Cache Write");

      const cardsHtml = [];
      for (let i = 0; i < seatCount; i += 1) {
        const draft = ensureSeatDraft(i, models);
        const selectedModelObj = models.find((m) => m.id === draft.model) || models[0];
        const modelOptionsHtml = models.map((m) => {
          const selected = m.id === draft.model ? " selected" : "";
          return `<option value="${escapeHtml(m.id)}"${selected}>${escapeHtml(m.id)}</option>`;
        }).join("");
        const thinkingOptionsHtml = PI_THINKING_LEVELS.map((lvl) => {
          const selected = lvl === draft.thinking ? " selected" : "";
          return `<option value="${escapeHtml(lvl)}"${selected}>${escapeHtml(lvl)}</option>`;
        }).join("");

        cardsHtml.push(`
          <div class="pi-seat-card" data-seat-index="${i}">
            ${seatCount > 1 ? `<div class="pi-seat-card__title">${escapeHtml(seatLabelText)} #${i + 1}</div>` : ""}
            <div class="pi-seat-grid">
              <label class="pi-seat-field">
                <span>${escapeHtml(modelLabelText)}</span>
                <select data-pi-field="model" data-seat-index="${i}">${modelOptionsHtml}</select>
              </label>
              <label class="pi-seat-field">
                <span>${escapeHtml(thinkingLabelText)}</span>
                <select data-pi-field="thinking" data-seat-index="${i}">${thinkingOptionsHtml}</select>
              </label>
            </div>
            <label class="pi-seat-field">
              <span>${escapeHtml(displayNameLabel)}</span>
              <input type="text" data-pi-field="model_name" data-seat-index="${i}" value="${escapeHtml(draft.model_name)}" placeholder="${escapeHtml(displayNamePlaceholder)}" maxlength="120">
            </label>
            <p class="pi-pricing-hint" data-pi-pricing-hint="${i}">${escapeHtml(formatModelPricingHint(selectedModelObj))}</p>
            <label class="pi-price-override-toggle">
              <input type="checkbox" data-pi-field="override_enabled" data-seat-index="${i}" ${draft.override_enabled ? "checked" : ""}>
              <span>${escapeHtml(overrideLabel)}</span>
            </label>
            <div class="pi-price-override-grid" data-pi-override-grid="${i}" ${draft.override_enabled ? "" : "hidden"}>
              <label class="pi-seat-field"><span>${escapeHtml(pInLabel)}</span><input type="number" min="0" step="0.0001" data-pi-field="price_input" data-seat-index="${i}" value="${escapeHtml(draft.price_input)}" placeholder="0.3"></label>
              <label class="pi-seat-field"><span>${escapeHtml(pOutLabel)}</span><input type="number" min="0" step="0.0001" data-pi-field="price_output" data-seat-index="${i}" value="${escapeHtml(draft.price_output)}" placeholder="2.5"></label>
              <label class="pi-seat-field"><span>${escapeHtml(pCrLabel)}</span><input type="number" min="0" step="0.0001" data-pi-field="price_cache_read" data-seat-index="${i}" value="${escapeHtml(draft.price_cache_read)}" placeholder="0"></label>
              <label class="pi-seat-field"><span>${escapeHtml(pCwLabel)}</span><input type="number" min="0" step="0.0001" data-pi-field="price_cache_write" data-seat-index="${i}" value="${escapeHtml(draft.price_cache_write)}" placeholder="0"></label>
            </div>
          </div>
        `);
      }

      piSeatsContainer.innerHTML = cardsHtml.join("");

      piSeatsContainer.querySelectorAll("[data-pi-field]").forEach((ctrl) => {
        const handler = () => {
          const idx = parseInt(ctrl.getAttribute("data-seat-index"), 10);
          const field = ctrl.getAttribute("data-pi-field");
          if (!Number.isFinite(idx) || !piSeatDrafts[idx]) return;
          if (field === "override_enabled") {
            piSeatDrafts[idx].override_enabled = Boolean(ctrl.checked);
            const grid = piSeatsContainer.querySelector(`[data-pi-override-grid="${idx}"]`);
            if (grid) grid.hidden = !ctrl.checked;
          } else {
            piSeatDrafts[idx][field] = ctrl.value;
            if (field === "model") {
              const chosen = models.find((m) => m.id === ctrl.value) || null;
              const hint = piSeatsContainer.querySelector(`[data-pi-pricing-hint="${idx}"]`);
              if (hint) hint.textContent = formatModelPricingHint(chosen);
            }
          }
        };
        ctrl.addEventListener("change", handler);
        if (ctrl.tagName === "INPUT" && ctrl.type !== "checkbox") {
          ctrl.addEventListener("input", handler);
        }
      });
    }

    async function loadPiModels({ refresh = false } = {}) {
      if (!piStatusElem || piLoading) return;
      piLoading = true;
      if (piRefreshBtn) piRefreshBtn.disabled = true;
      piStatusElem.classList.remove("is-error");
      piStatusElem.textContent = translateText("pi_loading_models", "正在加载本机 Pi 模型列表...", "Loading local Pi models...");

      try {
        const url = refresh ? "/api/external-play/pi/models?refresh=1" : "/api/external-play/pi/models";
        const res = await fetch(url, { cache: "no-store" });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(data.error || data.message || `HTTP ${res.status}`);
        }
        piModelsState = data;
        const models = Array.isArray(data.models) ? data.models : [];
        if (!data.available || models.length === 0) {
          piStatusElem.classList.add("is-error");
          piStatusElem.textContent = data.error
            || translateText("pi_unavailable", "本机 Pi 不可用或未登录模型", "Local Pi is unavailable or has no logged-in models");
          if (piSeatsContainer) piSeatsContainer.innerHTML = "";
        } else {
          const ver = data.pi_version ? `v${data.pi_version}` : "";
          piStatusElem.textContent = isZh()
            ? `已检测到本机 Pi ${ver}，可用模型 ${models.length} 个。`
            : `Local Pi ${ver} ready (${models.length} models available).`;
          renderPiSeats();
        }
      } catch (err) {
        piModelsState = { available: false, error: err?.message || String(err), models: [] };
        piStatusElem.classList.add("is-error");
        piStatusElem.textContent = (isZh() ? "无法获取本机 Pi 模型: " : "Failed to load local Pi models: ") + (err?.message || String(err));
        if (piSeatsContainer) piSeatsContainer.innerHTML = "";
      } finally {
        piLoading = false;
        if (piRefreshBtn) piRefreshBtn.disabled = false;
      }
    }

    if (piEnableCheckbox && piPanel) {
      piEnableCheckbox.addEventListener("change", () => {
        const enabled = Boolean(piEnableCheckbox.checked);
        piPanel.hidden = !enabled;
        if (enabled) {
          if (!piModelsState) {
            void loadPiModels({ refresh: false });
          } else {
            renderPiSeats();
          }
        }
      });
    }

    if (piRefreshBtn) {
      piRefreshBtn.addEventListener("click", () => {
        void loadPiModels({ refresh: true });
      });
    }

    function setSessionType(type) {
      currentSessionType = type;
      updateSessionTypeButtons(type);
      if (groupCountField) groupCountField.hidden = type === "single";
      if (groupCountInput) groupCountInput.required = type !== "single";
      if (submitBtn) {
        submitBtn.textContent = getSubmitButtonText(type);
      }
      if (piEnableCheckbox?.checked) {
        renderPiSeats();
      }
    }

    sessionTypeInputs.forEach((input) => {
      input.addEventListener("change", () => setSessionType(input.value));
    });

    if (groupCountInput) {
      groupCountInput.addEventListener("input", () => {
        if (piEnableCheckbox?.checked) renderPiSeats();
      });
      groupCountInput.addEventListener("change", () => {
        if (piEnableCheckbox?.checked) renderPiSeats();
      });
    }

    function applyLimitOptionStyle(optionElem, selected) {
      if (!optionElem) return;
      optionElem.classList.toggle("is-selected", selected);
      optionElem.style.background = selected ? "rgba(124, 58, 237, 0.2)" : "rgba(30, 41, 59, 0.7)";
      optionElem.style.borderColor = selected ? "#7c3aed" : "rgba(148, 163, 184, 0.2)";
      const radio = optionElem.querySelector('input[type="radio"]');
      if (radio) radio.checked = selected;
    }

    // 显式三态限制模式切换（actions / time / tokens）
    function setMode(mode) {
      if (mode !== "actions" && mode !== "time" && mode !== "tokens") return;
      currentMode = mode;
      applyLimitOptionStyle(modeOptActions, mode === "actions");
      applyLimitOptionStyle(modeOptTime, mode === "time");
      applyLimitOptionStyle(modeOptTokens, mode === "tokens");

      if (fieldMaxActions) fieldMaxActions.style.display = mode === "actions" ? "" : "none";
      if (fieldTimeLimit) fieldTimeLimit.style.display = mode === "time" ? "" : "none";
      if (fieldTokenLimit) fieldTokenLimit.style.display = mode === "tokens" ? "" : "none";

      if (maxActionsInput) maxActionsInput.required = mode === "actions";
      if (timeLimitInput) timeLimitInput.required = mode === "time";
      if (tokenLimitInput) tokenLimitInput.required = mode === "tokens";
    }

    if (modeOptActions) {
      modeOptActions.addEventListener("click", () => setMode("actions"));
    }
    if (modeOptTime) {
      modeOptTime.addEventListener("click", () => setMode("time"));
    }
    if (modeOptTokens) {
      modeOptTokens.addEventListener("click", () => setMode("tokens"));
    }

    function updatePresetGroupActive(buttons, activeBtn) {
      buttons.forEach((b) => {
        const isActive = b === activeBtn;
        b.classList.toggle("is-active", isActive);
        b.style.background = isActive ? "rgba(124, 58, 237, 0.25)" : "rgba(30, 41, 59, 0.8)";
        b.style.borderColor = isActive ? "#7c3aed" : "rgba(148, 163, 184, 0.3)";
        b.style.color = isActive ? "#c4b5fd" : "#cbd5e1";
      });
    }

    timePresetBtns.forEach((btn) => {
      btn.addEventListener("click", () => {
        const sec = btn.getAttribute("data-seconds");
        if (timeLimitInput && sec) {
          timeLimitInput.value = sec;
          updatePresetGroupActive(timePresetBtns, btn);
        }
      });
    });

    tokenPresetBtns.forEach((btn) => {
      btn.addEventListener("click", () => {
        const tokens = btn.getAttribute("data-tokens");
        if (tokenLimitInput && tokens) {
          tokenLimitInput.value = tokens;
          updatePresetGroupActive(tokenPresetBtns, btn);
        }
      });
    });

    if (tokenLimitInput) {
      tokenLimitInput.addEventListener("input", () => {
        const matched = tokenPresetBtns.find((b) => b.getAttribute("data-tokens") === String(tokenLimitInput.value).trim()) || null;
        updatePresetGroupActive(tokenPresetBtns, matched);
      });
    }

    function buildPiSeatsPayload() {
      const models = Array.isArray(piModelsState?.models) ? piModelsState.models : [];
      if (!piModelsState?.available || models.length === 0) {
        throw new Error(piModelsState?.error || translateText("pi_unavailable", "本机 Pi 不可用或未登录模型", "Local Pi is unavailable or has no logged-in models"));
      }
      const seatCount = getDesiredSeatCount();
      const seats = [];
      for (let i = 0; i < seatCount; i += 1) {
        const draft = ensureSeatDraft(i, models);
        if (!draft.model) {
          throw new Error(isZh() ? `席位 #${i + 1} 尚未选择模型` : `Seat #${i + 1} is missing a model`);
        }
        const seat = {
          model: draft.model,
          thinking: draft.thinking || "off"
        };
        const trimmedName = String(draft.model_name || "").trim();
        if (trimmedName) {
          seat.model_name = trimmedName;
        }
        if (draft.override_enabled) {
          const rawInput = String(draft.price_input ?? "").trim();
          const rawOutput = String(draft.price_output ?? "").trim();
          const rawCacheRead = String(draft.price_cache_read ?? "").trim();
          const rawCacheWrite = String(draft.price_cache_write ?? "").trim();
          if (!rawInput || !rawOutput) {
            throw new Error(isZh()
              ? `席位 #${i + 1} 启用自定义单价时必须填写输入和输出单价`
              : `Seat #${i + 1} custom pricing requires input and output rates`);
          }
          const inputPrice = Number(rawInput);
          const outputPrice = Number(rawOutput);
          const cacheRead = rawCacheRead === "" ? 0 : Number(rawCacheRead);
          const cacheWrite = rawCacheWrite === "" ? 0 : Number(rawCacheWrite);
          if (!Number.isFinite(inputPrice) || inputPrice < 0 || !Number.isFinite(outputPrice) || outputPrice < 0
              || !Number.isFinite(cacheRead) || cacheRead < 0 || !Number.isFinite(cacheWrite) || cacheWrite < 0) {
            throw new Error(isZh()
              ? `席位 #${i + 1} 的自定义单价必须为非负数字`
              : `Seat #${i + 1} custom pricing must be non-negative numbers`);
          }
          seat.pricing_override = {
            input: inputPrice,
            output: outputPrice,
            cache_read: cacheRead,
            cache_write: cacheWrite
          };
        }
        seats.push(seat);
      }
      return seats;
    }

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      submitBtn.disabled = true;
      statusText.textContent = isZh() ? "正在创建会话并启动..." : "Creating armed session...";

      try {
        const usePiLauncher = Boolean(piEnableCheckbox?.checked);
        let piSeats = null;
        if (usePiLauncher) {
          piSeats = buildPiSeatsPayload();
        }

        const payload = {};
        if (currentSessionType !== "single") {
          payload.mode = currentSessionType;
          payload.count = getDesiredSeatCount();
        }

        if (currentMode === "actions") {
          payload.max_actions = parseInt(maxActionsInput?.value, 10) || 256;
        } else if (currentMode === "time") {
          const seconds = parseInt(timeLimitInput?.value, 10) || 120;
          payload.duration_ms = Math.max(60000, seconds * 1000);
        } else if (currentMode === "tokens") {
          const tokens = parseInt(tokenLimitInput?.value, 10);
          const resolvedTokens = Number.isFinite(tokens) ? tokens : 200000000;
          payload.max_tokens = Math.max(1000, Math.min(10000000000, resolvedTokens));
        }

        const endpoint = currentSessionType === "single"
          ? "/api/external-play/runs"
          : "/api/external-play/groups";
        const res = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload)
        });

        if (!res.ok) {
          const errData = await res.json().catch(() => ({}));
          throw new Error(errData.error || `HTTP ${res.status}`);
        }

        const data = await res.json();
        const targetType = currentSessionType === "single" ? "run" : "group";
        const targetId = targetType === "run" ? data.run_id : data.group_id;
        const targetUrl = targetType === "run"
          ? `/external-play/${encodeURIComponent(targetId)}`
          : `/external-play/groups/${encodeURIComponent(targetId)}`;

        if (usePiLauncher && piSeats) {
          statusText.textContent = isZh() ? "会话已创建，正在拉起本机 Pi..." : "Session created. Launching local Pi...";
          const launchRes = await fetch("/api/external-play/pi/launch", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              target_type: targetType,
              target_id: targetId,
              seats: piSeats
            })
          });
          if (!launchRes.ok) {
            const launchErr = await launchRes.json().catch(() => ({}));
            throw new Error((isZh() ? "Pi 启动失败: " : "Pi launch failed: ") + (launchErr.error || launchErr.message || `HTTP ${launchRes.status}`));
          }
        }

        statusText.textContent = isZh() ? "创建成功，正在跳转..." : "Created. Redirecting...";
        window.location.assign(targetUrl);
      } catch (err) {
        statusText.textContent = (isZh() ? "创建失败: " : "Error: ") + (err?.message || String(err));
        submitBtn.disabled = false;
      }
    });

    initResumeRequestsManager({
      containerId: "resume-requests-container",
      countId: "resume-requests-count"
    });

    function initGroupHistoryDeletions() {
      const historySection = document.getElementById("external-group-history-section");
      if (!historySection) return;

      historySection.addEventListener("click", async (e) => {
        const deleteBtn = e.target.closest(".external-group-delete-btn");
        if (!deleteBtn) return;
        e.preventDefault();
        e.stopPropagation();

        const groupId = deleteBtn.getAttribute("data-group-id");
        if (!groupId) return;

        showConfirmDialog({
          title: isZh() ? "删除运行组历史" : "Delete Run Group",
          message: isZh()
            ? `确定要删除运行组 ${groupId} 及其所有历史记录吗？此操作不可撤销。`
            : `Are you sure you want to delete run group ${groupId} and its records? This cannot be undone.`,
          confirmText: isZh() ? "确认删除" : "Delete",
          cancelText: isZh() ? "取消" : "Cancel",
          onConfirm: async () => {
            deleteBtn.disabled = true;
            deleteBtn.textContent = isZh() ? "正在删除..." : "Deleting...";
            try {
              const res = await fetch(`/api/external-play/groups/${encodeURIComponent(groupId)}`, {
                method: "DELETE",
                headers: { "Content-Type": "application/json" },
                body: "{}"
              });
              if (!res.ok) {
                const errData = await res.json().catch(() => ({}));
                throw new Error(errData.error || `HTTP ${res.status}`);
              }
              const item = deleteBtn.closest(".external-group-list__item");
              if (item) {
                item.remove();
              }
              const remaining = historySection.querySelectorAll(".external-group-list__item");
              if (remaining.length === 0) {
                historySection.remove();
              }
            } catch (err) {
              alert((isZh() ? "删除失败: " : "Failed to delete: ") + err.message);
              deleteBtn.disabled = false;
              deleteBtn.textContent = isZh() ? "删除" : "Delete";
            }
          }
        });
      });
    }
    initGroupHistoryDeletions();
  }

  function initGroupPage() {
    let group = window.__EXTERNAL_PLAY_GROUP__;
    if (!group) return;

    function isZh() {
      if (window.MazeBenchI18n && typeof window.MazeBenchI18n.getLanguage === "function") {
        return window.MazeBenchI18n.getLanguage() === "zh";
      }
      try {
        return localStorage.getItem("mazebench_lang") === "zh";
      } catch (_) {
        return true;
      }
    }

    const status = document.getElementById("external-group-status");
    const claimCount = document.getElementById("external-group-claim-count");
    const entriesRoot = document.getElementById("external-group-entries");
    const rankingRoot = document.getElementById("external-group-ranking");
    const rankingSection = document.getElementById("external-group-ranking-section");
    const cancelButton = document.getElementById("cancel-external-group");
    const piSection = document.getElementById("external-group-pi-section");
    const piList = document.getElementById("external-group-pi-list");
    let pollTimer = null;
    let piPollTimer = null;
    let groupRunners = [];

    function renderGroupPiRunners() {
      if (!piSection || !piList) return;
      if (!Array.isArray(groupRunners) || groupRunners.length === 0) {
        piSection.hidden = true;
        piList.innerHTML = "";
        return;
      }
      piSection.hidden = false;
      const stopLabel = translateText("pi_stop_runner", "停止 Pi", "Stop Pi");
      piList.innerHTML = groupRunners.map((runner) => {
        const active = isActivePiRunnerStatus(runner.status);
        const label = runner.model_name || runner.model || runner.runner_id;
        const errHtml = runner.error ? `<span style="color:#f87171;"> · ${escapeHtml(runner.error)}</span>` : "";
        return `<div class="external-group-pi-item">
          <div>
            <strong>${escapeHtml(label)}</strong>
            <span class="badge">${escapeHtml(runner.status || "unknown")}</span>
            ${runner.run_id ? `<code style="margin-left:6px;">${escapeHtml(runner.run_id)}</code>` : ""}
            ${errHtml}
          </div>
          ${active ? `<button type="button" class="button--danger button--xs btn-stop-pi-runner" data-runner-id="${escapeHtml(runner.runner_id)}">${escapeHtml(stopLabel)}</button>` : ""}
        </div>`;
      }).join("");
    }

    function renderEntry(entry) {
      const model = entry.model_name || (isZh() ? "等待模型连接" : "Waiting for model");
      const stats = isZh()
        ? `${entry.rooms_visited || 0} 房间 · ${entry.gems_collected || 0} 宝石 · ${entry.actions_total || 0} 步`
        : `${entry.rooms_visited || 0} rooms · ${entry.gems_collected || 0} gems · ${entry.actions_total || 0} actions`;
      const harnessText = entry.harness || (isZh() ? "MCP 客户端未连接" : "MCP client not connected");
      const replayText = isZh() ? "观战 / 回放" : "Watch / replay";
      const hasTokenInfo = entry.max_tokens != null || entry.tokens_used != null || entry.estimated_cost_usd != null;
      let tokenLineHtml = "";
      if (hasTokenInfo) {
        const usedText = formatCompactTokens(entry.tokens_used || 0);
        const maxText = entry.max_tokens != null ? ` / ${formatCompactTokens(entry.max_tokens)}` : "";
        const costStr = formatCostUsd(entry.estimated_cost_usd);
        const tokenParts = [`🪙 ${usedText}${maxText}`];
        if (costStr) tokenParts.push(costStr);
        tokenLineHtml = `<p class="external-group-entry__tokens">${escapeHtml(tokenParts.join(" · "))}</p>`;
      }
      const matchedRunner = entry.run_id
        ? groupRunners.find((r) => r.run_id === entry.run_id)
        : null;
      let runnerHtml = "";
      if (matchedRunner) {
        const stopLabel = translateText("pi_stop_runner", "停止 Pi", "Stop Pi");
        runnerHtml = `<div class="external-group-entry__pi">
          <span>🤖 Pi: ${escapeHtml(matchedRunner.status || "running")}</span>
          ${isActivePiRunnerStatus(matchedRunner.status)
            ? `<button type="button" class="button--danger button--xs btn-stop-pi-runner" data-runner-id="${escapeHtml(matchedRunner.runner_id)}">${escapeHtml(stopLabel)}</button>`
            : ""}
        </div>`;
      }
      return `<article class="external-group-entry">
        <div class="external-group-entry__head"><strong>${escapeHtml(model)}</strong><span class="status-pill status-pill--${escapeHtml(entry.status)}">${escapeHtml(entry.status)}</span></div>
        <p>${escapeHtml(harnessText)}</p>
        <p>${escapeHtml(stats)}</p>
        ${tokenLineHtml}
        ${runnerHtml}
        <a class="text-link" href="${escapeHtml(entry.replay_url)}">${escapeHtml(replayText)}</a>
      </article>`;
    }

    function renderRanking(ranking) {
      if (!rankingRoot || !rankingSection) return;
      if (!Array.isArray(ranking)) {
        rankingRoot.innerHTML = isZh()
          ? '<p class="muted">所有运行结束后将生成最终排名。</p>'
          : '<p class="muted">Ranking is finalized after every run ends.</p>';
        return;
      }
      rankingSection.hidden = false;
      const showTokensCol = ranking.some((entry) => entry.tokens_used != null || entry.estimated_cost_usd != null);
      rankingRoot.innerHTML = `<div class="external-ranking-table${showTokensCol ? " has-tokens" : ""}">${ranking.map((entry) => {
        let tokenColHtml = "";
        if (showTokensCol) {
          const parts = [];
          if (entry.tokens_used != null) parts.push(`🪙 ${formatCompactTokens(entry.tokens_used)}`);
          const costStr = formatCostUsd(entry.estimated_cost_usd);
          if (costStr) parts.push(costStr);
          tokenColHtml = `<span>${escapeHtml(parts.join(" · ") || "-")}</span>`;
        }
        return `
        <div class="external-ranking-row">
          <strong>#${entry.rank}</strong>
          <span>${escapeHtml(entry.model_name || entry.entry_id)}</span>
          <span>${entry.rooms_visited} ${isZh() ? "房间" : "rooms"}</span>
          <span>${entry.gems_collected} ${isZh() ? "宝石" : "gems"}</span>
          <span>${entry.actions_total} ${isZh() ? "步" : "actions"}</span>
          ${tokenColHtml}
        </div>`;
      }).join("")}</div>`;
    }

    function render() {
      const claimed = group.entries.filter((entry) => Boolean(entry.model_name || entry.started_at)).length;
      if (status) status.textContent = group.status;
      if (claimCount) {
        claimCount.textContent = isZh()
          ? `${claimed} / ${group.entries.length} 个模型已认领`
          : `${claimed} / ${group.entries.length} models claimed`;
      }
      if (entriesRoot) entriesRoot.innerHTML = group.entries.map(renderEntry).join("");
      if (group.mode === "competition") renderRanking(group.result?.ranking || null);
      renderGroupPiRunners();
      if (cancelButton) cancelButton.hidden = group.status === "completed" || group.status === "finalizing";
      if (group.status === "completed" && pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    }

    async function refreshGroupPiRunners() {
      if (!piSection) return;
      try {
        const res = await fetch(`/api/external-play/pi/runners?group_id=${encodeURIComponent(group.group_id)}`, { cache: "no-store" });
        if (res.status === 404 || res.status === 503) {
          if (piPollTimer) {
            clearInterval(piPollTimer);
            piPollTimer = null;
          }
          return;
        }
        if (!res.ok) return;
        const data = await res.json();
        groupRunners = Array.isArray(data?.runners) ? data.runners : [];
        render();
        if (group.status === "completed" && !groupRunners.some((r) => isActivePiRunnerStatus(r.status))) {
          if (piPollTimer) {
            clearInterval(piPollTimer);
            piPollTimer = null;
          }
        }
      } catch (_err) {}
    }

    async function handleGroupStopPiClick(e) {
      const btn = e.target?.closest?.(".btn-stop-pi-runner");
      if (!btn) return;
      const runnerId = btn.getAttribute("data-runner-id");
      if (!runnerId) return;
      btn.disabled = true;
      try {
        await stopManagedPiRunner(runnerId);
        await refreshGroupPiRunners();
      } catch (err) {
        alert((isZh() ? "停止 Pi 失败: " : "Failed to stop Pi: ") + (err?.message || String(err)));
        btn.disabled = false;
      }
    }

    if (piList) piList.addEventListener("click", handleGroupStopPiClick);
    if (entriesRoot) entriesRoot.addEventListener("click", handleGroupStopPiClick);

    async function refresh() {
      try {
        const response = await fetch(`/api/external-play/groups/${encodeURIComponent(group.group_id)}`, { cache: "no-store" });
        if (response.ok) {
          group = await response.json();
          render();
        }
      } catch (_error) {}
    }

    if (cancelButton) {
      cancelButton.addEventListener("click", async () => {
        cancelButton.disabled = true;
        try {
          const response = await fetch(`/api/external-play/groups/${encodeURIComponent(group.group_id)}/cancel`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: "{}"
          });
          if (!response.ok) {
            const errData = await response.json().catch(() => ({}));
            throw new Error(errData.error || errData.message || `HTTP ${response.status}`);
          }
          group = await response.json();
          render();
        } catch (err) {
          alert((isZh() ? "取消运行组失败: " : "Failed to cancel run group: ") + (err?.message || String(err)));
        } finally {
          cancelButton.disabled = false;
        }
      });
    }

    const deleteButton = document.getElementById("delete-external-group");
    if (deleteButton) {
      deleteButton.addEventListener("click", async () => {
        const groupId = group.group_id;
        showConfirmDialog({
          title: isZh() ? "删除运行组" : "Delete Run Group",
          message: isZh()
            ? `确定要删除当前运行组 ${groupId} 吗？所有运行记录将被彻底移除，页面将返回控制台。`
            : `Are you sure you want to delete run group ${groupId}? All records will be removed and you will return to console.`,
          confirmText: isZh() ? "确认删除" : "Delete",
          cancelText: isZh() ? "取消" : "Cancel",
          onConfirm: async () => {
            deleteButton.disabled = true;
            deleteButton.textContent = isZh() ? "正在删除..." : "Deleting...";
            try {
              const res = await fetch(`/api/external-play/groups/${encodeURIComponent(groupId)}`, {
                method: "DELETE",
                headers: { "Content-Type": "application/json" },
                body: "{}"
              });
              if (!res.ok) {
                const errData = await res.json().catch(() => ({}));
                throw new Error(errData.error || `HTTP ${res.status}`);
              }
              window.location.assign("/external-play");
            } catch (err) {
              alert((isZh() ? "删除失败: " : "Failed to delete: ") + err.message);
              deleteButton.disabled = false;
              deleteButton.textContent = isZh() ? "删除" : "Delete";
            }
          }
        });
      });
    }

    render();
    if (group.status !== "completed") pollTimer = setInterval(refresh, 1000);
    if (piSection) {
      void refreshGroupPiRunners();
      piPollTimer = setInterval(refreshGroupPiRunners, 3000);
    }
  }

  // 3. Spectator Page Logic
  async function initSpectatorPage() {
    const runData = window.__EXTERNAL_PLAY_RUN__;
    if (!runData || !runData.run_id) return;

    const runId = runData.run_id;
    const host = window.__MAZEBENCH_SPECTATOR_HOST__;

    const statusPill = document.getElementById("external-status-pill");
    const budgetElem = document.getElementById("spectator-budget");
    const budgetValElem = document.getElementById("spectator-budget-val");
    const tokenHudElem = document.getElementById("spectator-token-hud");
    const tokenValElem = document.getElementById("spectator-token-val");
    const piRunnerElem = document.getElementById("spectator-pi-runner");
    const piStatusTextElem = document.getElementById("spectator-pi-status-text");
    const piStopBtn = document.getElementById("spectator-pi-stop-btn");
    const roomsElem = document.getElementById("spectator-rooms-stat");
    const roomsValElem = document.getElementById("spectator-rooms-val");
    const gemsElem = document.getElementById("spectator-gems");
    const gemsValElem = document.getElementById("spectator-gems-val");
    const actionsElem = document.getElementById("spectator-actions");
    const actionsValElem = document.getElementById("spectator-actions-val");
    const roomElem = document.getElementById("spectator-room") || document.getElementById("spectator-room-stat");
    const roomValElem = document.getElementById("spectator-room-val");
    const controllerStatusElem = document.getElementById("controller-status");
    const cancelBtn = document.getElementById("cancel-run-btn");

    // Action Feed Elements
    const feedSidebar = document.getElementById("spectator-action-feed");
    const actionFeedList = document.getElementById("action-feed-list");
    const toggleFeedBtn = document.getElementById("toggle-feed-btn");

    const summaryOverlay = document.getElementById("summary-overlay");
    const summaryOutcomeBadge = document.getElementById("summary-outcome-badge");
    const summaryOutcome = document.getElementById("summary-outcome");
    const summaryElapsed = document.getElementById("summary-elapsed");
    const summaryActions = document.getElementById("summary-actions");
    const summaryGems = document.getElementById("summary-gems");
    const summaryRooms = document.getElementById("summary-rooms");
    const summaryCli = document.getElementById("summary-cli");
    const summaryTokensStat = document.getElementById("summary-tokens-stat");
    const summaryTokens = document.getElementById("summary-tokens");
    const summaryTokensBreakdown = document.getElementById("summary-tokens-breakdown");
    const summaryCostStat = document.getElementById("summary-cost-stat");
    const summaryCost = document.getElementById("summary-cost");
    const summaryCostSource = document.getElementById("summary-cost-source");
    const summaryReplayBtn = document.getElementById("summary-replay-btn");

    // Playback scrubber elements
    const scrubber = document.getElementById("playback-scrubber");
    const playBtn = document.getElementById("playback-play-btn");
    const prevBtn = document.getElementById("playback-prev-btn");
    const nextBtn = document.getElementById("playback-next-btn");
    const stepLabel = document.getElementById("playback-step-label");
    const liveBtn = document.getElementById("playback-live-btn");
    const minimalBtn = document.getElementById("playback-minimal-btn");

    let isMinimalMode = readMinimalModeFromStorage();

    function updateMinimalButtonUI(active) {
      if (!minimalBtn) return;
      minimalBtn.classList.toggle("is-active", active);
      minimalBtn.setAttribute("aria-pressed", active ? "true" : "false");
    }

    function applyMinimalModeToApp(app, minimalActive) {
      if (!app || !app.state || !app.state.effects) return;
      app.state.effects.fuzzyEnabled = !minimalActive;
      if (typeof app.syncNoiseTicker === "function") {
        app.syncNoiseTicker();
      }
      if (typeof app.render === "function") {
        app.render();
      } else if (typeof app.renderOncePerFrame === "function") {
        app.renderOncePerFrame();
      }
    }

    function syncAppMinimalMode() {
      const app = window.__MAZEBENCH_APP__;
      if (app) {
        applyMinimalModeToApp(app, isMinimalMode);
        return true;
      }
      return false;
    }

    // Read initial state on boot: if saved as "true", mark button as .is-active and aria-pressed="true"
    updateMinimalButtonUI(isMinimalMode);

    if (!syncAppMinimalMode()) {
      const appPollStart = Date.now();
      const appPollInterval = setInterval(() => {
        if (syncAppMinimalMode() || Date.now() - appPollStart > 10000) {
          clearInterval(appPollInterval);
        }
      }, 50);
    }

    let baseViewerState = null;
    let historyActions = [];
    const cachedSteps = new Set();
    const FEED_LIMIT = 200;
    let seekGeneration = 0;
    let streamAbortController = null;
    function rememberAction(item) {
      historyActions[item.seq - 1] = item;
      cachedSteps.delete(item.seq);
      cachedSteps.add(item.seq);
      while (cachedSteps.size > 1000) {
        const oldest = cachedSteps.values().next().value;
        cachedSteps.delete(oldest);
        delete historyActions[oldest - 1];
      }
    }
    async function fetchActionsAround(step, generation = currentGenerationId) {
      const from = Math.max(1, step - 100);
      const to = Math.min(historyActions.length, step + 99);
      const response = await viewerFetch(`/api/external-play/runs/${encodeURIComponent(runId)}/actions?from_seq=${from}&to_seq=${to}&limit=200`);
      if (!response.ok) throw new Error(`History request failed: HTTP ${response.status}`);
      const data = await response.json();
      if (generation !== currentGenerationId) return false;
      for (const act of data.actions || []) rememberAction({
        seq: act.seq, action: act.tool, transition: act.viewer_transition,
        post_viewer_state: act.post_viewer_state, post_viewer_state_digest: act.post_viewer_state_digest,
        observation: act.sanitized_status
      });
      return true;
    }
    let feedWindow = { start: 0, end: 0 };
    function renderFeedAround(step) {
      if (!actionFeedList) return;
      const targetStart = Math.max(1, step - 99);
      const targetEnd = Math.min(historyActions.length, step + 99);
      if (feedWindow.start === targetStart && feedWindow.end === targetEnd && actionFeedList.children.length > 0) {
        return;
      }
      feedWindow = { start: targetStart, end: targetEnd };
      actionFeedList.replaceChildren();
      for (let n = targetStart; n <= targetEnd; n++) {
        if (historyActions[n - 1]) appendFeedItem(historyActions[n - 1], n, false);
      }
    }

    function isTerminalStatus(status) {
      const s = String(status || "").toLowerCase();
      return ["won", "action_limit", "timed_out", "token_limit", "stopped", "cancelled", "failed", "ended", "finished"].includes(s);
    }

    let currentPlaybackStep = 0;
    let isEnded = isTerminalStatus(runData.status);
    let isLiveMode = !isEnded;
    let isPaused = isEnded;
    let autoPlayInterval = null;
    let currentSummaryData = null;
    let currentTokenUsage = runData.token_usage || null;
    let activePiRunner = null;
    let piRunnerPollTimer = null;

    let eventLog = [];
    let actionQueue = [];
    let isProcessingQueue = false;
    let totalActions = 0;
    let gemCount = 0;
    let currentRoom = "level_HxI";
    let visitedRooms = new Set(["level_HxI"]);
    let lastEventTimestamp = Date.now();
    let lastEventId = 0;
    let dynamicStepDelayMs = 200;
    let sseRetryCount = 0;

    function formatTool(tool) {
      const t = String(tool || "move").toLowerCase();
      if (t === "up") return { icon: "⬆️", name: "UP" };
      if (t === "down") return { icon: "⬇️", name: "DOWN" };
      if (t === "left") return { icon: "⬅️", name: "LEFT" };
      if (t === "right") return { icon: "➡️", name: "RIGHT" };
      if (t === "rotate_camera_up") return { icon: "🔼", name: "CAM_UP" };
      if (t === "rotate_camera_down") return { icon: "🔽", name: "CAM_DOWN" };
      if (t === "rotate_camera_left") return { icon: "🔄", name: "ROT_L" };
      if (t === "rotate_camera_right") return { icon: "🔄", name: "ROT_R" };
      if (t === "undo") return { icon: "↩️", name: "UNDO" };
      if (t === "reset") return { icon: "⏮️", name: "RESET" };
      if (t === "go_to_level") return { icon: "🚪", name: "GOTO" };
      if (t === "observe") return { icon: "👁️", name: "OBSERVE" };
      return { icon: "🎮", name: escapeText(tool).toUpperCase() };
    }

    function appendFeedItem(item, stepIndex, follow = true) {
      if (!actionFeedList) return;
      const emptyTip = actionFeedList.querySelector(".feed-empty-tip");
      if (emptyTip) emptyTip.remove();

      const { icon, name } = formatTool(item.action);
      let statusHtml = '<span class="feed-item-status">✓</span>';
      const previous = historyActions[stepIndex - 2]?.observation;
      const previousGems = stepIndex === 1 ? 0 : previous?.collected_gems_count ?? previous?.gem_count;
      const currentGems = item.observation?.collected_gems_count ?? item.observation?.gem_count;
      if (item.observation?.gem_delta > 0 || (previousGems !== undefined && currentGems > previousGems)) {
        statusHtml = '<span class="feed-item-status feed-item-status--gem">💎 Gem!</span>';
      } else if (item.action && item.action.startsWith("rotate")) {
        statusHtml = '<span class="feed-item-status">Cam</span>';
      }

      const feedItem = document.createElement("div");
      feedItem.className = "feed-item";
      feedItem.dataset.step = String(stepIndex);
      feedItem.innerHTML = `
        <div class="feed-item-left">
          <span class="feed-step-num">#${stepIndex}</span>
          <span>${icon}</span>
          <span class="feed-item-action">${name}</span>
        </div>
        ${statusHtml}
      `;

      feedItem.addEventListener("click", () => {
        isLiveMode = false;
        isPaused = true;
        stopAutoPlay();
        seekToStep(stepIndex);
      });

      actionFeedList.appendChild(feedItem);
      while (actionFeedList.children.length > FEED_LIMIT) actionFeedList.firstElementChild.remove();
      if (isLiveMode && follow) actionFeedList.scrollTop = actionFeedList.scrollHeight;
    }

    function highlightFeedStep(stepIndex) {
      if (!actionFeedList) return;
      actionFeedList.querySelector(".is-current")?.classList.remove("is-current");
      const item = actionFeedList.querySelector(`[data-step="${stepIndex}"]`);
      item?.classList.add("is-current");
    }

    function updateStatsUI(roomsCount, roomName, gems, actions) {
      if (roomsValElem) {
        roomsValElem.textContent = String(roomsCount);
      } else if (roomsElem) {
        roomsElem.innerHTML = `🏛️ <strong>${escapeText(roomsCount)}</strong>`;
      }
      if (roomValElem) {
        roomValElem.textContent = String(roomName);
      } else if (roomElem) {
        roomElem.innerHTML = `🚪 <strong>${escapeText(roomName)}</strong>`;
      }
      if (gemsValElem) {
        gemsValElem.textContent = String(gems);
      } else if (gemsElem) {
        gemsElem.innerHTML = `💎 <strong>${escapeText(gems)}</strong>`;
      }
      if (actionsValElem) {
        actionsValElem.textContent = String(actions);
      } else if (actionsElem) {
        actionsElem.innerHTML = `👟 <strong>${escapeText(actions)}</strong>`;
      }
    }

    function updateScrubberUI() {
      const maxSteps = historyActions.length;
      const isZh = Boolean(window.i18n?.isZh ? window.i18n.isZh() : window.MazeBenchI18n?.isZh?.());
      if (scrubber) {
        scrubber.max = String(maxSteps);
        scrubber.value = String(currentPlaybackStep);
      }
      if (stepLabel) {
        const stepText = isZh ? "步数" : "Step";
        stepLabel.innerHTML = `${stepText}: <strong>${currentPlaybackStep} / ${maxSteps}</strong>`;
      }
      if (liveBtn) {
        liveBtn.classList.toggle("is-active", isLiveMode);
        liveBtn.textContent = isZh ? "🔴 实时" : "🔴 Live";
      }
      if (playBtn) {
        playBtn.textContent = isPaused ? (isZh ? "▶️ 播放" : "▶️ Play") : (isZh ? "⏸️ 暂停" : "⏸️ Pause");
      }
      if (prevBtn) {
        prevBtn.disabled = currentPlaybackStep <= 0;
      }
      if (nextBtn) {
        nextBtn.disabled = currentPlaybackStep >= maxSteps;
      }
      highlightFeedStep(currentPlaybackStep);
    }

    async function seekToStep(targetStep) {
      const seekId = ++seekGeneration;
      const clamped = Math.max(0, Math.min(historyActions.length, targetStep));
      currentPlaybackStep = clamped;
      updateScrubberUI();

      if (!host) return;

      if (clamped === 0) {
        if (baseViewerState) {
          await host.applySnapshot(baseViewerState);
          currentRoom = baseViewerState.current_room || "level_HxI";
        }
        gemCount = 0;
        updateStatsUI(1, currentRoom, 0, 0);
        return;
      }

      const generation = currentGenerationId;
      if (!historyActions[clamped - 1] || !historyActions[Math.max(0, clamped - 2)]) {
        await fetchActionsAround(clamped, generation);
      }
      if (seekId !== seekGeneration || generation !== currentGenerationId) return;
      const targetAction = historyActions[clamped - 1];
      if (targetAction && !targetAction.post_viewer_state && targetAction.post_viewer_state_digest) {
        targetAction.post_viewer_state = await fetchAndVerifyBlob(targetAction.post_viewer_state_digest, "viewer_state");
      }
      if (seekId !== seekGeneration || generation !== currentGenerationId) return;
      renderFeedAround(clamped);
      highlightFeedStep(clamped);
      if (targetAction) {
        if (targetAction.post_viewer_state) {
          await host.applySnapshot(targetAction.post_viewer_state);
        } else if (targetAction.transition?.keyframes?.[1]?.viewer_state) {
          await host.applySnapshot(targetAction.transition.keyframes[1].viewer_state);
        }

        const roomName = targetAction.post_viewer_state?.current_room
          || targetAction.transition?.world_transition?.target_room
          || targetAction.observation?.current_room;
        if (roomName) {
          currentRoom = roomName;
          visitedRooms.add(roomName);
        }

        if (targetAction.observation) {
          const obs = targetAction.observation;
          if (obs.collected_gems_count !== undefined) {
            gemCount = obs.collected_gems_count;
          } else if (obs.gem_count !== undefined) {
            gemCount = obs.gem_count;
          }
        }

        updateStatsUI(visitedRooms.size, currentRoom, gemCount, clamped);
      }
    }

    if (toggleFeedBtn && feedSidebar) {
      toggleFeedBtn.addEventListener("click", () => {
        const isCollapsed = feedSidebar.classList.toggle("is-collapsed");
        toggleFeedBtn.textContent = isCollapsed ? "◀" : "▶";
        toggleFeedBtn.title = isCollapsed ? "Expand Feed" : "Collapse Feed";
      });
    }

    function stopAutoPlay() {
      if (autoPlayInterval) {
        clearInterval(autoPlayInterval);
        autoPlayInterval = null;
      }
    }

    let isAutoPlayingStep = false;
    function startAutoPlay() {
      stopAutoPlay();
      autoPlayInterval = setInterval(async () => {
        if (isAutoPlayingStep) return;
        if (currentPlaybackStep < historyActions.length) {
          isAutoPlayingStep = true;
          try {
            const stepSize = historyActions.length > 2000 ? Math.ceil(historyActions.length / 500) : 1;
            await seekToStep(Math.min(historyActions.length, currentPlaybackStep + stepSize));
          } finally {
            isAutoPlayingStep = false;
          }
        } else {
          stopAutoPlay();
          isPaused = true;
          if (isEnded) isLiveMode = false;
          updateScrubberUI();
        }
      }, 200);
    }

    function togglePlayPause() {
      if (isPaused) {
        isPaused = false;
        if (currentPlaybackStep >= historyActions.length) {
          seekToStep(0).then(() => startAutoPlay());
        } else {
          startAutoPlay();
        }
      } else {
        isPaused = true;
        stopAutoPlay();
      }
      updateScrubberUI();
    }

    if (scrubber) {
      scrubber.addEventListener("input", (e) => {
        isLiveMode = false;
        isPaused = true;
        stopAutoPlay();
        seekToStep(parseInt(e.target.value, 10));
      });
    }

    if (playBtn) {
      playBtn.addEventListener("click", () => {
        togglePlayPause();
      });
    }

    if (prevBtn) {
      prevBtn.addEventListener("click", () => {
        isLiveMode = false;
        isPaused = true;
        stopAutoPlay();
        seekToStep(currentPlaybackStep - 1);
      });
    }

    if (nextBtn) {
      nextBtn.addEventListener("click", () => {
        stopAutoPlay();
        seekToStep(currentPlaybackStep + 1);
        if (currentPlaybackStep >= historyActions.length) {
          isLiveMode = true;
          isPaused = false;
        }
        updateScrubberUI();
      });
    }

    if (liveBtn) {
      liveBtn.addEventListener("click", () => {
        isLiveMode = true;
        isPaused = false;
        stopAutoPlay();
        seekToStep(historyActions.length);
      });
    }

    if (minimalBtn) {
      minimalBtn.addEventListener("click", () => {
        isMinimalMode = !isMinimalMode;
        updateMinimalButtonUI(isMinimalMode);
        writeMinimalModeToStorage(isMinimalMode);
        const app = window.__MAZEBENCH_APP__;
        if (app) {
          applyMinimalModeToApp(app, isMinimalMode);
        }
      });
    }

    const hudElem = document.getElementById("spectator-overlay-hud");
    const toggleHudBtn = document.getElementById("toggle-hud-btn");
    if (toggleHudBtn && hudElem) {
      toggleHudBtn.addEventListener("click", () => {
        const isCollapsed = hudElem.classList.toggle("is-collapsed");
        toggleHudBtn.textContent = isCollapsed ? "🔼" : "🔽";
        toggleHudBtn.title = isCollapsed ? "Expand HUD" : "Collapse HUD";
      });
    }

    function formatTimeRemaining(ms) {
      if (ms <= 0) return "0s left";
      const totalSec = Math.ceil(ms / 1000);
      const m = Math.floor(totalSec / 60);
      const s = totalSec % 60;
      if (m > 0) {
        return `${m}:${s.toString().padStart(2, "0")} left`;
      }
      return `${s}s left`;
    }

    // 更新实时 Token 与预估 API 费用 HUD（全部节点空值保护）
    function updateTokenHud() {
      const maxTokens = Number(runData.max_tokens) > 0 ? Number(runData.max_tokens) : null;
      const usage = currentTokenUsage;
      if (!maxTokens && !usage) {
        if (tokenHudElem) tokenHudElem.hidden = true;
        return;
      }
      const used = Number(usage?.total_tokens) || 0;
      const remaining = maxTokens ? Math.max(0, maxTokens - used) : null;
      const isLowBudget = Boolean(maxTokens && remaining / maxTokens <= 0.05);
      const isZeroWarn = Boolean(usage?.zero_usage_warning);
      const isWarn = isLowBudget || isZeroWarn;

      const baseText = maxTokens
        ? `${formatCompactTokens(used)} / ${formatCompactTokens(maxTokens)}`
        : `${formatCompactTokens(used)} tok`;
      const costStr = formatCostUsd(usage?.estimated_cost_usd);
      const displayText = `${costStr ? `${baseText} · ${costStr}` : baseText}${isZeroWarn ? " ⚠" : ""}`;

      if (tokenHudElem) {
        tokenHudElem.hidden = false;
        if (tokenHudElem.classList && typeof tokenHudElem.classList.toggle === "function") {
          tokenHudElem.classList.toggle("is-warning", isWarn);
        }
        if (tokenHudElem.style) {
          tokenHudElem.style.color = isWarn ? "#f87171" : "";
        }
        if (usage) {
          const inTok = formatCompactTokens(usage.input_tokens || 0);
          const cacheTok = formatCompactTokens((usage.cached_input_tokens || 0) + (usage.cache_write_tokens || 0));
          const outTok = formatCompactTokens(usage.output_tokens || 0);
          const reasonTok = formatCompactTokens(usage.reasoning_tokens || 0);
          const srcLabel = usage.pricing_source ? ` · ${formatPricingSourceLabel(usage.pricing_source)}` : "";
          const warnNote = isZeroWarn ? " · ⚠ consecutive 0-usage turns" : "";
          tokenHudElem.title = `in ${inTok} · cache ${cacheTok} · out ${outTok} (reasoning ${reasonTok})${srcLabel}${warnNote}`;
        }
      }
      if (tokenValElem) {
        tokenValElem.textContent = displayText;
      }
    }

    // 显式三态预算与控制器活性展示（tokens / time / actions）
    function updateRunStatus() {
      updateTokenHud();
      if (isEnded) return;

      const isTokenLimited = Number(runData.max_tokens) > 0;
      const isTimeLimited = !isTokenLimited && !runData.max_actions && Boolean(runData.duration_ms || runData.deadline_at);

      if (!runData.started_at) {
        if (budgetValElem) {
          if (isTokenLimited) {
            budgetValElem.textContent = `Waiting for MCP (${formatCompactTokens(runData.max_tokens)} tokens)`;
          } else if (isTimeLimited) {
            const sec = Math.round((Number(runData.duration_ms) || 120000) / 1000);
            budgetValElem.textContent = `Waiting for MCP (${sec}s limit)`;
          } else {
            budgetValElem.textContent = "Waiting for MCP";
          }
        }
        return;
      }

      const now = Date.now();

      if (isTokenLimited) {
        const maxTokens = Number(runData.max_tokens);
        const used = Number(currentTokenUsage?.total_tokens) || 0;
        const remaining = Math.max(0, maxTokens - used);
        if (budgetValElem) {
          budgetValElem.textContent = `${formatCompactTokens(remaining)} tokens left`;
        }
        if (budgetElem && budgetElem.style) {
          budgetElem.style.color = (remaining / maxTokens <= 0.05) ? "#f87171" : "";
        }
      } else if (isTimeLimited) {
        const deadline = runData.deadline_at
          ? Date.parse(runData.deadline_at)
          : Date.parse(runData.started_at) + (Number(runData.duration_ms) || 120000);
        const remainingMs = Math.max(0, deadline - now);
        if (budgetValElem) {
          budgetValElem.textContent = formatTimeRemaining(remainingMs);
        }
        if (budgetElem && budgetElem.style) {
          budgetElem.style.color = remainingMs <= 10000 ? "#f87171" : "";
        }
      } else {
        const maxActions = Number(runData.max_actions) || 256;
        const remainingActions = Math.max(0, maxActions - totalActions);
        if (budgetValElem) {
          budgetValElem.textContent = `${remainingActions} actions left`;
        }
        if (budgetElem && budgetElem.style) {
          budgetElem.style.color = remainingActions <= 0 ? "#f87171" : "";
        }
      }

      // Controller heartbeat check
      if (now - lastEventTimestamp > 32000 && controllerStatusElem) {
        controllerStatusElem.textContent = "Controller: Inactive";
        controllerStatusElem.className = "spectator-badge controller-badge is-disconnected";
      }
    }

    updateTokenHud();
    const statusInterval = setInterval(updateRunStatus, 1000);

    // Cancel Button
    if (cancelBtn) {
      cancelBtn.addEventListener("click", async () => {
        if (!confirm("Are you sure you want to cancel this External Play session?")) return;
        try {
          const res = await fetch(`/api/external-play/runs/${encodeURIComponent(runId)}/cancel`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: "{}"
          });
          if (!res.ok) {
            const data = await res.json().catch(() => ({}));
            throw new Error(data.error || `HTTP ${res.status}`);
          }
        } catch (err) {
          alert(`Failed to cancel run: ${err.message}`);
        }
      });
    }

    // Action execution with dynamic step time calibration
    async function processActionQueue(genId) {
      if (isProcessingQueue || actionQueue.length === 0) return;
      isProcessingQueue = true;

      try {
        while (actionQueue.length > 0) {
          if (genId !== undefined && genId !== currentGenerationId) {
            return;
          }

          // 实时积压时直接同步最新完整状态，历史仍可按序号回放。
          if (actionQueue.length > 10) actionQueue.splice(0, actionQueue.length - 1);
          const item = actionQueue.shift();
          const isImmediate = isEnded || item.immediate === true || totalActions + 1 < item.seq;

          // Calibrate step delay: if ended or behind queue, speed up smoothly
          if (isImmediate) {
            dynamicStepDelayMs = 0;
          } else if (actionQueue.length > 10) {
            dynamicStepDelayMs = 20;
          } else if (actionQueue.length > 5) {
            dynamicStepDelayMs = 60;
          } else if (actionQueue.length > 2) {
            dynamicStepDelayMs = 120;
          } else {
            dynamicStepDelayMs = 220;
          }

          if (host && item.action && (isLiveMode || isImmediate)) {
            try {
              await host.applyAction(item.action, item.transition, item.post_viewer_state, { immediate: isImmediate });
            } catch (err) {
              console.warn("Error applying action in host:", err);
            }
          }
          if (genId !== undefined && genId !== currentGenerationId) return;

          const roomName = item.post_viewer_state?.current_room || item.transition?.world_transition?.target_room || item.observation?.current_room;
          if (roomName) {
            currentRoom = roomName;
            visitedRooms.add(roomName);
          }

          if (item.observation) {
            if (item.observation.collected_gems_count !== undefined) {
              gemCount = item.observation.collected_gems_count;
            } else if (item.observation.gem_count !== undefined) {
              gemCount = item.observation.gem_count;
            }
          }

          totalActions = item.seq;
          if (isLiveMode || isImmediate) {
            currentPlaybackStep = totalActions;
            updateStatsUI(visitedRooms.size, currentRoom, gemCount, totalActions);
          }
          updateScrubberUI();

          if (dynamicStepDelayMs > 0 && !isImmediate) {
            await new Promise((resolve) => setTimeout(resolve, dynamicStepDelayMs));
          }
        }
      } finally {
        isProcessingQueue = false;
      }
    }

    function escapeText(str) {
      return String(str || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    }

    // Obtain Viewer Token
    async function obtainViewerToken() {
      try {
        const res = await fetch(`/api/external-play/runs/${encodeURIComponent(runId)}/viewer-token`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}"
        });
        if (res.ok) {
          const data = await res.json();
          viewerToken = data.viewer_token;
        }
      } catch (err) {
        console.warn("Failed to acquire viewer token:", err);
      }
    }

    async function viewerFetch(url, options = {}) {
      const request = () => fetch(url, { ...options, headers: { ...options.headers, ...(viewerToken ? { Authorization: `Bearer ${viewerToken}` } : {}) } });
      let response = await request();
      if (response.status === 401 || response.status === 403) {
        await obtainViewerToken();
        response = await request();
      }
      return response;
    }

    // Fetch, verify hash and validate schema for blob
    async function fetchAndVerifyBlob(digest, kind = "transition") {
      if (!digest) return null;
      try {
        const authHeaders = viewerToken ? { Authorization: `Bearer ${viewerToken}` } : {};
        const res = await viewerFetch(`/api/external-play/runs/${encodeURIComponent(runId)}/blobs/${digest}`, {
          headers: authHeaders
        });
        if (!res.ok) throw new Error(`HTTP ${res.status} fetching blob ${digest}`);
        const text = await res.text();
        const computed = await computeSha256Hex(text);
        if (computed.toLowerCase() !== digest.toLowerCase()) {
          throw new Error(`Blob digest mismatch: expected ${digest}, got ${computed}`);
        }
        const parsed = JSON.parse(text);
        if (window.Validators) {
          if (kind === "transition" && typeof window.Validators.validateViewerTransition === "function") {
            if (!window.Validators.validateViewerTransition(parsed)) {
              throw new Error("Invalid viewer_transition schema");
            }
          } else if (kind === "viewer_state" && typeof window.Validators.validateViewerState === "function") {
            if (!window.Validators.validateViewerState(parsed)) {
              throw new Error("Invalid viewer_state schema");
            }
          }
        } else {
          if (kind === "transition") {
            if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.keyframes) || !parsed.type) {
              throw new Error("Invalid transition schema");
            }
          } else if (kind === "viewer_state") {
            if (!parsed || parsed.v !== 1 || !parsed.current_room || !parsed.player || !Array.isArray(parsed.actors) || !Array.isArray(parsed.gems)) {
              throw new Error("Invalid viewer_state schema");
            }
          }
        }
        return parsed;
      } catch (e) {
        console.warn("Failed to fetch or parse blob:", e);
        return null;
      }
    }

    // Expose the same read-only verification path used by catch-up/SSE so the
    // local observability UI and browser E2E can diagnose content-addressed
    // replay failures without exposing the viewer token itself.
    window.__MAZEBENCH_EXTERNAL_PLAY_DEBUG__ = Object.freeze({ fetchAndVerifyBlob });

    // Load Initial Snapshot and catch up all actions
    async function loadSnapshotAndCatchUp() {
      const myGen = ++currentGenerationId;
      streamAbortController?.abort();
      await obtainViewerToken();
      if (myGen !== currentGenerationId) return;

      const authHeaders = viewerToken ? { Authorization: `Bearer ${viewerToken}` } : {};

      try {
        const snapRes = await viewerFetch(`/api/external-play/runs/${encodeURIComponent(runId)}/snapshot`, {
          headers: authHeaders
        });
        if (!snapRes.ok) return;

        const snapshot = await snapRes.json();
        if (myGen !== currentGenerationId) return;

        lastEventId = snapshot.as_of_event_id || 0;
        seekGeneration++;
        totalActions = 0;
        actionQueue = [];
        eventLog = [];
        historyActions = [];
        cachedSteps.clear();
        actionFeedList?.replaceChildren();
        gemCount = 0;
        visitedRooms = new Set(snapshot.visited_levels || []);

        // Save base viewer state
        if (snapshot.base_viewer_state) {
          baseViewerState = snapshot.base_viewer_state;
        }

        // Sync lifecycle and three-way budget.
        if (snapshot.started_at) runData.started_at = snapshot.started_at;
        if (snapshot.max_actions != null) runData.max_actions = snapshot.max_actions;
        if (snapshot.duration_ms != null) runData.duration_ms = snapshot.duration_ms;
        if (snapshot.deadline_at != null) runData.deadline_at = snapshot.deadline_at;
        if (snapshot.max_tokens != null) runData.max_tokens = snapshot.max_tokens;
        if (snapshot.token_usage) currentTokenUsage = snapshot.token_usage;
        if (snapshot.status === "active" && statusPill) {
          statusPill.textContent = "ACTIVE";
          statusPill.className = "status-pill status-pill--running";
        }
        updateRunStatus();

        // Apply initial base viewer state to 3D scene
        if (baseViewerState && host) {
          await host.applySnapshot(baseViewerState);
        }

        // 仅加载当前附近的指令，直接应用水位对应的状态，不逐步重演全历史。
        const snapshotActionSeq = Number(snapshot.action_seq) || 0;
        historyActions.length = snapshotActionSeq;
        if (snapshotActionSeq > 0) {
          await fetchActionsAround(snapshotActionSeq, myGen);
          if (myGen !== currentGenerationId) return;
          const latest = historyActions[snapshotActionSeq - 1];
          if (latest && snapshot.current_viewer_state) latest.post_viewer_state = snapshot.current_viewer_state;
          await seekToStep(snapshotActionSeq);
        }
        if (myGen !== currentGenerationId) return;
        totalActions = snapshotActionSeq;
        currentPlaybackStep = snapshotActionSeq;
        updateStatsUI(visitedRooms.size || 1, currentRoom, gemCount, totalActions);
        updateScrubberUI();

        // Check if run is in a terminal state
        if (isTerminalStatus(snapshot.status)) {
          isEnded = true;
          isLiveMode = false;
          isPaused = true;
          stopAutoPlay();
          if (statusPill) {
            statusPill.textContent = snapshot.status.toUpperCase();
            statusPill.className = "status-pill status-pill--ended";
          }
          updateTokenHud();
          updateScrubberUI();

          await showSummaryModal();
          return;
        }

        // For non-terminal running state, connect SSE stream for live actions
        startSSEStream(myGen);
      } catch (err) {
        console.warn("Catch-up failed:", err);
        if (myGen === currentGenerationId) {
          setTimeout(loadSnapshotAndCatchUp, 2000);
        }
      }
    }

    // Stream SSE using fetch() and ReadableStream with named event handling
    async function startSSEStream(genId) {
      if (genId !== undefined && genId !== currentGenerationId) return;

      const authHeaders = viewerToken ? { Authorization: `Bearer ${viewerToken}` } : {};
      const url = `/api/external-play/runs/${encodeURIComponent(runId)}/events?after_event_id=${lastEventId}`;

      try {
        const streamController = new AbortController();
        streamAbortController = streamController;
        const response = await viewerFetch(url, {
          signal: streamController.signal,
          headers: {
            Accept: "text/event-stream",
            ...authHeaders
          }
        });

        if (genId !== undefined && genId !== currentGenerationId) return;
        if (response.status === 409 || response.status === 410) {
          // Gap detected or desynced: full snapshot catch-up
          console.warn("SSE stream desynced (gap), triggering catch-up...");
          loadSnapshotAndCatchUp();
          return;
        }

        if (!response.ok) {
          if (controllerStatusElem) {
            controllerStatusElem.textContent = "Stream Reconnecting...";
            controllerStatusElem.className = "spectator-badge controller-badge is-disconnected";
          }
          const delay = Math.min(5000, 500 * Math.pow(1.5, sseRetryCount++));
          setTimeout(() => startSSEStream(genId), delay);
          return;
        }

        sseRetryCount = 0;
        if (controllerStatusElem) {
          controllerStatusElem.textContent = "Live Stream Connected";
          controllerStatusElem.className = "spectator-badge controller-badge is-connected";
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder("utf-8");
        let buffer = "";

        while (true) {
          if (genId !== undefined && genId !== currentGenerationId) {
            reader.cancel();
            return;
          }

          const { value, done } = await reader.read();
          if (genId !== undefined && genId !== currentGenerationId) { reader.cancel(); return; }
          if (done) {
            // Normal stream close (EOF): reconnect if not ended
            if (!isEnded && (genId === undefined || genId === currentGenerationId)) {
              if (controllerStatusElem) {
                controllerStatusElem.textContent = "Stream Reconnecting...";
                controllerStatusElem.className = "spectator-badge controller-badge is-disconnected";
              }
              const delay = Math.min(5000, 500 * Math.pow(1.5, sseRetryCount++));
              setTimeout(() => startSSEStream(genId), delay);
            }
            break;
          }

          buffer += decoder.decode(value, { stream: true });
          const parts = buffer.split("\n\n");
          buffer = parts.pop(); // keep remainder

          for (const block of parts) {
            if (!block.trim()) continue;
            if (block.startsWith(":")) {
              lastEventTimestamp = Date.now();
              if (controllerStatusElem && !isEnded) {
                controllerStatusElem.textContent = "Live Stream Connected";
                controllerStatusElem.className = "spectator-badge controller-badge is-connected";
              }
              continue;
            }

            const lines = block.split("\n");
            let eventType = "message";
            let eventDataStr = "";
            let eventId = null;

            for (const line of lines) {
              if (line.startsWith("event:")) {
                eventType = line.slice(6).trim();
              } else if (line.startsWith("data:")) {
                eventDataStr += line.slice(5).trim();
              } else if (line.startsWith("id:")) {
                const parsedId = parseInt(line.slice(3).trim(), 10);
                if (Number.isFinite(parsedId)) eventId = parsedId;
              }
            }

            let record = null;
            if (eventDataStr) {
              try {
                record = JSON.parse(eventDataStr);
              } catch (e) {
                console.warn("Failed to parse SSE payload:", e);
                continue;
              }
            }

            // started 仅同步生命周期元信息，严禁抬高 lastEventId，避免丢弃首条 WAL 事件 (event_id: 1)
            const isStartedEvent = eventType === "started" || record?.type === "started";
            if (!isStartedEvent && eventId !== null) {
              if (eventId <= lastEventId) continue; // idempotent duplicate drop
              lastEventId = eventId;
            }

            lastEventTimestamp = Date.now();
            if (controllerStatusElem && !isEnded) {
              controllerStatusElem.textContent = "Live Stream Connected";
              controllerStatusElem.className = "spectator-badge controller-badge is-connected";
            }

            if (record) {
              eventLog.push(record);
              if (eventLog.length > 200) eventLog.shift();
              await handleSSEMessage(eventType, record, genId);
            }
          }
        }
      } catch (err) {
        if (genId !== undefined && genId !== currentGenerationId) return;
        if (controllerStatusElem) {
          controllerStatusElem.textContent = "Stream Disconnected";
          controllerStatusElem.className = "spectator-badge controller-badge is-disconnected";
        }
        if (!isEnded && (genId === undefined || genId === currentGenerationId)) {
          const delay = Math.min(5000, 500 * Math.pow(1.5, sseRetryCount++));
          setTimeout(() => startSSEStream(genId), delay);
        }
      }
    }

    async function handleSSEMessage(type, record, genId) {
      if (type === "started" || record.type === "started") {
        if (record.started_at) runData.started_at = record.started_at;
        if (record.max_actions != null) runData.max_actions = record.max_actions;
        if (record.duration_ms != null) runData.duration_ms = record.duration_ms;
        if (record.deadline_at != null) runData.deadline_at = record.deadline_at;
        if (record.max_tokens != null) runData.max_tokens = record.max_tokens;
        if (record.token_usage) currentTokenUsage = record.token_usage;
        if (statusPill) {
          statusPill.textContent = "ACTIVE";
          statusPill.className = "status-pill status-pill--running";
        }
        if (controllerStatusElem) {
          controllerStatusElem.textContent = "Live Stream Connected";
          controllerStatusElem.className = "spectator-badge controller-badge is-connected";
        }
        updateRunStatus();
      } else if (type === "token_usage" || record.type === "token_usage") {
        if (record.max_tokens != null) runData.max_tokens = record.max_tokens;
        if (record.token_usage) currentTokenUsage = record.token_usage;
        updateRunStatus();
      } else if (type === "action" || record.type === "action") {
        let transition = record.action_record?.viewer_transition || record.transition;
        if (!transition && record.action_record?.transition_digest) {
          transition = await fetchAndVerifyBlob(record.action_record.transition_digest);
        }
        let postViewerState = record.action_record?.post_viewer_state || null;
        if (!postViewerState && record.action_record?.post_viewer_state_digest) {
          postViewerState = await fetchAndVerifyBlob(
            record.action_record.post_viewer_state_digest,
            "viewer_state"
          );
        }
        if (record.action_record) {
          record.action_record.viewer_transition = transition;
          record.action_record.post_viewer_state = postViewerState;
        }

        const item = {
          seq: record.action_seq,
          action: record.tool || record.action,
          transition,
          post_viewer_state: postViewerState,
          observation: record.action_record?.sanitized_status || record.observation
        };
        if (genId !== undefined && genId !== currentGenerationId) return;
        if (item.seq <= historyActions.length) return;
        rememberAction(item);
        actionQueue.push(item);
        appendFeedItem(item, historyActions.length);
        updateScrubberUI();
        processActionQueue(genId);
      } else if (type === "ended" || record.type === "ended") {
        isEnded = true;
        if (record.summary?.token_usage) {
          currentTokenUsage = record.summary.token_usage;
        }
        if (record.summary?.max_tokens != null) {
          runData.max_tokens = record.summary.max_tokens;
        }
        updateTokenHud();
        if (statusPill) {
          statusPill.textContent = (record.outcome || "ENDED").toUpperCase();
          statusPill.className = "status-pill status-pill--ended";
        }

        // Wait for Live FIFO animation queue to completely drain before showing summary
        while (actionQueue.length > 0 || isProcessingQueue) {
          await new Promise((r) => setTimeout(r, 50));
        }

        await showSummaryModal(record.summary);
      }
    }

    // Show Summary Modal
    async function showSummaryModal(initialSummary) {
      let summary = initialSummary;
      if (!summary) {
        try {
          const res = await viewerFetch(`/api/external-play/runs/${encodeURIComponent(runId)}/summary`);
          if (res.ok) summary = await res.json();
        } catch (_e) {}
      }

      if (!summary) {
        summary = {
          outcome: runData.status || "CANCELLED",
          elapsed_seconds: runData.started_at ? Math.max(0, Math.round((Date.now() - Date.parse(runData.started_at)) / 1000)) : 0,
          actions_total: totalActions,
          gems_collected: gemCount,
          rooms_visited: 1,
          declared_cli: runData.declared_cli || "browser-test-cli"
        };
      }

      currentSummaryData = summary;
      const rawOutcome = (summary.outcome || summary.status || "ENDED").toLowerCase();
      const outcomeKey = `outcome_${rawOutcome}`;
      const translatedOutcome = window.i18n?.t ? window.i18n.t(outcomeKey, rawOutcome.toUpperCase()) : (window.MazeBenchI18n?.t ? window.MazeBenchI18n.t(outcomeKey, rawOutcome.toUpperCase()) : rawOutcome.toUpperCase());
      summaryOutcomeBadge.textContent = translatedOutcome;
      summaryOutcomeBadge.className = `badge badge--${rawOutcome}`;
      summaryOutcome.textContent = translatedOutcome;

      const durationSec = summary.elapsed_seconds || 0;
      summaryElapsed.textContent = `${durationSec}s`;
      summaryActions.textContent = summary.actions_total ?? summary.action_count ?? totalActions;
      summaryGems.textContent = summary.gems_collected ?? gemCount;
      summaryRooms.textContent = summary.rooms_visited ?? (summary.route ? summary.route.length : 1);
      summaryCli.textContent = summary.declared_cli || "browser-test-cli";

      // 结算弹窗展示 Token 消耗明细与预估 API 费用（空值保护）
      const summaryUsage = summary.token_usage || currentTokenUsage || null;
      const summaryMaxTokens = summary.max_tokens ?? runData.max_tokens ?? null;
      if (summaryUsage) {
        currentTokenUsage = summaryUsage;
        updateTokenHud();
      }
      const hasSummaryTokenData = Boolean(summaryUsage || summaryMaxTokens);
      if (summaryTokensStat && summaryTokens) {
        if (hasSummaryTokenData) {
          summaryTokensStat.hidden = false;
          const totalTok = Number(summaryUsage?.total_tokens) || 0;
          summaryTokens.textContent = summaryMaxTokens
            ? `${formatCompactTokens(totalTok)} / ${formatCompactTokens(summaryMaxTokens)}`
            : formatCompactTokens(totalTok);
          if (summaryUsage) {
            const inTok = formatCompactTokens(summaryUsage.input_tokens || 0);
            const cacheTok = formatCompactTokens((summaryUsage.cached_input_tokens || 0) + (summaryUsage.cache_write_tokens || 0));
            const outTok = formatCompactTokens(summaryUsage.output_tokens || 0);
            const reasonPart = summaryUsage.reasoning_tokens ? ` · reason ${formatCompactTokens(summaryUsage.reasoning_tokens)}` : "";
            const breakdownText = `in ${inTok} · cache ${cacheTok} · out ${outTok}${reasonPart}`;
            summaryTokens.title = breakdownText;
            if (summaryTokensBreakdown) summaryTokensBreakdown.textContent = breakdownText;
          } else if (summaryTokensBreakdown) {
            summaryTokensBreakdown.textContent = "";
          }
        } else {
          summaryTokensStat.hidden = true;
        }
      }
      if (summaryCostStat && summaryCost) {
        if (hasSummaryTokenData) {
          summaryCostStat.hidden = false;
          const costStr = formatCostUsd(summaryUsage?.estimated_cost_usd);
          summaryCost.textContent = costStr || translateText("pricing_source_unavailable", "暂无定价", "Unavailable");
          if (summaryCostSource) {
            summaryCostSource.textContent = summaryUsage?.pricing_source
              ? formatPricingSourceLabel(summaryUsage.pricing_source)
              : "";
          }
        } else {
          summaryCostStat.hidden = true;
        }
      }

      console.log("[Spectator] Showing summary modal with outcome:", outcomeKey, translatedOutcome);
      summaryOverlay.removeAttribute("hidden");
      summaryOverlay.hidden = false;
      summaryOverlay.style.display = "flex";
      const summaryBarBtn = document.getElementById("playback-summary-btn");
      if (summaryBarBtn) {
        summaryBarBtn.removeAttribute("hidden");
        summaryBarBtn.hidden = false;
        summaryBarBtn.style.display = "inline-flex";
      }
      if (window.i18n?.applyI18n) {
        window.i18n.applyI18n();
      } else if (window.MazeBenchI18n?.applyI18n) {
        window.MazeBenchI18n.applyI18n();
      }
    }

    function dismissSummaryModal() {
      summaryOverlay.hidden = true;
      summaryOverlay.style.display = "none";
      isLiveMode = false;
      isPaused = true;
      updateScrubberUI();
    }

    const summaryDismissBtn = document.getElementById("summary-dismiss-btn");
    if (summaryDismissBtn) {
      summaryDismissBtn.addEventListener("click", dismissSummaryModal);
    }
    const summaryCloseBtn = document.getElementById("summary-close-btn");
    if (summaryCloseBtn) {
      summaryCloseBtn.addEventListener("click", dismissSummaryModal);
    }
    const summaryBarBtn = document.getElementById("playback-summary-btn");
    if (summaryBarBtn) {
      summaryBarBtn.addEventListener("click", () => {
        summaryOverlay.removeAttribute("hidden");
        summaryOverlay.hidden = false;
        summaryOverlay.style.display = "flex";
        if (window.i18n?.applyI18n) {
          window.i18n.applyI18n();
        } else if (window.MazeBenchI18n?.applyI18n) {
          window.MazeBenchI18n.applyI18n();
        }
      });
    }

    document.addEventListener("languagechange", () => {
      updateScrubberUI();
      updateTokenHud();
      if (currentSummaryData) {
        const rawOutcome = (currentSummaryData.outcome || currentSummaryData.status || "ENDED").toLowerCase();
        const outcomeKey = `outcome_${rawOutcome}`;
        const translatedOutcome = window.i18n?.t ? window.i18n.t(outcomeKey, rawOutcome.toUpperCase()) : (window.MazeBenchI18n?.t ? window.MazeBenchI18n.t(outcomeKey, rawOutcome.toUpperCase()) : rawOutcome.toUpperCase());
        summaryOutcomeBadge.textContent = translatedOutcome;
        summaryOutcome.textContent = translatedOutcome;
        const summaryUsage = currentSummaryData.token_usage || currentTokenUsage || null;
        if (summaryCostSource && summaryUsage?.pricing_source) {
          summaryCostSource.textContent = formatPricingSourceLabel(summaryUsage.pricing_source);
        }
      }
    });
    if (summaryOverlay) {
      summaryOverlay.addEventListener("click", (e) => {
        if (e.target === summaryOverlay) {
          dismissSummaryModal();
        }
      });
    }

    if (summaryReplayBtn) {
      summaryReplayBtn.addEventListener("click", () => {
        summaryOverlay.hidden = true;
        summaryOverlay.style.display = "none";
        isLiveMode = false;
        isPaused = true;
        stopAutoPlay();
        seekToStep(0);
      });
    }

    // 拦截 summary.json 下载，走带鉴权的内存数据或 viewerFetch 生成 Blob 下载
    const summaryJsonLink = document.getElementById("summary-json-link");
    if (summaryJsonLink) {
      summaryJsonLink.addEventListener("click", async (e) => {
        e.preventDefault();
        try {
          let payload = currentSummaryData;
          if (!payload) {
            const res = await viewerFetch(`/api/external-play/runs/${encodeURIComponent(runId)}/summary`);
            if (!res.ok) {
              throw new Error(`HTTP ${res.status}`);
            }
            payload = await res.json();
            currentSummaryData = payload;
          }
          const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
          const blobUrl = URL.createObjectURL(blob);
          const tempLink = document.createElement("a");
          tempLink.href = blobUrl;
          tempLink.download = "summary.json";
          if (tempLink.style) tempLink.style.display = "none";
          if (document.body && typeof document.body.appendChild === "function") {
            document.body.appendChild(tempLink);
          }
          tempLink.click();
          if (typeof tempLink.remove === "function") {
            tempLink.remove();
          }
          setTimeout(() => {
            try {
              URL.revokeObjectURL(blobUrl);
            } catch (_err) {}
          }, 0);
        } catch (err) {
          const isZh = Boolean(window.i18n?.isZh ? window.i18n.isZh() : window.MazeBenchI18n?.isZh?.());
          const msg = (isZh ? "下载 summary.json 失败: " : "Failed to download summary.json: ") + (err?.message || String(err));
          if (typeof alert === "function") {
            alert(msg);
          } else {
            console.warn(msg);
          }
        }
      });
    }

    // Resume Requests Management
    const resumeOverlay = document.getElementById("spectator-resume-overlay");
    const resumeBtn = document.getElementById("spectator-resume-btn");
    const resumeBtnText = document.getElementById("spectator-resume-btn-text");
    const resumeCloseBtn = document.getElementById("resume-modal-close-btn");

    if (resumeOverlay && resumeBtn) {
      initResumeRequestsManager({
        containerId: "spectator-resume-list",
        countId: null,
        targetRunId: runId,
        onCountChange: (count) => {
          if (count > 0) {
            resumeBtn.hidden = false;
            if (resumeBtnText) resumeBtnText.textContent = `恢复申请 (${count})`;
          } else {
            resumeBtn.hidden = true;
          }
        }
      });

      resumeBtn.addEventListener("click", () => {
        resumeOverlay.hidden = false;
        resumeOverlay.style.display = "flex";
      });

      if (resumeCloseBtn) {
        resumeCloseBtn.addEventListener("click", () => {
          resumeOverlay.hidden = true;
          resumeOverlay.style.display = "none";
        });
      }

      if (window.location.hash === "#resume") {
        resumeOverlay.hidden = false;
        resumeOverlay.style.display = "flex";
      }
    }

    // 本机托管 Pi Runner 状态轮询与停机控制（仅当页面存在对应节点时激活，兼容最小 DOM VM 测试）
    async function refreshSpectatorPiRunner() {
      if (!piRunnerElem) return;
      try {
        const res = await fetch(`/api/external-play/pi/runners?run_id=${encodeURIComponent(runId)}`, { cache: "no-store" });
        if (res.status === 404 || res.status === 503) {
          if (piRunnerPollTimer) {
            clearInterval(piRunnerPollTimer);
            piRunnerPollTimer = null;
          }
          return;
        }
        if (!res.ok) return;
        const data = await res.json();
        const runners = Array.isArray(data?.runners) ? data.runners : [];
        const runner = runners.find((r) => isActivePiRunnerStatus(r.status)) || runners[0] || null;
        activePiRunner = runner;
        if (!runner) {
          piRunnerElem.hidden = true;
          if (piStopBtn) piStopBtn.hidden = true;
          // 终态且无关联 Pi runner 时停止轮询，避免残留定时请求
          if (isEnded && piRunnerPollTimer) {
            clearInterval(piRunnerPollTimer);
            piRunnerPollTimer = null;
          }
          return;
        }
        piRunnerElem.hidden = false;
        if (piStatusTextElem) {
          piStatusTextElem.textContent = `🤖 Pi: ${runner.status || "unknown"}`;
        }
        piRunnerElem.title = [runner.model, runner.thinking ? `thinking=${runner.thinking}` : "", runner.error || ""]
          .filter(Boolean)
          .join(" · ");
        if (piStopBtn) {
          piStopBtn.hidden = !isActivePiRunnerStatus(runner.status);
        }
        if (isEnded && !isActivePiRunnerStatus(runner.status) && piRunnerPollTimer) {
          clearInterval(piRunnerPollTimer);
          piRunnerPollTimer = null;
        }
      } catch (_err) {}
    }

    if (piStopBtn) {
      piStopBtn.addEventListener("click", async () => {
        if (!activePiRunner?.runner_id) return;
        piStopBtn.disabled = true;
        try {
          await stopManagedPiRunner(activePiRunner.runner_id);
          await refreshSpectatorPiRunner();
        } catch (err) {
          const msg = (getUiLangIsZh() ? "停止 Pi 失败: " : "Failed to stop Pi: ") + (err?.message || String(err));
          if (typeof alert === "function") alert(msg);
          else console.warn(msg);
        } finally {
          piStopBtn.disabled = false;
        }
      });
    }

    if (piRunnerElem) {
      void refreshSpectatorPiRunner();
      piRunnerPollTimer = setInterval(refreshSpectatorPiRunner, 3000);
    }

    // Kickoff initial catch-up and SSE connection
    await loadSnapshotAndCatchUp();
  }

  // Initialization
  async function startup() {
    initLandingPage();
    initGroupPage();
    await initSpectatorPage();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", startup);
  } else {
    startup();
  }
})();
