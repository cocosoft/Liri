/**
 * navRegistry — 导航入口元数据**单一事实来源**
 *
 * 背景（frontend-nav-optimization.md §4.3-6）：此前同一导航入口的元数据分散在 4 处
 * 字面量（Sidebar 高区 HIGH_FREQ_NAV、Sidebar 本地 WORKBENCH_GROUPS、config/workbenchGroups.ts、
 * HomePage 的 MODULE_CARD_META / TOOL_CARDS、MobileBottomNav items），已实测发生漂移
 * （如 wb-council 的兜底 label 一处「委员会」一处「理事会」；办公/媒体下沉需改两处）。
 *
 * 本文件收敛为唯一来源：条目只声明一次，并在 `surfaces` 中声明它出现在哪些导航面；
 * 各渲染面（桌面高区 / 工作台四组 / 首页卡片 / 移动端底栏）只做「过滤 + 排序 + 渲染」。
 *
 * 设计约束：
 * - **不提供 label 兜底字段**：展示文案唯一来源是 `labelKey`（i18n）。历史上正是兜底字符串
 *   承载了静默漂移；去掉后「无 i18n 即无文案」，由 typecheck（key 类型）与运行期 missing key 暴露。
 * - 模块可用性（enabled / tier）不在此重复定义，统一经 `moduleId` 引用
 *   `stores/root-store/moduleRegistry.ts`（配合 `selectEnabledModules`）。
 * - 排序键按**导航面**分别声明（`order[surface]`）：同一条目在不同面的顺序本就不同
 *   （如「项目」在高区在「对话」之后、在底栏在「对话」之前），单一全局序号无法同时满足。
 */

import type { ComponentType } from "react";
import { isTauriRuntime } from "@/lib/tauriRuntime";
import {
  getVariantDropFlags,
  isNavEntryDroppedByVariant,
} from "./officialPacks";
import {
  BookOpenIcon,
  BuddyIcon,
  BellIcon,
  ChannelIcon,
  ChatIcon,
  CloudIcon,
  CouncilIcon,
  CronIcon,
  DashboardIcon,
  DatabaseIcon,
  DevIcon,
  DocIcon,
  DollarIcon,
  FileIcon,
  HomeIcon,
  ImageIcon,
  KeyIcon,
  KnowledgeIcon,
  LinkIcon,
  McpIcon,
  MicIcon,
  ModelIcon,
  OfficeIcon,
  PluginIcon,
  ShieldIcon,
  SettingsIcon,
  SkillIcon,
  SlidersIcon,
  UsersIcon,
  WaveformIcon,
} from "@/assets/icons";

/** 导航面：同一入口可同时出现在多个面 */
export type NavSurface = "high" | "workbench" | "home" | "mobile";

/** 工作台分组 id（组顺序见 WORKBENCH_GROUPS_META） */
export type WorkbenchGroupId =
  | "modules"
  | "agent"
  | "automation"
  | "capability"
  | "connect"
  | "observability"
  | "content"
  | "personal";

/** 首页分区 id（区顺序见 HOME_SECTIONS_META） */
export type HomeSectionId = "module" | "tool";

/**
 * 动作型入口（无 page 语义，点击触发行为而非路由）。
 * 具体行为由消费侧（Sidebar）映射，注册表只承载"是什么动作"。
 */
export type NavActionKind =
  "openNotifications" | "openWorkbench" | "openSettings";

/**
 * 工作台可扩展槽（T7 准备，#2663）：第三方扩展只允许在这些位置追加导航，
 * 不得覆盖核心控制面入口。取值与扩展协议规格 §10 一致。
 */
export type NavExtensionSlot =
  "modules" | "observability-widget" | "connector" | "personal";

