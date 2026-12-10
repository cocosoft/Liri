/**
 * 工具接入端口（infra 层，2026-12-10，S5 期 4）
 *
 * **为什么需要**：`packages/tool-agent` 的 `agents_list` 需要 app 的
 * 「Agent 工具真身解析」（`tools/utils/resolveAgentToolInstance`，含 ToolManager 反向登记
 * 与包装器解包）；直接 import 会让包反向依赖 `app/src`（R00-001 / package-independence）。
 *
 * **注入方式**：`app/src/entrypoints/spiWiring.ts`（生产）与
 * `app/tests/setupProjectWorkspacePorts.ts`（测试 preload）注册同一映射。
 *
 * **未注册时** {@link getToolAccessPort} **抛错**（fail-closed）；可选能力面应先经
 * {@link hasToolAccessPort} 判断。
 */

/**
 * Agent 控制面能力（消费方只依赖这两个方法；不引 `tool-agent` 的类型以免反向依赖）。
 *
 * 与 `app/src/tools/utils/resolveAgentToolInstance.ts` 的鸭子类型判据保持一致。
 */
export interface AgentControlLike {
  getActiveAgents(): unknown;
  stopAgent?: unknown;
}

export interface ToolAccessPort {
  /** 取 AgentTool 真身；未注册 / 未加载 / 仍是包装器 ⇒ `null`（fail-closed） */
  resolveAgentToolInstance(): AgentControlLike | null;
  /**
   * 工具所属任务类别（`tools/toolCategories.ts` 的本应用白名单）。
   *
   * 返回 `misc` / `mcp` / 具体类别名等；类别枚举属 app，故契约只收窄为字符串。
   */
  getToolCategory(toolName: string): string;
}

let port: ToolAccessPort | null = null;

/** 注册实现（组合根调用；重复注册以最后一次为准，便于测试替换） */
export function registerToolAccessPort(next: ToolAccessPort): void {
  port = next;
}

/** 取实现；未注册 ⇒ 抛错（fail-closed，不静默降级） */
export function getToolAccessPort(): ToolAccessPort {
  if (!port) {
    throw new Error(
      'ToolAccessPort 未注册：请在 app 组合根（entrypoints/spiWiring.ts）' +
        '或测试 setup 中调用 registerToolAccessPort()。'
    );
  }
  return port;
}

/** 只读探测（不抛错；供可选能力面判断） */
export function hasToolAccessPort(): boolean {
  return port !== null;
}
