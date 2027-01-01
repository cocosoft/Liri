// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.
/**
 * 记忆 MCP Server 入口 —— 通过 stdio 运行。
 *
 * 将 Liri 记忆系统暴露为标准 MCP 工具（对标报告 L2 短板补齐：开放接口）。
 * 任意支持 MCP 的客户端（如 dsh、Claude Code、Cline）均可接入：
 *
 *   {
 *     "mcpServers": {
 *       "liri-memory": {
 *         "command": "bun",
 *         "args": ["run", "app/src/entrypoints/mcp-memory.ts"]
 *       }
 *     }
 *   }
 *
 * 工具：
 *   - memory_write  写入一条长期记忆（持久化到记忆库）
 *   - memory_read   按 ID 读取记忆
 *   - memory_search 语义检索记忆（按相关性返回 top-N）
 */

import { timingSafeEqual } from 'node:crypto';
import { Server as McpServer } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  type CallToolResult,
  ListToolsRequestSchema,
  type ListToolsResult,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import {
  getMemoryManager,
  getMemoryWriteLockMetrics,
  MemoryType,
  RULE_MEMORY_TYPE,
} from '@openliri/infra/memory';
import type { MemoryMetadata } from '@openliri/infra/memory/types/MemoryMetadata';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('mcp:memory');

/** 记忆 MCP 工具清单 */
const MEMORY_TOOLS: Tool[] = [
  {
    name: 'memory_write',
    description:
      '写入一条长期记忆（持久化到记忆库，供后续跨会话语义检索）。当用户要求你记住某事、或出现值得长期保留的事实/偏好时调用。提供 `rule` 时按「规则笔记」写入（rule/whyTrue/evidenceSeqs/traps/testedAt），用于沉淀"失败→理论→验证→规则"的经验。',
    inputSchema: {
      type: 'object',
      properties: {
        content: { type: 'string', description: '记忆内容' },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: '标签（可选）',
        },
        rule: {
          type: 'string',
          description:
            '规则笔记：可执行的规则本身（提供即落 metadata.ruleNote，type 记为 rule）',
        },
        whyTrue: {
          type: 'string',
          description: '规则笔记：为什么成立（理论/依据，可选）',
        },
        evidenceSeqs: {
          type: 'array',
          items: { type: 'number' },
          description: '规则笔记：支持该规则的会话事件 seq（可选）',
        },
        traps: {
          type: 'array',
          items: { type: 'string' },
          description: '规则笔记：已知陷阱 / 反例（可选）',
        },
        testedAt: {
          type: 'string',
          description:
            '规则笔记：最近一次验证通过时间（ISO-8601；通常由维护期 Validate 写入）',
        },
      },
      required: ['content'],
    },
  },
  {
    name: 'memory_read',
    description: '按 ID 读取一条记忆的完整内容。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '记忆 ID' },
      },
      required: ['id'],
    },
  },
  {
    name: 'memory_delete',
    description: '按 ID 物理删除一条记忆（不可恢复；用于清理过期/错误记忆）。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '记忆 ID' },
      },
      required: ['id'],
    },
  },
  {
    name: 'memory_update',
    description:
      '按 ID 更新一条记忆的内容或标签（content 与 tags 至少提供一个；更新后保持原 id）。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '记忆 ID' },
        content: { type: 'string', description: '新的记忆内容（非空）' },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: '替换记忆标签列表（可选）',
        },
      },
      required: ['id'],
    },
  },
  {
    name: 'memory_list',
    description:
      '分页浏览记忆（按 type/tag 过滤，按更新时间倒序返回 id/name/type/tags/description/updatedAt）。',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: '每页条数（默认 20，最大 100）' },
        offset: { type: 'number', description: '偏移量（默认 0）' },
        type: { type: 'string', description: '按记忆类型过滤（可选）' },
        tag: { type: 'string', description: '按标签过滤（可选）' },
      },
    },
  },
  {
    name: 'memory_search',
    description:
      '语义检索记忆，按相关性返回 top-N 结果。当历史信息可能相关时调用，用相关结果回答。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索查询' },
        limit: { type: 'number', description: '返回条数上限（默认 5）' },
        scope: {
          type: 'string',
          enum: ['global', 'session', 'team', 'all', 'auto'],
          description:
            '检索范围（默认 global；session/all 建议同时提供 sessionId）',
        },
        sessionId: {
          type: 'string',
          description: 'scope 为 session/all/auto 时使用的会话 ID',
        },
        type: {
          type: 'string',
          description: '按记忆类型过滤（可选）',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'memory_stats',
    description:
      '读取记忆库统计与运行期可观测指标（总量/类型分布/近期数量/大小 + 写入丢弃、读取命中、检索命中、引用计数）。',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
];