export interface NavEntry {
  /** 全局唯一 id */
  id: string;
  /** i18n key（唯一展示来源，不提供兜底文案） */
  labelKey: string;
  icon: ComponentType<{ className?: string; size?: number }>;
  /** 目标路由（页面型）；动作型可省略 */
  path?: string;
  /** 点击行为：存在时优先于 path 跳转（如设置→侧边面板）；path 仍用于 active 高亮 */
  action?: NavActionKind;
  /** 模块门控：存在时隐藏条件为"该模块未启用或当前 tier 不可见" */
  moduleId?: string;
  /**
   * 核心控制面/宿主页锁定标记（#2663 / T7 准备）：`true` 时第三方扩展不得以同 id/path
   * 覆盖该入口。必须与 {@link CORE_LOCKED_NAV_IDS} 保持一致（测试锁定）。
   */
  coreLocked?: boolean;
  /**
   * 该入口所属的可扩展槽（#2663 / T7 准备）：允许第三方在其所在位置**追加**入口
   * （不等于可覆盖本入口）。与 `coreLocked` 互斥，当前仅元数据，不改变渲染/排序/可见性。
   */
  extensionSlot?: NavExtensionSlot;
  /** 出现在哪些导航面 */
  surfaces: NavSurface[];
  /** surfaces 含 "workbench" 时必填 */
  workbenchGroup?: WorkbenchGroupId;
  /** surfaces 含 "home" 时必填 */
  homeSection?: HomeSectionId;
  /** 各面内排序键（仅在同面同分区内比较） */
  order?: Partial<Record<NavSurface, number>>;
  /** 首页卡片副标题 i18n key */
  descKey?: string;
  /** 移动端底栏角标来源（当前仅未读通知数） */
  badge?: "unread";
  /** 未完全成熟的新能力：true 时渲染 Preview 角标 */
  preview?: boolean;
  /**
   * 2026-12-06：仅 Tauri 桌面端可见（浏览器模式隐藏）。
   * 判定统一走 `lib/tauriRuntime.ts`，在各派生函数的模块门控里执行。
   */
  tauriOnly?: boolean;
}

/**
 * 工作台六组（顺序即渲染顺序）。
 *
 * 2026-10-22（用户反馈"30 个功能铺开，眼睛看花也找不到"）：由 4 组（9/9/7/5）拆成 6 组，
 * 每组 ≤6 项 —— 组内条目控制在一次扫视范围内，组名即"场景"，不必逐张读卡片。
 */
export const WORKBENCH_GROUPS_META: Array<{
  id: WorkbenchGroupId;
  labelKey: string;
}> = [
  { id: "modules", labelKey: "workbench.groupModules" },
  { id: "agent", labelKey: "workbench.groupAgent" },
  { id: "automation", labelKey: "workbench.groupAutomation" },
  { id: "capability", labelKey: "workbench.groupCapability" },
  { id: "connect", labelKey: "workbench.groupConnect" },
  { id: "observability", labelKey: "workbench.groupObservability" },
  { id: "content", labelKey: "workbench.groupContent" },
  { id: "personal", labelKey: "workbench.groupPersonal" },
];

/** 首页两区（顺序即渲染顺序） */
export const HOME_SECTIONS_META: Array<{
  id: HomeSectionId;
  titleKey: string;
}> = [
  { id: "module", titleKey: "home.modulesTitle" },
  { id: "tool", titleKey: "home.toolsTitle" },
];

/** 工作台入口路由（独立页面） */
export const WORKBENCH_PATH = "/workbench";

/**
 * 全部导航条目（唯一事实来源）。
 *
 * order 说明：`high` / `home` / `mobile` / `workbench` 分别独立编号，仅在同面内比较；
 * 首页还需按 homeSection 分区后再排序。
 */
