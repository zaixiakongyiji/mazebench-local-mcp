(function () {
  "use strict";

  const I18N_DICT = {
    zh: {
      brand: "迷宫基准 (Maze Bench)",
      nav_build: "构建与游玩",
      nav_external: "外部 MCP 游玩",
      nav_agent: "历史记录",
      home_build_title: "构建与游玩",
      home_build_copy: "创建、编辑并游玩官方 Maze Bench 3D 环境或您的本地草稿。",
      home_external_title: "外部 MCP 游玩 (Local MCP)",
      home_external_copy: "连接 Codex、Claude Desktop 或本地 MCP 进行游玩，并在 3D 界面中实时观战（未验证模式）。",
      home_agent_title: "评测历史记录 (Run History)",
      home_agent_copy: "查看智能体在迷宫环境中的历史评测记录、探索热力图与诊断报告。",
      ext_badge_unverified: "外部游玩 / 未验证模式",
      ext_landing_title: "外部 MCP 游玩 (Local MCP)",
      ext_landing_subtitle: "通过标准输入输出 MCP（Codex、Claude Desktop 等）在本地控制权威的 MazeBench 游戏会话，并在三维场景中实时观战。",
      ext_active_session: "当前活跃会话：",
      ext_created_at: "创建时间：",
      ext_spectate_btn: "进入 3D 实时观战 →",
      ext_no_active_session: "当前暂无活跃会话。请先在下方手动创建，再通过 MCP 开始游玩。",
      ext_mcp_config_title: "MCP 配置指南",
      ext_mcp_config_desc: "将以下配置添加到您的 Codex 或 Claude Desktop 客户端中：",
      ext_badge_local: "外部 · 本地 MCP",
      ext_resume_requests_title: "恢复申请",
      ext_no_resume_requests: "暂无待审批恢复申请",
      create_session_title: "创建外部游玩会话",
      session_type_label: "会话模式",
      session_type_single: "单模型",
      session_type_concurrent: "多模型并发",
      session_type_competition: "同台竞技",
      model_slots_label: "模型席位数",
      limit_mode_label: "限制模式",
      limit_mode_actions: "步数限制",
      limit_mode_time: "时间限制",
      limit_mode_tokens: "Token 限制",
      duration_label: "时长限制（分钟）",
      win_threshold_label: "通关目标（收集宝石数）",
      max_actions_label: "步数上限",
      time_limit_label: "限定时间（秒）",
      time_limit_placeholder: "例如：120 (2分钟)",
      time_limit_hint: "单位为秒，超时后会话将自动判定为超时结束。",
      token_limit_label: "Token 上限",
      token_limit_placeholder: "例如：200000000 (200M)",
      token_limit_hint: "按全量 totalTokens 统计（含输入、缓存与输出/推理）。达到上限后会话将自动以 token_limit 结束。",
      pi_launcher_toggle: "使用本机 Pi 启动",
      pi_launcher_desc: "通过隔离的本机 Pi Runner 自动认领席位，实时统计 Token 与预估 API 费用。",
      pi_refresh_models: "刷新模型",
      pi_loading_models: "正在加载本机 Pi 模型列表...",
      pi_unavailable: "本机 Pi 不可用或未登录模型",
      pi_seat_label: "席位",
      pi_model_label: "模型 (provider/model_id)",
      pi_thinking_label: "思考等级",
      pi_display_name_label: "展示名称（可选）",
      pi_display_name_placeholder: "留空默认使用模型 ID",
      pi_price_override_toggle: "自定义单价 (USD / 1M tokens)",
      pi_price_input: "输入",
      pi_price_output: "输出",
      pi_price_cache_read: "缓存读",
      pi_price_cache_write: "缓存写",
      pi_runner_status_title: "本机 Pi Runner 状态",
      pi_stop_runner: "停止 Pi",
      pi_pricing_ref: "参考 API 单价",
      pi_pricing_unavailable: "无内置单价（可自定义覆盖）",
      pi_pricing_local_free: "本地免费模型",
      pricing_source_provider: "供应商实报",
      pricing_source_override: "自定义单价",
      pricing_source_catalog: "内置目录估算",
      pricing_source_local_free: "本地免费",
      pricing_source_unavailable: "暂无定价",
      model_name_label: "模型名称",
      model_name_placeholder: "例如：Gemini 2.5 Flash / Claude 3.7 Sonnet",
      harness_name_label: "评测框架",
      harness_name_placeholder: "例如：antigravity-mcp / stdio-mcp",
      create_btn: "创建并启动会话",
      create_btn_single: "创建并启动会话",
      create_btn_concurrent: "创建多模型并发组",
      create_btn_competition: "创建同台竞技赛",
      ext_history_title: "运行组历史记录",
      ext_delete_group_btn: "删除",
      ext_delete_group_confirm_title: "删除运行组历史",
      ext_delete_group_confirm_msg: "确定要删除该运行组及其所有历史记录吗？此操作不可撤销。",
      ext_delete_group_confirm_ok: "确认删除",
      ext_group_page_title: "外部评测运行组",
      ext_cancel_group_btn: "取消未完成的运行",
      ext_bootstrap_title: "模型接入引导提示词",
      ext_bootstrap_desc: "每个席位启动一个独立的模型客户端。各客户端首次调用 start 工具时会自动认领一个空闲运行场次。",
      ext_runs_title: "评测场次列表",
      ext_ranking_title: "同台竞技排行榜",
      actions: "行动数",
      gems: "宝石",
      room: "房间",
      rooms: "房间数",
      waiting_mcp: "等待 MCP 连接",
      connected: "实时连接已建立",
      disconnected: "连接断开",
      cancel_run: "终止会话",
      pause: "暂停",
      play: "播放",
      step: "步骤",
      live: "实时 (Live)",
      minimal_mode_btn: "✨ 极简模式",
      summary_btn: "📊 结算概览",
      summary_btn_title: "查看结算概览",
      live_btn: "🔴 实时",
      live_btn_title: "跳转至最新实时",
      play_btn_play: "▶️ 播放",
      play_btn_pause: "⏸️ 暂停",
      play_btn_title: "播放 / 暂停",
      step_prev_title: "上一步",
      step_next_title: "下一步",
      playback_step_label: "步数",
      feed_title: "AI 决策与指令流",
      empty_feed: "等待 MCP 控制器下达指令...",
      outcome_won: "胜利通关",
      outcome_action_limit: "达到步数上限",
      outcome_timed_out: "超时结束",
      outcome_token_limit: "达到 Token 上限",
      outcome_cancelled: "已取消",
      outcome_failed: "失败",
      summary_title: "游戏结算概览",
      summary_outcome: "最终状态",
      summary_duration: "持续时间",
      summary_total_actions: "总行动数",
      summary_gems_collected: "收集宝石数",
      summary_rooms_visited: "探索房间数",
      summary_declared_cli: "声明客户端",
      summary_tokens_used: "Token 消耗",
      summary_estimated_cost: "预估 API 费用",
      summary_home: "返回首页",
      summary_replay: "从头回放",
      summary_dismiss: "查看棋盘",
      summary_download: "下载结算数据 (JSON)",

      // Agent / History 页面词条
      agent_title: "历史记录",
      agent_new_run: "新建评测运行",
      agent_step_harness: "评测框架 (Harness)",
      agent_harness_note: "选择评测框架与模型环境进行自动化运行。",
      agent_run_through: "运行模式",
      agent_step_model: "模型选择",
      agent_step_reasoning: "思考与推理等级 (Reasoning Effort)",
      agent_step_target: "目标环境",
      agent_step_settings: "运行配置",
      agent_step_run: "启动评测",
      agent_launch_btn: "启动运行",
      agent_recent_runs: "评测运行历史 (RECENT RUNS)",
      runs_count_label: "条记录",
      agent_search_placeholder: "搜索运行记录（模型、框架、状态）...",
      agent_search_model_placeholder: "按厂商或模型名称搜索…",
      filter_company: "厂商 / 框架",
      filter_model: "模型",
      filter_status: "状态",
      filter_starred: "收藏",
      filter_sort: "排序方式",
      filter_show: "每页显示",
      all: "全部",
      sort_newest: "最新优先",
      sort_oldest: "最早优先",
      sort_actions: "最多行动数",
      sort_rooms: "最多探索房间",
      sort_gems: "最多收集宝石",
      pager_prev: "← 上一页",
      pager_next: "下一页 →",
      metric_moves: "行动数",
      metric_gems: "宝石数",
      metric_rooms: "探索房间",
      no_matching_runs: "没有匹配的运行记录。",
      no_runs_yet: "暂无运行记录。",
      leaderboard_title: "模型最佳记录荣誉榜 (Leaderboard)",
      leaderboard_desc: "统计有模型名称的运行记录，呈现各模型在探索房间与收集宝石上的巅峰战绩。",
      scope_standard: "🎯 标准 256 步 (≤256 Steps)",
      scope_all: "🌐 全部步数 (All Steps)",
      agg_best_per_model: "🤖 各模型最佳 (Best per Model)",
      agg_all_records: "📋 全部记录 (All Records)",
      rank_most_rooms: "🏛️ 探索最多房间 (Most Rooms)",
      rank_most_gems: "💎 收集最多宝石 (Most Gems)",
      leaderboard_empty: "暂无带模型名称的评测记录。创建场次时输入模型名称（如 Claude 3.7 Sonnet / Gemini 2.5 Flash），即可登上排行榜！",
      leaderboard_rank: "排名",
      leaderboard_model: "模型名称",
      leaderboard_score: "最高成绩",
      leaderboard_moves: "步数",
      leaderboard_view_run: "查看记录",
      rooms_unit: "房间",
      gems_unit: "宝石",
      moves_unit: "步",
      nav_leaderboard: "排行榜",
      master_benchmark_title: "Maze Bench 官方基准环境 v0.7",
      master_benchmark_desc: "权威基准测试世界。此处的修改将直接改变智能体评测所使用的地图。",
      master_benchmark_subtitle: "用于评测智能体的官方基准地图",
      btn_edit: "编辑",
      btn_play: "游玩",
      btn_flyover: "全景鸟瞰",
      levels_unit: "房间",
      my_worlds_title: "我的世界草稿",
      bring_world_title: "导入或复制世界",
      btn_duplicate_master: "复制官方基准环境",
      btn_import_json: "导入世界 JSON",

      // Leaderboard 页面深度汉化
      lb_rankings: "荣誉榜",
      lb_gems_title: "收集最多宝石",
      lb_rooms_title: "探索最多房间",
      lb_filters: "筛选",
      lb_filters_title: "视图与筛选",
      lb_filters_done: "完成",
      lb_budget_label: "Token 档位",
      lb_budget_100m: "100M",
      lb_budget_200m: "200M",
      lb_budget_all: "全部",
      lb_score_label: "计分维度",
      lb_agg_label: "聚合方式",
      lb_sort_label: "排序方式",
      lb_sort_score: "最高分",
      lb_sort_recent: "最新",
      lb_metric_gems: "宝石",
      lb_metric_rooms: "房间",
      lb_scope_standard: "≤256 步",
      lb_scope_time_under_60m: "≤60 分钟",
      lb_scope_time_over_60m: ">60 分钟",
      lb_scope_token_limited: "Token 限制",
      lb_scope_all: "全量汇总",
      lb_agg_best: "各模型最佳",
      lb_agg_all: "全部记录",
      lb_detail_title: "评测运行诊断大屏",
      lb_rooms_visited: "探索房间数",
      lb_gems_collected: "收集宝石数",
      lb_moves: "行动步数",
      lb_max_actions: "步数上限",
      lb_time_limit: "时间限制",
      lb_token_limit: "Token 限制",
      lb_tokens_used: "Token 总量",
      lb_estimated_cost: "预估 API 费用",
      lb_status: "运行状态",
      lb_open_run: "查看完整评测 →",
      lb_select_inspect: "在上方选择一项运行以查看详细诊断报告与探索热力图。",
      lb_empty_title: "暂无带模型名称的评测记录",
      lb_empty_desc: "创建场次或通过 MCP 运行评测时输入模型名称，即可登上荣誉榜！",
      lb_filter_empty_title: "当前筛选条件下暂无匹配记录",
      lb_filter_empty_desc: "可切换 Token 档位或选择「全部」查看所有评测记录。",
      lb_matching_runs_suffix: "条匹配记录",
      lb_category_exploration: "探索维度",
      lb_category_collection: "收集维度",
      lb_category_novelty: "过去 50 步滑动平均",
      lb_novelty_title: "棋盘状态新颖度",
      lb_category_trajectory: "行动轨迹",
      lb_heatmap_title: "行动轨迹热力图",
      lb_unique_cells_suffix: "个独立单元格",
      lb_step_prefix: "第",
      lb_step_suffix: "步",
      lb_bar_description: "按 MazeBench 完成度比例排名的横向柱状排行榜。"
    },
    en: {
      brand: "Maze Bench",
      nav_build: "Build and Play",
      nav_external: "External Play",
      nav_agent: "History",
      nav_leaderboard: "Leaderboard",
      master_benchmark_title: "Maze Bench Environment v0.7",
      master_benchmark_desc: "The master benchmark world. Edits here change the world agents are scored on.",
      master_benchmark_subtitle: "The world agents are benchmarked on",
      btn_edit: "Edit",
      btn_play: "Play",
      btn_flyover: "Flyover",
      levels_unit: "LEVELS",
      my_worlds_title: "My Worlds",
      bring_world_title: "Bring In A World",
      btn_duplicate_master: "Duplicate Maze Bench Environment",
      btn_import_json: "Import World JSON",
      home_build_title: "Build and Play",
      home_build_copy: "Create, edit, and play the official Maze Bench environment or your local drafts.",
      home_external_title: "External Play (Local MCP)",
      home_external_copy: "Connect Codex, Claude Desktop, or local MCP to play and watch live in 3D (Unverified).",
      home_agent_title: "Run History",
      home_agent_copy: "Inspect agent run history, trajectory heatmaps, and board diagnostics.",
      ext_badge_unverified: "EXTERNAL / UNVERIFIED",
      ext_landing_title: "External Play — Local MCP",
      ext_landing_subtitle: "Control the authoritative MazeBench game session locally via stdio MCP (Codex, Claude Desktop, etc.) and spectate the full 3D game in real time.",
      ext_active_session: "Active Session:",
      ext_created_at: "Created:",
      ext_spectate_btn: "Spectate in 3D →",
      ext_no_active_session: "No active session. Create one below to connect via MCP.",
      ext_mcp_config_title: "MCP Client Configuration",
      ext_mcp_config_desc: "Add this configuration to your Codex or Claude Desktop client:",
      ext_badge_local: "EXTERNAL · LOCAL MCP",
      ext_resume_requests_title: "Resume Requests",
      ext_no_resume_requests: "No pending resume requests.",
      create_session_title: "Create External Play Session",
      session_type_label: "Session Type",
      session_type_single: "Single",
      session_type_concurrent: "Concurrent",
      session_type_competition: "Competition",
      model_slots_label: "Model Slots",
      limit_mode_label: "Limit Mode",
      limit_mode_actions: "Action Limit",
      limit_mode_time: "Time Limit",
      limit_mode_tokens: "Token Limit",
      duration_label: "Duration Limit (minutes)",
      win_threshold_label: "Win Threshold (gems to collect)",
      max_actions_label: "Action Limit",
      time_limit_label: "Time Limit (seconds)",
      time_limit_placeholder: "e.g., 120 (2 min)",
      time_limit_hint: "In seconds. The session will finalize as timed_out once the deadline is reached.",
      token_limit_label: "Token Limit",
      token_limit_placeholder: "e.g., 200000000 (200M)",
      token_limit_hint: "Counted by totalTokens (input, cache, output/reasoning). Session finalizes as token_limit once exhausted.",
      pi_launcher_toggle: "Launch with local Pi",
      pi_launcher_desc: "Automatically claims seats with isolated local Pi runners, tracking live tokens and estimated API cost.",
      pi_refresh_models: "Refresh Models",
      pi_loading_models: "Loading local Pi models...",
      pi_unavailable: "Local Pi is unavailable or has no logged-in models",
      pi_seat_label: "Seat",
      pi_model_label: "Model (provider/model_id)",
      pi_thinking_label: "Thinking",
      pi_display_name_label: "Display Name (optional)",
      pi_display_name_placeholder: "Leave empty to use model ID",
      pi_price_override_toggle: "Custom Pricing (USD / 1M tokens)",
      pi_price_input: "Input",
      pi_price_output: "Output",
      pi_price_cache_read: "Cache Read",
      pi_price_cache_write: "Cache Write",
      pi_runner_status_title: "Local Pi Runners",
      pi_stop_runner: "Stop Pi",
      pi_pricing_ref: "API Ref Price",
      pi_pricing_unavailable: "No built-in pricing (override optional)",
      pi_pricing_local_free: "Local free model",
      pricing_source_provider: "Provider",
      pricing_source_override: "Override",
      pricing_source_catalog: "Catalog",
      pricing_source_local_free: "Local Free",
      pricing_source_unavailable: "Unavailable",
      model_name_label: "Model Name",
      model_name_placeholder: "e.g., Gemini 2.5 Flash / Claude 3.7 Sonnet",
      harness_name_label: "Harness Name",
      harness_name_placeholder: "e.g., antigravity-mcp / stdio-mcp",
      create_btn: "Create & Start Session",
      create_btn_single: "Create Armed Session",
      create_btn_concurrent: "Create Concurrent Group",
      create_btn_competition: "Create Competition",
      ext_history_title: "Run Group History",
      ext_delete_group_btn: "Delete",
      ext_delete_group_confirm_title: "Delete Run Group",
      ext_delete_group_confirm_msg: "Are you sure you want to delete this run group and its records? This cannot be undone.",
      ext_delete_group_confirm_ok: "Confirm Delete",
      ext_group_page_title: "External Run Group",
      ext_cancel_group_btn: "Cancel unfinished runs",
      ext_bootstrap_title: "Model bootstrap prompt",
      ext_bootstrap_desc: "Open one model client per slot. Each first start call claims exactly one available run.",
      ext_runs_title: "Runs",
      ext_ranking_title: "Competition ranking",
      actions: "Actions",
      gems: "Gems",
      room: "Room",
      rooms: "Rooms",
      waiting_mcp: "Waiting for MCP Client",
      connected: "Live Connected",
      disconnected: "Disconnected",
      cancel_run: "Cancel Run",
      pause: "Pause",
      play: "Play",
      step: "Step",
      live: "Live",
      minimal_mode_btn: "✨ Minimal Mode",
      summary_btn: "📊 Summary",
      summary_btn_title: "View Summary",
      live_btn: "🔴 Live",
      live_btn_title: "Jump to Live",
      play_btn_play: "▶️ Play",
      play_btn_pause: "⏸️ Pause",
      play_btn_title: "Play / Pause",
      step_prev_title: "Previous Step",
      step_next_title: "Next Step",
      playback_step_label: "Step",
      feed_title: "Agent Actions",
      empty_feed: "Waiting for actions from the MCP controller...",
      outcome_won: "Won",
      outcome_action_limit: "Action Limit",
      outcome_timed_out: "Timed Out",
      outcome_token_limit: "Token Limit",
      outcome_cancelled: "Cancelled",
      outcome_failed: "Failed",
      summary_title: "Game Summary",
      summary_outcome: "Outcome",
      summary_duration: "Duration",
      summary_total_actions: "Total Actions",
      summary_gems_collected: "Gems Collected",
      summary_rooms_visited: "Rooms Visited",
      summary_declared_cli: "Declared CLI",
      summary_tokens_used: "Token Usage",
      summary_estimated_cost: "Estimated API Cost",
      summary_home: "Back to Home",
      summary_replay: "Replay from Beginning",
      summary_dismiss: "View Board",
      summary_download: "Download summary.json",

      // Agent / History Page
      agent_title: "History",
      agent_new_run: "New run",
      agent_step_harness: "Harness",
      agent_harness_note: "Choose a harness. Prime supplies inference by default.",
      agent_run_through: "Run through",
      agent_step_model: "Model",
      agent_step_reasoning: "Reasoning Effort",
      agent_step_target: "Target",
      agent_step_settings: "Settings",
      agent_step_run: "Run",
      agent_launch_btn: "Launch Run",
      agent_recent_runs: "Recent Runs",
      runs_count_label: "runs",
      agent_search_placeholder: "Search runs by model, harness, status...",
      agent_search_model_placeholder: "Search by provider or model name…",
      filter_company: "Harness / Company",
      filter_model: "Model",
      filter_status: "Status",
      filter_starred: "Starred",
      filter_sort: "Sort",
      filter_show: "Show",
      all: "All",
      sort_newest: "Newest",
      sort_oldest: "Oldest",
      sort_actions: "Most Actions",
      sort_rooms: "Most Rooms",
      sort_gems: "Most Gems",
      pager_prev: "← Prev",
      pager_next: "Next →",
      metric_moves: "Moves",
      metric_gems: "Gems",
      metric_rooms: "Rooms",
      no_matching_runs: "No matching runs.",
      no_runs_yet: "No runs yet.",
      leaderboard_title: "Model Leaderboard & Best Records",
      leaderboard_desc: "Rankings for benchmark runs with declared model names in exploration and gem collection.",
      scope_standard: "🎯 Standard ≤256 Steps",
      scope_all: "🌐 All Steps",
      agg_best_per_model: "🤖 Best per Model",
      agg_all_records: "📋 All Records",
      rank_most_rooms: "🏛️ Most Rooms Explored",
      rank_most_gems: "💎 Most Gems Collected",
      leaderboard_empty: "No benchmark runs with a declared model name yet. Enter a model name when launching or creating a session to compete on the leaderboard!",
      leaderboard_rank: "Rank",
      leaderboard_model: "Model Name",
      leaderboard_score: "Score",
      leaderboard_moves: "Steps",
      leaderboard_view_run: "View Run",
      rooms_unit: "rooms",
      gems_unit: "gems",
      moves_unit: "moves",

      // Leaderboard page keys
      lb_rankings: "RANKINGS",
      lb_gems_title: "Gems collected",
      lb_rooms_title: "Rooms visited",
      lb_filters: "Filters",
      lb_filters_title: "View & filters",
      lb_filters_done: "Done",
      lb_budget_label: "Run budget",
      lb_budget_100m: "100M tok",
      lb_budget_200m: "200M tok",
      lb_budget_all: "All",
      lb_score_label: "Score",
      lb_agg_label: "Aggregation",
      lb_sort_label: "Sort by",
      lb_sort_score: "Best Score",
      lb_sort_recent: "Most Recent",
      lb_metric_gems: "Gems",
      lb_metric_rooms: "Rooms",
      lb_scope_standard: "≤256 Steps",
      lb_scope_time_under_60m: "≤60 Min",
      lb_scope_time_over_60m: ">60 Min",
      lb_scope_token_limited: "Token Budget",
      lb_scope_all: "All Records",
      lb_agg_best: "Best Model",
      lb_agg_all: "All Runs",
      lb_detail_title: "Run Detail",
      lb_select_inspect: "Select a run above to inspect its diagnostics and player visit heatmap.",
      lb_rooms_visited: "Rooms visited",
      lb_gems_collected: "Gems collected",
      lb_moves: "Moves",
      lb_max_actions: "Max actions",
      lb_time_limit: "Time limit",
      lb_token_limit: "Token Budget",
      lb_tokens_used: "Total tokens",
      lb_estimated_cost: "Est. API Cost",
      lb_status: "Status",
      lb_open_run: "Open agent run →",
      lb_empty_title: "No named agent runs yet",
      lb_empty_desc: "Specify a model name when launching runs or via MCP to appear on the leaderboard!",
      lb_filter_empty_title: "No runs match the current filters",
      lb_filter_empty_desc: "Try switching the token budget tier or selecting All to see every run.",
      lb_matching_runs_suffix: "matching runs",
      lb_category_exploration: "EXPLORATION",
      lb_category_collection: "COLLECTION",
      lb_category_novelty: "ROLLING AVERAGE OVER THE LAST 50 MOVES",
      lb_novelty_title: "Board-state novelty",
      lb_category_trajectory: "TRAJECTORY",
      lb_heatmap_title: "Player visit heatmap",
      lb_unique_cells_suffix: "unique cells",
      lb_step_prefix: "Step",
      lb_step_suffix: "",
      lb_bar_description: "A horizontal bar leaderboard ranked by the share of MazeBench completed."
    }
  };

  const STORAGE_KEY = "mazebench_locale";
  let currentLang = localStorage.getItem(STORAGE_KEY) || "zh";

  function getLang() {
    return currentLang;
  }

  function setLang(lang) {
    if (lang !== "zh" && lang !== "en") return;
    currentLang = lang;
    try {
      localStorage.setItem(STORAGE_KEY, lang);
    } catch (e) {}
    applyI18n();
    document.dispatchEvent(new CustomEvent("languagechange", { detail: { lang } }));
  }

  function toggleLang() {
    setLang(currentLang === "zh" ? "en" : "zh");
  }

  function t(key, fallback) {
    const dict = I18N_DICT[currentLang] || I18N_DICT.zh;
    if (dict && key in dict) {
      return dict[key];
    }
    const enDict = I18N_DICT.en;
    if (enDict && key in enDict) {
      return enDict[key];
    }
    return fallback !== undefined ? fallback : key;
  }

  function formatTemplate(key, params, fallback) {
    let str = t(key, fallback);
    if (!params) return str;
    for (const [k, v] of Object.entries(params)) {
      str = str.replace(new RegExp("{" + k + "}", "g"), String(v));
    }
    return str;
  }

  const DYNAMIC_REPLACEMENTS = [
    { selector: "body.page-build .page-head h1", zh: "构建与游玩", en: "Build and Play" },
    { selector: "body.page-build .page-head .page-sub", zh: "所有世界草稿均保存在本地仓库 games/ 目录下，除非您主动推送，否则绝不会发布到外部。", en: "Worlds live in this repo under games/ and never publish anywhere unless you push them." },
    { selector: "section[aria-label='Maze Bench Environment v0.7'] > h2", zh: "Maze Bench 官方基准环境 v0.7", en: "Maze Bench Environment v0.7" },
    { selector: "section[aria-label='Maze Bench Environment v0.7'] > p.muted", zh: "权威基准测试世界。此处的修改将直接改变智能体评测所使用的地图。", en: "The master benchmark world. Edits here change the world agents are scored on." },
    { selector: "section[aria-label='My worlds'] > h2", zh: "我的世界草稿", en: "My Worlds" },
    { selector: "section.build-import-panel > h2", zh: "导入或复制世界", en: "Bring In A World" },
    { selector: "#copy-master", zh: "复制官方基准环境", en: "Duplicate Maze Bench Environment" },
    { selector: "#import-world", zh: "导入世界 JSON", en: "Import World JSON" },
    { selector: ".world-card .card-title", zh: "Maze Bench 官方基准环境 v0.7", en: "Maze Bench Environment v0.7", matchText: "Maze Bench Environment v0.7" },
    { selector: ".world-card .card-by", zh: "用于评测智能体的官方基准地图", en: "The world agents are benchmarked on", matchText: "The world agents are benchmarked on" }
  ];

  function applyI18n() {
    document.querySelectorAll("[data-i18n]").forEach((el) => {
      const key = el.getAttribute("data-i18n");
      if (key) {
        el.textContent = t(key);
      }
    });

    document.querySelectorAll("[data-i18n-placeholder]").forEach((el) => {
      const key = el.getAttribute("data-i18n-placeholder");
      if (key) {
        el.setAttribute("placeholder", t(key));
      }
    });

    document.querySelectorAll("[data-i18n-title]").forEach((el) => {
      const key = el.getAttribute("data-i18n-title");
      if (key) {
        el.setAttribute("title", t(key));
      }
    });

    // 动态页面元素双语切换
    DYNAMIC_REPLACEMENTS.forEach(({ selector, zh, en, matchText }) => {
      document.querySelectorAll(selector).forEach((el) => {
        if (!matchText || el.textContent.trim() === matchText || el.textContent.trim() === zh) {
          el.textContent = currentLang === "zh" ? zh : en;
        }
      });
    });

    // 卡片动作按钮（Edit / Play / Flyover）
    document.querySelectorAll(".world-card .card-actions a.button").forEach((btn) => {
      const txt = btn.textContent.trim();
      if (currentLang === "zh") {
        if (txt === "Edit") btn.textContent = "编辑";
        else if (txt === "Play") btn.textContent = "游玩";
        else if (txt === "Flyover") btn.textContent = "全景鸟瞰";
      } else {
        if (txt === "编辑") btn.textContent = "Edit";
        else if (txt === "游玩") btn.textContent = "Play";
        else if (txt === "全景鸟瞰") btn.textContent = "Flyover";
      }
    });

    // 卡片统计信息 (256 levels -> 256 房间)
    document.querySelectorAll(".world-card .card-stats span").forEach((stat) => {
      const raw = stat.innerHTML;
      if (currentLang === "zh") {
        stat.innerHTML = raw.replace(/\blevels?\b/gi, "房间");
      } else {
        stat.innerHTML = raw.replace(/房间/g, "levels");
      }
    });

    // 徽标 (ENVIRONMENT -> 基准环境)
    document.querySelectorAll(".screen-badges .badge").forEach((badge) => {
      if (badge.textContent.trim() === "ENVIRONMENT" && currentLang === "zh") {
        badge.textContent = "基准环境";
      } else if (badge.textContent.trim() === "基准环境" && currentLang === "en") {
        badge.textContent = "ENVIRONMENT";
      }
    });

    document.querySelectorAll(".lang-toggle-btn").forEach((btn) => {
      btn.textContent = currentLang === "zh" ? "🌐 中文" : "🌐 English";
      btn.title = currentLang === "zh" ? "当前：中文（点击切换为 English）" : "Current: English (Click to switch to Chinese)";
    });
  }

  const i18nInstance = {
    getLang,
    getLanguage: getLang,
    setLang,
    toggleLang,
    t,
    formatTemplate,
    applyI18n,
    isZh: () => currentLang === "zh"
  };

  window.i18n = i18nInstance;
  window.MazeBenchI18n = i18nInstance;

  document.addEventListener("DOMContentLoaded", () => {
    applyI18n();

    document.querySelectorAll(".lang-toggle-btn").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        toggleLang();
      });
    });
  });
})();