// GitHub #560：所有工具 schema 追加可选 authToken（仅服务端配置令牌时必填）
for (const tool of MEMORY_TOOLS) {
  const schema = tool.inputSchema as {
    properties?: Record<string, unknown>;
  };
  schema.properties = {
    ...(schema.properties ?? {}),
    authToken: {
      type: 'string',
      description: '服务端配置 LIRI_MCP_MEMORY_AUTH_TOKEN 时必填',
    },
  };
}

/**
 * GitHub #560：MCP 共享令牌鉴权（LIRI_MCP_MEMORY_AUTH_TOKEN）。
 * 未配置时向后兼容放行；启用后所有工具调用必须携带匹配的 authToken。
 */
export function resolveMcpMemoryAuthToken(
  env: Record<string, string | undefined> = process.env
): string | null {
  const raw = env.LIRI_MCP_MEMORY_AUTH_TOKEN;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
}

export function assertMcpMemoryAccess(
  args: unknown,
  env: Record<string, string | undefined> = process.env
): void {
  const expected = resolveMcpMemoryAuthToken(env);
  if (!expected) return;
  const raw =
    args && typeof args === 'object'
      ? (args as Record<string, unknown>).authToken
      : undefined;
  const supplied = typeof raw === 'string' ? raw.trim() : '';
  if (supplied) {
    const a = Buffer.from(supplied, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length === b.length && timingSafeEqual(a, b)) return;
  }
  throw new Error(
    'MCP 记忆服务需要有效 authToken（服务端已配置 LIRI_MCP_MEMORY_AUTH_TOKEN）'
  );
}

/** 解析 memory_read/memory_delete 的 id 参数（GitHub #393） */
export function parseMemoryIdArg(args: unknown, toolName: string): string {
  const id =
    args && typeof args === 'object'
      ? (args as Record<string, unknown>).id
      : undefined;
  if (typeof id !== 'string' || !id.trim()) {
    throw new Error(`${toolName} 需要参数 id`);
  }
  return id.trim();
}

/** 格式化 memory_delete 结果（GitHub #393） */
export function formatMemoryDeleteResult(id: string, deleted: boolean): string {
  return deleted ? `已删除记忆: ${id}` : `未找到记忆: ${id}`;
}

export interface ParsedMemoryUpdateArgs {
  id: string;
  content?: string;
  tags?: string[];
}

/** 解析 memory_update 参数（GitHub #404）：content/tags 至少一个，非法输入明确报错 */
export function parseMemoryUpdateArgs(args: unknown): ParsedMemoryUpdateArgs {
  const id = parseMemoryIdArg(args, 'memory_update');
  const raw =
    args && typeof args === 'object' ? (args as Record<string, unknown>) : {};
  let content: string | undefined;
  if (raw.content !== undefined) {
    if (typeof raw.content !== 'string' || !raw.content.trim()) {
      throw new Error('memory_update content 不能为空');
    }
    content = raw.content;
  }
  let tags: string[] | undefined;
  if (raw.tags !== undefined) {
    if (!Array.isArray(raw.tags)) {
      throw new Error('memory_update tags 必须是字符串数组');
    }
    tags = raw.tags
      .filter((t): t is string => typeof t === 'string')
      .map((t) => t.trim())
      .filter(Boolean);
  }
  if (content === undefined && tags === undefined) {
    throw new Error('memory_update 至少需要 content 或 tags');
  }
  return {
    id,
    ...(content !== undefined ? { content } : {}),
    ...(tags !== undefined ? { tags } : {}),
  };
}