export const CORE_NAV_ENTRIES: NavEntry[] = [
  // ── 高区 + 首页（模块卡） ────────────────────────────────
  {
    id: "home",
    labelKey: "nav.home",
    icon: HomeIcon,
    path: "/",
    surfaces: ["high"],
    order: { high: 10 },
  },
  {
    id: "chat",
    labelKey: "nav.chat",
    icon: ChatIcon,
    path: "/chat",
    moduleId: "chat",
    surfaces: ["high", "home", "mobile"],
    homeSection: "module",
    descKey: "home.card.chatDesc",
    order: { high: 20, home: 10, mobile: 20 },
  },
  {
    id: "projects",
    labelKey: "nav.projects",
    icon: DashboardIcon,
    path: "/projects",
    moduleId: "project",
    coreLocked: true,
    surfaces: ["high", "workbench", "home", "mobile"],
    workbenchGroup: "modules",
    homeSection: "module",
    descKey: "home.card.projectsDesc",
    order: { high: 30, workbench: 10, home: 20, mobile: 10 },
  },
  {
    id: "notebook-notes",
    labelKey: "notebookNotes.entry",
    icon: DocIcon,
    path: "/notes",
    extensionSlot: "modules",
    surfaces: ["high", "workbench"],
    workbenchGroup: "modules",
    order: { high: 40, workbench: 20 },
  },
  {
    id: "knowledge",
    labelKey: "nav.knowledge",
    icon: KnowledgeIcon,
    path: "/knowledge",
    moduleId: "knowledge",
    surfaces: ["high", "workbench", "home"],
    workbenchGroup: "modules",
    homeSection: "module",
    descKey: "home.card.knowledgeDesc",
    order: { high: 70, workbench: 50, home: 50 },
  },

  // ── 工作台「Agent」 ────────────────────────────────────
  {
    id: "wb-agent",
    labelKey: "nav.agentTasks",
    icon: UsersIcon,
    path: "/agent",
    coreLocked: true,
    surfaces: ["workbench"],
    workbenchGroup: "agent",
    order: { workbench: 10 },
  },
  {
    id: "wb-council",
    // T1：正名为「Agent 管理」（角色定义 + 运行态；理事会只是消费者之一）
    labelKey: "nav.agentManagement",
    icon: CouncilIcon,
    path: "/agent/roles",
    coreLocked: true,
    surfaces: ["workbench"],
    workbenchGroup: "agent",
    order: { workbench: 20 },
  },
  {
    id: "wb-agent-advanced",
    labelKey: "workbench.advanced",
    icon: SlidersIcon,
    path: "/agent/advanced",
    coreLocked: true,
    surfaces: ["workbench"],
    workbenchGroup: "agent",
    order: { workbench: 30 },
  },
  {
    // 2026-12-29：消融评测报告（P2-1 / #1821 报告面）
    id: "wb-evals",
    labelKey: "workbench.evals",
    icon: DashboardIcon,
    path: "/evals",
    extensionSlot: "modules",
    surfaces: ["workbench"],
    workbenchGroup: "agent",
    order: { workbench: 40 },
  },
  {
    id: "wb-cron",
    labelKey: "nav.cron",
    icon: CronIcon,
    path: "/cron",
    coreLocked: true,
    // 2026-12-03（Agent 治理）：定时任务 / 自动回复属「自动化」而非 Agent 定义；
    // `/loops` 已合并到本页（路由重定向）。
    surfaces: ["workbench"],
    workbenchGroup: "automation",
    order: { workbench: 10 },
  },
  {
    id: "wb-workflows",
    labelKey: "workbench.workflow",
    icon: SkillIcon,
    path: "/workflows",
    extensionSlot: "modules",
    surfaces: ["workbench"],
    workbenchGroup: "automation",
    order: { workbench: 15 },
  },
  {
    id: "wb-task-board",
    labelKey: "workbench.taskBoard",
    icon: DashboardIcon,
    path: "/task-board",
    extensionSlot: "modules",
    surfaces: ["workbench"],
    workbenchGroup: "automation",
    order: { workbench: 16 },
  },
  {
    id: "wb-autoreply",
    labelKey: "workbench.autoreply",
    icon: ChatIcon,
    path: "/autoreply",
    extensionSlot: "connector",
    // 2026-12-06（M3）：渠道入站预处理已接线（M1/M2），验收后恢复入口
    surfaces: ["workbench"],
    workbenchGroup: "automation",
    order: { workbench: 20 },
  },

  // ── 工作台「模型与能力」 ────────────────────────────────
  {
    id: "wb-models",
    labelKey: "model.title",
    icon: ModelIcon,
    path: "/models",
    coreLocked: true,
    surfaces: ["workbench"],
    workbenchGroup: "capability",
    order: { workbench: 110 },
  },
  {
    id: "wb-skills",
    labelKey: "skill.title",
    icon: SkillIcon,
    path: "/skills",
    coreLocked: true,
    surfaces: ["workbench"],
    workbenchGroup: "capability",
    order: { workbench: 120 },
  },
  {
    id: "wb-mcp",
    labelKey: "mcp.title",
    icon: McpIcon,
    path: "/market/mcp",
    coreLocked: true,
    surfaces: ["workbench"],
    workbenchGroup: "capability",
    order: { workbench: 130 },
  },
  {
    id: "wb-plugins",
    labelKey: "pluginMarket.title",
    icon: PluginIcon,
    path: "/market/plugins",
    coreLocked: true,
    surfaces: ["workbench"],
    workbenchGroup: "capability",
    order: { workbench: 140 },
  },
  {
    // 2026-10-22：终端从「可观测」移入本组 —— 它是"我能调用的执行面"，不是观测面
    id: "wb-terminal",
    labelKey: "workbench.terminal",
    icon: DevIcon,
    path: "/terminal",
    coreLocked: true,
    surfaces: ["workbench", "home"],
    workbenchGroup: "capability",
    homeSection: "tool",
    descKey: "home.card.terminalDesc",
    order: { workbench: 150, home: 60 },
  },
  // 2026-12-06：独立浏览器窗口（仅桌面端；浏览器模式下入口不出现）
  {
    id: "wb-browser",
    labelKey: "nav.browser",
    icon: LinkIcon,
    path: "/browser",
    extensionSlot: "modules",
    surfaces: ["workbench"],
    workbenchGroup: "capability",
    order: { workbench: 160 },
    tauriOnly: true,
  },

  // ── 工作台「接入与凭据」 ────────────────────────────────
  {
    id: "wb-channels",
    labelKey: "channels.title",
    icon: ChannelIcon,
    path: "/channels",
    coreLocked: true,
    surfaces: ["workbench"],
    workbenchGroup: "connect",
    order: { workbench: 210 },
  },
  {
    // 2026-10-22：从 `settings.*` 迁出 —— 该页只存在于工作台，名字应由工作台自己拥有
    id: "wb-permissions",
    labelKey: "workbench.permissions",
    icon: ShieldIcon,
    path: "/permissions",
    coreLocked: true,
    surfaces: ["workbench"],
    workbenchGroup: "connect",
    order: { workbench: 220 },
  },
  {
    id: "wb-apikeys",
    labelKey: "workbench.apiKeys",
    icon: KeyIcon,
    path: "/apikeys",
    coreLocked: true,
    surfaces: ["workbench"],
    workbenchGroup: "connect",
    order: { workbench: 230 },
  },
  {
    id: "wb-oauth",
    labelKey: "workbench.oauth",
    icon: LinkIcon,
    path: "/oauth",
    coreLocked: true,
    surfaces: ["workbench"],
    workbenchGroup: "connect",
    order: { workbench: 240 },
  },
  {
    id: "wb-dsh",
    labelKey: "nav.dshPlugins",
    icon: PluginIcon,
    path: "/workbench/dsh",
    coreLocked: true,
    surfaces: ["workbench"],
    workbenchGroup: "connect",
    order: { workbench: 250 },
  },

  // ── 工作台「内容与媒体」 + 首页 ──────────────────────────
  {
    // 4.1-1：办公/媒体曾自高区下沉到工作台；2026-12-22 按用户要求办公迁回高区
    // §4.3-6：补 moduleId，使"模块禁用/tier 不可见"在各导航面一致
    id: "wb-office",
    labelKey: "nav.office",
    icon: OfficeIcon,
    path: "/office",
    moduleId: "office",
    surfaces: ["high", "workbench", "home"],
    workbenchGroup: "modules",
    homeSection: "module",
    descKey: "home.card.officeDesc",
    order: { high: 50, workbench: 30, home: 30 },
  },
  {
    // 2026-12-22：媒体按用户要求自工作台迁回左侧高频区
    id: "wb-media",
    labelKey: "nav.media",
    icon: ImageIcon,
    path: "/media",
    moduleId: "media",
    surfaces: ["high", "workbench", "home"],
    workbenchGroup: "modules",
    homeSection: "module",
    descKey: "home.card.mediaDesc",
    order: { high: 60, workbench: 40, home: 40 },
  },
  {
    id: "wb-files",
    labelKey: "nav.files",
    icon: FileIcon,
    path: "/files",
    coreLocked: true,
    surfaces: ["workbench", "home"],
    workbenchGroup: "content",
    homeSection: "tool",
    descKey: "home.card.filesDesc",
    order: { workbench: 430, home: 50 },
  },
  {
    // 全路由审计（G.2-14）：/voice-stt 原为孤岛，按用户决策补入口
    // 2026-10-22：归「内容与媒体」（语音属媒体能力，且使每组 ≤6）
    id: "wb-voice-test",
    labelKey: "workbench.voiceTest",
    icon: MicIcon,
    path: "/voice-stt",
    extensionSlot: "modules",
    surfaces: ["workbench"],
    workbenchGroup: "content",
    order: { workbench: 440 },
  },
  {
    // 2026-10-22 补孤岛：/tts 此前**零入口**（路由存在、全仓无任何链接）⇒ 前端未暴露该能力
    // 名称取页面自身的 h2（`tts.pageTitle` = 「TTS 语音管理」），不另造一个叫法
    id: "wb-tts",
    labelKey: "tts.pageTitle",
    icon: WaveformIcon,
    path: "/tts",
    moduleId: "media",
    surfaces: ["workbench"],
    workbenchGroup: "content",
    order: { workbench: 450 },
  },
  {
    // 2026-10-22 补孤岛：/image 此前只能从聊天里"图像生成结果卡"进入（无导航入口）
    id: "wb-image",
    labelKey: "image.title",
    icon: ImageIcon,
    path: "/image",
    moduleId: "media",
    surfaces: ["workbench"],
    workbenchGroup: "content",
    order: { workbench: 460 },
  },

  // ── 工作台「可观测与安全」 + 首页 ────────────────────────
  {
    id: "wb-dashboard",
    labelKey: "nav.dashboard",
    icon: DashboardIcon,
    path: "/dashboard",
    coreLocked: true,
    surfaces: ["workbench", "home"],
    workbenchGroup: "observability",
    homeSection: "tool",
    descKey: "home.card.dashboardDesc",
    order: { workbench: 310, home: 30 },
  },
  {
    id: "wb-usage",
    labelKey: "workbench.usage",
    icon: DollarIcon,
    path: "/usage?tab=cost",
    coreLocked: true,
    surfaces: ["workbench", "home"],
    workbenchGroup: "observability",
    homeSection: "tool",
    descKey: "home.card.costDesc",
    order: { workbench: 320, home: 40 },
  },
  {
    id: "wb-logs",
    labelKey: "workbench.logs",
    icon: DocIcon,
    path: "/logs",
    coreLocked: true,
    surfaces: ["workbench"],
    workbenchGroup: "observability",
    order: { workbench: 330 },
  },
  {
    id: "wb-sandbox",
    labelKey: "workbench.sandbox",
    icon: DatabaseIcon,
    path: "/sandbox",
    coreLocked: true,
    surfaces: ["workbench"],
    workbenchGroup: "observability",
    order: { workbench: 340 },
  },
  {
    id: "wb-security",
    labelKey: "workbench.security",
    icon: ShieldIcon,
    path: "/security",
    coreLocked: true,
    surfaces: ["workbench"],
    workbenchGroup: "observability",
    order: { workbench: 350 },
  },
  {
    // 2026-10-22：后台任务状态从「自主任务」移入本组 —— 它是"看后台在跑什么"，属观测
    id: "wb-bg",
    labelKey: "nav.backgroundStatus",
    icon: CloudIcon,
    path: "/background-status",
    coreLocked: true,
    surfaces: ["workbench"],
    workbenchGroup: "observability",
    order: { workbench: 360 },
  },

  // ── 工作台「个人」 ──────────────────────────────────────
  {
    id: "wb-user",
    labelKey: "header.userCenter",
    icon: UsersIcon,
    path: "/user",
    coreLocked: true,
    surfaces: ["workbench"],
    workbenchGroup: "personal",
    order: { workbench: 510 },
  },
  {
    id: "wb-help",
    labelKey: "header.helpCenter",
    icon: BookOpenIcon,
    path: "/help",
    coreLocked: true,
    surfaces: ["workbench"],
    workbenchGroup: "personal",
    order: { workbench: 520 },
  },
  {
    id: "wb-liri",
    labelKey: "workbench.liri",
    icon: BuddyIcon,
    path: "/liri",
    extensionSlot: "personal",
    surfaces: ["workbench"],
    workbenchGroup: "personal",
    order: { workbench: 530 },
  },
  {
    id: "wb-buddy",
    labelKey: "workbench.buddy",
    icon: WaveformIcon,
    path: "/buddy",
    extensionSlot: "personal",
    surfaces: ["workbench"],
    workbenchGroup: "personal",
    order: { workbench: 550 },
  },

  // ── 首页「快捷工具」 + 移动端底栏 ────────────────────────
  {
    // A3：设置改为侧边抽屉打开（action 优先于 path 跳转；path 保留供 /settings 高亮）
    id: "settings",
    labelKey: "nav.settings",
    icon: SettingsIcon,
    path: "/settings",
    action: "openSettings",
    surfaces: ["home", "mobile"],
    homeSection: "tool",
    descKey: "home.card.settingsDesc",
    order: { home: 70, mobile: 50 },
  },

  // ── 移动端底栏（动作型） ────────────────────────────────
  {
    id: "notifications",
    labelKey: "header.notifications",
    icon: BellIcon,
    action: "openNotifications",
    surfaces: ["mobile"],
    badge: "unread",
    order: { mobile: 30 },
  },
  {
    id: "workbench",
    labelKey: "sidebar.workbench",
    icon: DashboardIcon,
    // 2026-10-22：底栏「工作台」改为直达目录页（原为弹 30 项抽屉）；
    // 与 `settings` 同款——`action` 优先，`path` 仅供底栏高亮
    path: WORKBENCH_PATH,
    action: "openWorkbench",
    surfaces: ["mobile"],
    order: { mobile: 40 },
  },
];

