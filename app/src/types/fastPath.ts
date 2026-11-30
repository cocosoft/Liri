// 2026-12-01（packages 独立化 P2）：实现已下沉 `shared/types/fast-path.ts`（infra 与 app 的共同下界）。
// 本文件只保留既有出口 `@modules/types/fastPath`，消费者零改动。
export * from '@shared/types/fast-path';
