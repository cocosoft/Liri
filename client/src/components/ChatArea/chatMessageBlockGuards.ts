import type { Message, MessageBlock } from "../../types";
/**
 * 当消息没有 blocks 时，从 content 和 tool_calls 重建（兜底方案）
 * 每次 rebuildBlocksFromContent 已在 chatStore 中处理，此处仅作为最后防线
 */
export function buildFallbackBlocks(message: Message): MessageBlock[] {
  const newBlocks: MessageBlock[] = [];

  const groupId = "fb_" + message.id;

  if (message.content) {
    newBlocks.push({
      id: "fb_text_" + message.id,
      type: "text",
      content: message.content,
      isStreaming: false,
      groupId,
      // 兜底正文来自权威 content 字段：必须直接可见，不得被「过程旁白」折叠
      pinned: true,
    });
  }

  if (message.tool_calls && message.tool_calls.length > 0) {
    message.tool_calls.forEach((tc) => {
      newBlocks.push({
        id: "fb_tc_" + tc.id,
        type: "tool_call",
        content: "",
        toolCall: tc,
        isStreaming: false,
        groupId,
      });
    });
  }

  return newBlocks;
}

/**
 * 判断 block 是否属于「过程」块（思考 / 状态 / 工具调用）。
 *
 * 2026-11-24（用户反馈：以正文为准，思考与工具调用同一阶段内合并进树）：
 * 原实现只把 status / tool_call 视为过程块，思考块会把阶段切开 ——
 * 真实会话（`session_mwrf18pu00456e0f2b`）里一轮就有 20+ 个「思考」标题
 * 与 20+ 个工具组头交替出现。现在思考也并入同一阶段，由树统一收起。
 */
export function isProcessBlock(block: MessageBlock): boolean {
  return (
    block.type === "thinking" ||
    block.type === "status" ||
    block.type === "tool_call"
  );
}

/**
 * 高风险工具名单（默认走完整 ToolExecutionGroup 卡片，不降级为小标签）
 * 判断标准：有副作用（写文件/执行命令/删数据/外发请求）的工具必须让用户看清楚。
 * 低风险工具（读文件/搜索/查询类）走 ToolInlineTags 行内小标签 + 点击展开。
 */
const HIGH_RISK_TOOL_NAMES = new Set<string>([
  // Shell / 进程
  "Bash",
  "bash",
  "shell",
  "run_command",
  "RunCommand",
  "kill_process",
  "KillProcess",
  // 文件写
  "write_file",
  "Write",
  "edit_file",
  "Edit",
  "delete_file",
  "DeleteFile",
  "apply_patch",
  "ApplyPatch",
  "move_file",
  "rename_file",
  // 外部网络副作用（web_fetch 是只读但可能触发外部日志，保留观察）
  "web_fetch",
  "WebFetch",
  // MCP 外部桥接
  "mcp_call",
  "run_mcp",
]);

export function isHighRiskToolBlock(block: MessageBlock): boolean {
  if (block.type !== "tool_call" || !block.toolCall) return false;
  const name = block.toolCall.name ?? "";
  return HIGH_RISK_TOOL_NAMES.has(name);
}
