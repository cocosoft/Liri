/**
 * 标签命令实现（#2513：会话标签读写走 `session.metadata.tags`，禁止硬编码 Mock）。
 *
 * 数据源唯一：会话 metadata 的 `tags` 字段（`systemPromptAssembly` 已消费同一字段），
 * 持久化委托 `ChatManager.persistSessionMetadata()` —— 不新建第二份标签存储。
 */
import type { CommandContext, CommandResult } from '@modules/commands';

interface TagSessionLike {
  id: string;
  title?: string;
  createdAt?: number | string;
  updatedAt?: number | string;
  metadata?: Record<string, unknown>;
}

interface TagChatManagerLike {
  getSessions?: () => TagSessionLike[];
  persistSessionMetadata?: (session: TagSessionLike) => Promise<void>;
}

function getChatManager(context: CommandContext): TagChatManagerLike | null {
  const cm = context.chatManager as TagChatManagerLike | undefined;
  if (!cm || typeof cm.getSessions !== 'function') return null;
  return cm;
}

function readSessionTags(session: TagSessionLike): string[] {
  const raw = session.metadata?.tags;
  return Array.isArray(raw)
    ? raw.filter(
        (t): t is string => typeof t === 'string' && t.trim().length > 0
      )
    : [];
}

function formatTime(value: number | string | undefined): string {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value).toISOString().slice(0, 10);
  }
  if (typeof value === 'string' && value.trim()) return value.slice(0, 10);
  return '-';
}

