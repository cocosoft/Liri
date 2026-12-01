#!/usr/bin/env bun
/**
 * 评测 CLI 入口（2026-12-01，packages 独立化 P2）
 *
 * **为什么需要**：`packages/evals` 已不再 import `@modules/ai`（否则无法独立编译）；
 * 默认对话实现改由 app 组合根注入。评测 CLI 是**独立进程**（不经 app 启动装配），
 * 因此先在此注册实现，再加载评测 CLI 本体。
 *
 * 与常驻进程的注册点一致：`app/src/entrypoints/spiWiring.ts`。
 */

async function main(): Promise<void> {
  const { registerDefaultAdversarialChat } =
    await import('@modules/evals/adversarialProposer');
  const { createAiServiceChatImpl } =
    await import('../src/evals/adversarialChatImpl');
  registerDefaultAdversarialChat(() => createAiServiceChatImpl());
  await import('@modules/evals/cli');
}

void main();

// 显式模块标记：避免与同目录脚本的顶层同名函数落入全局作用域（TS2393）。
export {};
