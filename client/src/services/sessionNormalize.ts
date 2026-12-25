/**
 * 会话服务纯函数：消息列表 / 事件回放规范化（自 sessionService.ts 拆出，保持 <2000 行门禁）。
 */
import type { LiriEvent, Message } from "../types";
import { createLogger } from "../utils/logger";

const logger = createLogger("services:session:normalize");

/**
 * normalizeMessageList — 把 `GET /v1/sessions/:id/messages` 的响应统一为 `Message[]`。
 *
 * 该端点 HTTP 路径返回**对象包装** `{ messages: [...] }`，Tauri 回退命令
 * `get_session_messages` 返回裸数组。本模块对外的契约为 `Promise<Message[]>`，
 * 此前 `getMessages` 直接 `return res.data` ⇒ **把对象当数组传出**（类型断言掩盖），
 * 上游 4 个消费者全部受损：`setMessages` 抛 `messages is not iterable`（聊天区被清空）、
 * `importLegacyMessages` 的 `messages.map` 抛错（`loadConversation` 兜底失效）、
 * 会话导出 `persisted.length > 0` 恒 false（静默降级为内存快照）。
 *
 * @param data 原始响应（数组或 `{ messages }` 包装，亦可能是异常形态）
 * @returns 消息数组（异常形态返回空数组）
 */
export function normalizeMessageList(data: unknown): Message[] {
  if (Array.isArray(data)) return data as Message[];
  const wrapped = (data as { messages?: unknown } | null | undefined)?.messages;
  return Array.isArray(wrapped) ? (wrapped as Message[]) : [];
}

// ─── A2：events 回放规范化（防重复渲染的双保险防线） ───
/**
 * normalizeEventsForReplay — 回放前对 events 做规范化，防御重复渲染。
 *
 * 后端写入层只保证 seq 单调递增（相同 seq 拒绝），但无法拦截以下异常：
 *   ① 同一个 turn 块（turn/start → assistant/* → turn/end）被完整回放多次
 *      （每次 seq 递增，写入层无法识别内容重复）
 *   ② 增量合并缓存时出现 seq 重叠（cached tailSeq ≥ 新拉 fromSeq）
 *   ③ 历史损坏行 / 非法 seq 行
 *
 * 处理步骤（按优先级）：
 *   Step 1: 过滤无效事件（seq 非正整数 / JSON 损坏）
 *   Step 2: 按 seq 去重（保留 seq 第一次出现的事件，后者丢弃）
 *   Step 3: 按 seq 升序排序（后端保证单调，但缓存合并 + 增量可能乱序）
 *   Step 4: 重复 turn 块跳过 —— turn/start 的 turn 号已出现过，
 *           则从该 turn/start 起（含）直到下一个 turn/end（含）之间的所有事件全部丢弃。
 *           这是修复 "重新打开会话 AI 输出重复 N 次" 的关键防线。
 *
 * @param events 原始 events（可能含重复 seq / 重复 turn 块）
 * @param loggerLabel 用于日志的标签（如 sessionId）
 * @returns 规范化后的 events（保证 seq 唯一 + 单调 + 无重复 turn 回放）
 */
