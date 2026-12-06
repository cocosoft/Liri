// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * auto-reply/defaults.ts — 渠道自动回复预处理的**时长/速率**默认值单一事实源。
 *
 * 为什么单独成文件：`lint:consts` 的 B 类（裸字面量）只豁免
 * `packages/infra/src/constants/` 与任意 `defaults.ts` —— 带 `_MS` / `_LIMIT` /
 * `_TIMEOUT` / `_THRESHOLD` 后缀的阈值必须集中在此（棘轮：白名单只减不增）。
 */

/**
 * 同一 `channel + sender` 两次自动回复的最小间隔（防刷屏）。
 *
 * 只对**真正发出回复**的消息计时；未命中 / 空回复不占用冷却。
 */
export const SENDER_COOLDOWN_MS = 3000;

/**
 * 同一会话每分钟自动回复上限（防刷屏与渠道风控）。
 *
 * 超限后只记录并放行到对话链路，不再自动回复。
 */
export const MAX_AUTO_REPLIES_PER_MINUTE = 20;

/** 最近事件环形缓冲容量（M3 观测；只保留最近 N 条，防无界增长） */
export const MAX_RECENT_EVENTS = 50;