/** 兼容旧名：T7 起核心条目显式命名 CORE_NAV_ENTRIES；NAV_ENTRIES 只含 core（不含扩展）。 */
export const NAV_ENTRIES: NavEntry[] = CORE_NAV_ENTRIES;

/** T7：第三方扩展允许追加导航的位置（规格 §10.1） */
export const EXTENSIBLE_NAV_SLOTS: readonly NavExtensionSlot[] = [
  "modules",
  "observability-widget",
  "connector",
  "personal",
];

export interface NavExtensionAuditEvent {
  action: "register" | "reject" | "unregister";
  extensionId: string;
  entryId: string;
  reason?: string;
  at: number;
}

/** 扩展导航注册表（运行期动态追加；核心条目不可覆盖） */
class ExtensionNavRegistry {
  private entries = new Map<string, NavEntry>();
  private owners = new Map<string, string>();
  private paths = new Map<string, string>();
  private readonly coreIds = new Set(CORE_NAV_ENTRIES.map((e) => e.id));
  private readonly corePaths = new Set(
    CORE_NAV_ENTRIES.map((e) => e.path).filter((p): p is string => Boolean(p)),
  );

  readonly audit: NavExtensionAuditEvent[] = [];

  private reject(
    extensionId: string,
    entryId: string,
    reason: string,
  ): { ok: false; reason: string } {
    this.audit.push({
      action: "reject",
      extensionId,
      entryId,
      reason,
      at: Date.now(),
    });
    return { ok: false, reason };
  }

