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
 * EventBasedStreamAggregator — M3 流式事件聚合器
 *
 * 职责：维护本地 events[]，从 StreamChunk 派生 LiriEvent 并追加。
 * 渲染时调用 deriveConversationBlocks(events) 重派生 Message[]。
 *
 * 与旧 ChronologicalBlockBuilder 的区别：
 *  - 旧：维护可变 blocks[]，直接操作 block 对象
 *  - 新：维护 events[]，通过纯函数派生 blocks
 *
 * 流式视图 = 回放视图：
 *  - 流式中：appendChunk → getEvents → deriveConversationBlocks → 渲染
 *  - 回放时：loadConversation → getEvents → deriveConversationBlocks → 渲染
 *  - 两条路径共享 deriveConversationBlocks，结果一致
 */

import type { LiriEvent, Message } from "@/types";
import type { StreamChunk } from "@/services/chatService";
import type { LiveTurnSnapshot } from "@/services/trajectoryService";
import { createLogger } from "@/utils/logger";
import { IncrementalDeriver } from "../deriveConversationBlocks";
// 2026-11-12：审批等待收尾提示不进流式正文（改由审批卡片承载）
import { stripAwaitingApprovalNotice } from "@shared/types";

const logger = createLogger("stores:chat:aggregator");

export class EventBasedStreamAggregator {
  /** 本地 events[]（按 seq 升序） */
  private events: LiriEvent[] = [];
  /** 当前 tailSeq（用于分配新 seq） */
  private tailSeq: number = 0;
  /** 当前 turn 编号 */
  private turn: number = 0;
  /** 当前 turn 是否已开启（用于避免重复 turn/start） */
  private turnStarted: boolean = false;
  /** toolCall seq → toolCallId 映射（用于 tool/result 配对） */
  private toolCallSeqMap: Map<number, string> = new Map();
  /** sessionId */
  private sessionId: string = "";
  /** M4：流式场景指定的 assistant message id（覆盖派生产物的 asst_${seq} 自动生成） */
  private assistantMessageId: string | undefined;
  /** P2-1：增量派生器（懒创建，init 重置基线后丢弃旧实例） */
  private deriver: IncrementalDeriver | null = null;
  /**
   * P1（2026-11-03）：流末 usage 块带来的主循环终止判定（后端 `__pyapp_termination_reason`）。
   *
   * 终止判定随 usage/finish 块先到、`[DONE]` 的 done 块后到 ⇒ 先暂存，收尾时并入 `turn/end`，
   * 使当轮流式视图与刷新后的事件回放**同一口径**（不必等重载才看到"为什么停下"）。
   */
  private pendingTerminationReason: string | undefined;
  /** 服务端提供的当前 turn live 投影快照；仅在当前流生命周期内维护 */
  private liveTurnSnapshot: LiveTurnSnapshot | null = null;

  /**
   * 初始化：从后端拉取已有 events 作为基线
   * 避免流式新增事件与历史事件 seq 冲突
   */
  async init(
    events: LiriEvent[],
    sessionId: string,
    options?: {
      assistantMessageId?: string;
      liveTurnSnapshot?: LiveTurnSnapshot | null;
    },
  ): Promise<void> {
    this.events = [...events];
    this.sessionId = sessionId;
    this.assistantMessageId = options?.assistantMessageId;
    this.liveTurnSnapshot = options?.liveTurnSnapshot
      ? {
          turnId: options.liveTurnSnapshot.turnId,
          status: options.liveTurnSnapshot.status,
          items: options.liveTurnSnapshot.items.map((item) => ({ ...item })),
        }
      : null;
    this.tailSeq = events.length > 0 ? events[events.length - 1].seq : 0;
    this.toolCallSeqMap.clear();
    // P2-1：基线 events 更换，丢弃增量派生器（下次 deriveMessages 重建）
    this.deriver = null;
    this.turnStarted = false;
    this.turn = 0;
    this.pendingTerminationReason = undefined;
    // 重建 toolCallSeqMap 和 turn 状态
    for (const event of events) {
      if (event.type === "assistant/tool_call") {
        const data = event.data as { toolCallId: string };
        this.toolCallSeqMap.set(event.seq, data.toolCallId);
      }
      if (event.type === "turn/start") {
        const data = event.data as { turn: number };
        this.turn = Math.max(this.turn, data.turn);
        this.turnStarted = true;
      }
      if (event.type === "turn/end") {
        this.turnStarted = false;
      }
    }
  }

