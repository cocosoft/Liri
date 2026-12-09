/**
 * 让出事件循环（macrotask），避免长循环同步阻塞其他 I/O（SSE 心跳 / HTTP 请求）。
 *
 * 2026-12-09 工具层拆包扫尾（P0-6）：原实现位于
 * `app/src/ai/tokenizer/TokenEstimator.ts`，工具包下沉后无法再依赖 `@modules/ai`
 * ⇒ 收敛到 infra 单一实现；app 侧 TokenEstimator 保留同名再导出，既有
 * `@modules/ai` 消费方零改动。
 *
 * 根因背景（2026-08-19）：发送前对数百条消息的同步估算/构建曾实测阻塞事件循环 49s，
 * 期间心跳与请求全部卡死，前端把「后端正在处理」误判为「流式响应超时」。
 */
export function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