  register(
    extensionId: string,
    entry: NavEntry,
  ): { ok: true } | { ok: false; reason: string } {
    const ext = extensionId.trim();
    const id = entry.id?.trim();
    if (!ext) return this.reject(extensionId, entry.id, "missing_extension_id");
    if (!id) return this.reject(ext, entry.id, "missing_entry_id");
    if (!entry.moduleId?.trim()) {
      return this.reject(ext, id, "missing_module_id");
    }
    if (entry.coreLocked) return this.reject(ext, id, "core_locked");
    if (CORE_LOCKED_NAV_IDS.includes(id) || this.coreIds.has(id)) {
      return this.reject(ext, id, "core_id_conflict");
    }
    if (this.entries.has(id)) return this.reject(ext, id, "duplicate_id");
    const path = entry.path?.trim();
    if (path && (this.corePaths.has(path) || this.paths.has(path))) {
      return this.reject(ext, id, "core_path_conflict");
    }
    if (!entry.surfaces?.includes("workbench")) {
      return this.reject(ext, id, "workbench_surface_required");
    }
    if (
      entry.surfaces.some((s) => s === "high" || s === "mobile" || s === "home")
    ) {
      return this.reject(ext, id, "core_surface_not_allowed");
    }
    const group = entry.workbenchGroup;
    const slotByGroup: Partial<Record<WorkbenchGroupId, NavExtensionSlot>> = {
      modules: "modules",
      observability: "observability-widget",
      connect: "connector",
      personal: "personal",
    };
    const inferred = group ? slotByGroup[group] : undefined;
    const slot = entry.extensionSlot ?? inferred;
    if (!group || !inferred) {
      return this.reject(ext, id, "workbench_group_not_extensible");
    }
    if (!slot || !EXTENSIBLE_NAV_SLOTS.includes(slot)) {
      return this.reject(ext, id, "extension_slot_not_allowed");
    }
    if (entry.extensionSlot && inferred !== entry.extensionSlot) {
      return this.reject(ext, id, "extension_slot_group_mismatch");
    }
    const normalized: NavEntry = {
      ...entry,
      id,
      moduleId: entry.moduleId.trim(),
      extensionSlot: slot,
      surfaces: ["workbench"],
    };
    this.entries.set(id, normalized);
    this.owners.set(id, ext);
    if (path) this.paths.set(path, id);
    this.audit.push({
      action: "register",
      extensionId: ext,
      entryId: id,
      at: Date.now(),
    });
    return { ok: true };
  }

