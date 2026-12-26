/**
 * 语言包分片（H-1 拆分自 en.ts）：common / nav / taskInbox / terms / onboarding / chat
 *
 * 纯数据模块：**禁止**在此 import i18next / react-i18next（测试直接读字典，避免循环依赖）。
 */
const enBase = {
  common: {
    loading: "Loading...",
    preview: "Preview",
    download: "Download",
    save: "Save",
    cancel: "Cancel",
    delete: "Delete",
    confirm: "Confirm",
    refresh: "Refresh",
    search: "Search",
    back: "Back",
    close: "Close",
    undo: "Undo",
    copy: "Copy",
    error: "An error occurred",
    audioContextNotSupported:
      "Audio playback is not supported in this environment",
    retry: "Retry",
    reset: "Reset",
    yes: "Yes",
    no: "No",
    noData: "No data",
    timeYesterday: "Yesterday",
    timeDaysAgo: "{{days}} days ago",
    success: "Success",
    failed: "Failed",
    enable: "Enable",
    disable: "Disable",
    enabled: "Enabled",
    disabled: "Disabled",
    import: "Import",
    export: "Export",
    name: "Name",
    description: "Description",
    version: "Version",
    author: "Author",
    source: "Source",
    category: "Category",
    all: "All",
    edit: "Edit",
    remove: "Remove",
    install: "Install",
    uninstall: "Uninstall",
    update: "Update",
    create: "Create",
    prevPage: "Prev",
    nextPage: "Next",
    totalItems: "{{count}} items",
    installing: "Installing...",
    homeSubtitle:
      "https://openliri.com · Quick access to frequently used features",
    backendService: "Backend Service",
    running: "Running",
    stopped: "Stopped",
    stop: "Stop",
    start: "Start",
    stopping: "Stopping...",
    starting: "Starting...",
    advancedSettings: "Advanced Settings",
    commonFunctions: "Common Functions",
    tip: "💡 Tip",
    tipText:
      "Click the theme toggle button at the bottom left to quickly switch themes",
    empty: "No data",
    vsPrevPeriod: "vs. previous period",
    estopBannerTitle: "⏸ System is globally paused",
    estopBannerReason: "Reason: {{reason}}",
    estopBannerDesc:
      "New messages and scheduled tasks are paused; in-progress tasks are unaffected.",
    estopBannerLift: "Lift Pause",
    connectionOffline: "Network is offline. Check your connection.",
    connectionLost: "Connection to the backend was lost. Retrying…",
    connectionRetry: "Retry now",
    connectionRetrying: "Retrying…",
    sleepTitle: "System Sleep Detected",
    sleepMessage:
      "The system slept for about {{lag}}, during which {{pending}} scheduled tasks did not run. Continue execution?",
    sleepContinue: "Continue",
    sleepSkip: "Skip",
    sleepSeconds: "{{n}} seconds",
    sleepMinutes: "{{n}} minutes",
    shortcuts: "Keyboard Shortcuts",
    pressEscToClose: "Press Esc to close",
    shortcutNewSession: "New session",
    shortcutQuickNote: "Quick note (write to knowledge base)",
    shortcutClearMessages: "Clear current messages",
    shortcutToggleDashboard: "Toggle dashboard",
    shortcutOpenSettings: "Open settings panel",
    shortcutFocusInput: "Focus input",
    shortcutShowShortcuts: "Show keyboard shortcuts",
    shortcutCancelFocus: "Unfocus / close dialog",
    shortcutStopGenerating: "Stop generating",
    loadingEllipsis: "Loading…",
    unknown: "Unknown",
    notSelected: "Not selected",
    selectModuleToStart: "Select a module to get started",
    currentWorkspace: "Current workspace: {{id}}",
    portSuffix: " · port {{port}}",
    initFailed: "Initialization failed",
    initializing: "Initializing...",
    currentLabel: "Current:",
    themeDark: "Dark mode",
    themeLight: "Light mode",
    statusLabel: "Status:",
    portInline: "Port: {{port}}",
    stopBackend: "Stop Backend",
    startBackend: "Start Backend",
    backendStartHint: "Note: Backend must be started before chatting",
    quickActions: "Quick Actions",
    openFullSettings: "Open Full Settings",
    errCatNetwork: "Network",
    errCatFilesystem: "Filesystem",
    errCatPermission: "Permission",
    errCatValidation: "Validation",
    errCatExecution: "Execution",
    errCatConfiguration: "Configuration",
    errCatApi: "API",
    errCatDatabase: "Database",
    errCatResource: "Resource",
    errCatData: "Data",
    errCatOperation: "Operation",
    errCatUnknown: "Unknown",
    clientErrorsTitle: "Frontend Errors",
    clientErrorsNone: "✅ No frontend errors",
    clientErrorsTitleCount: "Frontend Errors ({{count}})",
    clientErrorsRecent: "Latest {{count}}",
    channelStatusConnected: "Connected",
    channelStatusConnecting: "Connecting",
    channelStatusReconnecting: "Reconnect pending",
    channelStatusError: "Error",
    channelStatusDisconnected: "Disconnected",
    traceStatusOk: "Done",
    traceStatusInflight: "Processing",
    traceStatusFail: "Failed",
    traceStatusRejected: "Rejected",
    stageFrameCheck: "Frame check",
    stageDmAuth: "Auth",
    stageDedup: "Dedup",
    stageRateLimit: "Rate limit",
    stageSharedSession: "Shared session",
    stageSession: "Session",
    stageLlm: "LLM",
    stageOutbound: "Outbound",
    channelRealtimeMonitor: "Channel Realtime Monitor",
    channelStatusTab: "Channel status",
    channelTracesTab: "Message traces",
    tracesCount: "{{count}} traces",
    realtime: "Live",
    offline: "Offline",
    reconnectCount: "Reconnect×{{count}}",
    reconnecting: "Reconnecting…",
    forceReconnect: "Force reconnect",
    forceReconnectUnhealthy: "Probe still unhealthy after force reconnect",
    noTraces: "No message traces yet (waiting for inbound channel messages)",
    channelTraceRangeLive: "Live",
    channelTraceRange1h: "Last hour",
    channelTraceRange24h: "Last 24h",
    channelDeliveryTab: "Outbound deliveries",
    deliveryPersisted: "Persisted",
    deliveryTracesTab: "Delivery traces",
    deliveryDeadlettersTab: "Dead letters",
    deliveryRange7d: "Last 7d",
    deliveryStatusAll: "All",
    deliveryStatusSuccess: "Success",
    deliveryStatusFailed: "Failed",
    deliveryNoTraces: "No outbound deliveries yet",
    deliveryNoDeadLetters: "No dead letters",
    deliveryLoadMore: "Load more",
    deliveryAttempts: "{{count}} attempts",
    deliveryOwner: "Tenant",
    deliveryFallbacks: "Fallback steps",
    deliveryTarget: "Target",
    deliveryStatsTitle: "Channel stats",
    deliveryStatsTotal: "Total",
    deliveryStatsFailureRate: "Failure rate",
    deliveryStatsAvgMs: "Avg",
    deliveryStatsDeadLetters: "Dead letters",
    deliveryStatsLastFailure: "Last failure",
    deliveryStatsEmpty: "No outbound stats yet",
    deliveryReplay: "Replay",
    deliveryReplaying: "Replaying…",
    deliveryReplayedAt: "Replayed {{time}}",
    deliveryReplayNoPayload: "No payload snapshot",
    deliveryReplayAmbiguous: "May be delivered; replay blocked",
    deliveryReplayTenant: "Tenant instance unsupported",
    deliveryReplayAlready: "Replayed",
    emptyContent: "(empty)",
    stageFailed: "{{stage}} failed",
    channelMetricsTitle: "Channel Message Metrics",
    channelMetricsLoadFailed: "Failed to load channel metrics",
    channelMetricsLoading: "Loading channel metrics…",
    channelMetricsNoActivity: "No message activity yet",
    channelMetricsInbound: "Inbound",
    channelMetricsRejected: "Rejected/Skipped",
    channelMetricsSendOk: "Sent",
    channelMetricsSendFail: "Send failed",
    channelMetricsBroadcast: "Broadcast",
    channelMetricsRejectReasons: "Rejection reasons",
    channelMetricsByChannel: "Per-channel",
    channelMetricsColChannel: "Channel",
    channelMetricsColInbound: "Inbound",
    channelMetricsColRejected: "Rejected",
    channelMetricsColAvgMs: "Avg time",
    channelMetricsAvgMsValue: "{{ms}}ms ({{count}})",
    channelMetricsSendRate: "Outbound send success rate",
    channelMetricsSendRateItem: "{{platform}}: {{rate}}% ({{ok}}/{{total}})",
    capabilityTitle: "Capabilities",
    capabilityLoading: "Loading capabilities...",
    capabilityLoadFailed:
      "Failed to load capabilities (backend not ready or endpoint unreachable)",
    capabilitySelected: "({{count}} selected)",
    capabilitySearchPlaceholder: "Search capabilities...",
    capabilityNoMatch: "No matching capabilities",
    capabilityNone: "No capabilities available",
    cacheBenefitTitle: "⚡ Cache Benefit",
    cacheBenefitRead: "Cache Read",
    cacheBenefitCreation: "Cache Creation",
    cacheBenefitHitRate: "Cache Hit Rate",
    cacheBenefitRatio: "Read / Creation Ratio",
    workspaceSwitching: "Switching...",
    workspaceSelect: "Select workspace",
    workspaceTitle: "Workspaces",
    workspaceNew: "New Workspace",
    workspaceEdit: "Edit Workspace",
    workspaceEmpty:
      "No workspaces yet. Click + in the top-right to create one.",
    workspaceName: "Workspace name",
    workspaceNamePlaceholder: "e.g. My Project",
    workspacePath: "Folder path",
    workspacePathPlaceholder: "e.g. C:\\Projects\\myapp",
    workspacePathHint: "Must be an existing folder path",
    workspaceDeleteTitle: "Delete Workspace",
    workspaceDeleteConfirm: 'Delete "{{name}}"? This cannot be undone.',
    healthHealthy: "Healthy",
    healthDegraded: "Degraded",
    healthUnhealthy: "Unhealthy",
    healthWarning: "Warning",
    healthCritical: "Critical",
    systemHealthTitle: "System Health",
    memoryLabel: "Memory",
    diskLabel: "Disk",
    channelsLabel: "Channels:",
    stateMachineTitle: "App State (State Machines)",
    stateMachineEmpty:
      "No state machines registered (/v1/state/all returned empty)",
    stateMachineReason: "({{reason}})",
    providerRankTitle: "Provider Usage Ranking",
    modelRankTitle: "Model Usage Ranking",
    timesCount: "{{count}} times",
    metricsChartSystem: "System",
    metricsChartApp: "App",
    toastClickToClose: "Click to dismiss",
    toastCollapseDetail: "Hide details",
    toastViewDetail: "View details",
    pricingLoadFailed: "Failed to load pricing",
    pricingSaveFailed: "Failed to save",
    pricingDeleteConfirm: 'Delete custom pricing for "{{modelId}}"?',
    pricingDeleteFailed: "Failed to delete",
    pricingRecords: "{{count}} model pricing records",
    pricingCustomCount: "({{count}} custom)",
    pricingAdd: "+ Add Pricing",
    pricingModelId: "Model ID *",
    pricingModelIdPlaceholder: "e.g. gpt-4o",
    pricingDisplayName: "Display name",
    pricingInputCost: "Input $/1M *",
    pricingOutputCost: "Output $/1M *",
    pricingCacheReadCost: "Cache read $/1M",
    pricingCacheWriteCost: "Cache write $/1M",
    pricingMultiplier: "Cost multiplier",
    pricingSave: "Save pricing",
    pricingEmpty: 'No custom pricing yet. Click "Add Pricing" to add one.',
    pricingColModelId: "Model ID",
    pricingColInput: "Input $/1M",
    pricingColOutput: "Output $/1M",
    pricingColCacheRead: "Cache read $/1M",
    pricingColCacheWrite: "Cache write $/1M",
    pricingColMultiplier: "Multiplier",
    pricingColCustom: "Custom",
    pricingColActions: "Actions",
    custom: "Custom",
    default: "Default",
    vsYesterday: "vs yesterday",
    searchPlaceholder: "Search...",
    showAll: "Show all ▼",
    collapseArrow: "Collapse ▲",
    charsTotal: "… ({{count}} characters total)",
  },
  nav: {
    home: "Home",
    chat: "Chat",
    projects: "Projects",
    calendar: "Calendar",
    agent: "Agents",
    agentTasks: "Agent Tasks",
    agentManagement: "Agent Management",
    tasks: "Tasks",
    cron: "Cron",
    /** §4.3-11: account menu (sidebar bottom avatar entry) */
    account: "Account",
    accountLocalUser: "Local User",
    accountMemory: "Memory",
    accountUsage: "Usage",
    accountCron: "Scheduled Tasks",
    accountSettings: "Settings",
    accountProfile: "Account Info",
    dashboard: "Dashboard",
    files: "Files",
    // #26: align with the page heading (`backgroundStatus.title`) — this page observes
    // Dream/Buddy runs, it is not a to-do list.
    backgroundStatus: "Runtime Status",
    settings: "Settings",
    office: "Office",
    media: "Media",
    knowledge: "Knowledge",
    browser: "Browser",
  },
  // 2026-12-06: standalone browser window (desktop only; see .trae/specs/tauri-browser-panel.md)
  browser: {
    title: "Browser",
    unsupported: "Desktop only: open this page in the Liri desktop app.",
    address: "Address",
    addressPlaceholder: "Enter a URL, e.g. example.com",
    invalidUrl: "Invalid address: only http/https is supported",
    open: "Open",
    opened: "Browser window opened",
    back: "Back",
    forward: "Forward",
    reload: "Reload",
    read: "Read page",
    readSuccess: "Page content read ({{chars}} chars)",
    copy: "Copy text",
    copySuccess: "Copied",
    insert: "Insert into chat",
    insertSuccess: "Inserted into the chat input (not sent)",
    insertPending:
      "Chat input is not mounted yet; the text will be inserted once you enter chat",
    external: "Open in system browser",
    close: "Close window",
    closed: "Browser window closed",
    syncAddress: "Sync current address",
    untitled: "(untitled)",
    pageMeta: "{{chars}} chars",
    truncated: "truncated (max {{max}})",
    empty:
      "Click “Read page” to capture the current page content (works for logged-in pages).",
  },
  taskInbox: {
    title: "Tasks",
    groupActive: "Active",
    groupPending: "To Do",
    groupBlocked: "Blocked",
    groupDone: "Done",
    allProjects: "All projects",
    searchPlaceholder: "Search title / tags",
    loading: "Loading…",
    loadFailed: "Failed to load tasks",
    retry: "Retry",
    empty: "No tasks match the current filters",
    openProject: "Open project",
    startedAt: "Started {{date}}",
    createdAt: "Created {{date}}",
    markComplete: "Mark complete",
    retryTask: "Reactivate",
    cancelTask: "Cancel task",
    openSession: "Open linked session",
    statusPlanning: "Planning",
    statusPending: "Pending",
    statusActive: "Active",
    statusPaused: "Paused",
    statusReview: "In review",
    statusCompleted: "Completed",
    statusArchived: "Archived",
    statusFailed: "Failed",
    statusCancelled: "Cancelled",
    sortLabel: "Sort",
    sortPriority: "Priority",
    sortCreatedAt: "Created",
    sortStatus: "Status",
    sortProgress: "Progress",
  },
  // U1: plain vs technical term glossary (版本划分方案 §9; Base uses plain, Pro uses tech)
  terms: {
    plain: {
      chat: "Chat",
      draw: "Draw",
      library: "Library",
      brain: "Change Brain",
      goal: "Goal Assistant",
      spend: "This Month",
      reminder: "Reminders",
      provider: "Service Provider",
      memory: "Things I Remembered",
      persona: "Personality",
      key: "Key",
      automation: "Automation",
      files: "My Files",
      mic: "Microphone / Voice",
      me: "My Info",
    },
    tech: {
      chat: "Chat",
      draw: "Media Library / Image Generation",
      library: "Knowledge Base",
      brain: "Model Configuration",
      goal: "PDCA / Goal Loop",
      spend: "Cost / Token Usage",
      reminder: "Scheduled Tasks / Cron",
      provider: "Provider / Vendor",
      memory: "Memory",
      persona: "Persona / Soul",
      key: "API Key / Credentials",
      automation: "Scheduling / Orchestration",
      files: "File Browser",
    },
  },
  // U2: First-run wizard (Base 3 steps, plain language, no "API Key/Provider" wording)
  onboarding: {
    title: "Welcome to Liri",
    subtitle: "Three steps to get your AI assistant started",
    stepProvider: "Pick a Provider",
    stepKey: "Paste Key",
    stepDone: "Chat",
    chooseProvider: "Pick a provider for your AI",
    recommended: "Recommended",
    noProvider:
      "No providers available yet. You can add one later in Settings → Change Brain",
    openWebsite: "Get a key from the website",
    pasteKey: "Paste your key here",
    pasteKeyPlaceholder: "Paste your key",
    verifyKey: "Verify Key",
    verifying: "Verifying…",
    keyValid: "Key is valid, connected!",
    keyInvalid:
      "Key is invalid or the provider is unreachable. Please try again",
    importModel: "Preparing models…",
    allSet: "All Set",
    allSetDesc: "Your AI assistant is ready to chat",
    startChat: "Start Chatting",
    advancedSetup: "Advanced Settings",
    changeProvider: "Choose a different provider",
    skip: "Later",
    localNote:
      "Local providers (e.g. Ollama) need no key and can be verified directly",
    welcomeText:
      "Welcome to Liri, your AI assistant. Let's do a bit of setup first, then you can start chatting right away.",
    startPrep: "Start Setup",
    prepTitle: "Setup",
    dataDirLabel: "Where my data is stored",
    dataDirPlaceholder: "C:\\Users\\<username>\\.pyapp",
    dataDirHint: "Your conversations, materials and settings are saved here",
    httpPortLabel: "Network Port",
    httpPortHint: "Usually the default is fine",
    preparing: "Preparing...",
    startUsing: "Start Using",
  },
  chat: {
    emptyChoices: "The AI service returned an empty choices list",
    // 2026-10-23 (Option B): session insights (GUI entry for `insights report`; merged from `brief`)
    insights: "Session insights",
    insightsTitle: "Session insights",
    insightsLoading: "Extracting insights…",
    insightsEmpty: "Nothing to extract from this session yet",
    insightsFailed: "Failed to extract insights",
    insightsHint:
      "Generated by the backend `insights` command: stats, summary, decisions",
    insightsNoMessages: "This session has no messages yet.",
    insightsStats:
      "{{total}} messages · user {{user}} / assistant {{assistant}} / tool {{tool}} / system {{system}}",
    insightsSpan: "Span: {{range}} ({{minutes}} min)",
    insightsSummary: "Summary",
    insightsKeyFacts: "Key facts",
    insightsDecisions: "Decisions",
    insightsPending: "Open questions",
    insightsFiles: "Files touched",
    insightsSuggestions: "Suggestions",
    replyPrefsTitle: "Reply settings",
    effortLabel: "Detail",
    effortAuto: "Auto",
    effortLow: "Brief",
    effortMedium: "Standard",
    effortHigh: "Detailed",
    effortHint:
      "Controls how much the reply expands; saved on this session, applied from the next turn",
    effortNeedsSession: "Select a session first to set its detail level",
    effortUpdateFailed: "Failed to update detail level",
    fastModeLabel: "Fast mode",
    fastModeOn: "On",
    fastModeOff: "Off",
    fastModeHint:
      "When on, requests without an explicit model use the low-cost `quick` task model",
    fastModeUpdateFailed: "Failed to toggle fast mode",
    sessionListFailed:
      "Failed to load sessions: neither HTTP nor Tauri is available",
    searchMessagesFailed: "Failed to search messages",
    searchPartialResults:
      "Partial results: the search timed out or some index shards were unavailable; showing collected hits.",
    createSessionUnavailable:
      "Unable to create session: the backend service is unavailable",
    branchCreateFailed: "Failed to create branch",
    batchDeleteSessionsFailed: "Failed to batch delete sessions",
    switchSessionFailed: "Failed to switch session: {{message}}",
    renameSessionFailed: "Failed to rename session: {{message}}",
    flushPendingSavesTimeout: "flushPendingSaves timed out",
    newSession: "New Session",
    newSessionTitle: "New Session {{n}}",
    temporaryToggle: "Temporary chat",
    temporaryHint:
      "Toggling either way starts a new session. Temporary chats stay out of history, memory and search",
    // UI 期 UI-3（2026-09-23）：开启态行内只显示精简徽标，全文走 title
    // 2026-12-12：原文 "Temporary · not saved" 与实际不符 —— 临时会话照常落盘
    // （退出临时模式 / 超 TTL 才回收），只是不进历史列表；与中文「临时 · 不入历史」对齐
    temporaryBadge: "Temporary · not in history",
    // UI 期 UI-2（2026-09-23）：PDCA 编排入口徽标
    pdcaBadge: "PDCA",
    pdcaBadgeHint: "Expand / collapse the PDCA orchestration panel",
    pdcaViewResult: "View result",
    pdcaViewResultHint:
      "This orchestration round has ended — expand to view results and events",
    pdcaIdle: "PDCA orchestration in progress",
    // 2026-12-02: research orchestration is cancellable (separate from the chat stream)
    researchRunning: "Research task in progress",
    stopResearch: "Stop research",
    stopResearchHint:
      "Abort this research orchestration (generated candidates will be discarded)",
    researchStopping: "Stopping…",
    researchStopNoop: "No research task is currently running",
    researchStopFailed:
      "Failed to stop the research task (backend not responding)",
    // "Advance with orchestration" entry (shown when unfinished todos exist and no PDCA is running)
    pdcaSuggest: "Many tasks? Advance with orchestration",
    pdcaSuggestHint:
      "Start PDCA stepwise orchestration for the {{count}} unfinished task(s)",
    pdcaStartFailed: "Failed to start orchestration (backend not responding)",
    // 2026-11-21 (P2-1): turn ended but todo still has unfinished items
    todoUnfinished: "Unfinished progress: {{count}} item(s) still open",
    todoFinalize: "Ask assistant to wrap up",
    todoFinalizeHint:
      "Sends a wrap-up instruction: mark finished items completed and explain unfinished ones (no fake states)",
    todoFinalizeNudge:
      "Please wrap up the current task list: mark finished items as completed via todo_write; for unfinished items, explain why (do not mark them completed).",
    inputPlaceholder: "Type a message...",
    send: "Send",
    sessionHistory: "History",
    thinking: "Thinking...",
    toolCall: "Tool Call",
    assistant: "Assistant",
    user: "User",
    system: "System",
    // 2026-09-27（P0-4）：与 zh 同步补 `tool` 键（导出/角色标题用）
    tool: "Tool",
    toolResult: "Tool Result",
    parameters: "Parameters",
    result: "Result",
    resultImages: "Result Images",
    imageOffloadNotice:
      "Image context limit: omitted {{count}} older image(s) ({{attached}} attached, model {{model}}); use image_analysis to inspect original files",
    expandFullResult: "Show Full Result",
    collapse: "Collapse",
    stopGeneration: "Stop Generating",
    queueSend: "Queued Send",
    cancelReply: "Cancel Reply",
    cancelEdit: "Cancel Edit",
    messageInput: "Message Input",
    attachFile: "Attach File",
    noMessages: "No messages",
    loadingMessages: "Loading messages...",
    scrollToBottom: "Scroll to bottom",
    newMessages: "new messages",
    quickActions: "Quick Actions",
    selectMode: "Select Mode",
    modeAuto: "Smart Chat",
    modeQuick: "Quick",
    modeDeep: "Deep Think",
    modeCode: "Code Assistant",
    modeCreative: "Creative Writing",
    modeResearch: "Research Mode",
    modeAutoDesc: "Auto-selects model tier and toolset for most conversations",
    modeQuickDesc: "Uses a lower-cost model (global setting) for simple Q&A",
    modeDeepDesc: "Stronger reasoning and longer thinking budget for complex analysis",
    modeCodeDesc: "Tuned for coding tasks with more tool turns",
    modeCreativeDesc:
      "Creative writing; excludes terminal/code-execution tools",
    modeResearchDesc:
      "Independent research pipeline (candidates + adversarial review); separate latency and billing",
    replyModeTitle: "Response mode",
    // P3 (2026-11-07): the two input-bar controls mean different things
    replyModeFooter:
      "Only changes the model tier and toolset (Creative removes terminal tools); it does not change permissions — use the Permission control for that.",
    controlGroupHint:
      "Left: Response mode (model tier / toolset). Right: Permission (whether tools need approval and may run). Neither replaces the other.",
    replyModeResearchHint: "Separate pipeline",
    replyModeResearchBadge: "Standalone",
    replyModeSwitchFailed: "Failed to switch response mode",
    effortResetHint:
      "Session detail level reset to Auto (thinking budget now follows the response mode)",
    fastModeGlobalHint:
      "Quick is a global setting: all sessions will use the low-cost model",
    moreAdvanced: "Advanced permissions",
    moreActions: "More actions",
    researchStartFailed:
      "Research mode failed to start (backend not responding)",
    researchFallbackTitle:
      "Research mode does not support attachments, images, or quoted replies",
    researchFallbackMessage:
      "Research mode runs on a separate pipeline (candidate generation + adversarial review) and cannot carry attachments, images, or quoted replies. Send this as a normal chat instead?",
    researchFallbackConfirm: "Continue as normal chat",
    // Starter prompt cards
    starterExplain: "Explain a concept",
    starterExplainText:
      "Explain what artificial intelligence is in simple terms",
    starterWrite: "Write an article",
    starterWriteText: "Write a short essay about climate change",
    starterResearch: "Research & Analyze",
    starterResearchText: "Analyze the impact of remote work on productivity",
    starterCreate: "Generate ideas",
    starterCreateText: "Give me 10 creative ideas for improving productivity",
    // ---- New i18n keys for chat UI optimization v6 ----
    toastCopied: "Copied",
    toastCopyFailed: "Copy failed",
    streamingLabel: "AI is generating a reply",
    deepThinkingHint:
      "🧠 Model is thinking deeply… {{seconds}}s elapsed (reasoning models reason first, please wait)",
    // 等待态可见性（2026-09-27 Spec `wait-state-visibility.md` D7）
    waitingSelfwakeCountdown:
      "⏳ Waiting — resuming automatically in ~{{seconds}}s",
    waitingSelfwake:
      "⏳ Waiting ({{seconds}}s elapsed) — will resume automatically",
    // D (2026-11-19): triggerAt overdue past one cron tick ⇒ no always-zero countdown
    waitingSelfwakeOverdue:
      "⏳ Wait expired (backend hasn't fired it) — {{seconds}}s elapsed",
    waitingYield: "⏳ Waiting for subtask settlement ({{seconds}}s elapsed)",
    // Run-state visibility (2026-11-18): run stopwatch + backend heartbeat evidence
    runElapsed: "Running {{seconds}}s",
    runBeatAge: "last heartbeat {{seconds}}s ago",
    runStalled:
      "⚠️ No backend heartbeat for {{seconds}}s — the connection may be down (waiting for auto-reconnect)",
    remoteStreamingLabel:
      "This session is still running in the background (live output is not attached to this page)",
    // Read-only attach (2026-11-18, Spec `.trae/specs/stream-attach.md`)
    attachStreamCta: "Attach",
    attachStreamHint: "Attach to the output this turn is still producing",
    attachFailureNoActiveRun:
      "This turn has ended (or is out of the attach window); messages were refreshed",
    attachFailureRunMismatch:
      "The running reply has changed; frames from two turns cannot be merged",
    attachFailureCursorGap:
      "Missed output is out of the replay window; messages were refreshed",
    attachFailureTooMany:
      "Attachment limit reached for this session; try again later",
    yieldUnresolved:
      "This turn yielded but could not auto-resume (app restart or lost settlement). Just send a message to continue.",
    // PR-3c (2026-10-23): persistent global trust level notice (Q-31 / §9-17)
    globalTrustNotice:
      'Global trust level is "{{level}}": in every directory not matched by a trusted workspace, bash commands are no longer asked one by one (deny and dangerous commands are still blocked). This is enabled by the --trust-level launch flag; use --confirm-global-trust to control it.',
    // PC-2 (cross-session resource governance, 2026-10-07): preemption / queue notices
    preemptedNotice:
      "This session was preempted by a higher-priority task and its reply was interrupted. Send a message again to continue.",
    queuedNotice:
      "Concurrency limit reached; this session is queued and waiting for resources…",
    // PC-1 (output-guard result surfaced to the client, 2026-10-07): message-level tag
    outputGuardBlocked:
      "This reply was blocked by the safety guardrail; content was replaced.",
    outputGuardRedacted:
      "Sensitive information in this reply was automatically redacted.",
    tokenInfo: "Token Details",
    actionsMore: "More",
    contentUnchanged: "Content unchanged",
    searchSessions: "Search sessions...",
    /** A6 (2026-12-02): in-conversation search, distinct from global ⌘K */
    searchInConversation: "Search messages in this conversation…",
    searchInConversationLabel: "Search in this conversation",
    noSessions: "No sessions",
    allSessions: "All Sessions",
    /** §4.3-9：group name for sessions without a project */
    ungroupedSessions: "Ungrouped",
    /** §4.3-8: badge for search hits located in message body (not title) */
    contentMatch: "Body",
    filterHistory: "History",
    filterSidechat: "Side chats",
    filterPinned: "Pinned",
    /** 2026-12-07 (P2-1): additional filter chips */
    filterRunning: "Running",
    filterPending: "Pending",
    filterAbnormal: "Issues",
    /** 2026-12-07 (P2-3): batch management */
    manageSessions: "Manage sessions",
    exitManage: "Done",
    selectAll: "Select all",
    clearSelection: "Clear selection",
    selectedCount: "{{count}} selected",
    batchPin: "Pin",
    batchExport: "Export",
    batchDelete: "Delete",
    batchDeleteConfirmTitle: "Delete selected sessions",
    batchDeleteConfirm: "Delete {{count}} session(s)? This cannot be undone.",
    batchDeleteDone: "Deleted {{count}} session(s)",
    batchDeletePartial: "{{count}} session(s) failed to delete",
    batchPinDone: "Pinned {{count}} session(s)",
    batchPinFailed: "{{count}} session(s) failed to pin",
    batchExportDone: "Exported metadata for {{count}} session(s)",
    /** 2026-12-07 (P2-2): drag to resize */
    resizeSidebar: "Drag to resize sidebar",
    /** 2026-12-07: grouping view switch */
    groupByTime: "By time",
    groupByProject: "By project",
    /** 2026-12-07: search result count */
    searchResultCount: "{{count}} results",
    /** 2026-12-07 (P2-4): session list pagination */
    loadMoreSessions: "Load more sessions",
    /** #23: persisted session status badges */
    sessionStatusPaused: "Paused",
    /** 2026-12-07: short badge for list rows */
    sessionStatusPausedShort: "Paused",
    sessionStatusPausedHint:
      "This session is paused: the previous turn did not finish (backend interruption / awaiting resume).",
    sessionStatusError: "Error",
    sessionStatusErrorShort: "Error",
    sessionStatusErrorHint:
      "The previous turn failed and did not finish; open the session to review the messages and retry.",
    // A6 (2026-12-02): reason summaries, sourced only from persisted markers
    sessionStatusPausedCrashReason:
      "Reason: the previous run was interrupted; the session was restored from its checkpoint and can continue.",
    sessionStatusErrorCrashReason:
      "Reason: the previous run terminated abnormally (process interruption or unclean shutdown).",
    sessionStatusEmptyActiveReason:
      "Reason: this session was never used; startup reconciliation marked it as paused.",
    // P1-2 (2026-11-06): awaiting approval (requires_action)
    sessionStatusRequiresAction: "Needs approval",
    sessionStatusRequiresActionShort: "Approval",
    sessionStatusRequiresActionHint:
      "This session is waiting for your approval; open it and handle the approval card to continue automatically.",
    // 2026-11-21 (P1-2 product decision): the card expired unreplied; the session is resumable
    sessionStatusApprovalExpired: "Approval expired",
    sessionStatusApprovalExpiredShort: "Expired",
    sessionStatusApprovalExpiredHint:
      "The last approval card expired without being executed (it will not be replayed automatically). You can keep chatting or start the action again.",
    /** #23: empty sessions (0 messages) are collapsed by default */
    emptySessionsToggle: "Empty {{count}}",
    emptySessionsToggleHint: "Show/hide sessions with 0 messages",
    /** #23: one-click cleanup of empty sessions (requires confirmation) */
    clearEmptySessions: "Clean empty ({{count}})",
    clearEmptySessionsTitle: "Clean empty sessions",
    clearEmptySessionsConfirm:
      "This will delete {{count}} session(s) with no messages. This cannot be undone. Continue?",
    clearEmptySessionsAction: "Clean",
    clearEmptySessionsDone: "Cleaned {{count}} empty session(s)",
    clearEmptySessionsFailed: "{{count}} empty session(s) failed to delete",
    /** 2026-12-07: main count is module scope; total goes to tooltip */
    sessionListScopeCountHint:
      "Only sessions in this module are shown; {{total}} sessions loaded in total",
    /** 2026-12-05: project page lists current project sessions only */
    sessionListProjectScopeHint:
      "Only sessions in the current project are shown",
    today: "Today",
    yesterday: "Yesterday",
    last7Days: "Last 7 days",
    earlier: "Earlier",
    deleteSession: "Delete Session",
    renameSession: "Rename",
    exportSession: "Export Session",
    exportEmptyHint: "No messages to export in this session",
    archiveSession: "Archive session",
    unarchiveSession: "Unarchive session",
    exportTranscriptRedacted: "Export redacted transcript (JSON)",
    archiveDone: "Session archived",
    unarchiveDone: "Session unarchived",
    archiveFailed: "Archive operation failed",
    recoverStaleSession: "Recover stale session",
    unreadSession: "Unread",
    events: "Events",
    eventsShownCount: "Showing {{shown}} / {{total}}",
    loadMoreEvents: "Load more events",
    loadingMoreEvents: "Loading…",
    loadMoreEventsFailed: "Failed to load more events",
    eventsCursorStale: "Search results changed, please search again",
    queuedInputsTitle: "Queued inputs ({{count}})",
    queuedInputEdit: "Edit queued input",
    queuedInputMoveUp: "Move up",
    queuedInputMoveDown: "Move down",
    queuedInputStartNow: "Start now",
    importExternalSessions: "Import external sessions",
    externalImportTitle: "Import external agent session",
    externalImportHint:
      "Enter a directory containing external JSONL sessions (supports ~). Only parsed user/assistant messages are imported; corrupt lines are skipped.",
    externalImportRootPlaceholder: "e.g. ~/.claude/projects",
    externalImportRootRequired: "Enter a directory to scan",
    externalImportScan: "Scan",
    externalImportScanning: "Scanning…",
    externalImportNoCandidates: "No importable external session JSONL found",
    externalImportImport: "Import",
    externalImportImporting: "Importing…",
    externalImportImportAll: "Import all ({{count}})",
    externalImportAlreadyImported: "Imported",
    externalImportDone: "Imported: {{title}} ({{count}} messages)",
    externalImportBatchDone: "Imported {{count}} external sessions",
    externalImportPartial: "Import done: {{created}} succeeded, {{failed}} failed",
    externalImportFailed: "Failed to import external session",
    externalImportStats: "Messages {{messages}} · skipped lines {{skipped}}",
    sessionObservationFailed: "Failed to get session observation",
    sessionTurnOutlineFailed: "Failed to get session turn outline",
    sessionEventSearchFailed: "Session event search failed",
    sessionReadStateGetFailed: "Failed to get session read state",
    sessionReadStateUpdateFailed: "Failed to update session read state",
    sessionArchiveFailed: "Failed to archive session",
    sessionUnarchiveFailed: "Failed to unarchive session",
    sessionLineageFailed: "Failed to get session lineage",
    sessionInputQueueFailed: "Failed to get input queue",
    sessionCancelQueuedInputFailed: "Failed to cancel queued input",
    exportSuccess: "Exported: {{filename}} (check your downloads folder)",
    orphanToolResult: "Orphan tool result (no matching call)",
    thoughtProcess: "Thought Process",
    executing: "Executing",
    running: "Running",
    completed: "Completed",
    failed: "Failed",
    pendingApproval: "Awaiting Approval",
    // 2026-12-02: attributed but not a hard failure (not_found etc.)
    notSuccess: "Not Successful",
    failureKind: {
      notFound: "Not Found",
      denied: "Blocked",
      envUnavailable: "Environment Unavailable",
      sandboxDenied: "Sandbox Denied",
      aborted: "Aborted",
      toolError: "Execution Error",
    },
    // 2026-11-24: approval already resolved but the call has no terminal result
    approvalExpiredNotExecuted: "Approval expired; this call was not executed",
    approvalResolvedNoResult:
      "Approval resolved, but this call produced no result",
    approvalExpiredBanner:
      "The previous approval expired and was not executed (it will not replay automatically). You can continue the conversation or re-run the action.",
    approvalExpiredLocate: "Locate message",
    editMessage: "Edit Message",
    copyMessage: "Copy Message",
    copyPlainText: "Copy Plain Text",
    regenerate: "Regenerate",
    continueGenerate: "Continue",
    continuePrompt: "Please continue",
    saveEmptyContent: "This reply has no saveable text content",
    deleteMessage: "Delete Message",
    confirmDeleteMessage: "Delete this message?",
    deleteMessageFailed: "Failed to delete the message",
    truncateMessagesFailed: "Failed to truncate the messages",
    rollback: "Rollback",
    confirmRollback:
      "Rollback to before this message? All subsequent replies will be removed.",
    rollbackLimitReached: "Rollback limit reached (max 5)",
    remainingRollbacks: "{{n}} rollbacks remaining",
    rollbackDone: "Rolled back",
    rollbackUndoFailed:
      "⚠️ File operations for {{count}} round(s) could not be rolled back",
    reply: "Reply",
    pinned: "Pinned",
    unpin: "Unpin",
    selectModel: "Select Model",
    messageActions: "Message Actions",
    sessionMenu: "Session Menu",
    confirmDelete: "Confirm Delete",
    contextPanel: "Context Panel",
    filePreview: "File Preview",
    uploadFile: "Upload File",
    uploadImage: "Upload Image",
    cameraCapture: "Take Photo",
    cameraCaptureTitle: "Camera Capture",
    cameraRequesting: "Opening the camera. Please allow access…",
    cameraCaptureAction: "Capture",
    cameraClose: "Close",
    cameraUnsupported: "Camera capture is not supported in this environment",
    cameraPermissionDenied:
      "Camera permission denied. Allow access in system or browser settings and try again.",
    cameraNotFound: "No camera device found",
    cameraBusy:
      "The camera is in use by another application. Close it and try again.",
    cameraOpenFailed: "Failed to open the camera: {{message}}",
    cameraCaptureFailed: "Failed to capture photo. Please try again.",
    emoji: "Emoji",
    removeImage: "Remove Image",
    dropImageHere: "Drop images here",
    imageTooLarge: "Image {{name}} exceeds {{max}} limit",
    fileTooLarge: "File {{name}} exceeds {{max}} limit",
    fileReadFailed: "Failed to read file {{name}}",
    uploading: "Uploading...",
    downloadFile: "Download File",
    openInNewTab: "Open in New Tab",
    closePreview: "Close Preview",
    noPreview: "Cannot preview this file",
    toolExecution: "Tool Execution",
    toolArgs: "Args",
    toolOutput: "Output",
    expandDetail: "Expand Detail",
    collapseDetail: "Collapse Detail",
    // 2026-11-24: tool group multi-level tree (group → each call → args/result)
    toolTreeHint: "{{count}} items",
    toolTreeHintAction: "Click any row to expand details",
    // 2026-11-24: stage header when thinking + tool calls are merged into one tree
    processStage: "Process · {{count}} steps",
    diagnosticTitle: "Diagnostics",
    sessionSettings: "Session Settings",
    clearHistory: "Clear History",
    clearingSessions: "Deleting {{count}} session(s)…",
    archive: "Archive",
    searchResults: "Search Results",
    noResults: "No results",
    searchingOlder: "Searching older messages…",
    sessionDetail: "Session Detail",
    sessionId: "Session ID",
    messageCount: "Messages",
    roundCount: "Rounds",
    tokenUsage: "Token Usage",
    inputTokens: "Input Tokens",
    outputTokens: "Output Tokens",
    totalTokens: "Total Tokens",
    cost: "Cost",
    globalSearchPlaceholder: "Search sessions, files, knowledge, messages...",
    noSearchResults:
      "No results found. Try different keywords, check spelling, or rephrase.",
    searchSessionsHint: "Try Ctrl+K global search (searches message content)",
    sessions: "Sessions",
    files: "Files",
    knowledge: "Knowledge",
    messages: "messages",
    untitledSession: "Untitled Session",
    navigateHint: "Navigate",
    openHint: "Open",
    closeHint: "Close",
    createdAt: "Created",
    updatedAt: "Updated",
    modelId: "Model",
    source: "Source",
    enterToSend: "Enter to send",
    shiftEnterNewLine: "Shift+Enter for new line",
    characterCount: "Character count",
    dailyLimit: "Daily limit",
    remainingTokens: "Remaining tokens",
    connectionStatus: "Connection Status",
    connected: "Connected",
    disconnected: "Disconnected",
    reconnecting: "Reconnecting...",
    errorOccurred: "An error occurred",
    retry: "Retry",
    dismiss: "Dismiss",
    backendNotRunning: "Backend service is not running",
    refreshPage: "Refresh page",
    messageListLoadError: "Failed to load messages",
    aggregatorInitFailed: "Trace init failed — showing backend snapshot only",
    abortRecoveryTitle: "Previous task incomplete",
    abortRecoveryDesc:
      "A previously aborted task was detected. You can resume from the checkpoint.",
    abortRecoveryResume: "Resume",
    abortRecoveryDismiss: "Discard",
    pausedStreamTitle: "Backend disconnected",
    pausedStreamDesc:
      "Reply paused. It will resume automatically when the backend is back, or you can resume / abandon manually.",
    pausedStreamRecovering: "Backend is back, resuming automatically…",
    pausedStreamResume: "Resume now",
    pausedStreamAbandon: "Abandon reply",
    contextDegraded:
      "Context window reduced to {{limit}} tokens. Long conversations may be affected.",
    steeringTitle: "Send steering instruction",
    steeringPlaceholder: "Instruction...",
    steeringSend: "Send",
    complexContent: "[Complex content]",
    replyPrefix: "Reply: ",
    replyTo: "Reply to",
    streamingInputHint: "AI is replying...",
    selectSessionHint: "Select a session to start chatting",
    attachments: "Attachments",
    fileUploadFailed: "File upload failed",
    sending: "Sending",
    queued: "Queued",
    messageRenderError: "Message render error",
    prevMatch: "Previous",
    nextMatch: "Next",
    closeSearch: "Close Search",
    exportAsMarkdown: "Export as Markdown",
    // D6（2026-09-27）：完整版导出（与 zh 同步）
    exportAsMarkdownFull: "Export as Markdown (Full)",
    exportAsJson: "Export as JSON",
    /** 2026-12-07: sidebar export contains metadata only; full export lives in the session header */
    exportMetaAsJson: "Export metadata (JSON)",
    exportMetaAsMarkdown: "Export metadata (Markdown)",
    exportAsHtml: "Export as HTML",
    exportAsWord: "Export as Word",
    welcomeTitle: "Welcome to Liri",
    welcomeHint: "Your AI Personal Assistant",
    startChat: "Start Chat",
    markdownSupport: "Supports Markdown",
    officialSite: "Official Site",
    expandSidebar: "Expand Sidebar",
    collapseSidebar: "Collapse Sidebar",
    createSessionHint: "Create a new session to start chatting",
    clearAllTitle: "Clear All Sessions",
    clearAllMessage:
      "Are you sure you want to clear all sessions? This action cannot be undone.",
    clearAll: "Clear All",
    clearHistoryFailed: "Failed to clear sessions; the list has been restored",
    clearPartialFailed: "Failed to delete {{count}} session(s)",
    confirmDeleteSession: "Are you sure you want to delete this session?",
    hasReplies: "Has replies",
    // P0-4 (2026-11-05): background tasks (PDCA…) share the user sessionId, so assistant
    // messages tagged `metadata.isTaskMessage` are mixed in — label them instead of hiding.
    taskMessageBadge: "Task output",
    taskMessageHint:
      "This came from background task {{taskId}}, not a reply to your current message",
    // P2 (2026-12-06): plan-step output is collapsed by default to keep the chat readable.
    planStepMessageCollapsed: "Plan step output (collapsed)",
    planStepMessageHint:
      "Execution output of plan step {{stepId}}; expand to read it in full",
    jumpToReply: "Jump to reply",
    branch: "Branch",
    branching: "Branching...",
    branchPrefix: "Branch: ",
    newBranchSession: "New Branch Session",
    saveToKnowledge: "Save to Knowledge Base",
    chatContent: "Chat Content",
    connectionError: "Connection Error",
    copyError: "Copy Error",
    scrollHint: "Scroll to bottom",
    compressing: "Compressing conversation context...",
    compressed: "Context compression complete",
    recallingMemory: "Retrieving session memory...",
    reentryBanner: "You returned to {title}",
    reentryAway: "Away for {minutes} minutes",
    reentryNewMessages: "{count} new AI replies during this time",
    reentryScrollToLatest: "View latest messages",
    reentryShowSummary: "Show session summary",
    // ---- P2 i18n additions (StatusFloatBar / SessionHeader / ChatMessage) ----
    roundCountWithCount: "{{count}} rounds",
    // P1-6a (D8 = total-rounds basis, tail-anchored): round navigator strings
    roundNavExpand: "{{count}} rounds · click to expand navigation",
    roundNavExpandAria: "{{count}} rounds, click to expand round navigation",
    roundNavTitle: "Rounds",
    roundNavCollapse: "Collapse round navigation",
    roundNavRoundAria: "Round {{count}}, click to jump",
    // B2 (2026-10-30): unloaded rounds show only a summary (not clickable — the message isn't in the virtual list)
    roundNavRoundUnloadedAria: "Round {{count}}, messages not loaded yet",
    taskPanelToggle: "Task progress details",
    roundsUnloaded: "{{count}} earlier rounds not loaded (click to load)",
    roundsUnloadedNoCount: "Earlier messages not loaded (click to load)",
    // P1-6b (2026-09-27): visible feedback when the pagination cursor is missing
    loadOlder: "↑ Load earlier messages",
    loadingOlder: "Loading…",
    loadEarlierBlocks: "Load earlier process ({{remaining}} blocks remaining)",
    loadingEarlierBlocks: "Loading earlier process…",
    loadOlderUnavailableLabel: "↑ Earlier messages unavailable",
    loadOlderUnavailable:
      "Earlier messages can't be loaded right now (issue logged; use Export session to see the full history)",
    titleEditHint: "Click for details · Double-click to edit",
    copySessionId: "Copy session ID",
    phaseAnalyzing: "Analyzing",
    phaseDesigning: "Designing",
    phaseImplementing: "Implementing",
    phaseVerifying: "Verifying",
    phasePresenting: "Presenting",
    taskProgressCompleted: "Progress {{completed}}/{{total}}",
    taskProgressFailed: "{{count}} failed",
    taskProgressSkipped: "{{count}} cancelled/skipped",
    // RC-1（2026-12-07）：回合已结束但任务未清零时，浮栏/任务卡必须给出终态词
    taskEndedUnfinished:
      "Ended ({{completed}}/{{total}}, {{unfinished}} unfinished)",
    // D3（2026-12-07）：完成状态仅来自模型自报、本回合无成功工具调用
    taskUnverified: "Unverified",
    allCompletedUnverified: "All completed (unverified)",
    taskUnverifiedHint:
      "No successful tool call in this turn; completion is model-reported only",
    saveAsDeliverable: "Save as deliverable",
    saveAsDeliverableHint: "Save this reply to project deliverables",
    saveAsDeliverableShort: "Save",
    toastDeliverableSaved: "Saved to deliverables",
    toastDeliverableFailed: "Failed to save deliverable, please retry",
    compactFailed: "Context compaction failed",
    compactDone: "Context compacted",
    compactNoop: "No compaction needed",
    // ---- P2-1 i18n migration (2026-09-27): QuestionBlock / SessionContextMenu / TaskCard ----
    // QuestionBlock
    questionDefaultHeader: "Please select an option",
    questionAnswered: "Your answer:",
    questionOther: "Other",
    questionOtherHint: "Enter your details below",
    questionOtherPlaceholder: "Enter your choice (1-200 characters)...",
    questionOtherRequired:
      'Please fill in the content when "Other" is selected',
    questionYourInput: "Your input:",
    questionFreePlaceholder:
      "No options were provided for this question; enter your answer here (1-200 characters)...",
    questionSubmitting: "Submitting...",
    questionSubmit: "Submit answer",
    questionConfirmCount: "Confirm selection ({{count}})",
    questionConfirm: "Confirm selection",
    questionMultiSelect: "Multiple selection allowed",
    questionOutboxPending:
      "⚠️ Last submission failed; your answer has been kept",
    questionRetrySubmit: "Retry submission",
    questionInterrupted:
      "The session was interrupted, so this question can no longer be answered. Please start a new conversation.",
    questionSelected: "Selected:",
    questionEmpty: "(empty)",
    // SessionContextMenu
    viewDetails: "View details",
    compactSession: "Compact session",
    pinToTop: "Pin to top",
    // TaskCard
    taskBreakdown: "Task breakdown: {{title}}",
    allCompleted: "All completed",
    taskEnded: "Ended",
    taskEndedWithFailed: "Ended ({{count}} failed)",
    taskPaused: "⏳ Waiting for approval (needs your feedback)",
    // 2026-11-24: an approval was already handled, so this is a NEW request
    taskPausedNew: "⏳ New approval request (needs your feedback)",
    taskPendingAcceptance:
      "⏸ Pending acceptance ({{completed}}/{{total}} completed)",
    taskWaitingDeps: "Waiting: {{names}}",
    taskViewGraph: "View dependency graph ({{nodes}} nodes, {{edges}} edges)",
    taskPending: "Pending",
    taskCancelled: "Cancelled",
    taskBlocked: "Blocked",
    taskSkipped: "Skipped",
    // ---- P2-1 i18n migration batch 2 (2026-09-27) ----
    // DeliverableCard
    workModeNotReady: "Workbench is not ready yet",
    enterWorkModeHint: "Open the workbench to view file change details",
    enterWorkMode: "Enter work mode",
    // CodeRunCard
    codeRunTitle: "Code Run #{{round}}",
    codeRunCompileError: "Compile error",
    codeRunSecurityRejected: "Security rejected",
    codeRunTimeout: "Timed out",
    codeRunTruncated: "Output truncated",
    codeRunErrorCode: "Error code",
    stackTrace: "Stack trace",
    innerToolCalls: "Inner tool calls ({{count}})",
    logsCount: "Logs ({{count}})",
    orchestrationCode: "Orchestration code",
    // ToolCallGroup
    resultTooLarge: "⚠️ Result too large ({{kb}} KB); truncated",
    remainingChars: "... {{count}} more characters not shown ...",
    copiedFullResult: "✓ Full result copied",
    copyFullResult: "Copy full result",
    expandedFullResult: "✅ Full result expanded ({{count}} chars)",
    // ToolInlineTags
    clickCollapseDetail: "Click to collapse details",
    clickViewDetail: "Click to view details",
    // ToolResultMessage
    securityIntercepted: "Security blocked",
    securityPolicyBlocked: "Blocked by security policy",
    toolReturn: "Tool return",
    // ToolResultGroup (collapsible tree for consecutive orphan tool results, 2026-11-24)
    toolReturnGroup: "Tool returns · {{count}}",
    toolReturnGroupHint: "{{count}} items · click a row to expand",
    securityReasonPathSafety: "Path safety check",
    securityReasonDangerousCommand: "Dangerous command detection",
    securityReasonDangerousPattern: "Dangerous command pattern",
    securityReasonAstAnalysis: "AST security analysis",
    securityReasonAnalyzerDeny: "Denied by security policy",
    securityReasonAnalyzerAsk: "Requires user confirmation",
    securityReasonCommandWhitelist: "Command whitelist",
    securityReasonSandboxChecker: "Sandbox safety check",
    // ToolExecutionGroup
    toolCallsExecutedCount: "{{count}} tool calls executed",
    toolCallsCount: "{{count}} tool calls",
    // 2026-11-24 (frontend task panel governance · batch 1): semantic process stats
    processStageLabel: "Process",
    // 2026-12-02 (user decision, option 1): process groups hidden by default
    viewProcess: "View process",
    // 2026-12-06: compaction summary is internal model history; collapsed by default
    compactionSummary: "History summary (compacted)",
    // 2026-12-06: Tier2 middle-turn trimming is an internal context notice, not a user message
    snipBoundary: "Older messages trimmed",
    processStatsEditedFiles: "{{count}} files edited",
    processStatsReadFiles: "{{count}} files read",
    processStatsSearches: "{{count}} searches",
    processStatsCommands: "{{count}} commands run",
    itemsCount: "{{count}} items",
    // ---- P2-1 i18n migration batch 3 (2026-09-27) ----
    // DAGMiniMap / DAGFullScreen (task dependency graph)
    dagViewFullscreen: "View fullscreen",
    dagTitle: "Task dependency graph",
    dagTitleWithName: "Dependency graph: {{title}}",
    dagLegendPending: "Pending",
    // ImageViewer
    imageAlt: "Image preview",
    imageZoomOut: "Zoom out",
    imageZoomIn: "Zoom in",
    imageActualSize: "Actual size",
    imageFitWindow: "Fit to window",
    imageRotate90: "Rotate 90°",
    imageFlipHorizontal: "Flip horizontally",
    imageFlipVertical: "Flip vertically",
    imageFullscreen: "Fullscreen",
    imageDownload: "Download",
    // SaveKnowledgeModal — saveToKnowledge reuses the existing key above
    knowledgeDocTitle: "Title",
    knowledgeDocTitlePlaceholder: "Document title",
    knowledgeBaseLabel: "Knowledge Base",
    knowledgeBasePlaceholder: "Select or type a knowledge base name",
    knowledgeSaveFailed: "Save failed, please retry",
    knowledgeSaveSuccess: "Saved successfully",
    knowledgeSaving: "Saving...",
    // ---- P2-1 i18n migration batch 4 (2026-09-27) ----
    // FileLink
    fileNotAccessible: "File does not exist or is inaccessible: {{path}}",
    clickToPreview: "Click to preview: {{path}}",
    fileNotExist: "(file not found)",
    fileNotExistCannotOpen: "File does not exist, cannot open",
    openInExplorer: "Open in system file explorer",
    // DeliverableCard (stage 3: deliverable card)
    deliverableOversized: "Oversized file",
    deliverableOversizedDetail: "File too large; only metadata recorded (content/diff skipped)",
    // FileAttachmentBar
    fileTooLargeSkipped: 'File "{{name}}" exceeds the {{max}} limit, skipped',
    dropFileHere: "Drop files here",
    // FilePreviewContent
    imageLoadFailed: "Failed to load image",
    audioNotSupported: "Your browser does not support audio playback",
    videoNotSupported: "Your browser does not support video playback",
    unsupportedPreview: "Preview is not supported for this format",
    // OfficePreview
    fileLoadFailed: "Failed to load file",
    unsupportedOfficeFormat: "Unsupported Office format: {{type}}",
    legacyOfficeFormat:
      "Legacy Office formats ({{ext}}) cannot be previewed inline. Save as .docx/.pptx and try again.",
    previewRenderFailed: "Preview rendering failed",
    previewRowsLimited: "Showing first {{count}} rows",
    previewLoadMore: "Load more",
    previewLoadMoreHint: "Showing partial content",
    previewLoadMoreFailed: "Failed to load more. Please retry.",
    delimitedParseFailed:
      "Malformed CSV quoting (line {{line}}, column {{column}}); cannot preview as a table.",
    // DocWorkflowProgress
    docAwaitingConfirm: "Awaiting confirmation",
    // ---- P2-1 i18n migration batch 5 (2026-09-27) ----
    // ChatMessage (interruption hints / deliverable title fallback)
    interruptedHintInterrupted:
      "⚠️ **This reply was interrupted (task aborted) and did not finish.** The content generated before the interruption is shown below.",
    interruptedHintGeneration:
      "⚠️ **This reply's generation was interrupted and did not produce a final output.** The model's reasoning draft at the time is kept under the \"💭 Thinking process\" label below — click to expand.",
    untitledDeliverable: "Untitled deliverable",
    // 2026-11-03 P1: turn termination-reason badge (`turn/end.terminationReason`)
    terminationAborted: "This turn was aborted before finishing.",
    terminationBudget:
      "This turn hit its budget limit (turns / tokens / time) before completing the task.",
    terminationFused:
      "Circuit breaker tripped: several consecutive turns made no real progress, so the loop was stopped.",
    // 2026-12-11: forced convergence (exploration fatigue / exploration budget / diminishing
    // returns) is not a circuit break — the loop stopped on purpose and summarized progress.
    terminationConverged:
      'Stopped by the convergence policy (too many retrieval rounds); progress was summarized. Reply "continue" to keep going.',
    terminationError:
      "This turn ended abnormally (reasoning output error / internal error / context compaction failure).",
    terminationBlocked:
      "Stopped because the environment blocked it (permission / security interception / capability not ready). Retrying usually will not help.",
    // N-13 / P2-5 (2026-11-07): output budget exhausted by reasoning — its own group (was the unknown fallback)
    terminationOutputBudget:
      'This turn\'s output budget was consumed by reasoning before any reply was produced; reply "continue" to keep going.',
    // P0-5: an unregistered termination reason from the backend must not be silent
    terminationUnknown: "This turn ended abnormally (reason code: {{reason}}).",
    // 2026-11-29 (demand B3): title of the PDCA terminal receipt card
    pdcaReceiptTitle: "Task receipt",
    // P0-1 (2026-11-05): session workspace is gone — warn before sending, not after tool failures
    workspaceInvalidTitle: "This session's workspace no longer exists",
    workspaceInvalidDesc:
      "These directories were deleted or are unreachable: {{paths}}. Sending more messages will keep failing. Pick the workspace again (or start a new session) and retry.",
    workspacePartialTitle: "Part of this session's workspace no longer exists",
    workspacePartialDesc:
      "These directories were deleted or are unreachable: {{paths}}. Reads/writes to them will fail; pick or remove that root.",
    // P0-1 (3) (2026-11-05): one-click relocate after the workspace is gone (pointer only; backend validates)
    workspaceRelocateAction: "Relocate workspace",
    workspaceRelocating: "Relocating…",
    workspaceRelocatePick: "Choose a new workspace folder",
    workspaceRelocateUnavailable:
      "This environment cannot open a folder picker. Please use the desktop app.",
    workspaceRelocateFailed:
      "Relocation failed: the target folder is unavailable or could not be saved.",
    // 2026-12-05 (session workspace visibility/editing): header workspace chip
    workspaceChip: {
      label: "Working directory",
      aria: "Current session working directory: {{path}}",
      hint: "View or change this session's working directory",
      loading: "Working dir…",
      source: "Source",
      sourceSession: "Session override",
      sourceProject: "Project folder",
      sourceBare: "Default (not set)",
      missing: "Folder does not exist",
      defaultDirPending:
        "Default folder not created yet (created on first use)",
      extraRoots: "Additional folders",
      change: "Change folder…",
      restoreProject: "Follow project folder",
      streamingDisabled: "Available after the current reply finishes",
      strictDisabled: "Managed by the task sandbox and cannot be changed",
      changeHint:
        "Only affects where future tools run; existing files are not moved",
      changeFailed: "Failed to change the working directory",
      pickUnavailable:
        "This environment cannot open a folder picker. Please use the desktop app.",
      copyPath: "Copy path",
    },
    // ChatMessageList (welcome page official site)
    welcomeOfficialSite: "Official site: https://openliri.com",
    // ---- i18n residual cleanup (2026-09-27, batch-8 evidence list) ----
    // StatusFloatBar (stop button)
    stopReply: "Stop AI response",
    // InboxBlock (approval card)
    urgent: "Urgent",
    expiresInMinutes: "Expires in {{count}} min",
    inboxTypeApproval: "Approval",
    inboxTypeQuestion: "Question",
    inboxTypeAuthorization: "Authorization",
    // 2026-12-19 (P0 default-safety): approval card always shows risk + workspace marker
    inboxRiskRead: "Read-only",
    inboxRiskWrite: "Local write",
    inboxRiskShell: "Shell",
    inboxRiskExternal: "External",
    inboxRiskUndeclared: "Undeclared risk",
    inboxRiskDiscuss: "Chat",
    inboxWorkspaceInside: "Inside workspace",
    inboxWorkspaceOutside: "Outside workspace",
    inboxWorkspaceNoWorkspace: "No workspace",
    // P0 (2026-11-07): button labels state the scope — no more "command vs tool" guessing
    inboxReplyApprove: "Run once",
    inboxReplyReject: "Reject",
    inboxReplyAllowTool: "Never ask for this tool",
    // 2026-11-24: whole-tool allow for this session only (in-memory; cleared when the session ends)
    inboxReplyAllowToolSession: "Allow this tool for this session",
    // 2026-11-26: explicit high-risk tier — every command of this tool for this session
    // (dangerous commands / inline code included)
    inboxReplyAllowToolSessionAll:
      "Allow every command of this tool for this session (high risk)",
    // Q2 (2026-11-28): high-risk tier collapsed by default — expand/collapse labels
    inboxReplyMoreOptions: "More options (skip approvals…)",
    inboxReplyLessOptions: "Show less",
    inboxReplyAllowCommand: "Never ask for this command",
    inboxReplyAllowWorkspaceCommand:
      "Always trust this command in this workspace",
    // PR-2 (2026-10-23): four approval tiers — allow for this session / always (tool + args fingerprint)
    inboxReplyApproveSession: "Allow for session",
    // P2 (2026-11-04, §3.3): task-scoped approval while a long-running task is active
    inboxReplyApproveTask: "Allow for this task",
    inboxReplyAllowAlways: "Never ask for this call",
    inboxReplyAllowAlwaysHint:
      "Matches the same tool + same argument fingerprint; different arguments ask again.",
    // P0 (2026-11-07): where the allowlist rule lands (same wording as the settings tab)
    inboxAllowlistHint:
      "Saved to Settings › Custom rules › Tool allowlist (same rule set as that page; revoke it there).",
    // 2026-11-12: while pending, the card tells the user the turn continues automatically
    inboxApprovalAutoContinueHint:
      "Approving continues this turn automatically; rejecting stops the call and lets the model adapt.",
    // P0-1 (2026-11-04): how many identical approval requests were merged into this card (×N)
    inboxMergedCountHint:
      "The same request was merged {{count}} times (handle it once)",
    // 2026-11-24: after an approval is handled the model may ask again — label the new card
    inboxNewApprovalRequest: "New approval request",
    inboxNewApprovalRequestHint:
      "{{count}} earlier approval(s) were already handled; this is a new request issued as the model continues (not a stale card).",
    inboxRepliedToast: "Done: {{label}}",
    // 2026-12-02（方案 §7-6）：审批被拒后告知「长期放行」的唯一入口在设置页
    inboxDeniedHint:
      "Denied. To allow it long-term, configure it in Settings → Custom rules → Tools",
    // P1-1 (2026-11-06): batch approval — approve all pending cards of this session at once
    inboxApproveAll: "Approve all ({{count}})",
    inboxApproveAllHint:
      "Approve every pending card in this session at once (does not reject anything)",
    inboxApproveAllToast: "Approved {{count}} item(s)",
    inboxApproveAllNone:
      "No pending items to approve (they may have expired or been handled)",
    // B8 (2026-11-18): batch entry becomes an expanded per-item checklist (all checked by default)
    inboxBatchTitle: "Batch approval ({{count}}, all selected by default)",
    inboxApproveSelected: "Approve selected ({{count}})",
    inboxApproveSelectedHint:
      "Only the checked items are approved; unchecked cards stay pending",
    // PR-3 (2026-10-23): session-level "auto-run" toggle (read-only + local writes only)
    approvalAutoOff: "Auto-run: off",
    approvalAutoOn: "Auto-run: read + local write",
    approvalAutoToggleHint:
      "When on: read-only tools and writes inside the session workspace run without asking; shell, external side effects and out-of-workspace writes still require approval (requires FEATURE_SESSION_AUTO_LOCAL on the backend).",
    approvalAutoConfirmBody:
      "When on, the model can read/write files inside the session workspace without asking each time; shell and external operations still require approval.",
    approvalAutoConfirm: "Turn on",
    approvalAutoSwitchFailed: "Failed to switch auto-run mode",
    // P1 (2026-11-04): session-level permission mode (third layer: overrides the process default)
    permission: {
      hint: "Session permission mode: only decides this layer's default handling. It never bypasses deny rules, path boundaries or sandbox limits; command tools (bash / powershell) keep their own confirmation gate, which the relaxed tiers do not turn off.",
      followDefault: "Permission: follow default",
      followDefaultHint:
        "No session override; judged by the process default (PERMISSION_MODE)",
      pillDefault: "Follow default",
      pillPlan: "Confirm every step",
      pillBypass: "Full auto",
      pillAria: "Permission: {{label}} (click to cycle)",
      showAll: "More tiers",
      collapseAll: "Fewer tiers",
      pillHint:
        "Session permission mode (5 tiers): Default / Auto / Confirm every step / Don't ask / Full auto",
      switchFailed: "Failed to switch permission mode",
      bypassConfirmBody:
        "Full auto allows tool calls unconditionally (deny rules and path boundaries still enforced by the executor). Switch anyway?",
      bypassConfirm: "Switch anyway",
      fullAutoNotice:
        "This session is in Full auto: the permission layer stops prompting; hard denies, protected paths and the sandbox still apply.",
      mode: {
        default: "Default",
        plan: "Confirm every step",
        dontAsk: "Don't ask",
        auto: "Auto",
        bypass: "Full auto",
      },
      modeDesc: {
        default: "Decide by rules and tool risk, fall back to the default tier",
        plan: "Every tool call asks you first; explicit allow rules still apply",
        dontAsk: "Never prompt — deny calls that need confirmation",
        auto: "Decided by the AI classifier",
        bypass:
          "Allow at this layer; command tools keep their own confirmation gate",
      },
    },
    // B2 (2026-11-09): session autonomy (demand / "wish" mode) — orthogonal to permission, not nested
    autonomy: {
      pillInteractive: "Turn by turn",
      pillDemand: "Wish mode",
      pillAria: "Autonomy: {{label}} (click to switch)",
      pillHint:
        "Wish mode: give a goal only — Liri plans, executes, verifies and delivers automatically (mid-run messages fold into the current plan); out-of-workspace writes, deletions and external commands still hit their safety gates.",
      switchFailed: "Failed to switch autonomy",
    },
    // A' v3 (2026-11-10): permission × autonomy collapsed into ONE "collaboration" 3-mode pill
    collaboration: {
      pillAria: "Collaboration: {{label}} (click to expand)",
      pillHint:
        'One switch for "how we work together": Confirm every step = ask before every tool (unless an explicit allow rule matches); Follow rules = allow by rules and risk, read-only commands and in-workspace local writes never ask (local desktop), still ask for out-of-scope writes and external commands; Wish mode = goal only, plan/execute/verify/deliver automatically (at most one question mid-run).',
      menuTitle: "Collaboration",
      step: "Confirm every step",
      stepDesc:
        "Ask before every tool call (unless an explicit allow rule matches)",
      auto: "Follow rules",
      autoDesc:
        "Allow by rules and risk; read-only commands and in-workspace local writes never ask (local desktop); still ask for out-of-scope writes and external commands",
      demand: "Wish mode",
      demandDesc:
        "Goal only: plan/execute/verify/deliver automatically; asks only for dangerous commands, out-of-workspace writes and real ambiguity",
      advanced: "Advanced: pick a permission mode directly",
      advancedHint:
        "For troubleshooting and unattended runs; it only changes permissions, not collaboration.",
      switchFailed: "Failed to switch collaboration",
    },
    // 2026-12-20 (P0 default-safety Web UI): three-tier default security presets
    securityTier: {
      pillAria: "Security tier: {{label}} (click to expand)",
      pillHint:
        "Default security tiers: Workspace only (reads and in-workspace writes run automatically; shell / external / out-of-workspace still ask), Ask (every tool call asks), Full (permission layer stops prompting; hard denies / protected paths / sandbox still apply)",
      menuTitle: "Default security tier",
      workspace: "Workspace only",
      workspaceDesc:
        "Reads auto; in-workspace writes auto; shell / external / out-of-workspace still ask",
      ask: "Ask first",
      askDesc: "Ask before every tool call",
      full: "Full access",
      fullDesc:
        "No approval prompts; hard denies / protected paths / sandbox still apply",
      custom: "Custom",
      customHint:
        "Current permission combination is not one of the three tiers (set via Advanced: pick a permission mode directly)",
      fullConfirmBody:
        "Full access makes the permission layer stop prompting (hard denies, protected paths and the sandbox executor still apply). Switch anyway?",
      fullConfirm: "Switch anyway",
      switchFailed: "Failed to switch security tier",
    },
    inboxResuming: "Approved — resuming…",
    inboxHandled: "Handled",
    inboxExpired: "Expired",
    // ImageDisplayResult (image result card)
    citeToChat: "Quote to chat",
    copyCitation: "Copy citation",
    imageCount: "{{count}} images",
    // ---- i18n residual cleanup round 2 (2026-09-27, full ChatArea scan) ----
    // ChatInput (thumbnail expand/collapse; collapse reuses chat.collapse above)
    expandAllImages: "Show all images",
    // ChatPdcaDrawer (panel title + collapse)
    pdcaPanelTitle: "PDCA orchestration panel",
    pdcaPanelSubtitle: "Single progress source",
    pdcaNoTaskSnapshot:
      "No task snapshot for this round — showing the event stream only",
    pdcaPanelCollapse: "Collapse orchestration panel",
    // AudioPlayResult / VideoDisplayResult (empty state)
    noAudioToPlay: "No audio to play",
    noVideoToDisplay: "No video to display",
    // MentionMenu (@ quote menu: title + type labels)
    mentionQuoteSection: "Quote",
    mentionTypeContext: "Context",
    mentionTypeArtifact: "Artifact",
    mentionTypeFile: "File",
    // SessionListItem (dream-condensed marker)
    dreamCondensed: "Condensed by dream",
    // WatermarkTag (context watermark tag)
    watermarkContext: "Context {{pct}}%",
    needCompression: "Compression needed",
    watermarkTitle: "Context watermark: {{pct}}%",
    watermarkCompacted:
      "Context compacted: {{before}} → {{after}} tokens (saved {{pct}}%)",
    watermarkCompactionStats:
      "Compacted {{count}} times, saved {{saved}}K tokens in total",
    // Cite images into the chat (ImageDisplayResult / ImageGenerateResult)
    analyzeThisImage: "Please analyze this image",
    analyzeTheseImages: "Please analyze the following images",
    // Streaming response interrupted (chatService recoverable-interrupt fallback)
    streamInterrupted: "Streaming response interrupted",
    // App: prefix for a knowledge doc appended to the chat
    knowledgeDocRef: "[Knowledge Doc: {{title}}]",
    // WorkflowRunCard (workflow run aggregate card)
    interrupted: "Interrupted",
    workflowFailedAtStep: "Failed at step {{step}}",
    workflowFailedGeneric: "Execution failed",
    workflowRunCancelled: "Run cancelled",
    workflowInterruptedHint: "Execution interrupted; result unknown",
    workflowNoSteps: "No step records",
    workflowForcedSettle: "Forced settlement",
    // ---- i18n residual cleanup round 3 (2026-09-27, deep ChatArea scan: bare strings / maps / JSX text) ----
    // CodeBlock (copy-code button; "Copy" reuses common.copy, "Copied" reuses toastCopied above)
    copyCode: "Copy code",
    copiedCode: "Code copied",
    wrapCode: "Wrap lines",
    htmlStaticMode: "Static preview",
    htmlInteractiveMode: "Interactive preview",
    htmlSourceMode: "Source",
    htmlInteractiveHint: "Allow scripts and external resources inside an isolated sandbox",
    htmlStaticRestrictedHint: "Static preview disabled scripts and external/relative resources",
    htmlSwitchInteractive: "Switch to interactive preview",
    // DiffBlock (expand/collapse; "Collapse" reuses collapse above)
    expand: "Expand",
    copying: "Copying...",
    copyDiff: "Copy diff",
    ignoreChange: "Hide this diff",
    ignoredChange: "Hidden",
    diffCopyHint:
      "This diff is a post-execution snapshot (already applied); copy it to inspect or save in your editor",
    diffFileHeader: "File: {{file}}",
    // MarkdownRenderer (truncation notice + copy full text)
    truncatedChars: "{{count}} characters not shown",
    copyFullText: "Copy full text",
    mermaidRenderFailed:
      "Diagram not rendered (syntax error). Source kept below.",
    copiedFullText: "Full text copied",
    // ChatMessage (token usage breakdown / round duration units)
    usageInput: "Input",
    usageOutput: "Output",
    durationMinutesSeconds: "{{m}}m {{s}}s",
    // BlockRenderer (block data-missing fallback; tool_call reuses toolCall above)
    blockDataMissing: "{{type}} data missing",
    blockTypeQuestion: "Question",
    blockTypeTask: "Task",
    blockTypeDeliverable: "Deliverable",
    blockTypeDiff: "Diff",
    blockTypeInbox: "Inbox",
    blockTypeDocWorkflow: "Doc workflow",
    // FileTypeBadge (file type labels)
    fileTypeCode: "Code",
    fileTypeMarkdown: "Doc",
    fileTypeImage: "Image",
    fileTypeText: "Text",
    fileTypeAudio: "Audio",
    fileTypeVideo: "Video",
    // ChatInput (save-as-branch / streaming block hint / pending-question placeholder)
    branchOnEdit: "Save as branch",
    streamBlockedHint: "Replying — please wait for the current reply to finish",
    pendingQuestionPlaceholder: "Please answer the AI's question above first",
    pendingQuestionHint:
      "AI is waiting for your answer. Please respond in the question card above to continue.",
    // CitationLink (local file open tooltip)
    openPathUnavailable: "Open failed: local path unavailable or moved",
    openLocalFile: "Open local file",
    openLocalFileWith: "Open local file ({{label}})",
    citePage: "Page {{page}}",
    citeLine: "Line {{line}}",
    // PdcaActivityStrip / PdcaWorkflowCard (stage status "Executing/Completed/Failed" reuse existing keys above)
    pdcaStageStarted: "Started",
    pdcaStageDone: "Done",
    pdcaDecisionRouted: "Routing decision",
    pdcaDecision: "Decision",
    pdcaModePdl: "Fast path (PlanDrivenLoop)",
    pdcaModeStageChain: "Classic stage chain (complex/risky tasks)",
    pdcaModeResearch:
      "Research mode (candidate generation + adversarial review)",
    pdcaAutoLaunched: "Project auto-created · task planning started",
    pdcaViewDetails: "View details",
    pdcaOpenProject: "Open project",
    // SessionHeader (exported metadata / truncation note / duration / token stats line)
    exportDefaultTitle: "Session Export",
    exportMetaSessionId: "Session ID: `{{id}}`",
    exportMetaMessageCount: "Messages: {{count}} ({{rounds}} rounds)",
    exportMetaExportedAt: "Exported at: {{time}}",
    exportTimeUnknown: "Time unknown",
    exportTruncatedBlock:
      "(Content too long — truncated: only the first {{kept}} chars exported, {{total}} chars in total; full content in session)",
    exportStartedAtDuration: "(started {{start}} · {{seconds}}s)",
    exportTokenLine:
      "Token: input {{input}} / output {{output}} / cache read {{cacheRead}}",
    // SessionListItem (round count suffix in session list item)
    roundCountSuffix: "{{count}} rounds",
    // SessionHistorySidebar (session metadata export + source labels; brand names stay neutral)
    exportMetaCreatedAt: "Created: {{time}}",
    exportMetaUpdatedAt: "Updated: {{time}}",
    exportMetaMessageCountPlain: "Messages: {{count}}",
    sourceWecom: "WeCom",
    sourceFeishu: "Feishu",
    sourceDingtalk: "DingTalk",
    sessionLoadFailed: "Failed to load sessions",
    // ChatArea / ImageDisplayResult (error details toggle / image empty state / cite all)
    viewTechDetails: "View technical details",
    noImagesToDisplay: "No images to display",
    citeAll: "Cite all",
    // ---- HD-P2-2 batch 3: Chinese copy from non-component modules moved into i18n (chatService / chat stores) ----
    error: {
      aiService:
        "The AI service returned an error. Please check your API key and model configuration.",
      sseParse: "The SSE stream failed to parse; some content may be lost.",
      streamTimeout:
        "The streaming response timed out. Please retry (the connection may have been interrupted).",
      cancelled: "Request cancelled.",
      connectionReset:
        "The connection was lost. Please refresh the page and retry (messages before the interruption have been saved).",
      proxyIntercepted:
        "The network request was intercepted by a proxy. Turn off your proxy's global/system mode (or add an exception for 127.0.0.1) and retry.",
      backendUnreachable:
        "Unable to connect to the backend service. Please make sure the backend is running and retry.",
      network: "Network error: {{detail}}",
      requestFailed: "Request failed: {{detail}}",
      disconnectNoCheckpoint:
        "The connection was lost and no checkpoint is available. {{progress}}. {{actionHint}}",
      actionRepersisted:
        "Your message has been saved. You can resend it to continue (generation restarts from the current progress).",
      actionOutboxed:
        "Your message is stored locally and will be resent automatically once the network recovers — no need to resend it.",
      // P1-6: the pause can also be caused by an unreachable model service, not only a lost backend
      pausedWaiting:
        "The reply is paused (connection or model service temporarily unavailable). Click “Resume now” to retry; if the backend had disconnected, it will resume automatically once it recovers.",
      reconnectingStep:
        "The connection was lost. Resuming from step {{step}}...",
    },
    progress: {
      chars: "{{count}} characters generated",
      toolCalls: "{{count}} tool calls completed",
      thinking: "{{count}} thinking passes",
      none: "No content generated yet",
    },
    stream: {
      noContentFallback:
        "⚠️ This reply generated no content. Please retry or check the model/network status.",
      interruptedIncompleteTools:
        "⚠️ Task interrupted: the following tools did not finish — {{names}}",
      incompleteToolsCount: "{{count}} tools",
      truncatedResult:
        "\n... ({{total}} characters in total, truncated — click to expand the full result)",
      pausedStatus: "The backend connection was lost. The reply is paused.",
    },
    export: {
      thinking: "[Thinking]",
      thinkingTruncated:
        "(Thinking too long, truncated: only the first {{kept}} characters are exported; the original is {{total}} characters — the full thinking is available in the session)",
      progress: "[Progress]",
      taskDecomposition: "[Task Breakdown]",
      taskMessage: "[Task output {{taskId}}]",
      error: "[Error]",
    },
  },
};

export default enBase;
