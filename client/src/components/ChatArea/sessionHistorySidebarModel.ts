/**
 * 会话历史侧栏纯模型：来源标签/时间分组/筛选文案常量与 sourceLabelOf（自 SessionHistorySidebar.tsx 拆出）。
 */

/**
 * 会话来源渠道 → 显示名称映射
 * 根据会话的 source 字段显示来源标签，如【QQ】【WeChat】
 * 品牌名（Web/QQ/WeChat/Slack 等）语言中立，保持字面量；需翻译的来源见下方键映射。
 */
export const SESSION_SOURCE_LABELS: Record<string, string> = {
  web: "Web",
  qq: "QQ",
  discord: "Discord",
  telegram: "Telegram",
  wechat: "WeChat",
  slack: "Slack",
  mcp: "MCP",
  api: "API",
  cli: "CLI",
  irc: "IRC",
  nostr: "Nostr",
};

/** 需翻译的来源名 → 文案键（i18n 残留收尾） */
export const SESSION_SOURCE_LABEL_KEYS: Record<string, string> = {
  wecom: "chat.sourceWecom",
  feishu: "chat.sourceFeishu",
  dingtalk: "chat.sourceDingtalk",
};

/** 时间分组标题的 i18n 键（key 与 `groupSessionsByTime` 输出一致） */
export const TIME_GROUP_LABEL_KEYS = {
  today: "chat.today",
  yesterday: "chat.yesterday",
  last7: "chat.last7Days",
  earlier: "chat.earlier",
} as const;

/** 置顶会话独立分组（跨时间分组保留置顶优先） */
export const PINNED_GROUP_KEY = "__pinned__";

/** 2026-12-07（P2-1）：筛选 chip 的文案键（键名避开状态机词汇表，见 lint:state-ratchet） */
export const FILTER_LABELS = {
  all: "chat.filterHistory",
  pinned: "chat.filterPinned",
  live: "chat.filterRunning",
  approval: "chat.filterPending",
  abnormal: "chat.filterAbnormal",
  archived: "chat.filterArchived",
  sidechat: "chat.filterSidechat",
} as const;

/**
 * 根据会话 source 获取来源显示标签
 * @returns 如 "【QQ】" 格式的标签文字，无 source 时返回空字符串
 */
/**
 * #2720：统一生成新会话默认标题（按钮/快捷键共用）。
 * 使用 chat.newSessionTitle（“新会话 {{n}}”），并基于现有标题递增跳过重名。
 */
export function buildNewSessionTitle(
  t: (key: string, options?: Record<string, unknown>) => string,
  existingTitles: Iterable<string | undefined>,
): string {
  const titles = [...existingTitles].filter(
    (title): title is string => typeof title === "string" && title.length > 0,
  );
  const used = new Set(titles);
  let n = titles.length + 1;
  let title = t("chat.newSessionTitle", { n });
  let guard = 0;
  while (used.has(title) && guard < 10000) {
    n += 1;
    title = t("chat.newSessionTitle", { n });
    guard += 1;
  }
  return title;
}

export function sourceLabelOf(
  source: string | undefined,
  t: (key: string) => string,
): string {
  if (!source) return "";
  const key = SESSION_SOURCE_LABEL_KEYS[source];
  const label = key ? t(key) : SESSION_SOURCE_LABELS[source];
  return label ? `【${label}】` : "";
}

export interface SessionHistorySidebarProps {
  /** 模块类型覆盖（缺省从 moduleContext 读取） */
  scopeModuleType?: import("@/stores/root-store/moduleContextSlice").ModuleType;
  /** 项目 ID 覆盖（仅 scopeModuleType === "project" 时有效） */
  scopeProjectId?: string;
  /** 当前项目的有序会话账本（Phase 0.D：优先按账本展示/排序） */
  scopeSessionIds?: readonly string[];
  /** 点击会话/新建会话后的导航基础路径 */
  basePath?: string;
}

/**
 * 从会话（含归档视图）中提取可用的分区列表（P2 切片 20 / issue #1623 抽出）。
 * 仅保留非空字符串 section，去重后按字典序排序。
 */
export function computeAvailableSections(
  sessions: readonly unknown[],
  archivedSessions: readonly unknown[],
): string[] {
  return Array.from(
    new Set(
      [...sessions, ...archivedSessions]
        .map((s) => (s as { section?: unknown }).section)
        .filter((v): v is string => typeof v === "string" && v.length > 0),
    ),
  ).sort((a, b) => a.localeCompare(b));
}