  /**
   * 追加事件（本地）
   * seq 自动分配为 tailSeq + 1
   */
  appendEvent(event: Omit<LiriEvent, "seq" | "time" | "sessionId">): LiriEvent {
    const fullEvent: LiriEvent = {
      ...event,
      seq: this.tailSeq + 1,
      time: Date.now(),
      sessionId: this.sessionId,
    } as LiriEvent;

    // 维护 toolCallSeqMap
    if (fullEvent.type === "assistant/tool_call") {
      const data = fullEvent.data as { toolCallId: string };
      this.toolCallSeqMap.set(fullEvent.seq, data.toolCallId);
    }

    this.events.push(fullEvent);
    this.tailSeq = fullEvent.seq;
    this.applyEventToLiveSnapshot(fullEvent);
    return fullEvent;
  }

  private trimLiveSnapshotItems(): void {
    if (!this.liveTurnSnapshot) return;
    while (this.liveTurnSnapshot.items.length > 200) {
      this.liveTurnSnapshot.items.shift();
    }
  }

  private applyEventToLiveSnapshot(event: LiriEvent): void {
    if (!this.liveTurnSnapshot) return;
    const maxTextChars = 20_000;
    const maxToolOutputChars = 20_000;
    const data = (event.data ?? {}) as Record<string, unknown>;
    if (event.type === "turn/start") {
      this.liveTurnSnapshot = null;
      return;
    }
    if (event.type === "turn/end") {
      this.liveTurnSnapshot = null;
      return;
    }
    if (event.type === "assistant/text" || event.type === "assistant/text-batch") {
      const messageId =
        typeof data.messageId === "string" ? data.messageId : undefined;
      if (!messageId) return;
      let item = this.liveTurnSnapshot.items.find((i) => i.id === messageId);
      if (!item) {
        item = {
          id: messageId,
          role: "assistant",
          content: "",
          completed: false,
        };
        this.liveTurnSnapshot.items.push(item);
      }
      if (data.replace === true) item.content = "";
      if (typeof data.content === "string") {
        item.content = (item.content + data.content).slice(0, maxTextChars);
      }
      this.trimLiveSnapshotItems();
      return;
    }
    if (event.type === "assistant/tool_call") {
      const toolCallId =
        typeof data.toolCallId === "string" ? data.toolCallId : undefined;
      if (!toolCallId) return;
      const itemId = `tool:${toolCallId}`;
      let item = this.liveTurnSnapshot.items.find((i) => i.id === itemId);
      if (!item) {
        item = {
          id: itemId,
          role: "assistant",
          content: "",
          toolCallId,
          completed: false,
        };
        this.liveTurnSnapshot.items.push(item);
      }
      if (typeof data.name === "string") item.toolName = data.name;
      this.trimLiveSnapshotItems();
      return;
    }
    if (event.type === "tool/result") {
      const toolCallId =
        typeof data.toolCallId === "string" ? data.toolCallId : undefined;
      if (!toolCallId) return;
      const itemId = `tool:${toolCallId}`;
      let item = this.liveTurnSnapshot.items.find((i) => i.id === itemId);
      if (!item) {
        item = {
          id: itemId,
          role: "tool",
          content: "",
          toolCallId,
          completed: false,
        };
        this.liveTurnSnapshot.items.push(item);
      }
      let resultText = "";
      if (typeof data.result === "string") resultText = data.result;
      else if (data.result !== undefined) {
        try {
          resultText = JSON.stringify(data.result) ?? String(data.result);
        } catch {
          // @ignore-catch — 循环引用等不可序列化结果降级为 String，与 server 投影一致
          resultText = String(data.result);
        }
      }
      item.result = resultText.slice(0, maxToolOutputChars);
      item.completed = true;
      this.trimLiveSnapshotItems();
      return;
    }
    if (event.type === "tool/canceled") {
      const toolCallId =
        typeof data.toolCallId === "string" ? data.toolCallId : undefined;
      if (!toolCallId) return;
      const item = this.liveTurnSnapshot.items.find(
        (i) => i.id === `tool:${toolCallId}` || i.toolCallId === toolCallId,
      );
      if (item) item.completed = true;
      return;
    }
    if (event.type === "user/message") {
      const messageId =
        typeof data.messageId === "string" ? data.messageId : undefined;
      if (!messageId) return;
      let item = this.liveTurnSnapshot.items.find((i) => i.id === messageId);
      if (!item) {
        item = {
          id: messageId,
          role: "user",
          content: "",
          completed: true,
        };
        this.liveTurnSnapshot.items.push(item);
      }
      if (typeof data.content === "string") {
        item.content = data.content.slice(0, maxTextChars);
      }
      item.completed = true;
      this.trimLiveSnapshotItems();
    }
  }

