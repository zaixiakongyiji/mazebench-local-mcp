// MazeBench Pi 隔离与 Token 硬截断扩展（复制到临时隔离 agent-dir/extensions-private 后加载，必须零外部依赖）。

const SAFETY_MARGIN_TOKENS = 64;
const MIN_SAFE_OUTPUT_TOKENS = 16;
const MIN_COMPACT_REMAINING_TOKENS = 256;
const ALLOWED_TOOL_PREFIX = "mcp__mazebench__";
const SESSION_BIND_TOOLS = new Set(["mcp__mazebench__start", "mcp__mazebench__resume"]);

function toNonNegInt(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.floor(num);
}

export function extractUsageTotalTokens(usage) {
  if (!usage || typeof usage !== "object") return 0;
  const rawTotal = toNonNegInt(usage.totalTokens ?? usage.total_tokens);
  if (rawTotal > 0) return rawTotal;
  return (
    toNonNegInt(usage.input ?? usage.input_tokens) +
    toNonNegInt(usage.output ?? usage.output_tokens) +
    toNonNegInt(usage.cacheRead ?? usage.cached_input_tokens) +
    toNonNegInt(usage.cacheWrite ?? usage.cache_write_tokens)
  );
}

export function extractUsageInputTokens(usage) {
  if (!usage || typeof usage !== "object") return 0;
  return (
    toNonNegInt(usage.input ?? usage.input_tokens) +
    toNonNegInt(usage.cacheRead ?? usage.cached_input_tokens) +
    toNonNegInt(usage.cacheWrite ?? usage.cache_write_tokens)
  );
}

function estimateChars(value, depth = 0) {
  if (value == null || depth > 8) return 0;
  if (typeof value === "string") return value.length;
  if (typeof value === "number" || typeof value === "boolean") return String(value).length;
  if (Array.isArray(value)) {
    let total = 0;
    for (const item of value) total += estimateChars(item, depth + 1);
    return total;
  }
  if (typeof value === "object") {
    let total = 0;
    for (const [key, val] of Object.entries(value)) {
      // 跳过冗余大型 tool schema 定义，避免 Turn 1 误估过高导致尚未认领就被预检截断
      if (depth === 0 && (key === "tools" || key === "tool_declarations")) continue;
      total += estimateChars(val, depth + 1);
    }
    return total;
  }
  return 0;
}

export function estimateNextInputTokens(payload, ctx, lastInputTokens = 0) {
  const ctxTokens = toNonNegInt(ctx?.getContextUsage?.()?.tokens);
  if (ctxTokens > 0) {
    return Math.max(ctxTokens, toNonNegInt(lastInputTokens));
  }
  const payloadChars = estimateChars(payload);
  const payloadEstimate = payloadChars > 0 ? Math.ceil(payloadChars / 4) : 0;
  return Math.max(toNonNegInt(lastInputTokens), payloadEstimate);
}

export function extractThinkingBudgetTokens(payload) {
  if (!payload || typeof payload !== "object") return 0;
  const candidates = [
    payload?.thinking?.budget_tokens,
    payload?.generation_config?.thinking_config?.thinking_budget,
    payload?.generationConfig?.thinkingConfig?.thinkingBudget
  ];
  for (const val of candidates) {
    const parsed = toNonNegInt(val);
    if (parsed > 0) return parsed;
  }
  return 0;
}

/**
 * 覆盖 5 类 provider 请求体路径钳制最大输出 token 数：
 * 1. generation_config.max_output_tokens
 * 2. generationConfig.maxOutputTokens
 * 3. max_output_tokens
 * 4. max_tokens
 * 5. max_completion_tokens
 */