export default {
  async execute(args: string, context: CommandContext): Promise<CommandResult> {
    const parts = args.trim().split(/\s+/).filter(Boolean);
    const subcommand = parts[0] || 'list';

    switch (subcommand.toLowerCase()) {
      case 'list':
        return this.handleList(context);
      case 'add':
        return this.handleAdd(parts.slice(1), context);
      case 'remove':
        return this.handleRemove(parts.slice(1), context);
      case 'sessions':
        return this.handleSessions(parts[1], context);
      case 'help':
        return this.handleHelp();
      default:
        return this.handleHelp();
    }
  },

  async handleList(context: CommandContext): Promise<CommandResult> {
    const cm = getChatManager(context);
    if (!cm) {
      return {
        success: false,
        type: 'error',
        error: '无法访问聊天管理器',
      };
    }
    const counts = new Map<string, number>();
    for (const session of cm.getSessions?.() ?? []) {
      for (const tag of new Set(readSessionTags(session))) {
        counts.set(tag, (counts.get(tag) ?? 0) + 1);
      }
    }
    const tags = [...counts.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
    if (tags.length === 0) {
      return {
        success: true,
        type: 'text',
        message: '暂无会话标签（使用 /tag add <标签名> 为当前会话添加）',
        data: [],
      };
    }
    const table = tags
      .map((t) => `${t.name.padEnd(20)} ${t.count} 个会话`)
      .join('\n');
    return {
      success: true,
      type: 'text',
      message: `标签列表:\n\n${table}`,
      data: tags,
    };
  },

  async handleAdd(
    args: string[],
    context: CommandContext
  ): Promise<CommandResult> {
    const tagName = args[0]?.trim();
    if (!tagName) {
      return {
        success: false,
        type: 'error',
        error: '请提供标签名称',
        message: '用法: /tag add <标签名>',
      };
    }
    const cm = getChatManager(context);
    if (!cm) {
      return { success: false, type: 'error', error: '无法访问聊天管理器' };
    }
    if (!context.sessionId) {
      return { success: false, type: 'error', error: '当前没有活动会话' };
    }
    const session = (cm.getSessions?.() ?? []).find(
      (s) => s.id === context.sessionId
    );
    if (!session) {
      return {
        success: false,
        type: 'error',
        error: `未找到当前会话: ${context.sessionId}`,
      };
    }
    const tags = readSessionTags(session);
    if (tags.includes(tagName)) {
      return {
        success: true,
        type: 'text',
        message: `会话已包含标签 "${tagName}"`,
        data: { tagName, tags },
      };
    }
    const nextTags = [...tags, tagName];
    session.metadata = { ...(session.metadata ?? {}), tags: nextTags };
    try {
      await cm.persistSessionMetadata?.(session);
    } catch (error) {
      return {
        success: false,
        type: 'error',
        error: `标签持久化失败: ${(error as Error).message}`,
      };
    }
    context.onDone?.(`标签 ${tagName} 已添加`, { display: 'system' });
    return {
      success: true,
      type: 'text',
      message: `标签 "${tagName}" 已添加`,
      data: { tagName, tags: nextTags },
    };
  },

  async handleRemove(
    args: string[],
    context: CommandContext
  ): Promise<CommandResult> {
    const tagName = args[0]?.trim();
    if (!tagName) {
      return {
        success: false,
        type: 'error',
        error: '请提供标签名称',
        message: '用法: /tag remove <标签名>',
      };
    }
    const cm = getChatManager(context);
    if (!cm) {
      return { success: false, type: 'error', error: '无法访问聊天管理器' };
    }
    if (!context.sessionId) {
      return { success: false, type: 'error', error: '当前没有活动会话' };
    }
    const session = (cm.getSessions?.() ?? []).find(
      (s) => s.id === context.sessionId
    );
    if (!session) {
      return {
        success: false,
        type: 'error',
        error: `未找到当前会话: ${context.sessionId}`,
      };
    }
    const tags = readSessionTags(session);
    if (!tags.includes(tagName)) {
      return {
        success: false,
        type: 'error',
        error: `会话未使用标签 "${tagName}"`,
      };
    }
    const nextTags = tags.filter((t) => t !== tagName);
    session.metadata = { ...(session.metadata ?? {}), tags: nextTags };
    try {
      await cm.persistSessionMetadata?.(session);
    } catch (error) {
      return {
        success: false,
        type: 'error',
        error: `标签持久化失败: ${(error as Error).message}`,
      };
    }
    context.onDone?.(`标签 ${tagName} 已移除`, { display: 'system' });
    return {
      success: true,
      type: 'text',
      message: `标签 "${tagName}" 已移除`,
      data: { tagName, tags: nextTags },
    };
  },

  async handleSessions(
    tagName: string,
    context: CommandContext
  ): Promise<CommandResult> {
    if (!tagName) {
      return {
        success: false,
        type: 'error',
        error: '请提供标签名称',
        message: '用法: /tag sessions <标签名>',
      };
    }
    const cm = getChatManager(context);
    if (!cm) {
      return { success: false, type: 'error', error: '无法访问聊天管理器' };
    }
    const sessions = (cm.getSessions?.() ?? []).filter((s) =>
      readSessionTags(s).includes(tagName)
    );
    if (sessions.length === 0) {
      return {
        success: true,
        type: 'text',
        message: `标签 "${tagName}" 下暂无会话`,
        data: { tagName, sessions: [] },
      };
    }
    const rows = sessions
      .map(
        (s) =>
          `[${s.id}] ${s.title ?? '未命名会话'} (${formatTime(s.updatedAt ?? s.createdAt)})`
      )
      .join('\n');
    return {
      success: true,
      type: 'text',
      message: `标签 "${tagName}" 下的会话:\n\n${rows}`,
      data: {
        tagName,
        sessions: sessions.map((s) => ({
          id: s.id,
          name: s.title ?? '未命名会话',
          updatedAt: formatTime(s.updatedAt ?? s.createdAt),
        })),
      },
    };
  },

  async handleHelp(): Promise<CommandResult> {
    const help = `标签命令用法:

/tag list            - 列出所有标签
/tag add <标签名>    - 为当前会话添加标签
/tag remove <标签名>  - 移除当前会话标签
/tag sessions <标签名> - 按标签列出会话
/tag help            - 显示此帮助信息

示例:
  /tag list
  /tag add important
  /tag sessions work`;

    return {
      success: true,
      type: 'text',
      message: help,
    };
  },
};