/** 格式化 memory_update 结果（GitHub #404） */
export function formatMemoryUpdateResult(id: string, updated: boolean): string {
  return updated ? `已更新记忆: ${id}` : `未找到记忆: ${id}`;
}

export interface ParsedMemoryListArgs {
  limit: number;
  offset: number;
  type?: string;
  tag?: string;
}

/** 解析 memory_list 参数（GitHub #486）：limit clamp 1..100、offset>=0 */
export function parseMemoryListArgs(args: unknown): ParsedMemoryListArgs {
  const raw =
    args && typeof args === 'object' ? (args as Record<string, unknown>) : {};
  const rawLimit =
    typeof raw.limit === 'number' && Number.isFinite(raw.limit)
      ? Math.floor(raw.limit)
      : 20;
  const limit = Math.min(100, Math.max(1, rawLimit));
  const rawOffset =
    typeof raw.offset === 'number' && Number.isFinite(raw.offset)
      ? Math.floor(raw.offset)
      : 0;
  const offset = Math.max(0, rawOffset);
  const type =
    typeof raw.type === 'string' && raw.type.trim()
      ? raw.type.trim()
      : undefined;
  const tag =
    typeof raw.tag === 'string' && raw.tag.trim() ? raw.tag.trim() : undefined;
  return {
    limit,
    offset,
    ...(type ? { type } : {}),
    ...(tag ? { tag } : {}),
  };
}

export interface MemoryListInput {
  id: string;
  updatedAt: Date;
  metadata: {
    name?: string;
    type?: string;
    tags?: string[];
    description?: string;
    expiresAt?: Date | string;
    deprecatedBy?: string;
  };
}

/** 构建 memory_list 返回（GitHub #486）：过滤可召回 + type/tag + updatedAt 倒序 + 分页 */
export function buildMemoryListPayload(
  memories: MemoryListInput[],
  args: ParsedMemoryListArgs,
  now: number = Date.now()
): {
  success: true;
  total: number;
  limit: number;
  offset: number;
  items: Array<{
    id: string;
    name: string;
    type: string;
    tags: string[];
    description: string;
    updatedAt: string;
  }>;
} {
  const filtered = memories
    .filter((memory) => {
      if (memory.metadata.deprecatedBy) return false;
      const expiresAt = memory.metadata.expiresAt
        ? new Date(memory.metadata.expiresAt).getTime()
        : NaN;
      if (Number.isFinite(expiresAt) && expiresAt <= now) return false;
      if (args.type && memory.metadata.type !== args.type) return false;
      if (args.tag && !(memory.metadata.tags ?? []).includes(args.tag)) {
        return false;
      }
      return true;
    })
    .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
  const page = filtered.slice(args.offset, args.offset + args.limit);
  return {
    success: true,
    total: filtered.length,
    limit: args.limit,
    offset: args.offset,
    items: page.map((memory) => ({
      id: memory.id,
      name: memory.metadata.name ?? memory.id,
      type: memory.metadata.type ?? 'unknown',
      tags: memory.metadata.tags ?? [],
      description: memory.metadata.description ?? '',
      updatedAt: memory.updatedAt.toISOString(),
    })),
  };
}

export function formatMemoryListText(payload: unknown): string {
  return JSON.stringify(payload, null, 2);
}