export function clampProviderPayload(payload, allowedOutput) {
  if (!payload || typeof payload !== "object" || !Number.isFinite(allowedOutput) || allowedOutput <= 0) {
    return payload;
  }
  const limit = Math.floor(allowedOutput);
  let cloned = payload;
  let mutated = false;

  const ensureClone = () => {
    if (!mutated) {
      cloned = { ...payload };
      mutated = true;
    }
  };

  if (payload.generation_config && typeof payload.generation_config === "object") {
    const current = payload.generation_config.max_output_tokens;
    const nextVal = typeof current === "number" && Number.isFinite(current) ? Math.min(current, limit) : limit;
    ensureClone();
    cloned.generation_config = { ...payload.generation_config, max_output_tokens: nextVal };
  }

  if (payload.generationConfig && typeof payload.generationConfig === "object") {
    const current = payload.generationConfig.maxOutputTokens;
    const nextVal = typeof current === "number" && Number.isFinite(current) ? Math.min(current, limit) : limit;
    ensureClone();
    cloned.generationConfig = { ...payload.generationConfig, maxOutputTokens: nextVal };
  }

  if (payload.config && typeof payload.config === "object" && typeof payload.config.maxOutputTokens === "number") {
    ensureClone();
    cloned.config = { ...payload.config, maxOutputTokens: Math.min(payload.config.maxOutputTokens, limit) };
  }

  for (const field of ["max_output_tokens", "max_tokens", "max_completion_tokens"]) {
    if (typeof payload[field] === "number" && Number.isFinite(payload[field])) {
      ensureClone();
      cloned[field] = Math.min(payload[field], limit);
    }
  }

  return cloned;
}

