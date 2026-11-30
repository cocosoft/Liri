// 2026-12-01（packages 独立化 P2）：ACP 模块桥接的**组合根**（ModuleBridge* /
// taskRegistryPort）已迁至 `app/src/acp/moduleBridge/` —— 它负责创建 ACP WS 服务与
// 注册 runtime，属装配职责；留在 service 会让包反向依赖 app 的 `@modules/acp`。
export * from './sessions';

export * from './BridgeMain.js';

// 2026-08-29 R03-002 收敛：state / utils / messaging 统一出口
export { bridgeStateStore } from './state/BridgeStateStore.js';
export type { BridgeState } from './state/BridgeStateStore.js';
export { readBridgeConfig } from './utils/bridgeConfig.js';
export type { BridgeMessage } from './messaging/BridgeMessaging.js';
export { createDummySpawner } from './sessions/MultiSessionManager.js';