  registerMany(
    extensionId: string,
    entries: readonly NavEntry[],
  ): { accepted: string[]; rejected: Array<{ id: string; reason: string }> } {
    const accepted: string[] = [];
    const rejected: Array<{ id: string; reason: string }> = [];
    for (const entry of entries) {
      const result = this.register(extensionId, entry);
      if (result.ok) accepted.push(entry.id);
      else rejected.push({ id: entry.id, reason: result.reason });
    }
    return { accepted, rejected };
  }

  unregisterByExtension(extensionId: string): number {
    let removed = 0;
    for (const [id, owner] of [...this.owners.entries()]) {
      if (owner !== extensionId) continue;
      const entry = this.entries.get(id);
      this.entries.delete(id);
      this.owners.delete(id);
      if (entry?.path) this.paths.delete(entry.path);
      this.audit.push({
        action: "unregister",
        extensionId,
        entryId: id,
        at: Date.now(),
      });
      removed += 1;
    }
    return removed;
  }

  list(): NavEntry[] {
    return [...this.entries.values()];
  }

  clear(): void {
    this.entries.clear();
    this.owners.clear();
    this.paths.clear();
  }
}

export const extensionNavRegistry = new ExtensionNavRegistry();

/** T7：注册单个扩展导航条目（核心 id/path 冲突拒绝并写审计事件） */
export function registerExtensionNavEntry(
  extensionId: string,
  entry: NavEntry,
): { ok: true } | { ok: false; reason: string } {
  return extensionNavRegistry.register(extensionId, entry);
}