  getLiveTurnSnapshot(): LiveTurnSnapshot | null {
    if (!this.liveTurnSnapshot) return null;
    return {
      turnId: this.liveTurnSnapshot.turnId,
      status: this.liveTurnSnapshot.status,
      items: this.liveTurnSnapshot.items.map((item) => ({ ...item })),
    };
  }

  /**
   * 从 StreamChunk 派生事件并追加
   * 映射表见 M3 方案 §3.2
   */
  appendChunk(chunk: StreamChunk): void {
    switch (chunk.type) {
      case "text": {
        // 2026-11-12：等待审批的收尾提示**不进流式正文** —— 它会先闪现再被渲染期剥离，
        // 造成"审批已处理但仍提示等待"的错觉；提示已由审批卡片在 pending 时承载。
        // 该提示可能与其他收尾原因并列（`⏸ …\n\n（同时检测到…）`）⇒ 先剥离，剥完无正文才整块丢弃。
        //
        // 2026-11-21 根因修复（真机块文本空白丢失）：原判据 `stripped.trim() === ""` 会把
        // **纯空白正文帧**（换行 `\n\n` / 缩进 / 空格）一并丢弃 —— provider 按 token/行分片时，
        // 结构性空行与中英文间空格恰好落在独立分片里 ⇒ 派生块被压平（`## 标题` → `##标题`、
        // 围栏闭合行被吞）。只丢弃"**原本含审批提示**、剥离后为空"的帧；纯空白是正文，必须保留。
        if (!chunk.content) break;
        const stripped = stripAwaitingApprovalNotice(chunk.content);
        if (stripped === "" && stripped !== chunk.content) break;
        // 流式开始时自动追加 turn/start（如果未开启）
        if (!this.turnStarted) {
          this.startTurn();
        }
        this.appendEvent({
          type: "assistant/text",
          // G12：透传 chunk.messageId（首轮=assistantMessageId，工具轮=工具轮消息 id），
          // 派生器按 messageId 归组，工具轮正文不再并入首轮消息
          // O2-4：透传 replace（正文取代标记，续接/重试轮）——派生层据此从零重建正文
          data: {
            content: stripped,
            messageId: chunk.messageId,
            ...(chunk.replace ? { replace: true } : {}),
          },
        });
        break;
      }

      case "thinking": {
        if (!this.turnStarted) {
          this.startTurn();
        }
        this.appendEvent({
          type: "assistant/thinking",
          data: { content: chunk.content, messageId: chunk.messageId },
        });
        break;
      }

      case "tool_call": {
        if (!this.turnStarted) {
          this.startTurn();
        }
        if (chunk.toolCall) {
          // M1（K2 收敛，2026-08-23）：同 toolCallId 去重——SSE 层 tool_start（建卡）
          // + tool_end（终态）发 2 个 tool_call chunk，原实现每次都 append 新事件 →
          // 实时事件流产生重复 assistant/tool_call（回放 1 条 vs 实时 2 条不对称）。
          // 已建卡 → 终态 chunk 改发 tool/result（与后端事件层对齐），不重复建卡。
          // 注：todo_write 的 write/update 参数只在 tool_start（建卡）chunk 携带，
          // tool_end chunk 的 arguments 为空，故去重分支 return 不影响 todo_write。
          const dupIdx = this.events.findIndex(
            (e) =>
              e.type === "assistant/tool_call" &&
              (e.data as { toolCallId?: string }).toolCallId ===
                chunk.toolCall!.id,
          );
          if (dupIdx >= 0) {
            const tc = chunk.toolCall;
            if (tc.status === "completed" || tc.status === "failed") {
              this.appendEvent({
                type: "tool/result",
                data: {
                  // callSeq=0：派生器按 toolCallId 配对（P0-2/P0-3 已支持）
                  callSeq: 0,
                  toolCallId: tc.id,
                  result:
                    typeof tc.result === "string"
                      ? tc.result
                      : tc.result !== undefined
                        ? JSON.stringify(tc.result)
                        : "",
                  isError: tc.status === "failed",
                  // 2026-12-02：把结构化失败归因带进事件（not_found ≠ 执行失败）
                  ...(tc.failureKind ? { failureKind: tc.failureKind } : {}),
                },
              });
            }
            return;
          }
          // T1.2 诊断（2026-08-23，[DUP: 前缀）：记录 tool_call chunk 到达，
          // 观察同 toolCallId 是否被多次 append（每次分配新 seq → 派生重复块）。
          logger.debug("[DUP:appendChunk] tool_call", {
            toolCallId: chunk.toolCall.id,
            name: chunk.toolCall.name,
            status: chunk.toolCall.status,
            nextSeq: this.tailSeq + 1,
            messageId: chunk.messageId,
          });
          this.appendEvent({
            type: "assistant/tool_call",
            data: {
              toolCallId: chunk.toolCall.id,
              name: chunk.toolCall.name,
              args: chunk.toolCall.arguments,
              messageId: chunk.messageId,
              ...(chunk.toolCall.failureKind
                ? { failureKind: chunk.toolCall.failureKind }
                : {}),
            },
          });
          // todo_write 特殊语义：实时转 todo 事件（不等 tool/result）
          if (chunk.toolCall.name === "todo_write") {
            const args = chunk.toolCall.arguments as
              Record<string, unknown> | undefined;
            // 2026-08-26（残留修复）：write 事件不再从 tool_call 参数解析生成——
            // 后端每次 todo_write 都会额外发 todo chunk（携带权威 todoData，
            // 含 planId + 统一 title），write 唯一来源 = todo chunk。
            // 此前两条 write 事件 title 来源不同（tool_call 参数默认
            // '任务 (N 步)' vs 后端默认 '任务计划'），派生器按 title 查重
            // 恒失败 → 双卡片依旧。update 仍需实时解析（增量语义，todo chunk 不带）。
            if (args?.action === "update") {
              const taskId = String(
                args.todo_id ?? args.todoId ?? args.id ?? "",
              );
              if (taskId) {
                const updates: {
                  status?:
                    | "pending"
                    | "in_progress"
                    | "completed"
                    | "failed"
                    | "blocked"
                    | "skipped";
                  result?: string;
                  durationMs?: number;
                } = {};
                if (args.status)
                  updates.status = args.status as
                    | "pending"
                    | "in_progress"
                    | "completed"
                    | "failed"
                    | "blocked"
                    | "skipped";
                // L2 修复（2026-08-23）：`!== undefined` 替代 truthy 判断——
                // 空串 result / 0 时长等 falsy 值此前被静默丢弃
                if (args.result !== undefined)
                  updates.result = args.result as string;
                if (args.durationMs !== undefined)
                  updates.durationMs = args.durationMs as number;
                this.appendEvent({
                  type: "assistant/todo",
                  data: { action: "update", taskId, updates },
                });
              }
            }
          }
        }
        break;
      }

      case "tool_completed": {
        if (chunk.tool_call_id) {
          // 查找对应的 tool_call seq
          let callSeq = -1;
          for (const [seq, id] of this.toolCallSeqMap) {
            if (id === chunk.tool_call_id) {
              callSeq = seq;
              break;
            }
          }
          const resultStr = chunk.result_data
            ? JSON.stringify(chunk.result_data)
            : chunk.content || "";
          this.appendEvent({
            type: "tool/result",
            data: {
              callSeq,
              toolCallId: chunk.tool_call_id,
              result: resultStr,
              isError: false,
            },
          });
        }
        break;
      }

      case "status": {
        if (!this.turnStarted) this.startTurn();
        // compaction → context/compaction 事件（保留原有语义）
        if (chunk.statusType === "compaction") {
          this.appendEvent({
            type: "context/compaction",
            data: {
              phase:
                (chunk.phase as "start" | "compacting" | "done" | "failed") ||
                "compacting",
            },
          });
        }
        // 同时写 assistant/status 事件，用于对话视图派生 status block
        this.appendEvent({
          type: "assistant/status",
          data: {
            content: chunk.content,
            statusType: chunk.statusType,
            phase: chunk.phase as "compacting" | "done" | undefined,
            toolCallId: chunk.tool_call_id,
          },
        });
        break;
      }

      case "reconnect_status": {
        if (!this.turnStarted) this.startTurn();
        this.appendEvent({
          type: "assistant/status",
          data: {
            content: `🔄 ${chunk.content}`,
            statusType: "reconnect",
          },
        });
        break;
      }

      case "context_state": {
        // 异常水位：一次性 status 块，进入事件流
        if (
          chunk.watermarkState &&
          chunk.watermarkState.severity !== "normal"
        ) {
          if (!this.turnStarted) this.startTurn();
          this.appendEvent({
            type: "assistant/status",
            data: {
              content: chunk.content,
              statusType: "watermark",
              // P1-3：透传结构化水位（severity 此处必为 warn/compact），
              // UI 不再解析 content 字符串（CS02）
              watermark: {
                pct: Math.round(chunk.watermarkState.ratio * 100),
                severity: chunk.watermarkState.severity as "warn" | "compact",
              },
            },
          });
        }
        // 其他非水位提示（压缩/召回/降级事件）→ status 块
        // CS02：水位判据只用 `chunk.watermarkState`（结构化），不再解析 content 判定是否为水位文本
        // —— 水位事件的唯一生产者（chat-handlers 的 onProgress 守卫 / streamMessageFlow 降级分支）
        // 均带 `watermarkState`，故此处"无 watermarkState"即等价于"非水位提示"。
        if (!chunk.watermarkState) {
          if (!this.turnStarted) this.startTurn();
          this.appendEvent({
            type: "assistant/status",
            data: { content: chunk.content },
          });
        }
        // normal 水位：高频每 1.5s，不进事件流
        break;
      }

      case "question": {
        if (chunk.questionData) {
          if (!this.turnStarted) this.startTurn();
          this.appendEvent({
            type: "assistant/question",
            data: {
              questionId: chunk.questionData.questionId,
              question: chunk.questionData.question,
              header: chunk.questionData.header,
              options: chunk.questionData.options.map((o) => ({
                label: o.label,
                description: o.description,
              })),
              multiSelect: chunk.questionData.multiSelect,
            },
          });
        }
        break;
      }

      case "todo": {
        if (chunk.todoData) {
          if (!this.turnStarted) this.startTurn();
          this.appendEvent({
            type: "assistant/todo",
            data: {
              action: "write",
              taskCard: {
                title: chunk.todoData.title,
                // RC-2（2026-12-07）：后端 todo 载荷字段是 `phase`（TodoBlockData），
                // 原读 `status`（TaskCardData 的字段）⇒ 恒为 undefined ⇒ 任务卡丢失整体状态。
                status: chunk.todoData.phase,
                tasks: chunk.todoData.tasks.map((t) => ({
                  id: t.id,
                  name: t.name,
                  status: t.status,
                  dependsOn: t.dependsOn || [],
                  result: t.result,
                  durationMs: t.durationMs,
                  verified: t.verified,
                })),
                planId: chunk.todoData.planId,
              },
            },
          });
        }
        break;
      }

      case "doc_workflow": {
        if (chunk.docWorkflowData) {
          if (!this.turnStarted) this.startTurn();
          this.appendEvent({
            type: "assistant/doc_workflow",
            data: chunk.docWorkflowData,
          });
        }
        break;
      }

      case "usage": {
        // P1（2026-11-03）：终止判定随 usage/finish 块先到 ⇒ 暂存，待 done 块收尾并入 turn/end
        if (chunk.terminationReason) {
          this.pendingTerminationReason = chunk.terminationReason;
        }
        // finishReason=length → assistant/truncation 事件
        if (chunk.finishReason === "length") {
          if (!this.turnStarted) this.startTurn();
          this.appendEvent({
            type: "assistant/truncation",
            data: {
              reason: "length",
              suffix:
                "\n\n> ⚠️ **AI 输出已被截断**（max_tokens 限制），请考虑分步提问或增大 max_tokens 设置。",
            },
          });
        }
        break;
      }

      case "error": {
        if (!this.turnStarted) this.startTurn();
        this.appendEvent({
          type: "system/error",
          data: {
            module: "chat:stream",
            action: "streamError",
            error: chunk.content,
            errorCode: chunk.errorCode,
          },
        });
        // 对话视图：错误提示作为 status 块显示（带友好错误摘要，
        // 与旧 blockBuilder 的 friendlyErrorSummary 行为一致）。
        // content 保留原始错误（msg.content 与 store.error 保存原始内容），
        // 用户可见块展示摘要化的错误。
        const friendlyContent = chunk._meta?.friendlySummary
          ? String(chunk._meta.friendlySummary)
          : chunk.content;
        this.appendEvent({
          type: "assistant/status",
          data: {
            content: `❌ ${friendlyContent}`,
            statusType: "error",
          },
        });
        break;
      }

      case "done": {
        // 结束 turn
        if (this.turnStarted) {
          this.endTurn(
            chunk.finishReason,
            chunk.terminationReason ?? this.pendingTerminationReason,
          );
        }
        this.pendingTerminationReason = undefined;
        break;
      }

      case "deliverable": {
        // E-1（2026-08-23）：deliverable chunk → assistant/deliverable 事件
        if (chunk.deliverableData) {
          if (!this.turnStarted) this.startTurn();
          this.appendEvent({
            type: "assistant/deliverable",
            data: chunk.deliverableData,
          });
        }
        break;
      }

      case "diff": {
        // E-1（2026-08-23）：diff chunk → assistant/diff 事件
        if (chunk.diffData) {
          if (!this.turnStarted) this.startTurn();
          this.appendEvent({
            type: "assistant/diff",
            data: chunk.diffData,
          });
        }
        break;
      }

      // 其他 chunk 类型（含 `execution_phase`）：
      // - `execution_phase` 只驱动浮动栏执行阶段（`processChunk`），**不进事件日志**
      //   （2026-11-24：`assistant/progress` 事件与 `progress` 块已下线，用户裁定简化显示）
      default:
        break;
    }
  }