function parseToolResultJson(event) {
  const content = event?.content;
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

function assistantHasPendingBindToolCall(message) {
  if (!message || !Array.isArray(message.content)) return false;
  return message.content.some(
    (block) => block && block.type === "toolCall" && SESSION_BIND_TOOLS.has(block.name)
  );
}

function safeAbortAndShutdown(ctx) {
  try {
    ctx?.abort?.();
  } catch (_err) {}
  try {
    ctx?.shutdown?.();
  } catch (_err) {}
}

export function createGuardState(options = {}) {
  const envMax = toNonNegInt(options.maxTokens ?? process.env.MAZEBENCH_PI_MAX_TOKENS);
  const envUsed = toNonNegInt(options.initialTokensUsed ?? process.env.MAZEBENCH_PI_INITIAL_TOKENS_USED);
  const state = {
    maxTokens: envMax > 0 ? envMax : 0,
    usedTokens: envUsed,
    lastInputTokens: 0,
    sessionBound: Boolean(options.sessionBound),
    budgetExhausted: envMax > 0 && envUsed >= envMax,
    runEnded: false,
    exhaustedEntryAppended: false
  };
  return state;
}

export function registerGuardHandlers(pi, options = {}) {
  const state = createGuardState(options);

  const emitBudgetExhausted = (ctx, reason, details = {}, { deferAbort = false } = {}) => {
    state.budgetExhausted = true;
    if (!state.exhaustedEntryAppended) {
      state.exhaustedEntryAppended = true;
      try {
        pi.appendEntry?.("mazebench_budget_exhausted", {
          reason,
          max_tokens: state.maxTokens,
          tokens_used: state.usedTokens,
          ...details
        });
      } catch (_err) {}
    }
    if (!deferAbort) {
      safeAbortAndShutdown(ctx);
    }
  };

  // 1. 禁止后台缓存预热消耗额外 token
  pi.on("cache_warming_decision", () => ({ action: "stop" }));

  // 2. 余额不足或已耗尽时取消 compaction，防止压缩摘要超限
  pi.on("session_before_compact", (event, ctx) => {
    if (state.runEnded || state.budgetExhausted) {
      return { cancel: true };
    }
    if (state.maxTokens > 0) {
      const remaining = state.maxTokens - state.usedTokens;
      const tokensBefore = toNonNegInt(event?.preparation?.tokensBefore) || toNonNegInt(ctx?.getContextUsage?.()?.tokens);
      if (remaining <= MIN_COMPACT_REMAINING_TOKENS || (tokensBefore > 0 && remaining <= tokensBefore + MIN_COMPACT_REMAINING_TOKENS)) {
        return { cancel: true };
      }
    }
    return undefined;
  });

  // 3. 请求发出前余额预检 + 5 路径输出上限钳制（不靠 throw 截断）
  pi.on("before_provider_request", (event, ctx) => {
    if (state.runEnded) {
      safeAbortAndShutdown(ctx);
      return event?.payload;
    }
    if (state.maxTokens <= 0) {
      return undefined;
    }

    const payload = event?.payload;
    const remaining = state.maxTokens - state.usedTokens;
    const nextInput = estimateNextInputTokens(payload, ctx, state.lastInputTokens);
    const allowedOutput = Math.floor(remaining - nextInput - SAFETY_MARGIN_TOKENS);
    const thinkingBudget = extractThinkingBudgetTokens(payload);

    if (
      state.budgetExhausted ||
      remaining <= nextInput + SAFETY_MARGIN_TOKENS ||
      allowedOutput < MIN_SAFE_OUTPUT_TOKENS ||
      (thinkingBudget > 0 && allowedOutput <= thinkingBudget)
    ) {
      emitBudgetExhausted(ctx, "preflight_budget_insufficient", {
        remaining,
        next_input: nextInput,
        allowed_output: allowedOutput,
        thinking_budget: thinkingBudget
      });
      return payload;
    }

    return clampProviderPayload(payload, allowedOutput);
  });

  // 4. 实时累计每轮 assistant 全量 token
  pi.on("message_end", (event, ctx) => {
    const message = event?.message;
    if (!message || message.role !== "assistant" || !message.usage) return;

    const turnTotal = extractUsageTotalTokens(message.usage);
    const turnInput = extractUsageInputTokens(message.usage);
    if (turnInput > 0) {
      state.lastInputTokens = turnInput;
    }
    state.usedTokens += turnTotal;

    if (state.maxTokens > 0 && state.usedTokens >= state.maxTokens) {
      // Turn 1 尚未绑定且包含 start/resume 调用时，延迟 abort 至 start/resume 返回后，确保完成认领与 0 动作结案。
      const deferForInitialBind = !state.sessionBound && !state.runEnded && assistantHasPendingBindToolCall(message);
      emitBudgetExhausted(
        ctx,
        "token_limit_reached",
        { turn_tokens: turnTotal },
        { deferAbort: deferForInitialBind }
      );
    }
  });

  // 5. 累计 compaction 消耗的 token
  pi.on("session_compact", (event, ctx) => {
    const usage = event?.compactionEntry?.usage || event?.usage;
    if (!usage) return;
    const compactTotal = extractUsageTotalTokens(usage);
    state.usedTokens += compactTotal;
    if (state.maxTokens > 0 && state.usedTokens >= state.maxTokens) {
      emitBudgetExhausted(ctx, "compaction_token_limit_reached", { compaction_tokens: compactTotal });
    }
  });

  // 6. 同步服务端权威预算与结束状态
  pi.on("tool_result", (event, ctx) => {
    const toolName = String(event?.toolName || "");
    if (!toolName.startsWith(ALLOWED_TOOL_PREFIX)) return;
    const parsed = parseToolResultJson(event);
    if (!parsed || typeof parsed !== "object") return;

    if (SESSION_BIND_TOOLS.has(toolName) && !event?.isError) {
      if (parsed.run_id && parsed.status !== "pending_approval") {
        state.sessionBound = true;
      }
      if (!state.maxTokens && Number.isSafeInteger(parsed.max_tokens) && parsed.max_tokens > 0) {
        state.maxTokens = parsed.max_tokens;
      }
    }

    if (Number.isSafeInteger(parsed.tokens_used) && parsed.tokens_used >= 0) {
      state.usedTokens = Math.max(state.usedTokens, parsed.tokens_used);
    }

    if (parsed.ended === true) {
      state.runEnded = true;
      safeAbortAndShutdown(ctx);
      return;
    }

    if (state.maxTokens > 0 && state.usedTokens >= state.maxTokens) {
      emitBudgetExhausted(ctx, "server_budget_exhausted", {
        server_tokens_used: parsed.tokens_used ?? null
      });
    } else if (state.budgetExhausted && state.sessionBound) {
      // Turn 1 在 start/resume 前已达上限，绑定完成后立刻停机
      safeAbortAndShutdown(ctx);
    }
  });

  // 7. 严格工具白名单拦截 + 越界轮动作硬阻断
  pi.on("tool_call", (event, ctx) => {
    const toolName = String(event?.toolName || "");
    if (!toolName.startsWith(ALLOWED_TOOL_PREFIX)) {
      return {
        block: true,
        reason: `Tool '${toolName}' is forbidden in MazeBench isolated mode`,
        terminate: true
      };
    }

    if (state.runEnded) {
      safeAbortAndShutdown(ctx);
      return {
        block: true,
        reason: "MazeBench run has already ended",
        terminate: true
      };
    }

    if (state.budgetExhausted) {
      // 仅允许首次未认领的 start 或未附着的 resume 完成会话绑定；阻断全部游戏动作工具
      if (!state.sessionBound && SESSION_BIND_TOOLS.has(toolName)) {
        return undefined;
      }
      safeAbortAndShutdown(ctx);
      return {
        block: true,
        reason: "Token budget limit reached (token_limit)",
        terminate: true
      };
    }

    return undefined;
  });

  return state;
}

export default function mazePiGuardExtension(pi) {
  registerGuardHandlers(pi);
}