export function registerExtensionNavEntries(
  extensionId: string,
  entries: readonly NavEntry[],
): ReturnType<ExtensionNavRegistry["registerMany"]> {
  return extensionNavRegistry.registerMany(extensionId, entries);
}

export function unregisterExtensionNavEntries(extensionId: string): number {
  return extensionNavRegistry.unregisterByExtension(extensionId);
}

export function clearExtensionNavRegistry(): void {
  extensionNavRegistry.clear();
}

let extensionReplacedNavIds: ReadonlySet<string> = new Set();

/** W5：已启用官方扩展接管旧内置入口时隐藏对应 core 条目（避免重复入口）。 */
export function setExtensionReplacedNavIds(ids: Iterable<string>): void {
  extensionReplacedNavIds = new Set(ids);
}

/** 动态合并：core + 已安装扩展导航（渲染面统一从这里取）；支持变体领域裁剪 */
export function getAllNavEntries(): NavEntry[] {
  const env = (import.meta as unknown as { env?: Record<string, unknown> }).env;
  const flags = getVariantDropFlags(env);
  const core = CORE_NAV_ENTRIES.filter(
    (entry) =>
      !isNavEntryDroppedByVariant(entry.id, flags) &&
      !extensionReplacedNavIds.has(entry.id),
  );
  return [...core, ...extensionNavRegistry.list()];
}

export function listExtensionNavEntries(): NavEntry[] {
  return extensionNavRegistry.list();
}

/**
 * 核心锁定入口 id 名单（#2663 / T7 准备）。
 *
 * 第三方扩展不得占用这些 id（或同名 path）；后续 T8 校验器直接消费本常量。
 * 必须与 `NAV_ENTRIES` 中 `coreLocked: true` 的条目一一对应（测试锁定）。
 * 分类依据见规格 §9.2：控制面/宿主页（模型、扩展宿主、权限凭据、Agent 执行、
 * 观测审计、项目/文件边界、渠道框架、账号/帮助壳与调度器）不可被第三方替换。
 */
export const CORE_LOCKED_NAV_IDS: readonly string[] = [
  // 规格 §9.3 必须锁死的控制面
  "wb-models",
  "wb-mcp",
  "wb-plugins",
  "wb-permissions",
  "wb-apikeys",
  "wb-oauth",
  "wb-terminal",
  "wb-sandbox",
  "wb-security",
  "wb-dashboard",
  "wb-usage",
  "wb-logs",
  "wb-bg",
  "wb-agent",
  "wb-council",
  "wb-agent-advanced",
  "wb-skills",
  "projects",
  "wb-files",
  // 规格 §9.2 中同样归为 Kernel locked / Kernel framework 的宿主入口
  "wb-cron",
  "wb-channels",
  "wb-dsh",
  "wb-user",
  "wb-help",
];

/**
 * 某导航面的条目（已按该面 order 排序；未声明 order 视为 0，保持声明顺序）。
 *
 * ⚠️ **未做模块门控**，仅供本文件内部使用、不对外导出：所有对外派生函数
 * （`workbenchGroups` / `homeSections` / `mobileNavEntries` / `highFrequencyNavEntries`）
 * 都**强制接收**可见模块集合并于内部过门控，避免调用方遗漏。
 * （§4.3-6 曾因工作台派生漏门控，出现 base 档下首页隐藏「办公」而工作台仍显示。）
 */
function entriesForSurface(surface: NavSurface): NavEntry[] {
  return getAllNavEntries()
    .filter((e) => e.surfaces.includes(surface))
    .sort((a, b) => (a.order?.[surface] ?? 0) - (b.order?.[surface] ?? 0));
}