/** 格式化 memory_stats 工具返回（GitHub #384） */
export function formatMemoryStatsText(
  stats: {
    total: number;
    byType: Record<string, number | undefined>;
    recent: number;
    totalSize: number;
  },
  observability?: unknown,
  alerts?: unknown,
  relationGraph?: unknown,
  writeLock?: unknown
): string {
  return JSON.stringify(
    {
      success: true,
      stats: {
        ...stats,
        ...(observability !== undefined ? { observability } : {}),
        ...(alerts !== undefined ? { alerts } : {}),
        ...(relationGraph !== undefined ? { relationGraph } : {}),
        ...(writeLock !== undefined ? { writeLock } : {}),
      },
    },
    null,
    2
  );
}

export type McpMemorySearchScope =
  | 'global'
  | 'session'
  | 'team'
  | 'all'
  | 'auto';

export interface ParsedMemorySearchArgs {
  query: string;
  scope: McpMemorySearchScope;
  limit?: number;
  sessionId?: string;
  type?: string;
}

/** GitHub #465：MCP 只读模式（LIRI_MCP_MEMORY_READ_ONLY=1/true/yes/on 禁止写/改/删） */
export function isMcpMemoryReadOnly(
  env: Record<string, string | undefined> = process.env
): boolean {
  const raw = env.LIRI_MCP_MEMORY_READ_ONLY;
  if (typeof raw !== 'string') return false;
  return ['1', 'true', 'yes', 'on'].includes(raw.trim().toLowerCase());
}

export function assertMcpMemoryWriteAllowed(
  env: Record<string, string | undefined> = process.env
): void {
  if (isMcpMemoryReadOnly(env)) {
    throw new Error(
      'MCP 记忆服务处于只读模式（LIRI_MCP_MEMORY_READ_ONLY），禁止写入/修改/删除'
    );
  }
}

export const ALL_MCP_MEMORY_SCOPES: McpMemorySearchScope[] = [
  'global',
  'session',
  'team',
  'all',
  'auto',
];

/**
 * 解析 MCP 允许查询的 scope 集合（GitHub #420）：
 * - 未配置 `LIRI_MCP_MEMORY_ALLOWED_SCOPES` ⇒ 全部允许（向后兼容）；
 * - 已配置但无合法值 ⇒ fail-closed 仅允许 global；
 * - 非法项忽略、去重。
 */
export function resolveAllowedMcpScopes(
  env: Record<string, string | undefined> = process.env
): McpMemorySearchScope[] {
  const raw = env.LIRI_MCP_MEMORY_ALLOWED_SCOPES;
  if (raw === undefined || !raw.trim()) {
    return [...ALL_MCP_MEMORY_SCOPES];
  }
  const parsed = raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s): s is McpMemorySearchScope =>
      (ALL_MCP_MEMORY_SCOPES as string[]).includes(s)
    );
  const unique = Array.from(new Set(parsed));
  return unique.length > 0 ? unique : ['global'];
}

/**
 * 解析 MCP memory_search 参数（GitHub #349）：默认 scope=global 保持向后兼容；
 * 非法 scope / 空 query 给出明确错误，供 handler 与单测共用。
 */
