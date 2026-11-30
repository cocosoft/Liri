/**
 * serverBusy —— **以服务端为准**判定"该会话是否仍在执行"（INV-EC-C1 / S2-a，2026-11-30）。
 *
 * 背景：客户端 `isStreaming` 是本地推演状态，可能滞后（SSE 断链 / 多端操作 / 重启后未同步）。
 * 滞后时用户新发一条消息 ⇒ 客户端不排队 ⇒ 后端 `streamSetup` 以"新流顶替"**隐式中止**在飞工具
 * （真机 8 个会话 / 11 个 aborted 回合均为该形态）。
 *
 * 处置：发前问一次 `GET /v1/sessions/:id/streaming`（既有运行态端点，与 UI 轮询同源）——
 * 仍在执行 ⇒ 入队（不发起新流），并在服务端空闲后排空队列。
 *
 * 注意：网络失败按"未知 = 空闲"处理（`false`）—— 发送本身会再失败并走既有错误路径，
 * 不在此额外阻塞用户（CS03）。
 */
import { getSessionRuntimeStatus } from "@/services/sessionService";

/** 服务端是否仍在执行该会话（网络/接口失败 ⇒ 视为空闲，不阻断发送） */
export async function isServerStillStreaming(
  sessionId: string,
): Promise<boolean> {
  try {
    const status = await getSessionRuntimeStatus(sessionId);
    return status.streaming === true;
  } catch {
    // @ignore-catch —— 运行态查询属辅助判定；失败不阻断发送（CS03）
    return false;
  }
}

/** 空闲轮询间隔（3s：与 UI 运行态轮询同量级，避免额外压力） */
const BUSY_POLL_INTERVAL_MS = 3000;
/** 最大轮询次数（40 × 3s = 2 分钟；超时交给用户重新发送，不无限挂起） */
const BUSY_POLL_MAX_TRIES = 40;

/**
 * 服务端空闲后**恰好一次**排空队列。
 *
 * 仅在前一次"因服务端忙而入队"时调用；`hasQueued()` 在排空时二次确认，
 * 避免用户手动清空后仍触发发送。
 */
export function scheduleFlushWhenIdle(params: {
  sessionId: string;
  isBusy: (sessionId: string) => Promise<boolean>;
  hasQueued: () => boolean;
  onIdle: () => void | Promise<void>;
}): void {
  let tries = 0;
  const tick = (): void => {
    if (tries >= BUSY_POLL_MAX_TRIES) return;
    tries += 1;
    setTimeout(() => {
      void (async () => {
        try {
          if (await params.isBusy(params.sessionId)) {
            tick();
            return;
          }
          if (params.hasQueued()) await params.onIdle();
        } catch {
          // @ignore-catch —— 轮询属兜底；失败不再重试（避免无限循环）
        }
      })();
    }, BUSY_POLL_INTERVAL_MS);
  };
  tick();
}
