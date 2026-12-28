/**
 * ChatBootstrap 投影消息与依赖类型（P2 切片 11 / issue #1464 自 bootstrap.ts 抽出）
 */
import { unwrapNestedToolResultText } from '@openliri/infra/utils/toolContract';
import type { SessionGateway } from '@modules/session';
import type { Message } from '@modules/session/types/message.js';
import type { UnifiedMessage } from '@modules/session/types/UnifiedMessage';
import type { SessionCheckpoint } from '@modules/session/types/checkpoint';
import type { ChatSession } from '@modules/session/types/session.js';
import type { TAORLoop } from '@modules/query';
import type { TAORCheckpoint } from '@modules/query/types.js';
import type { ToolAwareClient } from '@modules/ai';
import type { SessionAccessFacade } from '../services/SessionAccessFacade';
import type { TokenBudgetController } from '@modules/tokenBudget';
/**
 * 投影消息（`UnifiedMessage`）→ 聊天消息（`Message`）。
 *
 * 2026-12-03（真机 `session_mx750bpp9ba2bf2918`）根因修复：此前这里**丢掉了
 * `lastEventSeq`** ⇒ 重启装载后的会话消息全部失去事件溯源版本戳 ⇒
 * `deriveCompactionFold` 收集不到被折叠 seq ⇒ 不写 `context/compaction` 事件，
 * 但投影压缩仍被提交（A-4 违背）⇒ 下次重启又从投影恢复全量历史，压缩被撤销、
 * 每轮重复压缩（实测：9 次 `compaction:applied`，`context/compaction` 事件 0 条；
 * 压缩后 311 条 → 崩溃恢复后回到 1167 条）。保留该字段即可让折叠重新可溯源。
 */
export function toChatMessageFromStored(
  sessionId: string,
  m: UnifiedMessage
): Message {
  let content: string;
  if (typeof m.content === 'string') {
    content = m.content;
  } else if (Array.isArray(m.content)) {
    const textBlocks = m.content.filter((b) => b.type === 'text');
    if (textBlocks.length > 0) {
      content = textBlocks
        .map((b) => (b as { type: 'text'; text: string }).text)
        .join('');
    } else {
      const toolResultBlock = m.content.find((b) => b.type === 'tool_result');
      const block = toolResultBlock as
        | { type: 'tool_result'; content?: unknown; value?: unknown }
        | undefined;
      content =
        typeof block?.content === 'string'
          ? block.content
          : typeof block?.value === 'string'
            ? block.value
            : '';
    }
  } else {
    content = '';
  }
  // 2026-12-05：历史重放可能把 tool_result 再包多层（`messages.jsonl` 已是嵌套串）。
  // 装载侧还原到最内层正文，避免嵌套 JSON 进入模型上下文；非 tool 角色不动。
  if (m.role === 'tool') {
    content = unwrapNestedToolResultText(content);
  }
  return {
    id: m.id,
    role: m.role,
    content,
    createdAt: new Date(m.timestamp),
    updatedAt: new Date(m.timestamp),
    sessionId,
    toolCallId: m.metadata?.toolCallId,
    metadata: m.metadata as Record<string, unknown> | undefined,
    blocks: m.blocks as unknown as Record<string, unknown>[] | undefined,
    tool_calls: m.metadata?.tool_calls,
    // 事件溯源版本戳：压缩折叠区间（deriveCompactionFold）的唯一依据，不得在装载时丢失
    lastEventSeq: m.lastEventSeq,
  } as Message;
}

/** 本模块所需的注入依赖（跨簇共享状态仍归宿主 `ChatManager` 所有，经 getter 访问） */
export interface ChatBootstrapDeps {
  /** 会话网关（初始化 / 列会话 / 取消息 / 回写） */
  getSessionGateway: () => SessionGateway;
  /** 会话投影表（与宿主共享同一 Map 实例） */
  getChatSessions: () => Map<string, ChatSession>;
  /** 会话访问门面（活跃度追踪 + 衍生状态回灌） */
  getSessionAccess: () => SessionAccessFacade;
  /** token 预算控制器（Durable Resume 完整性校验取当前用量） */
  getTokenBudget: () => TokenBudgetController;
  /** TAORLoop 工厂（Durable Resume 建循环并从检查点恢复） */
  getOrCreateTAORLoop: (sessionId: string) => TAORLoop;
  /** 全局 LLM client（可空；仅 `initialize` 触发其初始化） */
  getLlmClient: () => ToolAwareClient | undefined;
  /** Durable Resume 开关（原 `ChatManager.ENABLE_DURABLE_RESUME`） */
  isDurableResumeEnabled: () => boolean;
  /** `totalMessages` 重算落盘判据（宿主纯函数，勿在本模块重造） */
  shouldPersistRecalculatedTotal: (
    previous: number | undefined,
    recalculated: number
  ) => boolean;
  /** I2：会话检查点服务（启动期重建**流式链**的挂起登记） */
  getCheckpointService: () => {
    listCheckpoints(sessionId: string): Promise<SessionCheckpoint[]>;
  };
  /** I2：扫描 **batch 链**的 `budget_suspend` 检查点（生产 = `resumeManager.scanBudgetSuspends`） */
  scanBudgetSuspendCheckpoints: () => Promise<TAORCheckpoint[]>;
  /**
   * B3-3：**启动期装配**预算挂起的**唤醒端口**
   * （`DailyBudgetManager.onReliefApplied` 回调 + 协调器 resume handler）。
   *
   * 用途：修「服务重启后用户未先发任何消息就点放行 ⇒ 放行静默无效」——唤醒端口的注册点
   * （`ChatManager._ensureBudgetSuspendResumeInstalled`）原仅由 `sendMessage` / `streamMessage`
   * **惰性**触发 ⇒ 启动登记路径（本方法调用者 `resumeBudgetSuspends`）未装配时
   * `reliefAppliedListeners` 为空，放行被丢。此处于启动登记处一并装配。
   *
   * **幂等由宿主保证**（生产实现内以 `_budgetSuspendResumeWired` 至多装配一次）。
   */
  installBudgetSuspendResume: () => void;
}