  /** 开始新 turn */
  private startTurn(): void {
    this.turn++;
    this.turnStarted = true;
    this.appendEvent({
      type: "turn/start",
      data: { turn: this.turn },
    });
  }

  /** 结束当前 turn */
  private endTurn(finishReason?: string, terminationReason?: string): void {
    this.appendEvent({
      type: "turn/end",
      data: {
        turn: this.turn,
        finishReason: finishReason as
          "stop" | "length" | "tool_use" | "error" | "canceled" | undefined,
        // P1（2026-11-03）：主循环终止判定（与刷新后回放的 turn/end 同字段）
        ...(terminationReason ? { terminationReason } : {}),
      },
    });
    this.turnStarted = false;
  }

  /**
   * 获取当前 events[]（供 deriveConversationBlocks）
   */
  getEvents(): LiriEvent[] {
    return this.events;
  }

  /**
   * 派生当前消息列表（供渲染）
   * P2-1：改用 IncrementalDeriver 增量派生——每 chunk 只处理新增事件（O(k)），
   * 替代原每 chunk 全量重派生（O(n)）；已 flush 消息保持稳定引用。
   */
  /**
   * P0-2 修复：deriveMessages 不再将 assistantMessageId 传给 IncrementalDeriver。
   * assistantMessageId 只用于最后一个 turn 的助手消息（当前流式消息），
   * 历史消息使用自动生成的 ID（asst_${seq}），避免多条消息同 ID 导致查找错误。
   */
  deriveMessages(): Message[] {
    if (!this.deriver) {
      this.deriver = new IncrementalDeriver({
        sessionId: this.sessionId,
        // 不传 assistantMessageId —— 由后处理统一分配给最后一条助手消息
      });
    }
    const result = this.deriver.derive(this.events);
    // P0-2：如果有 assistantMessageId，将最后一条助手消息的 ID 改为它
    if (this.assistantMessageId && result.length > 0) {
      for (let i = result.length - 1; i >= 0; i--) {
        if (result[i].role === "assistant") {
          result[i] = { ...result[i], id: this.assistantMessageId };
          break;
        }
      }
    }
    return this.applyLiveTurnSnapshotFallback(result);
  }