export function parseMemorySearchArgs(
  args: unknown,
  allowedScopes: readonly McpMemorySearchScope[] = ALL_MCP_MEMORY_SCOPES
): ParsedMemorySearchArgs {
  const raw =
    args && typeof args === 'object' ? (args as Record<string, unknown>) : {};
  const query = typeof raw.query === 'string' ? raw.query.trim() : '';
  if (!query) {
    throw new Error('memory_search 需要字符串参数 query');
  }
  const rawScope =
    typeof raw.scope === 'string' && raw.scope.trim()
      ? raw.scope.trim().toLowerCase()
      : 'global';
  if (!ALL_MCP_MEMORY_SCOPES.includes(rawScope as McpMemorySearchScope)) {
    throw new Error(
      `memory_search scope 非法: ${rawScope}（可选 global/session/team/all/auto）`
    );
  }
  if (!allowedScopes.includes(rawScope as McpMemorySearchScope)) {
    throw new Error(
      `memory_search scope 不在允许范围: ${rawScope}（允许: ${allowedScopes.join('/')}）`
    );
  }
  const limit =
    typeof raw.limit === 'number' && Number.isFinite(raw.limit) && raw.limit > 0
      ? Math.floor(raw.limit)
      : undefined;
  const sessionId =
    typeof raw.sessionId === 'string' && raw.sessionId.trim()
      ? raw.sessionId.trim()
      : undefined;
  const type =
    typeof raw.type === 'string' && raw.type.trim()
      ? raw.type.trim()
      : undefined;
  return {
    query,
    scope: rawScope as McpMemorySearchScope,
    ...(limit !== undefined ? { limit } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(type ? { type } : {}),
  };
}

/** `memory_write` 参数（含可选规则笔记载荷） */
export interface MemoryWriteArgs {
  content?: string;
  tags?: string[];
  rule?: string;
  whyTrue?: string;
  evidenceSeqs?: number[];
  traps?: string[];
  testedAt?: string;
}

/**
 * 把 `memory_write` 参数转成记忆元数据（P2-2，2026-11-25）。
 *
 * 导出供单测直接断言（导入本模块不会启动 MCP Server）。
 * 提供 `rule` 时写入结构化规则笔记（`metadata.ruleNote`，type 记为 `rule`）；
 * `testedAt` 不可解析时抛错（避免静默写入坏数据）。
 */
export function buildMemoryWriteMetadata(
  args: MemoryWriteArgs,
  now: Date = new Date()
): MemoryMetadata {
  const content = args.content ?? '';
  const rule = args.rule?.trim();
  let ruleNote: MemoryMetadata['ruleNote'];

  if (rule) {
    let testedAt: Date | undefined;
    if (args.testedAt !== undefined) {
      const parsed = new Date(args.testedAt);
      if (Number.isNaN(parsed.getTime())) {
        throw new Error('memory_write 的 testedAt 不是合法时间');
      }
      testedAt = parsed;
    }
    ruleNote = {
      rule,
      whyTrue: args.whyTrue?.trim() || undefined,
      evidenceSeqs: Array.isArray(args.evidenceSeqs)
        ? args.evidenceSeqs.filter((n) => Number.isFinite(n))
        : undefined,
      traps: Array.isArray(args.traps)
        ? args.traps
            .filter((t): t is string => typeof t === 'string' && !!t.trim())
            .map((t) => t.trim())
        : undefined,
      testedAt,
    };
  }

  // GitHub #932：tags 运行时校验与归一化（与 memory_update 同口径）
  let tags: string[] | undefined;
  if (args.tags !== undefined) {
    if (!Array.isArray(args.tags)) {
      throw new Error('memory_write 的 tags 必须是字符串数组');
    }
    tags = args.tags
      .filter((t): t is string => typeof t === 'string')
      .map((t) => t.trim())
      .filter(Boolean);
  }

  return {
    name: content.length > 40 ? `${content.slice(0, 40)}…` : content,
    description: rule ? 'MCP 写入的规则笔记' : 'MCP 写入的长期记忆',
    type: rule ? RULE_MEMORY_TYPE : MemoryType.USER_FACT,
    createdAt: now,
    updatedAt: now,
    tags,
    source: 'mcp',
    ruleNote,
  };
}

/**
 * 格式化 memory_search 召回结果（D-P1，2026-09-02）：
 *  - 排序消歧：type=session_summary（阶段摘要）置顶；type=conversation（tags
 *    auto-extracted，原始对话摘录）后置——命中同一结论时摘要优先（接入文档 §3.2）
 *  - 命中标注：会话阶段摘要附"来源会话/区间"定位提示（区间在 content 尾部 [来源] 行）
 * 召回层不按 type 隔离（v5 P0-⑦），消歧只发生在展示层。
 */
export function formatMemorySearchResults(
  results: Array<{
    id: string;
    content: string;
    metadata: {
      type?: string;
      name?: string;
      sessionId?: string;
      tags?: string[];
    };
  }>
): string {
  if (results.length === 0) return '未找到相关记忆';
  const rank = (m: (typeof results)[number]): number => {
    if (m.metadata.type === 'session_summary') return 0;
    if (m.metadata.tags?.includes('auto-extracted')) return 2;
    return 1;
  };
  const ranked = [...results].sort((a, b) => rank(a) - rank(b));
  return ranked
    .map((m) => {
      const isSummary = m.metadata.type === 'session_summary';
      const isRawChat =
        !isSummary && m.metadata.tags?.includes('auto-extracted');
      const head = isSummary
        ? `[会话阶段摘要 · 会话 ${m.metadata.sessionId ?? '未知'}]`
        : isRawChat
          ? '[原始对话摘录（优先参考上面的阶段摘要）]'
          : '';
      const preview =
        m.content.length > 300 ? `${m.content.slice(0, 300)}…` : m.content;
      // GitHub #106：稳定 id 必须出现在结果里，调用方才能用 id 调 memory_read。
      // 有 name 时也不能用 name 顶掉 id（同名记忆会无法回读）。
      const idLabel = `id: ${m.id || '未知'}`;
      const title = m.metadata.name
        ? `${m.metadata.name} (${idLabel})`
        : idLabel;
      return `${head}${head ? ' ' : ''}${title}\n${preview}`;
    })
    .join('\n\n');
}

/**
 * 启动记忆 MCP Server（stdio）。
 */
export async function startMemoryMCPServer(): Promise<void> {
  const memoryManager = getMemoryManager();

  const server = new McpServer(
    {
      name: 'Liri/memory',
      version: '1.0.0',
    },
    {
      capabilities: {
        tools: {},
      },
    }
  );

  server.setRequestHandler(
    ListToolsRequestSchema,
    async (): Promise<ListToolsResult> => ({
      tools: MEMORY_TOOLS,
    })
  );

  server.setRequestHandler(
    CallToolRequestSchema,
    async ({ params: { name, arguments: args } }): Promise<CallToolResult> => {
      try {
        assertMcpMemoryAccess(args);
        switch (name) {
          case 'memory_write': {
            assertMcpMemoryWriteAllowed();
            const writeArgs = (args ?? {}) as MemoryWriteArgs;
            const { content } = writeArgs;
            if (!content || typeof content !== 'string') {
              throw new Error('memory_write 需要字符串参数 content');
            }
            const metadata = buildMemoryWriteMetadata(writeArgs);
            const memory = await memoryManager.createMemory({
              content,
              metadata,
            });
            return {
              content: [
                {
                  type: 'text',
                  text: `记忆写入成功: ${memory.id}`,
                },
              ],
            };
          }

          case 'memory_read': {
            const { id } = (args ?? {}) as { id?: string };
            if (!id) throw new Error('memory_read 需要参数 id');
            const memory = await memoryManager.getMemory(id);
            return {
              content: [
                {
                  type: 'text',
                  text: memory
                    ? JSON.stringify(memory, null, 2)
                    : `未找到记忆: ${id}`,
                },
              ],
            };
          }

          case 'memory_delete': {
            assertMcpMemoryWriteAllowed();
            const id = parseMemoryIdArg(args, 'memory_delete');
            const existing = await memoryManager.getMemory(id);
            if (!existing) {
              return {
                content: [
                  {
                    type: 'text',
                    text: formatMemoryDeleteResult(id, false),
                  },
                ],
              };
            }
            await memoryManager.deleteMemory(id);
            return {
              content: [
                {
                  type: 'text',
                  text: formatMemoryDeleteResult(id, true),
                },
              ],
            };
          }

          case 'memory_update': {
            assertMcpMemoryWriteAllowed();
            const parsed = parseMemoryUpdateArgs(args);
            const existing = await memoryManager.getMemory(parsed.id);
            if (!existing) {
              return {
                content: [
                  {
                    type: 'text',
                    text: formatMemoryUpdateResult(parsed.id, false),
                  },
                ],
              };
            }
            await memoryManager.updateMemory(parsed.id, {
              ...(parsed.content !== undefined
                ? { content: parsed.content }
                : {}),
              ...(parsed.tags !== undefined
                ? {
                    metadata: { ...existing.metadata, tags: parsed.tags },
                  }
                : {}),
            });
            return {
              content: [
                {
                  type: 'text',
                  text: formatMemoryUpdateResult(parsed.id, true),
                },
              ],
            };
          }

          case 'memory_list': {
            const parsed = parseMemoryListArgs(args);
            const all = await memoryManager.getAllMemories();
            const payload = buildMemoryListPayload(all, parsed);
            return {
              content: [{ type: 'text', text: formatMemoryListText(payload) }],
            };
          }

          case 'memory_search': {
            const parsed = parseMemorySearchArgs(
              args,
              resolveAllowedMcpScopes()
            );
            // P1-2（2026-11-25）：与 `recall_memory` 共用同一检索实现
            const { searchMemory } =
              await import('@modules/tools/memorySearchService.js');
            const {
              hits,
              scope: effectiveScope,
              fallbackReasons,
              degraded,
              mode,
              degradedReasons,
            } = await searchMemory({
              scope: parsed.scope,
              query: parsed.query,
              ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
              ...(parsed.sessionId ? { sessionId: parsed.sessionId } : {}),
              ...(parsed.type ? { type: parsed.type } : {}),
            });
            const results = hits.map((hit) => ({
              id: hit.id ?? '',
              content: hit.content,
              metadata: {
                type: hit.type,
                name: hit.name,
                sessionId: hit.sessionId,
                tags: hit.tags,
              },
            }));
            const text = formatMemorySearchResults(results);
            const metaParts = [`scope: ${effectiveScope}`];
            if (fallbackReasons.length > 0) {
              metaParts.push(`fallback: ${fallbackReasons.join(',')}`);
            }
            if (degraded) {
              metaParts.push('degraded: true');
              if (mode) metaParts.push(`mode: ${mode}`);
              if (degradedReasons?.length) {
                metaParts.push(`reasons: ${degradedReasons.join(',')}`);
              }
            }
            const metaPrefix =
              metaParts.length > 1 ? `[${metaParts.join(' | ')}]\n` : '';
            return {
              content: [
                {
                  type: 'text',
                  text: `${metaPrefix}${text}`,
                },
              ],
            };
          }

          case 'memory_stats': {
            const stats = await memoryManager.getMemoryStats();
            const obsManager = memoryManager as unknown as {
              getMemoryObservability?: () => unknown;
              getMemoryObservabilityAlerts?: () => unknown;
              getMemoryRelationGraphStats?: () => unknown;
            };
            const observability = obsManager.getMemoryObservability?.();
            const alerts = obsManager.getMemoryObservabilityAlerts?.();
            const relationGraph = obsManager.getMemoryRelationGraphStats?.();
            const writeLock = getMemoryWriteLockMetrics();
            return {
              content: [
                {
                  type: 'text',
                  text: formatMemoryStatsText(
                    stats,
                    observability,
                    alerts,
                    relationGraph,
                    writeLock
                  ),
                },
              ],
            };
          }

          default:
            return {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: `未知工具: ${name}`,
                },
              ],
            };
        }
      } catch (error) {
        const e = error instanceof Error ? error : new Error(String(error));
        logger.error('记忆 MCP 工具执行失败', { tool: name, error: e });
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: e.message,
            },
          ],
        };
      }
    }
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
  logger.info('Liri/memory MCP server 已启动（stdio）');
}

// 直接以脚本运行时启动（bun run app/src/entrypoints/mcp-memory.ts）
if (import.meta.main) {
  startMemoryMCPServer().catch((error: unknown) => {
    // eslint-disable-next-line no-console -- MCP server entrypoint，Logger 可能未初始化
    console.error('Liri/memory MCP Server 启动失败:', error);
    process.exit(1);
  });
}