export function normalizeEventsForReplay(
  events: LiriEvent[],
  loggerLabel: string = "unknown",
): LiriEvent[] {
  // Step 1: 过滤无效事件
  const validEvents = events.filter(
    (e) =>
      e && typeof e.seq === "number" && Number.isFinite(e.seq) && e.seq > 0,
  );
  const invalidCount = events.length - validEvents.length;

  // Step 2: 按 seq 去重（保留首次出现）
  const seenSeqs = new Set<number>();
  const dedupSeqs: LiriEvent[] = [];
  let duplicateSeqCount = 0;
  for (const e of validEvents) {
    if (seenSeqs.has(e.seq)) {
      duplicateSeqCount++;
      continue;
    }
    seenSeqs.add(e.seq);
    dedupSeqs.push(e);
  }

  // Step 3: 按 seq 升序排序
  dedupSeqs.sort((a, b) => a.seq - b.seq);

  // Step 4: 重复 turn 块跳过（仅限"连续重复回放"）
  // 场景：后端异常时同一个 turn 块被完整回放多次（seq 递增但 turn 号相同、内容相同）。
  //
  // ⚠ 修复（2026-08-23，根因：后端重启后 _toolRoundCount 归零 → turn 号重新从 1 开始）：
  // 原实现用全局 seenTurns 集合判断"turn 号是否出现过"，会把重启后的新对话
  // （turn=1 与历史 turn=1 同号，但中间隔着其他 turn / user/message，是合法的新一轮）
  // 误判为"重复回放"并整块删除 → 重新进入会话时信息不全、顺序错乱。
  // 修复：改为"连续重复"判定——仅当上一次 turn 与本 turn 号相同且已正常 turn/end
  // （紧邻重复）才跳过；user/message 是对话边界，遇到时重置判定状态。
  let lastTurnNo: number | null = null; // 上一次 turn/start 的 turn 号
  let lastTurnEnded = false; // 上一次 turn 是否已 turn/end（紧邻重复的必要条件）
  const normalized: LiriEvent[] = [];
  let skipUntilTurnEnd = false;
  let skipStartSeq = 0;
  let skipCount = 0;
  let skippedTurnsCount = 0;

  for (const e of dedupSeqs) {
    if (skipUntilTurnEnd) {
      skipCount++;
      if (e.type === "turn/end") {
        skipUntilTurnEnd = false;
        skippedTurnsCount++;
        logger.warn("[normalizeEvents] 跳过重复 turn 块结束", {
          sessionId: loggerLabel,
          seq: e.seq,
          skipStartSeq,
          skipCount,
        });
      }
      continue;
    }

    if (e.type === "turn/start") {
      const data = e.data as { turn: number } | undefined;
      const turnNo = data?.turn;
      if (
        typeof turnNo === "number" &&
        Number.isFinite(turnNo) &&
        lastTurnNo === turnNo &&
        lastTurnEnded
      ) {
        // 连续重复（同 turn 号紧邻且已完整结束）→ 开启跳过模式直到 turn/end
        skipUntilTurnEnd = true;
        skipStartSeq = e.seq;
        skipCount = 1;
        logger.warn(
          "[normalizeEvents] 检测到连续重复 turn/start，开启跳过至 turn/end",
          {
            sessionId: loggerLabel,
            turn: turnNo,
            seq: e.seq,
          },
        );
        continue;
      }
      if (typeof turnNo === "number" && Number.isFinite(turnNo)) {
        lastTurnNo = turnNo;
      }
      lastTurnEnded = false;
    } else if (e.type === "turn/end") {
      // 记录上一次 turn 已正常结束（供"连续重复"判定）
      lastTurnEnded = true;
    } else if (e.type === "user/message") {
      // 用户消息是新的对话边界：后端重启后 turn 号重新计数是合法场景，
      // 重置判定状态，避免把重启后的新 turn 误判为重复回放
      lastTurnNo = null;
      lastTurnEnded = false;
    }

    normalized.push(e);
  }

  // 如果遇到文件末尾仍在 skipUntilTurnEnd（缺少 turn/end 收尾），记录一条 warn
  if (skipUntilTurnEnd) {
    logger.warn("[normalizeEvents] 文件尾仍在跳过态（缺少 turn/end 收尾）", {
      sessionId: loggerLabel,
      skipStartSeq,
      skipCount,
    });
  }

  const totalRemoved =
    invalidCount + duplicateSeqCount + (dedupSeqs.length - normalized.length);
  if (totalRemoved > 0 || skippedTurnsCount > 0) {
    logger.info("[normalizeEvents] events 规范化完成", {
      sessionId: loggerLabel,
      input: events.length,
      output: normalized.length,
      removed: totalRemoved,
      invalid: invalidCount,
      duplicateSeq: duplicateSeqCount,
      skippedTurns: skippedTurnsCount,
    });
  }
  return normalized;
}