/**
 * 模块门控（唯一实现）：无 `moduleId` 恒可见；有 `moduleId` 需该模块在当前 tier 下已启用。
 */
function filterByEnabledModules(
  entries: NavEntry[],
  enabledModuleIds: ReadonlySet<string>,
): NavEntry[] {
  return entries.filter(
    (e) =>
      (!e.moduleId || enabledModuleIds.has(e.moduleId)) &&
      // 2026-12-06：桌面专属入口（如独立浏览器窗口）在浏览器模式下不出现
      (!e.tauriOnly || isTauriRuntime()),
  );
}

/** 由模块列表构造门控集合（避免各调用点各写 `new Set(...)`） */
export function toEnabledModuleIds(
  modules: ReadonlyArray<{ id: string }>,
): Set<string> {
  return new Set(modules.map((m) => m.id));
}

/** 工作台四组（组内按 order.workbench 排序；组顺序固定为 WORKBENCH_GROUPS_META） */
export function workbenchGroups(enabledModuleIds: ReadonlySet<string>): Array<{
  id: WorkbenchGroupId;
  labelKey: string;
  items: NavEntry[];
}> {
  const all = filterByEnabledModules(
    entriesForSurface("workbench"),
    enabledModuleIds,
  );
  return WORKBENCH_GROUPS_META.map((g) => ({
    id: g.id,
    labelKey: g.labelKey,
    items: all.filter((e) => e.workbenchGroup === g.id),
  }));
}

/** 首页两区（区内按 order.home 排序；区顺序固定为 HOME_SECTIONS_META） */
export function homeSections(enabledModuleIds: ReadonlySet<string>): Array<{
  id: HomeSectionId;
  titleKey: string;
  items: NavEntry[];
}> {
  const all = filterByEnabledModules(
    entriesForSurface("home"),
    enabledModuleIds,
  );
  return HOME_SECTIONS_META.map((s) => ({
    id: s.id,
    titleKey: s.titleKey,
    items: all.filter((e) => e.homeSection === s.id),
  }));
}

/** 移动端底栏条目（已过模块门控） */
export function mobileNavEntries(
  enabledModuleIds: ReadonlySet<string>,
): NavEntry[] {
  return filterByEnabledModules(entriesForSurface("mobile"), enabledModuleIds);
}

/** 默认高频区条目 id（按高区 order 排序） */
/** 固定在高频区、不参与自定义的入口（基础导航：首页 / 对话） */
export const FIXED_HIGH_FREQUENCY_IDS = ["home", "chat"] as const;

export function isFixedHighFrequencyId(id: string): boolean {
  return (FIXED_HIGH_FREQUENCY_IDS as readonly string[]).includes(id);
}

/** 默认可自定义高频区条目 id（按高区 order 排序；不含固定基础入口） */
export function defaultHighFrequencyIds(): string[] {
  return entriesForSurface("high")
    .map((entry) => entry.id)
    .filter((id) => !isFixedHighFrequencyId(id));
}

/** 高频区可选条目：高频区 + 工作台条目（排除固定基础入口，过模块门控） */
export function customizableNavEntries(
  enabledModuleIds: ReadonlySet<string>,
): NavEntry[] {
  return filterByEnabledModules(
    getAllNavEntries().filter(
      (entry) =>
        (entry.surfaces.includes("high") ||
          entry.surfaces.includes("workbench")) &&
        !isFixedHighFrequencyId(entry.id),
    ),
    enabledModuleIds,
  );
}

/**
 * 桌面高区条目（已过模块门控）
 * 固定入口（首页 / 对话）始终在最前，其后按用户选择顺序解析；
 * 未传 selectedIds 时保持默认高区。
 */
export function highFrequencyNavEntries(
  enabledModuleIds: ReadonlySet<string>,
  selectedIds?: readonly string[],
): NavEntry[] {
  const allHigh = entriesForSurface("high");
  if (selectedIds === undefined) {
    return filterByEnabledModules(allHigh, enabledModuleIds);
  }
  const fixedEntries = filterByEnabledModules(
    allHigh.filter((entry) => isFixedHighFrequencyId(entry.id)),
    enabledModuleIds,
  );
  const candidateMap = new Map(
    customizableNavEntries(enabledModuleIds).map((entry) => [entry.id, entry]),
  );
  const userEntries: NavEntry[] = [];
  const seen = new Set<string>();
  for (const id of selectedIds) {
    if (seen.has(id)) continue;
    const entry = candidateMap.get(id);
    if (!entry) continue;
    seen.add(id);
    userEntries.push(entry);
  }
  return [...fixedEntries, ...userEntries];
}
