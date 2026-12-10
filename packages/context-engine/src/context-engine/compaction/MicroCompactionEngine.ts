/**
 * MicroCompactionEngine — Tier 1 微压缩（Phase 3）
 * 对标 PilotDeck MicroCompactionEngine
 *
 * 将超时（TTL 过期）的 tool_result 内容替换为占位符
 * 零 LLM 调用，O(n) 复杂度
 */
import type { ChatMessage } from '@openliri/infra/utils/aiContract';
import type { ToolName } from '@openliri/infra/constants/toolNames.generated';
import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('context:compaction:micro');

/**
 * 可微压缩工具（**真实注册名**；2026-09-29 P2-3/T2 起由 `satisfies readonly ToolName[]` **编译期校验**）
 *
 * 2026-09-26 修复（P3-2 顺查项③）：原清单抄的是 **CC 源码**的名字
 * （`read_file` / `Read` / `edit_file` / `write_file` / `Write` 等），而本仓**真实注册名**是
 * `file_read` / `file_edit` / `file_write`（见 `tools/FileReadTool` 等的 `name = '...'`）⇒
 * **文件类结果永不被微压缩**（上下文里最大的一类），只有同名偶合的 `bash`/`grep`/`glob`/`web_*` 生效。
 * 现改为**真实注册名**（判据来自工具类的声明，见 `tests/tools/toolNameLists.test.ts` 的守卫用例）。
 *
 * 导出仅为**防漂移守卫**可在用例里直接断言（对齐本仓 `appendWithinLimit` 等"供离线断言"的做法）。
 */
const COMPACTABLE_TOOL_NAME_LIST = [
  'file_read',
  'file_edit',
  'file_write',
  'bash',
  'grep',
  'glob',
  'web_search',
  'web_fetch',
] as const satisfies readonly ToolName[];

export const COMPACTABLE_TOOL_NAMES = new Set<string>(
  COMPACTABLE_TOOL_NAME_LIST
);

const MICROCOMPACT_CLEARED = '[Old tool result content cleared]';

export interface MicroCompactionInput {
  messages: ChatMessage[];
  /**
   * 保留最近 N 条工具结果（默认 8）。
   *
   * 2026-12-07（会话 `session_mxd9pwvi7a66313739`）：原默认 1 ⇒ 一旦进入 warn 阶段，
   * 除最后一条外的**全部**工具结果立即被清空，模型刚读到的内容随即丢失 → 反复重读
   * （同一文件 12 次）。提高到 8，给当前工作集留出可用窗口。
   */
  keepLatest?: number;
}

export interface MicroCompactionResult {
  messages: ChatMessage[];
  rewritten: number;
  toolCallIds: string[];
  applied: boolean;
}

/**
 * Tier 1 微压缩：将**最近 keepLatest 条之外**的可压缩 tool_result 替换为占位符。
 *
 * 注意（2026-12-07）：`ChatMessage` 没有 timestamp 字段，**无法按时间 TTL 判定**
 * （旧注释中的 `ttlMs` 从未生效）。本函数只按"最近 N 条"保护工作集。
 */
export function applyMicroCompaction(
  input: MicroCompactionInput
): MicroCompactionResult {
  const { messages, keepLatest = 8 } = input;

  const result: ChatMessage[] = [];
  const rewrittenToolCallIds: string[] = [];
  let rewrittenCount = 0;
  let recentResultsFound = 0;

  // 从 assistant 消息的 tool_calls 中建立 tool_call_id → name 映射
  // Claude API 的 tool_calls 使用 function.name 嵌套结构
  const aidToName = new Map<string, string>();
  for (const msg of messages) {
    if (
      msg.role === 'assistant' &&
      Array.isArray((msg as unknown as Record<string, unknown>).tool_calls)
    ) {
      for (const tc of (msg as unknown as Record<string, unknown>)
        .tool_calls as Array<{
        id?: string;
        name?: string;
        function?: { name?: string };
      }>) {
        // BUG-γ fix: ToolCall uses function.name (nested), not name (flat)
        const tcName = tc.function?.name || tc.name;
        if (tc.id && tcName) aidToName.set(tc.id, tcName);
      }
    }
  }

  // 从后往前找最近 keepLatest 条 tool_result 的位置
  const recentResultIndices = new Set<number>();
  for (
    let i = messages.length - 1;
    i >= 0 && recentResultsFound < keepLatest;
    i--
  ) {
    const msg = messages[i];
    if (
      msg.role === 'tool' ||
      (msg as unknown as Record<string, unknown>).tool_call_id
    ) {
      recentResultIndices.add(i);
      recentResultsFound++;
    }
  }

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];

    // 保留最近的结果不受影响
    if (recentResultIndices.has(i)) {
      result.push(msg);
      continue;
    }

    const toolCallId = (msg as unknown as Record<string, unknown>)
      .tool_call_id as string | undefined;
    // msg.name 在 tool result 消息上不一定存在（Claude API 无此字段）
    // 从 assistant 消息的 tool_calls 中查找对应的 tool name
    const toolName =
      ((msg as unknown as Record<string, unknown>).name as
        | string
        | undefined) ?? (toolCallId ? aidToName.get(toolCallId) : undefined);

    // 仅压缩可压缩工具的结果
    if (toolCallId && toolName && COMPACTABLE_TOOL_NAMES.has(toolName)) {
      // BUG-γ fix: ChatMessage has no timestamp field, skip age check.
      // keepLatest mechanism (recentResultIndices) already handles recency.
      result.push({
        ...msg,
        content: MICROCOMPACT_CLEARED,
      } as unknown as ChatMessage);
      rewrittenCount++;
      rewrittenToolCallIds.push(toolCallId);
      continue;
    }

    result.push(msg);
  }

  if (rewrittenCount > 0) {
    logger.info('compaction:triggered', {
      tier: 1,
      reason: 'keep_latest_window',
      rewrittenCount,
      messageCount: messages.length,
    });
  }

  return {
    messages: result,
    rewritten: rewrittenCount,
    toolCallIds: rewrittenToolCallIds,
    applied: rewrittenCount > 0,
  };
}
