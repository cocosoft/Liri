// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * streamAbort — 会话流中止（issue #19 · Cut H，2026-10-29）
 *
 * 迁出来源：`ChatManager.abortSessionStream`（契约方法）的方法体（原 23 行）。
 * 宿主保留同名契约方法，只把"中止 + 幂等清理"的判定逻辑外移。
 *
 * 行为不变（逐字保留的三条纪律）：
 * 1. 先顺带中止该会话的活跃计划循环（S4/BUG-7）；
 * 2. 中止 reason 用**工厂**（带真实栈，声明为"系统侧中止"而非用户放弃）；
 * 3. 中止后**同实例**才删除条目（防止误删新一代流的 controller）。
 */

import { getLogger, recordSessionAbort } from '@openliri/infra/monitoring';
import { createSystemAbortReason } from '@modules/query';
import { clearModelCompactionRequest } from '@modules/compaction';
import { abortSessionPlans } from '../planAbortRegistry.js';

const logger = getLogger('chat:manager');

export interface StreamAbortHost {
  /** 该会话当前的中止控制器（无 ⇒ undefined） */
  getAbortController: (sessionId: string) => AbortController | undefined;
  /** 仅当条目仍是同一实例时删除（幂等兜底） */
  deleteAbortControllerIfSame: (
    sessionId: string,
    controller: AbortController
  ) => void;
}

/** 中止来源（指标 `session_abort_total{reason}` 标签） */
export type StreamAbortReason = 'system' | 'user' | 'daemon_restart';

/**
 * S1：中止指定会话的流式请求
 * 用于 req.on('close') → 通知后端停止工具执行
 */
export function abortSessionStream(
  host: StreamAbortHost,
  sessionId: string,
  reason: StreamAbortReason = 'system'
): void {
  // issue #2050：中止流时清理未消费的模型主动压缩请求，避免跨轮误压缩
  clearModelCompactionRequest(sessionId);
  // S4/BUG-7 修复（2026-08-23）：停止会话流时顺带中止该会话的活跃计划循环
  // （方案 A：前端现有停止路径自动生效，无需透传 planId）
  abortSessionPlans(sessionId);
  // 2026-12-06（会话 `session_mxbt7dyl9a56812e89`）：经典 PDCA 阶段链走 LRO，
  // 不在上面的 PDL 注册表里；不单独中止 ⇒ 用户取消回合后计划仍继续执行。
  // 动态 import 防顶层循环（与 sessionTeardown 同口径）。
  void (async () => {
    try {
      const { abortSessionOrchestrators } =
        await import('../../tasks/lro/sessionAbort.js');
      abortSessionOrchestrators(sessionId);
    } catch (e) {
      logger.warn('abortSessionStream: 中止会话 LRO 失败', {
        sessionId,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  })();
  const controller = host.getAbortController(sessionId);
  if (controller) {
    if (!controller.signal.aborted) {
      logger.info('req.on(close) 触发 — 中止会话流', { sessionId, reason });
      if (reason === 'daemon_restart') {
        logger.warn('daemon_restart 中止在飞流：可恢复检查点应由退出链保存', {
          sessionId,
        });
      }
      // 二期 O2-1（2026-09-24）：本路径由 **HTTP 连接关闭（页面刷新/断线/请求中止）** 触发，
      // 属**系统侧**中止 —— 显式带 reason 声明来源，避免被记成"用户主动放弃"
      //（并据此把 Goal 落成 `system_aborted` 而非 `user_aborted`）。
      // ② 加固（2026-09-25，`.trae/specs/system-abort-reason-hardening.md`）：用**工厂**
      // 传 Error 形态 reason（带真实栈）—— 该 reason 若在下游外泄，栈可定位遗漏的 catch；
      // 每次新实例（禁止共享单例，否则栈全指向模块加载点）。
      controller.abort(createSystemAbortReason());
      recordSessionAbort(reason);
    }
    // #2745：**不再在 abort 入口立即删除 controller**。
    // 仅清 controller 会把「已中止但仍在 finalize（写 request/end、turn/end、持锁）」误报为
    // 空闲（isSessionStreaming=false 而 mutex.isLocked=true），下一条消息随即撞锁等满 30s。
    // controller 统一由流收尾 `_finalizeStreamMessage` 按同一实例清理；期间
    // isSessionStreaming / streaming / attachable 与真实运行态保持同源。
  }
}

/**
 * P1-4：确定性等待旧流中止后的清理（P2 切片 6 自 ChatManager 迁入）
 *
 * 轮询当前 controller 直到旧流被移除；500ms 兜底——若 Provider 不响应 signal
 * （仅靠 60s 无数据超时），不再无限等待，新流直接开始（互不阻塞，锁独立）。
 */
export async function waitForAbortSettled(
  getAbortController: (sessionId: string) => AbortController | undefined,
  sessionId: string,
  controller: AbortController
): Promise<void> {
  const deadline = Date.now() + 500;
  while (Date.now() < deadline) {
    if (getAbortController(sessionId) !== controller) return;
    await new Promise((r) => setTimeout(r, 20));
  }
}
