import type { Message } from "../types";

/**
 * 是否为 PDCA 终态回执消息（2026-11-29，demand B3）。
 *
 * 唯一事实来源是后端落库消息上的 `metadata.pdcaReceipt === true`
 * （`app/src/chat/manager/facadeWiring.ts` 的 `setPdcaReceiptSink`）；
 * 前端不按文案/前缀猜测（CS02），也不为缺标记的消息造占位。
 */
export function isPdcaReceiptMessage(message: Message): boolean {
  return message.role === "assistant" && message.metadata?.pdcaReceipt === true;
}
