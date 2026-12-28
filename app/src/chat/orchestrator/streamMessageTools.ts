/**
 * 流式路径工具准备（自 streamMessageFlow.ts 抽出，降低行数棘轮压力）
 */
import type { ToolDefinition } from '@modules/ai';
import {
  filterToolSchemasByChatMode,
  resolveChatModePolicy,
} from '../chatModePolicy.js';
import type { ChatOrchestratorHost } from './ChatOrchestratorHost.js';

/**
 * 流式路径的**工具准备**（P1 收口，2026-11-05）：按会话 `chatMode` 裁剪后构建工具定义。
 *
 * 边界：只做"哪些工具对模型可见"的减法；权限判定（`PermissionChecker` / 审批 / 路径边界）
 * 完全不受影响 —— 被裁掉的工具即便被模型点名，也仍由权限链决定是否执行。
 */
export function prepareStreamTools(
  host: Pick<
    ChatOrchestratorHost,
    'getToolRegistry' | 'buildToolDefinitions' | 'recordToolsSnapshot'
  >,
  session: { id?: string; metadata?: unknown }
): { visibleSchemas: { name: string }[]; toolDefinitions: ToolDefinition[] } {
  const registry = host.getToolRegistry();
  const visibleSchemas = filterToolSchemasByChatMode(
    registry?.getToolSchemas() ?? [],
    resolveChatModePolicy(
      (session.metadata as Record<string, unknown> | undefined)?.['chatMode']
    )
  );
  // TR-12-B（2026-09-22）／§1.6 红线：本轮工具清单落事件，且必须是**过滤后**清单
  //（模型可见 ⇔ 已落盘）。空清单不落（与改造前同一条件）。
  if (session.id && visibleSchemas.length > 0) {
    host.recordToolsSnapshot(session.id, visibleSchemas);
  }
  return {
    visibleSchemas,
    // 注册表缺失 ⇒ 无工具可用（与改造前一致的告警分支由调用方处理）
    toolDefinitions: registry ? host.buildToolDefinitions(visibleSchemas) : [],
  };
}