  /**
   * 稀疏基线（骨架 + 最近 N 条）可能省略当前 turn 较早的消息；
   * 服务端 liveTurnSnapshot 提供当前 turn 的有界完整投影，用于补全缺失/可安全扩展的消息。
   */
  private applyLiveTurnSnapshotFallback(messages: Message[]): Message[] {
    const snapshot = this.liveTurnSnapshot;
    if (!snapshot) return messages;
    let changed = false;
    const result = [...messages];
    for (const item of snapshot.items) {
      if (item.role !== "assistant" && item.role !== "user") continue;
      if (!item.content) continue;
      const existingIndex = result.findIndex((m) => m.id === item.id);
      if (existingIndex >= 0) {
        const existing = result[existingIndex];
        const canExpandBlocks =
          existing.blocks === undefined ||
          (existing.blocks.length === 1 && existing.blocks[0]?.type === "text");
        if (
          existing.content.length < item.content.length &&
          item.content.endsWith(existing.content) &&
          canExpandBlocks
        ) {
          const nextBlocks =
            existing.blocks && existing.blocks.length === 1
              ? [{ ...existing.blocks[0], content: item.content }]
              : [
                  {
                    id: `snapshot-${item.id}`,
                    type: "text" as const,
                    content: item.content,
                  },
                ];
          result[existingIndex] = {
            ...existing,
            content: item.content,
            blocks: nextBlocks,
          };
          changed = true;
        }
        continue;
      }
      const role = item.role === "user" ? "user" : "assistant";
      const timestamp =
        this.events.length > 0
          ? this.events[this.events.length - 1].time
          : Date.now();
      const synthetic: Message = {
        id: item.id,
        role,
        content: item.content,
        timestamp,
        session_id: this.sessionId,
        blocks: [
          {
            id: `snapshot-${item.id}`,
            type: "text",
            content: item.content,
          },
        ],
      };
      result.push(synthetic);
      changed = true;
    }
    return changed ? result : messages;
  }

  /**
   * 获取当前 tailSeq
   */
  getTailSeq(): number {
    return this.tailSeq;
  }

  /**
   * 重置（流式结束时清理）
   */
  reset(): void {
    this.events = [];
    this.tailSeq = 0;
    this.turn = 0;
    this.turnStarted = false;
    this.toolCallSeqMap.clear();
    this.sessionId = "";
    this.assistantMessageId = undefined;
    this.liveTurnSnapshot = null;
  }
}
